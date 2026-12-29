/**
 * Which files leave the backup. `there`: the files in the backup folder; `have`: those the app still has; `list`: "path<TAB>day we first missed it", one per line.
 * A file that comes back is forgotten here, so its days start again the next time.
 */
export function gone(there: string[], have: Set<string>, list: string, now: number, keepDays: number): { remove: string[]; list: string; waiting: number } {
  if (!(keepDays >= 1)) throw new Error('KEEP_DAYS must be 1 or more');
  const since = new Map(list.split('\n').filter(Boolean).map((l) => l.split('\t') as [string, string]));
  const remove: string[] = [], lines: string[] = [];
  for (const p of there) {
    if (have.has(p)) continue;
    const day = since.get(p) ?? new Date(now).toISOString();
    if (now - Date.parse(day) >= keepDays * 86_400_000) remove.push(p); else lines.push(`${p}\t${day}\n`);
  }
  return { remove, list: lines.join(''), waiting: lines.length };
}
