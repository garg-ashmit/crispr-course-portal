import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { cookieName, seal, unseal } from '../src/web/auth.js';

const base = { DATABASE_URL: 'postgres://x', S3_ENDPOINT: 'http://garage:3900', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' };
const real = {
  ...base, APP_ENV: 'setup', PUBLIC_BASE_URL: 'https://library.example', OIDC_ISSUER: 'https://one.example', OIDC_AUDIENCE: 'urn:crisper:api',
  PREP_MODE: 'workers', LEDGER_MODE: 'off', AMQP_URL: 'amqp://content-portal:x@crisper-broker:5672/',
};

describe('settings', () => {
  it('a laptop may use stand-ins', () => {
    const c = loadConfig({ ...base, OIDC_ISSUER: 'http://localhost:18080' });
    expect(c.web.cookieSecure).toBe(false);
    expect(c.web.homeUrl).toBe('http://localhost:18080/');
  });
  it('starts at a real address with safe settings; cookies are secure and Home is Crispr One', () => {
    const c = loadConfig(real);
    expect(c.web.cookieSecure).toBe(true);
    expect(c.web.homeUrl).toBe('https://one.example/');
    expect(c.ledger.mode).toBe('off');
  });
  it.each([
    ['PREP_MODE', 'inline'], ['LEDGER_MODE', 'stub'], ['LEDGER_MODE', ''], ['OIDC_AUDIENCE', ''], ['OIDC_ISSUER', 'http://oidc.localhost:8181/crisper'], ['MODERATION_REQUIRES_MFA', 'false'],
    ['BROWSE_REQUIRES_LOGIN', 'false'], ['AMQP_URL', ''], ['AMQP_URL', 'amqp://crisper:x@rabbitmq:5672/'], ['PUBLIC_BASE_URL', 'http://library.example'],
  ])('refuses to start at a real address with %s=%s', (k, v) => {
    expect(() => loadConfig({ ...real, [k]: v })).toThrow(/refusing to start/);
  });
  it('APP_ENV=production is strict on localhost too, and the message shows no secret', () => {
    expect(() => loadConfig({ ...real, APP_ENV: 'production', PUBLIC_BASE_URL: 'http://localhost:18100' })).toThrow(/https/);
    try { loadConfig({ ...real, AMQP_URL: 'amqp://crisper:hunter2@rabbitmq/' }); } catch (e) { expect(String(e)).not.toContain('hunter2'); }
  });
});

describe('cookies and the stored refresh token', () => {
  it('uses the __Host- prefix over https only', () => {
    expect(cookieName('cp_session', true)).toBe('__Host-cp_session');
    expect(cookieName('cp_session', false)).toBe('cp_session');
  });
  it('can only be read with the cookie', () => {
    const s = seal('cookie-a', 'refresh');
    expect(s).not.toContain('refresh');
    expect(unseal('cookie-a', s)).toBe('refresh');
    expect(() => unseal('cookie-b', s)).toThrow();
  });
});
