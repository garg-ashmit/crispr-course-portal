import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { PROGRAMMES, normalizeCode } from '../catalogue/service.js';
import type { Config } from '../config.js';
import type { ObjectStore } from '../storage/object-store.js';
import { waitingLinks } from '../content/material.js';
import { PAGES_PER_MINUTE, orderQueue, readingQueue, undo, undoable } from '../content/review.js';
import { UUID_RE, inTx, isModerator, paperAt, reject, waitingCourses, type UploadRow, type User } from '../content/service.js';
import { HttpProblem } from '../problem.js';
import { materialFacts, paperFacts } from '../web/drafts.js';

/**
 * The Library's part of the moderator portal, as data: the reading queue, the list of courses, and corrections of published files. Server to server with
 * the access token of the person who clicked; the gate does not pass these addresses on. Files themselves are reviewed on the Library's own pages.
 * Every change stands in moderation.audit_log with before and after.
 */
const CODE = /^[A-Z]{2,4}F?\d{2,3}$/;
const bad = (title: string, detail?: string) => new HttpProblem(400, 'invalid_request', title, detail);
type Body = Record<string, unknown>;

const log = (c: PoolClient, mod: User, action: string, detail: unknown, upload: string | null = null) =>
  c.query(`INSERT INTO moderation.audit_log (actor_id, action, upload_id, detail) VALUES ($1, $2, $3, $4)`, [mod.sub, action, upload, JSON.stringify(detail)]);
/** One change of the list at a time: two moderators must not join and rename the same course at once. */
const alone = (c: PoolClient) => c.query(`SELECT pg_advisory_xact_lock(hashtext('catalogue.courses'))`);
const taken = (e: unknown): never => {
  const x = e as { code?: string; constraint?: string };
  if (x.code === '23505' && x.constraint === 'uploads_one_paper_idx') throw new HttpProblem(409, 'paper_exists', 'This exam is published there already', 'Reject one of the two copies first.');
  if (x.code === '23505' && x.constraint === 'links_once_idx') throw new HttpProblem(409, 'link_exists', 'Both courses contain the same link', 'Reject one of the two links first.');
  if (x.code === '23505') throw new HttpProblem(409, 'course_exists', 'A course with this code exists already');
  throw e;
};

export interface CourseRow { code: string; title: string; aliases: string; credits: number | null; retired: boolean; offerings: { programme: string; semester: number }[]; papers: number; material: number; waiting: number }
const COURSES = `SELECT c.code, c.title, c.aliases, c.credits, c.retired_at IS NOT NULL AS retired,
    coalesce((SELECT jsonb_agg(jsonb_build_object('programme', o.programme, 'semester', o.semester) ORDER BY o.programme, o.semester) FROM catalogue.course_offerings o WHERE o.course_code = c.code), '[]') AS offerings,
    f.papers, f.material, f.waiting
  FROM catalogue.courses c, LATERAL (SELECT count(*) FILTER (WHERE u.status = 'approved' AND u.type = 'pyq')::int AS papers, count(*) FILTER (WHERE u.status = 'approved' AND u.type <> 'pyq')::int AS material,
    count(*) FILTER (WHERE u.status IN ('uploaded', 'prepared') AND u.submitted_at IS NOT NULL)::int AS waiting FROM uploads.uploads u WHERE u.course = c.code) f`;

export async function listCourses(pool: Pool, q: string, show: string): Promise<CourseRow[]> {
  const text = q.trim().toLowerCase().slice(0, 80);
  return (await pool.query<CourseRow>(`${COURSES} WHERE ($1 = '' OR strpos(lower(c.code), replace(replace($1, '-', ''), ' ', '')) > 0 OR strpos(lower(c.title || ' ' || c.aliases), $1) > 0)
     AND CASE $2 WHEN 'retired' THEN c.retired_at IS NOT NULL WHEN 'empty' THEN c.retired_at IS NULL AND f.papers + f.material + f.waiting = 0 ELSE c.retired_at IS NULL END ORDER BY c.code LIMIT 500`, [text, show])).rows;
}
/** Codes that students typed and nobody has put on the list yet, with the name they gave. */
export async function proposedCourses(pool: Pool): Promise<{ code: string; name: string; files: number; oldest: Date }[]> {
  return (await pool.query(
    `SELECT u.course AS code, coalesce(max(u.checks->>'new_course'), '') AS name, count(*)::int AS files, min(u.submitted_at) AS oldest FROM uploads.uploads u
      WHERE u.submitted_at IS NOT NULL AND u.status IN ('uploaded', 'prepared', 'approved') AND NOT EXISTS (SELECT 1 FROM catalogue.courses c WHERE c.code = u.course)
      GROUP BY u.course ORDER BY oldest LIMIT 100`)).rows;
}

interface CourseInput { title: string; aliases: string; credits: number | null; offerings: { programme: string; semester: number }[] }
export function readCourse(b: Body): CourseInput {
  const clean = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ');
  const title = clean(b.title), aliases = clean(b.aliases), credits = b.credits === null || b.credits === undefined || b.credits === '' ? null : Number(b.credits);
  if (title.length < 3 || title.length > 200) throw bad('Name of the course: 3 to 200 characters');
  if (aliases.length > 200) throw bad('Other names: at most 200 characters');
  if (credits !== null && !(Number.isInteger(credits) && credits >= 0 && credits <= 20)) throw bad('Credits: a whole number from 0 to 20, or empty');
  if (!Array.isArray(b.offerings) || b.offerings.length > 60) throw bad('Branches and semesters are missing');
  const seen = new Set<string>();
  const offerings = b.offerings.map((o: unknown) => {
    const { programme, semester } = (o ?? {}) as { programme?: unknown; semester?: unknown };
    if (typeof programme !== 'string' || !Object.hasOwn(PROGRAMMES, programme) || !Number.isInteger(semester) || Number(semester) < 0 || Number(semester) > 8) throw bad('Unknown branch or semester');
    return { programme, semester: Number(semester) };
  }).filter((o) => !seen.has(`${o.programme}${o.semester}`) && seen.add(`${o.programme}${o.semester}`));
  return { title, aliases, credits, offerings };
}
const one = async (c: PoolClient, code: string): Promise<CourseRow> => {
  const r = (await c.query<CourseRow>(`${COURSES} WHERE c.code = $1`, [code])).rows[0];
  if (!r) throw new HttpProblem(404, 'not_found', 'This course does not exist any more');
  return r;
};
const offer = async (c: PoolClient, code: string, list: CourseInput['offerings']) => {
  await c.query(`DELETE FROM catalogue.course_offerings WHERE course_code = $1`, [code]);
  for (const o of list) await c.query(`INSERT INTO catalogue.course_offerings (course_code, programme, semester) VALUES ($1, $2, $3)`, [code, o.programme, o.semester]);
};
const facts = (r: CourseRow) => ({ code: r.code, title: r.title, aliases: r.aliases, credits: r.credits, offerings: r.offerings, retired: r.retired });
/** Everything that names a course by its code. uploads.uploads also carries the undecided files and the drafts. */
const move = async (c: PoolClient, from: string, to: string) => {
  const files = await c.query(`UPDATE uploads.uploads SET course = $2, checks = checks - 'new_course' WHERE course = $1`, [from, to]).catch(taken);
  await c.query(`UPDATE uploads.links SET course = $2 WHERE course = $1`, [from, to]).catch(taken);
  await c.query(`UPDATE uploads.upload_sessions SET course = $2 WHERE course = $1`, [from, to]);
  return files.rowCount ?? 0;
};

export async function addCourse(pool: Pool, mod: User, b: Body): Promise<CourseRow> {
  const code = normalizeCode(String(b.code ?? '')), v = readCourse(b);
  if (!CODE.test(code)) throw bad('The code has 2 to 4 letters and 2 or 3 digits, such as CSL301');
  return inTx(pool, async (c) => {
    await alone(c);
    await c.query(`INSERT INTO catalogue.courses (code, title, aliases, credits) VALUES ($1, $2, $3, $4)`, [code, v.title, v.aliases, v.credits]).catch(taken);
    await offer(c, code, v.offerings);
    await c.query(`UPDATE uploads.uploads SET checks = checks - 'new_course' WHERE course = $1 AND status IN ('uploaded', 'prepared')`, [code]);
    const now = await one(c, code);
    await log(c, mod, 'course_add', { to: facts(now) });
    return now;
  });
}
export async function changeCourse(pool: Pool, mod: User, old: string, b: Body): Promise<CourseRow> {
  const code = normalizeCode(String(b.code ?? old)), v = readCourse(b), retired = b.retired === true;
  if (!CODE.test(code)) throw bad('The code has 2 to 4 letters and 2 or 3 digits, such as CSL301');
  return inTx(pool, async (c) => {
    await alone(c);
    const was = await one(c, old);
    await c.query(`UPDATE catalogue.courses SET code = $2, title = $3, aliases = $4, credits = $5, retired_at = CASE WHEN $6 THEN coalesce(retired_at, now()) END WHERE code = $1`, [old, code, v.title, v.aliases, v.credits, retired]).catch(taken);
    await offer(c, code, v.offerings);
    const files = code === old ? 0 : await move(c, old, code);
    const now = await one(c, code);
    if (JSON.stringify(facts(was)) !== JSON.stringify(facts(now))) await log(c, mod, 'course_change', { from: facts(was), to: facts(now), files });
    return now;
  });
}
/** Two entries that are the same course: the files, links and branches of the first go to the second, and the first disappears. Also for a proposed code. */
export async function joinCourse(pool: Pool, mod: User, from: string, into: string): Promise<{ files: number }> {
  if (from === into) throw bad('Choose another course');
  return inTx(pool, async (c) => {
    await alone(c);
    const target = await one(c, into), was = (await c.query<CourseRow>(`${COURSES} WHERE c.code = $1`, [from])).rows[0];
    const files = await move(c, from, into);
    if (!was && !files) throw new HttpProblem(404, 'not_found', 'This course does not exist any more');
    if (was) {
      await c.query(`INSERT INTO catalogue.course_offerings (course_code, programme, semester) SELECT $2, programme, semester FROM catalogue.course_offerings WHERE course_code = $1 ON CONFLICT DO NOTHING`, [from, into]);
      const names = [...new Set([...target.aliases.split(' '), ...was.aliases.split(' '), from].filter(Boolean))].join(' ').slice(0, 200);
      await c.query(`UPDATE catalogue.courses SET aliases = $2, retired_at = NULL WHERE code = $1`, [into, names]);
      await c.query(`DELETE FROM catalogue.courses WHERE code = $1`, [from]);
    }
    await log(c, mod, 'course_join', { from: was ? facts(was) : { code: from }, into, files });
    return { files };
  });
}

/** Published files, without the names of the people who sent them. */
export async function publishedFiles(pool: Pool, q: string, course: string): Promise<Pick<UploadRow, 'id' | 'title' | 'course' | 'type' | 'exam_type' | 'year' | 'pages' | 'module' | 'decided_at'>[]> {
  return (await pool.query(
    `SELECT id, title, course, type, exam_type, year, pages, module, decided_at FROM uploads.uploads
      WHERE status = 'approved' AND ($1 = '' OR strpos(lower(title || ' ' || course), $1) > 0) AND ($2 = '' OR course = $2) ORDER BY course, year DESC, title LIMIT 100`, [q.trim().toLowerCase().slice(0, 80), course])).rows;
}
/** A published file stands in the wrong place: another course, exam or year. The file itself stays as it is. */
export async function moveFile(pool: Pool, mod: User, id: string, b: Body): Promise<void> {
  if (!UUID_RE.test(id)) throw new HttpProblem(404, 'not_found', 'This file does not exist');
  const now = (await pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = $1 AND status = 'approved'`, [id])).rows[0];
  if (!now) throw new HttpProblem(404, 'not_found', 'This file is not published any more');
  const course = String(b.course ?? now.course), year = Number(b.year ?? now.year);
  if (!(await pool.query(`SELECT 1 FROM catalogue.courses WHERE code = $1`, [normalizeCode(course)])).rowCount) throw bad('This course is not on the list', 'Add the course first.');
  const to = now.type === 'pyq' ? await paperFacts(pool, course, String(b.exam ?? now.exam_type), year)
    : await materialFacts(pool, { course, year, type: now.type, title: String(b.title ?? now.title), module: normalizeCode(course) === now.course ? now.module ?? '' : '' });
  const exam = 'exam' in to ? to.exam : null, module = 'module' in to ? to.module : null;
  await inTx(pool, async (c) => {
    const u = (await c.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE id = $1 AND status = 'approved' FOR UPDATE`, [id])).rows[0];
    if (!u) throw new HttpProblem(404, 'not_found', 'This file is not published any more');
    if (exam && exam !== 'other') { const there = await paperAt(c, to.course, to.year, exam); if (there && there.id !== id) throw new HttpProblem(409, 'paper_exists', 'This exam is published there already', 'Reject one of the two copies first.'); }
    await c.query(`UPDATE uploads.uploads SET course = $2, exam_type = $3, year = $4, title = $5, semester = $6, module = $7 WHERE id = $1`, [id, to.course, exam, to.year, to.title, to.semester, module]).catch(taken);
    const pick = (x: { course: string; year: number; title: string }, e: string | null) => ({ course: x.course, exam: e, year: x.year, title: x.title });
    await log(c, mod, 'move_published', { from: pick(u, u.exam_type), to: pick(to, exam) }, id);
  });
}

export async function changesOf(pool: Pool): Promise<{ at: Date; action: string; detail: unknown }[]> {
  return (await pool.query(`SELECT created_at AS at, action, detail FROM moderation.audit_log WHERE action IN ('course_add', 'course_change', 'course_join', 'move_published') ORDER BY id DESC LIMIT 100`)).rows;
}

/** Registered below /v1, where the bearer token has been checked already (401). */
export function portalRoutes(v1: FastifyInstance, d: { config: Config; pool: Pool; store: ObjectStore }): void {
  const { pool } = d;
  const mod = (req: FastifyRequest): User => {
    const p = req.caller!, u = { sub: p.sub, roles: p.roles, mfa: p.mfa };
    if (!isModerator(u) || !UUID_RE.test(p.sub)) throw new HttpProblem(403, 'forbidden', 'Moderators only');
    if (!p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');
    return u;
  };
  const body = (req: FastifyRequest): Body => { if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw bad('A JSON object is required'); return req.body as Body; };
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  type Q = { Querystring: { q?: string; show?: string; course?: string } }; type C = { Params: { code: string } }; type I = { Params: { id: string } };

  v1.get('/moderation/library', async (req) => {
    const u = mod(req), [courses, reading, back, links, proposed] = await Promise.all([waitingCourses(pool, u.sub), readingQueue(pool, u.sub), undoable(pool, u.sub), waitingLinks(pool, u.sub), proposedCourses(pool)]);
    const thumbs = new Set((await pool.query<{ id: string }>(`SELECT id FROM uploads.uploads WHERE id = ANY ($1::uuid[]) AND thumbnail_key IS NOT NULL`, [reading.map((r) => r.id)])).rows.map((r) => r.id));
    let pages = 0;
    return {
      courses: courses.map((c) => ({ code: c.code, title: c.title, waiting: c.waiting, papers: c.papers, oldest_at: c.oldest, path: `/moderate/c/${c.code}` })),
      reading: reading.map((r) => ({ id: r.id, thumb: thumbs.has(r.id), title: r.title, course: r.course, pages: r.pages, minutes: Math.max(1, Math.ceil((pages += r.pages) / PAGES_PER_MINUTE)) })),
      undo: back.map((b) => ({ id: b.id, title: b.title, effort: b.effort, reason: b.rejection_reason, until: b.undo_until })), links: links.length, proposed: proposed.length,
    };
  });
  v1.post('/moderation/library/queue', async (req) => {
    const ids = body(req).ids;
    if (!Array.isArray(ids) || ids.length > 200 || !ids.every((x) => typeof x === 'string' && UUID_RE.test(x))) throw bad('ids must be a list of files');
    await orderQueue(d, mod(req), ids as string[]);
    return { ok: true };
  });
  v1.post<I>('/moderation/library/queue/:id/remove', async (req) => { await reject(d, mod(req), uuid(req.params.id), text(body(req).reason)); return { ok: true }; });
  v1.post<I>('/moderation/library/queue/:id/undo', async (req) => { await undo(d, mod(req), uuid(req.params.id)); return { ok: true }; });

  /** The first page, small. Only of files that were sent; drafts belong to their uploader alone. */
  v1.get<I>('/moderation/library/files/:id/thumb', async (req, reply) => {
    mod(req);
    const u = (await pool.query<UploadRow>(`SELECT bucket, thumbnail_key FROM uploads.uploads WHERE id = $1 AND submitted_at IS NOT NULL AND thumbnail_key IS NOT NULL`, [uuid(req.params.id)])).rows[0];
    if (!u) throw new HttpProblem(404, 'not_found', 'There is no picture of this file');
    return reply.type('image/png').send((await d.store.getObject(u.bucket, u.thumbnail_key!)).body);
  });

  v1.get<Q>('/moderation/library/courses', async (req) => { mod(req); const [items, proposed] = await Promise.all([listCourses(pool, text(req.query.q), text(req.query.show)), proposedCourses(pool)]); return { items, proposed, programmes: PROGRAMMES }; });
  v1.post('/moderation/library/courses', async (req) => addCourse(pool, mod(req), body(req)));
  v1.patch<C>('/moderation/library/courses/:code', async (req) => changeCourse(pool, mod(req), normalizeCode(req.params.code), body(req)));
  v1.post<C>('/moderation/library/courses/:code/join', async (req) => joinCourse(pool, mod(req), normalizeCode(req.params.code), normalizeCode(text(body(req).into))));

  v1.get<Q>('/moderation/library/files', async (req) => { mod(req); return { items: await publishedFiles(pool, text(req.query.q), req.query.course ? normalizeCode(text(req.query.course)) : '') }; });
  v1.patch<I>('/moderation/library/files/:id', async (req) => { await moveFile(pool, mod(req), req.params.id, body(req)); return { ok: true }; });
  v1.get('/moderation/library/changes', async (req) => { mod(req); return { items: await changesOf(pool) }; });
}
const uuid = (v: string) => { if (!UUID_RE.test(v)) throw new HttpProblem(404, 'not_found', 'This file does not exist'); return v; };
