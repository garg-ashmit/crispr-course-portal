import amqp from 'amqplib';
import type { FastifyBaseLogger } from 'fastify';
import type { Counter } from 'prom-client';

/**
 * Consumes user.deleted. This app may create nothing on the shared broker: the broker's operator makes the queues, exchanges and bindings
 * (RUNBOOK.txt, BROKER; on a laptop and in tests deploy/test/broker-user.sh). Here we only check that they exist.
 *   content-portal.events        user.deleted from crisper.events
 *   content-portal.events.retry  waits, then goes back into the main queue; both ways through our own exchange content-portal.retry
 *   content-portal.events.dlq    malformed messages at once, others after 5 attempts
 */
export const QUEUE = 'content-portal.events';
export const RETRY_EXCHANGE = 'content-portal.retry';
const RETRY = `${QUEUE}.retry`;
const MAX_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Growing pauses while the broker is away or something is missing there: 5 seconds, 10, 20, 40, then one minute. */
export const pause = (failed: number, first = 5000): number => Math.min(60_000, first * 2 ** Math.max(0, failed - 1));

/** A message that can never succeed. */
export class Poison extends Error {}

/** The user id of a valid user.deleted event. Only Crispr One may delete people: every app can publish to the exchange. */
export function parseUserDeleted(body: Buffer): string {
  let e: { id?: unknown; type?: unknown; producer?: unknown; data?: { user_id?: unknown } } | null;
  try { e = JSON.parse(body.toString('utf8')); } catch { throw new Poison('not JSON'); }
  if (e?.type !== 'user.deleted') throw new Poison('unexpected type');
  if (e.producer !== 'crisper-one') throw new Poison('unexpected producer');
  const id = e.data?.user_id;
  if (typeof e.id !== 'string' || typeof id !== 'string' || !UUID.test(id)) throw new Poison('does not match the schema');
  return id;
}

export function startConsumer(o: {
  url: string; firstPauseMs?: number; log: FastifyBaseLogger; consumed: Counter<'type' | 'result'>;
  onDeleted: (sub: string) => Promise<void>;
}): { connected(): boolean; stop(): Promise<void> } {
  const { log } = o;
  let stopped = false, up = false, conn: amqp.ChannelModel | undefined, timer: NodeJS.Timeout | undefined, inflight = 0, failed = 0;
  const unroutable = new WeakSet<amqp.ConfirmChannel>();
  const again = () => { if (!stopped) { clearTimeout(timer); timer = setTimeout(() => void connect(), pause(failed, o.firstPauseMs)); } };

  async function handle(ch: amqp.ConfirmChannel, msg: amqp.ConsumeMessage) {
    const count = (result: string) => o.consumed.inc({ type: 'user.deleted', result });
    try {
      await o.onDeleted(parseUserDeleted(msg.content));
      count('ok');
      ch.ack(msg);
    } catch (err) {
      const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 0) + 1;
      if (err instanceof Poison || attempts >= MAX_ATTEMPTS) {
        log.error({ reason: (err as Error).message, attempts }, 'event dead-lettered');
        count('dead_lettered');
        ch.nack(msg, false, false);
        return;
      }
      log.warn({ err, attempts }, 'event failed, will retry');
      count('retry');
      ch.publish(RETRY_EXCHANGE, RETRY, msg.content, { ...msg.properties, mandatory: true, persistent: true, headers: { ...msg.properties.headers, 'x-attempts': attempts } });
      await ch.waitForConfirms();
      if (unroutable.has(ch)) throw new Error('the retry queue is gone');      // not confirmed: the broker delivers the message again
      ch.ack(msg);
    }
  }

  async function connect(): Promise<void> {
    try {
      const c = conn = await amqp.connect(o.url);
      c.on('error', (err) => log.warn({ err: (err as Error).message }, 'amqp connection error'));
      c.on('close', () => { up = false; again(); });
      const ch = await c.createConfirmChannel();
      ch.on('error', (err) => { log.warn({ err: (err as Error).message }, 'amqp channel error'); void c.close().catch(() => undefined); });
      // the broker confirms a message that no queue takes, but sends it back first: connect again, and wait there until the queue exists
      ch.on('return', () => { unroutable.add(ch); void c.close().catch(() => undefined); });
      await ch.checkExchange(RETRY_EXCHANGE);
      for (const q of [QUEUE, RETRY, `${QUEUE}.dlq`]) await ch.checkQueue(q);
      await ch.prefetch(5);
      await ch.consume(QUEUE, (msg) => {
        if (!msg) { void c.close().catch(() => undefined); return; }          // somebody deleted the queue: start again with the checks
        inflight++;
        // If even the retry fails the channel is gone; the broker delivers the message again.
        void handle(ch, msg).catch((err) => log.error({ err }, 'event could not be settled')).finally(() => { inflight--; });
      });
      up = true; failed = 0;
      log.info({ queue: QUEUE }, 'event consumer connected');
      if (stopped) await c.close();
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'event consumer cannot connect, trying again');
      failed++;
      await conn?.close().catch(() => undefined);
      again();
    }
  }
  void connect();
  return {
    connected: () => up,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      for (let i = 0; i < 30 && inflight; i++) await new Promise((r) => setTimeout(r, 100));
      await conn?.close().catch(() => undefined);
    },
  };
}
