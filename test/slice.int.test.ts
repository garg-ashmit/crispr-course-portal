import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { studentOf } from '../src/catalogue/plan.js';
import { videoOf } from '../src/content/material.js';
import type { User } from '../src/content/service.js';
import { createStubLedger } from '../src/ledger/client.js';
import { ledgerOnce } from '../src/ledger/worker.js';
import { relayOnce, type Envelope } from '../src/outbox/relay.js';
import type { OidcClient } from '../src/web/auth.js';
import { FakeStore, makeAuth, testConfig } from './helpers.js';

// Full thin slice through the web routes: sign-in -> upload -> review -> publish -> search -> download -> earn -> leaderboard.
const url = process.env.TEST_DATABASE_URL;
const student: User = { sub: '00000000-0000-4000-8000-000000000001', name: 'Aarav', email: 'st22cse001@students.example.org', roles: ['student'], mfa: false };
const teacher: User = { sub: '00000000-0000-4000-8000-000000000002', name: 'Tara', roles: ['teacher'], mfa: false };
const mod: User = { sub: '00000000-0000-4000-8000-000000000003', name: 'Mira', roles: ['moderator'], mfa: true };
const mod2: User = { sub: '00000000-0000-4000-8000-000000000004', name: 'Moe', roles: ['moderator'], mfa: true };
const modNoMfa: User = { ...mod2, sub: '00000000-0000-4000-8000-000000000005', mfa: false };

/** stand-in for the OIDC round trip: the "code" names the user to sign in */
function fakeOidc(): OidcClient {
  const users = new Map([student, teacher, mod, mod2, modNoMfa].map((u) => [u.sub, u]));
  return {
    async discovery() { return { issuer: 'http://idp', authorization_endpoint: 'http://idp/auth', token_endpoint: 'http://idp/token', jwks_uri: 'http://idp/jwks', end_session_endpoint: 'http://idp/end' }; },
    async start(returnTo) { return { url: `http://idp/authorize?rt=${encodeURIComponent(returnTo)}`, state: 'st' }; },
    async finish(_state, code) { return { user: users.get(code)!, idToken: 'id', refreshToken: 'r', returnTo: '/' }; },
    async refresh() { throw new Error('not asked in this test'); },
  };
}

function eventValidators() {
  const dir = new URL('../contracts/events/', import.meta.url);
  const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  ajv.addSchema(load('envelope.schema.json'));
  return Object.fromEntries(['upload.received', 'upload.approved', 'upload.rejected'].map((t) => [t, ajv.compile(load(`${t}.schema.json`))]));
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

describe.skipIf(!url)('thin slice (database)', () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  let store: FakeStore;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    store = new FakeStore();
    const auth = await makeAuth();
    app = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store, oidc: fakeOidc() });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE uploads.upload_sessions, uploads.links, uploads.uploads, ops.outbox, ops.web_sessions, ops.login_states CASCADE');
  });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  async function signIn(u: User) {
    const r = await app.inject({ url: '/auth/callback?state=st&code=' + u.sub, cookies: { cp_login: 'st' } });
    expect(r.statusCode).toBe(302);
    const cookie = r.cookies.find((c) => c.name === 'cp_session')!.value;
    const csrf = (await pool.query(`SELECT csrf FROM ops.web_sessions WHERE sub = $1 ORDER BY created_at DESC LIMIT 1`, [u.sub])).rows[0].csrf;
    return { cookies: { cp_session: cookie }, csrf };
  }

  function multipart(fields: Record<string, string>, file: Buffer, filename = 'paper.pdf') {
    const b = '----cpboundary';
    const parts = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
    const body = Buffer.concat([
      Buffer.from(parts + `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
      file, Buffer.from(`\r\n--${b}--\r\n`),
    ]);
    return { payload: body, headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
  }

  async function upload(u: User, title = 'Operating Systems end sem 2024', file = PDF) {
    const s = await signIn(u);
    const r = await app.inject({
      method: 'POST', url: '/upload', cookies: s.cookies,
      ...multipart({ csrf: s.csrf, title, course: 'CSL301', semester: '5', year: '2024', type: 'pyq', exam_type: 'end_sem' }, file),
    });
    expect(r.statusCode, r.body).toBe(303);
    return new URL(r.headers.location as string, 'http://x').searchParams.get('uploaded')!;
  }

  const form = (o: Record<string, string>) => ({ payload: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

  it('runs the whole slice and emits valid events', async () => {
    // anonymous: pages render, upload redirects to sign-in
    expect((await app.inject({ url: '/' })).headers.location).toBe('/pyq');
    expect((await app.inject({ url: '/pyq' })).statusCode).toBe(200);
    const anon = await app.inject({ url: '/upload' });
    expect(anon.statusCode).toBe(302);
    expect(anon.headers.location).toContain('/login?return_to=%2Fupload');

    const id = await upload(student);
    const row = (await pool.query('SELECT status, bucket, object_key, checks FROM uploads.uploads WHERE id = $1', [id])).rows[0];
    expect(row.status).toBe('prepared'); // PREP_MODE=inline stub
    expect(row.bucket).toBe('quarantine');
    expect(row.object_key).toMatch(new RegExp(`^test/content-portal/\\d{4}/${id}$`));
    expect(store.blobs.get(`quarantine/${row.object_key}`)).toEqual(PDF);

    // not published yet: not searchable, detail 404
    expect((await app.inject({ url: `/items/${id}` })).statusCode).toBe(404);

    // students cannot moderate; moderators without a second factor cannot either
    const st = await signIn(student);
    expect((await app.inject({ url: '/moderate', cookies: st.cookies })).statusCode).toBe(403);
    const nm = await signIn(modNoMfa);
    expect((await app.inject({ url: '/moderate', cookies: nm.cookies })).statusCode).toBe(403);

    // moderator: queue, preview, approve (CSRF checked)
    const m = await signIn(mod);
    expect((await app.inject({ url: '/moderate', cookies: m.cookies })).body).toContain('/moderate/c/CSL301');
    const q = await app.inject({ url: '/moderate/c/CSL301', cookies: m.cookies });
    expect(q.statusCode).toBe(200);
    expect(q.body).toContain('Operating Systems end sem 2024');
    expect((await app.inject({ url: `/moderate/${id}/file`, cookies: m.cookies })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: 'wrong' }) })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
    expect(ok.statusCode, ok.body).toBe(303);
    const pub = (await pool.query('SELECT status, published_bucket, published_key FROM uploads.uploads WHERE id = $1', [id])).rows[0];
    expect(pub).toMatchObject({ status: 'approved', published_bucket: 'published' });
    expect(store.blobs.get(`published/${pub.published_key}`)).toEqual(PDF);

    // browse + typo-tolerant search
    for (const term of ['operating', 'opertaing systms', 'cs301', 'end sem']) {
      const r = await app.inject({ url: `/pyq?q=${encodeURIComponent(term)}` });
      expect(r.body, term).toContain(`/items/${id}`);
    }
    expect((await app.inject({ url: '/pyq?q=thermodynamics' })).body).not.toContain(`/items/${id}`);

    // download: signed-in only, counted
    expect((await app.inject({ url: `/items/${id}/download` })).statusCode).toBe(302);
    const dl = await app.inject({ url: `/items/${id}/download`, cookies: st.cookies });
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload).toEqual(PDF);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect((await pool.query('SELECT download_count FROM uploads.uploads WHERE id = $1', [id])).rows[0].download_count).toBe('1');

    // ledger (stub): uploader would earn, then leaderboard shows it
    expect(await ledgerOnce(pool, createStubLedger(10))).toBe(1);
    const lr = (await pool.query('SELECT state, amount, idempotency_key, reason FROM ops.ledger_requests WHERE upload_id = $1', [id])).rows[0];
    expect(lr).toEqual({ state: 'stubbed', amount: 10, idempotency_key: `upload_approved:${id}`, reason: 'upload_approved' });
    const lb = await app.inject({ url: '/leaderboard' });
    expect(lb.body).toContain('Aarav');
    expect((await app.inject({ url: '/my', cookies: st.cookies })).body).toContain('would earn 10');

    // events through the outbox relay, validated against contracts/events
    const sent: Envelope[] = [];
    await relayOnce(pool, { publish: async (_k, e) => { sent.push(e); }, close: async () => undefined }, { producer: 'content-portal' });
    const v = eventValidators();
    expect(sent.map((e) => e.type)).toEqual(['upload.received', 'upload.approved']);
    for (const e of sent) expect(v[e.type]!(e), JSON.stringify(v[e.type]!.errors)).toBe(true);
  });

  it('nobody approves their own upload; rejection needs a reason and emits upload.rejected', async () => {
    const id = await upload(mod, 'Mira own notes');
    const m = await signIn(mod);
    const own = await app.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
    expect(own.statusCode).toBe(403);
    const m2 = await signIn(mod2);
    expect((await app.inject({ method: 'POST', url: `/moderate/${id}/reject`, cookies: m2.cookies, ...form({ csrf: m2.csrf, reason: '' }) })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url: `/moderate/${id}/reject`, cookies: m2.cookies, ...form({ csrf: m2.csrf, reason: 'Blurry scan, please re-upload' }) });
    expect(r.statusCode).toBe(303);
    expect((await app.inject({ url: '/my', cookies: m.cookies })).body).toContain('Blurry scan, please re-upload');
    // a decided upload cannot be decided again
    expect((await app.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m2.cookies, ...form({ csrf: m2.csrf }) })).statusCode).toBe(409);
    const ev = (await pool.query(`SELECT type, data FROM ops.outbox WHERE type = 'upload.rejected'`)).rows[0];
    expect(ev.data).toMatchObject({ upload_id: id, user_id: mod.sub, moderator_id: mod2.sub, reason: 'Blurry scan, please re-upload' });
  });

  it('teachers never earn; hostile files are refused', async () => {
    const id = await upload(teacher, 'Official syllabus test paper');
    const m = await signIn(mod);
    await app.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
    expect((await pool.query('SELECT state FROM ops.ledger_requests WHERE upload_id = $1', [id])).rows[0].state).toBe('exempt');
    expect(await ledgerOnce(pool, createStubLedger(10))).toBe(0);

    const s = await signIn(student);
    const exe = await app.inject({
      method: 'POST', url: '/upload', cookies: s.cookies,
      ...multipart({ csrf: s.csrf, title: 'Totally a paper', course: 'CSL301', semester: '5', year: '2024', type: 'pyq' }, Buffer.from('MZ\x90\x00evil'), 'paper.pdf'),
    });
    expect(exe.statusCode).toBe(415);
    const nocsrf = await app.inject({
      method: 'POST', url: '/upload', cookies: s.cookies,
      ...multipart({ csrf: 'nope', title: 'Paper', course: 'CSL301', semester: '5', year: '2024', type: 'pyq' }, PDF),
    });
    expect(nocsrf.statusCode).toBe(403);
  });

  describe('upload pop-up', () => {
    const post = (s: { cookies: Record<string, string>; csrf: string }, url: string, body?: object, method: 'POST' | 'DELETE' = 'POST') =>
      app.inject({ method, url, cookies: s.cookies, headers: { 'x-csrf': s.csrf }, ...(body ? { payload: body } : {}) });
    const addFile = (s: { cookies: Record<string, string>; csrf: string }, file: Buffer, name = 'os.pdf') => {
      const m = multipart({}, file, name);
      return app.inject({ method: 'POST', url: '/drafts?side=pyq', cookies: s.cookies, payload: m.payload, headers: { ...m.headers, 'x-csrf': s.csrf } });
    };
    const details = (id: string, o = {}) => ({ id, side: 'pyq', course: 'csl 207', year: 2024, kind: 'end_sem', name: 'Night Owl', quote: 'Stay curious.', ...o });

    it('shows the guidelines once', async () => {
      const s = await signIn(student);
      await pool.query('DELETE FROM uploads.guideline_acceptances');
      expect((await app.inject({ url: '/upload.json' })).statusCode).toBe(401);
      expect((await app.inject({ url: '/upload.json', cookies: s.cookies })).json()).toMatchObject({ guidelines: true, tokens: true });
      expect((await app.inject({ method: 'POST', url: '/upload/guidelines', cookies: s.cookies })).statusCode).toBe(403); // no CSRF header
      expect((await post(s, '/upload/guidelines')).statusCode).toBe(200);
      expect((await app.inject({ url: '/upload.json', cookies: s.cookies })).json().guidelines).toBe(false);
    });

    it('keeps drafts private, then submits them all together', async () => {
      const s = await signIn(student);
      const a = (await addFile(s, Buffer.concat([PDF, Buffer.from('a')]))).json().id as string;
      const b = (await addFile(s, Buffer.concat([PDF, Buffer.from('b')]))).json().id as string;
      const m = await signIn(mod);
      expect((await app.inject({ url: `/drafts/${a}/file`, cookies: m.cookies })).statusCode).toBe(404);
      expect((await app.inject({ url: '/moderate', cookies: m.cookies })).body).toContain('Nothing is waiting');
      expect((await app.inject({ url: '/my', cookies: s.cookies })).body).toContain('not uploaded anything');
      expect((await app.inject({ url: `/drafts?ids=${a},${b}`, cookies: s.cookies })).json().items.map((x: { state: string }) => x.state)).toEqual(['ready', 'ready']);

      // one bad row and nothing is submitted
      for (const bad of [{ name: 'chutiya' }, { quote: 'what the f u c k' }, { quote: 'F*ck this' }, { name: '' }, { kind: 'nope' }, { year: 1999 }, { course: 'cooking' }, { name: 'x'.repeat(61) }]) {
        expect((await post(s, '/drafts/submit', { files: [details(a), details(b, bad)] })).statusCode, JSON.stringify(bad)).toBe(400);
      }
      expect((await pool.query('SELECT count(*)::int AS n FROM uploads.uploads WHERE submitted_at IS NOT NULL')).rows[0].n).toBe(0);
      expect((await post(m, '/drafts/submit', { files: [details(a)] })).statusCode).toBe(404); // somebody else's

      const ok = await post(s, '/drafts/submit', { files: [details(a), details(b, { kind: 'sessional_1', quote: 'wtf, it works' })] });
      expect(ok.statusCode, ok.body).toBe(200);
      expect((await pool.query('SELECT footer_unsure FROM uploads.uploads WHERE id = ANY ($1) ORDER BY exam_type', [[a, b]])).rows.map((r) => r.footer_unsure)).toEqual([false, true]);
      expect(ok.json().names).toEqual(['CSL207 Operating Systems End sem 2024-25.pdf', 'CSL207 Operating Systems Sessional 1 2024-25.pdf']);
      const row = (await pool.query('SELECT course, semester, type, exam_type, footer_author, uploader_student_id FROM uploads.uploads WHERE id = $1', [a])).rows[0];
      expect(row).toMatchObject({ course: 'CSL207', type: 'pyq', exam_type: 'end_sem', footer_author: 'Night Owl', uploader_student_id: student.email!.split('@')[0]!.toUpperCase() });
      expect(row.semester).toBeGreaterThan(0);
      expect((await app.inject({ url: '/moderate/c/CSL207?tab=end', cookies: m.cookies })).body).toContain('aria-label="Select Operating Systems End sem 2024-25"');
      expect((await post(s, '/drafts/submit', { files: [details(a)] })).statusCode).toBe(404); // only once
    });

    it('fills in the form from page 1 and knows what is already there', async () => {
      const s = await signIn(student);
      const ids: string[] = [];
      for (const x of ['g1', 'g2', 'g3']) ids.push((await addFile(s, Buffer.concat([PDF, Buffer.from(x)]))).json().id);
      const heads = ['EXAMPLE INSTITUTE\nOperating Systems (CSL 207)\nEnd Sem Examination\nNovember 2024', 'EXAMPLE INSTITUTE\nTheory of Computation CSL303\nEnd Sem\n12/11/2024', null];
      for (const [i, h] of heads.entries()) await pool.query('UPDATE uploads.uploads SET head_text = $2 WHERE id = $1', [ids[i], h]);
      const g = (await app.inject({ url: `/drafts/guess?ids=${ids}`, cookies: s.cookies })).json().items;
      expect(g[0]).toMatchObject({ id: ids[0], title: 'Operating Systems', course: { value: 'CSL207', trust: 'sure' }, exam: { value: 'end_sem', trust: 'sure' }, year: { value: 2024, trust: 'sure' } });
      expect(g[1]).toMatchObject({ course: { value: 'CSL303' } });
      expect(g[2]).toEqual({ id: ids[2], pending: true });

      const m = await signIn(mod);
      const slotUrl = '/drafts/slot?course=csl%20207&year=2024&exam=end_sem';
      expect((await app.inject({ url: slotUrl, cookies: s.cookies })).json()).toEqual({});
      expect((await post(s, '/drafts/submit', { files: [details(ids[0]!)] })).statusCode).toBe(200);
      await app.inject({ method: 'POST', url: `/moderate/${ids[0]}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
      expect((await app.inject({ url: slotUrl, cookies: s.cookies })).json().there).toMatchObject({ id: ids[0] });
      const again = await post(s, '/drafts/submit', { files: [details(ids[1]!)] });
      expect(again.statusCode).toBe(409); expect(again.json().code).toBe('exists');
      expect((await post(s, '/drafts/submit', { files: [details(ids[1]!, { clearer: true })] })).statusCode).toBe(200);
      expect((await pool.query('SELECT replaces FROM uploads.uploads WHERE id = $1', [ids[1]])).rows[0].replaces).toBe(ids[0]);
      expect((await app.inject({ url: `/moderate/view?id=${ids[1]}`, cookies: m.cookies })).body).toContain('The student says this copy is clearer');
    });

    it('takes courses of the list only; a missing one can be proposed, and the moderator has to check it', async () => {
      const s = await signIn(student); const m = await signIn(mod);
      const id = (await addFile(s, Buffer.concat([PDF, Buffer.from('new course')]), 'new.pdf')).json().id as string;
      const none = await post(s, '/drafts/submit', { files: [details(id, { course: 'CSL999' })] });
      expect(none.statusCode).toBe(400); expect(none.json().code).toBe('unknown_course');
      for (const newCourse of ['', 'ab', 'x'.repeat(101), 7]) expect((await post(s, '/drafts/submit', { files: [details(id, { course: 'CSL999', newCourse })] })).statusCode, String(newCourse).slice(0, 5)).toBe(400);
      expect((await post(s, '/drafts/submit', { files: [details(id, { course: 'CSL999', newCourse: 'Quantum  Compilers' })] })).statusCode).toBe(200);
      const row = async () => (await pool.query('SELECT title, course, checks FROM uploads.uploads WHERE id = $1', [id])).rows[0];
      expect((await row()).title).toContain('Quantum Compilers End sem'); expect((await row()).checks.new_course).toBe('Quantum Compilers');
      await pool.query(`UPDATE uploads.uploads SET stamped_at = now(), read_at = now() WHERE id = $1`, [id]);
      expect((await app.inject({ url: `/moderate/view?id=${id}`, cookies: m.cookies })).body).toContain('CSL999 is not in our list of courses');
    });

    it('takes a file whose check is still running, but never one that was refused', async () => {
      const s = await signIn(student);
      const id = (await addFile(s, Buffer.concat([PDF, Buffer.from('early')]), 'early.pdf')).json().id as string;
      const bad = (await addFile(s, Buffer.concat([PDF, Buffer.from('refused')]), 'refused.pdf')).json().id as string;
      const back = async (x: string, status: string) => pool.query(`ALTER TABLE uploads.uploads DISABLE TRIGGER uploads_status_transition`).then(() => pool.query(`UPDATE uploads.uploads SET status = $2, failure_reason = CASE WHEN $2 = 'failed' THEN 'virus_detected' END WHERE id = $1`, [x, status])).finally(() => pool.query(`ALTER TABLE uploads.uploads ENABLE TRIGGER uploads_status_transition`));
      await back(id, 'uploaded'); await back(bad, 'failed');
      expect((await post(s, '/drafts/submit', { files: [details(bad)] })).statusCode).toBe(409);
      expect((await post(s, '/drafts/submit', { files: [details(id)] })).statusCode).toBe(200);
      expect((await pool.query('SELECT status, submitted_at IS NOT NULL AS sent FROM uploads.uploads WHERE id = $1', [id])).rows[0]).toEqual({ status: 'uploaded', sent: true });
    });

    it('takes a bundle apart and keeps it as long as one of its papers exists', async () => {
      const s = await signIn(student); const m = await signIn(mod);
      const id = (await addFile(s, Buffer.concat([PDF, Buffer.from('bundle')]), 'all.pdf')).json().id as string;
      const first = (t: string) => `EXAMPLE INSTITUTE of Technology\n${t}\nEnd Sem Examination November 2024\nMax Marks 60 Duration`;
      expect((await app.inject({ url: `/drafts/${id}/starts`, cookies: s.cookies })).json().ready).toBe(false);
      await pool.query('UPDATE uploads.uploads SET pages = 6, cleaned_key = object_key, page_heads = $2 WHERE id = $1', [id, [first('CSL207 Operating Systems'), 'x', first('CSL303 Theory of Computation'), 'x', first('CSL302 Computer Networks'), 'x']]);
      expect((await app.inject({ url: `/drafts/${id}/starts`, cookies: s.cookies })).json()).toEqual({ ready: true, starts: [1, 3, 5], maybe: [] });
      const split = (parts: unknown, who_ = s) => post(who_, `/drafts/${id}/split`, { parts });
      for (const bad of [[], [[1, 1]], [[7]], [[0]], [[1], []], 'x', [['1']]]) expect((await split(bad)).statusCode, JSON.stringify(bad)).toBe(400);
      expect((await split([[1]], m)).statusCode).toBe(404);
      const row = async (x: string) => (await pool.query('SELECT status, bundle_pages, head_text, is_bundle, checks FROM uploads.uploads WHERE id = $1', [x])).rows[0];

      // "it is one paper": nothing is cut, the moderator is told
      expect((await split([[1, 2, 3, 4, 5, 6]])).json().ids).toEqual([id]);
      expect((await row(id)).checks.bundle).toEqual({ app_saw: 3 });
      // cut, then cut again differently: the first cut leaves nothing behind
      expect((await split([[1, 2], [3, 4], [5, 6]])).json().ids).toHaveLength(3);
      const ids = (await split([[2, 1], [3, 4, 5]])).json().ids as string[];
      expect((await pool.query('SELECT count(*)::int AS n FROM uploads.uploads WHERE bundle_id = $1', [id])).rows[0].n).toBe(2);
      expect(await row(ids[1]!)).toMatchObject({ status: 'uploaded', bundle_pages: [3, 4, 5], checks: { bundle: { part: 2, of: 2, name: 'all.pdf', removed: [6], reordered: true, moved: true, app_saw: 3 } } });
      expect((await app.inject({ url: `/drafts/guess?ids=${ids[1]}`, cookies: s.cookies })).json().items[0].course.value).toBe('CSL303');

      // a paper can be sent before the workers have cut it; the bundle itself never can
      expect((await post(s, '/drafts/submit', { files: [details(id)] })).statusCode).toBe(409);
      expect((await post(s, '/drafts/submit', { files: [details(ids[1]!, { course: 'CSL303' })] })).statusCode).toBe(200);
      expect((await split([[1]])).statusCode).toBe(409);
      expect((await post(s, `/drafts/${id}`, undefined, 'DELETE')).statusCode).toBe(200);
      expect([await row(id), await row(ids[0]!), await row(ids[1]!)].map((x) => !!x)).toEqual([true, false, true]);
      await pool.query(`UPDATE uploads.uploads SET status = 'prepared', stamped_at = now(), read_at = now(), cleaned_key = object_key, pages = 3 WHERE id = $1`, [ids[1]]);
      const v = (await app.inject({ url: `/moderate/view?id=${ids[1]}`, cookies: m.cookies })).body;
      expect(v).toContain('Part 2 of 2 from all.pdf, page 3, 4, 5'); expect(v).toContain('The student removed page 6');
      expect((await app.inject({ url: `/moderate/${ids[1]}/file?original=1`, cookies: m.cookies })).rawPayload.toString()).toContain('bundle');
    });

    it('serves every script the browser is told to load', async () => {
      const dir = new URL('../public/assets/', import.meta.url);
      const names = new Set(readdirSync(dir).filter((f) => f.endsWith('.js')).flatMap((f) => [f, ...[...readFileSync(new URL(f, dir), 'utf8').matchAll(/from '\/assets\/([^']+)'/g)].map((m) => m[1]!)]));
      expect(names).toContain('split.js');
      for (const n of names) expect((await app.inject({ url: `/assets/${n}` })).statusCode, n).toBe(200);
    });

    it('keeps the last chosen side in the switch on pages that belong to neither', async () => {
      const s = await signIn(student);
      const at = async (cp_mode: string) => /<a href="[^"]*" data-side="([a-z]+)" class="on"/.exec((await app.inject({ url: '/gpa', cookies: { ...s.cookies, cp_mode } })).body)?.[1];
      expect(await at('pyq')).toBe('pyq');
      expect(await at('material')).toBe('material');
    });

    it('gives scripts an address that changes with every new version', async () => {
      const s = await signIn(student);
      const r = await app.inject({ url: '/gpa', cookies: s.cookies });
      const own = [...r.body.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css)[^"]*)"/g)].map((m) => m[1]!);
      expect(own.length).toBeGreaterThan(3);
      for (const u of own) { expect(u).toMatch(/\?v=[0-9a-f]{10}$/); expect((await app.inject({ url: u })).statusCode, u).toBe(200); }
    });

    it('gives the viewer pieces of a file, and refuses pieces that do not exist', async () => {
      const s = await signIn(student);
      const id = (await addFile(s, Buffer.concat([PDF, Buffer.from('range')]))).json().id as string;
      const get = (range?: string) => app.inject({ url: `/drafts/${id}/file`, cookies: s.cookies, headers: range ? { range } : {} });
      const whole = await get(); expect(whole.statusCode).toBe(200); expect(whole.headers['accept-ranges']).toBe('bytes');
      const part = await get('bytes=0-4'); expect(part.statusCode).toBe(206); expect(part.body).toBe('%PDF-'); expect(part.headers['content-range']).toBe(`bytes 0-4/${whole.rawPayload.length}`);
      expect((await get('bytes=999999-')).statusCode).toBe(416); expect((await get('bytes=0-1,3-4')).statusCode).toBe(200);
    });

    it('takes question papers only as PDF or photo', async () => {
      const s = await signIn(student);
      expect((await addFile(s, Buffer.from('PK\x03\x04 a word file'), 'paper.docx')).statusCode).toBe(415);
    });

    it('removes a draft and its file, never a submitted upload, and refuses what is already published', async () => {
      const s = await signIn(student);
      const id = (await addFile(s, Buffer.concat([PDF, Buffer.from('c')]))).json().id as string;
      const key = (await pool.query('SELECT object_key FROM uploads.uploads WHERE id = $1', [id])).rows[0].object_key;
      expect((await post(s, `/drafts/${id}`, undefined, 'DELETE')).statusCode).toBe(200);
      expect(store.blobs.has(`quarantine/${key}`)).toBe(false);
      const sent = await upload(student);
      expect((await post(s, `/drafts/${sent}`, undefined, 'DELETE')).statusCode).toBe(404);
      const m = await signIn(mod);
      await app.inject({ method: 'POST', url: `/moderate/${sent}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
      expect((await addFile(s, PDF)).json()).toMatchObject({ code: 'duplicate' });
      expect((await addFile(s, Buffer.from('MZ not a pdf'), 'x.pdf')).statusCode).toBe(415);
    });
  });

  describe('moderator screens', () => {
    const wait = async (course: string, title: string, by = student.sub, o: Record<string, unknown> = {}) => {
      const id = randomUUID();
      for (const x of ['', '.clean', '.final']) await store.putObject('quarantine', `k/${id}${x}`, Buffer.from(`%PDF ${x || 'original'}`));
      await pool.query(`INSERT INTO uploads.uploads (id, user_id, status, course, semester, year, type, exam_type, title, content_type, size_bytes, bucket, object_key, cleaned_key, final_key, stamped_at, read_at, pages, footer_author, footer_quote, checks)
        VALUES ($1, $2, 'prepared', $3, 3, 2024, 'pyq', 'end_sem', $4, 'application/pdf', 10, 'quarantine', $5, $5 || '.clean', $5 || '.final', now(), now(), 1, 'Asha', 'Hello', $6)`,
      [id, by, course, title, `k/${id}`, JSON.stringify({ clamav: 'ok', cleaned_type: 'application/pdf', ...o })]);
      return id;
    };
    const post = (s: { cookies: Record<string, string>; csrf: string }, url: string, b: Record<string, string> = {}, to = app) => {
      const f = form({ csrf: s.csrf, ...b });
      return to.inject({ method: 'POST', url, cookies: s.cookies, payload: f.payload, headers: { ...f.headers, accept: 'application/json' } });
    };

    it('lists the busiest subject first, without the own uploads, and counts them in the top bar', async () => {
      await wait('CSL302', 'Networks'); await wait('CSL207', 'OS 1'); await wait('CSL207', 'OS 2'); await wait('CSL301', 'Mine', mod.sub);
      const m = await signIn(mod);
      const b = (await app.inject({ url: '/moderate', cookies: m.cookies })).body;
      expect(b.indexOf('/moderate/c/CSL207')).toBeLessThan(b.indexOf('/moderate/c/CSL302'));
      expect(b).not.toContain('/moderate/c/CSL301');
      expect(b).toContain('aria-label="3 waiting"');
      const g = (await app.inject({ url: '/moderate/c/CSL207', cookies: m.cookies })).body;
      expect(g).toContain('OS 1'); expect(g).toContain('OS 2'); expect(g).not.toContain('Networks');
    });

    it('opens one to four files and is closed to students', async () => {
      const ids = await Promise.all([1, 2, 3, 4, 5].map((n) => wait('CSL207', `OS ${n}`)));
      const m = await signIn(mod); const st = await signIn(student);
      const b = (await app.inject({ url: `/moderate/view?${ids.map((i) => `id=${i}`).join('&')}`, cookies: m.cookies })).body;
      expect(b.match(/<article/g)).toHaveLength(4);
      expect(b).toContain('Scroll all files together');
      for (const url of ['/moderate/c/CSL207', `/moderate/view?id=${ids[0]}`, `/moderate/${ids[0]}/file`, `/moderate/${ids[0]}/state`]) expect((await app.inject({ url, cookies: st.cookies })).statusCode, url).toBe(403);
      expect((await post(st, `/moderate/${ids[0]}/footer`, { name: 'x', quote: 'y' })).statusCode).toBe(403);
    });

    it('prints an edited name again before the file can be published, and writes it down', async () => {
      const auth = await makeAuth();
      const w = await buildApp({ config: { ...testConfig, prepMode: 'workers' }, pool, readPool: pool, verifier: auth.verifier, store, oidc: fakeOidc() });
      const id = await wait('CSL207', 'OS');
      const m = await signIn(mod);
      expect((await post(m, `/moderate/${id}/footer`, { name: 'chutiya', quote: 'x' }, w)).statusCode).toBe(400);
      expect((await post(m, `/moderate/${id}/footer`, { name: '', quote: 'x' }, w)).statusCode).toBe(400);
      expect((await post(m, `/moderate/${id}/footer`, { name: 'Asha', quote: 'Hello' }, w)).statusCode).toBe(200); // nothing changed
      expect((await w.inject({ url: `/moderate/${id}/state`, cookies: m.cookies })).json()).toEqual({ status: 'prepared', stamped: true });
      expect((await post(m, `/moderate/${id}/footer`, { name: 'Asha R', quote: 'Hello' }, w)).statusCode).toBe(200);
      expect((await w.inject({ url: `/moderate/${id}/state`, cookies: m.cookies })).json().stamped).toBe(false);
      expect((await post(m, `/moderate/${id}/approve`, {}, w)).statusCode).toBe(409);
      await pool.query('UPDATE uploads.uploads SET stamped_at = now() WHERE id = $1', [id]); // the worker
      expect((await post(m, `/moderate/${id}/approve`, { seen: '1', ticked: 'right,whole,clean' }, w)).json()).toEqual({ ok: true });
      const again = await post(m, `/moderate/${id}/reject`, { reason: 'too late' }, w);
      expect(again.statusCode).toBe(409); expect(again.json().title).toBeTruthy();
      const log = (await pool.query(`SELECT detail FROM moderation.audit_log WHERE upload_id = $1 AND action = 'edit_footer'`, [id])).rows;
      expect(log).toEqual([{ detail: { name_changed: true } }]);
      await w.close();
    });

    const status = async (id: string) => (await pool.query('SELECT status, effort, replaced_by, stamped_at IS NOT NULL AS stamped FROM uploads.uploads WHERE id = $1', [id])).rows[0];
    const other = '00000000-0000-4000-8000-000000000009';

    it('publishes only after every page was seen and every warning ticked', async () => {
      const id = await wait('CSL207', 'OS', student.sub, { word_pages: [2], bundle: { part: 1, of: 2, name: 'x.pdf', removed: [3] } });
      await pool.query('UPDATE uploads.uploads SET pages = 3, bundle_id = id, bundle_pages = $2 WHERE id = $1', [id, [1, 2, 4]]);
      const m = await signIn(mod);
      const go = (b: Record<string, string>) => post(m, `/moderate/${id}/approve`, b);
      let r = await go({ seen: '1,3', ticked: 'right,whole,clean,words,removed' }); expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ code: 'not_seen', detail: 'Not seen yet: page 2.' });
      r = await go({ seen: '1,2,3', ticked: 'right,whole,clean,words' }); expect(r.json().code).toBe('not_ticked'); expect(r.json().detail).toContain('removed page 3');
      expect((await go({ seen: '1,2,3', ticked: 'right,whole,clean,words,removed' })).statusCode).toBe(200);
      expect((await pool.query(`SELECT detail FROM moderation.audit_log WHERE upload_id = $1 AND action = 'approve'`, [id])).rows[0].detail).toEqual({ ticked: ['words', 'removed'], pages_seen: 3 });
    });

    it('keeps one published paper per course, year and exam; a clearer copy replaces it', async () => {
      const [a, b] = [await wait('CSL207', 'OS a'), await wait('CSL207', 'OS b', other)];
      const m = await signIn(mod);
            expect((await post(m, `/moderate/${a}/approve`, { seen: '1', ticked: 'right,whole,clean' })).statusCode).toBe(200);
      const page = (await app.inject({ url: '/moderate/c/CSL207?tab=end', cookies: m.cookies })).body;
      expect(page).toContain('In the library'); expect(page).toContain('End sem <b>1</b>'); expect(page).toContain('Mid sem <b>0</b>');
      expect((await app.inject({ url: `/moderate/${b}/panel`, cookies: m.cookies })).body).toContain('Publish instead');
      expect((await post(m, `/moderate/${b}/approve`, { seen: '1', ticked: 'right,whole,clean' })).json().code).toBe('exists');
      expect((await post(m, `/moderate/${b}/approve`, { seen: '1', ticked: 'right,whole,clean', replace: '1' })).statusCode).toBe(200);
      expect(await status(a)).toMatchObject({ status: 'replaced', replaced_by: b });
      expect((await app.inject({ url: `/items/${a}` })).headers.location).toBe(`/items/${b}`);
      await expect(pool.query(`UPDATE uploads.uploads SET status = 'prepared' WHERE id = $1`, [b])).rejects.toThrow(/illegal/);
      const c = await wait('CSL207', 'OS c'); // the database itself refuses a second one
      await expect(pool.query(`UPDATE uploads.uploads SET status = 'approved' WHERE id = $1`, [c])).rejects.toThrow(/uploads_one_paper_idx/);
    });

    it('gives 1 token for effort without a better copy, only for papers, and stops the computer to push a file back', async () => {
      const a = await wait('CSL207', 'OS alone'), m = await signIn(mod);
      expect((await post(m, `/moderate/${a}/approve`, { seen: '1' })).json().code).toBe('not_ticked');
      expect((await post(m, `/moderate/${a}/effort`, { reason: 'Page 2 is missing' })).json()).toMatchObject({ ok: true, token: true });
      expect((await pool.query('SELECT status, effort, rejection_reason FROM uploads.uploads WHERE id = $1', [a])).rows[0]).toMatchObject({ status: 'rejected', effort: true, rejection_reason: expect.stringContaining('Page 2 is missing') });
      const big = await wait('CSL207', 'OS big'), next = await wait('CSL207', 'OS next');
      await pool.query('UPDATE uploads.uploads SET read_at = NULL WHERE id = ANY ($1)', [[big, next]]);
      const worker = await pool.connect();                        // reads, looks once in a while whether it has to stop
      await worker.query('BEGIN'); await worker.query('SELECT 1 FROM uploads.uploads WHERE id = $1 FOR UPDATE', [big]);
      await pool.query('INSERT INTO uploads.reading (upload_id, done, total) VALUES ($1, 5, 17)', [big]);
      expect((await app.inject({ url: '/moderate/strip', cookies: m.cookies })).body).toContain('Reading now, 29 %');
      const ending = (async () => { while (!(await pool.query('SELECT stop FROM uploads.reading WHERE upload_id = $1', [big])).rows[0].stop) await new Promise((r) => setTimeout(r, 30)); await worker.query('ROLLBACK'); worker.release(); await pool.query('DELETE FROM uploads.reading'); })();
      expect((await post(m, `/moderate/${big}/back`)).statusCode).toBe(200); await ending;
      const order = (await pool.query('SELECT id FROM uploads.uploads WHERE id = ANY ($1) ORDER BY queue_pos', [[big, next]])).rows.map((r) => r.id);
      expect(order).toEqual([next, big]);
      expect((await post(m, `/moderate/${next}/back`, { ids: [big, next].join() })).statusCode).toBe(200);          // to a place of its own
      expect((await pool.query('SELECT id FROM uploads.uploads WHERE id = ANY ($1) ORDER BY queue_pos', [[big, next]])).rows.map((r) => r.id)).toEqual([big, next]);
    });

    it('marks yellow and red, holds token and event back for a day, and undoes both', async () => {
      const best = await wait('CSL207', 'OS best', other);
      const m = await signIn(mod); const m2 = await signIn(mod2); const st = await signIn(student);
      await post(m, `/moderate/${best}/approve`, { seen: '1', ticked: 'right,whole,clean' });
      const ids: string[] = []; for (const n of [1, 2, 3, 4]) ids.push(await wait('CSL207', `OS ${n}`));
      expect((await post(st, `/moderate/${ids[0]}/effort`)).statusCode).toBe(403);
      const tokens = []; for (const id of ids) tokens.push((await post(m, `/moderate/${id}/effort`)).json().token);
      expect(tokens).toEqual([true, true, true, false]); // three a week
      const said = async (id: string) => (await pool.query('SELECT rejection_reason FROM uploads.uploads WHERE id = $1', [id])).rows[0].rejection_reason;
      expect(await said(ids[2]!)).toContain('you get 1 token'); expect(await said(ids[3]!)).toContain('starts again on Monday');
      expect((await pool.query(`SELECT data->>'reason' AS r FROM ops.outbox WHERE data->>'upload_id' = $1 AND type = 'upload.rejected'`, [ids[2]])).rows[0].r).toContain('you get 1 token');
      const sent: Envelope[] = []; const bus = { publish: async (_k: string, e: Envelope) => { sent.push(e); }, close: async () => undefined };
      await relayOnce(pool, bus, { producer: 'content-portal' });
      expect(sent.map((e) => e.type)).toEqual(['upload.approved']);
      expect(await ledgerOnce(pool, createStubLedger(3))).toBe(1); // only the published one
      expect((await app.inject({ url: '/my', cookies: st.cookies })).body).toContain('Good effort');

      expect((await app.inject({ url: '/moderate', cookies: m2.cookies })).body).toContain('in the last day (4)');
      expect((await post(st, `/moderate/${ids[0]}/undo`)).statusCode).toBe(403);
      expect((await post(m2, `/moderate/${ids[0]}/undo`)).statusCode).toBe(200);
      expect(await status(ids[0]!)).toMatchObject({ status: 'prepared', effort: false });
      expect((await pool.query('SELECT 1 FROM ops.ledger_requests WHERE upload_id = $1', [ids[0]])).rowCount).toBe(0);
      expect((await post(m, `/moderate/${ids[0]}/reject`, { reason: 'Blurry' })).statusCode).toBe(200);

      // a day later: events and tokens go out, nothing can be undone any more
      await pool.query(`UPDATE ops.outbox SET not_before = now() WHERE not_before IS NOT NULL`); await pool.query(`UPDATE ops.ledger_requests SET next_attempt_at = now() WHERE state = 'pending'`);
      await pool.query(`UPDATE uploads.uploads SET undo_until = now() WHERE undo_until IS NOT NULL`);
      await relayOnce(pool, bus, { producer: 'content-portal' });
      expect(sent.filter((e) => e.type === 'upload.rejected')).toHaveLength(4);
      expect(eventValidators()['upload.rejected']!(sent.at(-1))).toBe(true);
      expect(await ledgerOnce(pool, createStubLedger(3))).toBe(2);
      expect((await pool.query(`SELECT amount FROM ops.ledger_requests WHERE reason = 'upload_effort'`)).rows).toEqual([{ amount: 1 }, { amount: 1 }]);
      expect((await post(m, `/moderate/${ids[1]}/undo`)).json().code).toBe('too_late');
      await expect(pool.query(`UPDATE uploads.uploads SET status = 'prepared' WHERE id = $1`, [ids[1]])).rejects.toThrow(/illegal/);
    });

    it('counts good efforts from Monday, and never pays teachers', async () => {
      await pool.query(`UPDATE uploads.uploads SET status = 'approved' WHERE id = $1`, [await wait('CSL207', 'OS best', other)]);
      const m = await signIn(mod); const mark = async (id: string) => (await post(m, `/moderate/${id}/effort`)).json().token;
      for (const n of [1, 2, 3]) expect(await mark(await wait('CSL207', `OS ${n}`))).toBe(true);
      await pool.query(`UPDATE ops.ledger_requests SET created_at = date_trunc('week', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second' WHERE reason = 'upload_effort'`); // Sunday night
      expect(await mark(await wait('CSL207', 'OS 4'))).toBe(true);
      const t = await wait('CSL207', 'OS 5'); await pool.query(`UPDATE uploads.uploads SET uploader_roles = '{teacher}' WHERE id = $1`, [t]);
      expect(await mark(t)).toBe(false);
      expect((await pool.query('SELECT rejection_reason AS r FROM uploads.uploads WHERE id = $1', [t])).rows[0].r).not.toContain('token');
    });

    it('corrects course, exam and year instead of rejecting', async () => {
      const auth = await makeAuth();
      const w = await buildApp({ config: { ...testConfig, prepMode: 'workers' }, pool, readPool: pool, verifier: auth.verifier, store, oidc: fakeOidc() });
      const id = await wait('CSL207', 'OS'); const m = await signIn(mod);
      for (const bad of [{ course: 'nonsense', exam: 'mid_sem', year: '2025' }, { course: 'CSL303', exam: 'x', year: '2025' }, { course: 'CSL303', exam: 'mid_sem', year: '1999' }]) expect((await post(m, `/moderate/${id}/details`, bad, w)).statusCode).toBe(400);
      expect((await post(m, `/moderate/${id}/details`, { course: 'csl 303', exam: 'mid_sem', year: '2025' }, w)).statusCode).toBe(200);
      expect((await pool.query('SELECT course, exam_type, year, title FROM uploads.uploads WHERE id = $1', [id])).rows[0]).toEqual({ course: 'CSL303', exam_type: 'mid_sem', year: 2025, title: 'Theory of Computation Mid sem 2025-26' });
      expect((await status(id)).stamped).toBe(false); // printed again with the right title
      await w.close();
    });

    it('asks about books and wrong courses, and corrects folder and module', async () => {
      const id = await wait('CSL207', 'Galvin', student.sub, { book_signs: ['isbn', 'long'], off_topic: true }); await pool.query(`UPDATE uploads.uploads SET type = 'notes', exam_type = NULL WHERE id = $1`, [id]);
      const m = await signIn(mod);
      const p = (await app.inject({ url: `/moderate/${id}/panel`, cookies: m.cookies })).body;
      expect(p).toContain('may be a commercial book (ISBN, very long)'); expect(p).toContain('Hardly any word from the syllabus of CSL207'); expect(p).toContain('3. Memory management techniques');
      expect((await post(m, `/moderate/${id}/approve`, { seen: '1', ticked: 'right,whole,clean,topic' })).json().code).toBe('not_ticked');
      const fix = { course: 'CSL303', type: 'slides', module: '2', year: '2023', title: 'Regular languages' };
      expect((await post(m, `/moderate/${id}/details`, { ...fix, module: '19' })).statusCode).toBe(400); expect((await post(m, `/moderate/${id}/details`, { ...fix, type: 'pyq' })).statusCode).toBe(400);
      expect((await post(m, `/moderate/${id}/details`, fix)).statusCode).toBe(200);
      expect((await pool.query('SELECT course, type, module, year, title FROM uploads.uploads WHERE id = $1', [id])).rows[0]).toEqual({ ...fix, module: 2, year: 2023 });
      expect((await post(m, `/moderate/${id}/approve`, { seen: '1', ticked: 'right,whole,clean,share' })).statusCode).toBe(200); // the topic warning was about the old course
      const book = await wait('CSL207', 'Free OS book'); await pool.query(`UPDATE uploads.uploads SET type = 'book', exam_type = NULL WHERE id = $1`, [book]); // always asked for books
      expect((await post(m, `/moderate/${book}/approve`, { seen: '1', ticked: 'right,whole,clean' })).json().code).toBe('not_ticked');
    });

    it('cuts a bundle again: papers keep their details, decided ones are out of reach', async () => {
      const m = await signIn(mod);
      const src = await wait('DRAFT', 'Draft'); await pool.query(`UPDATE uploads.uploads SET is_bundle = true, submitted_at = NULL, pages = 9, original_name = 'all.pdf' WHERE id = $1`, [src]);
      const part = async (course: string, pages: number[]) => { const id = await wait(course, `${course} paper`); await pool.query('UPDATE uploads.uploads SET bundle_id = $2, bundle_pages = $3, pages = $4 WHERE id = $1', [id, src, pages, pages.length]); return id; };
      const [a, b, c, done] = [await part('CSL207', [1, 2, 3]), await part('CSL303', [4]), await part('CSL302', [5, 6]), await part('CSL301', [7, 8])];
      await post(m, `/moderate/${done}/approve`, { seen: '1,2', ticked: 'right,whole,clean' });
      const seen = (await app.inject({ url: `/moderate/${a}/cuts`, cookies: m.cookies })).json();
      expect(seen).toMatchObject({ pages: 9, parts: [[1, 2, 3], [4], [5, 6]], removed: [9] });
      const cut = (parts: unknown) => post(m, `/moderate/${a}/cuts`, { parts: JSON.stringify(parts) });
      for (const bad of [[[1, 7]], [[1, 1]], [], [[]], 'x', [[99]]]) expect((await cut(bad)).statusCode, JSON.stringify(bad)).toBe(400);
      // page 3 moves to the second paper, page 9 comes back, page 6 becomes a paper of its own
      expect((await cut([[1, 2], [3, 4], [5, 9], [6]])).json()).toEqual({ ok: true, papers: 4 });
      const rows = (await pool.query(`SELECT id, course, status, bundle_pages, read_at IS NULL AS unread, submitted_at IS NOT NULL AS sent FROM uploads.uploads WHERE bundle_id = $1 ORDER BY bundle_pages[1]`, [src])).rows;
      expect(rows.map((r) => [r.course, r.bundle_pages, r.status])).toEqual([['CSL207', [1, 2], 'uploaded'], ['CSL303', [3, 4], 'uploaded'], ['CSL302', [5, 9], 'uploaded'], ['CSL302', [6], 'uploaded'], ['CSL301', [7, 8], 'approved']]);
      expect([rows[0].id, rows[1].id, rows[2].id]).toEqual([a, b, c]); expect(rows[3]).toMatchObject({ unread: true, sent: true });

      // a single file turns out to hold two papers, and joining makes papers disappear
      const one = await wait('CSL401', 'Two in one'); await pool.query('UPDATE uploads.uploads SET pages = 4 WHERE id = $1', [one]);
      expect((await post(m, `/moderate/${one}/cuts`, { parts: '[[1,2],[3,4]]' })).json().papers).toBe(2);
      expect((await pool.query('SELECT is_bundle, submitted_at FROM uploads.uploads WHERE id = $1', [one])).rows[0]).toEqual({ is_bundle: true, submitted_at: null });
      await pool.query(`UPDATE uploads.uploads SET status = 'prepared', cleaned_key = object_key, stamped_at = now(), read_at = now(), checks = checks || '{"cleaned_type": "application/pdf"}' WHERE bundle_id = $1`, [one]);
      const first = (await pool.query('SELECT id FROM uploads.uploads WHERE bundle_id = $1 ORDER BY bundle_pages[1]', [one])).rows[0].id;
      expect((await post(m, `/moderate/${first}/cuts`, { parts: '[[1,2,3,4]]' })).json().papers).toBe(1);
      expect((await pool.query('SELECT bundle_pages FROM uploads.uploads WHERE bundle_id = $1', [one])).rows).toEqual([{ bundle_pages: [1, 2, 3, 4] }]);
    });

    it('shows and reorders what the computer still has to read', async () => {
      const ids = [await wait('CSL207', 'Long'), await wait('CSL303', 'Short'), await wait('CSL302', 'Mine', mod.sub)];
      await pool.query('UPDATE uploads.uploads SET read_at = NULL, pages = CASE WHEN id = $1 THEN 80 ELSE 2 END', [ids[0]]);
      const m = await signIn(mod); const st = await signIn(student);
      const order = async () => [...(await app.inject({ url: '/moderate', cookies: m.cookies })).body.matchAll(/<li class="ocr-doc[^"]*" data-id="([^"]+)" draggable="true"/g)].map((x) => x[1]);
      expect(await order()).toEqual([ids[1], ids[0]]);
      expect((await post(st, '/moderate/queue', { ids: ids.join() })).statusCode).toBe(403);
      expect((await post(m, '/moderate/queue', { ids: `${ids[0]},${ids[1]},${ids[2]}` })).statusCode).toBe(200);
      expect(await order()).toEqual([ids[0], ids[1]]);
      expect((await pool.query('SELECT queue_pos FROM uploads.uploads WHERE id = $1', [ids[2]])).rows[0].queue_pos).toBeNull(); // not the own one
      expect((await post(m, `/moderate/${ids[0]}/reject`, { reason: 'A film, not a paper' })).statusCode).toBe(200);
      expect(await order()).toEqual([ids[1]]);
    });

    it('shows the blank, the final and the original version, and never a draft', async () => {
      const id = await wait('CSL207', 'OS');
      const m = await signIn(mod);
      const get = async (q = '') => (await app.inject({ url: `/moderate/${id}/file${q}`, cookies: m.cookies })).body;
      expect([await get(), await get('?blank=1'), await get('?original=1')]).toEqual(['%PDF .final', '%PDF .clean', '%PDF original']);
      await pool.query(`UPDATE uploads.uploads SET uploader_name = 'deleted user' WHERE id = $1`, [id]);          // closed before the workers have deleted it
      expect((await app.inject({ url: `/moderate/${id}/file?original=1`, cookies: m.cookies })).statusCode).toBe(404); expect(await get()).toBe('%PDF .final');
      await pool.query('UPDATE uploads.uploads SET submitted_at = NULL WHERE id = $1', [id]);
      expect((await app.inject({ url: `/moderate/${id}/file`, cookies: m.cookies })).statusCode).toBe(404);
      expect((await post(m, `/moderate/${id}/reject`, { reason: 'nope' })).statusCode).toBe(404);
    });
  });

  describe('library', () => {
    async function publish(o: { course: string; type: string; year: number; title: string; exam?: string }, body = PDF) {
      const id = randomUUID();
      await store.putObject('published', `k/${id}`, body);
      await pool.query(`INSERT INTO uploads.uploads (id, user_id, status, course, semester, year, type, exam_type, title, content_type, size_bytes, bucket, object_key, published_bucket, published_key, decided_at)
        VALUES ($1, $2, 'approved', $3, 3, $4, $5, $6, $7, 'application/pdf', $8, 'quarantine', $9, 'published', $9, now())`,
      [id, student.sub, o.course, o.year, o.type, o.exam ?? null, o.title, body.length, `k/${id}`]);
      return id;
    }

    it('finds courses by code, name, nickname and with spelling mistakes', async () => {
      const best = async (q: string) => ((await app.inject({ url: `/search.json?q=${encodeURIComponent(q)}` })).json().courses[0] ?? {}).code;
      for (const [q, code] of [['CSL207', 'CSL207'], ['csl 207', 'CSL207'], ['operating systems', 'CSL207'], ['operatng sytems', 'CSL207'], ['opertaing sistems', 'CSL207'],
        ['dbms', 'CSL301'], ['databse managment', 'CSL301'], ['daa', 'CSL205'], ['algoritms', 'CSL205'], ['machne lerning', 'CSL422'], ['toc', 'CSL303'],
        ['digital elctronics', 'ECL102'], ['calculas for enginers', 'MAL103'], ['signal and system', 'ECL201']] as const) expect(await best(q), q).toBe(code);
      expect((await app.inject({ url: '/search.json?q=zzzzqqqq' })).json().courses).toEqual([]);
    });

    it('lists every code and the same course under its other codes', async () => {
      const b = (await app.inject({ url: '/codes' })).body;
      expect(b).toContain('All 255 codes');
      expect(b).toMatch(/ECE309<\/b><span>Microprocessors (and|&amp;) Microcontrollers <small>also ECL119, ECL216/);
      expect(b).not.toMatch(/CSD401<\/b><span>Project <small>/);
    });

    it('keeps papers and material apart, by year and by kind, and links the two', async () => {
      await publish({ course: 'CSL207', type: 'pyq', year: 2024, title: 'OS paper', exam: 'end_sem' });
      await publish({ course: 'CSL207', type: 'slides', year: 2023, title: 'Paging slides' });
      const p = (await app.inject({ url: '/pyq/c/CSL207' })).body;
      expect(p).toContain('OS paper'); expect(p).toContain('2024-25'); expect(p).toContain('Operating Systems'); expect(p).not.toContain('Paging slides');
      expect(p).toContain('href="/material/c/CSL207">Open this folder in Course material <b>1</b>');
      const m = (await app.inject({ url: '/material/c/CSL207' })).body;
      expect(m).toContain('Paging slides'); expect(m).toContain('Teachers’ material'); expect(m).not.toContain('OS paper');
      expect((await app.inject({ url: '/pyq/c/csl%20207' })).headers.location).toBe('/pyq/c/CSL207');
      expect((await app.inject({ url: '/pyq/c/XYZ999' })).statusCode).toBe(404);
      expect((await app.inject({ url: '/pyq?p=ECE' })).body).toContain('Signals and Systems');
    });

    it('signs out here and at Crispr One, and the browser may follow', async () => {
      const s = await signIn(student);
      const out = (csrf: string) => app.inject({ method: 'POST', url: '/logout', cookies: s.cookies, ...form({ csrf }) });
      expect((await out('wrong')).statusCode).toBe(403);
      const page = await app.inject({ url: '/my', cookies: s.cookies }); expect(page.statusCode).toBe(200);
      expect(page.headers['content-security-policy']).toContain(`form-action 'self' ${new URL(testConfig.oidcIssuer).origin};`);
      const r = await out(s.csrf); expect(r.statusCode).toBe(303);
      const to = new URL(r.headers.location as string); expect(to.origin + to.pathname).toBe('http://idp/end');
      expect(Object.fromEntries(to.searchParams)).toEqual({ id_token_hint: 'id', client_id: testConfig.web.oidcClientId, post_logout_redirect_uri: `${testConfig.web.baseUrl}/` });
      expect((await app.inject({ url: '/my', cookies: s.cookies })).statusCode).toBe(302);
    });

    it('opens your own branch and semester on both sides, until you choose another', async () => {
      const open = async (u: User, url: string, more: Record<string, string> = {}) => /data-place="([^"]+)"/.exec((await app.inject({ url, cookies: { ...(await signIn(u)).cookies, ...more } })).body)![1];
      const { semester } = studentOf('ST25ECE010', new Date())!;
      const first = { ...student, email: 'st25ece010@students.example.org' };
      const auth = await makeAuth(); const own = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store, oidc: { ...fakeOidc(), async finish() { return { user: first, idToken: 'id', returnTo: '/' }; } } });
      const c = (await own.inject({ url: '/auth/callback?state=st&code=x', cookies: { cp_login: 'st' } })).cookies.find((x) => x.name === 'cp_session')!.value;
      for (const side of ['/pyq', '/material']) {
        const r = await own.inject({ url: side, cookies: { cp_session: c } });
        expect(r.body).toContain(`data-place="ECE.${Math.min(semester, 6)}"`); expect(r.body.match(/<h2>Semester/g)).toBeNull();
        expect((await own.inject({ url: side, cookies: { cp_session: c, cp_place: 'CSA.2' } })).body).toContain('data-place="CSA.2"');
      }
      const pick = await own.inject({ url: '/pyq?p=CSD&s=4', cookies: { cp_session: c } }); expect(pick.cookies.find((x) => x.name === 'cp_place')).toMatchObject({ value: 'CSD.4' }); expect(pick.cookies.find((x) => x.name === 'cp_place')!.maxAge).toBeUndefined();
      expect(await open(teacher, '/pyq')).toBe('CSE.1');
      await own.close();
    });

    it('shows files on their page and the calculator, signed in only', async () => {
      const id = await publish({ course: 'CSL207', type: 'pyq', year: 2024, title: 'OS', exam: 'end_sem' }); const s = await signIn(student);
      expect((await app.inject({ url: `/items/${id}/view` })).statusCode).toBe(302);
      const v = await app.inject({ url: `/items/${id}/view`, cookies: s.cookies }); expect(v.headers['content-disposition']).toMatch(/^inline/); expect(v.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
      const page = (await app.inject({ url: `/items/${id}`, cookies: s.cookies })).body; expect(page).toContain('data-kind="pdf"');
      expect((await pool.query('SELECT download_count FROM uploads.uploads WHERE id = $1', [id])).rows[0].download_count).toBe('0');
      expect((await app.inject({ url: '/gpa' })).statusCode).toBe(302);
      const g = (await app.inject({ url: '/gpa', cookies: s.cookies })).body; const d = JSON.parse(/id="gpa-data">(.*?)<\/script>/s.exec(g)![1]!);
      expect(d.seats).toBe(648); expect(d.plan.CSE[3][2]).toEqual({ code: 'CSL207', title: 'Operating Systems', credits: 4 }); expect(g).not.toContain('Leaderboard');
    });

    it('finds the player for a video link', () => {
      expect([videoOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3'), videoOf('https://youtu.be/dQw4w9WgXcQ'), videoOf('https://www.youtube.com/playlist?list=PLbRMhDVUMngdXNYLZ')]).toEqual(['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'https://www.youtube-nocookie.com/embed/videoseries?list=PLbRMhDVUMngdXNYLZ']);
      expect(videoOf('https://x.ac.in/a.mp4')).toBe('https://x.ac.in/a.mp4');
      for (const u of ['https://nptel.ac.in/courses/1', 'https://youtube.com.evil.org/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v="><script>']) expect(videoOf(u)).toBeUndefined();
    });

    it('without official documents the pages work and offer none', async () => {
      await pool.query('DELETE FROM catalogue.syllabi'); await pool.query('DELETE FROM catalogue.documents');
      const r = await app.inject({ url: '/material?p=CSE' }); expect(r.statusCode).toBe(200); expect(r.body).not.toContain('/official/');
      const c = (await app.inject({ url: '/material/c/CSL207' })).body; expect(c).toContain('Memory management techniques'); expect(c).not.toContain('id="showsyl"');
      const dir = mkdtempSync(join(tmpdir(), 'cp-official-')); process.env.OFFICIAL_DIR = dir; let n = 0;
      for (const [p, kind, batch] of [['CSE', 'syllabus', 2021], ['CSE', 'scheme', 2021], ['CSE', 'elective', 2021], ['CSH', 'syllabus', 2022], ['CSH', 'syllabus', 2023], ['CSH', 'scheme', 2023], ['CSH', 'elective', 2022], ['ECE', 'scheme', 2023]] as const) {
        const id = String(++n).padStart(32, '0'); writeFileSync(join(dir, `${id}.pdf`), '%PDF-1.4 example');
        await pool.query('INSERT INTO catalogue.documents (id, programme, kind, batch, pages) VALUES ($1, $2, $3, $4, 40)', [id, p, kind, batch]);
      }
      await pool.query(`INSERT INTO catalogue.syllabi VALUES ('CSL207', $1, 23, 24)`, [String(1).padStart(32, '0')]);
    });

    it('lists one syllabus, one scheme and one list of electives, the newest', async () => {
      const docs = async (p: string) => [...(await app.inject({ url: `/material?p=${p}` })).body.matchAll(/\/official\/[^>]+>([^<]+)</g)].map((m) => m[1]);
      expect(await docs('CSE')).toEqual(['Syllabus 2021', 'Scheme 2021', 'Electives 2021']);
      expect(await docs('CSH')).toEqual(['Syllabus 2023', 'Scheme 2023', 'Electives 2022']);
      expect((await app.inject({ url: '/pyq?p=ECE', headers: { 'x-prefetch': '1' } })).cookies).toEqual([]); // looking ahead changes nothing
    });

    it('shows official documents, one semester at a time, and electives always', async () => {
      const r = await app.inject({ url: '/material?p=CSE&s=3' });
      const main = r.body;
      expect(main).toMatch(/\/official\/[0-9a-f]{32}\.pdf/); expect(main).toContain('Scheme 2021'); expect(main).toContain('Electives');
      const third = main.split('id="sem"')[1]!.split('<h2>Electives')[0]!;
      expect(third.match(/class="course/g)!.length).toBeGreaterThan(3);
      expect((await app.inject({ url: '/material?p=CSE', cookies: { cp_place: 'CSE.3' } })).body).toContain('aria-current="page">Semester 3');
      const pdf = await app.inject({ url: /\/official\/[0-9a-f]{32}\.pdf/.exec(main)![0] });
      expect(pdf.headers['content-type']).toBe('application/pdf'); expect(pdf.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
      for (const bad of ['/official/..%2f..%2fpackage.json', '/official/x.pdf']) expect((await app.inject({ url: bad })).statusCode).toBe(404);
      expect((await pool.query(`SELECT count(*)::int AS n FROM catalogue.syllabi s JOIN catalogue.documents d ON d.id = s.document_id WHERE s.to_page > d.pages`)).rows[0].n).toBe(0);
    });

    it('sorts material by module, best rated first', async () => {
      const [a, b, c] = [await publish({ course: 'CSL207', type: 'notes', year: 2024, title: 'Paging plain' }), await publish({ course: 'CSL207', type: 'notes', year: 2023, title: 'Paging loved' }), await publish({ course: 'CSL207', type: 'notes', year: 2022, title: 'Unsorted notes' })];
      await pool.query('UPDATE uploads.uploads SET module = 3 WHERE id = ANY ($1)', [[a, b]]);
      const s = await signIn(mod); const vote = (x: typeof s, id: string, csrf = x.csrf) => app.inject({ method: 'POST', url: `/items/${id}/vote`, cookies: x.cookies, ...form({ csrf }) });
      expect((await vote(s, b, 'wrong')).statusCode).toBe(403);
      expect((await vote(s, b)).statusCode).toBe(303);
      const uploader = (await pool.query('SELECT user_id FROM uploads.uploads WHERE id = $1', [b])).rows[0].user_id;
      if (uploader === student.sub) expect((await vote(await signIn(student), b)).statusCode).toBe(403); // not the own one
      expect((await app.inject({ url: `/items/${b}`, cookies: s.cookies })).body).toContain('1 person finds this helpful');
      const p = (await app.inject({ url: '/material/c/CSL207' })).body; const at = (t: string) => p.indexOf(t);
      expect(p).toContain('Module 3: Memory management techniques'); expect(p).toContain('id="showsyl"');
      expect(at('Paging loved')).toBeLessThan(at('Paging plain')); expect(at('Paging plain')).toBeLessThan(at('Module not known')); expect(at('Module not known')).toBeLessThan(at('Unsorted notes'));
      await vote(s, b); expect((await app.inject({ url: `/items/${b}` })).body).toContain('0 people find');
    });

    it('takes suggested links only after a moderator has opened them', async () => {
      const st = await signIn(student); const m = await signIn(mod);
      const put = (b: Record<string, string>, x = st) => app.inject({ method: 'POST', url: '/material/c/CSL207/links', cookies: x.cookies, ...form({ csrf: x.csrf, title: 'NPTEL Operating Systems', url: 'https://nptel.ac.in/courses/106105214', module: '0', ...b }) });
      for (const url of ['http://nptel.ac.in/x', 'javascript:alert(1)', 'nptel.ac.in', 'https://user:pw@nptel.ac.in/', 'https://localhost/x', 'https://libgen.is/book', 'https://www.pdfdrive.com/os', 'https://t.me/books']) expect((await put({ url })).statusCode, url).toBe(400);
      expect((await put({ module: '9' })).statusCode).toBe(400); expect((await put({ title: 'chutiya' })).statusCode).toBe(400);
      expect((await put({})).headers.location).toBe('/material/c/CSL207?link=sent'); expect((await put({})).statusCode).toBe(409);
      expect((await app.inject({ url: '/material/c/CSL207' })).body).not.toContain('nptel.ac.in/courses');
      const page = (await app.inject({ url: '/moderate', cookies: m.cookies })).body; expect(page).toContain('Suggested links (1)'); expect(page).toContain('aria-label="1 waiting"');
      const id = /data-link="([^"]+)"/.exec(page)![1]!;
      const decide = (x: typeof m, ok: string, more = {}) => app.inject({ method: 'POST', url: '/moderate/link', cookies: x.cookies, ...form({ csrf: x.csrf, id, ok, ...more }) });
      expect((await decide(st, '1')).statusCode).toBe(403); expect((await decide(m, '1')).statusCode).toBe(200);
      expect((await app.inject({ url: '/material/c/CSL207' })).body).toContain('rel="noopener noreferrer nofollow">NPTEL Operating Systems');
      expect((await decide(m, '', { back: 'CSL207' })).statusCode).toBe(303); // taken down again
      expect((await app.inject({ url: '/material/c/CSL207' })).body).not.toContain('nptel.ac.in/courses');
      expect((await pool.query(`SELECT action FROM moderation.audit_log WHERE detail->>'id' = $1 ORDER BY id`, [id])).rows.map((r) => r.action)).toEqual(['approve_link', 'reject_link']);
    });

    it('downloads a folder as a zip with a folder per year, signed-in only', async () => {
      const a = Buffer.from('%PDF-1.4 first'); const b = Buffer.from('%PDF-1.4 second one');
      await publish({ course: 'CSL207', type: 'pyq', year: 2024, title: 'OS', exam: 'other' }, a);
      await publish({ course: 'CSL207', type: 'pyq', year: 2024, title: 'OS', exam: 'other' }, b); // same name
      await publish({ course: 'CSL207', type: 'pyq', year: 2022, title: 'OS ../../etc', exam: 'sessional_1' }, a);
      expect((await app.inject({ url: '/pyq/c/CSL207/zip' })).statusCode).toBe(302);
      const s = await signIn(student);
      const r = await app.inject({ url: '/pyq/c/CSL207/zip', cookies: s.cookies });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toBe('application/zip');
      const f = join(mkdtempSync(join(tmpdir(), 'zip-')), 'x.zip');
      writeFileSync(f, r.rawPayload);
      const names = execFileSync('unzip', ['-Z1', f]).toString().trim().split('\n').sort();
      expect(names).toEqual(['CSL207/2022-23/Sessional 1 - OS .. .. etc.pdf', 'CSL207/2024-25/Other exam - OS 2.pdf', 'CSL207/2024-25/Other exam - OS.pdf']);
      expect(execFileSync('unzip', ['-t', f]).toString()).toContain('No errors');
      expect((await app.inject({ url: '/material/c/CSL207/zip', cookies: s.cookies })).statusCode).toBe(404);
    });

    it('shows nothing without signing in when BROWSE_REQUIRES_LOGIN is on', async () => {
      const auth = await makeAuth();
      const closed = await buildApp({ config: { ...testConfig, web: { ...testConfig.web, browseNeedsLogin: true } }, pool, readPool: pool, verifier: auth.verifier, store, oidc: fakeOidc() });
      const id = await publish({ course: 'CSL207', type: 'pyq', year: 2024, title: 'OS', exam: 'end_sem' });
      for (const url of ['/pyq', '/material', '/pyq/c/CSL207', '/search.json?q=os', `/items/${id}`, `/items/${id}/thumb`]) expect((await closed.inject({ url })).statusCode, url).toBe(302);
      const s = await signIn(student);
      expect((await closed.inject({ url: '/pyq/c/CSL207', cookies: s.cookies })).statusCode).toBe(200);
      await closed.close();
    });
  });

  describe('with the workers (PREP_MODE=workers)', () => {
    let wapp: FastifyInstance;
    beforeAll(async () => {
      const auth = await makeAuth();
      wapp = await buildApp({ config: { ...testConfig, prepMode: 'workers' }, pool, readPool: pool, verifier: auth.verifier, store, oidc: fakeOidc() });
    });
    afterAll(async () => { await wapp?.close(); });

    async function uploadWithFooter() {
      const s = await signIn(student);
      const r = await wapp.inject({ method: 'POST', url: '/upload', cookies: s.cookies,
        ...multipart({ csrf: s.csrf, title: 'Networks end sem', course: 'CSL302', semester: '6', year: '2025', type: 'pyq', footer_quote: ' Stay   curious ', footer_author: 'Asha' }, PDF) });
      expect(r.statusCode, r.body).toBe(303);
      return new URL(r.headers.location as string, 'http://x').searchParams.get('uploaded')!;
    }

    it('waits for the workers, then publishes the cleaned file and not the original', async () => {
      const id = await uploadWithFooter();
      const u = (await pool.query('SELECT status, object_key, footer_quote, footer_author FROM uploads.uploads WHERE id = $1', [id])).rows[0];
      expect(u).toMatchObject({ status: 'uploaded', footer_quote: 'Stay curious', footer_author: 'Asha' });
      const m = await signIn(mod);
      const approveIt = () => wapp.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, seen: '1', ticked: 'right,whole,clean,unread' }) });
      expect((await approveIt()).statusCode).toBe(409); // still being checked

      const cleaned = Buffer.from('%PDF-1.7 cleaned');
      await store.putObject('quarantine', `${u.object_key}.clean`, cleaned);
      await pool.query(`UPDATE uploads.uploads SET status = 'prepared', cleaned_key = $2, checks = '{"clamav":"ok"}' WHERE id = $1`, [id, `${u.object_key}.clean`]);
      expect((await approveIt()).statusCode).toBe(409); // the footer is not on it yet
      await pool.query(`UPDATE uploads.uploads SET stamped_at = now(), final_key = $2 WHERE id = $1`, [id, `${u.object_key}.clean`]);
      expect((await wapp.inject({ url: `/moderate/${id}/file`, cookies: m.cookies })).rawPayload).toEqual(cleaned);
      expect((await wapp.inject({ url: `/moderate/${id}/file?original=1`, cookies: m.cookies })).rawPayload).toEqual(PDF);
      expect((await approveIt()).statusCode).toBe(303);
      const st = await signIn(student);
      expect((await wapp.inject({ url: `/items/${id}/download`, cookies: st.cookies })).rawPayload).toEqual(cleaned);
    });

    it('never publishes a file that was not scanned', async () => {
      const id = await upload(student); // prepared by the inline stub of the other app
      const m = await signIn(mod);
      const r = await wapp.inject({ method: 'POST', url: `/moderate/${id}/approve`, cookies: m.cookies, ...form({ csrf: m.csrf, ticked: 'right,whole,clean' }) });
      expect(r.statusCode).toBe(409);
      expect((await pool.query('SELECT status FROM uploads.uploads WHERE id = $1', [id])).rows[0].status).toBe('prepared');
    });

    it('tells the uploader why a file failed the checks', async () => {
      const id = await uploadWithFooter();
      await pool.query(`UPDATE uploads.uploads SET status = 'failed', failure_reason = 'encrypted_file' WHERE id = $1`, [id]);
      const st = await signIn(student);
      expect((await wapp.inject({ url: '/my', cookies: st.cookies })).body).toContain('password protected');
    });
  });

});
