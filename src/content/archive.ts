import { ID } from './college.js';

/** Files the college already had before this app (import: src/tools/import.ts). They belong to nobody: no tokens, no messages, and any moderator may decide. */
export const ARCHIVE_ID = '00000000-0000-4000-9000-000000000001';
export const ARCHIVE = { sub: ARCHIVE_ID, name: 'CRISPR archive', roles: ['archive'], mfa: false };

export interface Paper { course: string; year: number; exam: string }

const EXAMS: [RegExp, string][] = [
  [/^(s1|sess?ional[ _-]?(1|i)|ct[ _-]?1|t1)$/i, 'sessional_1'], [/^(s2|sess?ional[ _-]?(2|ii)|ct[ _-]?2|t2)$/i, 'sessional_2'],
  [/^(mid|mid[ _-]?(sem|term)|ms)$/i, 'mid_sem'], [/^(end|end[ _-]?(sem|term)|es)$/i, 'end_sem'],
];

/**
 * Course, academic year and exam from  <dept>/<COURSE>/<2023-24>/<COURSE>_<S1|S2|MidSem|EndSem>[_re].pdf . Undefined when any of them is not
 * certain: a person decides then, nothing is guessed. Code in the folder and in the name must agree.
 */
export function paperFromPath(path: string): Paper | undefined {
  const parts = path.split('/').filter(Boolean);
  const file = parts.pop()?.replace(/\.pdf$/i, '');
  const years = parts.map((p) => /^(20\d{2})\s*[-_]\s*(?:20)?(\d{2})$/.exec(p.trim())).filter((m): m is RegExpExecArray => !!m && Number(m[2]) === (Number(m[1]) + 1) % 100);
  if (!file || years.length !== 1) return undefined;
  const m = /^([A-Z]{2,4}F?)[ _-]?(\d{3})[ _-]+(.+?)([ _-]+re(?:[ _-]?exam)?)?$/i.exec(file.trim());
  if (!m) return undefined;
  const course = `${m[1]}${m[2]}`.toUpperCase();
  if (!parts.some((p) => p.replace(/[\s_-]/g, '').toUpperCase() === course)) return undefined;
  let exam = EXAMS.find(([r]) => r.test(m[3]!.trim()))?.[1];
  if (m[4]) exam = exam === 'end_sem' ? 'end_sem_reexam' : undefined;          // the app knows a re-exam only for the end sem
  return exam ? { course, year: Number(years[0]![1]), exam } : undefined;
}

export interface Rules { folders: string[]; onlyPapers: string[] }
const list = (v: string | undefined) => (v ?? '').split(';').map((x) => x.trim().toUpperCase()).filter(Boolean);
/** Settings: folders that are never taken (paid courses, textbooks), and courses whose folder holds other things too, where only files named like a paper are taken. */
const RULES: Rules = { folders: list(process.env.IMPORT_NEVER ?? 'Textbooks;Paid courses'), onlyPapers: list(process.env.IMPORT_ONLY_PAPERS) };

/** Never offered to anybody, whatever the mapping says. Undefined = may go on. */
export function excluded(path: string, rules: Rules = RULES): string | undefined {
  const parts = path.split('/').filter(Boolean);
  if (parts.some((p) => rules.folders.includes(p.trim().toUpperCase()))) return 'paid courses or textbooks: not ours to share';
  if (new RegExp(`(^|[^A-Z0-9])${ID}(?![0-9])`, 'i').test(path)) return 'the path names a student: somebody else’s work';
  if (parts.some((p) => rules.onlyPapers.includes(p.trim().toUpperCase())) && !paperFromPath(path)) return 'only files named like a paper are taken from this course';
  return undefined;
}

