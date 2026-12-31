import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { academicYear, getCourse, normalizeCode } from '../catalogue/service.js';
import {
  EXAM_TYPES, MATERIAL_TYPES, UPLOAD_EXAMS, UUID_RE, studentId, createUpload, displayName, fileName, inTx, isTokenExempt, paperAt, prepareInline, publishKey, publishType, type UploadRow, validateMeta,
} from '../content/service.js';
import { createHash, randomUUID } from 'node:crypto';
import { findStarts, guessBatch, slot, type KnownCourse } from '../content/guess.js';
import { hasBlocked, rate } from '../content/language.js';
import { checkModule, modulesOf } from '../content/material.js';
import { HttpProblem } from '../problem.js';
import type { ObjectStore } from '../storage/object-store.js';
import type { Session } from './auth.js';
import { EXAM_LABEL, FAILURE_TEXT, TYPE_LABEL } from './layout.js';

/** Raise it when the guidelines change in a way people must read again. */
const GUIDELINES_VERSION = 1;
const MAX_BATCH = 20;
/** papers in the pop-up once bundles are taken apart */
const MAX_PAPERS = 60;

export const QUOTES = [
  'Stay curious.', 'Small steps still climb mountains.', 'Read the question twice.', 'Progress over perfection.', 'Someone did this before you. So can you.',
  'Future you says thanks.', 'Start before you feel ready.', 'One more problem, then sleep.', 'Share what you know.', 'Doubt it, then derive it.',
  'Consistency beats cramming.', 'Mistakes are proof you tried.', 'Keep it simple, keep it true.', 'Coffee, chaos, clarity.', 'Learn it once, teach it twice.',
  'The answer is usually in the units.', 'Pass it on to your juniors.', 'Made with late nights and good friends.', 'Breathe. You have prepared for this.', 'Good notes travel far.',
];

export interface DraftDeps {
  config: Config;
  pool: Pool;
  readPool: Pool;
  store: ObjectStore;
  streamFile(reply: FastifyReply, bucket: string, key: string, u: UploadRow, disposition: 'attachment' | 'inline'): Promise<FastifyReply>;
}

/** JSON routes behind the upload pop-up (public/assets/upload.js). Same session cookie as the pages; every change needs the x-csrf header. */
/** Checks course and year the same way for the uploader and for a moderator who corrects them. */
async function courseFacts(pool: Pool, code: string, year: number): Promise<{ course: string; name: string; year: number; semester: number; known: boolean }> {
  const course = normalizeCode(code);
  const known = await getCourse(pool, course);
  if (!known && !/^[A-Z]{2,4}\d{3}$/.test(course)) throw new HttpProblem(400, 'invalid_request', 'Choose the course', 'Pick a course from the list, or type a code like CSL207.');
  if (!Number.isInteger(year) || year < 2010 || year > new Date().getUTCFullYear()) throw new HttpProblem(400, 'invalid_request', 'Check the academic year');
  const sem = await pool.query<{ n: number }>(`SELECT min(semester)::int AS n FROM catalogue.course_offerings WHERE course_code = $1 AND semester > 0`, [course]);
  return { course, name: known?.title ?? course, year, semester: sem.rows[0]?.n ?? 0, known: !!known };
}
const paperTitle = (name: string, exam: string, year: number) => `${name} ${EXAM_LABEL[exam] ?? 'exam'} ${academicYear(year)}`;
export async function materialFacts(pool: Pool, b: Record<string, unknown>): Promise<{ course: string; type: string; module: number | null; year: number; title: string; semester: number }> {
  const f = await courseFacts(pool, String(b.course ?? ''), Number(b.year));
  const type = String(b.type ?? '');
  const title = String(b.title ?? '').trim().replace(/\s+/g, ' ');
  if (!(MATERIAL_TYPES as readonly string[]).includes(type)) throw new HttpProblem(400, 'invalid_request', 'Choose the folder');
  if (title.length < 3 || title.length > 200 || hasBlocked(title)) throw new HttpProblem(400, 'invalid_request', 'Title: 3 to 200 characters, in clean language');
  return { course: f.course, type, module: await checkModule(pool, f.course, b.module), year: f.year, title, semester: f.semester };
}
export async function paperFacts(pool: Pool, code: string, exam: string, year: number): Promise<{ course: string; exam: string; year: number; title: string; semester: number }> {
  const f = await courseFacts(pool, code, year);
  if (!(EXAM_TYPES as readonly string[]).includes(exam)) throw new HttpProblem(400, 'invalid_request', 'Choose the exam');
  return { course: f.course, exam, year, title: paperTitle(f.name, exam, year), semester: f.semester };
}

export function draftRoutes(app: FastifyInstance, d: DraftDeps): void {
  const { config, pool, store } = d;
  const who = (req: FastifyRequest, change = false): Session => {
    if (!req.session) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
    if (change && req.headers['x-csrf'] !== req.session.csrf) throw new HttpProblem(403, 'csrf', 'Your session changed. Reload the page.');
    return req.session;
  };
  const mine = async (s: Session, id: string): Promise<UploadRow> => {
    const r = UUID_RE.test(id) ? await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = $1 AND user_id = $2 AND submitted_at IS NULL`, [id, s.sub]) : undefined;
    if (!r?.rows[0]) throw new HttpProblem(404, 'not_found', 'This upload is gone. Please add the file again.');
    return r.rows[0];
  };
  const wrap = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      reply.header('cache-control', 'no-store');
      return await fn(req, reply);
    } catch (err) {                                                     // problem+json for the script, not the HTML error page
      const e = err as Error & { code?: string };
      const p = err instanceof HttpProblem ? err : e.code === 'FST_REQ_FILE_TOO_LARGE' ? new HttpProblem(413, 'file_too_large', 'This file is too large') : undefined;
      if (!p) req.log.error({ err }, 'upload pop-up request failed');
      const q = p ?? new HttpProblem(500, 'internal', 'Something went wrong. Please try again.');
      return reply.status(q.status).type('application/problem+json').send({ title: q.title, status: q.status, detail: q.detail, code: q.code });
    }
  };

  app.get('/upload.json', wrap(async (req) => {
    const s = who(req);
    const seen = await pool.query<{ version: number }>(`SELECT version FROM uploads.guideline_acceptances WHERE user_id = $1`, [s.sub]);
    return {
      csrf: s.csrf, studentId: studentId(s) ?? '', name: displayName(s).slice(0, 60), quotes: QUOTES, guidelines: (seen.rows[0]?.version ?? 0) < GUIDELINES_VERSION, tokens: !isTokenExempt(s.roles, config.ledger.exemptRoles),
      maxBytes: config.web.maxFormUploadBytes, maxFiles: MAX_BATCH,
      exams: UPLOAD_EXAMS.map((v) => ({ v, t: EXAM_LABEL[v] })), kinds: MATERIAL_TYPES.map((v) => ({ v, t: TYPE_LABEL[v] })),
    };
  }));

  app.get('/modules.json', wrap(async (req) => { who(req); return { modules: (await modulesOf(pool, normalizeCode(String((req.query as { course?: string }).course ?? '')))).map(({ no, title }) => ({ no, title })) }; }));

  app.post('/upload/guidelines', wrap(async (req) => {
    const s = who(req, true);
    await pool.query(`INSERT INTO uploads.guideline_acceptances (user_id, version) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET version = EXCLUDED.version`, [s.sub, GUIDELINES_VERSION]);
    return { ok: true };
  }));

  app.post('/drafts', wrap(async (req, reply) => {
    const s = who(req, true);
    const part = req.isMultipart() ? await req.file() : undefined;
    if (!part) throw new HttpProblem(400, 'empty_file', 'Please choose a file');
    const side = (req.query as { side?: string }).side === 'material' ? 'notes' : 'pyq';
    const file = await part.toBuffer();
    if (side === 'pyq' && !/^(%PDF-|\x89PNG|\xff\xd8\xff)/.test(file.subarray(0, 8).toString('latin1'))) throw new HttpProblem(415, 'unsupported_type', 'Question papers must be a PDF or a photo.');
    // the real details arrive with /drafts/submit
    const meta = { course: 'DRAFT', title: 'Draft', semester: 0, year: new Date().getUTCFullYear(), type: side, filename: part.filename };
    const out = await createUpload({ config, pool, store }, s, meta, file, true);
    if (config.prepMode === 'inline') await prepareInline(pool, out.id, out.contentType, out.sha256);
    const same = await pool.query(`SELECT 1 FROM uploads.uploads WHERE sha256 = $1 AND status = 'approved' LIMIT 1`, [out.sha256]);
    if (same.rowCount) {
      await remove([await mine(s, out.id)]);
      throw new HttpProblem(409, 'duplicate', 'This exact file is already in the library.');
    }
    return reply.status(201).send({ id: out.id });
  }));

  app.get('/drafts', wrap(async (req) => {
    const s = who(req);
    const ids = String((req.query as { ids?: string }).ids ?? '').split(',').filter((x) => UUID_RE.test(x)).slice(0, MAX_PAPERS);
    const r = await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = ANY ($1) AND user_id = $2 AND submitted_at IS NULL`, [ids, s.sub]);
    return { items: r.rows.map((u) => ({
      id: u.id, trimmed: Number(u.checks.logo_clipped_pages ?? 0) > 0, state: u.status === 'prepared' ? 'ready' : u.status === 'failed' ? 'refused' : 'working', pages: u.pages,
      pdf: u.status === 'prepared' && publishType(u) === 'application/pdf',
      why: u.failure_reason ? FAILURE_TEXT[u.failure_reason] ?? 'The file could not be processed.' : undefined,
    })) };
  }));

  // Course, exam and year of every paper in the pop-up. `pending`: page 1 has not been read yet.
  app.get('/drafts/guess', wrap(async (req) => {
    const s = who(req);
    const ids = String((req.query as { ids?: string }).ids ?? '').split(',').filter((x) => UUID_RE.test(x)).slice(0, MAX_PAPERS);
    const rows = (await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = ANY ($1) AND user_id = $2 AND submitted_at IS NULL ORDER BY array_position($1, id)`, [ids, s.sub])).rows;
    const courses = (await pool.query<KnownCourse>(`SELECT c.code, c.title, EXISTS (SELECT 1 FROM catalogue.course_offerings o WHERE o.course_code = c.code) AS current FROM catalogue.courses c`)).rows;
    const taken = new Set((await pool.query<{ course: string; year: number; exam_type: string }>(
      `SELECT DISTINCT course, year, exam_type FROM uploads.uploads WHERE type = 'pyq' AND status = 'approved' AND exam_type IS NOT NULL`)).rows.map((r) => slot(r.course, r.year, r.exam_type)));
    const read = rows.filter((r) => r.head_text !== null);
    const g = guessBatch(read.map((r) => r.head_text!), courses, new Date(), taken);
    const title = new Map(courses.map((c) => [c.code, c.title]));
    return { items: rows.map((r) => {
      const x = g[read.indexOf(r)];
      return x ? { id: r.id, ...x, ...(x.course ? { title: title.get(x.course.value) ?? x.course.proposed ?? '', isNew: !title.has(x.course.value) } : {}) } : { id: r.id, pending: true };
    }) };
  }));

  app.get('/drafts/slot', wrap(async (req) => {
    who(req);
    const q = req.query as { course?: string; year?: string; exam?: string };
    const u = await paperAt(pool, normalizeCode(String(q.course ?? '')), Number(q.year) || 0, String(q.exam ?? ''));
    return u ? { there: { id: u.id, title: u.title, pages: u.pages, thumb: !!u.thumbnail_key } } : {};
  }));

  /** Where the papers in this file seem to begin. `ready: false`: the pages are still being looked at. */
  app.get('/drafts/:id/starts', wrap(async (req) => {
    const u = await mine(who(req), (req.params as { id: string }).id);
    return u.page_heads ? { ready: true, ...findStarts(u.page_heads) } : { ready: u.pages === 1, starts: [1], maybe: [] };
  }));

  /**
   * Takes a file apart: parts = lists of 1-based pages, in reading order. Pages that appear nowhere were removed by the uploader. One part with every page
   * in order leaves the file alone. What the app thought and what the uploader did is written down for the moderator (checks.bundle).
   */
  app.post('/drafts/:id/split', { bodyLimit: 64 * 1024 }, wrap(async (req) => {
    const s = who(req, true);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { parts?: unknown; photos?: unknown };
    const parts = b.parts as number[][];
    return inTx(pool, async (c) => {
      const u = (await c.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = $1 AND user_id = $2 AND submitted_at IS NULL AND bundle_id IS NULL FOR UPDATE`, [UUID_RE.test(id) ? id : null, s.sub])).rows[0];
      if (!u) throw new HttpProblem(404, 'not_found', 'This upload is gone. Please add the file again.');
      if (u.status !== 'prepared' || u.type !== 'pyq' || publishType(u) !== 'application/pdf') throw new HttpProblem(409, 'not_ready', 'This file cannot be split');
      const n = u.pages ?? 1;
      const flat = Array.isArray(parts) && parts.every(Array.isArray) ? parts.flat() : [];
      if (!flat.length || parts.length > MAX_PAPERS || parts.some((p) => !p.length) || new Set(flat).size !== flat.length || flat.some((x) => !Number.isInteger(x) || x < 1 || x > n)) {
        throw new HttpProblem(400, 'invalid_request', 'These pages do not fit the file');
      }
      if ((await c.query(`SELECT 1 FROM uploads.uploads WHERE bundle_id = $1 AND submitted_at IS NOT NULL LIMIT 1`, [u.id])).rowCount) throw new HttpProblem(409, 'started', 'Papers of this file are uploaded already');
      await c.query(`DELETE FROM uploads.uploads WHERE bundle_id = $1`, [u.id]);            // cut again
      const seen = u.page_heads ? findStarts(u.page_heads).starts : null;
      const cuts = parts.map((p) => p[0]!);
      const removed = Array.from({ length: n }, (_, i) => i + 1).filter((x) => !flat.includes(x));
      const inOrder = flat.every((x, i) => !i || x > flat[i - 1]!);
      const photos = b.photos === true;
      if (parts.length === 1 && !removed.length && inOrder) {
        const note = { ...(seen && seen.length > 1 ? { app_saw: seen.length } : {}), ...(photos ? { photos: n } : {}) };
        await c.query(`UPDATE uploads.uploads SET is_bundle = false, checks = (checks - 'bundle') || $2 WHERE id = $1`, [u.id, JSON.stringify(Object.keys(note).length ? { bundle: note } : {})]);
        return { ids: [u.id] };
      }
      await c.query(`UPDATE uploads.uploads SET is_bundle = true WHERE id = $1`, [u.id]);
      const ids: string[] = [];
      for (const [i, p] of parts.entries()) {
        const part = randomUUID();
        const note = {
          part: i + 1, of: parts.length, name: u.original_name, ...(photos ? { photos: n } : {}), ...(removed.length ? { removed } : {}), ...(inOrder ? {} : { reordered: true }),
          ...(seen && (seen.length !== cuts.length || seen.some((x, k) => x !== cuts[k])) ? { app_saw: seen.length, moved: true } : {}),
        };
        await c.query(
          `INSERT INTO uploads.uploads (id, user_id, status, course, semester, year, type, title, original_name, content_type, size_bytes, bucket, object_key, sha256,
                                        uploader_name, uploader_roles, uploader_student_id, submitted_at, bundle_id, bundle_pages, head_text, checks, created_at)
           SELECT $2, user_id, 'uploaded', course, semester, year, type, title, original_name, content_type, size_bytes * $3 / $4, bucket, $5, $6,
                  uploader_name, uploader_roles, uploader_student_id, NULL, id, $7, $8, $9, now() + $10 * interval '1 millisecond' FROM uploads.uploads WHERE id = $1`,
          [u.id, part, p.length, n, `${u.object_key}-${part.slice(0, 8)}`, createHash('sha256').update(`${u.sha256}:${p.join(',')}`).digest('hex'), p, u.page_heads?.[p[0]! - 1] ?? null, JSON.stringify({ bundle: note }), i]);
        ids.push(part);
      }
      return { ids };
    });
  }));

  app.get('/drafts/:id/file', wrap(async (req, reply) => {
    const u = await mine(who(req), (req.params as { id: string }).id);
    if (u.status !== 'prepared') throw new HttpProblem(409, 'not_ready', 'Still being prepared');
    return d.streamFile(reply, u.bucket, publishKey(u), u, 'inline');
  }));

  app.delete('/drafts/:id', wrap(async (req) => {
    await remove([await mine(who(req, true), (req.params as { id: string }).id)]);
    return { ok: true };
  }));

  app.post('/drafts/submit', { bodyLimit: 128 * 1024 }, wrap(async (req) => {
    const s = who(req, true);
    const files = (req.body as { files?: Record<string, unknown>[] } | null)?.files;
    if (!Array.isArray(files) || !files.length || files.length > MAX_PAPERS) throw new HttpProblem(400, 'invalid_request', 'Nothing to upload');
    const names: string[] = [];
    const c = await pool.connect();
    try {
      await c.query('BEGIN');                                             // all of them or none
      for (const f of files) {
        const u = await mine(s, String(f.id));
        const pyq = f.side !== 'material';
        const { course, name: listed, year, semester, known } = await courseFacts(pool, String(f.course ?? ''), Number(f.year));
        // only courses of the list; one that is missing can be proposed, and a moderator checks it
        const proposed = known || typeof f.newCourse !== 'string' ? undefined : f.newCourse.trim().replace(/\s+/g, ' ');
        if (!known && !proposed) throw new HttpProblem(400, 'unknown_course', 'Choose the course from the list');
        if (proposed && (proposed.length < 3 || proposed.length > 100 || hasBlocked(proposed))) throw new HttpProblem(400, 'invalid_request', 'Name of the course: 3 to 100 characters, in clean language');
        const name = proposed ?? listed;
        const exam = String(f.kind ?? '');
        const title = pyq ? paperTitle(name, exam, year) : String(f.title ?? '');
        const m = validateMeta({
          course, title, semester: '1', year: String(year), type: pyq ? 'pyq' : exam, exam_type: pyq ? exam : '',
          footer_quote: String(f.quote ?? ''), footer_author: String(f.name ?? ''),
        });
        if (pyq && !m.examType) throw new HttpProblem(400, 'invalid_request', 'Choose the exam');
        const module = pyq ? null : await checkModule(pool, course, f.module);
        const there = pyq ? await paperAt(pool, course, year, exam) : undefined;
        if (there && f.clearer !== true) throw new HttpProblem(409, 'exists', 'This paper is already in the library');
        if (!m.footerAuthor || !m.footerQuote) throw new HttpProblem(400, 'invalid_request', 'Every file needs a name and a quote');
        const r = await c.query<UploadRow>(
          `UPDATE uploads.uploads SET course = $2, title = $3, semester = $4, year = $5, type = $6, exam_type = $7, footer_quote = $8, footer_author = $9, footer_unsure = $10, replaces = $11, module = $12, checks = checks || $13::jsonb,
                  submitted_at = now()
            WHERE id = $1 AND status IN ('prepared', 'uploaded') AND NOT is_bundle AND submitted_at IS NULL RETURNING *`,
          [u.id, m.course, m.title, semester, m.year, m.type, m.examType ?? null, m.footerQuote, m.footerAuthor, rate(`${m.footerAuthor}\n${m.footerQuote}`) === 'unsure', there?.id ?? null, module, JSON.stringify(proposed ? { new_course: proposed } : {})]);
        if (!r.rows[0]) throw new HttpProblem(409, 'not_ready', 'This file cannot be uploaded', 'The check refused it, or it was cut into papers.');
        names.push(fileName(r.rows[0]));
      }
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
    req.log.info({ sub: s.sub, files: names.length }, 'uploads submitted');
    return { names };
  }));

  /** Deletes drafts and their files. Submitted uploads are never touched, and a bundle stays as long as one of its papers was submitted. */
  async function remove(rows: UploadRow[]): Promise<void> {
    for (const u of rows) {
      const gone = await inTx(pool, async (c) => {
        const parts = u.is_bundle ? (await c.query<UploadRow>(`DELETE FROM uploads.uploads WHERE bundle_id = $1 AND submitted_at IS NULL RETURNING *`, [u.id])).rows : [];
        await c.query(`DELETE FROM uploads.upload_texts t USING uploads.uploads x WHERE t.upload_id = $1 AND x.id = t.upload_id AND x.submitted_at IS NULL
                         AND NOT EXISTS (SELECT 1 FROM uploads.uploads p WHERE p.bundle_id = x.id)`, [u.id]);
        const own = await c.query<UploadRow>(`DELETE FROM uploads.uploads x WHERE id = $1 AND submitted_at IS NULL AND NOT EXISTS (SELECT 1 FROM uploads.uploads p WHERE p.bundle_id = x.id) RETURNING *`, [u.id]);
        return [...parts, ...own.rows];
      });
      for (const g of gone) for (const k of ['', '.clean', '.thumb']) await store.deleteObject(g.bucket, `${g.object_key}${k}`).catch(() => undefined);
    }
  }
  const sweep = async () => {                                             // pop-ups that were closed half way
    const r = await pool.query<UploadRow>(`SELECT * FROM uploads.uploads x WHERE submitted_at IS NULL AND created_at < now() - interval '1 day'
        AND NOT EXISTS (SELECT 1 FROM uploads.uploads p WHERE p.bundle_id = x.id AND p.submitted_at IS NOT NULL) ORDER BY is_bundle LIMIT 200`);
    await remove(r.rows);
  };
  const timer = setInterval(() => { sweep().catch((err: unknown) => app.log.error({ err }, 'draft clean-up failed')); }, 3_600_000);
  timer.unref();
  app.addHook('onClose', async () => { clearInterval(timer); });
}
