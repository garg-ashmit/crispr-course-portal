import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { HttpProblem } from '../problem.js';
import { hasBlocked } from './language.js';
import { UUID_RE, assertModerator, displayName, inTx, type User } from './service.js';

/** The folders of a course page, in this order. `modules`: sorted by module of the syllabus. */
export const FOLDERS: { type: string; title: string; modules: boolean }[] = [
  { type: 'slides', title: 'Teachers’ material', modules: true },
  { type: 'notes', title: 'Student notes', modules: true },
  { type: 'assignment', title: 'Practice', modules: true },
  { type: 'lab', title: 'Lab', modules: false },
  { type: 'book', title: 'Books and videos', modules: false },
  { type: 'other', title: 'Other', modules: false },
];

export interface Module { no: number; title: string; topics: string }
export async function modulesOf(pool: Pool, course: string): Promise<Module[]> {
  return (await pool.query<Module>(`SELECT no, title, topics FROM catalogue.modules WHERE course_code = $1 ORDER BY no`, [course])).rows;
}
/** '' = not sure (NULL), 0 = the whole course, otherwise a module of this course */
export async function checkModule(pool: Pool, course: string, value: unknown): Promise<number | null> {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const n = Number(v);
  if (n === 0) return 0;
  if (!(await modulesOf(pool, course)).some((m) => m.no === n)) throw new HttpProblem(400, 'invalid_request', `${course} has no such module`, 'Choose "Not sure" if you do not know it.');
  return n;
}

export interface Doc { id: string; programme: string; batch: number; kind: string; pages: number }
/** The newest syllabus, scheme and list of electives. Older ones stay in the table: some courses are described only there. */
export async function documentsOf(pool: Pool, programme: string): Promise<Doc[]> {
  return (await pool.query<Doc>(
    `SELECT * FROM (SELECT DISTINCT ON (kind) * FROM catalogue.documents WHERE programme = $1 ORDER BY kind, batch DESC, pages DESC) d ORDER BY kind = 'elective', kind DESC`, [programme])).rows;
}
export async function syllabusOf(pool: Pool, course: string): Promise<(Doc & { from_page: number; to_page: number }) | undefined> {
  return (await pool.query(`SELECT d.*, s.from_page, s.to_page FROM catalogue.syllabi s JOIN catalogue.documents d ON d.id = s.document_id WHERE s.course_code = $1`, [course])).rows[0];
}

/** "Helpful" on published material: one per person, not for the own upload; the same button takes it back. */
export async function toggleVote(pool: Pool, user: User, id: string): Promise<void> {
  if (!UUID_RE.test(id) || !UUID_RE.test(user.sub)) throw new HttpProblem(404, 'not_found', 'Not found');
  const u = (await pool.query<{ user_id: string }>(`SELECT user_id FROM uploads.uploads WHERE id = $1 AND status = 'approved' AND type <> 'pyq'`, [id])).rows[0];
  if (!u) throw new HttpProblem(404, 'not_found', 'Not found');
  if (u.user_id === user.sub) throw new HttpProblem(403, 'own_upload', 'You cannot rate your own upload');
  const gone = await pool.query(`DELETE FROM uploads.votes WHERE upload_id = $1 AND user_id = $2`, [id, user.sub]);
  if (!gone.rowCount) await pool.query(`INSERT INTO uploads.votes (upload_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, user.sub]);
}
export async function votesFor(pool: Pool, id: string, sub?: string): Promise<{ n: number; mine: boolean }> {
  return (await pool.query<{ n: number; mine: boolean }>(`SELECT count(*)::int AS n, coalesce(bool_or(user_id::text = $2), false) AS mine FROM uploads.votes WHERE upload_id = $1`, [id, sub ?? ''])).rows[0]!;
}

export interface Link { id: string; user_id: string; who: string; course: string; module: number | null; title: string; url: string; created_at: Date }
/** Address of the player for a video link, or undefined: YouTube (also NPTEL's courses there) and plain video files. */
export function videoOf(url: string): string | undefined {
  const u = new URL(url);
  const host = u.hostname.replace(/^(www|m)\./, '');
  const [, first, second] = u.pathname.split('/');
  const id = host === 'youtu.be' ? first : host === 'youtube.com' || host === 'youtube-nocookie.com' ? (['embed', 'shorts', 'live'].includes(first ?? '') ? second : u.searchParams.get('v')) : undefined;
  const list = /youtu/.test(host) ? u.searchParams.get('list') : null;
  if (id && /^[\w-]{11}$/.test(id)) return `https://www.youtube-nocookie.com/embed/${id}${list && /^[\w-]{10,64}$/.test(list) ? `?list=${list}` : ''}`;
  if (host === 'youtube.com' && list && /^[\w-]{10,64}$/.test(list)) return `https://www.youtube-nocookie.com/embed/videoseries?list=${list}`;
  return /\.(mp4|webm)$/i.test(u.pathname) ? u.href : undefined;
}
const LINKS_PER_DAY = 10;
/** Sites that exist to share copies without permission. Not complete, and does not need to be: a moderator opens every link. */
const REFUSED = /(^|\.)(libgen|library\.lol|z-?lib(rary)?|1lib|b-ok|sci-hub|pdfdrive|it-ebooks|allitebooks|ebook777|downloadly|annas-archive|vk|t|telegram)\.[a-z.]{2,12}$/;

export async function suggestLink(pool: Pool, user: User, course: string, b: { title?: unknown; url?: unknown; module?: unknown }): Promise<void> {
  if (!UUID_RE.test(user.sub)) throw new HttpProblem(403, 'invalid_subject', 'Your account id is not a Crispr One user id');
  const title = String(b.title ?? '').trim().replace(/\s+/g, ' ');
  if (title.length < 3 || title.length > 120) throw new HttpProblem(400, 'invalid_request', 'Title: 3 to 120 characters');
  if (hasBlocked(title)) throw new HttpProblem(400, 'invalid_request', 'Please use clean language');
  let url: URL;
  try { url = new URL(String(b.url ?? '').trim()); } catch { throw new HttpProblem(400, 'invalid_request', 'This is not a web address', 'Copy the whole address, starting with https://'); }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.') || url.href.length > 500) throw new HttpProblem(400, 'invalid_request', 'Only addresses that start with https:// are accepted');
  if (REFUSED.test(url.hostname)) throw new HttpProblem(400, 'not_legal', 'This site shares copies without permission', 'Please link to the publisher, the author, NPTEL, a library or a free edition.');
  const module = await checkModule(pool, course, b.module);
  const today = await pool.query(`SELECT 1 FROM uploads.links WHERE user_id = $1 AND created_at > now() - interval '1 day'`, [user.sub]);
  if (today.rowCount! >= LINKS_PER_DAY) throw new HttpProblem(429, 'quota_exceeded', `At most ${LINKS_PER_DAY} links a day`);
  const r = await pool.query(`INSERT INTO uploads.links (user_id, who, course, module, title, url) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, [user.sub, displayName(user), course, module, title, url.href]);
  if (!r.rowCount) throw new HttpProblem(409, 'exists', 'This link is here already, or waits for a moderator');
}
export async function linksOf(pool: Pool, course: string): Promise<Link[]> {
  return (await pool.query<Link>(`SELECT * FROM uploads.links WHERE course = $1 AND status = 'approved' ORDER BY module NULLS LAST, title LIMIT 200`, [course])).rows;
}
export async function waitingLinks(pool: Pool, sub: string): Promise<Link[]> {
  return (await pool.query<Link>(`SELECT * FROM uploads.links WHERE status = 'waiting' AND user_id <> $1 ORDER BY created_at LIMIT 100`, [sub])).rows;
}
/** Approves a waiting link, or rejects it; a published one can be taken down the same way. */
export async function decideLink(deps: { config: Config; pool: Pool }, mod: User, id: string, ok: boolean): Promise<void> {
  assertModerator(mod, deps.config);
  if (!UUID_RE.test(id)) throw new HttpProblem(404, 'not_found', 'Not found');
  await inTx(deps.pool, async (c) => {
    const l = (await c.query<Link & { status: string }>(`SELECT * FROM uploads.links WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!l || l.status === 'rejected') throw new HttpProblem(404, 'not_found', 'This link is gone');
    if (l.user_id === mod.sub) throw new HttpProblem(403, 'own_upload', 'Nobody decides on their own link');
    if (ok && l.status !== 'waiting') return;
    await c.query(`UPDATE uploads.links SET status = $2, moderator_id = $3, decided_at = now() WHERE id = $1`, [id, ok ? 'approved' : 'rejected', mod.sub]);
    await c.query(`INSERT INTO moderation.audit_log (actor_id, action, detail) VALUES ($1, $2, $3)`, [mod.sub, ok ? 'approve_link' : 'reject_link', JSON.stringify({ id, course: l.course, url: l.url })]);
  });
}
