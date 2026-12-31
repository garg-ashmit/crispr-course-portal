/**
 * Publishes imported files of the archive together, without the review pages. For an admin on the server, after import.ts.
 *   node dist/tools/publish-archive.js --by <Crispr One id of the admin> [--apply] [--limit 50]
 * Only files that were scanned and read, that have no warning at all, and whose exam is not published yet. Everything else stays in the review.
 */
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { loadConfig, type Config } from '../config.js';
import { ARCHIVE_ID } from '../content/archive.js';
import { warnings } from '../content/review.js';
import { UUID_RE, approve, type UploadRow } from '../content/service.js';
import { createS3Client, createS3Store, type ObjectStore } from '../storage/object-store.js';

export async function publishArchive(d: { config: Config; pool: pg.Pool; store: ObjectStore }, o: { by: string; apply: boolean; limit?: number }): Promise<{ published: string[]; left: { title: string; why: string }[] }> {
  if (!UUID_RE.test(o.by) || o.by === ARCHIVE_ID) throw new Error('--by needs the Crispr One id of an admin');
  const rows = (await d.pool.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE user_id = $1 AND status = 'prepared' ORDER BY course, year, exam_type, created_at`, [ARCHIVE_ID])).rows;
  const published: string[] = [], left: { title: string; why: string }[] = [];
  for (const u of rows) {
    const w = warnings(u), why = !u.stamped_at || !u.read_at ? 'not read yet' : w.length ? w.map((x) => x.key).join(', ') : '';
    if (why) { left.push({ title: u.title, why }); continue; }
    if (o.limit !== undefined && published.length >= o.limit) break;
    if (o.apply) try { await approve(d, { sub: o.by, roles: ['admin'], mfa: true }, u.id, { together: true }); } catch (e) { left.push({ title: u.title, why: (e as { code?: string; message: string }).code ?? (e as Error).message }); continue; }
    published.push(u.title);
  }
  return { published, left };
}

async function main(): Promise<void> {
  const { values: v } = parseArgs({ options: { by: { type: 'string' }, apply: { type: 'boolean' }, limit: { type: 'string' } } });
  const config = loadConfig(), pool = new pg.Pool({ connectionString: config.databaseUrl, max: 3 });
  try {
    const r = await publishArchive({ config, pool, store: createS3Store(createS3Client(config.s3)) }, { by: v.by ?? '', apply: !!v.apply, ...(v.limit ? { limit: Number(v.limit) } : {}) });
    console.log(`${v.apply ? 'PUBLISHED' : 'WOULD BE PUBLISHED, nothing was changed'}: ${r.published.length}. Left for the review: ${r.left.length}`);
    const by = new Map<string, number>(); for (const l of r.left) by.set(l.why, (by.get(l.why) ?? 0) + 1);
    for (const [k, n] of by) console.log(`${String(n).padStart(6)}  ${k}`);
  } finally { await pool.end(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e: unknown) => { console.error((e as Error).message); process.exit(2); });
