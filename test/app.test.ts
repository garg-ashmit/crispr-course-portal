import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import type { Pool } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createVerifier } from '../src/auth/oidc.js';
import { FakeStore, issuer, testConfig as config } from './helpers.js';

const okPool = { query: async () => ({ rows: [] }) } as unknown as Pool;
const downPool = { query: async () => { throw new Error('down'); } } as unknown as Pool;

let privateKey: CryptoKey;
let verifier: ReturnType<typeof createVerifier>;

async function token(claims: Record<string, unknown>, aud = 'dev-client') {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer).setAudience(aud).setSubject('11111111-1111-4111-8111-111111111111')
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
}

beforeAll(async () => {
  const kp = await generateKeyPair('RS256');
  privateKey = kp.privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
  verifier = createVerifier({ issuer, audience: 'dev-client', keys: createLocalJWKSet({ keys: [jwk] }) });
});

describe('web app', () => {
  it('serves healthz, readyz and metrics, and echoes X-Request-Id', async () => {
    const app = await buildApp({ config, pool: okPool, readPool: okPool, verifier, store: new FakeStore() });
    const h = await app.inject({ url: '/healthz', headers: { 'x-request-id': 'abc-123' } });
    expect(h.statusCode).toBe(200);
    expect(h.headers['x-request-id']).toBe('abc-123');
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(200);
    const m = await app.inject({ url: '/metrics' });
    expect(m.body).toContain('http_requests_total');
  });

  it('readyz is 503 when the database is down', async () => {
    const app = await buildApp({ config, pool: downPool, readPool: okPool, verifier, store: new FakeStore() });
    const r = await app.inject({ url: '/readyz' });
    expect(r.statusCode).toBe(503);
    expect(r.json().checks.database).toBe('down');
  });

  it('rejects missing and bad tokens with problem+json', async () => {
    const app = await buildApp({ config, pool: okPool, readPool: okPool, verifier, store: new FakeStore() });
    const none = await app.inject({ url: '/v1/me' });
    expect(none.statusCode).toBe(401);
    expect(none.headers['content-type']).toContain('application/problem+json');
    const wrongAud = await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${await token({}, 'other')}` } });
    expect(wrongAud.statusCode).toBe(401);
  });

  it('accepts a valid token and returns the caller', async () => {
    const app = await buildApp({ config, pool: okPool, readPool: okPool, verifier, store: new FakeStore() });
    const t = await token({ email: 'a@students.example.org', roles: ['student'] });
    const r = await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${t}` } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ email: 'a@students.example.org', roles: ['student'] });
  });
});
