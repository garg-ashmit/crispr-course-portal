import type { Pool } from 'pg';
import type { LedgerClient } from './client.js';

interface Row {
  id: string;
  upload_id: string;
  user_id: string;
  reason: string;
  idempotency_key: string;
  attempts: number;
}

/**
 * One pass over pending ledger requests (written in the approval transaction). Retries until the ledger answers,
 * with backoff; terminal answers (exempt_role, other 4xx) stop. Safe to run in several replicas (SKIP LOCKED).
 */
export async function ledgerOnce(pool: Pool, ledger: LedgerClient, batch = 20): Promise<number> {
  const client = await pool.connect();
  let handled = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<Row>(
      `SELECT id, upload_id, user_id, reason, idempotency_key, attempts FROM ops.ledger_requests
        WHERE state = 'pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch]);
    for (const r of rows) {
      const out = await ledger.earn({
        userId: r.user_id, reason: r.reason, reference: r.upload_id, idempotencyKey: r.idempotency_key,
        message: r.reason === 'upload_effort' ? 'Good effort' : 'Upload approved',
      });
      switch (out.kind) {
        case 'paid':
        case 'stubbed':
          await client.query(
            `UPDATE ops.ledger_requests SET state = $2, amount = $3, txn_id = $4, attempts = attempts + 1, settled_at = now(), last_error = NULL
              WHERE id = $1`, [r.id, out.kind === 'paid' ? 'done' : 'stubbed', out.amount, out.kind === 'paid' ? out.txnId ?? null : null]);
          break;
        case 'exempt':
          await client.query(`UPDATE ops.ledger_requests SET state = 'exempt', attempts = attempts + 1, settled_at = now() WHERE id = $1`, [r.id]);
          break;
        case 'refused':
          await client.query(`UPDATE ops.ledger_requests SET state = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1`,
            [r.id, `${out.status} ${out.code}`]);
          break;
        case 'retry': {
          const delay = Math.min(out.delaySeconds * 2 ** Math.min(r.attempts, 6), 6 * 3600);
          await client.query(
            `UPDATE ops.ledger_requests SET attempts = attempts + 1, last_error = $2, next_attempt_at = now() + make_interval(secs => $3)
              WHERE id = $1`, [r.id, out.code, delay]);
          break;
        }
      }
      handled++;
    }
    await client.query('COMMIT');
    return handled;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function startLedgerWorker(pool: Pool, ledger: LedgerClient, log: { error(o: object, m: string): void }, intervalMs = 2000) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = async () => {
    try { await ledgerOnce(pool, ledger); } catch (err) { log.error({ err }, 'ledger worker pass failed'); }
    if (!stopped) timer = setTimeout(() => { running = tick(); }, intervalMs);
  };
  running = tick();
  return { async stop() { stopped = true; clearTimeout(timer); await running; } };
}
