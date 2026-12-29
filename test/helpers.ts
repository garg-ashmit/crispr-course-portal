import { Readable } from 'node:stream';
import type { Config } from '../src/config.js';
import type { ObjectStore, StoredPart } from '../src/storage/object-store.js';

export const issuer = 'http://localhost:8180/crisper';

export const testConfig: Config = {
  service: 'content-portal', port: 0, logLevel: 'silent',
  databaseUrl: 'x', databaseReadUrl: 'x', oidcIssuer: issuer, oidcBackchannelUrl: undefined, oidcAudience: 'dev-client',
  appEnv: 'test', notice: '',
  s3: { endpoint: 'http://s3.invalid', region: 'garage', accessKey: 'k', secretKey: 's', forcePathStyle: true },
  quarantineBucket: 'quarantine',
  uploadLimits: {
    maxBytes: 1024 ** 3, allowedContentTypes: ['application/pdf', 'image/png'],
    maxOpenSessions: 2, maxPerDay: 3, sessionTtlSeconds: 3600,
  },
  amqp: { url: undefined, exchange: 'crisper.events' },
  outboxRetentionDays: 7,
  publishedBucket: 'published',
  web: {
    baseUrl: 'http://localhost:18100', oidcClientId: 'content-portal', cookieSecure: false, sessionTtlSeconds: 3600,
    moderationNeedsMfa: true, recheckSeconds: 3000, maxFormUploadBytes: 5 * 1024 * 1024, browseNeedsLogin: false, homeUrl: 'http://localhost:18080/',
  },
  prepMode: 'inline',
  ledger: {
    mode: 'stub', url: undefined, tokenUrl: undefined, clientId: undefined, clientSecret: undefined, stubAmount: 10,
    exemptRoles: ['teacher'],
  },
};

/** In-memory S3: tracks multipart uploads so tests can simulate partial uploads. */
export class FakeStore implements ObjectStore {
  uploads = new Map<string, { bucket: string; key: string; parts: Map<number, number> }>();
  objects = new Map<string, number>();
  aborted: string[] = [];
  private n = 0;

  async createMultipart(bucket: string, key: string) {
    const id = `mp-${++this.n}`;
    this.uploads.set(id, { bucket, key, parts: new Map() });
    return id;
  }
  async presignPart(bucket: string, key: string, uploadId: string, partNumber: number, exp: number) {
    return `http://s3.invalid/${bucket}/${key}?uploadId=${uploadId}&partNumber=${partNumber}&expires=${exp}`;
  }
  /** test helper: pretend the browser PUT a part of this many bytes */
  put(uploadId: string, partNumber: number, size: number) { this.uploads.get(uploadId)!.parts.set(partNumber, size); }
  async listParts(_b: string, _k: string, uploadId: string): Promise<StoredPart[]> {
    return [...this.uploads.get(uploadId)!.parts].map(([partNumber, size]) => ({ partNumber, size, etag: `"e${partNumber}"` }));
  }
  async completeMultipart(bucket: string, key: string, uploadId: string, parts: StoredPart[]) {
    this.objects.set(`${bucket}/${key}`, parts.reduce((a, p) => a + p.size, 0));
    this.uploads.delete(uploadId);
  }
  async abortMultipart(_b: string, _k: string, uploadId: string) { this.aborted.push(uploadId); this.uploads.delete(uploadId); }
  async headSize(bucket: string, key: string) { return this.objects.get(`${bucket}/${key}`) ?? null; }
  async deleteObject(bucket: string, key: string) { this.objects.delete(`${bucket}/${key}`); this.blobs.delete(`${bucket}/${key}`); }
  blobs = new Map<string, Buffer>();
  async putObject(bucket: string, key: string, body: Buffer) {
    this.blobs.set(`${bucket}/${key}`, body); this.objects.set(`${bucket}/${key}`, body.length);
  }
  async copyObject(fb: string, fk: string, tb: string, tk: string) {
    const b = this.blobs.get(`${fb}/${fk}`);
    if (!b) throw new Error('NoSuchKey');
    await this.putObject(tb, tk, b);
  }
  async getObject(bucket: string, key: string, range?: string) {
    const b = this.blobs.get(`${bucket}/${key}`);
    if (!b) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    const m = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
    if (m) {
      const [from, to] = [Number(m[1]), Math.min(b.length - 1, m[2] ? Number(m[2]) : b.length - 1)];
      if (from > to) throw Object.assign(new Error('InvalidRange'), { name: 'InvalidRange' });
      return { body: Readable.from([b.subarray(from, to + 1)]), size: to - from + 1, contentType: 'application/pdf', range: `bytes ${from}-${to}/${b.length}` };
    }
    return { body: Readable.from([b]), size: b.length, contentType: 'application/pdf' };
  }
}

import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { createVerifier } from '../src/auth/oidc.js';

export async function makeAuth() {
  const kp = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
  const verifier = createVerifier({ issuer, audience: 'dev-client', keys: createLocalJWKSet({ keys: [jwk] }) });
  const token = (sub: string, claims: Record<string, unknown> = {}, aud = 'dev-client', exp = '5m', iss = issuer) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(iss).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime(exp).sign(kp.privateKey);
  return { verifier, token };
}
