import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ARCHIVE_ID } from '../src/content/archive.js';
import { approve } from '../src/content/service.js';
import { Poison, parseUserDeleted } from '../src/events/consumer.js';
import { ERASED_NAME, eraseUser } from '../src/people/erase.js';
import { run } from '../src/tools/import.js';
import { publishArchive } from '../src/tools/publish-archive.js';
import { createSession, loadSession, unseal, type SignIn } from '../src/web/auth.js';
import { FakeStore, makeAuth, testConfig } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;
const student = '00000000-0000-4000-8000-000000000001', mod = '00000000-0000-4000-8000-000000000003', admin = '00000000-0000-4000-8000-000000000009';
const MFA = 'urn:crisper:mfa';

describe.skipIf(!url)('staff summary, sessions, deleted people, archive (database)', () => {
  let pool: pg.Pool, app: FastifyInstance, store: FakeStore;
  let auth: Awaited<ReturnType<typeof makeAuth>>;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    store = new FakeStore();
    auth = await makeAuth();
    app = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store });
  });
  beforeEach(async () => { await pool.query('TRUNCATE uploads.upload_sessions, uploads.links, uploads.uploads, ops.outbox, ops.web_sessions CASCADE'); });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  async function paper(user: string, o: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    const row: Record<string, unknown> = {
      id, user_id: user, course: 'CSL301', semester: 5, year: 2024, type: 'pyq', exam_type: 'end_sem', title: 'Secret title', original_name: 'secret-name.pdf', object_key: `k/${id}`, uploader_name: 'Aarav',
      uploader_student_id: 'ST22CSE001', footer_author: 'Aarav', footer_quote: 'Hi', status: 'prepared', submitted_at: '2026-01-28T10:00:00Z', stamped_at: new Date(), read_at: new Date(), sha256: id, checks: '{"clamav":"ok"}', ...o,
    };
    const k = Object.keys(row);
    await pool.query(`INSERT INTO uploads.uploads (${k.join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    for (const x of ['', '.clean']) await store.putObject('quarantine', `k/${id}${x}`, Buffer.from('x'));
    return id;
  }
  const link = (user: string, status = 'waiting') => pool.query(`INSERT INTO uploads.links (user_id, who, course, title, url, status, created_at) VALUES ($1, 'Aarav', 'CSL301', 'Secret link', $2, $3, '2026-01-27T09:00:00Z')`, [user, `https://x.example/${randomUUID()}`, status]);

  describe('GET /v1/moderation/summary', () => {
    const ask = async (t?: string) => app.inject({ url: '/v1/moderation/summary', headers: t ? { authorization: `Bearer ${t}` } : {} });
    const staff = (sub: string, role = 'moderator', extra: Record<string, unknown> = { acr: MFA }) => auth.token(sub, { roles: [role], email: 'mira@students.example.org', name: 'Mira', ...extra });

    it('401 without a token, with an expired one, a wrong audience and a wrong issuer', async () => {
      expect((await ask()).statusCode).toBe(401);
      expect((await ask('nonsense')).statusCode).toBe(401);
      expect((await ask(await auth.token(mod, { roles: ['moderator'], acr: MFA }, 'dev-client', '-1m'))).statusCode).toBe(401);
      expect((await ask(await auth.token(mod, { roles: ['moderator'], acr: MFA }, 'urn:crisper:ledger'))).statusCode).toBe(401);
      expect((await ask(await auth.token(mod, { roles: ['moderator'], acr: MFA }, 'dev-client', '5m', 'http://evil.example'))).statusCode).toBe(401);
    });
    it('403 for students, teachers, and staff without a second factor (amr alone is not enough)', async () => {
      for (const t of [await staff(student, 'student'), await staff(student, 'teacher'), await staff(mod, 'moderator', {}), await staff(mod, 'moderator', { amr: ['otp'] }), await staff(admin, 'admin', { acr: 'other' })]) {
        const r = await ask(t);
        expect(r.statusCode).toBe(403);
        expect(r.headers['cache-control']).toBe('no-store');
      }
    });
    it('gives moderators and admins the numbers, without their own uploads and links', async () => {
      await paper(student); await paper(student, { submitted_at: '2026-01-28T12:00:00Z', exam_type: 'mid_sem' });
      await paper(mod, { submitted_at: '2026-01-01T00:00:00Z' });                                    // own upload: older, not counted
      await paper(student, { submitted_at: null }); await paper(student, { stamped_at: null });     // a draft, and one the computer still works on
      await link(student); await link(mod); await link(student, 'approved');
      const r = await ask(await staff(mod));
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
      expect(r.json()).toEqual({ app: 'content-portal', items: [
        { kind: 'uploads', label: 'Papers waiting', waiting: 2, oldest_at: '2026-01-28T10:00:00.000Z', path: '/moderate' },
        { kind: 'links', label: 'Links waiting', waiting: 1, oldest_at: '2026-01-27T09:00:00.000Z', path: '/moderate' }] });
      expect((await ask(await staff(admin, 'admin'))).json().items.map((i: { waiting: number }) => i.waiting)).toEqual([3, 2]);
      expect(r.body).not.toMatch(/secret|aarav|mira|st22|CSL|@/i);
    });
    it('nothing waiting is 0 and null, and it writes nothing', async () => {
      const before = (await pool.query('SELECT pg_current_xact_id_if_assigned() AS x, (SELECT count(*) FROM moderation.audit_log) AS a')).rows[0].a;
      expect((await ask(await staff(mod))).json().items).toEqual([
        { kind: 'uploads', label: 'Papers waiting', waiting: 0, oldest_at: null, path: '/moderate' }, { kind: 'links', label: 'Links waiting', waiting: 0, oldest_at: null, path: '/moderate' }]);
      expect((await pool.query('SELECT count(*) AS a FROM moderation.audit_log')).rows[0].a).toBe(before);
    });
    it('at most 60 calls per person and minute', async () => {
      const [a, b] = [await staff(randomUUID()), await staff(randomUUID())];
      for (let i = 0; i < 60; i++) expect((await ask(a)).statusCode).toBe(200);
      expect((await ask(a)).statusCode).toBe(429);
      expect((await ask(b)).statusCode).toBe(200);
    });
  });

  describe('a session is confirmed with Crispr One', () => {
    const who = (o: Partial<SignIn['user']> = {}, refreshToken = 'r1'): SignIn => ({ user: { sub: mod, name: 'Mira', roles: ['moderator'], mfa: true, ...o }, idToken: 'id', refreshToken });
    const old = (secs: number, confirmed = secs) => pool.query(`UPDATE ops.web_sessions SET checked_at = now() - make_interval(secs => $1), confirmed_at = now() - make_interval(secs => $2)`, [secs, confirmed]);
    const load = (id: string, refresh: (t: string) => Promise<SignIn | undefined>) => loadSession(pool, id, { oidc: { refresh }, recheckSeconds: 3000, onError: () => undefined });
    const never = async () => { throw new Error('must not be asked'); };

    it('not asked while fresh; the refresh token is not readable in the database', async () => {
      const id = await createSession(pool, who(), 3600);
      expect((await load(id, never))?.mfa).toBe(true);
      expect((await pool.query('SELECT refresh_token FROM ops.web_sessions')).rows[0].refresh_token).not.toContain('r1');
    });
    it('the access token for the bell: sealed, and gone when it ends', async () => {
      const id = await createSession(pool, { ...who(), accessToken: 'at-1', accessExpires: new Date(Date.now() + 600_000) }, 36000);
      expect((await load(id, never))?.accessToken).toBe('at-1');
      expect((await pool.query('SELECT access_token FROM ops.web_sessions')).rows[0].access_token).not.toContain('at-1');
      await pool.query(`UPDATE ops.web_sessions SET access_expires = now()`);
      expect(await load(id, never)).toMatchObject({ sub: mod, accessToken: undefined });
      await old(3100);
      expect((await load(id, async () => ({ ...who({}, 'r2'), accessToken: 'at-2', accessExpires: new Date(Date.now() + 600_000) })))?.accessToken).toBe('at-2');
    });
    it('takes over changed roles and the new refresh token', async () => {
      const id = await createSession(pool, who(), 36000); await old(3100);
      const s = await load(id, async (t) => { expect(t).toBe('r1'); return who({ roles: ['student'], mfa: false }, 'r2'); });
      expect(s).toMatchObject({ roles: ['student'], mfa: false });
      expect(unseal(id, (await pool.query('SELECT refresh_token FROM ops.web_sessions')).rows[0].refresh_token)).toBe('r2');
      expect((await load(id, never))?.roles).toEqual(['student']);
    });
    it('a refusal ends the session, and so does a missing refresh token', async () => {
      const id = await createSession(pool, who(), 36000); await old(3100);
      expect(await load(id, async () => undefined)).toBeUndefined();
      expect((await pool.query('SELECT 1 FROM ops.web_sessions')).rowCount).toBe(0);
      const none = await createSession(pool, { ...who(), refreshToken: undefined }, 36000); await old(3100);
      expect(await load(none, never)).toBeUndefined();
    });
    it('Crispr One down: reading goes on, moderating stops after twice the time', async () => {
      const id = await createSession(pool, who(), 36000); await old(3100);
      const down = async () => { throw new Error('ECONNREFUSED'); };
      expect((await load(id, down))?.mfa).toBe(true);
      await old(3100, 6100);
      expect(await load(id, down)).toMatchObject({ sub: mod, mfa: false });
    });
    it('many requests at once use the refresh token only once', async () => {
      const id = await createSession(pool, who(), 36000); await old(3100);
      let asked = 0;
      const all = await Promise.all(Array.from({ length: 8 }, () => load(id, async () => { asked++; await new Promise((r) => setTimeout(r, 50)); return who({}, 'r2'); })));
      expect(asked).toBe(1);
      expect(all.every((s) => s?.sub === mod)).toBe(true);
    });
  });

  it('user.deleted: only from Crispr One, signs out, removes what is not published and the name from what is', async () => {
    const event = (o = {}) => Buffer.from(JSON.stringify({ id: randomUUID(), type: 'user.deleted', version: 1, producer: 'crisper-one', data: { user_id: student }, ...o }));
    expect(parseUserDeleted(event())).toBe(student);
    for (const bad of [event({ producer: 'game-lobbies' }), event({ data: { user_id: 'x' } }), Buffer.from('{')]) expect(() => parseUserDeleted(bad)).toThrow(Poison);

    const published = await paper(student, { status: 'approved', published_bucket: 'published', published_key: 'p', final_key: 'f' }), final_key = 'f';
    const signed = await paper(student, { status: 'approved', final_key, exam_type: 'mid_sem', footer_quote: 'Greetings from aarav' }), replaced = await paper(student, { status: 'replaced', final_key });
    const word = await paper(student, { status: 'approved', type: 'notes', exam_type: null, content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const waiting = await paper(student), arriving = await paper(student, { status: 'uploaded' });
    const other = await paper(mod);
    await link(student); await link(student, 'approved');
    await createSession(pool, { user: { sub: student, roles: ['student'], mfa: false }, idToken: 'i' }, 3600);
    for (let i = 0; i < 2; i++) await eraseUser(pool, store, student);                                // twice: safe to repeat
    const rows = Object.fromEntries((await pool.query('SELECT * FROM uploads.uploads')).rows.map((r) => [r.id, r]));
    expect(rows[published]).toMatchObject({ status: 'approved', uploader_name: ERASED_NAME, uploader_student_id: null, original_name: null, footer_author: null, footer_quote: 'Hi', reprint: true });
    expect(rows[signed]).toMatchObject({ footer_quote: null, reprint: true }); expect(rows[replaced].reprint).toBe(true); expect(rows[word].reprint).toBe(true); expect(rows[other].reprint).toBe(false);
    expect(rows[waiting].status).toBe('rejected'); expect(rows[arriving].status).toBe('failed');
    expect(store.blobs.has(`quarantine/k/${waiting}`)).toBe(false); expect(store.blobs.has(`quarantine/k/${waiting}.clean`)).toBe(false);
    expect(store.blobs.has(`quarantine/k/${published}`)).toBe(true); expect(rows[other].uploader_name).toBe('Aarav');
    expect((await pool.query('SELECT who FROM uploads.links')).rows).toEqual([{ who: ERASED_NAME }]);
    expect((await pool.query('SELECT 1 FROM ops.web_sessions')).rowCount).toBe(0);
  });

  it('archive files with a footer of their own: marked as finished, published together only when nothing speaks against it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp-done-')); mkdirSync(join(root, 'A/CSE/CSL301/2021-22'), { recursive: true });
    for (const n of ['S1', 'S2', 'EndSem']) writeFileSync(join(root, `A/CSE/CSL301/2021-22/CSL301_${n}.pdf`), `%PDF-1.4 done ${n}`);
    const deps = { config: testConfig, pool, store, scan: async () => undefined };
    await run(deps, { root, sets: ['A'], apply: true, finished: true });
    expect((await pool.query(`SELECT count(*)::int AS n FROM uploads.uploads WHERE checks->>'finished' = 'true' AND year = 2021`)).rows[0].n).toBe(3);
    await pool.query(`UPDATE uploads.uploads SET status = 'prepared', stamped_at = now(), read_at = now(), readability = 90, checks = checks || '{"clamav":"ok"}' WHERE year = 2021`);
    await pool.query(`UPDATE uploads.uploads SET readability = 10 WHERE year = 2021 AND exam_type = 'sessional_2'`);
    await expect(publishArchive(deps, { by: 'x', apply: true })).rejects.toThrow('--by');
    expect((await publishArchive(deps, { by: mod, apply: false })).published).toHaveLength(2);
    const r = await publishArchive(deps, { by: mod, apply: true }); expect(r.published).toHaveLength(2); expect(r.left).toEqual([expect.objectContaining({ why: 'blurry' })]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM moderation.audit_log WHERE detail->>'together' = 'true'`)).rows[0].n).toBe(2);
    await pool.query('TRUNCATE uploads.uploads, ops.outbox CASCADE');
  });

  it('archive import: dry run changes nothing; apply scans first, takes no doubles, pays nobody', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cp-import-'));
    const put = (p: string, body: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), body); };
    const pdf = (x: string) => `%PDF-1.4 ${x}`;
    put('A/CSE/CSL301/2023-24/CSL301_S1.pdf', pdf('one')); put('A/CSE/CSL301/2023-24/CSL301_EndSem.pdf', pdf('eicar')); put('A/CSE/CSL301/2023-24/CSL301_S2.pdf', 'MZ not a pdf');
    put('A/CSE/CSL433/2023-24/S01E01.mkv', 'film'); put('A/CSE/XYZ999/2023-24/XYZ999_S1.pdf', pdf('x')); put('A/CSE/CSL301/2023-24/CSL301.pdf', pdf('no exam'));
    put('B/CSE/CSL301/2023-24/CSL301_S1.pdf', pdf('one')); put('B/CSE/CSL301/2022-23/CSL301_S1.pdf', pdf('old')); put('B/CSE/CSL301/2022-23/CSL301_MidSem.pdf', pdf('new'));
    put('C/CSE/CSL301/2022-23/CSL301_S1.pdf', pdf('old, scanned again'));
    put('notes/unit_1.pdf', pdf('notes'));
    const deps = { config: testConfig, pool, store, scan: async (f: Buffer) => (f.includes('eicar') ? 'Eicar-Test' : undefined) };
    const o = { root, sets: ['A', 'B', 'C'], material: [{ folder: 'notes', course: 'CSL301', type: 'notes', year: 2023 }] };
    const by = (l: Awaited<ReturnType<typeof run>>) => Object.fromEntries(l.map((x) => [x.path, x.decision]));

    const dry = by(await run(deps, { ...o, apply: false }));
    expect((await pool.query('SELECT 1 FROM uploads.uploads')).rowCount).toBe(0);
    expect(dry).toEqual({
      'A/CSE/CSL301/2023-24/CSL301.pdf': 'ask', 'A/CSE/CSL301/2023-24/CSL301_EndSem.pdf': 'take', 'A/CSE/CSL301/2023-24/CSL301_S1.pdf': 'take', 'A/CSE/CSL301/2023-24/CSL301_S2.pdf': 'refused',
      'A/CSE/CSL433/2023-24/S01E01.mkv': 'excluded', 'A/CSE/XYZ999/2023-24/XYZ999_S1.pdf': 'ask', 'B/CSE/CSL301/2023-24/CSL301_S1.pdf': 'double', 'B/CSE/CSL301/2022-23/CSL301_S1.pdf': 'take',
      'B/CSE/CSL301/2022-23/CSL301_MidSem.pdf': 'take', 'C/CSE/CSL301/2022-23/CSL301_S1.pdf': 'other copy', 'notes/unit_1.pdf': 'take',
    });
    const real = by(await run(deps, { ...o, apply: true }));
    expect(real['A/CSE/CSL301/2023-24/CSL301_EndSem.pdf']).toBe('refused');
    expect(Object.values(real).filter((x) => x === 'imported')).toHaveLength(4);                       // more than a student's daily limit of 3
    expect((await pool.query(`SELECT DISTINCT user_id, status, footer_author FROM uploads.uploads`)).rows).toEqual([{ user_id: ARCHIVE_ID, status: 'uploaded', footer_author: null }]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM ops.outbox WHERE type = 'upload.received'`)).rows[0].n).toBe(4);
    const again = by(await run(deps, { ...o, apply: true }));
    expect(Object.values(again)).not.toContain('imported');
    await expect(run({ ...deps, scan: async () => { throw new Error('scanner down'); } }, { ...o, sets: ['A'], material: undefined, apply: true })).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ decision: 'error', why: 'scanner down' })]));

    const id = (await pool.query(`UPDATE uploads.uploads SET status = 'prepared', stamped_at = now(), read_at = now(), content_type = 'image/png' WHERE type = 'pyq' AND exam_type = 'mid_sem' RETURNING id`)).rows[0].id;
    await approve({ config: testConfig, pool, store }, { sub: mod, roles: ['moderator'], mfa: true }, id, { seen: [1], ticked: ['right', 'whole', 'clean', 'unread', 'blurry'] });
    expect((await pool.query(`SELECT state FROM ops.ledger_requests WHERE upload_id = $1`, [id])).rows).toEqual([{ state: 'exempt' }]);
    expect((await pool.query(`SELECT 1 FROM ops.outbox WHERE type = 'upload.approved'`)).rowCount).toBe(0);
  });
});
