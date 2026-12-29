import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { UUID_RE, WAITING, isModerator } from '../content/service.js';
import { HttpProblem } from '../problem.js';

/** What waits for THIS person, for the staff app. Only numbers: never a name, a title or a file name. */
export interface SummaryItem { kind: string; label: string; waiting: number; oldest_at: string | null; path: string }

const CALLS_PER_MINUTE = 60;

export async function summaryFor(pool: Pool, sub: string): Promise<SummaryItem[]> {
  // the staff app waits one second for the whole answer; a slow database is an error, not a wait
  const r = await pool.query<{ papers: number; papers_oldest: Date | null; links: number; links_oldest: Date | null }>({
    text: `SELECT p.n AS papers, p.oldest AS papers_oldest, l.n AS links, l.oldest AS links_oldest
             FROM (SELECT count(*)::int AS n, min(submitted_at) AS oldest FROM uploads.uploads WHERE ${WAITING}) p,
                  (SELECT count(*)::int AS n, min(created_at) AS oldest FROM uploads.links WHERE status = 'waiting' AND user_id <> $1) l`,
    values: [sub], query_timeout: 900,
  } as { text: string; values: unknown[] });
  const n = r.rows[0]!;
  const item = (kind: string, label: string, waiting: number, oldest: Date | null): SummaryItem => ({ kind, label, waiting, oldest_at: oldest?.toISOString() ?? null, path: '/moderate' });
  return [item('uploads', 'Papers waiting', n.papers, n.papers_oldest), item('links', 'Links waiting', n.links, n.links_oldest)];
}

/** Registered below /v1, where the bearer token has been checked already (401). */
export function summaryRoute(v1: FastifyInstance, pool: Pool): void {
  const calls = new Map<string, { from: number; n: number }>();             // a brake against a broken caller, not a record: losing it in a restart is fine
  v1.get('/moderation/summary', async (req) => {
    const p = req.caller!;
    if (!isModerator({ sub: p.sub, roles: p.roles, mfa: p.mfa }) || !UUID_RE.test(p.sub)) throw new HttpProblem(403, 'forbidden', 'Moderators only');
    if (!p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');   // always, whatever MODERATION_REQUIRES_MFA says
    const now = Date.now();
    for (const [k, c] of calls) if (now - c.from >= 60_000) calls.delete(k);
    const c = calls.get(p.sub) ?? { from: now, n: 0 };
    calls.set(p.sub, c);
    if (++c.n > CALLS_PER_MINUTE) throw new HttpProblem(429, 'too_many_requests', 'At most 60 calls a minute');
    return { app: 'content-portal', items: await summaryFor(pool, p.sub) };
  });
}
