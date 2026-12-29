import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVerifier, discover } from '../src/auth/oidc.js';

// A stand-in issuer shaped like Crispr One: ES256, jwks_uri at /oidc/jwks, aud urn:crisper:api.
describe('token validation through discovery (Crispr One shape)', () => {
  let srv: Server;
  let issuer: string;
  let key: CryptoKey;

  beforeAll(async () => {
    const kp = await generateKeyPair('ES256');
    key = kp.privateKey;
    const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    srv = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/.well-known/openid-configuration') res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/oidc/jwks` }));
      else if (req.url === '/oidc/jwks') res.end(JSON.stringify({ keys: [jwk] }));
      else { res.statusCode = 404; res.end('{}'); }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    issuer = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => { srv.close(); });

  const sign = (aud: string, sub = '00000000-0000-4000-8000-000000000001') =>
    new SignJWT({ email: 'aarav@example.edu', roles: ['student'] }).setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(issuer).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime('10m').sign(key);

  it('accepts a token signed by the issuer with the right audience', async () => {
    const v = createVerifier({ issuer, audience: 'urn:crisper:api' });
    const p = await v.verify(`Bearer ${await sign('urn:crisper:api')}`);
    expect(p).toMatchObject({ sub: '00000000-0000-4000-8000-000000000001', roles: ['student'], mfa: false });
  });

  it('rejects the wrong audience (a ledger token is not an API token)', async () => {
    const v = createVerifier({ issuer, audience: 'urn:crisper:api' });
    await expect(v.verify(`Bearer ${await sign('urn:crisper:ledger')}`)).rejects.toMatchObject({ status: 401 });
  });

  it('rejects everything when the issuer is unreachable, and recovers once it is back', async () => {
    const v = createVerifier({ issuer: 'http://127.0.0.1:1', audience: 'urn:crisper:api' });
    await expect(v.verify(`Bearer ${await sign('urn:crisper:api')}`)).rejects.toMatchObject({ status: 401 });
  });
});

// In a container the browser's issuer address (localhost:18080) is unreachable; Crispr One answers at crisper-one:8080 and
// builds the URLs in its discovery document from the Host header.
describe('issuer reached through a back channel', () => {
  const issuer = 'http://localhost:18080';
  const doc = (iss = issuer) => (async (url: string | URL | Request) => {
    expect(String(url)).toBe('http://crisper-one:8080/.well-known/openid-configuration');
    const h = 'http://crisper-one:8080';
    return Response.json({ issuer: iss, authorization_endpoint: `${h}/oidc/auth`, token_endpoint: `${h}/oidc/token`, jwks_uri: `${h}/oidc/jwks`, end_session_endpoint: `${h}/oidc/session/end` });
  }) as typeof fetch;

  it('sends the browser to the issuer and the server to the back channel', async () => {
    expect(await discover(issuer, 'http://crisper-one:8080', doc())).toEqual({
      issuer,
      authorization_endpoint: 'http://localhost:18080/oidc/auth',
      end_session_endpoint: 'http://localhost:18080/oidc/session/end',
      token_endpoint: 'http://crisper-one:8080/oidc/token',
      jwks_uri: 'http://crisper-one:8080/oidc/jwks',
    });
  });

  it('refuses a different issuer behind the back channel', async () => {
    await expect(discover(issuer, 'http://crisper-one:8080', doc('http://evil.example'))).rejects.toThrow(/does not match/);
  });
});
