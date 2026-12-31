import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Verifier } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The Library's part of "Download my data" in Crispr One (infra/contracts/DATA_EXPORT.txt, D1). Only for Crispr One's own service token, only what belongs to
 * this person: no moderator names, no notes about others, no places in the storage. The files themselves stay on the pages of the Library.
 */
export function exportRoute(app: FastifyInstance, d: { pool: Pool; verifier: Verifier; baseUrl: string; client?: string }): void {
  app.get('/internal/v1/export/:sub', async (req, reply) => {
    const caller = await d.verifier.verify(req.headers.authorization);
    if ((caller.clientId ?? caller.sub) !== (d.client ?? 'crisper-one') || !caller.scopes?.includes('export:read')) throw new HttpProblem(403, 'forbidden', 'Not allowed');
    const { sub } = req.params as { sub: string };
    if (!UUID.test(sub)) throw new HttpProblem(400, 'invalid_request', 'The account id is not valid');
    const q = async (text: string) => (await d.pool.query(text, [sub])).rows as Record<string, unknown>[];
    const [uploads, links, votes, tokens] = await Promise.all([
      q(`SELECT id, status, course, semester, year, type, exam_type, module, title, original_name, content_type, size_bytes, pages, footer_author, footer_quote, rejection_reason, failure_reason, download_count, created_at, submitted_at, decided_at
           FROM uploads.uploads WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5000`),
      q(`SELECT course, module, title, url, status, created_at FROM uploads.links WHERE user_id = $1 ORDER BY created_at DESC LIMIT 2000`),
      q(`SELECT u.id, u.course, u.title FROM uploads.votes v JOIN uploads.uploads u ON u.id = v.upload_id WHERE v.user_id = $1 LIMIT 5000`),
      q(`SELECT upload_id, reason, state, settled_at FROM ops.ledger_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5000`),
    ]);
    req.log.info({ sub }, 'data exported for Crispr One');
    return reply.header('cache-control', 'no-store').send({
      app: 'library', made_at: new Date().toISOString(), schema: 1, data: { uploads, suggested_links: links, found_helpful: votes, token_requests: tokens },
      files: uploads.filter((u) => u.status === 'approved').map((u) => ({ name: u.title, bytes: Number(u.size_bytes ?? 0), page: `${d.baseUrl}/items/${String(u.id)}` })),
    });
  });
}
