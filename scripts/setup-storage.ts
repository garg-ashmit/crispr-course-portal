// Dev/ops helper: CORS for browser uploads straight to the quarantine bucket, and cleanup of abandoned multipart uploads.
// Usage: npx tsx scripts/setup-storage.ts   (reads S3_* from the environment; CORS_ORIGINS comma separated)
import {
  PutBucketCorsCommand, PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import { loadConfig } from '../src/config.js';
import { createS3Client } from '../src/storage/object-store.js';

const config = loadConfig();
const client = createS3Client(config.s3);
const origins = (process.env.CORS_ORIGINS ?? 'http://localhost:3001,http://localhost:5173').split(',');

await client.send(new PutBucketCorsCommand({
  Bucket: config.quarantineBucket,
  CORSConfiguration: {
    CORSRules: [{
      AllowedOrigins: origins, AllowedMethods: ['PUT'], AllowedHeaders: ['*'],
      ExposeHeaders: ['ETag'], MaxAgeSeconds: 3000,
    }],
  },
}));
console.log(`CORS set on ${config.quarantineBucket} for ${origins.join(', ')}`);

try {
  await client.send(new PutBucketLifecycleConfigurationCommand({
    Bucket: config.quarantineBucket,
    LifecycleConfiguration: {
      Rules: [{ ID: 'abort-stale-multipart', Status: 'Enabled', Filter: { Prefix: '' }, AbortIncompleteMultipartUpload: { DaysAfterInitiation: 2 } }],
    },
  }));
  console.log('lifecycle: abort incomplete multipart uploads after 2 days');
} catch (err) {
  console.warn('lifecycle rule not applied (store may not support it):', (err as Error).message);
}
