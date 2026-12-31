import pg from 'pg';
import { Counter, Gauge, Registry } from 'prom-client';
import { buildApp } from './app.js';
import { createVerifier } from './auth/oidc.js';
import { loadConfig } from './config.js';
import { startConsumer } from './events/consumer.js';
import { createAmqpPublisher } from './outbox/amqp-publisher.js';
import { startRelay } from './outbox/relay.js';
import { createS3Client, createS3Store } from './storage/object-store.js';
import { createHttpLedger, createStubLedger } from './ledger/client.js';
import { startLedgerWorker } from './ledger/worker.js';
import { eraseUser } from './people/erase.js';
import { createOidcClient } from './web/auth.js';
import { fileURLToPath } from 'node:url';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const readPool = config.databaseReadUrl === config.databaseUrl
  ? pool
  : new pg.Pool({ connectionString: config.databaseReadUrl, max: 10 });

const store = createS3Store(createS3Client(config.s3));
const registry = new Registry();
const app = await buildApp({
  config, pool, readPool, registry,
  verifier: createVerifier({ issuer: config.oidcIssuer, backchannelUrl: config.oidcBackchannelUrl, audience: config.oidcAudience }),
  exportVerifier: createVerifier({ issuer: config.oidcIssuer, backchannelUrl: config.oidcBackchannelUrl, audience: 'urn:crisper:export' }),
  store,
  oidc: createOidcClient({
    issuer: config.oidcIssuer, backchannelUrl: config.oidcBackchannelUrl, clientId: config.web.oidcClientId, clientSecret: process.env.OIDC_CLIENT_SECRET || undefined,
    redirectUri: `${config.web.baseUrl}/auth/callback`, audience: config.oidcAudience, pool,
  }),
  assetsDir: fileURLToPath(new URL('../public/assets', import.meta.url)),
});

// Ledger: stub records "would earn" locally; http calls crisper-one's ledger with client credentials (see RUNBOOK.txt).
const l = config.ledger;
if (l.mode === 'http' && !(l.url && l.tokenUrl && l.clientId && l.clientSecret)) {
  throw new Error('LEDGER_MODE=http needs LEDGER_URL, LEDGER_TOKEN_URL, LEDGER_CLIENT_ID and LEDGER_CLIENT_SECRET');
}
const ledger = l.mode === 'http'
  ? createHttpLedger({ url: l.url!, tokenUrl: l.tokenUrl!, clientId: l.clientId!, clientSecret: l.clientSecret! })
  : createStubLedger(l.stubAmount);
// off: the requests stay "pending" in the database and are paid, once each, when http is switched on
const ledgerWorker = l.mode === 'off' ? undefined : startLedgerWorker(pool, ledger, app.log);
app.log.info({ ledger_mode: l.mode, prep_mode: config.prepMode }, 'starting');

// Each app runs its own outbox relay. Without AMQP_URL events simply stay in the outbox.
const publisher = config.amqp.url ? createAmqpPublisher(config.amqp.url, config.amqp.exchange) : undefined;
const relay = publisher
  ? startRelay(pool, publisher, { producer: config.service, retentionDays: config.outboxRetentionDays, log: app.log })
  : undefined;

// user.deleted from Crispr One
const consumer = config.amqp.url
  ? startConsumer({
    url: config.amqp.url, log: app.log, onDeleted: (sub) => eraseUser(pool, store, sub),
    consumed: new Counter({ name: 'events_consumed_total', help: 'Events consumed', labelNames: ['type', 'result'], registers: [registry] }),
  })
  : undefined;
if (consumer) new Gauge({ name: 'events_consumer_connected', help: '1 while the app listens to the broker', registers: [registry], collect() { this.set(consumer.connected() ? 1 : 0); } });

// Graceful shutdown on SIGTERM
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    app.log.info(`${sig} received, shutting down`);
    app.close()
      .then(() => relay?.stop())
      .then(() => consumer?.stop())
      .then(() => ledgerWorker?.stop())
      .then(() => publisher?.close())
      .then(() => Promise.all([pool.end(), readPool === pool ? undefined : readPool.end()]))
      .then(() => process.exit(0), () => process.exit(1));
  });
}

await app.listen({ host: '0.0.0.0', port: config.port });
