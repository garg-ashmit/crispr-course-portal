import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { Config } from '../config.js';
import type { Caller } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';
import type { ObjectStore } from '../storage/object-store.js';

const MIN_PART = 5 * 1024 * 1024; // S3 minimum for every part except the last
const DEFAULT_PART = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
export const PRESIGN_SECONDS = 900; // presigned URLs live at most 15 minutes
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function partSizeFor(sizeBytes: number): number {
  return Math.max(DEFAULT_PART, MIN_PART, Math.ceil(sizeBytes / MAX_PARTS));
}

const createBody = {
  type: 'object',
  additionalProperties: false,
  required: ['course', 'semester', 'year', 'type', 'title', 'filename', 'content_type', 'size_bytes'],
  properties: {
    course: { type: 'string', minLength: 1, maxLength: 50 },
    semester: { type: 'integer', minimum: 1, maximum: 12 },
    year: { type: 'integer', minimum: 1990, maximum: 2100 },
    type: { enum: ['pyq', 'notes', 'slides', 'lab', 'book', 'other'] },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    filename: { type: 'string', minLength: 1, maxLength: 255 },
    content_type: { type: 'string', minLength: 1, maxLength: 120 },
    size_bytes: { type: 'integer', minimum: 1 },
    // optional attribution printed in the footer of the standardized PDF
    footer_quote: { type: 'string', maxLength: 200 },
    footer_author: { type: 'string', maxLength: 60 },
  },
} as const;

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', pattern: UUID_RE.source } },
} as const;

interface SessionRow {
  id: string;
  user_id: string;
  state: 'open' | 'completed' | 'aborted';
  s3_upload_id: string;
  bucket: string;
  object_key: string;
  course: string;
  semester: number;
  year: number;
  type: string;
  title: string;
  original_name: string;
  content_type: string;
  size_bytes: string;
  part_size: string;
  expires_at: Date;
  created_at: Date;
  footer_quote: string | null;
  footer_author: string | null;
  upload_status: string | null;
  rejection_reason: string | null;
  failure_reason: string | null;
}

const SELECT_SESSION = `
  SELECT s.*, u.status AS upload_status, u.rejection_reason, u.failure_reason
    FROM uploads.upload_sessions s LEFT JOIN uploads.uploads u ON u.id = s.id`;

function userId(p: Caller): string {
  // Crispr One user ids are UUIDs; the database stores them as uuid.
  if (!UUID_RE.test(p.sub)) throw new HttpProblem(403, 'invalid_subject', 'Token subject is not a user id');
  return p.sub;
}

function view(r: SessionRow) {
  const size = Number(r.size_bytes);
  const partSize = Number(r.part_size);
  // "uploading" until the file is complete; after that the upload status machine takes over.
  const status = r.state === 'open' ? 'uploading' : r.state === 'aborted' ? 'aborted' : r.upload_status;
  return {
    id: r.id, status, course: r.course, semester: r.semester, year: r.year, type: r.type, title: r.title,
    filename: r.original_name, size_bytes: size, part_size: partSize, parts_total: Math.ceil(size / partSize),
    rejection_reason: r.rejection_reason ?? undefined, failure_reason: r.failure_reason ?? undefined,
    created_at: r.created_at.toISOString(),
  };
}

async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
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

export interface UploadDeps {
  config: Config;
  pool: Pool;
  readPool: Pool;
  store: ObjectStore;
}

/** Registered inside the authenticated /v1 scope (req.caller is set). */
export async function uploadRoutes(app: FastifyInstance, deps: UploadDeps): Promise<void> {
  const { config, pool, readPool, store } = deps;
  const limits = config.uploadLimits;

  async function ownSession(client: Pool | PoolClient, id: string, user: string, lock = false): Promise<SessionRow> {
    const r = await client.query<SessionRow>(
      `${SELECT_SESSION} WHERE s.id = $1 AND s.user_id = $2 ${lock ? 'FOR UPDATE OF s' : ''}`, [id, user]);
    if (!r.rows[0]) throw new HttpProblem(404, 'not_found', 'Upload not found'); // also for other users' ids
    return r.rows[0];
  }

  // 1. Start an upload: validate metadata and limits, open an S3 multipart upload in quarantine.
  app.post('/uploads', { schema: { body: createBody } }, async (req, reply) => {
    const user = userId(req.caller!);
    const b = req.body as {
      course: string; semester: number; year: number; type: string; title: string;
      filename: string; content_type: string; size_bytes: number; footer_quote?: string; footer_author?: string;
    };
    if (b.size_bytes > limits.maxBytes) {
      throw new HttpProblem(413, 'file_too_large', 'File too large', `Maximum is ${limits.maxBytes} bytes`);
    }
    if (!limits.allowedContentTypes.includes(b.content_type)) {
      throw new HttpProblem(415, 'unsupported_type', 'File type not allowed', `Allowed: ${limits.allowedContentTypes.join(', ')}`);
    }

    const id = randomUUID();
    const key = `${config.appEnv}/content-portal/${new Date().getUTCFullYear()}/${id}`;
    const partSize = partSizeFor(b.size_bytes);
    const name = b.filename.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 255);

    const row = await inTx(pool, async (c) => {
      // serialise quota checks per user (transaction-level lock, safe behind PgBouncer)
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`upload-quota:${user}`]);
      const q = await c.query<{ open: string; day: string }>(
        `SELECT count(*) FILTER (WHERE state = 'open' AND expires_at > now()) AS open,
                count(*) FILTER (WHERE state <> 'aborted' AND created_at > now() - interval '1 day') AS day
           FROM uploads.upload_sessions WHERE user_id = $1`, [user]);
      if (Number(q.rows[0]!.open) >= limits.maxOpenSessions) {
        throw new HttpProblem(429, 'too_many_open_uploads', 'Too many uploads in progress', 'Finish or cancel one first');
      }
      if (Number(q.rows[0]!.day) >= limits.maxPerDay) {
        throw new HttpProblem(429, 'quota_exceeded', 'Daily upload limit reached');
      }
      const s3UploadId = await store.createMultipart(config.quarantineBucket, key, b.content_type);
      try {
        const r = await c.query<SessionRow>(
          `INSERT INTO uploads.upload_sessions
             (id, user_id, s3_upload_id, bucket, object_key, course, semester, year, type, title, original_name,
              content_type, size_bytes, part_size, expires_at, footer_quote, footer_author)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() + make_interval(secs => $15), $16, $17)
           RETURNING *, NULL::text AS upload_status, NULL::text AS rejection_reason, NULL::text AS failure_reason`,
          [id, user, s3UploadId, config.quarantineBucket, key, b.course, b.semester, b.year, b.type, b.title, name,
            b.content_type, b.size_bytes, partSize, limits.sessionTtlSeconds,
            b.footer_quote?.trim() || null, b.footer_author?.trim() || null]);
        return r.rows[0]!;
      } catch (err) {
        await store.abortMultipart(config.quarantineBucket, key, s3UploadId).catch(() => undefined);
        throw err;
      }
    });
    return reply.status(201).send(view(row));
  });

  // 2. A short-lived URL for one part. The browser PUTs the bytes straight to the quarantine bucket.
  app.get('/uploads/:id/parts/:n/url', {
    schema: { params: { ...idParams, required: ['id', 'n'], properties: { ...idParams.properties, n: { type: 'integer', minimum: 1, maximum: MAX_PARTS } } } },
  }, async (req) => {
    const { id, n } = req.params as { id: string; n: number };
    const s = await ownSession(pool, id, userId(req.caller!));
    if (s.state !== 'open' || s.expires_at <= new Date()) throw new HttpProblem(409, 'upload_closed', 'Upload is no longer open');
    if (n > Math.ceil(Number(s.size_bytes) / Number(s.part_size))) throw new HttpProblem(400, 'bad_part', 'Part number out of range');
    const url = await store.presignPart(s.bucket, s.object_key, s.s3_upload_id, n, PRESIGN_SECONDS);
    return { url, expires_in: PRESIGN_SECONDS };
  });

  // 3. Resume: which parts does the bucket already hold?
  app.get('/uploads/:id/parts', { schema: { params: idParams } }, async (req) => {
    const s = await ownSession(pool, (req.params as { id: string }).id, userId(req.caller!));
    if (s.state !== 'open') throw new HttpProblem(409, 'upload_closed', 'Upload is no longer open');
    const parts = await store.listParts(s.bucket, s.object_key, s.s3_upload_id);
    return {
      part_size: Number(s.part_size),
      parts_total: Math.ceil(Number(s.size_bytes) / Number(s.part_size)),
      parts: parts.map((p) => ({ part_number: p.partNumber, size: p.size })),
    };
  });

  // 4. Finish: assemble the object, verify its size, then record the upload and the upload.received event together.
  app.post('/uploads/:id/complete', { schema: { params: idParams } }, async (req, reply) => {
    const user = userId(req.caller!);
    const { id } = req.params as { id: string };
    const out = await inTx(pool, async (c) => {
      const s = await ownSession(c, id, user, true);
      if (s.state === 'completed') return view(s); // idempotent
      if (s.state === 'aborted' || s.expires_at <= new Date()) throw new HttpProblem(409, 'upload_closed', 'Upload is no longer open');

      const size = Number(s.size_bytes);
      const partSize = Number(s.part_size);
      const total = Math.ceil(size / partSize);
      const parts = (await store.listParts(s.bucket, s.object_key, s.s3_upload_id)).sort((a, b) => a.partNumber - b.partNumber);
      const complete = parts.length === total && parts.every((p, i) => p.partNumber === i + 1 && (i === total - 1 || p.size === partSize));
      if (!complete) {
        throw new HttpProblem(409, 'incomplete_upload', 'Not all parts have been uploaded', `${parts.length} of ${total} parts present`);
      }
      await store.completeMultipart(s.bucket, s.object_key, s.s3_upload_id, parts);
      const actual = await store.headSize(s.bucket, s.object_key);
      if (actual !== size) {
        await store.deleteObject(s.bucket, s.object_key).catch(() => undefined);
        // the transaction rolls back with this error, so the session is marked aborted in the catch below
        throw Object.assign(new HttpProblem(422, 'size_mismatch', 'Uploaded size does not match the declared size'), { commit: true });
      }

      await c.query(
        `INSERT INTO uploads.uploads (id, user_id, course, semester, year, type, title, original_name, content_type,
                                      size_bytes, bucket, object_key, footer_quote, footer_author)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [s.id, user, s.course, s.semester, s.year, s.type, s.title, s.original_name, s.content_type, size, s.bucket, s.object_key,
          s.footer_quote, s.footer_author]);
      await c.query(`UPDATE uploads.upload_sessions SET state = 'completed' WHERE id = $1`, [id]);
      await c.query(
        `INSERT INTO ops.outbox (type, correlation_id, data) VALUES ('upload.received', $1, $2)`,
        [req.id.match(UUID_RE) ? req.id : null, JSON.stringify({
          upload_id: s.id, user_id: user, bucket: s.bucket, key: s.object_key, size_bytes: size, content_type: s.content_type,
        })]);
      return { ...view(s), status: 'uploaded' };
    }).catch(async (err) => {
      if ((err as { commit?: boolean }).commit) {
        await pool.query(`UPDATE uploads.upload_sessions SET state = 'aborted' WHERE id = $1 AND state = 'open'`, [id]);
      }
      throw err;
    });
    return reply.status(200).send(out);
  });

  // 5. Cancel.
  app.delete('/uploads/:id', { schema: { params: idParams } }, async (req, reply) => {
    const user = userId(req.caller!);
    const { id } = req.params as { id: string };
    await inTx(pool, async (c) => {
      const s = await ownSession(c, id, user, true);
      if (s.state === 'completed') throw new HttpProblem(409, 'upload_closed', 'Upload is already complete');
      if (s.state === 'open') {
        await store.abortMultipart(s.bucket, s.object_key, s.s3_upload_id).catch(() => undefined);
        await c.query(`UPDATE uploads.upload_sessions SET state = 'aborted' WHERE id = $1`, [id]);
      }
    });
    return reply.status(204).send();
  });

  // 6. Status page data. Primary for one upload (the client usually asks right after a write), replica for the list.
  app.get('/uploads/:id', { schema: { params: idParams } }, async (req) =>
    view(await ownSession(pool, (req.params as { id: string }).id, userId(req.caller!))));

  app.get('/uploads', {
    schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 } } } },
  }, async (req) => {
    const { limit } = req.query as { limit: number };
    const r = await readPool.query<SessionRow>(
      `${SELECT_SESSION} WHERE s.user_id = $1 AND s.state <> 'aborted' ORDER BY s.created_at DESC, s.id LIMIT $2`,
      [userId(req.caller!), limit]);
    return { items: r.rows.map(view) };
  });
}
