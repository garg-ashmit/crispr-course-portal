import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from '../config.js';
import {
  UUID_RE, EXAM_TYPES, MATERIAL_TYPES, countDownload, createUpload, countWaiting, displayName, fileName, getUpload, isModerator,
  studentId, isTokenExempt, leaderboard, myUploads, prepareInline, publishType, safeName, validateMeta,
  type UploadRow, type User, type Window,
} from '../content/service.js';
import { PLAN, SEATS, studentOf } from '../catalogue/plan.js';
import { PROGRAMMES, getCourse } from '../catalogue/service.js';
import { toggleVote, votesFor } from '../content/material.js';
import { HttpProblem } from '../problem.js';
import { draftRoutes } from './drafts.js';
import { MODE_COOKIE, libraryRoutes } from './library.js';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { docsPage } from './docs.js';
import { moderationRoutes } from './moderation.js';
import { academicYear } from '../catalogue/service.js';
import type { ObjectStore } from '../storage/object-store.js';
import {
  cookieName, createSession, deleteSession, loadSession, safeReturn, type OidcClient, type Session,
} from './auth.js';
import {
  EXAM_LABEL, FAILURE_TEXT, STATUS_PILL, TYPE_LABEL, fmtBytes, fmtDate, html, page, raw, type PageUser, type Raw,
  asset,
} from './layout.js';

declare module 'fastify' {
  interface FastifyRequest {
    session?: Session;
    waiting: number;
    /** shown inside the moderator portal */
    portal?: boolean;
  }
}

/** The moderator portal shows the review pages under its own address: it asks with the access token of the moderator, from inside (never through the gate). */
const PORTAL_PATHS = /^\/(moderate(?:[/?]|$)|items\/[0-9a-f-]{36}\/thumb(?:\?|$))/;

export interface WebDeps {
  verifier: { verify(header: string | undefined): Promise<{ sub: string; email?: string; roles: string[]; mfa: boolean }> };
  config: Config;
  pool: Pool;
  readPool: Pool;
  store: ObjectStore;
  oidc: OidcClient;
  assetsDir: string;
}

const JS = 'text/javascript; charset=utf-8';
const ASSETS: Record<string, string> = {
  'logo-on-light.png': 'image/png', 'logo-on-dark.png': 'image/png', 'montserrat.woff2': 'font/woff2', 'app.js': JS, 'upload.js': JS, 'upload.css': 'text/css; charset=utf-8', 'moderate.css': 'text/css; charset=utf-8', 'moderate.js': JS, 'pages.js': JS, 'photos.js': JS, 'split.js': JS, 'cuts.js': JS, 'material.js': JS, 'line.js': JS, 'pong.js': JS, 'gpa.js': JS, 'gpa-math.js': JS, 'gpa.css': 'text/css; charset=utf-8', 'viewer.js': JS, 'jszip.min.js': JS, 'docx-preview.min.js': JS, 'pptx-renderer.js': JS, 'language.js': JS, 'pdf.min.mjs': JS, 'pdf.worker.min.mjs': JS,
};

/** browser libraries: the Dockerfile copies them next to the assets, during development they come from the packages */
const VENDOR: Record<string, string> = {
  'pdf.min.mjs': 'pdfjs-dist/build/pdf.min.mjs', 'pdf.worker.min.mjs': 'pdfjs-dist/build/pdf.worker.min.mjs', 'jszip.min.js': 'jszip/dist/jszip.min.js',
  'docx-preview.min.js': 'docx-preview/dist/docx-preview.min.js', 'pptx-renderer.js': '@aiden0z/pptx-renderer/dist/aiden0z-pptx-renderer.browser.es.js',
};
const CSP_BASE = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; font-src 'self'; form-action 'self' ISSUER; frame-src https://www.youtube-nocookie.com; media-src 'self' https:; frame-ancestors 'none'; base-uri 'none'";

/** Scripts are sent compressed: the PDF reader has 1.7 MB, about 0.45 MB compressed. Packed once for each file, then kept in memory. */
const packed = new Map<string, Promise<Buffer>>();
function pack(name: string, body: Buffer, accept: string): { enc: 'br' | 'gzip'; body: Promise<Buffer> } | undefined {
  const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : undefined;
  if (!enc || body.length < 2048) return undefined;
  const key = `${enc}:${name}:${body.length}`;
  let p = packed.get(key);
  if (!p) packed.set(key, p = enc === 'br' ? promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 7, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }) : promisify(gzip)(body));
  return { enc, body: p };
}

export async function webRoutes(app: FastifyInstance, deps: WebDeps): Promise<void> {
  const { config, pool, readPool, store, oidc } = deps;
  // signing in and out leads from one of our forms to the login server; browsers check every step of such a chain
  const CSP = CSP_BASE.replace('ISSUER', new URL(config.oidcIssuer).origin);
  const cookieOpts = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: config.web.cookieSecure };

  const SESSION_COOKIE = cookieName('cp_session', config.web.cookieSecure), STATE_COOKIE = cookieName('cp_login', config.web.cookieSecure);

  await app.register(cookie);
  await app.register(formbody, { bodyLimit: 64 * 1024 });
  await app.register(multipart, { limits: { fileSize: config.web.maxFormUploadBytes, files: 1, fields: 20, fieldSize: 4096 } });

  app.addHook('preHandler', async (req) => {
    const word = req.headers['x-portal-csrf'];
    if (req.headers.authorization && typeof word === 'string' && word.length >= 16 && req.headers['x-forwarded-for'] === undefined && PORTAL_PATHS.test(req.url)) {
      const p = await deps.verifier.verify(req.headers.authorization);
      if (!isModerator(p) || !p.mfa || !UUID_RE.test(p.sub)) throw new HttpProblem(403, 'forbidden', 'Moderators only');
      req.portal = true;
      req.session = { sub: p.sub, email: p.email ?? '', roles: p.roles, mfa: true, csrf: word } as Session;
      req.caller = { sub: p.sub, email: p.email ?? '', roles: p.roles, mfa: true };
      return;
    }
    req.session = await loadSession(pool, req.cookies[SESSION_COOKIE], { oidc, recheckSeconds: config.web.recheckSeconds, onError: (err) => req.log.warn({ err }, 'the login server did not confirm a session') });
    if (req.session) req.caller = { sub: req.session.sub, email: req.session.email, roles: req.session.roles, mfa: req.session.mfa };
  });

  const pageUser = (s: Session | undefined, waiting: number): PageUser | undefined => s && {
    name: displayName(s), roles: s.roles, csrf: s.csrf, moderator: isModerator(s), exempt: isTokenExempt(s.roles, config.ledger.exemptRoles), waiting,
  };
  app.decorateRequest('waiting', 0);
  app.addHook('preHandler', async (req) => { if (req.session && isModerator(req.session)) req.waiting = await countWaiting(readPool, req.session.sub); });
  const send = async (reply: FastifyReply, req: FastifyRequest, title: string, active: string, body: Raw, extra: number | { mode?: 'pyq' | 'material'; wide?: boolean } = 200) => {
    const cookieMode = req.cookies?.[MODE_COOKIE] === 'material' ? 'material' as const : 'pyq' as const;
    const mode = (typeof extra === 'object' && extra.mode) || cookieMode;       // pages that belong to neither side show the last choice
    return reply.status(typeof extra === 'number' ? extra : 200).header('content-security-policy', CSP).header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'same-origin').header('cache-control', 'no-store')
      .type('text/html; charset=utf-8').send(page({ portal: req.portal === true, title, mode, active, wide: typeof extra === 'object' && extra.wide, homeUrl: config.web.homeUrl, staffUrl: config.web.staffUrl, repoUrl: config.web.repoUrl, notice: config.notice, body, user: pageUser(req.session, req.waiting) }));
  };

  // HTML error pages for the web routes (the /v1 API keeps problem+json).
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    let p: HttpProblem;
    if (err instanceof HttpProblem) p = err;
    else if (err.code === 'FST_REQ_FILE_TOO_LARGE') p = new HttpProblem(413, 'file_too_large', 'File too large', `Browser uploads are limited to ${fmtBytes(config.web.maxFormUploadBytes)}.`);
    else if (err.statusCode !== undefined && err.statusCode < 500) p = new HttpProblem(err.statusCode, 'bad_request', 'Bad request', err.message);
    else {
      req.log.error({ err }, 'unhandled error');
      p = new HttpProblem(500, 'internal', 'Something went wrong');
    }
    return send(reply, req, p.title, '', html`<h1>${p.title}</h1>${p.detail ? html`<p class="lead">${p.detail}</p>` : ''}
      <p class="muted">Reference: <code>${req.id}</code></p>
      <p style="display:flex;gap:12px;flex-wrap:wrap">${p.status === 401 ? html`<a class="btn" href="/login">Sign in</a>` : ''}<a class="btn ghost" href="/">Back to the Library</a></p>`, p.status);
  });

  function needUser(req: FastifyRequest): Session {
    if (!req.session) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
    return req.session;
  }
  function csrfOk(req: FastifyRequest, s: Session, token: unknown): void {
    if (typeof token !== 'string' || token !== s.csrf) throw new HttpProblem(403, 'csrf', 'This form expired. Reload the page and try again.');
  }
  /** redirect GET pages to sign-in instead of showing a 401 */
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply, s: Session) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (!req.session) return reply.redirect(`/login?return_to=${encodeURIComponent(req.url)}`);
      return fn(req, reply, req.session);
    };

  // ---------------------------------------------------------------- assets
  app.get('/assets/:file', async (req, reply) => {
    const f = (req.params as { file: string }).file;
    const type = ASSETS[f];
    if (!type) throw new HttpProblem(404, 'not_found', 'Not found');
    // an address with a version never changes its content
    reply.header('cache-control', (req.query as { v?: string }).v ? 'public, max-age=31536000, immutable' : f.endsWith('.js') || f.endsWith('.css') ? 'no-cache' : 'public, max-age=604800').type(type);
    // Mozilla's PDF viewer is copied next to the assets by the Dockerfile; during development it comes from the package
    const body = await readFile(join(deps.assetsDir, f)).catch((err: unknown) => { if (f in VENDOR) return readFile(join('node_modules', VENDOR[f]!)); throw err; });
    const p = /javascript|css/.test(type) ? pack(f, body, req.headers['accept-encoding'] ?? '') : undefined;
    if (!p) return reply.send(body);
    return reply.header('content-encoding', p.enc).header('vary', 'accept-encoding').send(await p.body);
  });

  // schemes and syllabi of the college: not part of this repository (RUNBOOK.txt, YOUR COLLEGE)
  app.get('/official/:file', async (req, reply) => {
    const f = (req.params as { file: string }).file;
    const body = /^[0-9a-f]{32}\.pdf$/.test(f) ? await readFile(join(process.env.OFFICIAL_DIR || join(deps.assetsDir, '../official'), f)).catch(() => undefined) : undefined;
    if (!body) throw new HttpProblem(404, 'not_found', 'Not found');
    return reply.header('cache-control', 'public, max-age=86400').header('x-content-type-options', 'nosniff').type('application/pdf').send(body);
  });

  // decoders the PDF viewer loads for JPEG 2000 and JBIG2 scans
  app.get('/assets/pdfjs/:file', async (req, reply) => {
    const f = (req.params as { file: string }).file;
    if (!/^[a-z0-9_]+\.(wasm|js)$/.test(f)) throw new HttpProblem(404, 'not_found', 'Not found');
    const body = await readFile(join(deps.assetsDir, 'pdfjs', f)).catch(() => readFile(join('node_modules/pdfjs-dist/wasm', f))).catch(() => { throw new HttpProblem(404, 'not_found', 'Not found'); });
    return reply.header('cache-control', 'public, max-age=86400').type(f.endsWith('.js') ? JS : 'application/wasm').send(body);
  });

  // ---------------------------------------------------------------- sign-in (code + PKCE)
  app.get('/login', async (req, reply) => {
    const rt = safeReturn((req.query as { return_to?: string }).return_to);
    if (req.session) return reply.redirect(rt);
    const { url, state } = await oidc.start(rt);
    reply.setCookie(STATE_COOKIE, state, { ...cookieOpts, maxAge: 600 });
    return reply.redirect(url);
  });

  app.get('/auth/callback', async (req, reply) => {
    const q = req.query as { state?: string; code?: string; error?: string };
    if (q.error) throw new HttpProblem(400, 'login_failed', 'Sign-in was cancelled or failed', String(q.error).slice(0, 100));
    if (!q.state || !q.code || q.state !== req.cookies[STATE_COOKIE]) {
      throw new HttpProblem(400, 'login_expired', 'This sign-in link expired. Please sign in again.');
    }
    const { returnTo, ...who } = await oidc.finish(q.state, q.code);
    const id = await createSession(pool, who, config.web.sessionTtlSeconds);
    req.log.info({ sub: who.user.sub }, 'signed in');
    reply.clearCookie(STATE_COOKIE, cookieOpts);
    reply.setCookie(SESSION_COOKIE, id, { ...cookieOpts, maxAge: config.web.sessionTtlSeconds });
    return reply.redirect(returnTo);
  });

  app.post('/logout', async (req, reply) => {
    let out = '/';
    if (req.session) {
      csrfOk(req, req.session, (req.body as { csrf?: string } | undefined)?.csrf);
      await deleteSession(pool, req.cookies[SESSION_COOKIE]);
      // Crispr One has a session of its own: without ending it, the next page would sign the same person in again
      const end = (await oidc.discovery().catch((err: unknown) => { req.log.error({ err }, 'no answer from the login server at sign-out'); return undefined; }))?.end_session_endpoint;
      if (end) out = `${end}?${new URLSearchParams({ ...(req.session.idToken ? { id_token_hint: req.session.idToken } : {}), client_id: config.web.oidcClientId, post_logout_redirect_uri: `${config.web.baseUrl}/` })}`;
    }
    reply.clearCookie(SESSION_COOKIE, cookieOpts);
    return reply.redirect(out, 303);
  });

  // ---------------------------------------------------------------- library: two sides, folders, search, zip
  const browse = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    config.web.browseNeedsLogin ? guard((req, reply) => fn(req, reply)) : async (req: FastifyRequest, reply: FastifyReply) => fn(req, reply);
  libraryRoutes(app, { oidcIssuer: config.oidcIssuer, pool, readPool, store, send, guard, browse, csrfOk });

  app.get('/items/:id/thumb', browse(async (req, reply) => {
    const u = await getUpload(readPool, (req.params as { id: string }).id);
    if (!u || u.status !== 'approved' || !u.thumbnail_key) throw new HttpProblem(404, 'not_found', 'Not found');
    const o = await store.getObject(u.bucket, u.thumbnail_key);
    return reply.header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=86400').type('image/png').send(o.body);
  }));

  app.get('/items/:id', browse(async (req, reply) => {
    const u = await getUpload(pool, (req.params as { id: string }).id);
    if (u?.status === 'replaced' && u.replaced_by) return reply.redirect(`/items/${u.replaced_by}`);
    if (!u || u.status !== 'approved') throw new HttpProblem(404, 'not_found', 'Not found', 'This item does not exist or is not published.');
    const votes = u.type === 'pyq' ? undefined : await votesFor(pool, u.id, req.session?.sub);
    const type = publishType(u);
    const kind = type === 'application/pdf' ? 'pdf' : type.startsWith('image/') ? 'image' : /wordprocessingml/.test(type) ? 'word' : /presentationml/.test(type) ? 'slides' : '';
    return send(reply, req, u.title, 'browse', html`
      <div class="folderhead"><div><a href="/${u.type === 'pyq' ? 'pyq' : 'material'}/c/${u.course}" class="muted">Back to ${u.course}</a><h1>${u.title}</h1></div>
        <div class="acts">${votes && req.session && req.session.sub !== u.user_id ? html`<form method="post" action="/items/${u.id}/vote" data-soft style="margin:0"><input type="hidden" name="csrf" value="${req.session.csrf}"><button class="btn ghost" type="submit" aria-pressed="${votes.mine}">${votes.mine ? '✓ You find it helpful' : 'Helpful'}</button></form>` : ''}
          ${req.session ? html`<a class="btn dark" href="/items/${u.id}/download">Download (${fmtBytes(Number(u.size_bytes ?? 0))})</a>` : html`<a class="btn dark" href="/login?return_to=${encodeURIComponent(`/items/${u.id}`)}">Sign in to read</a>`}</div></div>
      <div class="meta"><span class="pill">${u.course}</span><span class="pill grey">Semester ${u.semester}</span><span class="pill grey">${academicYear(u.year)}</span>
        <span class="pill grey">${TYPE_LABEL[u.type] ?? u.type}</span>${u.exam_type ? html`<span class="pill grey">${EXAM_LABEL[u.exam_type] ?? ''}</span>` : ''}${u.module ? html`<span class="pill grey">Module ${u.module}</span>` : ''}</div>
      ${req.session && kind ? html`<div id="viewer" data-kind="${kind}" data-src="/items/${u.id}/view" data-pages="${u.pages ?? 1}" data-title="${u.title}">${u.thumbnail_key ? html`<img class="first" src="/items/${u.id}/thumb" alt="">` : html`<p class="muted">Opening the file...</p>`}</div>${kind === 'pdf' ? raw('<link rel="modulepreload" href="/assets/pdf.min.mjs"><link rel="modulepreload" href="/assets/pdf.worker.min.mjs">') : ''}` : ''}
      <p class="muted" style="margin:0">Uploaded by ${u.uploader_name ?? 'a student'} · published ${fmtDate(u.decided_at)} · ${u.download_count} downloads${votes ? html` · <b>${votes.n} ${votes.n === 1 ? 'person finds' : 'people find'} this helpful</b>` : ''}</p>`, { mode: u.type === 'pyq' ? 'pyq' : 'material' });
  }));

  // the same file as the download, for the viewer on the page; not counted as a download
  app.get('/items/:id/view', guard(async (req, reply) => {
    const u = await getUpload(pool, (req.params as { id: string }).id);
    if (!u || u.status !== 'approved' || !u.published_key) throw new HttpProblem(404, 'not_found', 'Not found');
    return streamFile(reply, u.published_bucket!, u.published_key, u, 'inline');
  }));

  app.get('/docs', async (req, reply) => send(reply, req, 'Documentation', 'docs', docsPage({ repoUrl: config.web.repoUrl, helpUrl: new URL('/help', config.web.homeUrl).toString() })));

  app.get('/gpa', guard(async (req, reply, s) => {
    const titles = Object.fromEntries((await readPool.query<{ code: string; title: string }>(`SELECT code, title FROM catalogue.courses`)).rows.map((r) => [r.code, r.title]));
    const plan = Object.fromEntries(Object.entries(PLAN).map(([p, sems]) => [p, sems.map((l) => l.map((c) => ({ ...c, title: c.title || titles[c.code] || c.code })))]));
    const data = { plan, programmes: PROGRAMMES, seats: SEATS, me: studentOf(studentId(s) ?? '', new Date()) ?? null };
    return send(reply, req, 'GPA calculator', 'gpa', html`<link rel="stylesheet" href="${asset('gpa.css')}"><div class="hero"><h1>GPA calculator</h1><p class="lead">Try grades, find out what you need, and see how far you can still get. Nothing you enter here leaves this device.</p></div>
      <div id="gpa"><p class="muted">Opening the calculator... If nothing appears, press Ctrl + Shift + R.</p></div><script type="application/json" id="gpa-data">${raw(JSON.stringify(data).replace(/</g, '\\u003c'))}</script>`, {});
  }));

  app.post('/items/:id/vote', guard(async (req, reply, s) => {
    csrfOk(req, s, (req.body as { csrf?: unknown } | null)?.csrf);
    const { id } = req.params as { id: string };
    await toggleVote(pool, s, id);
    return reply.redirect(`/items/${id}`, 303);
  }));

  async function streamFile(reply: FastifyReply, bucket: string, key: string, u: UploadRow, disposition: 'attachment' | 'inline') {
    // the viewer asks for pieces, so the first page of a big scan is there long before the whole file is
    const want = disposition === 'inline' ? /^bytes=\d+-\d*$/.exec(reply.request.headers.range ?? '')?.[0] : undefined;
    const obj = await store.getObject(bucket, key, want).catch((err: { name?: string }) => { if (err.name === 'InvalidRange') throw new HttpProblem(416, 'invalid_range', 'No such part of the file'); throw err; });
    if (disposition === 'inline') reply.header('accept-ranges', 'bytes');
    if (want && obj.range) reply.status(206).header('content-range', obj.range);
    // The original keeps its own name and type; everything we made ourselves has ours.
    const own = key !== u.object_key || bucket === u.published_bucket;
    const type = own ? publishType(u) : u.content_type ?? 'application/octet-stream';
    const name = own ? fileName(u) : safeName(u.original_name ?? 'file');
    reply.header('content-disposition', `${disposition}; filename="${name}"`)
      .header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store')
      .header('content-length', String(obj.size)).type(type);
    if (type !== 'application/pdf') reply.header('content-security-policy', 'sandbox');   // Chrome refuses to show a sandboxed PDF
    return reply.send(obj.body);
  }

  app.get('/items/:id/download', guard(async (req, reply) => {
    const u = await getUpload(pool, (req.params as { id: string }).id);
    if (!u || u.status !== 'approved' || !u.published_key) throw new HttpProblem(404, 'not_found', 'Not found');
    await countDownload(pool, u.id);
    return streamFile(reply, u.published_bucket!, u.published_key, u, 'attachment');
  }));

  // ---------------------------------------------------------------- upload
  draftRoutes(app, { config, pool, readPool, store, streamFile });

  const uploadForm = (s: Session, err?: string, v: Record<string, string> = {}) => { const pyq = v.side !== 'material'; return html`
    <div style="display:flex;flex-direction:column;gap:8px"><h1>${pyq ? 'Upload a question paper' : 'Upload course material'}</h1>
      <p class="lead">A moderator checks it before it is published.
      ${isTokenExempt(s.roles, config.ledger.exemptRoles) ? '' : 'You earn tokens when it is approved.'}</p></div>
    ${err ? html`<div class="notice err">${err}</div>` : ''}
    <form class="stack card" method="post" action="/upload" enctype="multipart/form-data">
      <input type="hidden" name="csrf" value="${s.csrf}"><input type="hidden" name="side" value="${pyq ? 'pyq' : 'material'}">
      <label>Title<input name="title" required minlength="3" maxlength="200" value="${v.title ?? ''}" placeholder="e.g. Operating Systems end sem 2025"></label>
      <div class="row">
        <label>Course code<input name="course" required maxlength="50" value="${v.course ?? ''}" placeholder="e.g. CS301"></label>
        <label>Semester<select name="semester" required>${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => html`<option ${v.semester === String(n) ? raw('selected') : ''}>${n}</option>`)}</select></label>
        <label>Academic year starts in<input name="year" type="number" required min="1990" max="2100" value="${v.year ?? String(new Date().getUTCFullYear())}"></label>
      </div>
      <div class="row">
        ${pyq ? html`<input type="hidden" name="type" value="pyq"><label>Exam<select name="exam_type" required>${EXAM_TYPES.map((t) => html`<option value="${t}" ${v.exam_type === t ? raw('selected') : ''}>${EXAM_LABEL[t]}</option>`)}</select></label>`
          : html`<label>Kind<select name="type">${MATERIAL_TYPES.map((t) => html`<option value="${t}" ${v.type === t ? raw('selected') : ''}>${TYPE_LABEL[t]}</option>`)}</select></label>`}
      </div>
      <div class="row">
        <label>Name in the footer (optional)<input name="footer_author" maxlength="60" value="${v.footer_author ?? displayName(s)}"></label>
        <label>Quote in the footer (optional)<input name="footer_quote" maxlength="200" value="${v.footer_quote ?? ''}" placeholder="e.g. Stay curious"></label>
      </div>
      <p class="muted" style="margin:0">PDFs are rebuilt on clean A4 pages with your quote and name in a thin strip at the bottom of every page. Leave both empty for no text.</p>
      <label>File (PDF, PNG, JPEG, DOCX or PPTX, up to ${fmtBytes(config.web.maxFormUploadBytes)})<input type="file" name="file" required accept=".pdf,.png,.jpg,.jpeg,.docx,.pptx"></label>
      <div><button class="btn" type="submit">Upload</button></div>
    </form>`; };

  app.get('/upload', guard(async (req, reply, s) => {
    const q = req.query as { side?: string; course?: string };
    const side = q.side === 'material' ? 'material' : 'pyq';
    return send(reply, req, 'Upload', 'upload', html`<div id="open-upload" data-side="${side}" data-course="${String(q.course ?? '').slice(0, 20)}"></div>
      <div class="hero"><h1>${side === 'pyq' ? 'Upload question papers' : 'Upload course material'}</h1><p class="lead">The upload window opens on this page.</p></div>
      <noscript>${uploadForm(s, undefined, { side, course: String(q.course ?? '').slice(0, 50) })}</noscript>`);
  }));

  app.post('/upload', async (req, reply) => {
    const s = needUser(req);
    if (!req.isMultipart()) throw new HttpProblem(415, 'bad_request', 'Expected a form upload');
    const fields: Record<string, string> = {};
    let file: Buffer | undefined;
    let filename = '';
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (fields.csrf !== s.csrf) { await part.toBuffer().catch(() => undefined); continue; } // csrf must precede the file
        file = await part.toBuffer();
        filename = part.filename;
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
    csrfOk(req, s, fields.csrf);
    let out;
    try {
      if (!file || !file.length) throw new HttpProblem(400, 'empty_file', 'Please choose a file');
      const meta = validateMeta({ ...fields, filename });
      if (!await getCourse(pool, meta.course)) throw new HttpProblem(400, 'unknown_course', 'Please check the course', 'This code is not in our list of courses.');
      out = await createUpload({ config, pool, store }, s, meta, file);
    } catch (err) {
      if (err instanceof HttpProblem && err.status < 500) {
        return send(reply, req, 'Upload', 'upload', uploadForm(s, `${err.title}. ${err.detail ?? ''}`, fields), err.status);
      }
      throw err;
    }
    if (config.prepMode === 'inline') await prepareInline(pool, out.id, out.contentType, out.sha256);
    req.log.info({ sub: s.sub, upload_id: out.id }, 'upload received');
    return reply.redirect(`/my?uploaded=${out.id}`, 303);
  });

  app.get('/my', guard(async (req, reply, s) => {
    const rows = await myUploads(pool, s.sub);
    const exempt = isTokenExempt(s.roles, config.ledger.exemptRoles);
    const just = (req.query as { uploaded?: string }).uploaded;
    const tokenCell = (r: (typeof rows)[number]) => {
      if (exempt) return '';
      if (r.status !== 'approved' && r.status !== 'replaced' && !r.effort) return html`<span class="muted">-</span>`;
      switch (r.ledger_state) {
        case 'done': return html`<span class="pill">+${r.ledger_amount} tokens</span>`;
        case 'stubbed': return html`<span class="pill warn" title="LEDGER_MODE=stub: recorded here, not yet paid by the ledger">would earn ${r.ledger_amount}</span>`;
        case 'pending': return html`<span class="pill info">${config.ledger.mode === 'off' ? 'paid later' : r.effort ? 'paid within a day' : 'paying...'}</span>`;
        case 'exempt': return html`<span class="pill grey">not eligible</span>`;
        case 'failed': return html`<span class="pill bad">ledger refused</span>`;
        default: return html`<span class="muted">-</span>`;
      }
    };
    const total = rows.reduce((a, r) => a + (r.ledger_state === 'done' || r.ledger_state === 'stubbed' ? r.ledger_amount ?? 0 : 0), 0);
    return send(reply, req, 'My uploads', 'my', html`
      <div style="display:flex;flex-direction:column;gap:8px"><h1>My uploads</h1>
        <p class="lead">Status of everything you uploaded. Rejections show the moderator's reason.</p></div>
      ${just ? html`<div class="notice ok">Thanks! Your file was received. ${config.prepMode === 'workers' ? 'It is being checked now and then goes to a moderator.' : 'It is waiting for a moderator.'}</div>` : ''}
      ${exempt ? '' : html`<div class="soft" style="display:flex;flex-wrap:wrap;gap:8px 24px;align-items:baseline">
        <span style="font-size:40px;font-weight:800;color:#4A4A4A">${total}</span><span class="muted">tokens from approved uploads${config.ledger.mode === 'stub' ? ' (stub ledger: recorded here, paid once the ledger is connected)' : config.ledger.mode === 'off' ? ' (tokens for new uploads are paid later, when the token system is switched on)' : ''}</span></div>`}
      ${rows.length ? html`<div class="card scroll"><table><thead><tr><th>Title</th><th>Course</th><th>Uploaded</th><th>Status</th>${exempt ? '' : raw('<th>Tokens</th>')}</tr></thead><tbody>
        ${rows.map((r) => { const [label, cls] = STATUS_PILL[r.effort ? 'effort' : r.status] ?? [r.status, 'grey']; return html`<tr>
          <td>${r.status === 'approved' ? html`<a href="/items/${r.id}">${r.title}</a>` : r.title}<div class="muted">${r.original_name}</div></td>
          <td>${r.course} · S${r.semester} · ${r.year}</td><td>${fmtDate(r.created_at)}</td>
          <td><span class="pill ${cls}">${label}</span>${r.rejection_reason ? html`<div class="muted" style="margin-top:6px">${r.effort ? '' : 'Reason: '}${r.rejection_reason}</div>` : ''}
            ${r.failure_reason ? html`<div class="muted" style="margin-top:6px">${FAILURE_TEXT[r.failure_reason] ?? 'The file could not be processed.'}</div>` : ''}</td>
          ${exempt ? '' : html`<td>${tokenCell(r)}</td>`}</tr>`; })}
      </tbody></table></div>` : html`<div class="soft muted">You have not uploaded anything yet. <a href="/upload">Upload a paper</a>.</div>`}`);
  }));

  // ---------------------------------------------------------------- moderation (role moderator/admin + second factor)
  moderationRoutes(app, { config, pool, store, send, guard, csrfOk, streamFile });

  // ---------------------------------------------------------------- leaderboard
  app.get('/leaderboard', async (req, reply) => {
    const w = (req.query as { window?: string }).window;
    const window: Window = w === 'week' || w === 'month' ? w : 'all';
    const rows = await leaderboard(readPool, window, 50);
    const me = req.session?.sub;
    const tab = (k: Window, label: string) => html`<a href="/leaderboard?window=${k}" class="${window === k ? 'on' : ''}">${label}</a>`;
    return send(reply, req, 'Leaderboard', 'leaderboard', html`
      <div style="display:flex;flex-direction:column;gap:8px"><h1>Leaderboard</h1>
        <p class="lead">Contributors ranked by tokens earned from approved uploads.${config.ledger.mode === 'stub' ? ' The ledger is not connected yet: amounts are what each upload would earn.' : ''}</p></div>
      <nav class="tabs">${tab('week', 'This week')}${tab('month', 'This month')}${tab('all', 'All time')}</nav>
      ${rows.length ? html`<div class="card scroll"><table><thead><tr><th>#</th><th>Contributor</th><th>Approved uploads</th><th>Tokens</th></tr></thead><tbody>
        ${rows.map((r, i) => html`<tr ${r.user_id === me ? raw('style="background:#ECF2F1"') : ''}><td><b>${i + 1}</b></td><td>${r.name ?? 'a student'}${r.user_id === me ? ' (you)' : ''}</td><td>${r.approved}</td><td><b>${r.tokens}</b></td></tr>`)}
      </tbody></table></div>` : html`<div class="soft muted">No approved uploads in this period yet.</div>`}`);
  });

}
