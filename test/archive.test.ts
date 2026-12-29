import { describe, expect, it } from 'vitest';
import { excluded, paperFromPath } from '../src/content/archive.js';
import { studentId } from '../src/content/service.js';
import { report, type Line } from '../src/tools/import.js';

describe('papers of an old archive', () => {
  it.each([
    ['papers/CSE/CSL301/2023-24/CSL301_S1.pdf', 'CSL301', 2023, 'sessional_1'],
    ['papers/CSE/CSL301/2023-24/CSL301_EndSem_re.pdf', 'CSL301', 2023, 'end_sem_reexam'],
    ['.papers/ECE/ECL 312/2024-2025/ECL312-MidSem.PDF', 'ECL312', 2024, 'mid_sem'],
  ])('%s', (p, course, year, exam) => expect(paperFromPath(p)).toEqual({ course, year, exam }));
  it.each([
    'papers/CSE/CSL302/2025-26/CSL302.pdf',            // no exam
    'papers/CSE/CSL301/2023-24/CSL302_S1.pdf',         // folder and name disagree
    'papers/CSE/CSL301/2023-25/CSL301_S1.pdf',         // not an academic year
    'papers/CSE/CSL301/CSL301_S1.pdf',                 // no year
    'papers/CSE/CSL301/2023-24/CSL301_S1_re.pdf',      // the app knows no re-exam of a sessional
    'papers/CSE/CSL301/2023-24/CSL301_quiz.pdf',
  ])('does not guess: %s', (p) => expect(paperFromPath(p)).toBeUndefined());
  it('leaves out what must not come in', () => {
    const rules = { folders: [], onlyPapers: ['CSL433'] };
    expect(excluded('papers/CSE/CSL433/2023-24/S01E01.pdf', rules)).toMatch(/named like a paper/);
    expect(excluded('papers/CSE/CSL433/extras/season 1.mkv', rules)).toMatch(/named like a paper/);
    expect(excluded('papers/CSE/CSL433/2023-24/CSL433_EndSem.pdf', rules)).toBeUndefined();
    expect(excluded('Textbooks/x.pdf')).toMatch(/not ours/);
    expect(excluded('paid courses/a/b.pdf')).toMatch(/not ours/);
    expect(excluded('CSE/OS/st21ece008_report.pdf')).toMatch(/student/);
    expect(excluded('CSE/OS/notes.pdf')).toBeUndefined();
  });
  it('the report cannot start a formula in a spreadsheet', () => {
    const l: Line = { path: '=cmd|x', decision: 'ask', why: '', course: '', year: '', exam: '', sha256: '', size: 1, upload: '' };
    expect(report([l], false).csv).toContain(";'=cmd|x;");
    expect(report([l], false).text).toContain('nothing was changed');
  });
});

describe('student ID', () => {
  const at = (email: string) => studentId({ email });
  it('comes only from a student address of the college', () => {
    expect(at('st22cse001@students.example.org')).toBe('ST22CSE001');
    for (const e of ['teacher@students.example.org', 'st22cse001@example.net', 'st22cse001@students.example.org.evil.com', 'xst22cse001@students.example.org', '']) expect(at(e)).toBeUndefined();
  });
});
