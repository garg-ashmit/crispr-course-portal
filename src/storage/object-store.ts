import type { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand, CopyObjectCommand, GetObjectCommand, PutObjectCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  HeadObjectCommand, ListPartsCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from '../config.js';

export interface StoredPart {
  partNumber: number;
  size: number;
  etag: string;
}

/** The slice of S3 the upload module needs. Faked in tests. */
export interface ObjectStore {
  createMultipart(bucket: string, key: string, contentType: string): Promise<string>;
  presignPart(bucket: string, key: string, uploadId: string, partNumber: number, expiresSeconds: number): Promise<string>;
  listParts(bucket: string, key: string, uploadId: string): Promise<StoredPart[]>;
  completeMultipart(bucket: string, key: string, uploadId: string, parts: StoredPart[]): Promise<void>;
  abortMultipart(bucket: string, key: string, uploadId: string): Promise<void>;
  headSize(bucket: string, key: string): Promise<number | null>;
  deleteObject(bucket: string, key: string): Promise<void>;
  putObject(bucket: string, key: string, body: Buffer, contentType: string): Promise<void>;
  /** server-side copy (quarantine -> published on approval) */
  copyObject(fromBucket: string, fromKey: string, toBucket: string, toKey: string): Promise<void>;
  /** streams an object through the app (browsers cannot reach Garage) */
  getObject(bucket: string, key: string, range?: string): Promise<{ body: Readable; size: number; contentType?: string; range?: string }>;
}

export function createS3Client(s3: Config['s3']): S3Client {
  return new S3Client({
    endpoint: s3.endpoint,
    region: s3.region,
    forcePathStyle: s3.forcePathStyle,
    // Presigned part URLs must not carry a checksum of an empty body (the SDK default), or every browser PUT fails.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: s3.accessKey, secretAccessKey: s3.secretKey },
  });
}

export function createS3Store(client: S3Client): ObjectStore {
  return {
    async createMultipart(Bucket, Key, ContentType) {
      const r = await client.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType }));
      if (!r.UploadId) throw new Error('S3 returned no UploadId');
      return r.UploadId;
    },
    presignPart(Bucket, Key, UploadId, PartNumber, expiresIn) {
      return getSignedUrl(client, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn });
    },
    async listParts(Bucket, Key, UploadId) {
      const out: StoredPart[] = [];
      let marker: string | undefined;
      for (;;) {
        const r = await client.send(new ListPartsCommand({ Bucket, Key, UploadId, PartNumberMarker: marker }));
        for (const p of r.Parts ?? []) out.push({ partNumber: p.PartNumber!, size: Number(p.Size ?? 0), etag: p.ETag! });
        if (!r.IsTruncated) break;
        marker = r.NextPartNumberMarker;
      }
      return out;
    },
    async completeMultipart(Bucket, Key, UploadId, parts) {
      await client.send(new CompleteMultipartUploadCommand({
        Bucket, Key, UploadId,
        MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
      }));
    },
    async abortMultipart(Bucket, Key, UploadId) {
      await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
    },
    async headSize(Bucket, Key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket, Key }));
        return Number(r.ContentLength ?? 0);
      } catch (err) {
        if ((err as { name?: string }).name === 'NotFound') return null;
        throw err;
      }
    },
    async deleteObject(Bucket, Key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key }));
    },
    async putObject(Bucket, Key, Body, ContentType) {
      await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType, ContentLength: Body.length }));
    },
    async copyObject(fromBucket, fromKey, Bucket, Key) {
      await client.send(new CopyObjectCommand({ Bucket, Key, CopySource: `${fromBucket}/${fromKey}` }));
    },
    async getObject(Bucket, Key, Range) {
      const r = await client.send(new GetObjectCommand({ Bucket, Key, ...(Range ? { Range } : {}) }));
      return { body: r.Body as Readable, size: Number(r.ContentLength ?? 0), contentType: r.ContentType, range: r.ContentRange };
    },
  };
}
