/**
 * What is different at every college: how a student ID looks, which mail address proves it, and what stands at the top of a question paper.
 * All settings (RUNBOOK.txt, YOUR COLLEGE); the defaults belong to nobody.
 */
const list = (v: string | undefined, fallback: string) => (v || fallback).split(';').map((x) => x.trim()).filter(Boolean);

const prefix = (process.env.STUDENT_ID_PREFIX || 'ST').toUpperCase();
if (!/^[A-Z]{1,4}$/.test(prefix)) throw new Error('STUDENT_ID_PREFIX must be 1 to 4 letters');
/** prefix, year of admission, branch, number: ST23CSE042 */
export const ID = `${prefix}\\d{2}[A-Z]{3}\\d{3}`;
export const ID_PREFIX = prefix;
export const MAIL_DOMAIN = (process.env.STUDENT_MAIL_DOMAIN || 'students.example.org').toLowerCase();
export const COLLEGE_NAMES = list(process.env.COLLEGE_NAMES, 'Example Institute of Technology; Example Institute');
/** the longer words of the name, cut short: a scan often loses the end of a word */
export const COLLEGE_WORDS = new RegExp([...new Set(COLLEGE_NAMES.flatMap((n) => n.toLowerCase().match(/[a-z]{4,}/g) ?? []).map((w) => w.slice(0, 8)))].join('|') || '(?!)', 'gi');
