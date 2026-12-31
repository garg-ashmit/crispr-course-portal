import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { HttpProblem } from '../problem.js';

export interface Caller {
  sub: string;
  email?: string;
  roles: string[];
  /** true when the token proves a second factor (needed for moderation routes) */
  mfa: boolean;
  /** service tokens: which app, and what it may do */
  clientId?: string;
  scopes?: string[];
}

/** The only proof of a second factor. */
export const MFA_ACR = 'urn:crisper:mfa';

export interface Verifier {
  verify(authorizationHeader: string | undefined): Promise<Caller>;
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

const rebase = (url: string, origin: string) => { const u = new URL(url); return new URL(u.pathname + u.search, origin).toString(); };

/**
 * Reads the issuer's discovery document. The issuer is the address the BROWSER uses (http://localhost:18080 for Crispr One's dev copy),
 * which a container cannot reach. backchannelUrl (OIDC_BACKCHANNEL_URL) is where this server reaches the same issuer: the document,
 * the token endpoint and the keys are fetched there, while the browser is always sent to the issuer. Crispr One builds the URLs in the
 * document from the Host header, so both sets are rebased. The issuer in the document and in every token must still match exactly.
 */
export async function discover(issuer: string, backchannelUrl?: string, f: typeof fetch = fetch): Promise<Discovery> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await f(backchannelUrl ? rebase(url, backchannelUrl) : url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`discovery failed: HTTP ${res.status}`);
  const d = (await res.json()) as Discovery;
  if (d.issuer !== issuer || !d.jwks_uri) throw new Error('discovery document does not match the configured issuer');
  if (!backchannelUrl) return d;
  return {
    ...d,
    authorization_endpoint: rebase(d.authorization_endpoint, issuer),
    ...(d.end_session_endpoint ? { end_session_endpoint: rebase(d.end_session_endpoint, issuer) } : {}),
    token_endpoint: rebase(d.token_endpoint, backchannelUrl),
    jwks_uri: rebase(d.jwks_uri, backchannelUrl),
  };
}

/** Signing keys found through discovery. Looked up on first use and retried after a failure. */
export function discoveredKeys(issuer: string, backchannelUrl?: string): JWTVerifyGetKey {
  let jwks: JWTVerifyGetKey | undefined;
  return async (header, token) => {
    jwks ??= createRemoteJWKSet(new URL((await discover(issuer, backchannelUrl)).jwks_uri));
    return jwks(header, token);
  };
}

export function createVerifier(opts: { issuer: string; backchannelUrl?: string; audience?: string; keys?: JWTVerifyGetKey }): Verifier {
  const keys = opts.keys ?? discoveredKeys(opts.issuer, opts.backchannelUrl);
  return {
    async verify(header) {
      const m = /^Bearer (.+)$/.exec(header ?? '');
      if (!m) throw new HttpProblem(401, 'unauthenticated', 'Authentication required');
      try {
        const { payload } = await jwtVerify(m[1]!, keys, { issuer: opts.issuer, audience: opts.audience });
        if (typeof payload.sub !== 'string') throw new Error('no sub');
        const roles = Array.isArray(payload.roles) ? payload.roles.filter((r): r is string => typeof r === 'string') : [];
        return {
          sub: payload.sub,
          email: typeof payload.email === 'string' ? payload.email : undefined,
          roles,
          mfa: payload.acr === MFA_ACR,
          ...(typeof payload.client_id === 'string' ? { clientId: payload.client_id } : {}),
          ...(typeof payload.scope === 'string' ? { scopes: payload.scope.split(' ') } : {}),
        };
      } catch (err) {
        if (err instanceof HttpProblem) throw err;
        throw new HttpProblem(401, 'invalid_token', 'Invalid or expired token');
      }
    },
  };
}

export function requireRole(p: Caller, role: string, opts: { mfa?: boolean } = {}): void {
  if (!p.roles.includes(role)) throw new HttpProblem(403, 'forbidden', 'Not allowed');
  if (opts.mfa && !p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');
}
