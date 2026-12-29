import amqp from 'amqplib';
import type { Envelope, Publisher } from './relay.js';

/** Persistent messages with publisher confirms on a topic exchange. Reconnects lazily after a failure. */
export function createAmqpPublisher(url: string, exchange: string): Publisher {
  let conn: amqp.ChannelModel | undefined;
  let channel: amqp.ConfirmChannel | undefined;

  /** Forgets the connection AND closes it: when the broker refuses us we try again and again, and no try may leave a connection open. */
  const reset = () => {
    const c = conn;
    conn = undefined; channel = undefined;
    return c?.close().catch(() => undefined);
  };

  async function getChannel(): Promise<amqp.ConfirmChannel> {
    if (channel) return channel;
    const c = await amqp.connect(url);
    conn = c;
    const gone = () => { if (conn === c) { conn = undefined; channel = undefined; } };
    c.on('error', gone);
    c.on('close', gone);
    const ch = await c.createConfirmChannel();
    ch.on('error', () => undefined);                                          // the call that caused it fails too; without a listener Node would stop
    await ch.checkExchange(exchange);                                         // the broker's operator makes it; this app may create nothing
    channel = ch;
    return ch;
  }

  return {
    async publish(routingKey: string, envelope: Envelope) {
      try {
        const ch = await getChannel();
        ch.publish(exchange, routingKey, Buffer.from(JSON.stringify(envelope)), {
          persistent: true, contentType: 'application/json', messageId: envelope.id, type: envelope.type,
        });
        await ch.waitForConfirms();
      } catch (err) {
        await reset();
        throw err;
      }
    },
    async close() {
      await reset();
    },
  };
}
