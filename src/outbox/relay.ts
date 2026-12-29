import { Gauge, type Registry } from 'prom-client';
import type { Pool } from 'pg';

export interface Envelope {
  id: string;
  type: string;
  version: number;
  occurred_at: string;
  producer: string;
  correlation_id?: string;
  data: unknown;
}

/** Resolves only after the broker confirmed the message (publisher confirms). */
export interface Publisher {
  publish(routingKey: string, envelope: Envelope): Promise<void>;
  close(): Promise<void>;
}

interface OutboxRow {
  id: string;
  type: string;
  version: number;
  correlation_id: string | null;
  data: unknown;
  occurred_at: Date;
}

/**
 * One relay pass: lock a batch with SKIP LOCKED, publish in order, mark sent only after the
 * confirm. On a publish failure we stop the batch (keeps order), count the attempt and let the next pass retry.
 */
export async function relayOnce(pool: Pool, publisher: Publisher, opts: { producer: string; batch?: number; onRefused?: (err: unknown) => void }): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, type, version, correlation_id, data, occurred_at FROM ops.outbox
        WHERE sent_at IS NULL AND (not_before IS NULL OR not_before <= now()) ORDER BY seq LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [opts.batch ?? 50],
    );
    let sent = 0;
    for (const r of rows) {
      const envelope: Envelope = {
        id: r.id, type: r.type, version: r.version, occurred_at: r.occurred_at.toISOString(), producer: opts.producer,
        ...(r.correlation_id ? { correlation_id: r.correlation_id } : {}),
        data: r.data,
      };
      try {
        await publisher.publish(r.type, envelope);
      } catch (err) {
        opts.onRefused?.(err);
        await client.query('UPDATE ops.outbox SET attempts = attempts + 1 WHERE id = $1', [r.id]);
        break;
      }
      await client.query('UPDATE ops.outbox SET sent_at = now(), attempts = attempts + 1 WHERE id = $1', [r.id]);
      sent++;
    }
    await client.query('COMMIT');
    return sent;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function purgeSent(pool: Pool, retentionDays: number): Promise<number> {
  const r = await pool.query(`DELETE FROM ops.outbox WHERE sent_at < now() - make_interval(days => $1)`, [retentionDays]);
  return r.rowCount ?? 0;
}

export interface RelayHandle {
  stop(): Promise<void>;
}

export function startRelay(
  pool: Pool, publisher: Publisher,
  opts: { producer: string; retentionDays: number; intervalMs?: number; log: { error(o: object, m: string): void; warn(o: object, m: string): void } },
): RelayHandle {
  const interval = opts.intervalMs ?? 1000;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  let lastPurge = 0;
  let failed = 0;

  const tick = async (): Promise<void> => {
    let more = false, refused: unknown;
    try {
      more = (await relayOnce(pool, publisher, { producer: opts.producer, onRefused: (err) => { refused = err; } })) >= 50;
      if (refused) { failed++; opts.log.warn({ err: (refused as Error).message, tries: failed }, 'the broker does not take events, they wait in the outbox'); } else failed = 0;
      if (Date.now() - lastPurge > 3_600_000) {
        lastPurge = Date.now();
        await purgeSent(pool, opts.retentionDays);
      }
    } catch (err) {
      opts.log.error({ err }, 'outbox relay pass failed');
    }
    if (!stopped) timer = setTimeout(() => { running = tick(); }, more ? 0 : Math.min(60_000, interval * 2 ** Math.min(failed, 10)));     // growing pauses, at most a minute
  };
  running = tick();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}

/** outbox_pending and outbox_oldest_age_seconds on /metrics. */
export function registerOutboxMetrics(registry: Registry, pool: Pool): void {
  const stats = async () => {
    const r = await pool.query<{ pending: string; oldest: string | null }>(
      `SELECT count(*) AS pending, extract(epoch FROM now() - min(greatest(created_at, not_before))) AS oldest
         FROM ops.outbox WHERE sent_at IS NULL AND (not_before IS NULL OR not_before <= now())`,
    ).catch(() => undefined);
    return { pending: Number(r?.rows[0]?.pending ?? 0), oldest: Number(r?.rows[0]?.oldest ?? 0) };
  };
  new Gauge({
    name: 'outbox_pending', help: 'Outbox rows not yet published', registers: [registry],
    async collect() { this.set((await stats()).pending); },
  });
  new Gauge({
    name: 'outbox_oldest_age_seconds', help: 'Age of the oldest unpublished outbox row', registers: [registry],
    async collect() { this.set((await stats()).oldest); },
  });
}
