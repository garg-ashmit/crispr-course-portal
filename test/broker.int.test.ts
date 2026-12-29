import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import { Counter } from 'prom-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QUEUE, RETRY_EXCHANGE, pause, startConsumer } from '../src/events/consumer.js';
import { createAmqpPublisher } from '../src/outbox/amqp-publisher.js';

// A throwaway broker with deploy/test/broker-user.sh: TEST_AMQP_URL is this app with its real rights, TEST_AMQP_ADMIN_URL is somebody with all rights.
const url = process.env.TEST_AMQP_URL, adminUrl = process.env.TEST_AMQP_ADMIN_URL ?? '';
const log = { info() {}, warn() {}, error() {} } as never;
const until = async (ok: () => unknown, ms = 15_000) => { for (const end = Date.now() + ms; !(await ok());) { if (Date.now() > end) throw new Error('waited too long'); await new Promise((r) => setTimeout(r, 50)); } };

it('growing pauses, at most a minute', () => { expect([0, 1, 2, 3, 4, 5, 50].map((n) => pause(n))).toEqual([5000, 5000, 10_000, 20_000, 40_000, 60_000, 60_000]); });

describe.skipIf(!url)('message broker, with the rights this app gets', { timeout: 30_000 }, () => {
  let admin: amqp.ChannelModel, ch: amqp.Channel;
  const envelope = (type: string, data: unknown) => ({ id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(), producer: 'crisper-one', data });
  const deleted = (user_id: string) => ch.publish('crisper.events', 'user.deleted', Buffer.from(JSON.stringify(envelope('user.deleted', { user_id }))), { persistent: true });
  const listen = (onDeleted: (sub: string) => Promise<void>) => startConsumer({ url: url!, firstPauseMs: 200, log, onDeleted, consumed: new Counter({ name: 'x', help: 'x', labelNames: ['type', 'result'], registers: [] }) });
  const all = [QUEUE, `${QUEUE}.retry`, `${QUEUE}.dlq`];
  const makeRetry = async () => {
    await ch.assertQueue(`${QUEUE}.retry`, { durable: true, arguments: { 'x-message-ttl': 300, 'x-dead-letter-exchange': RETRY_EXCHANGE, 'x-dead-letter-routing-key': QUEUE } });
    await ch.bindQueue(`${QUEUE}.retry`, RETRY_EXCHANGE, `${QUEUE}.retry`);
  };
  beforeAll(async () => { admin = await amqp.connect(adminUrl); ch = await admin.createChannel(); for (const q of all) await ch.purgeQueue(q); });
  afterAll(async () => { for (const q of all) await ch?.purgeQueue(q); await admin?.close(); });

  it('a failed message waits in the retry queue, comes back, and is dead-lettered after 5 attempts', async () => {
    const [good, bad] = [randomUUID(), randomUUID()]; const seen: string[] = [];
    const c = listen(async (sub) => { seen.push(sub); if (sub === bad || seen.filter((x) => x === sub).length < 3) throw new Error('not now'); });
    await until(() => c.connected());
    deleted(good); deleted(bad);
    await until(async () => (await ch.checkQueue(`${QUEUE}.dlq`)).messageCount === 1);
    expect(seen.filter((x) => x === good)).toHaveLength(3); expect(seen.filter((x) => x === bad)).toHaveLength(5);
    await c.stop();
    for (const q of [QUEUE, `${QUEUE}.retry`]) expect((await ch.checkQueue(q)).messageCount).toBe(0);
  });
  it('the retry queue is missing: the app says so, waits, and nothing is lost', async () => {
    let n = 0; const c = listen(async () => { if (++n < 3) throw new Error('not now'); });
    await until(() => c.connected()); await ch.deleteQueue(`${QUEUE}.retry`);
    deleted(randomUUID()); await until(() => !c.connected()); await new Promise((r) => setTimeout(r, 700));
    expect(c.connected()).toBe(false); expect(n).toBe(1);
    await makeRetry(); await until(() => n >= 3); await c.stop();
    expect((await ch.checkQueue(QUEUE)).messageCount).toBe(0);
  });
  it('the app may create, change and delete nothing', async () => {
    const tries: ((x: amqp.Channel) => Promise<unknown>)[] = [
      (x) => x.assertQueue('content-portal.mine'), (x) => x.assertExchange('content-portal.mine', 'topic'), (x) => x.bindQueue(QUEUE, 'crisper.events', 'token.earned'),
      (x) => x.deleteQueue(QUEUE), (x) => x.deleteExchange('crisper.events'), (x) => x.checkQueue('content-portal.missing')];
    for (const t of tries) {
      const conn = await amqp.connect(url!); conn.on('error', () => undefined); const x = await conn.createChannel(); x.on('error', () => undefined);
      await expect(t(x)).rejects.toThrow(); await conn.close();
    }
  });
  it('the default exchange is refused, so no app can write into the queue of another', async () => {
    const conn = await amqp.connect(url!); conn.on('error', () => undefined);
    const mine = await conn.createConfirmChannel(); let refused = ''; mine.on('error', (e: Error) => { refused = e.message; });
    mine.sendToQueue(QUEUE, Buffer.from('x')); await until(() => refused); expect(refused).toMatch(/ACCESS_REFUSED/); await conn.close();
  });
  it('a publisher that is refused does not leave connections open', async () => {
    const p = createAmqpPublisher(url!, 'crisper.events'); const open = async () => (await import('node:child_process')).execFileSync('sh', ['-c', process.env.TEST_AMQP_COUNT ?? 'echo 0'], { encoding: 'utf8' }).trim();
    const before = Number(await open());
    for (let i = 0; i < 10; i++) await expect(p.publish('token.earned', envelope('token.earned', {}))).rejects.toThrow();
    const bad = createAmqpPublisher(url!, 'somebody.else');
    for (let i = 0; i < 10; i++) await expect(bad.publish('upload.approved', envelope('upload.approved', {}))).rejects.toThrow();
    await p.publish('upload.approved', envelope('upload.approved', {}));                                // it still works afterwards
    expect(Number(await open()) - before).toBeLessThanOrEqual(1);
    await p.close(); await bad.close();
  });
});
