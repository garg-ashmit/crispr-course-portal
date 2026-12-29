import { expect, it, vi } from 'vitest';
import { startRelay } from '../src/outbox/relay.js';

it('the broker refuses: growing pauses between the tries, and back to normal afterwards', async () => {
  vi.useFakeTimers();
  try {
    const row = { id: 'e', type: 'upload.received', version: 1, correlation_id: null, data: {}, occurred_at: new Date() };
    const client = { release() {}, async query(q: string) { return { rows: q.includes('FROM ops.outbox') ? [row] : [], rowCount: 0 }; } };
    const tries: number[] = []; let down = true;
    const r = startRelay({ connect: async () => client, query: client.query } as never, { async publish() { tries.push(Date.now()); if (down) throw new Error('refused'); }, async close() {} },
      { producer: 'content-portal', retentionDays: 7, log: { error() {}, warn() {} } });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(tries.slice(1).map((t, i) => (t - tries[i]!) / 1000)).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60, 60]);
    down = false; await vi.advanceTimersByTimeAsync(60_000); const n = tries.length; await vi.advanceTimersByTimeAsync(5000);
    expect(tries.length - n).toBe(5);
    await r.stop();
  } finally { vi.useRealTimers(); }
});
