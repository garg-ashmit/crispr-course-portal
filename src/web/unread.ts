/**
 * How many unread notices a person has in Crispr One's inbox, asked with the person's own access token. Never worth a slow page: no answer means no
 * number. The answers are kept for 30 seconds, a missing answer too, so a Crispr One that is down is not asked at every click.
 */
export type Unread = (sub: string, token: string) => Promise<number | undefined>;

const KEEP_MS = 30_000;

export function createUnread(identityUrl: string, o: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {}): Unread {
  const f = o.fetch ?? fetch, now = o.now ?? Date.now;
  const url = new URL('/v1/inbox/unread-count', identityUrl).toString();
  const cache = new Map<string, { at: number; n: Promise<number | undefined> }>();
  const ask = async (token: string): Promise<number | undefined> => {
    try {
      const res = await f(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 800) });
      if (!res.ok) return undefined;
      const n = ((await res.json()) as { unread?: unknown }).unread;
      return Number.isInteger(n) && (n as number) >= 0 ? (n as number) : undefined;
    } catch {
      return undefined;
    }
  };
  return (sub, token) => {
    const hit = cache.get(sub);
    if (hit && now() - hit.at < KEEP_MS) return hit.n;
    if (cache.size > 5000) cache.clear();
    const n = ask(token);
    cache.set(sub, { at: now(), n });
    return n;
  };
}
