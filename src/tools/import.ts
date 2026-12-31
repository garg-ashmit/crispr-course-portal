/**
 * Brings files the college already has into the app, from a folder that is mounted READ-ONLY. Without --apply it only looks and writes a report.
 *   node dist/tools/import.js --root /import --set papers --set older-papers [--material /import/map.csv] [--out /report] [--apply] [--limit 50]
 * Sets are in order of trust: when two sets have the same paper, the first one is taken and the other is listed for a person.
 * With --apply every file is (1) scanned with ClamAV here, and refused without a clear "clean", (2) put into quarantine like an upload, where the
 * workers scan it again, rebuild it and read it, (3) shown to a moderator. Nothing is published by this program.
 * --finished: the PDFs have their footer (name and quote) already: pages stay as they are, nothing is printed on them.
 * map.csv, for course material:  folder;course;type;year   (folder below --root; type: notes slides assignment lab book other)
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { getCourse } from '../catalogue/service.js';
import { loadConfig, type Config } from '../config.js';
import { ARCHIVE, ARCHIVE_ID, excluded, paperFromPath } from '../content/archive.js';
import { createUpload, sniffType } from '../content/service.js';
import { createS3Client, createS3Store, type ObjectStore } from '../storage/object-store.js';
import { materialFacts, paperFacts } from '../web/drafts.js';
import { scan } from './clamav.js';

export interface Line { path: string; decision: 'take' | 'imported' | 'double' | 'other copy' | 'ask' | 'excluded' | 'refused' | 'error'; why: string; course: string; year: string; exam: string; sha256: string; size: number; upload: string }
export interface Options { root: string; sets: string[]; material?: { folder: string; course: string; type: string; year: number }[]; apply: boolean; limit?: number; finished?: boolean }
export interface Deps { config: Config; pool: pg.Pool; store: ObjectStore; scan(file: Buffer): Promise<string | undefined>; pause?: () => Promise<void> }

/** every real file below a folder, hidden ones too; links are not followed */
async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory()) yield* walk(join(dir, e.name));
    else if (e.isFile()) yield join(dir, e.name);
  }
}

export async function run(d: Deps, o: Options): Promise<Line[]> {
  const out: Line[] = [];
  const hashes = new Map<string, string>(), slots = new Map<string, string>();
  const max = d.config.web.maxFormUploadBytes;
  let taken = 0;
  const folders = [...o.sets.map((s) => ({ dir: s, map: undefined })), ...(o.material ?? []).map((m) => ({ dir: m.folder, map: m }))];
  for (const { dir, map } of folders) for await (const full of walk(join(o.root, dir))) {
    const path = relative(o.root, full);
    const line: Line = { path, decision: 'ask', why: '', course: '', year: '', exam: '', sha256: '', size: (await stat(full)).size, upload: '' };
    out.push(line);
    const is = (decision: Line['decision'], why: string) => { line.decision = decision; line.why = why; };
    try {
      const no = excluded(path);
      if (no) { is('excluded', no); continue; }
      if (!/^\.(pdf|docx|pptx|png|jpe?g)$/i.test(extname(path))) { is('excluded', 'not a document'); continue; }
      if (line.size > max) { is('refused', `larger than ${Math.round(max / 1024 ** 2)} MB`); continue; }
      const file = await readFile(full);
      line.sha256 = createHash('sha256').update(file).digest('hex');
      if (!sniffType(file)) { is('refused', 'the content is not what the name says'); continue; }
      // the same file, here or in the app (in any state: what a moderator rejected does not come back)
      const twin = hashes.get(line.sha256);
      if (twin) { is('double', `same file as ${twin}`); continue; }
      hashes.set(line.sha256, path);
      if ((await d.pool.query(`SELECT 1 FROM uploads.uploads WHERE sha256 = $1 AND submitted_at IS NOT NULL LIMIT 1`, [line.sha256])).rowCount) { is('double', 'already in the app'); continue; }

      const paper = map ? undefined : paperFromPath(path);
      if (!map && !paper) { is('ask', 'course, year or exam is not clear from the path'); continue; }
      line.course = (map ?? paper)!.course; line.year = String((map ?? paper)!.year); line.exam = paper?.exam ?? map!.type;
      if (!await getCourse(d.pool, line.course)) { is('ask', 'this course is not in the catalogue'); continue; }
      let facts;
      if (paper) {
        const slot = `${paper.course}|${paper.year}|${paper.exam}`;
        const first = slots.get(slot);
        if (first) { is('other copy', `same exam as ${first}: compare by hand`); continue; }
        if ((await d.pool.query(`SELECT 1 FROM uploads.uploads WHERE type = 'pyq' AND course = $1 AND year = $2 AND exam_type = $3 AND submitted_at IS NOT NULL AND status IN ('uploaded', 'prepared', 'approved') LIMIT 1`, [paper.course, paper.year, paper.exam])).rowCount) {
          is('other copy', 'the app has this exam already: compare by hand'); continue;
        }
        slots.set(slot, path);
        facts = { ...await paperFacts(d.pool, paper.course, paper.exam, paper.year), type: 'pyq' };
      } else {
        facts = await materialFacts(d.pool, { ...map!, title: basename(path, extname(path)).replace(/_+/g, ' ').trim().slice(0, 200) });
      }
      is('take', '');
      if (!o.apply) continue;
      if (o.limit !== undefined && taken >= o.limit) { is('take', 'not yet: --limit reached'); continue; }
      const found = await d.scan(file);
      if (found) { is('refused', `virus scanner: ${found}`); continue; }
      await d.pause?.();
      const made = await createUpload(d, ARCHIVE, { course: facts.course, title: facts.title, semester: facts.semester, year: facts.year, type: facts.type, examType: paper?.exam, filename: basename(path), finished: o.finished }, file, false, false);
      taken++;
      line.upload = made.id;
      is('imported', 'waits for the file checks and then for a moderator');
    } catch (err) {
      is('error', (err as Error).message);
    }
  }
  return out;
}

export function report(lines: Line[], applied: boolean): { csv: string; text: string } {
  const cell = (v: string | number) => { const s = String(v).replace(/^([=+\-@])/, "'$1"); return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const keys = ['decision', 'why', 'path', 'course', 'year', 'exam', 'size', 'sha256', 'upload'] as const;
  const groups = new Map<string, { n: number; bytes: number }>();
  for (const l of lines) {
    const k = `${l.decision}: ${l.why.replace(/ as .*?(:|$)/, ' as another file$1') || 'new'}`;
    const g = groups.get(k) ?? { n: 0, bytes: 0 };
    g.n++; g.bytes += l.size; groups.set(k, g);
  }
  return {
    csv: `${keys.join(';')}\n${lines.map((l) => keys.map((k) => cell(l[k])).join(';')).join('\n')}\n`,
    text: [`${applied ? 'IMPORT' : 'DRY RUN, nothing was changed'}: ${lines.length} files`,
      ...[...groups].sort().map(([k, g]) => `${String(g.n).padStart(7)}  ${(g.bytes / 1024 ** 2).toFixed(1).padStart(9)} MB  ${k}`)].join('\n') + '\n',
  };
}

async function main(): Promise<number> {
  const { values: v } = parseArgs({ options: { root: { type: 'string' }, set: { type: 'string', multiple: true }, material: { type: 'string' }, out: { type: 'string' }, apply: { type: 'boolean' }, finished: { type: 'boolean' }, limit: { type: 'string' } } });
  if (!v.root || !(v.set?.length || v.material)) throw new Error('usage: import.js --root DIR --set FOLDER [--set FOLDER] [--material map.csv] [--out DIR] [--apply] [--limit N]');
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 3 });
  const material = v.material ? (await readFile(v.material, 'utf8')).split(/\r?\n/).filter((l) => l.trim() && !/^(#|folder;)/.test(l)).map((l) => {
    const [folder, course, type, year] = l.split(';').map((x) => x.trim());
    if (!folder || !course || !type || !year) throw new Error(`map: "${l}" needs folder;course;type;year`);
    return { folder, course, type, year: Number(year) };
  }) : undefined;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    const lines = await run({
      config, pool, store: createS3Store(createS3Client(config.s3)),
      scan: (f) => scan(f, process.env.CLAMAV_HOST ?? 'clamav', Number(process.env.CLAMAV_PORT ?? 3310)),
      // students first: never more than a few archive files in the line in front of them
      pause: async () => { while (Number((await pool.query(`SELECT count(*) AS n FROM uploads.uploads WHERE user_id = $1 AND status = 'uploaded'`, [ARCHIVE_ID])).rows[0].n) >= 5) await wait(2000); },
    }, { root: v.root, sets: v.set ?? [], material, apply: !!v.apply, finished: !!v.finished, limit: v.limit ? Number(v.limit) : undefined });
    const r = report(lines, !!v.apply);
    process.stdout.write(r.text);
    if (v.out) {
      await mkdir(v.out, { recursive: true });
      const name = join(v.out, `import-${new Date().toISOString().replace(/[:.]/g, '-')}${v.apply ? '' : '-dry-run'}`);
      await writeFile(`${name}.csv`, r.csv); await writeFile(`${name}.txt`, r.text);
      console.log(`report: ${name}.csv`);
    }
    return lines.some((l) => l.decision === 'error') ? 1 : 0;
  } finally { await pool.end(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().then((c) => process.exit(c), (err: unknown) => { console.error((err as Error).message); process.exit(2); });
