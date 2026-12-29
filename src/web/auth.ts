import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Pool } from 'pg';
import { MFA_ACR, discover, type Discovery } from '../auth/oidc.js';
import type { User } from '../content/service.js';
import { UUID_RE } from '../content/service.js';
import { HttpProblem } from '../problem.js';

/**
 * Browser sign-in: OIDC authorization code flow with PKCE (S256) against OIDC_ISSUER (Crispr One, or the stand-in mock-oidc).
 * Login state and sessions live in Postgres (this app keeps nothing in memory). The access token is verified with the issuer's JWKS and its
 * roles claim is used; the ID token (aud = client id, nonce) supplies acr/amr (second factor) and the display name.
 */
export interface SignIn { user: User; idToken: string; refreshToken?: string; accessToken?: string; accessExpires?: Date }

export interface OidcClient {
  discovery(): Promise<Discovery>;
  /** returns the URL to send the browser to, and the state to bind to the browser with a cookie */
  start(returnTo: string): Promise<{ url: string; state: string }>;
  finish(state: string, code: string): Promise<SignIn & { returnTo: string }>;
  /** asks again who this person is; undefined = the login server refuses (blocked, deleted, signed out everywhere). Throws when it cannot be reached. */
  refresh(refreshToken: string): Promise<SignIn | undefined>;
}

const b64url = (b: Buffer) => b.toString('base64url');

export function createOidcClient(opts: {
  issuer: string; backchannelUrl?: string; clientId: string; clientSecret?: string; redirectUri: string; audience?: string; pool: Pool;
  fetch?: typeof fetch; keys?: JWTVerifyGetKey;
}): OidcClient {
  const f = opts.fetch ?? fetch;
  let disc: Discovery | undefined;
  let keys: JWTVerifyGetKey | undefined = opts.keys;

  async function discovery(): Promise<Discovery> {
    if (disc) return disc;
    const d = await discover(opts.issuer, opts.backchannelUrl, f);
    disc = d;
    keys ??= createRemoteJWKSet(new URL(d.jwks_uri));
    return d;
  }

  const post = (d: Discovery, body: URLSearchParams) => {
    if (opts.clientSecret) body.set('client_secret', opts.clientSecret);
    return f(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(10_000) });
  };
  /** checks both tokens and reads the person from them */
  async function read(res: Response): Promise<SignIn & { nonce: unknown }> {
    const t = (await res.json()) as { access_token?: string; id_token?: string; refresh_token?: string };
    if (!t.access_token || !t.id_token) throw new HttpProblem(502, 'token_exchange_failed', 'Sign-in returned no tokens');
    let idc, atc;
    try {
      idc = (await jwtVerify(t.id_token, keys!, { issuer: opts.issuer, audience: opts.clientId })).payload;
      atc = (await jwtVerify(t.access_token, keys!, { issuer: opts.issuer, audience: opts.audience })).payload;
    } catch {
      throw new HttpProblem(401, 'invalid_token', 'Sign-in tokens did not validate');
    }
    if (typeof atc.sub !== 'string' || atc.sub !== idc.sub) throw new HttpProblem(401, 'invalid_token', 'Token subjects differ');
    if (!UUID_RE.test(atc.sub)) {
      throw new HttpProblem(403, 'invalid_subject', 'Your account id is not a Crispr One user id',
        'With the stand-in login, use a UUID as the username (see the sign-in page).');
    }
    const roles = Array.isArray(atc.roles) ? atc.roles.filter((x): x is string => typeof x === 'string')
      : Array.isArray(idc.roles) ? idc.roles.filter((x): x is string => typeof x === 'string') : [];
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    return {
      user: { sub: atc.sub, roles, email: str(atc.email) ?? str(idc.email), name: str(idc.name), mfa: idc.acr === MFA_ACR },
      idToken: t.id_token, refreshToken: t.refresh_token, accessToken: t.access_token, accessExpires: atc.exp ? new Date(atc.exp * 1000) : undefined, nonce: idc.nonce,
    };
  }

  return {
    discovery,
    async start(returnTo) {
      const d = await discovery();
      const state = b64url(randomBytes(24));
      const verifier = b64url(randomBytes(48));
      const nonce = b64url(randomBytes(16));
      const challenge = b64url(createHash('sha256').update(verifier).digest());
      await opts.pool.query(`DELETE FROM ops.login_states WHERE created_at < now() - interval '10 minutes'`);
      await opts.pool.query(`INSERT INTO ops.login_states (state, code_verifier, nonce, return_to) VALUES ($1,$2,$3,$4)`,
        [state, verifier, nonce, safeReturn(returnTo)]);
      const u = new URL(d.authorization_endpoint);
      u.search = new URLSearchParams({
        response_type: 'code', client_id: opts.clientId, redirect_uri: opts.redirectUri, scope: 'openid profile email roles offline_access', prompt: 'consent',
        state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
      }).toString();
      return { url: u.toString(), state };
    },
    async finish(state, code) {
      const d = await discovery();
      const r = await opts.pool.query<{ code_verifier: string; nonce: string; return_to: string }>(
        `DELETE FROM ops.login_states WHERE state = $1 AND created_at > now() - interval '10 minutes'
         RETURNING code_verifier, nonce, return_to`, [state]);
      const st = r.rows[0];
      if (!st) throw new HttpProblem(400, 'login_expired', 'This sign-in link expired. Please sign in again.');
      const res = await post(d, new URLSearchParams({
        grant_type: 'authorization_code', code, redirect_uri: opts.redirectUri, client_id: opts.clientId, code_verifier: st.code_verifier,
      }));
      if (!res.ok) throw new HttpProblem(502, 'token_exchange_failed', 'Sign-in failed at the identity provider');
      const { nonce, ...who } = await read(res);
      if (nonce !== st.nonce) throw new HttpProblem(401, 'invalid_token', 'Sign-in nonce mismatch');
      return { ...who, returnTo: st.return_to };
    },
    async refresh(refreshToken) {
      const d = await discovery();
      const res = await post(d, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: opts.clientId }));
      if (res.status === 400 || res.status === 401) return undefined;
      if (!res.ok) throw new Error(`token endpoint HTTP ${res.status}`);
      const { nonce: _nonce, ...who } = await read(res);
      return who;
    },
  };
}

/** only local paths, so the login cannot be turned into an open redirect */
export function safeReturn(p: string | undefined): string {
  return p && /^\/(?![/\\])[\x21-\x7e]*$/.test(p) ? p : '/';
}

/** Over https the __Host- prefix is used: then no other site below the same domain can set or replace these cookies. */
export const cookieName = (name: 'cp_session' | 'cp_login', secure: boolean): string => (secure ? `__Host-${name}` : name);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** The key comes from the cookie, which only the browser has; the database keeps the hash of the cookie. */
const keyOf = (id: string) => Buffer.from(hkdfSync('sha256', id, '', 'content-portal refresh token', 32));
export function seal(id: string, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyOf(id), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
export function unseal(id: string, sealed: string): string {
  const b = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', keyOf(id), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export interface Session extends User {
  csrf: string;
  idToken: string | null;
  /** only while it is valid (10 minutes after signing in or after a check with Crispr One) */
  accessToken?: string;
}

export async function createSession(pool: Pool, s: SignIn, ttlSeconds: number): Promise<string> {
  const id = b64url(randomBytes(32));
  await pool.query(
    `INSERT INTO ops.web_sessions (id_hash, sub, email, name, roles, mfa, csrf, id_token, refresh_token, access_token, access_expires, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(secs => $12))`,
    [hash(id), s.user.sub, s.user.email ?? null, s.user.name ?? null, s.user.roles, s.user.mfa, b64url(randomBytes(24)), s.idToken,
      s.refreshToken ? seal(id, s.refreshToken) : null, s.accessToken ? seal(id, s.accessToken) : null, s.accessExpires ?? null, ttlSeconds]);
  // housekeeping
  await pool.query(`DELETE FROM ops.web_sessions WHERE expires_at < now() - interval '1 day'`);
  return id;
}

interface SessionRow { sub: string; email: string | null; name: string | null; roles: string[]; mfa: boolean; csrf: string; id_token: string | null; access_token: string | null; due: boolean; stale: boolean }

/**
 * The session behind a cookie. Once it is older than `recheckSeconds` Crispr One is asked again: roles and second factor are taken over, and a
 * refusal ends the session. When Crispr One cannot be reached people go on reading, but moderator rights stop after twice that time.
 */
export async function loadSession(
  pool: Pool, id: string | undefined, again: { oidc: Pick<OidcClient, 'refresh'>; recheckSeconds: number; onError(err: unknown): void },
): Promise<Session | undefined> {
  if (!id || id.length > 100) return undefined;
  const get = async () => (await pool.query<SessionRow>(
    `SELECT sub, email, name, roles, mfa, csrf, id_token, CASE WHEN access_expires > now() + interval '5 seconds' THEN access_token END AS access_token, checked_at < now() - make_interval(secs => $2) AS due, confirmed_at < now() - make_interval(secs => $2 * 2) AS stale
       FROM ops.web_sessions WHERE id_hash = $1 AND expires_at > now()`, [hash(id), again.recheckSeconds])).rows[0];
  let s = await get();
  if (s?.due) { await recheck(pool, id, again); s = await get(); }
  if (!s) return undefined;
  return { sub: s.sub, email: s.email ?? undefined, name: s.name ?? undefined, roles: s.roles, mfa: s.mfa && !s.stale, csrf: s.csrf, idToken: s.id_token, accessToken: s.access_token ? unseal(id, s.access_token) : undefined };
}

async function recheck(pool: Pool, id: string, again: Parameters<typeof loadSession>[2]): Promise<void> {
  // A refresh token works once, so exactly one request may use it, also with two copies of this app. The others go on with what is known.
  const mine = await pool.query<{ refresh_token: string | null }>(
    `UPDATE ops.web_sessions SET checked_at = now() WHERE id_hash = $1 AND checked_at < now() - make_interval(secs => $2) RETURNING refresh_token`, [hash(id), again.recheckSeconds]);
  const row = mine.rows[0];
  if (!row) return;
  let who: SignIn | undefined;
  try {
    who = row.refresh_token ? await again.oidc.refresh(unseal(id, row.refresh_token)) : undefined;
  } catch (err) {
    again.onError(err);                                                       // not reachable: try again in a minute
    await pool.query(`UPDATE ops.web_sessions SET checked_at = now() - make_interval(secs => $2) + interval '1 minute' WHERE id_hash = $1`, [hash(id), again.recheckSeconds]);
    return;
  }
  if (!who) { await deleteSession(pool, id); return; }
  await pool.query(
    `UPDATE ops.web_sessions SET email = $2, name = $3, roles = $4, mfa = $5, id_token = $6, refresh_token = $7, access_token = $9, access_expires = $10, confirmed_at = now() WHERE id_hash = $1 AND sub = $8`,
    [hash(id), who.user.email ?? null, who.user.name ?? null, who.user.roles, who.user.mfa, who.idToken, who.refreshToken ? seal(id, who.refreshToken) : row.refresh_token, who.user.sub,
      who.accessToken ? seal(id, who.accessToken) : null, who.accessExpires ?? null]);
}

export async function deleteSession(pool: Pool, id: string | undefined): Promise<void> {
  if (id) await pool.query(`DELETE FROM ops.web_sessions WHERE id_hash = $1`, [hash(id)]);
}
