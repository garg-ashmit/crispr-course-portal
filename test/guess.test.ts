import { describe, expect, it } from 'vitest';
import { examOfMonth, findStarts, guessBatch, likeness, readCourse, readExam, readYear, slot, yearOf } from '../src/content/guess.js';

const courses = [['CSL207', 'Operating Systems'], ['CSL313', 'Computer Vision and Deep Learning'], ['BEL102', 'Elements of Electrical Engineering'], ['MAL201', 'Numerical Methods and Probability Theory'], ['ECL216', 'Microprocessors and Microcontrollers']]
  .map(([code, title]) => ({ code: code!, title: title!, current: true }));
const dec = new Date('2026-12-14T10:00:00Z');
const head = (...l: string[]) => ['EXAMPLE INSTITUTE OF TECHNOLOGY', ...l].join('\n');

describe('reading the top of a paper', () => {
  it('finds the course by code, by a misread code, and by a misspelt title', () => {
    expect(readCourse(head('Operating Systems (CSL 207)'), courses)).toEqual({ value: 'CSL207', trust: 'sure' });
    expect(readCourse(head('CSL2O7: Operating Sytems'), courses)).toEqual({ value: 'CSL207', trust: 'sure' });
    expect(readCourse(head('CSL 207', 'Something else entirely'), courses)).toEqual({ value: 'CSL207', trust: 'check' });
    expect(readCourse(head('Numerical Methods and Probabllity Theory'), courses)).toEqual({ value: 'MAL201', trust: 'check' });
    expect(readCourse(head('Important Instructions'), courses)).toBeUndefined();
  });
  it('finds the exam, also as OCR spells it', () => {
    for (const [t, e] of [['End Semester Examination', 'end_sem'], ['End Sem Re-Exam', 'end_sem_reexam'], ['Mid Semester Exam: Jul - Dec 2025', 'mid_sem'], ['Sessional - I Examination', 'sessional_1'],
      ['Sesslonal - II Examination', 'sessional_2'], ['Sessonal-2 Exam', 'sessional_2'], ['Sessional — 1I Exam', 'sessional_2'], ['Sessional Exam - I', 'sessional_1'], ['Quiz', undefined]] as const) expect(readExam(head(t)), t).toBe(e);
  });
  it('turns dates into academic years and refuses the future', () => {
    for (const [t, y] of [['Session 2023-24', 2023], ['Date: 23/03/2023', 2022], ['November 2025', 2025], ['January 2024 - May 2024', 2023], ['Date: 05-12-24', 2024], ['Date:', undefined], ['2031-32', undefined]] as const) expect(readYear(head(t), dec), t).toBe(y);
    expect([yearOf(dec), yearOf(new Date('2027-01-10T00:00:00Z')), yearOf(new Date('2027-07-02T00:00:00Z')), yearOf(new Date('2027-08-02T00:00:00Z'))]).toEqual([2026, 2026, 2026, 2027]);
    expect(likeness('Data Structures', 'Data Structures')).toBe(1);
  });
});

it('finds where the papers of a bundle begin', () => {
  const first = head('Operating Systems (CSL 207)', 'End Semester Examination', 'Max. Marks: 60');
  expect(findStarts([first, '7. Explain paging', first, 'OR', 'Mid Semester Exam, Duration 1 hour, Max marks 30', '9. Describe the Example Institute network'])).toEqual({ starts: [1, 3, 5], maybe: [] });
  expect(findStarts([])).toEqual({ starts: [1], maybe: [] });
});

describe('filling the gaps', () => {
  const none = new Set<string>();
  it('uses the calendar when the paper is silent', () => {
    expect(examOfMonth(11)).toBe('end_sem'); expect(examOfMonth(8)).toBe('mid_sem'); expect(examOfMonth(0)).toBe('end_sem_reexam');
    expect(guessBatch([head('Operating Systems (CSL 207)')], courses, dec, none)[0]).toEqual({ course: { value: 'CSL207', trust: 'sure' }, year: { value: 2026, trust: 'check' }, exam: { value: 'end_sem', trust: 'check' } });
  });
  it('suggests the re-exam when the end sem is already there', () => {
    expect(guessBatch([head('Operating Systems (CSL 207)')], courses, dec, new Set([slot('CSL207', 2026, 'end_sem')]))[0]!.exam).toEqual({ value: 'end_sem_reexam', trust: 'check' });
  });
  it('lets the rest of the batch decide', () => {
    const g = guessBatch([head('CSL 207', 'Sessional I', 'August 2023'), head('CSL 313', 'Sessional I', 'August 2023'), head('BEL 102')], courses, dec, none);
    expect(g[2]).toMatchObject({ exam: { value: 'sessional_1', trust: 'check' }, year: { value: 2023, trust: 'check' } });
  });
  it('does not trust a mid sem in a year of sessionals', () => {
    expect(guessBatch([head('CSL 207', 'Mid Semester Exam', 'September 2022')], courses, dec, none)[0]).toMatchObject({ exam: { trust: 'check' }, year: { trust: 'check' } });
  });
});

it('knows a first page although the scan lost some of it, and leaves later pages alone', () => {
  const starts = (h: string) => findStarts(['', h]);
  expect(starts('EXAMPLE lNSTlTUTE 0F TECHN0LOGY\nSessional Examination II\nTime: 1 hour').starts).toEqual([1, 2]);
  expect(starts('B.Tech Semester III\nCSL 207 Operating Systems\nMax. Marks: 60\nDuration 3 hours\n1. Define a process').starts).toEqual([1, 2]);
  expect(starts('5. The total marks of an exam are stored in a table. Find the time 10 students need.\n6. Explain')).toEqual({ starts: [1], maybe: [] });
  expect(starts('')).toEqual({ starts: [1], maybe: [2] });                                              // nothing could be read: ask
});

describe('a printed course code that is not in the list', () => {
  const list = [{ code: 'CSL421', title: 'Artificial Intelligence', current: true }, { code: 'CSL207', title: 'Operating Systems', current: true }];
  it('is proposed as its own course, not replaced by one with a similar name', () => {
    const head = 'Sessional Exam - I\nINDIAN INSTITUTE OF INFORMATION TECHNOLOGY, NAGPUR\nCSL 455: Topics in Artificial Inteligence\nJan-May 2024';
    expect(readCourse(head, list)).toEqual({ value: 'CSL455', trust: 'check', proposed: 'Topics in Artificial Inteligence' });
  });
  it('a misread digit with exactly the name of a known course still finds that course', () => {
    expect(readCourse('CSL 267: Operating Systems\nMax Marks: 50', list)).toMatchObject({ value: 'CSL207' });
  });
  it('other codes on the page are not courses', () => {
    expect(readCourse('Hall ABC 101\nMax Marks: 100\nArtificial Intelligence', list)).toMatchObject({ value: 'CSL421' });
  });
});
