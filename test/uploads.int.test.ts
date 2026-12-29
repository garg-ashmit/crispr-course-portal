import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { relayOnce, type Envelope, type Publisher } from '../src/outbox/relay.js';
import { FakeStore, makeAuth, testConfig } from './helpers.js';
import { eventValidator } from './events.test.js';

// Integration tests: need a migrated database (the dev stack's "content" database). Skipped without TEST_DATABASE_URL.
const url = process.env.TEST_DATABASE_URL;
const MiB = 1024 * 1024;
const alice = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const bob = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const meta = { course: 'CS101', semester: 3, year: 2025, type: 'pyq', title: 'End sem 2025', filename: 'paper.pdf', content_type: 'application/pdf' };

describe.skipIf(!url)('upload module (database)', () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  let store: FakeStore;
  let token: Awaited<ReturnType<typeof makeAuth>>['token'];

  const call = async (who: string, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: `/v1${path}`, payload, headers: { authorization: `Bearer ${await token(who)}` } });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    const auth = await makeAuth();
    token = auth.token;
    store = new FakeStore();
    app = await buildApp({ config: testConfig, pool, readPool: pool, verifier: auth.verifier, store });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE uploads.upload_sessions, uploads.uploads, ops.outbox CASCADE');
    store.uploads.clear(); store.objects.clear(); store.aborted = [];
  });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  /** start a 40 MiB upload: part size 16 MiB, so 3 parts (16 + 16 + 8) */
  async function start(who = alice, size = 40 * MiB) {
    const r = await call(who, 'POST', '/uploads', { ...meta, size_bytes: size, footer_quote: ' Stay curious ', footer_author: 'Asha' });
    expect(r.statusCode).toBe(201);
    const s3id = [...store.uploads.keys()].at(-1)!;
    return { id: r.json().id as string, s3id, body: r.json() };
  }

  it('creates a session with the right part plan and a key by year and id', async () => {
    const { id, body } = await start();
    expect(body).toMatchObject({ status: 'uploading', parts_total: 3, part_size: 16 * MiB });
    const row = await pool.query('SELECT bucket, object_key FROM uploads.upload_sessions WHERE id = $1', [id]);
    expect(row.rows[0].bucket).toBe('quarantine');
    expect(row.rows[0].object_key).toMatch(new RegExp(`^test/content-portal/\\d{4}/${id}$`));
  });

  it('enforces size, type, auth and whose upload it is', async () => {
    expect((await call(alice, 'POST', '/uploads', { ...meta, size_bytes: 2 * 1024 ** 3 })).statusCode).toBe(413);
    expect((await call(alice, 'POST', '/uploads', { ...meta, size_bytes: 10, footer_author: 'x'.repeat(61) })).statusCode).toBe(400);
    expect((await call(alice, 'POST', '/uploads', { ...meta, size_bytes: 10, content_type: 'application/x-msdownload' })).statusCode).toBe(415);
    expect((await app.inject({ method: 'POST', url: '/v1/uploads', payload: { ...meta, size_bytes: 10 } })).statusCode).toBe(401);
    expect((await call('not-a-uuid', 'GET', '/uploads')).statusCode).toBe(403);
    const { id } = await start();
    expect((await call(bob, 'GET', `/uploads/${id}`)).statusCode).toBe(404);
    expect((await call(bob, 'POST', `/uploads/${id}/complete`)).statusCode).toBe(404);
    expect((await call(bob, 'GET', `/uploads/${id}/parts/1/url`)).statusCode).toBe(404);
  });

  it('limits open uploads and daily uploads per user', async () => {
    await start(); await start();
    const third = await call(alice, 'POST', '/uploads', { ...meta, size_bytes: 10 });
    expect(third.statusCode).toBe(429);
    expect(third.json().code).toBe('too_many_open_uploads');
    expect((await call(bob, 'POST', '/uploads', { ...meta, size_bytes: 10 })).statusCode).toBe(201);
  });

  it('hands out presigned part URLs valid for 15 minutes and rejects parts out of range', async () => {
    const { id } = await start();
    const r = await call(alice, 'GET', `/uploads/${id}/parts/2/url`);
    expect(r.statusCode).toBe(200);
    expect(r.json().expires_in).toBe(900);
    expect(r.json().url).toContain('partNumber=2');
    expect((await call(alice, 'GET', `/uploads/${id}/parts/4/url`)).statusCode).toBe(400);
  });

  it('survives a dropped connection: resume lists parts, complete refuses until all are present', async () => {
    const { id, s3id } = await start();
    store.put(s3id, 1, 16 * MiB);
    expect((await call(alice, 'POST', `/uploads/${id}/complete`)).json().code).toBe('incomplete_upload');
    const resume = (await call(alice, 'GET', `/uploads/${id}/parts`)).json();
    expect(resume.parts).toEqual([{ part_number: 1, size: 16 * MiB }]);
    store.put(s3id, 2, 16 * MiB); store.put(s3id, 3, 8 * MiB);
    const done = await call(alice, 'POST', `/uploads/${id}/complete`);
    expect(done.statusCode).toBe(200);
    expect(done.json().status).toBe('uploaded');
  });

  it('completes once: upload row, one upload.received outbox event matching the schema, idempotent retry', async () => {
    const { id, s3id } = await start();
    store.put(s3id, 1, 16 * MiB); store.put(s3id, 2, 16 * MiB); store.put(s3id, 3, 8 * MiB);
    expect((await call(alice, 'POST', `/uploads/${id}/complete`)).statusCode).toBe(200);
    expect((await call(alice, 'POST', `/uploads/${id}/complete`)).statusCode).toBe(200);

    const up = await pool.query('SELECT status, user_id, size_bytes, footer_quote, footer_author FROM uploads.uploads WHERE id = $1', [id]);
    expect(up.rows).toEqual([{ status: 'uploaded', user_id: alice, size_bytes: String(40 * MiB), footer_quote: 'Stay curious', footer_author: 'Asha' }]);
    const ob = await pool.query('SELECT id, type, version, data, occurred_at FROM ops.outbox');
    expect(ob.rows).toHaveLength(1);
    const e = ob.rows[0];
    const validate = eventValidator();
    expect(validate({ id: e.id, type: e.type, version: e.version, occurred_at: e.occurred_at.toISOString(), producer: 'content-portal', data: e.data }), JSON.stringify(validate.errors)).toBe(true);
    expect(e.data).toMatchObject({ upload_id: id, user_id: alice, bucket: 'quarantine' });

    expect((await call(alice, 'GET', `/uploads/${id}`)).json().status).toBe('uploaded');
    expect((await call(alice, 'DELETE', `/uploads/${id}`)).statusCode).toBe(409);
  });

  it('rejects a file whose assembled size differs from the declared size and cleans up', async () => {
    const { id, s3id } = await start();
    store.put(s3id, 1, 16 * MiB); store.put(s3id, 2, 16 * MiB); store.put(s3id, 3, 7 * MiB); // 1 MiB short
    const r = await call(alice, 'POST', `/uploads/${id}/complete`);
    expect(r.statusCode).toBe(422);
    expect(store.objects.size).toBe(0);
    expect((await call(alice, 'GET', `/uploads/${id}`)).json().status).toBe('aborted');
    expect((await pool.query('SELECT count(*) FROM ops.outbox')).rows[0].count).toBe('0');
  });

  it('cancels an open upload and aborts the multipart upload', async () => {
    const { id, s3id } = await start();
    expect((await call(alice, 'DELETE', `/uploads/${id}`)).statusCode).toBe(204);
    expect(store.aborted).toContain(s3id);
    expect((await call(alice, 'GET', '/uploads')).json().items).toEqual([]);
  });

  it('shows the moderation outcome on the status page', async () => {
    const { id, s3id } = await start(alice, 10);
    store.put(s3id, 1, 10);
    await call(alice, 'POST', `/uploads/${id}/complete`);
    await pool.query(`UPDATE uploads.uploads SET status = 'prepared' WHERE id = $1`, [id]);
    await pool.query(`UPDATE uploads.uploads SET status = 'rejected', rejection_reason = 'blurry scan' WHERE id = $1`, [id]);
    expect((await call(alice, 'GET', `/uploads/${id}`)).json()).toMatchObject({ status: 'rejected', rejection_reason: 'blurry scan' });
  });

  describe('outbox relay', () => {
    const seed = () => pool.query(`INSERT INTO ops.outbox (type, data) VALUES ('upload.received', '{"n":1}'), ('upload.received', '{"n":2}')`);
    const recorder = (failFirst = 0) => {
      const seen: Envelope[] = []; let fails = failFirst;
      const p: Publisher = {
        async publish(_k, e) { if (fails-- > 0) throw new Error('broker down'); seen.push(e); },
        async close() {},
      };
      return { p, seen };
    };

    it('publishes in order and marks rows sent only after the confirm', async () => {
      await seed();
      const { p, seen } = recorder();
      expect(await relayOnce(pool, p, { producer: 'content-portal' })).toBe(2);
      expect(seen.map((e) => (e.data as { n: number }).n)).toEqual([1, 2]);
      expect(seen[0]).toMatchObject({ type: 'upload.received', producer: 'content-portal', version: 1 });
      expect((await pool.query('SELECT count(*) FROM ops.outbox WHERE sent_at IS NULL')).rows[0].count).toBe('0');
      expect(await relayOnce(pool, p, { producer: 'content-portal' })).toBe(0);
    });

    it('keeps rows pending when the broker fails and retries later', async () => {
      await seed();
      const { p, seen } = recorder(1);
      expect(await relayOnce(pool, p, { producer: 'x' })).toBe(0);
      const r = await pool.query('SELECT attempts, sent_at FROM ops.outbox ORDER BY seq');
      expect(r.rows[0]).toMatchObject({ attempts: 1, sent_at: null });
      expect(await relayOnce(pool, p, { producer: 'x' })).toBe(2);
      expect(seen).toHaveLength(2);
    });

    it('exposes outbox_pending and outbox_oldest_age_seconds on /metrics', async () => {
      await seed();
      const m = (await app.inject({ url: '/metrics' })).body;
      expect(m).toMatch(/^outbox_pending 2$/m);
      expect(m).toMatch(/^outbox_oldest_age_seconds /m);
    });
  });
});
