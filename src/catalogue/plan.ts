import { ID_PREFIX } from '../content/college.js';

/**
 * What a student takes in every semester, with credits: an example with six branches, elective places included.
 * Where a scheme gives a choice, semester 7 is project plus electives and semester 8 the internship. "3/4" credits count as 3; the calculator lets people
 * change everything. The sums are checked in test/gpa.test.ts.
 */
const RAW: Record<string, string[]> = {
  CSE: ['MAL103 4, BEL102 4, ASL101 4, CSL101 4, ECL101 4, SAP101 0, HUL102 2', 'MAL104 4, ECL102 4, CSL102 4, CSL103 4, HUL101 3, BEL101 4', 'MAL201 4, CSL202 4, CSL203 3, CSL210 3, CSP201 2, ECL202 4',
    'CSL205 4, CSL206 3, CSL207 4, CSL208 4, CSL204 4, CSP202 2', 'CSL301 4, CSL302 4, CSL303 4, =Open course I 3, =Elective I 3', 'CSL304 4, CSL305 4, =Open course II 3, =Elective II 3, =Elective III 4',
    'CSD401 8, =Elective IV 3, =Elective V 3, =Elective VI 3, =Elective VII 3, =Open course III 3', 'CSD402 8'],
  CSA: ['MAL105 4, CSL110 3, CSL101 4, CSL111 2, ECL103 4, HUL102 0, SAP101 0', 'MAL106 4, MAL107 4, CSL102 4, CSL103 4, HUL101 3, CSP201 2', 'CSL202 4, CSL210 3, CSL204 4, CSL216 3, CSL203 3, HUL103 3, CSP203 2',
    'CSL422 4, CSL205 4, CSL206 3, CSL207 4, CSL301 4, CSL214 2, CSP204 2', 'CSL421 4, CSL433 4, CSL308 4, CSL302 4, =Open course I 3, CSD301 3', 'CSL454 4, CSL446 3, CSL317 3, =Open course II 3, CSL318 3, CSD302 3',
    'CSD401 8, =Elective I 3, =Elective II 3, =Elective III 4, =Open course III 3', 'CSD402 8'],
  CSD: ['MAL105 4, CSL109 4, HUL304 3, CSL101 4, HUL101 3, SAP101 0, HUL102 0', 'MAL107 4, MAL106 4, CSL102 4, CSP101 2, ECL103 4, HUL103 3', 'MAL202 4, CSL202 4, CSL204 4, CSL210 3, CSP205 2, CSL214 2',
    'CSL205 4, CSL207 4, CSL215 4, CSL216 3, CSL217 3, CSP206 2', 'CSL422 4, CSL311 4, CSL301 4, CSL421 4, CSL302 4, CSP301 2, CSD301 3', 'CSL313 4, CSL444 4, CSL436 4, CSL314 3, =Open course I 3, CSD302 3',
    'CSD401 8, =Elective I 3, =Elective II 3, =Elective III 4, =Open course II 3', 'CSD402 8'],
  CSH: ['MAL103 4, CSL106 2, CSL101 4, BEL101 4, SAP101 0, HUL101 3, CSL107 2', 'MAL104 4, ASL103 3, CSL102 4, CSL103 4, CSL108 2, HUL102 0, ECL103 4', 'CSL204 4, CSL211 3, CSL202 4, CSL212 3, CSL210 3, CSP201 2',
    'CSL205 4, CSL207 4, CSL432 3, CSL213 3, MAL201 4, CSP202 2', 'CSL302 4, CSL431 3, CSL303 4, CSL306 4, CSL301 4, =Open course I 3', 'CSL307 4, CSL308 4, CSL309 3, CSL310 4, =Open course II 3, CSD301 3',
    'CSD401 8, =Elective I 3, =Elective II 3, =Elective III 3, =Elective IV 3, =Open course III 3', 'CSD402 8'],
  ECE: ['MAL103 4, BEL102 4, BEL101 4, CSL101 4, ECL101 4, HUL101 3', 'MAL104 4, ASL101 4, ECL102 4, CSL102 4, HUL102 2, CSL103 4, SAP101 0', 'MAL201 4, ECL201 4, ECL202 4, ECL203 4, ECL204 4, CSP201 2',
    'ECL205 4, ECL206 4, ECL207 3, ECL208 3, ECL209 3, CSP202 2', 'ECL303 4, ECL307 3, ECL308 4, ECL320 4, =Open course I 3', 'ECL311 4, ECL312 4, ECD302 1, =Open course II 3, =Elective I 3, =Elective II 4',
    'ECD403 8, =Elective III 3, =Elective IV 3, =Elective V 3, =Elective VI 3, =Open course III 3', 'ECD402 8'],
  ECI: ['MAL108 4, ECL110 4, ECL104 4, CSL101 4, ECL105 4, HUL102 2, SAP101 0', 'ECL106 4, CSL102 4, ECL107 4, ECP101 2, MAL201 4, ECL109 3, HUL101 3', 'ECL211 4, CSL202 4, ECL212 4, ECP201 2, =Programming Techniques for IoT 3, ECL213 3',
    'ECL214 4, ECL215 4, ECL216 4, ECL217 4, CSL301 4, ECP202 2', 'ECL315 4, ECL308 4, =Elective I 3, =Elective II 4, =Elective III 4, =Open course I 3', 'ECL316 3, =Elective IV 4, =Elective V 4, =Fractal course 1 1, =Fractal course 2 1, =Fractal course 3 1, ECD301 3, =Open course II 3',
    'ECD406 8, =Elective VI 3, =Elective VII 3, =Open course III 3', 'ECD407 8'],
};
export interface Planned { code: string; title: string; credits: number }
export const PLAN: Record<string, Planned[][]> = Object.fromEntries(Object.entries(RAW).map(([p, sems]) => [p, sems.map((s) => s.split(', ').map((x) => {
  const k = x.lastIndexOf(' ');
  const name = x.slice(0, k);
  return { code: name.startsWith('=') ? '' : name, title: name.startsWith('=') ? name.slice(1) : '', credits: Number(x.slice(k + 1)) };
}))]));

/** Seats of one year, all branches: the group a student is compared with. */
export const SEATS = 648;

/**
 * Branch and semester from a student ID like ST23CSE042. The year ends in May and the next one starts in August, so August to December is an odd semester and
 * January to May an even one; in June and July the coming semester is meant. The server's clock is UTC, the college's is five and a half hours ahead.
 */
export function studentOf(id: string, now: Date): { programme: string; semester: number } | undefined {
  const m = new RegExp(`^${ID_PREFIX}(\\d{2})(CSE|CSA|CSD|CSH|ECE|ECI)\\d{2,4}$`, 'i').exec(id.trim());
  if (!m) return undefined;
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  const month = ist.getUTCMonth() + 1;
  const years = ist.getUTCFullYear() - (2000 + Number(m[1]));
  return { programme: m[2]!.toUpperCase(), semester: Math.min(8, Math.max(1, years * 2 + (month <= 5 ? 0 : 1))) };
}
