import { randomUUID, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Config } from '../config.js';
import { HttpProblem } from '../problem.js';
import type { ObjectStore } from '../storage/object-store.js';
import { WAITING, assertModerator, getUpload, inTx, publishType, type UploadRow, type User } from './service.js';

/** Rules of the review: what a moderator must have seen and ticked, undo, corrections, cutting again, and the reading queue. */

export interface Warning { key: string; text: string }
const pagesText = (p: number[]) => `page ${p.join(', ')}`;
interface BundleNote { part?: number; of?: number; removed?: number[]; moved?: boolean; app_saw?: number }

const SIGNS: Record<string, string> = { isbn: 'ISBN', rights: '"all rights reserved"', site: 'name of a download site', publisher: 'name of a publisher', long: 'very long' };

/** Each of these has to be ticked before a file can be published. Plain facts (part 2 of 3, made from photos) are not in here. */
export function warnings(u: UploadRow): Warning[] {
  const b = (u.checks.bundle ?? {}) as BundleNote;
  const words = Array.isArray(u.checks.word_pages) ? (u.checks.word_pages as number[]) : [];
  const signs = Array.isArray(u.checks.book_signs) ? (u.checks.book_signs as string[]) : [];
  return [
    u.duplicate_of && { key: 'twin', text: 'This exact file was sent before.' },
    words.length ? { key: 'words', text: `Possibly vulgar words on ${pagesText(words)}. I read them.` } : u.checks.language && { key: 'words', text: 'The text contains a word that may be vulgar. I read it.' },
    typeof u.checks.new_course === 'string' && { key: 'course', text: `${u.course} is not in our list of courses. The student calls it "${u.checks.new_course}". I checked the code and the name, or corrected them.` },
    u.footer_unsure && { key: 'footer', text: 'The language check is not sure about the name or the quote. They are fine.' },
    b.removed?.length && { key: 'removed', text: `The student removed ${pagesText(b.removed)}. Nothing important is missing.` },
    b.moved && { key: 'cuts', text: `The app saw ${b.app_saw} paper${b.app_saw === 1 ? '' : 's'}, the student cut it differently. The cuts are right.` },
    b.app_saw && !b.part && { key: 'cuts', text: `The app saw ${b.app_saw} papers in this file, the student says it is one. It is one paper.` },
    (u.checks.read === 'failed' || !u.read_at) && { key: 'unread', text: 'The computer has not read this file, so nothing was checked for vulgar words. I did.' },
    u.readability !== null && u.readability < 40 && { key: 'blurry', text: `The computer can hardly read this (${u.readability} of 100): handwritten, or blurry. It is still useful.` },
    u.type !== 'pyq' && (u.type === 'book' || signs.length > 0) && { key: 'share', text: `${signs.length ? `This may be a commercial book (${signs.map((k) => SIGNS[k] ?? k).join(', ')}). ` : ''}I checked that we may share this.` },
    u.checks.off_topic === true && { key: 'topic', text: `Hardly any word from the syllabus of ${u.course} appears in this file. It does belong to this course.` },
    /officedocument/.test(u.content_type ?? '') && { key: 'office', text: 'Word and PowerPoint files have no preview, and nobody checked the words in it. I opened it.' },
  ].filter((w): w is Warning => !!w);
}

/** What a moderator confirms for every file, also when the computer found nothing. */
export function points(u: UploadRow): Warning[] {
  const paper = u.type === 'pyq';
  return [
    { key: 'right', text: paper ? 'The course, the exam and the year are right.' : 'The course and the folder are right.' },
    { key: 'whole', text: 'It is complete and can be read: no page is missing, cut off or blurred.' },
    { key: 'clean', text: paper ? 'It is only the question paper: no answers, and no private details of other people.' : 'It is useful study material without private details of other people.' },
  ];
}

/** Pages that must have been on the moderator's screen: all of them, or for long files the first, the last, some between and every page with a warning. */
export function pagesToSee(u: UploadRow): number[] {
  if (!u.cleaned_key || publishType(u) !== 'application/pdf') return [];
  const n = u.pages ?? 1;
  if (n <= 20) return Array.from({ length: n }, (_, i) => i + 1);
  const words = Array.isArray(u.checks.word_pages) ? (u.checks.word_pages as number[]) : [];
  return [...new Set([1, 2, 3, 4, 5].map((k) => Math.round(1 + ((n - 1) * k) / 6)).concat(1, n, words.filter((p) => p >= 1 && p <= n)))].sort((a, b) => a - b);
}

/** Refuses an approval that skipped something. The page does not offer it either; this is for everything else that can send a request. */
export function assertReviewed(u: UploadRow, seen: number[], ticked: string[]): void {
  const left = pagesToSee(u).filter((p) => !seen.includes(p));
  if (left.length) throw new HttpProblem(409, 'not_seen', 'Please look at every page first', `Not seen yet: ${pagesText(left.slice(0, 20))}.`);
  const open = [...points(u), ...warnings(u)].filter((w) => !ticked.includes(w.key));
  if (open.length) throw new HttpProblem(409, 'not_ticked', 'Please tick every point first', open.map((w) => w.text).join(' '));
}

/** Loads and locks an upload that this moderator may decide on. */
export async function lockForReview(c: PoolClient, mod: User, id: string, seconds = 4): Promise<UploadRow> {
  await c.query(`SET LOCAL lock_timeout = '${Math.floor(seconds)}s'`);                        // the workers hold the row while they read a file
  const u = await getUpload(c, id, true).catch((e: { code?: string }) => { throw e.code === '55P03' ? new HttpProblem(409, 'busy', 'The computer is working on this file', 'Try again in a minute.') : e; });
  if (!u) throw new HttpProblem(404, 'not_found', 'Upload not found');
  if (u.user_id === mod.sub) throw new HttpProblem(403, 'own_upload', 'Nobody decides on their own upload');
  return u;
}
const audit = (c: PoolClient, mod: User, action: string, id: string, detail: unknown) =>
  c.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id, detail) VALUES ($1, $2, $3, $4)`, [mod.sub, action, id, JSON.stringify(detail)]);

/** Takes back a yellow or red mark within a day. Its event and its token were held back until now, so nothing has to be reversed. */
export async function undo(deps: { config: Config; pool: Pool }, mod: User, id: string): Promise<void> {
  assertModerator(mod, deps.config);
  await inTx(deps.pool, async (c) => {
    const u = await lockForReview(c, mod, id);
    if (u.status !== 'rejected' || !u.undo_until || u.undo_until <= new Date()) throw new HttpProblem(409, 'too_late', 'This can no longer be undone');
    const sent = await c.query(`SELECT 1 FROM ops.ledger_requests WHERE upload_id = $1 AND state NOT IN ('pending', 'exempt')`, [id]);
    if (sent.rowCount) throw new HttpProblem(409, 'too_late', 'The token for this one is paid already');
    await c.query(`DELETE FROM ops.ledger_requests WHERE upload_id = $1`, [id]);
    await c.query(`DELETE FROM ops.outbox WHERE type = 'upload.rejected' AND sent_at IS NULL AND data->>'upload_id' = $1`, [id]);
    await c.query(`DELETE FROM moderation.decisions WHERE upload_id = $1`, [id]);
    await c.query(`UPDATE uploads.uploads SET status = 'prepared', moderator_id = NULL, decided_at = NULL, rejection_reason = NULL, effort = false, undo_until = NULL WHERE id = $1`, [id]);
    await audit(c, mod, 'undo', id, { was: u.effort ? 'effort' : 'rejected', reason: u.rejection_reason });
  });
}
export async function undoable(pool: Pool, sub: string): Promise<UploadRow[]> {
  return (await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE status = 'rejected' AND undo_until > now() AND user_id <> $1 ORDER BY decided_at DESC LIMIT 50`, [sub])).rows;
}

/** A wrong course, exam or year is corrected instead of rejected. The title is printed in the PDF's metadata, so the workers stamp the file again. */
export async function editDetails(deps: { config: Config; pool: Pool }, mod: User, id: string, to: { course: string; exam: string; year: number; title: string; semester: number }): Promise<void> {
  assertModerator(mod, deps.config);
  await inTx(deps.pool, async (c) => {
    const u = await lockForReview(c, mod, id);
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    if (u.type !== 'pyq') throw new HttpProblem(409, 'not_a_paper', 'Only question papers have an exam');
    if (u.course === to.course && u.exam_type === to.exam && u.year === to.year) return;
    await c.query(`UPDATE uploads.uploads SET course = $2, exam_type = $3, year = $4, title = $5, semester = $6, replaces = NULL, checks = CASE WHEN course = $2 THEN checks ELSE checks - 'new_course' END, stamped_at = CASE WHEN $7 THEN NULL ELSE stamped_at END WHERE id = $1`,
      [id, to.course, to.exam, to.year, to.title, to.semester, deps.config.prepMode === 'workers']);
    await audit(c, mod, 'edit_details', id, { from: { course: u.course, exam: u.exam_type, year: u.year }, to: { course: to.course, exam: to.exam, year: to.year } });
  });
}

/** The same for course material: folder, module, title. */
export async function editMaterial(deps: { config: Config; pool: Pool }, mod: User, id: string, to: { course: string; type: string; module: number | null; year: number; title: string; semester: number }): Promise<void> {
  assertModerator(mod, deps.config);
  await inTx(deps.pool, async (c) => {
    const u = await lockForReview(c, mod, id);
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_reviewable', 'Somebody else has already decided this one');
    if (u.type === 'pyq') throw new HttpProblem(409, 'a_paper', 'This is a question paper');
    const pick = (x: typeof to | UploadRow) => ({ course: x.course, type: x.type, module: x.module, year: x.year, title: x.title });
    if (JSON.stringify(pick(u)) === JSON.stringify(pick(to))) return;
    // the comparison with the syllabus was made for the old course
    await c.query(`UPDATE uploads.uploads SET course = $2, type = $3, module = $4, year = $5, title = $6, semester = $7, checks = CASE WHEN course = $2 THEN checks ELSE checks - 'off_topic' - 'new_course' END,
                          stamped_at = CASE WHEN $8 THEN NULL ELSE stamped_at END WHERE id = $1`, [id, to.course, to.type, to.module, to.year, to.title, to.semester, deps.config.prepMode === 'workers']);
    await audit(c, mod, 'edit_details', id, { from: pick(u), to: pick(to) });
  });
}

export interface Cuts { source: UploadRow; parts: number[][]; removed: number[] }
/** The file a paper was cut from, its papers that are still undecided, and the pages nobody uses. Pages of decided papers are out of reach. */
export async function cutsOf(c: Pool | PoolClient, u: UploadRow, lock = false): Promise<Cuts & { open: UploadRow[] }> {
  if (!u.bundle_id) return { source: u, open: [u], parts: [Array.from({ length: u.pages ?? 1 }, (_, i) => i + 1)], removed: [] };
  const source = (await getUpload(c, u.bundle_id, lock))!;
  const all = (await c.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE bundle_id = $1 ORDER BY bundle_pages[1], id ${lock ? 'FOR UPDATE' : ''}`, [source.id])).rows;
  const open = all.filter((x) => x.submitted_at && x.status === 'prepared');
  const used = new Set(all.filter((x) => x.submitted_at).flatMap((x) => x.bundle_pages!));
  return { source, open, parts: open.map((x) => x.bundle_pages!), removed: Array.from({ length: source.pages ?? 1 }, (_, i) => i + 1).filter((p) => !used.has(p)) };
}

/**
 * A moderator cuts a bundle again. Every new list of pages continues the undecided paper it shares most pages with (course, name and quote stay); what is
 * left over becomes a new paper of the same student; papers without pages disappear. The workers then cut, print and read them again.
 */
export async function recut(deps: { config: Config; pool: Pool; store: ObjectStore }, mod: User, id: string, parts: unknown): Promise<number> {
  assertModerator(mod, deps.config);
  const gone: UploadRow[] = [];
  const count = await inTx(deps.pool, async (c) => {
    const u = await lockForReview(c, mod, id);
    if (u.status !== 'prepared' || !u.submitted_at || u.type !== 'pyq' || publishType(u) !== 'application/pdf') throw new HttpProblem(409, 'not_reviewable', 'This file cannot be cut');
    const now = await cutsOf(c, u, true);
    const free = new Set([...now.parts.flat(), ...now.removed]);
    const lists = Array.isArray(parts) && parts.length <= 60 && parts.every((p) => Array.isArray(p) && p.length) ? (parts as number[][]) : [];
    const flat = lists.flat();
    if (!flat.length || new Set(flat).size !== flat.length || flat.some((p) => !free.has(p))) throw new HttpProblem(400, 'invalid_request', 'These pages do not fit the file');
    if (JSON.stringify(lists) === JSON.stringify(now.parts)) return 0;

    const whole = now.source;
    if (whole.id === u.id) {
      // it was a file of its own: from now on it is the bundle its papers are cut from
      await c.query(`DELETE FROM uploads.upload_texts WHERE upload_id = $1`, [u.id]);
      await c.query(`UPDATE uploads.uploads SET is_bundle = true, submitted_at = NULL WHERE id = $1`, [u.id]);
    }
    const old = whole.id === u.id ? [] : [...now.open];
    const shares = (x: UploadRow, l: number[]) => l.filter((p) => x.bundle_pages!.includes(p)).length;
    for (const [i, l] of lists.entries()) {
      const best = [...old].sort((a, b) => shares(b, l) - shares(a, l))[0];
      const keep = best && shares(best, l) ? best : undefined;
      const note = JSON.stringify({ bundle: { part: i + 1, of: lists.length, name: whole.original_name, by_moderator: true } });
      const sha = createHash('sha256').update(`${whole.sha256}:${l.join(',')}`).digest('hex');
      if (keep) {
        old.splice(old.indexOf(keep), 1);
        if (JSON.stringify(keep.bundle_pages) === JSON.stringify(l)) continue;           // untouched
        await c.query(`DELETE FROM uploads.upload_texts WHERE upload_id = $1`, [keep.id]);
        await c.query(`UPDATE uploads.uploads SET status = 'uploaded', bundle_pages = $2, sha256 = $3, checks = $4, stamped_at = NULL, read_at = NULL, readability = NULL, head_text = NULL WHERE id = $1`, [keep.id, l, sha, note]);
        continue;
      }
      const like = now.open.find((x) => x.bundle_pages && shares(x, l)) ?? u;
      const nid = randomUUID();
      await c.query(
        `INSERT INTO uploads.uploads (id, user_id, status, course, semester, year, type, exam_type, title, original_name, content_type, size_bytes, bucket, object_key, sha256, uploader_name, uploader_roles,
                                      uploader_student_id, footer_quote, footer_author, footer_unsure, submitted_at, bundle_id, bundle_pages, checks)
         SELECT $2, user_id, 'uploaded', course, semester, year, type, exam_type, title, original_name, content_type, size_bytes, bucket, $3, $4, uploader_name, uploader_roles,
                uploader_student_id, footer_quote, footer_author, footer_unsure, $5, $6, $7, $8 FROM uploads.uploads WHERE id = $1`,
        [like.id, nid, `${whole.object_key}-${nid.slice(0, 8)}`, sha, u.submitted_at, whole.id, l, note]);
    }
    for (const x of old) {
      await c.query(`DELETE FROM uploads.upload_texts WHERE upload_id = $1`, [x.id]);
      await c.query(`UPDATE uploads.uploads SET duplicate_of = NULL WHERE duplicate_of = $1`, [x.id]);
      await c.query(`DELETE FROM uploads.uploads WHERE id = $1`, [x.id]);
      gone.push(x);
    }
    await audit(c, mod, 'recut', whole.id, { from: now.parts, to: lists, upload: id });
    return lists.length;
  });
  for (const x of gone) for (const k of ['', '.clean', '.thumb', '.final']) await deps.store.deleteObject(x.bucket, `${x.object_key}${k}`).catch(() => undefined);
  return count;
}

export interface QueueItem { id: string; title: string; course: string; pages: number; who: string; thumb: boolean }
/** Measured on 8 older cores: 39 scanned pages a minute with four running at once. Text pages take almost no time, so this is the upper end. */
export const PAGES_PER_MINUTE = 39;
/** Sent, but not read by the computer yet; same order as read_next() in the workers. */
export async function readingQueue(pool: Pool, sub: string): Promise<QueueItem[]> {
  return (await pool.query<QueueItem>(
    `SELECT id, title, course, coalesce(pages, 1) AS pages, coalesce(uploader_student_id, uploader_name, 'unknown') AS who, thumbnail_key IS NOT NULL AS thumb FROM uploads.uploads
      WHERE status = 'prepared' AND submitted_at IS NOT NULL AND read_at IS NULL AND user_id <> $1
      ORDER BY queue_pos NULLS LAST, (type = 'pyq') DESC, coalesce(pages, 1) - extract(epoch FROM now() - submitted_at) / 60, submitted_at LIMIT 200`, [sub])).rows;
}
/** Which of these files the computer reads at this moment: the workers keep the row locked as long as they read. */
export async function readingNow(pool: Pool, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  return inTx(pool, async (c) => {
    const free = new Set((await c.query<{ id: string }>(`SELECT id FROM uploads.uploads WHERE id = ANY ($1::uuid[]) FOR KEY SHARE SKIP LOCKED`, [ids])).rows.map((r) => r.id));
    const still = (await c.query<{ id: string }>(`SELECT id FROM uploads.uploads WHERE id = ANY ($1::uuid[]) AND status = 'prepared' AND read_at IS NULL`, [ids])).rows;
    return new Set(still.map((r) => r.id).filter((id) => !free.has(id)));
  });
}
export async function orderQueue(deps: { config: Config; pool: Pool }, mod: User, ids: string[]): Promise<void> {
  assertModerator(mod, deps.config);
  // rows the workers are reading right now are locked and need no place any more
  await deps.pool.query(
    `UPDATE uploads.uploads u SET queue_pos = x.n FROM (SELECT q.id, array_position($1::uuid[], q.id) AS n FROM uploads.uploads q
       WHERE q.id = ANY ($1::uuid[]) AND q.status = 'prepared' AND q.read_at IS NULL AND q.user_id <> $2 FOR UPDATE SKIP LOCKED) x WHERE u.id = x.id`, [ids, mod.sub]);
}

/** Pages the computer really looks at: a long scan is read in samples (ocr_sample in the workers). Turning the other pages costs little. */
export const readingWork = (pages: number): number => Math.min(pages, 17) + pages / 40;
/** The worker looks at this once a second, stops, and lets go of the file. */
export const stopReading = (pool: Pool, id: string) => pool.query(`UPDATE uploads.reading SET stop = true WHERE upload_id = $1`, [id]);
export async function progressOf(pool: Pool): Promise<Map<string, number>> {
  return new Map((await pool.query<{ upload_id: string; p: number }>(`SELECT upload_id, CASE WHEN total > 0 THEN least(99, done * 100 / total) ELSE 0 END AS p FROM uploads.reading`)).rows.map((r) => [r.upload_id, r.p]));
}
/** To the end of the queue, or to the place it has in `order`, also when the computer is reading it: it begins again when its turn comes. */
export async function pushBack(deps: { config: Config; pool: Pool }, mod: User, id: string, order: string[] = []): Promise<void> {
  assertModerator(mod, deps.config);
  await stopReading(deps.pool, id);
  await inTx(deps.pool, async (c) => {
    const u = await lockForReview(c, mod, id, 15);
    if (u.status !== 'prepared' || u.read_at) throw new HttpProblem(409, 'read_already', 'The computer has read this file already');
    const others = (await readingQueue(deps.pool, mod.sub)).map((x) => x.id).filter((x) => x !== id);
    await c.query(`UPDATE uploads.uploads u SET queue_pos = x.n FROM (SELECT q.id, array_position($1::uuid[], q.id) AS n FROM uploads.uploads q
      WHERE q.id = ANY ($1::uuid[]) AND q.status = 'prepared' AND q.read_at IS NULL AND q.user_id <> $2 FOR UPDATE SKIP LOCKED) x WHERE u.id = x.id`, [order.includes(id) ? [...order, ...others.filter((x) => !order.includes(x))] : [...others, id], mod.sub]);
    await audit(c, mod, 'queue_back', id, { title: u.title });
  });
}

/** Waiting in one course: old ones first so that nobody waits for ever, then the most readable. */
export async function waitingIn(pool: Pool, course: string, sub: string): Promise<UploadRow[]> {
  return (await pool.query<UploadRow>(
    `SELECT * FROM uploads.uploads WHERE ${WAITING} AND course = $2
      ORDER BY (submitted_at < now() - interval '3 days') DESC, readability DESC NULLS LAST, submitted_at, id LIMIT 300`, [sub, course])).rows;
}
