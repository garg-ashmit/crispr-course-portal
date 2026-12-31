export interface Config {
  service: string;
  port: number;
  logLevel: string;
  databaseUrl: string;
  databaseReadUrl: string;
  oidcIssuer: string;
  /** where this server reaches the issuer when the browser's address does not work from here (containers) */
  oidcBackchannelUrl: string | undefined;
  oidcAudience: string | undefined;
  appEnv: string;
  /** text of the band on every page during a trial; empty = none */
  notice: string;
  s3: { endpoint: string; region: string; accessKey: string; secretKey: string; forcePathStyle: boolean };
  quarantineBucket: string;
  uploadLimits: {
    maxBytes: number;
    allowedContentTypes: string[];
    maxOpenSessions: number;
    maxPerDay: number;
    sessionTtlSeconds: number;
  };
  amqp: { url: string | undefined; exchange: string };
  outboxRetentionDays: number;
  publishedBucket: string;
  web: {
    /** public base URL of this app as the browser sees it, e.g. http://localhost:18100 */
    baseUrl: string;
    oidcClientId: string;
    cookieSecure: boolean;
    sessionTtlSeconds: number;
    /** moderation needs a Crispr One second factor (acr urn:crisper:mfa) */
    moderationNeedsMfa: boolean;
    /** a session is confirmed with the login server this often; refused = signed out */
    recheckSeconds: number;
    /** browser form uploads are buffered by the web app (Garage is not reachable from browsers); larger files use the /v1 API */
    maxFormUploadBytes: number;
    /** nothing is visible without signing in (papers may be copyrighted) */
    browseNeedsLogin: boolean;
    /** the Home button: Crispr One */
    homeUrl: string;
    /** The moderator portal: its name leads there from the review pages. */
    staffUrl?: string;
    /** "Star the repository". */
    repoUrl?: string;
  };
  /** inline = the web app marks uploads prepared itself after a content-type check (workers not deployed); workers = wait for upload.prepared */
  prepMode: 'inline' | 'workers';
  ledger: {
    /** stub = records what would be paid (laptop only); off = requests wait in the database until http is switched on; http = pays */
    mode: 'stub' | 'off' | 'http';
    url: string | undefined;
    tokenUrl: string | undefined;
    clientId: string | undefined;
    clientSecret: string | undefined;
    stubAmount: number;
    exemptRoles: string[];
  };
}

const DEFAULT_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
].join(',');

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = required(env, 'DATABASE_URL');
  const issuer = required(env, 'OIDC_ISSUER');
  const baseUrl = (env.PUBLIC_BASE_URL || `http://localhost:${env.PORT ?? 3000}`).replace(/\/$/, '');
  const config: Config = {
    service: env.SERVICE_NAME ?? 'content-portal',
    port: Number(env.PORT ?? 3000),
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl,
    databaseReadUrl: env.DATABASE_READ_URL ?? databaseUrl,
    oidcIssuer: issuer,
    oidcBackchannelUrl: env.OIDC_BACKCHANNEL_URL || undefined,
    oidcAudience: env.OIDC_AUDIENCE || undefined,
    appEnv: env.APP_ENV || 'dev',
    notice: (env.NOTICE ?? '').trim().slice(0, 300),
    s3: {
      endpoint: required(env, 'S3_ENDPOINT'),
      region: env.S3_REGION ?? 'garage',
      accessKey: required(env, 'S3_ACCESS_KEY'),
      secretKey: required(env, 'S3_SECRET_KEY'),
      forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
    },
    quarantineBucket: env.QUARANTINE_BUCKET ?? 'quarantine',
    // Defaults; every one can be changed by a setting.
    uploadLimits: {
      maxBytes: Number(env.MAX_UPLOAD_BYTES ?? 1024 ** 3),
      allowedContentTypes: (env.ALLOWED_CONTENT_TYPES ?? DEFAULT_TYPES).split(',').map((t) => t.trim()).filter(Boolean),
      maxOpenSessions: Number(env.MAX_OPEN_UPLOADS ?? 5),
      maxPerDay: Number(env.MAX_UPLOADS_PER_DAY ?? 60),
      sessionTtlSeconds: Number(env.UPLOAD_SESSION_TTL_SECONDS ?? 86400),
    },
    amqp: { url: env.AMQP_URL || undefined, exchange: env.AMQP_EXCHANGE ?? 'crisper.events' },
    outboxRetentionDays: Number(env.OUTBOX_RETENTION_DAYS ?? 7),
    publishedBucket: env.PUBLISHED_BUCKET ?? 'published',
    web: {
      baseUrl,
      oidcClientId: env.OIDC_CLIENT_ID ?? 'content-portal',
      cookieSecure: baseUrl.startsWith('https://'),
      sessionTtlSeconds: Number(env.SESSION_TTL_SECONDS ?? 8 * 3600),
      moderationNeedsMfa: (env.MODERATION_REQUIRES_MFA ?? 'true') === 'true',
      recheckSeconds: Number(env.SESSION_RECHECK_SECONDS || 3000),
      maxFormUploadBytes: Number(env.MAX_FORM_UPLOAD_BYTES ?? 50 * 1024 * 1024),
      browseNeedsLogin: (env.BROWSE_REQUIRES_LOGIN ?? 'true') === 'true',
      homeUrl: env.HOME_URL || `${new URL(issuer).origin}/`,
      staffUrl: env.STAFF_URL || undefined,
      repoUrl: env.REPO_URL || undefined,
    },
    prepMode: env.PREP_MODE === 'workers' ? 'workers' : 'inline',
    ledger: {
      mode: env.LEDGER_MODE === 'http' ? 'http' : env.LEDGER_MODE === 'off' ? 'off' : 'stub',
      url: env.LEDGER_URL || undefined,
      tokenUrl: env.LEDGER_TOKEN_URL || undefined,
      clientId: env.LEDGER_CLIENT_ID || undefined,
      clientSecret: env.LEDGER_CLIENT_SECRET || undefined,
      stubAmount: Number(env.LEDGER_STUB_AMOUNT ?? 3),
      exemptRoles: (env.TOKEN_EXEMPT_ROLES ?? 'teacher').split(',').map((r) => r.trim()).filter(Boolean),
    },
  };
  const wrong = isLocal(config) ? [] : unsafe(config);
  if (wrong.length) throw new Error(`refusing to start at ${baseUrl}: ${wrong.join('; ')}`);
  return config;
}

/** A laptop: the address is localhost and nobody called it production. Everything else gets the strict rules. */
const isLocal = (c: Config): boolean => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(c.web.baseUrl) && !/^prod/i.test(c.appEnv);

/** What must never be on where real people sign in (NEW_SERVER_DEPLOYMENT.txt, C5): stand-ins, stubs and switched-off checks. */
function unsafe(c: Config): string[] {
  const issuer = new URL(c.oidcIssuer);
  return [
    !c.web.baseUrl.startsWith('https://') && 'PUBLIC_BASE_URL must be https',
    issuer.protocol !== 'https:' && 'OIDC_ISSUER must be https (no stand-in login)',
    !c.oidcAudience && 'OIDC_AUDIENCE is not set',
    !c.web.moderationNeedsMfa && 'MODERATION_REQUIRES_MFA is off',
    !c.web.browseNeedsLogin && 'BROWSE_REQUIRES_LOGIN is off',
    c.prepMode !== 'workers' && 'PREP_MODE must be workers (virus scan)',
    c.ledger.mode === 'stub' && 'LEDGER_MODE must be http or off',
    !c.amqp.url && 'AMQP_URL is not set',
    c.amqp.url && /\/\/(guest|crisper):/.test(c.amqp.url) && 'AMQP_URL must use the broker user of this app',
  ].filter((x): x is string => !!x);
}
