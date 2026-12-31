import { ID, MAIL_DOMAIN } from './college.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Config } from '../config.js';
import { normalizeCode } from '../catalogue/service.js';
import { hasBlocked, rate } from './language.js';
import { HttpProblem } from '../problem.js';
import { ARCHIVE_ID } from './archive.js';
import type { ObjectStore } from '../storage/object-store.js';
import { assertReviewed, lockForReview, pagesToSee, warnings } from './review.js';

// the browser and the server measure the printed line with the same file
const { fits } = (await import(new URL('../../public/assets/line.js', import.meta.url).href)) as { fits(name: string, quote: string): boolean };
const TOO_LONG = 'Name and quote are too long for one line. Please shorten them.';

export interface User {
  sub: string;
  email?: string;
  name?: string;
  roles: string[];
  mfa: boolean;
}

export const MATERIAL_TYPES = ['notes', 'slides', 'assignment', 'lab', 'book', 'other'] as const;
export const TYPES = ['pyq', ...MATERIAL_TYPES] as const;
export const EXAM_TYPES = ['sessional_1', 'sessional_2', 'mid_sem', 'end_sem', 'end_sem_reexam', 'other'] as const;
/** What the upload window offers, in this order. The two sessionals became one mid sem in 2025-26: see EXAM_LAST_SESSIONAL in upload.js. */
export const UPLOAD_EXAMS = ['mid_sem', 'end_sem', 'end_sem_reexam', 'sessional_1', 'sessional_2'] as const;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Real type by content (magic bytes). The declared type is never trusted. Office files are ZIPs; we look for their main part. */
export function sniffType(buf: Buffer): string | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const head = buf.subarray(0, Math.min(buf.length, 64 * 1024)).toString('latin1');
    if (head.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (head.includes('ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  }
  return null;
}

export async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

export interface UploadMeta {
  course: string;
  semester: number;
  year: number;
  type: string;
  examType?: string;
  title: string;
  filename: string;
  /** printed in the footer strip of the standardized PDF; both optional */
  footerQuote?: string;
  footerAuthor?: string;
  /** archive only: the pages carry a name and a quote already, nothing is printed over them */
  finished?: boolean;
}

export function validateMeta(m: Record<string, unknown>): UploadMeta {
  const s = (k: string) => (typeof m[k] === 'string' ? (m[k] as string).trim() : '');
  const course = normalizeCode(s('course'));
  const title = s('title');
  const semester = Number(s('semester'));
  const year = Number(s('year'));
  const type = s('type') || 'pyq';
  const examType = s('exam_type') || undefined;
  const bad = (d: string) => new HttpProblem(400, 'invalid_request', 'Please check the form', d);
  if (!/^[A-Z0-9 \-]{2,50}$/.test(course)) throw bad('Course code: 2 to 50 letters, digits, spaces or dashes.');
  if (title.length < 3 || title.length > 200) throw bad('Title: 3 to 200 characters.');
  if (!Number.isInteger(semester) || semester < 1 || semester > 12) throw bad('Semester: 1 to 12.');
  if (!Number.isInteger(year) || year < 1990 || year > 2100) throw bad('Year: 1990 to 2100.');
  if (!(TYPES as readonly string[]).includes(type)) throw bad('Unknown material type.');
  if (examType && !(EXAM_TYPES as readonly string[]).includes(examType)) throw bad('Unknown exam type.');
  const line = (k: string) => s(k).replace(/\s+/g, ' ') || undefined;
  const footerQuote = line('footer_quote');
  const footerAuthor = line('footer_author');
  if (footerQuote && footerQuote.length > 200) throw bad('Quote: at most 200 characters.');
  if (footerAuthor && footerAuthor.length > 60) throw bad('Name in the footer: at most 60 characters.');
  if (!fits(footerAuthor ?? '', footerQuote ?? '')) throw bad(TOO_LONG);
  if (hasBlocked(`${footerQuote ?? ''}\n${footerAuthor ?? ''}\n${title}`)) throw bad('Please use clean language in the title, the name and the quote.');
  return { course, title, semester, year, type, examType, filename: s('filename'), footerQuote, footerAuthor };
}

/**
 * Browser upload (the file passed through the web app): store in quarantine, then record the upload and the
 * upload.received outbox event in ONE transaction.
 */
export async function createUpload(
  deps: { config: Config; pool: Pool; store: ObjectStore }, user: User, meta: UploadMeta, file: Buffer, draft = false, quota = true,
): Promise<{ id: string; contentType: string; sha256: string }> {
  const { config, pool, store } = deps;
  if (!UUID_RE.test(user.sub)) throw new HttpProblem(403, 'invalid_subject', 'Your account id is not a Crispr One user id');
  if (file.length === 0) throw new HttpProblem(400, 'empty_file', 'The file is empty');
  if (file.length > config.web.maxFormUploadBytes) throw new HttpProblem(413, 'file_too_large', 'File too large');
  const contentType = sniffType(file);
  if (!contentType || !config.uploadLimits.allowedContentTypes.includes(contentType)) {
    throw new HttpProblem(415, 'unsupported_type', 'File type not allowed', 'Upload a PDF, PNG, JPEG, DOCX or PPTX file.');
  }
  const day = quota && await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM uploads.uploads WHERE user_id = $1 AND bundle_id IS NULL AND created_at > now() - interval '1 day'`, [user.sub]);
  if (day && Number(day.rows[0]!.n) >= config.uploadLimits.maxPerDay) throw new HttpProblem(429, 'quota_exceeded', 'Daily upload limit reached');

  const id = randomUUID();
  const key = `${config.appEnv}/content-portal/${new Date().getUTCFullYear()}/${id}`;
  const sha256 = createHash('sha256').update(file).digest('hex');
  const name = (meta.filename || 'file').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 255);
  await store.putObject(config.quarantineBucket, key, file, contentType);
  try {
    await inTx(pool, async (c) => {
      const dup = await c.query<{ id: string }>(
        `SELECT id FROM uploads.uploads WHERE sha256 = $1 AND status IN ('prepared', 'approved') AND submitted_at IS NOT NULL ORDER BY created_at LIMIT 1`, [sha256]);
      await c.query(
        `INSERT INTO uploads.uploads (id, user_id, course, semester, year, type, exam_type, title, original_name, content_type,
                                      size_bytes, bucket, object_key, sha256, duplicate_of, uploader_name, uploader_roles,
                                      footer_quote, footer_author, uploader_student_id, submitted_at, checks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20, CASE WHEN $21 THEN NULL ELSE now() END, $22)`,
        [id, user.sub, meta.course, meta.semester, meta.year, meta.type, meta.examType ?? null, meta.title, name, contentType,
          file.length, config.quarantineBucket, key, sha256, dup.rows[0]?.id ?? null, displayName(user), user.roles,
          meta.footerQuote ?? null, meta.footerAuthor ?? null, studentId(user) ?? null, draft, JSON.stringify(meta.finished ? { finished: true } : {})]);
      await c.query(`INSERT INTO ops.outbox (type, data) VALUES ('upload.received', $1)`, [JSON.stringify({
        upload_id: id, user_id: user.sub, bucket: config.quarantineBucket, key, size_bytes: file.length, content_type: contentType,
      })]);
    });
  } catch (err) {
    await store.deleteObject(config.quarantineBucket, key).catch(() => undefined);
    throw err;
  }
  return { id, contentType, sha256 };
}

/**
 * The student ID, only from a student address of the college (st22cse001@students.example.org; settings in college.ts). Other addresses have none:
 * nothing is guessed, and nothing is written into the PDF.
 */
export function studentId(u: Pick<User, 'email'>): string | undefined {
  const [name = '', domain = '', more] = (u.email ?? '').split('@');
  return more === undefined && domain.toLowerCase() === MAIL_DOMAIN && new RegExp(`^${ID}$`, 'i').test(name) ? name.toUpperCase() : undefined;
}

export function displayName(u: Pick<User, 'name' | 'email' | 'sub'>): string {
  if (u.name) return u.name.slice(0, 120);
  if (u.email) return u.email.split('@')[0]!.slice(0, 120);
  return `user-${u.sub.slice(0, 8)}`;
}

/**
 * PREP_MODE=inline stub for the workers . The content type was already checked by
 * magic bytes; no virus scan, no PDF cleaning. With PREP_MODE=workers the Python workers do this and emit upload.prepared.
 */
export async function prepareInline(pool: Pool, id: string, contentType: string, sha256: string): Promise<void> {
  await pool.query(
    `UPDATE uploads.uploads SET status = 'prepared', stamped_at = now(), read_at = now(), head_text = coalesce(head_text, ''), checks = $2 WHERE id = $1 AND status = 'uploaded'`,
    [id, JSON.stringify({ mode: 'inline-stub', type_by_content: contentType, sha256, virus_scan: 'not run (workers not deployed)' })]);
}

export interface UploadRow {
  id: string;
  user_id: string;
  status: string;
  course: string;
  semester: number;
  year: number;
  type: string;
  exam_type: string | null;
  title: string;
  original_name: string | null;
  content_type: string | null;
  size_bytes: string | null;
  bucket: string;
  object_key: string;
  published_bucket: string | null;
  published_key: string | null;
  /** standardized A4 PDF or re-encoded image made by the workers; null for Office files */
  cleaned_key: string | null;
  thumbnail_key: string | null;
  /** cleaned_key plus footer and metadata; null for Office files */
  final_key: string | null;
  submitted_at: Date | null;
  stamped_at: Date | null;
  footer_quote: string | null;
  footer_author: string | null;
  footer_unsure: boolean;
  head_text: string | null;
  readability: number | null;
  replaces: string | null;
  sha256: string | null;
  is_bundle: boolean;
  bundle_id: string | null;
  bundle_pages: number[] | null;
  page_heads: string[] | null;
  read_at: Date | null;
  effort: boolean;
  undo_until: Date | null;
  replaced_by: string | null;
  /** 0 = the whole course, null = not sure */
  module: number | null;
  /** only in the course folder */
  votes?: number;
  uploader_student_id: string | null;
  pages: number | null;
  rejection_reason: string | null;
  failure_reason: string | null;
  uploader_name: string | null;
  uploader_roles: string[];
  duplicate_of: string | null;
  checks: Record<string, unknown>;
  download_count: string;
  created_at: Date;
  decided_at: Date | null;
}

export async function getUpload(pool: Pool | PoolClient, id: string, lock = false): Promise<UploadRow | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const r = await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return r.rows[0];
}

export function isModerator(u: User): boolean {
  return u.roles.includes('moderator') || u.roles.includes('admin');
}

export function assertModerator(u: User, config: Config): void {
  if (!isModerator(u)) throw new HttpProblem(403, 'forbidden', 'Moderators only');
  if (config.web.moderationNeedsMfa && !u.mfa) {
    throw new HttpProblem(403, 'second_factor_required', 'Second factor required', 'Sign in again with your second factor (acr urn:crisper:mfa).');
  }
}

export function isTokenExempt(roles: string[], exempt: string[]): boolean {
  return roles.some((r) => exempt.includes(r));
}

/**
 * Approve: copy the cleaned file (the original when there is none) quarantine -> published (same key), then in ONE transaction: status, decision, audit,
 * upload.approved outbox event and the ledger earn request (skipped for token-exempt uploaders: teachers never earn).
 */
export async function approve(
  deps: { config: Config; pool: Pool; store: ObjectStore }, mod: User, id: string, how: { seen?: number[]; ticked?: string[]; replace?: boolean; together?: boolean } = {},
): Promise<void> {
  const { config, pool, store } = deps;
  assertModerator(mod, config);
  const pre = await getUpload(pool, id);
  if (!pre) throw new HttpProblem(404, 'not_found', 'Upload not found');
  if (pre.user_id === mod.sub) throw new HttpProblem(403, 'own_upload', 'Nobody approves their own upload');
  if (pre.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', `Upload is ${pre.status}`);
  if (config.prepMode === 'workers' && pre.checks.clamav !== 'ok') {
    throw new HttpProblem(409, 'not_scanned', 'This file was never scanned', 'It arrived before the file checks existed. Reject it and ask for a new upload.');
  }
  if (!pre.submitted_at || !pre.stamped_at) throw new HttpProblem(409, 'not_reviewable', 'This upload is not finished yet');
  // archive files published together by an admin on the server (src/tools/publish-archive.ts): only without any warning; the log says so
  if (!how.together) assertReviewed(pre, how.seen ?? [], how.ticked ?? []);
  else if (pre.user_id !== ARCHIVE_ID || !pre.read_at || warnings(pre).length) throw new HttpProblem(409, 'needs_review', 'A person has to look at this file');
  const slot = (u: UploadRow) => u.type === 'pyq' && !!u.exam_type && u.exam_type !== 'other';
  const taken = () => new HttpProblem(409, 'exists', 'This paper is already published', 'Publish this copy instead of it, or mark this one as a good effort.');
  if (slot(pre) && !how.replace && await paperAt(pool, pre.course, pre.year, pre.exam_type!)) throw taken();
  await store.copyObject(pre.bucket, publishKey(pre), config.publishedBucket, pre.object_key);
  await inTx(pool, async (c) => {
    const u = (await getUpload(c, id, true))!;
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    if (!u.stamped_at) throw new HttpProblem(409, 'not_reviewable', 'Somebody else is editing this file. Try again in a moment.');
    const before = slot(u) ? await paperAt(c, u.course, u.year, u.exam_type!) : undefined;
    if (before && !how.replace) throw taken();
    if (before) await c.query(`UPDATE uploads.uploads SET status = 'replaced', replaced_by = $2 WHERE id = $1`, [before.id, id]);
    await c.query(
      `UPDATE uploads.uploads SET status = 'approved', moderator_id = $2, decided_at = now(), published_bucket = $3, published_key = $4,
              claimed_by = NULL, claimed_at = NULL
        WHERE id = $1`, [id, mod.sub, config.publishedBucket, u.object_key]).catch((e: { code?: string }) => { throw e.code === '23505' ? taken() : e; });
    await c.query(`INSERT INTO moderation.decisions (upload_id, moderator_id, decision) VALUES ($1, $2, 'approved')`, [id, mod.sub]);
    await c.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id, detail) VALUES ($1, 'approve', $2, $3)`,
      [mod.sub, id, JSON.stringify({ ticked: warnings(u).map((w) => w.key), pages_seen: how.together ? 0 : pagesToSee(u).length, ...(how.together ? { together: true } : {}), ...(before ? { replaced: before.id } : {}) })]);
    // the archive is nobody: no message, no tokens
    const archive = u.user_id === ARCHIVE_ID;
    if (!archive) await c.query(`INSERT INTO ops.outbox (type, data) VALUES ('upload.approved', $1)`, [JSON.stringify({
      upload_id: id, user_id: u.user_id, moderator_id: mod.sub, course: u.course,
    })]);
    const exempt = archive || isTokenExempt(u.uploader_roles, config.ledger.exemptRoles);
    await c.query(
      `INSERT INTO ops.ledger_requests (upload_id, user_id, reason, idempotency_key, state, settled_at)
       VALUES ($1, $2, 'upload_approved', $3, $4, CASE WHEN $4 = 'exempt' THEN now() END) ON CONFLICT (upload_id) DO NOTHING`,
      [id, u.user_id, `upload_approved:${id}`, exempt ? 'exempt' : 'pending']);
  });
}

export const EFFORTS_PER_WEEK = 3;
/**
 * Red, or yellow with `effort`: a good copy, but a better one is published. Yellow pays one token, at most three times per student in a
 * calendar week (UTC, from Monday), and the reason the student reads says so: it must not sound like a punishment.
 * Either can be undone for a day; until then the event and the token are held back. Returns whether a token is on its way.
 */
export async function reject(deps: { config: Config; pool: Pool }, mod: User, id: string, reason: string, effort = false, wait = 4): Promise<{ token: boolean }> {
  const { config, pool } = deps;
  assertModerator(mod, config);
  let why = reason.trim();
  if (why.length < 3 || why.length > 500) throw new HttpProblem(400, 'invalid_request', 'Please give a reason (3 to 500 characters)');
  return inTx(pool, async (c) => {
    const u = await lockForReview(c, mod, id, wait);
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    if (effort && u.type !== 'pyq') throw new HttpProblem(409, 'only_papers', 'Good effort is for question papers');
    let token = false;
    if (effort && u.user_id !== ARCHIVE_ID && !isTokenExempt(u.uploader_roles, config.ledger.exemptRoles)) {
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('effort:' || $1))`, [u.user_id]);         // two moderators at once must not pay a fourth one
      const week = await c.query(
        `SELECT 1 FROM ops.ledger_requests WHERE user_id = $1 AND reason = 'upload_effort' AND created_at >= date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [u.user_id]);
      token = week.rowCount! < EFFORTS_PER_WEEK;
      why += token ? ' Thank you for the effort: you get 1 token.' : ` Thank you for the effort. No token this time: ${EFFORTS_PER_WEEK} a week is the limit, and it starts again on Monday.`;
    }
    await c.query(
      `UPDATE uploads.uploads SET status = 'rejected', moderator_id = $2, decided_at = now(), rejection_reason = $3, effort = $4, undo_until = now() + interval '1 day',
              claimed_by = NULL, claimed_at = NULL WHERE id = $1`, [id, mod.sub, why, effort]);
    await c.query(`INSERT INTO moderation.decisions (upload_id, moderator_id, decision, reason) VALUES ($1, $2, 'rejected', $3)`, [id, mod.sub, why]);
    await c.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id, detail) VALUES ($1, $4, $2, $3)`, [mod.sub, id, JSON.stringify({ reason: why }), effort ? 'effort' : 'reject']);
    if (u.user_id !== ARCHIVE_ID) await c.query(`INSERT INTO ops.outbox (type, data, not_before) VALUES ('upload.rejected', $1, now() + interval '1 day')`, [JSON.stringify({
      upload_id: id, user_id: u.user_id, moderator_id: mod.sub, reason: why,
    })]);
    if (!token) return { token };
    await c.query(
      `INSERT INTO ops.ledger_requests (upload_id, user_id, reason, idempotency_key, state, next_attempt_at)
       VALUES ($1, $2, 'upload_effort', $3, 'pending', now() + interval '1 day') ON CONFLICT (upload_id) DO NOTHING`, [id, u.user_id, `upload_effort:${id}`]);
    return { token };
  });
}

/** The published paper of a course, year and exam, if there is one. */
export async function paperAt(pool: Pool | PoolClient, course: string, year: number, exam: string): Promise<UploadRow | undefined> {
  return (await pool.query<UploadRow>(
    `SELECT * FROM uploads.uploads WHERE type = 'pyq' AND status = 'approved' AND course = $1 AND year = $2 AND exam_type = $3 AND exam_type <> 'other' ORDER BY decided_at DESC LIMIT 1`, [course, year, exam])).rows[0];
}

/** Decidable now, by somebody else than the uploader. The slow lane reads a file first; when it pauses, the file appears after 15 minutes anyway. */
export const WAITING = `status = 'prepared' AND submitted_at IS NOT NULL AND stamped_at IS NOT NULL AND user_id <> $1
  AND (read_at IS NOT NULL OR submitted_at < now() - interval '15 minutes')`;

export async function waitingCourses(pool: Pool, sub: string): Promise<{ code: string; title: string; waiting: number; papers: number; oldest: Date }[]> {
  return (await pool.query(
    `SELECT u.course AS code, coalesce(max(c.title), '') AS title, count(*)::int AS waiting, count(*) FILTER (WHERE u.type = 'pyq')::int AS papers, min(u.submitted_at) AS oldest
       FROM uploads.uploads u LEFT JOIN catalogue.courses c ON c.code = u.course
      WHERE ${WAITING} GROUP BY u.course ORDER BY waiting DESC, oldest`, [sub])).rows;
}

/** A moderator changes the printed name or quote. The workers print it again (stamped_at NULL) before the file can be approved. */
export async function editFooter(deps: { config: Config; pool: Pool }, mod: User, id: string, name: string, quote: string): Promise<void> {
  assertModerator(mod, deps.config);
  const clean = (t: string) => t.trim().replace(/\s+/g, ' ');
  const [author, text] = [clean(name), clean(quote)];
  if (!author || author.length > 60) throw new HttpProblem(400, 'invalid_request', 'Name: 1 to 60 characters');
  if (!text || text.length > 200) throw new HttpProblem(400, 'invalid_request', 'Quote: 1 to 200 characters');
  if (!fits(author, text)) throw new HttpProblem(400, 'invalid_request', TOO_LONG);
  if (hasBlocked(`${author}\n${text}`)) throw new HttpProblem(400, 'invalid_request', 'Please use clean language');
  await inTx(deps.pool, async (c) => {
    const u = await getUpload(c, id, true);
    if (!u) throw new HttpProblem(404, 'not_found', 'Upload not found');
    if (u.user_id === mod.sub) throw new HttpProblem(403, 'own_upload', 'Nobody decides on their own upload');
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    if (u.footer_author === author && u.footer_quote === text) return;
    await c.query(`UPDATE uploads.uploads SET footer_author = $2, footer_quote = $3, footer_unsure = $5, stamped_at = CASE WHEN $4 THEN NULL ELSE stamped_at END WHERE id = $1`,
      [id, author, text, deps.config.prepMode === 'workers', rate(`${author}\n${text}`) === 'unsure']);
    // no names here: this log can never be changed, not even when a person is deleted
    await c.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id, detail) VALUES ($1, 'edit_footer', $2, $3)`,
      [mod.sub, id, JSON.stringify({ name_changed: u.footer_author !== author, ...(u.footer_quote !== text ? { quote: { from: u.footer_quote, to: text } } : {}) })]);
  });
}

/** The object that is (or would be) published, its type, and the name it is downloaded under. */
export const publishKey = (u: UploadRow): string => u.final_key ?? u.cleaned_key ?? u.object_key;
export const publishType = (u: UploadRow): string => (u.cleaned_key && typeof u.checks.cleaned_type === 'string' ? u.checks.cleaned_type : u.content_type ?? 'application/octet-stream');
const EXT: Record<string, string> = {
  'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};
export const extOf = (type: string): string => EXT[type] ?? 'bin';
export const safeName = (s: string): string => s.normalize('NFKD').replace(/[^\w.\- ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'file';
export const fileName = (u: UploadRow): string => `${safeName(u.title.startsWith(u.course) ? u.title : `${u.course} ${u.title}`)}.${extOf(publishType(u))}`;

/** The red number on "Manage requests". */
export async function countWaiting(pool: Pool, sub: string): Promise<number> {
  return UUID_RE.test(sub) ? (await pool.query<{ n: number }>(`SELECT (SELECT count(*) FROM uploads.uploads WHERE ${WAITING})::int + (SELECT count(*) FROM uploads.links WHERE status = 'waiting' AND user_id <> $1)::int AS n`, [sub])).rows[0]?.n ?? 0 : 0;
}

export interface SearchQuery {
  q?: string;
  course?: string;
  semester?: number;
  year?: number;
  type?: string;
  /** one side of the site: papers, or everything else */
  side?: 'pyq' | 'material';
  limit?: number;
  offset?: number;
}

/**
 * Published items, newest first, or ranked by relevance when q is given: full text (simple config, prefix matching)
 * OR trigram similarity, so a misspelt word ("algoritms", "opertaing") still finds the paper.
 */
export async function searchPublished(pool: Pool, s: SearchQuery): Promise<{ items: UploadRow[]; total: number }> {
  const where = [`status = 'approved'`];
  const args: unknown[] = [];
  const add = (v: unknown) => { args.push(v); return `$${args.length}`; };
  let rank = 'decided_at';
  const q = (s.q ?? '').trim().slice(0, 100);
  if (q) {
    const words = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 8);
    const prefix = words.length ? words.map((w) => `${w.replace(/'/g, '')}:*`).join(' & ') : '';
    const pq = add(prefix);
    const lq = add(q.toLowerCase());
    where.push(`((${pq} <> '' AND search_doc @@ to_tsquery('simple', ${pq})) OR word_similarity(${lq}, lower(title || ' ' || course)) > 0.35)`);
    rank = `(CASE WHEN ${pq} <> '' THEN ts_rank(search_doc, to_tsquery('simple', ${pq})) ELSE 0 END + word_similarity(${lq}, lower(title || ' ' || course)))`;
  }
  if (s.course) where.push(`course = ${add(s.course.toUpperCase())}`);
  if (s.semester) where.push(`semester = ${add(s.semester)}`);
  if (s.year) where.push(`year = ${add(s.year)}`);
  if (s.type) where.push(`type = ${add(s.type)}`);
  if (s.side) where.push(s.side === 'pyq' ? `type = 'pyq'` : `type <> 'pyq'`);
  const w = where.join(' AND ');
  const total = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM uploads.uploads WHERE ${w}`, args);
  const items = await pool.query<UploadRow>(
    `SELECT * FROM uploads.uploads WHERE ${w} ORDER BY ${rank} DESC, id LIMIT ${add(Math.min(s.limit ?? 20, 100))} OFFSET ${add(s.offset ?? 0)}`, args);
  return { items: items.rows, total: Number(total.rows[0]!.n) };
}

export async function countDownload(pool: Pool, id: string): Promise<void> {
  await pool.query(`UPDATE uploads.uploads SET download_count = download_count + 1 WHERE id = $1`, [id]);
}

export interface MyUpload extends UploadRow {
  ledger_state: string | null;
  ledger_amount: number | null;
}

export async function myUploads(pool: Pool, sub: string): Promise<MyUpload[]> {
  if (!UUID_RE.test(sub)) return [];
  const r = await pool.query<MyUpload>(
    `SELECT u.*, l.state AS ledger_state, l.amount AS ledger_amount
       FROM uploads.uploads u LEFT JOIN ops.ledger_requests l ON l.upload_id = u.id
      WHERE u.user_id = $1 AND u.submitted_at IS NOT NULL ORDER BY u.created_at DESC LIMIT 100`, [sub]);
  return r.rows;
}

export type Window = 'week' | 'month' | 'all';

export interface LeaderRow {
  user_id: string;
  name: string | null;
  tokens: number;
  approved: number;
}

/**
 * Rankings from settled earn requests (paid by the ledger, or "would earn" in stub mode) plus approved-upload counts.
 * Never changes tokens. Later it could be fed by the ledger's events.
 */
export async function leaderboard(pool: Pool, window: Window, limit = 25): Promise<LeaderRow[]> {
  const since = window === 'week' ? `now() - interval '7 days'` : window === 'month' ? `now() - interval '30 days'` : `'-infinity'::timestamptz`;
  const r = await pool.query<LeaderRow>(
    `SELECT l.user_id, max(u.uploader_name) AS name, coalesce(sum(l.amount), 0)::int AS tokens, count(*) FILTER (WHERE l.reason = 'upload_approved')::int AS approved
       FROM ops.ledger_requests l JOIN uploads.uploads u ON u.id = l.upload_id
      WHERE l.state IN ('done', 'stubbed') AND l.settled_at >= ${since}
      GROUP BY l.user_id ORDER BY tokens DESC, approved DESC, l.user_id LIMIT $1`, [limit]);
  return r.rows;
}
