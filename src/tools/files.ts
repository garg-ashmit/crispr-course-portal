/**
 * Copies the stored files out of Garage and back, for a move or a restore (deploy/backup.sh, deploy/restore.sh).
 *   node dist/tools/files.js export /backup      new and changed files only; writes /backup/files.tsv (bucket, key, size, type, sha256).
 *                                              A file that is gone from the app leaves /backup KEEP_DAYS (14) days after we first missed it
 *   node dist/tools/files.js import /backup      puts every file of the list back and refuses one that does not match its checksum
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { loadConfig } from '../config.js';
import { createS3Client } from '../storage/object-store.js';
import { gone } from './gone.js';

const [what, dir] = process.argv.slice(2);
if (!dir || (what !== 'export' && what !== 'import')) { console.error('usage: files.js export|import DIR'); process.exit(2); }
const config = loadConfig();
const s3 = createS3Client(config.s3);
const list = join(dir, 'files.tsv');
const safe = (key: string) => { if (!/^[\w./-]+$/.test(key) || key.split('/').includes('..')) throw new Error(`unexpected key ${key}`); return key; };
const sha = async (path: string) => { const h = createHash('sha256'); await pipeline(createReadStream(path), h); return h.digest('hex'); };

let n = 0, fresh = 0, bytes = 0;
if (what === 'export') {
  const old = new Map((await readFile(list, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => { const [b, k, size, , sum, tag] = l.split('\t'); return [`${b}/${k}`, { size, sum, tag }]; }));
  const lines: string[] = [];
  for (const Bucket of [config.quarantineBucket, config.publishedBucket]) {
    let token: string | undefined;
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket, ContinuationToken: token }));
      for (const o of r.Contents ?? []) {
        const path = join(dir, 'files', Bucket, safe(o.Key!));
        const was = old.get(`${Bucket}/${o.Key}`);
        const there = await stat(path).then((x) => x.size, () => -1);
        const head = await s3.send(new HeadObjectCommand({ Bucket, Key: o.Key })).catch((e: { name?: string }) => { if (e.name === 'NotFound') return undefined; throw e; });
        if (!head) continue;                                                  // deleted while we were reading the list
        let sum = was?.sum;
        if (!sum || was?.tag !== o.ETag || there !== o.Size) {
          await mkdir(dirname(path), { recursive: true });
          await pipeline((await s3.send(new GetObjectCommand({ Bucket, Key: o.Key }))).Body as NodeJS.ReadableStream, createWriteStream(`${path}.part`));
          await rename(`${path}.part`, path);
          sum = await sha(path); fresh++;
        }
        lines.push([Bucket, o.Key, o.Size, head.ContentType ?? 'application/octet-stream', sum, o.ETag].join('\t'));
        n++; bytes += o.Size ?? 0;
      }
      token = r.NextContinuationToken;
    } while (token);
  }
  await writeFile(`${list}.part`, lines.map((l) => `${l}\n`).join('')); await rename(`${list}.part`, list);
  // not deleted at once: when files are lost by accident, there are this many days to notice it
  const missing = join(dir, 'gone.tsv'), root = join(dir, 'files'), have = new Set(lines.map((l) => l.split('\t', 2).join('/')));
  const there = (await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])).filter((x) => x.isFile()).map((x) => relative(root, join(x.parentPath, x.name)));
  const r = gone(there, have, await readFile(missing, 'utf8').catch(() => ''), Date.now(), Number(process.env.KEEP_DAYS || 14));
  for (const p of r.remove) await rm(join(root, p), { force: true });
  await writeFile(`${missing}.part`, r.list); await rename(`${missing}.part`, missing);
  if (r.waiting || r.remove.length) console.log(`gone from the app: ${r.waiting} files wait to leave the backup, ${r.remove.length} left it now`);
} else {
  for (const l of (await readFile(list, 'utf8')).split('\n').filter(Boolean)) {
    const [Bucket, Key, size, ContentType, sum] = l.split('\t');
    const path = join(dir, 'files', Bucket!, safe(Key!));
    if (await sha(path) !== sum) throw new Error(`checksum does not match: ${Bucket}/${Key}`);
    await s3.send(new PutObjectCommand({ Bucket, Key, ContentType, Body: createReadStream(path), ContentLength: Number(size) }));
    n++; fresh++; bytes += Number(size);
  }
}
console.log(`${what} ok: ${n} files, ${(bytes / 1024 ** 2).toFixed(1)} MB, ${fresh} copied now`);
