// LAPTOP ONLY, never on a server: a sign-in page with three buttons instead of Crispr One. Started by try.sh; the portal refuses this login at any address except http://localhost.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

const PORT = Number(process.env.LOGIN_PORT || 18181), ISSUER = `http://localhost:${PORT}`, PORTAL = process.env.PORTAL || 'http://localhost:18100', MFA = 'urn:crisper:mfa';
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const PEOPLE = {
  student: { sub: id(1), name: 'Asha Student', email: 'st22cse001@students.example.org', roles: ['student'], note: 'uploads and reads' },
  teacher: { sub: id(2), name: 'Tara Teacher', email: 'tara@students.example.org', roles: ['teacher'], note: 'uploads and reads, earns no tokens' },
  moderator: { sub: id(3), name: 'Mohan Moderator', email: 'mohan@students.example.org', roles: ['moderator'], acr: MFA, note: 'approves and rejects, signed in with a second factor' },
};
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(publicKey), kid: 'laptop', alg: 'RS256', use: 'sig' };
const codes = new Map(), refresh = new Map();
const sign = (claims, aud) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'laptop' }).setIssuer(ISSUER).setAudience(aud).setIssuedAt().setExpirationTime('10m').sign(privateKey);
async function tokens(who, nonce) {
  const { note: _, ...p } = PEOPLE[who], again = randomUUID();
  refresh.set(again, who);
  return { token_type: 'Bearer', expires_in: 600, access_token: await sign(p, 'urn:crisper:api'), id_token: await sign({ ...p, ...(nonce ? { nonce } : {}) }, 'content-portal'), refresh_token: again };
}
const page = (body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Test sign-in</title>
<style>body{font:17px system-ui;max-width:460px;margin:12vh auto;padding:0 16px}a.p{display:block;padding:16px;margin:12px 0;border:1px solid #999;border-radius:12px;text-decoration:none;color:inherit}a.p:hover{background:#8882}small{opacity:.7}</style>${body}</html>`;

createServer(async (req, res) => {
  const u = new URL(req.url, ISSUER);
  const json = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  const html = (b) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page(b)); };
  const go = (to) => { res.writeHead(302, { location: to }); res.end(); };
  if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`, end_session_endpoint: `${ISSUER}/signout` });
  if (u.pathname === '/jwks') return json({ keys: [jwk] });
  if (u.pathname === '/v1/inbox/unread-count') return json({ unread: 2 });
  if (u.pathname === '/signout') return go(`${PORTAL}/`);
  if (u.pathname === '/authorize') {
    const q = u.searchParams, who = q.get('as');
    if (q.get('redirect_uri') !== `${PORTAL}/auth/callback`) return json({ error: 'invalid_request' }, 400);
    if (!PEOPLE[who]) return html(`<h1>Who are you today?</h1><p>Test sign-in on this laptop. A real installation uses a real sign-in service.</p>${Object.entries(PEOPLE).map(([k, p]) => {
      const to = new URLSearchParams(q); to.set('as', k);
      return `<a class="p" href="/authorize?${to.toString().replace(/&/g, '&amp;')}"><b>${p.name}</b><br><small>${p.note}</small></a>`;
    }).join('')}<p><small>To be two people at once, open a private window for the second one.</small></p>`);
    const code = randomUUID();
    codes.set(code, { who, nonce: q.get('nonce'), challenge: q.get('code_challenge') });
    return go(`${PORTAL}/auth/callback?${new URLSearchParams({ code, state: q.get('state') ?? '' })}`);
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    let body = ''; for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    if (f.get('grant_type') === 'refresh_token') {
      const who = refresh.get(f.get('refresh_token')); refresh.delete(f.get('refresh_token'));
      return who ? json(await tokens(who)) : json({ error: 'invalid_grant' }, 400);
    }
    const c = codes.get(f.get('code')); codes.delete(f.get('code'));
    if (!c || createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return json({ error: 'invalid_grant' }, 400);
    return json(await tokens(c.who, c.nonce));
  }
  return html(`<h1>Crispr One is not part of this test</h1><p>Home page and inbox are in Crispr One.</p><p><a href="${PORTAL}/">Back to the portal</a></p>`);
}).listen(PORT, '0.0.0.0');
process.on('SIGTERM', () => process.exit(0));
