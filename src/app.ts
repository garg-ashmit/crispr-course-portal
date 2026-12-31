import { exportRoute } from './people/export.js';
import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { HttpProblem, problemBody } from './problem.js';
import type { Caller, Verifier } from './auth/oidc.js';
import { registerOutboxMetrics } from './outbox/relay.js';
import type { ObjectStore } from './storage/object-store.js';
import { portalRoutes } from './moderation/portal.js';
import { summaryRoute } from './moderation/summary.js';
import { uploadRoutes } from './uploads/routes.js';
import { Gauge } from 'prom-client';
import type { OidcClient } from './web/auth.js';
import { webRoutes } from './web/routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    caller?: Caller;
  }
}

export interface Deps {
  config: Config;
  pool: Pool;
  readPool: Pool;
  verifier: Verifier;
  /** tokens for "Download my data" have an audience of their own */
  exportVerifier?: Verifier;
  store: ObjectStore;
  /** browser sign-in; without it the web pages are not registered (API-only tests) */
  oidc?: OidcClient;
  /** the number at the bell; asks Crispr One unless a test says otherwise */
  /** the process adds its own metrics here */
  registry?: Registry;
  assetsDir?: string;
}

export async function buildApp(deps: Deps): Promise<FastifyInstance> {
  const { config, pool, readPool, verifier, store } = deps;

  const app = Fastify({
    // JSON logs: ts, level, service, request_id, sub, msg
    logger: {
      level: config.logLevel,
      messageKey: 'msg',
      base: { service: config.service },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
    },
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && h.length > 0 && h.length <= 128 ? h : randomUUID();
    },
    logController: new LogController({ requestIdLogLabel: 'request_id', disableRequestLogging: true }),
  });

  const registry = deps.registry ?? new Registry();
  collectDefaultMetrics({ register: registry });
  const httpRequests = new Counter({
    name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [registry],
  });
  const httpDuration = new Histogram({
    name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'], registers: [registry],
  });

  registerOutboxMetrics(registry, pool);
  const counts = async () => (await pool.query<{ k: string; n: string }>(
    `SELECT 'upload_' || status AS k, count(*) AS n FROM uploads.uploads GROUP BY status
     UNION ALL SELECT 'reprint', count(*) FROM uploads.uploads WHERE reprint
     UNION ALL SELECT 'ledger_' || state, count(*) FROM ops.ledger_requests GROUP BY state`).catch(() => ({ rows: [] }))).rows;
  new Gauge({
    name: 'content_uploads', help: 'Uploads by status', labelNames: ['status'], registers: [registry],
    async collect() { this.reset(); for (const r of await counts()) if (r.k.startsWith('upload_')) this.set({ status: r.k.slice(7) }, Number(r.n)); },
  });
  new Gauge({
    name: 'content_reprints_waiting', help: 'Published files of deleted people that still carry the name', registers: [registry],
    async collect() { this.set(Number((await counts()).find((r) => r.k === 'reprint')?.n ?? 0)); },
  });
  new Gauge({
    name: 'content_ledger_requests', help: 'Ledger earn requests by state (pending, done, stubbed, exempt, failed)', labelNames: ['state'], registers: [registry],
    async collect() { this.reset(); for (const r of await counts()) if (r.k.startsWith('ledger_')) this.set({ state: r.k.slice(7) }, Number(r.n)); },
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    httpRequests.inc({ method: req.method, route, status: String(reply.statusCode) });
    httpDuration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
    req.log.info({ sub: req.caller?.sub, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, `${req.method} ${req.url.split('?', 1)[0]}`);   // never the query: it carries sign-in codes and what people search for
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    let p: HttpProblem;
    if (err instanceof HttpProblem) p = err;
    else if (err.statusCode !== undefined && err.statusCode < 500) p = new HttpProblem(err.statusCode, 'bad_request', 'Bad request', err.message);
    else {
      req.log.error({ err }, 'unhandled error');
      p = new HttpProblem(500, 'internal', 'Internal error');
    }
    reply.status(p.status).type('application/problem+json').send(problemBody(p, req.url, req.id));
  });
  app.setNotFoundHandler((req, reply) => {
    const p = new HttpProblem(404, 'not_found', 'Not found');
    reply.status(404).type('application/problem+json').send(problemBody(p, req.url, req.id));
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    const checks: Record<string, string> = {};
    for (const [name, p] of [['database', pool], ['database_read', readPool]] as const) {
      try {
        await p.query('SELECT 1');
        checks[name] = 'ok';
      } catch {
        checks[name] = 'down';
      }
    }
    const ok = Object.values(checks).every((v) => v === 'ok');
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ready' : 'not_ready', checks });
  });

  app.get('/metrics', async (_req, reply) => {
    reply.type(registry.contentType);
    return registry.metrics();
  });

  if (deps.exportVerifier) exportRoute(app, { pool: readPool, verifier: deps.exportVerifier, baseUrl: config.web.baseUrl });

  // Authenticated routes live under /v1.
  await app.register(async (v1) => {
    v1.addHook('onRequest', async (_req, reply) => { reply.header('cache-control', 'no-store'); });
    v1.addHook('preHandler', async (req) => {
      req.caller = await verifier.verify(req.headers.authorization);
    });
    v1.get('/me', async (req) => {
      const p = req.caller!;
      return { sub: p.sub, email: p.email, roles: p.roles };
    });
    summaryRoute(v1, readPool);
    portalRoutes(v1, { config, pool, store });
    await uploadRoutes(v1, { config, pool, readPool, store });
  }, { prefix: '/v1' });

  if (deps.oidc) {
    const oidc = deps.oidc;
    await app.register(async (web) => webRoutes(web, {
      verifier, config, pool, readPool, store, oidc, assetsDir: deps.assetsDir ?? new URL('../public/assets', import.meta.url).pathname,
    }));
  }

  return app;
}
