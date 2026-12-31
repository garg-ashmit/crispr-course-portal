import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { findCourses } from '../src/catalogue/service.js';
import { readingNow } from '../src/content/review.js';
import { FakeStore, makeAuth, testConfig } from './helpers.js';

const url = process.env.TEST_DATABASE_URL, MFA = 'urn:crisper:mfa', A = '/v1/moderation/library';
const student = '00000000-0000-4000-8000-000000000001', mod = '00000000-0000-4000-8000-000000000003';

describe.skipIf(!url)('the Library in the moderator portal (database)', () => {
  let pool: pg.Pool, app: FastifyInstance, auth: Awaited<ReturnType<typeof makeAuth>>;
  beforeAll(async () => { pool = new pg.Pool({ connectionString: url }); auth = await makeAuth(); app = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store: new FakeStore() }); });
  beforeEach(async () => { await pool.query(`TRUNCATE uploads.upload_sessions, uploads.links, uploads.uploads, ops.outbox CASCADE`); await pool.query(`DELETE FROM catalogue.courses WHERE code IN ('ZZL101', 'ZZL102', 'ZZL103')`); });
  afterAll(async () => { await pool?.query(`DELETE FROM catalogue.courses WHERE code IN ('ZZL101', 'ZZL102', 'ZZL103')`); await app?.close(); await pool?.end(); });
  const token = (sub = mod, roles = ['moderator'], extra: Record<string, unknown> = { acr: MFA }) => auth.token(sub, { roles, email: 'm@example.org', name: 'Mira', ...extra });
  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, t?: string) => { const r = await app.inject({ method, url: A + path, headers: { authorization: `Bearer ${t ?? await token()}` }, ...(body ? { payload: body } : {}) }); return { status: r.statusCode, body: r.json() as any, text: r.body }; };
  const paper = async (o: Record<string, unknown> = {}) => {
    const id = randomUUID(), row: Record<string, unknown> = { id, user_id: student, course: 'CSL301', semester: 5, year: 2024, type: 'pyq', exam_type: 'end_sem', title: 'Database End sem', original_name: 'secret-name.pdf', object_key: `k/${id}`, uploader_name: 'Aarav', uploader_student_id: 'ST22CSE001', status: 'prepared', submitted_at: new Date(), stamped_at: new Date(), read_at: new Date(), sha256: id, pages: 4, checks: '{"clamav":"ok"}', ...o };
    const k = Object.keys(row); await pool.query(`INSERT INTO uploads.uploads (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)); return id;
  };
  const course = { title: 'Testing of Software', aliases: 'TOS', credits: 3, offerings: [{ programme: 'CSE', semester: 5 }, { programme: 'CSE', semester: 5 }, { programme: 'ECE', semester: 0 }] };

  it('is closed for everybody without role and second factor, on every address', async () => {
    const id = await paper({ status: 'approved' });
    for (const t of [await token(student, ['student']), await token(student, ['teacher']), await token(mod, ['moderator'], {}), await token(mod, ['admin'], { acr: 'other' })]) {
      for (const p of ['', '/courses', '/files', '/changes']) expect((await call('GET', p, undefined, t)).status).toBe(403);
      for (const p of ['/queue', '/courses', '/courses/CSL301/join', `/queue/${id}/remove`]) expect((await call('POST', p, { reason: 'junk file', ids: [], into: 'CSL302', code: 'ZZL101', ...course }, t)).status).toBe(403);
      for (const p of ['/courses/CSL301', `/files/${id}`]) expect((await call('PATCH', p, { ...course, course: 'CSL302' }, t)).status).toBe(403);
    }
    expect((await app.inject({ url: A })).statusCode).toBe(401);
  });

  it('shows what waits, the reading queue with times, and never a name of a student', async () => {
    await paper(); const a = await paper({ read_at: null, pages: 60, title: 'Long one' }), b = await paper({ read_at: null, pages: 2, title: 'Short one' });
    const r = await call('GET', '');
    expect(r.body.courses).toEqual([expect.objectContaining({ code: 'CSL301', waiting: 1, path: '/moderate/c/CSL301' })]);
    expect(r.body.reading.map((x: any) => x.id).sort()).toEqual([a, b].sort());
    for (const x of ['Aarav', 'ST22CSE001', 'secret-name']) expect(r.text).not.toContain(x);
    await call('POST', '/queue', { ids: [a, b] }); expect((await call('GET', '')).body.reading.map((x: any) => x.id)).toEqual([a, b]);
    await call('POST', '/queue', { ids: [b, a] }); const again = (await call('GET', '')).body.reading; expect(again.map((x: any) => x.id)).toEqual([b, a]); expect(again[1].minutes).toBeGreaterThanOrEqual(again[0].minutes);
    expect((await call('POST', `/queue/${a}/remove`, { reason: 'x' })).status).toBe(400);
    expect((await call('POST', `/queue/${a}/remove`, { reason: 'Not study material' })).status).toBe(200);
    const after = (await call('GET', '')).body; expect(after.reading.length).toBe(1); expect(after.undo[0]).toMatchObject({ id: a, reason: 'Not study material' });
    expect((await call('POST', `/queue/${a}/undo`)).status).toBe(200); expect((await call('GET', '')).body.reading.length).toBe(2);
    expect((await call('POST', '/queue', { ids: ['x'] })).status).toBe(400);
  });

  it('gives its review pages to the portal, only from inside and only to moderators with a second factor', async () => {
    const id = await paper({ read_at: null, title: 'Long one', pages: 90 }), web = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store: new FakeStore(), oidc: {} as never });
    const ask = async (url: string, o: { t?: string; h?: Record<string, string>; body?: string } = {}) => web.inject({ url, method: o.body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${o.t ?? await token()}`, 'x-portal-csrf': 'c'.repeat(43), ...(o.body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }), ...o.h }, ...(o.body === undefined ? {} : { payload: o.body }) });
    const page = await ask('/moderate'); expect(page.statusCode).toBe(200); for (const x of ['<!--portal:top-->', 'OCR queue', 'Long one', '90 pages, large', `data-csrf="${'c'.repeat(43)}"`]) expect(page.body).toContain(x); expect(page.body).not.toContain('<footer>');
    for (const o of [{ t: await token(student, ['student']) }, { t: await token(mod, ['moderator'], {}) }]) expect((await ask('/moderate', o)).statusCode).toBe(403);
    expect((await ask('/moderate', { h: { 'x-forwarded-for': '10.1.1.1' } })).statusCode).toBe(302); expect((await ask('/my')).statusCode).toBe(302);          // through the gate, or another page: the normal sign-in
    expect((await ask(`/moderate/${id}/reject`, { body: 'csrf=wrong&reason=Too+large' })).statusCode).toBe(403); expect((await ask(`/moderate/${id}/reject`, { body: `csrf=${'c'.repeat(43)}&reason=Too+large` })).statusCode).toBe(200);
    expect((await ask('/moderate/strip')).body).toContain('empty, every file has been read'); await web.close();
  });
  it('the OCR queue shows which file is being read: the one a worker holds', async () => {
    const a = await paper({ read_at: null, title: 'First' }), b = await paper({ read_at: null, title: 'Second' }); expect(await readingNow(pool, [a, b])).toEqual(new Set());
    const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SELECT 1 FROM uploads.uploads WHERE id = $1 FOR UPDATE', [b]); expect(await readingNow(pool, [a, b])).toEqual(new Set([b])); await c.query('ROLLBACK'); } finally { c.release(); } expect(await readingNow(pool, [a, b])).toEqual(new Set());
  });

  it('adds, changes, renames and retires a course; files follow; everything is in the log', async () => {
    expect((await call('POST', '/courses', { code: 'zzl-101', ...course })).body).toMatchObject({ code: 'ZZL101', credits: 3, offerings: [{ programme: 'CSE', semester: 5 }, { programme: 'ECE', semester: 0 }] });
    expect((await call('POST', '/courses', { code: 'ZZL101', ...course })).status).toBe(409);
    for (const x of [{ code: 'NOPE' }, { title: 'x' }, { credits: 99 }, { offerings: [{ programme: 'XXX', semester: 1 }] }, { offerings: [{ programme: 'CSE', semester: 9 }] }, { offerings: 'all' }]) expect((await call('POST', '/courses', { code: 'ZZL102', ...course, ...x })).status).toBe(400);
    const id = await paper({ course: 'ZZL101', status: 'approved' });
    expect((await call('PATCH', '/courses/ZZL101', { ...course, code: 'ZZL102', title: 'Software Testing' })).body).toMatchObject({ code: 'ZZL102', title: 'Software Testing', papers: 1 });
    expect((await pool.query(`SELECT course FROM uploads.uploads WHERE id = $1`, [id])).rows[0].course).toBe('ZZL102');
    expect((await call('PATCH', '/courses/ZZL102', { ...course, code: 'CSL301' })).status).toBe(409);
    await call('PATCH', '/courses/ZZL102', { ...course, title: 'Software Testing Lab', retired: true });
    expect((await findCourses(pool, 'pyq', 'ZZL102')).some((c) => c.code === 'ZZL102')).toBe(true);                       // it still holds a file
    await pool.query(`DELETE FROM uploads.uploads`); expect((await findCourses(pool, 'pyq', 'ZZL102')).some((c) => c.code === 'ZZL102')).toBe(false);
    expect((await call('GET', '/courses?show=retired')).body.items.map((c: any) => c.code)).toContain('ZZL102');
    const log = (await call('GET', '/changes')).body.items; expect(log.slice(0, 3).map((x: any) => x.action)).toEqual(['course_change', 'course_change', 'course_add']); expect(log[1].detail).toMatchObject({ from: { code: 'ZZL101' }, to: { code: 'ZZL102' }, files: 1 });
  });

  it('a code typed by a student: listed, then put on the list or joined with the right course', async () => {
    await paper({ course: 'ZZL103', checks: '{"clamav":"ok","new_course":"Testing"}' });
    expect((await call('GET', '/courses')).body.proposed).toEqual([expect.objectContaining({ code: 'ZZL103', name: 'Testing', files: 1 })]);
    expect((await call('POST', '/courses/ZZL103/join', { into: 'NOPE999' })).status).toBe(404);
    expect((await call('POST', '/courses/ZZL103/join', { into: 'CSL301' })).body).toEqual({ files: 1 });
    expect((await call('GET', '/courses')).body.proposed).toEqual([]); expect((await call('POST', '/courses/ZZL103/join', { into: 'CSL301' })).status).toBe(404);
  });

  it('joins two courses, but never two published copies of one exam', async () => {
    await call('POST', '/courses', { code: 'ZZL101', ...course }); await call('POST', '/courses', { code: 'ZZL102', ...course, aliases: 'QA' });
    await paper({ course: 'ZZL101', status: 'approved' }); const twin = await paper({ course: 'ZZL102', status: 'approved' });
    const no = await call('POST', '/courses/ZZL101/join', { into: 'ZZL102' }); expect([no.status, no.body.code]).toEqual([409, 'paper_exists']);
    expect((await call('GET', '/courses?q=zzl101')).body.items.length).toBe(1);                                            // nothing half done
    await pool.query(`DELETE FROM uploads.uploads WHERE id = $1`, [twin]); expect((await call('POST', '/courses/ZZL101/join', { into: 'ZZL102' })).body).toEqual({ files: 1 });
    const [c] = (await call('GET', '/courses?q=zzl')).body.items; expect(c).toMatchObject({ code: 'ZZL102', papers: 1 }); expect(c.aliases.split(' ')).toEqual(expect.arrayContaining(['QA', 'TOS', 'ZZL101']));
    expect((await call('POST', '/courses/ZZL102/join', { into: 'ZZL102' })).status).toBe(400);
  });

  it('moves a published file to another course, exam or year, with a new title, unless the place is taken', async () => {
    const id = await paper({ status: 'approved' }), other = await paper({ status: 'approved', course: 'CSL302' });
    expect((await call('GET', '/files?q=database')).body.items.map((f: any) => f.id)).toContain(id); expect((await call('GET', '/files?course=CSL302')).text).not.toContain('Aarav');
    expect((await call('PATCH', `/files/${id}`, { course: 'CSL302' })).body.code).toBe('paper_exists');
    expect((await call('PATCH', `/files/${id}`, { course: 'CSL302', exam: 'mid_sem', year: 2023 })).status).toBe(200);
    expect((await pool.query(`SELECT course, exam_type, year, title FROM uploads.uploads WHERE id = $1`, [id])).rows[0]).toEqual({ course: 'CSL302', exam_type: 'mid_sem', year: 2023, title: 'Computer Networks Mid sem 2023-24' });
    expect((await call('PATCH', `/files/${id}`, { course: 'NOPE999' })).status).toBe(400); expect((await call('PATCH', `/files/${randomUUID()}`, { course: 'CSL302' })).status).toBe(404);
    expect((await call('GET', '/changes')).body.items[0]).toMatchObject({ action: 'move_published', detail: { from: { course: 'CSL301' }, to: { course: 'CSL302', exam: 'mid_sem' } } }); expect(other).toBeTruthy();
  });

  it('two moderators at once: the same course is added once', async () => {
    const r = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/courses', { code: 'ZZL101', ...course }))); expect(r.filter((x) => x.status === 200).length).toBe(1); expect(r.filter((x) => x.status === 409).length).toBe(7);
  });
});
