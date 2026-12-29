/**
 * Ledger client (crisper-one ledger API, internal listener). Rules:
 *   POST /v1/earn {user_id, reason, idempotency_key, reference?, message?}  -> 201/200 {txn_id, amount, balance_after, replayed}
 *   Never an amount: the ledger decides from its rules table. Client credentials (scope ledger:earn), aud urn:crisper:ledger.
 *   409 exempt_role is TERMINAL (teachers): never retry.
 * LEDGER_MODE=stub records "would earn" locally with LEDGER_STUB_AMOUNT and never calls out (tonight: the ledger is not reachable).
 */
export interface EarnRequest {
  userId: string;
  reason: string;
  reference: string;
  idempotencyKey: string;
  message?: string;
}

export type EarnOutcome =
  | { kind: 'paid'; amount: number; txnId: string | undefined; replayed: boolean }
  | { kind: 'stubbed'; amount: number }
  | { kind: 'exempt' }
  /** terminal refusal: do not retry (invalid_request, unknown_reason, forbidden_reason, unknown_user, idempotency_conflict, ...) */
  | { kind: 'refused'; code: string; status: number }
  /** try again later (network, 5xx, 401 token expiry, daily_cap_reached) */
  | { kind: 'retry'; code: string; delaySeconds: number };

export interface LedgerClient {
  readonly mode: 'stub' | 'http';
  earn(req: EarnRequest): Promise<EarnOutcome>;
}

export function createStubLedger(amount: number, effort = 1): LedgerClient {
  return { mode: 'stub', async earn(r) { return { kind: 'stubbed', amount: r.reason === 'upload_effort' ? effort : amount }; } };
}

export interface HttpLedgerOptions {
  url: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}

export function createHttpLedger(opts: HttpLedgerOptions): LedgerClient {
  const f = opts.fetch ?? fetch;
  let cached: { token: string; until: number } | undefined;

  async function accessToken(): Promise<string> {
    if (cached && cached.until > Date.now()) return cached.token;
    const res = await f(opts.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret)}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'ledger:earn ledger:read' }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`token endpoint HTTP ${res.status}`);
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    cached = { token: j.access_token, until: Date.now() + Math.max(30, (j.expires_in ?? 600) - 60) * 1000 };
    return j.access_token;
  }

  return {
    mode: 'http',
    async earn(req) {
      let res: Response;
      try {
        res = await f(`${opts.url.replace(/\/$/, '')}/v1/earn`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}` },
          body: JSON.stringify({
            user_id: req.userId, reason: req.reason, idempotency_key: req.idempotencyKey, reference: req.reference,
            ...(req.message ? { message: req.message } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        return { kind: 'retry', code: `network: ${(err as Error).message}`, delaySeconds: 30 };
      }
      if (res.status === 200 || res.status === 201) {
        const j = (await res.json()) as { txn_id?: string; amount?: number; replayed?: boolean };
        return { kind: 'paid', amount: Number(j.amount ?? 0), txnId: j.txn_id, replayed: Boolean(j.replayed) };
      }
      const p = (await res.json().catch(() => ({}))) as { code?: string };
      const code = p.code ?? `http_${res.status}`;
      if (res.status === 409 && code === 'exempt_role') return { kind: 'exempt' };
      if (res.status === 409 && code === 'daily_cap_reached') return { kind: 'retry', code, delaySeconds: 6 * 3600 };
      if (res.status === 401) { cached = undefined; return { kind: 'retry', code, delaySeconds: 30 }; }
      if (res.status === 429 || res.status >= 500) return { kind: 'retry', code, delaySeconds: 60 };
      return { kind: 'refused', code, status: res.status };
    },
  };
}
