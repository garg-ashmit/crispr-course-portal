import { academicYear, normalizeCode } from '../catalogue/service.js';
import { COLLEGE_NAMES, COLLEGE_WORDS } from './college.js';

/**
 * Fills in course, exam and year of a question paper from the top of its first page (uploads.head_text). In order of trust:
 * what the paper says, what the rest of the batch says, the exam calendar, and which papers are still missing.
 * Measured on 180 real papers: course 89% right and 4% wrong, exam 64 / 7, year 69 / 10. So everything is a suggestion the uploader confirms.
 */
export type Trust = 'sure' | 'check';
/** proposed: the printed name of a course that is not in the list */
export interface Field<T> { value: T; trust: Trust; proposed?: string }
export interface Guess { course?: Field<string>; exam?: Field<string>; year?: Field<number> }
export interface KnownCourse { code: string; title: string; current: boolean }

/** The two sessionals became one mid sem in 2025-26 (seen in 72 real papers of that year). */
export const FIRST_MID_SEM_YEAR = 2025;
export const examFits = (exam: string, year: number): boolean =>
  (exam.startsWith('sessional') ? year < FIRST_MID_SEM_YEAR : exam !== 'mid_sem' || year >= FIRST_MID_SEM_YEAR);

/** The academic year runs from August to May: December 2026 and January 2027 are both 2026-27, and so are re-exams in June and July 2027. */
export const yearOf = (d: Date): number => d.getUTCFullYear() - (d.getUTCMonth() < 7 ? 1 : 0);

/** The exam people have just written, by month. Odd semester: mid Sep-Oct, end Nov-Dec, re-exam Dec-Jan. Even: mid Feb-Mar, end Apr-May, re-exam June on. */
export function examOfMonth(month0: number): string {
  return ['end_sem_reexam', 'mid_sem', 'mid_sem', 'end_sem', 'end_sem', 'end_sem_reexam', 'end_sem_reexam', 'end_sem_reexam', 'mid_sem', 'mid_sem', 'end_sem', 'end_sem'][month0]!;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const letters = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');

/** Dice coefficient of letter pairs: 1 = same, 0 = nothing in common. Forgives what OCR gets wrong. */
export function likeness(a: string, b: string): number {
  const pairs = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1); return m; };
  const [x, y] = [pairs(letters(a)), pairs(letters(b))];
  let same = 0;
  for (const [k, n] of x) same += Math.min(n, y.get(k) ?? 0);
  const size = (m: Map<string, number>) => [...m.values()].reduce((p, n) => p + n, 0);
  return size(x) + size(y) ? (2 * same) / (size(x) + size(y)) : 0;
}

export function readCourse(head: string, courses: KnownCourse[]): Field<string> | undefined {
  const by = new Map(courses.map((c) => [c.code, c]));
  const lines = head.split('\n').slice(0, 30).map((l) => l.replace(/\(.*?\)|\b[A-Z]{3}[\s-]?\d{3}\b/g, ' ').replace(/^.*?\b(course|subject|paper)\s*(name|title)?\s*[:-]/i, '')).filter((l) => letters(l).length >= 6);
  const best = (title: string) => Math.max(0, ...lines.map((l) => likeness(l, title)));
  // CSL 207, CSL-207, and what OCR makes of it: CSL2O7
  for (const m of head.matchAll(/\b([A-Z]{2,4})\s?[-–_ ]?\s?([0-9OoIl|SBZ]{3})\b/g)) {
    const c = by.get(normalizeCode(m[1]! + m[2]!.replace(/[OoIl|SBZ]/g, (x) => ({ O: '0', o: '0', I: '1', l: '1', '|': '1', S: '5', B: '8', Z: '2' })[x]!)));
    if (c) return { value: c.code, trust: best(c.title) >= 0.6 || head.replace(/\s/g, '').includes(c.title.replace(/\s/g, '')) ? 'sure' : 'check' };
  }
  // A clearly printed code that is not in the list (CSL 455: Topics in Artificial Intelligence) is a course of its own. The name alone would lead to a similar
  // course (CSL 421: Artificial Intelligence), and the paper would be published in the wrong place.
  const prefixes = new Set(courses.map((c) => c.code.replace(/\d.*$/, '')));
  for (const m of head.slice(0, 900).matchAll(/^.{0,40}?\b([A-Z]{3})\s?[-–_ ]?\s?(\d{3})\s*(?:[:–—-]\s*(.{4,100}))?$/gm)) {
    if (!prefixes.has(m[1]!)) continue;
    const title = (m[3] ?? '').replace(/\s+/g, ' ').trim();
    const same = title && courses.find((c) => c.current && likeness(c.title, title) >= 0.95);       // the same name: a digit was misread
    return same ? { value: same.code, trust: 'check' } : { value: m[1]! + m[2]!, trust: 'check', ...(title ? { proposed: title } : {}) };
  }
  let top: { c: KnownCourse; s: number } | undefined;
  for (const c of courses) { const s = best(c.title) + (c.current ? 0.001 : 0); if (s > (top?.s ?? 0)) top = { c, s }; }
  return top && top.s >= 0.8 ? { value: top.c.code, trust: 'check' } : undefined;
}

export function readExam(head: string): string | undefined {
  const h = head.slice(0, 1500).toLowerCase();
  const again = /re[\s-]?(exam|end|sessional)|supplement|make[\s-]?up|backlog/.test(h);
  if (/end[\s-]*(sem|term)|end\s+exam/.test(h)) return again ? 'end_sem_reexam' : 'end_sem';
  if (/mid[\s-]*(sem|term)/.test(h)) return 'mid_sem';
  const s = 'ses[a-z]{0,3}[il1]?on[a-z]{0,2}l'; // Sessonal, Sesslonal, Sessional
  if (new RegExp(`${s}[\\s-]*(exam\\w*)?[\\s:–—.-]*(2|ii|two|1i|i1|ll|il|li)(?![a-z0-9])|(second|2nd|ii)\\s+${s}`).test(h)) return 'sessional_2';
  if (new RegExp(`${s}[\\s-]*(exam\\w*)?[\\s:–—.-]*(1|i|l|one)(?![a-z0-9])|(first|1st|i)\\s+${s}`).test(h)) return 'sessional_1';
  return again && h.includes('exam') ? 'end_sem_reexam' : undefined;
}

export function readYear(head: string, now: Date): number | undefined {
  const h = head.slice(0, 1500);
  const ok = (y: number) => (y >= 2016 && y <= yearOf(now) ? y : undefined);
  const range = /\b(20[12]\d)\s?[-–/]\s?(?:20)?(\d\d)\b/.exec(h);
  if (range && (Number(range[1]) + 1) % 100 === Number(range[2])) return ok(Number(range[1]));
  const word = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s,.'’-]*(?:\d{1,2}(?:st|nd|rd|th)?[\s,]+)?(20[12]\d)\b/i.exec(h);
  if (word) return ok(Number(word[2]) - (MONTHS.indexOf(word[1]!.toLowerCase()) < 6 ? 1 : 0));
  const num = /\b\d{1,2}[./-](\d{1,2})[./-](20[12]\d|[12]\d)\b/.exec(h);
  if (num && Number(num[1]) >= 1 && Number(num[1]) <= 12) return ok((Number(num[2]) < 100 ? 2000 : 0) + Number(num[2]) - (Number(num[1]) <= 6 ? 1 : 0));
  return undefined;
}

/** How much the top of a page looks like the first page of a paper. No single sign is needed: a scan often loses one or two of them. */
export function firstPagePoints(h: string): number {
  const has = (re: RegExp, n = 1500) => re.test(h.slice(0, n));
  const top = h.split('\n').map((l) => l.trim()).filter((l) => l.length > 2).slice(0, 12);
  const numbers = [...h.matchAll(/^\W{0,3}(?:Q(?:uestion|ue|\.|no|s)*\s*[.:-]?\s*(\d{1,2})\b|(\d{1,2})\s?[.):\]|])/gim)].map((m) => Number(m[1] ?? m[2]));
  let p = 0;
  if (top.some((l) => COLLEGE_NAMES.some((n) => likeness(l, n) >= 0.6))) p += 3;
  if ((h.slice(0, 900).match(COLLEGE_WORDS) ?? []).length >= 2) p += 1;
  if (has(/\b(time|duration)\b.{0,25}\d/i)) p += 2;
  if (has(/(max\w*\.?|total|full)\s*\.?\s*marks/i)) p += 2;
  if (has(/(end|mid)[\s-]*(sem|term)|sess?ional|examination/i)) p += 2;
  if (has(/instruction|attempt (all|any)|all questions|assume suitable|calculator/i, 2000)) p += 1;
  if (has(/\b[A-Z]{2,4}\s?[-–]?\s?\d{3}\b/, 1200)) p += 1;
  if (has(/(course|subject|paper)\s*(name|title|code)?\s*[:-]|\b(branch|programme|program|b\.?\s?tech|semester)\b/i, 1200)) p += 1;
  if (has(/\bdate\b|\b\d{1,2}\s?[./-]\s?\d{1,2}\s?[./-]\s?(20)?[12]\d\b|\b20[12]\d\s?[-–/]\s?(20)?\d\d\b/i)) p += 1;
  if (numbers.includes(1)) p += 1;
  if ((numbers[0] ?? 0) >= 3) p -= 3;                                  // goes on in the middle of a paper
  return p;
}
/**
 * Where do the papers of a bundle begin? `starts` look like the first page of a paper, `maybe` has only some of that or could not be read: no cut is made
 * there, but the uploader is asked to look. Measured on 320 real papers : 314 first pages found (the rule before: 292), 1 of 214 later pages wrong.
 */
export function findStarts(heads: string[]): { starts: number[]; maybe: number[] } {
  const starts = [1];
  const maybe: number[] = [];
  heads.forEach((h, i) => {
    if (i === 0) return;
    const p = firstPagePoints(h);
    if (p >= 4) starts.push(i + 1); else if (p >= 2 || !letters(h)) maybe.push(i + 1);
  });
  return { starts, maybe };
}

const slot = (course: string, year: number, exam: string) => `${course} ${academicYear(year)} ${exam}`;
export { slot };

/** `taken`: slots (see slot()) that are already published. */
export function guessBatch(heads: string[], courses: KnownCourse[], now: Date, taken: ReadonlySet<string>): Guess[] {
  const read = heads.map((h) => ({ course: readCourse(h, courses), exam: readExam(h), year: readYear(h, now) }));
  // exam and year contradict each other: one of them was misread
  const clash = (r: (typeof read)[number]) => !!r.exam && r.year !== undefined && !examFits(r.exam, r.year);
  const most = <T>(all: (T | undefined)[]): T | undefined => {
    const n = new Map<T, number>();
    for (const v of all) if (v !== undefined) n.set(v, (n.get(v) ?? 0) + 1);
    const [v, c] = [...n].sort((a, b) => b[1] - a[1])[0] ?? [];
    return v !== undefined && c! >= 2 && c! * 10 >= 6 * all.filter((x) => x !== undefined).length ? v : undefined;
  };
  const usual = { year: most(read.map((r) => (clash(r) ? undefined : r.year))), exam: most(read.map((r) => (clash(r) ? undefined : r.exam))) };
  return read.map((r) => {
    const trust: Trust = clash(r) ? 'check' : 'sure';
    const year: Field<number> = r.year !== undefined ? { value: r.year, trust: usual.year !== undefined && usual.year !== r.year ? 'check' : trust } : { value: usual.year ?? yearOf(now), trust: 'check' };
    let exam: Field<string> | undefined = r.exam ? { value: r.exam, trust } : undefined;
    if (!exam) {
      const recent = year.value === yearOf(now) ? examOfMonth(now.getUTCMonth()) : undefined;
      const from = usual.exam && examFits(usual.exam, year.value) ? usual.exam : recent;
      if (from) {
        // this one is already there: people bring the next one of the same season
        const full = r.course && taken.has(slot(r.course.value, year.value, from));
        const next = from === 'end_sem' ? 'end_sem_reexam' : undefined;
        exam = { value: full && next && !taken.has(slot(r.course!.value, year.value, next)) ? next : from, trust: 'check' };
      }
    }
    return { ...(r.course ? { course: r.course } : {}), ...(exam ? { exam } : {}), year };
  });
}
