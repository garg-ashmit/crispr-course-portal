import { describe, expect, it } from 'vitest';
import { PLAN, studentOf } from '../src/catalogue/plan.js';

const m = (await import(new URL('../public/assets/gpa-math.js', import.meta.url).href)) as any;
const list = (...credits: number[]) => credits.map((c, i) => ({ id: `s${i}`, credits: c }));

describe('semester plans', () => {
  it('adds up to the subtotals of the example', () => {
    const sums = Object.fromEntries(Object.entries(PLAN).map(([p, s]) => [p, s.map((l) => l.reduce((a, c) => a + c.credits, 0))]));
    expect(sums).toEqual({
      CSE: [22, 23, 20, 21, 18, 18, 23, 8], CSA: [17, 21, 22, 23, 22, 19, 21, 8], CSD: [18, 21, 19, 20, 25, 21, 21, 8],
      CSH: [19, 21, 19, 20, 22, 21, 23, 8], ECE: [23, 22, 22, 19, 18, 19, 23, 8], ECI: [22, 24, 20, 22, 22, 20, 17, 8],
    });
  });
  it('reads branch and semester from the student ID: the year runs from August to May', () => {
    const at = (d: string, id = 'ST23CSE042') => studentOf(id, new Date(`${d}T12:00:00Z`))?.semester;
    expect([at('2023-08-01'), at('2023-12-20'), at('2024-01-05'), at('2024-05-31'), at('2024-06-01'), at('2024-07-31'), at('2024-08-02'), at('2026-12-15'), at('2027-04-01')]).toEqual([1, 1, 2, 2, 3, 3, 3, 7, 8]);
    expect([at('2023-06-10'), at('2029-01-01')]).toEqual([1, 8]);                                      // before the first day, and long after the last
    expect(studentOf('ST23CSE042', new Date('2024-05-31T19:00:00Z'))?.semester).toBe(3);               // already June in India
    expect(studentOf('st24eci007', new Date('2026-12-15'))).toEqual({ programme: 'ECI', semester: 5 });
    for (const x of ['STUDENT', 'ST23XYZ001', 'TARA', 'MX23CSE001']) expect(studentOf(x, new Date())).toBeUndefined();
  });
});

describe('grades', () => {
  it('goes from SGPA to CGPA and back', () => {
    expect(m.after(8, 45, 9, 20)).toBeCloseTo(8.3077, 4);
    expect(m.sgpaFor(m.after(7.61, 86, 8.4, 18), 7.61, 86, 18)).toBeCloseTo(8.4, 10);
    expect(m.after(0, 0, 8.2, 22)).toBeCloseTo(8.2, 10);
  });
  it('takes the nearest possible SGPA that is not lower, spread evenly', () => {
    const c = list(4, 4, 4, 3, 3, 2);
    let sums = new Set([0]); for (const x of c) sums = new Set([...sums].flatMap((v) => [4, 5, 6, 7, 8, 9, 10].map((p) => v + p * x.credits)));   // every total there is
    const real = [...sums].sort((a, b) => a - b);
    for (let i = 400; i <= 1000; i++) {
      const t = i / 100; const g = m.solve(c, t * 20);
      expect(m.sgpaOf(c, g) * 20).toBeCloseTo(real.find((v) => v >= t * 20 - 1e-6)!, 6);
      const p = Object.values(g) as number[]; expect(Math.max(...p) - Math.min(...p)).toBeLessThanOrEqual(3);
    }
    const four = list(4, 4, 4, 4); const g = m.solve(four, 8.6 * 16);                                   // only steps of 0.25 exist
    expect(m.sgpaOf(four, g)).toBe(8.75); expect(Object.values(g).sort()).toEqual([8, 9, 9, 9]);
    expect(m.solve(four, 161)).toBeNull(); expect(Object.values(m.solve(four, 160))).toEqual([10, 10, 10, 10]);
  });
  it('keeps the SGPA when one subject moves, and leaves the latest changes alone', () => {
    const c = list(4, 4, 4, 4, 3, 3); let g = m.solve(c, 8 * 22); const points = (x: any) => c.reduce((a, y) => a + y.credits * x[y.id], 0); const goal = points(g);
    let r = m.move(c, g, [], 's0', 10); expect(points(r.grade)).toBe(goal); expect(r.grade.s0).toBe(10);
    r = m.move(c, r.grade, r.recent, 's1', 5); expect(points(r.grade)).toBe(goal); expect([r.grade.s0, r.grade.s1]).toEqual([10, 5]); expect(r.recent).toEqual(['s1', 's0']);
    r = m.move(c, r.grade, r.recent, 's2', 4); expect(r.grade.s2).toBe(4); expect(points(r.grade)).toBe(goal); expect(r.recent.slice(0, 2)).toEqual(['s2', 's1']);
    // three held at once is still possible or the oldest gives way; the SGPA is the same either way
    const n = m.choices(c, r.grade).s3.at(-1); r = m.move(c, r.grade, r.recent, 's3', n); expect(points(r.grade)).toBe(goal); expect(r.grade.s3).toBe(n); expect(r.recent[0]).toBe('s3');
  });
  it('never leaves the SGPA that was asked for, whatever is clicked', () => {
    const top = list(4, 4, 3); const all = m.solve(top, 110);
    expect(m.choices(top, all)).toEqual({ s0: [10], s1: [10], s2: [10] }); expect(m.move(top, all, [], 's0', 9)).toBeNull();      // 10.00: only AA
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (const c of [list(4, 4, 4, 4, 3, 3), list(4, 4, 4, 4, 4, 2), list(8, 3, 3, 3, 3, 3), list(8)]) for (const target of [4, 6.37, 8, 9.6, 10]) {
      const now = m.creditsOf(c); let g = m.solve(c, target * now); let recent: string[] = []; const real = m.sgpaOf(c, g); expect(real).toBeGreaterThanOrEqual(target - 1e-9);
      for (let i = 0; i < 40; i++) {
        const id = `s${rnd(c.length)}`; const can = m.choices(c, g)[id]; expect(can).toContain(g[id]);
        for (const p of [4, 5, 6, 7, 8, 9, 10]) expect(m.move(c, g, recent, id, p) !== null).toBe(can.includes(p));               // grey exactly when impossible
        const p = can[rnd(can.length)]; const r = m.move(c, g, recent, id, p); g = r.grade; recent = r.recent; expect(g[id]).toBe(p); expect(m.sgpaOf(c, g)).toBeCloseTo(real, 9);
      }
    }
  });
  it('places a CGPA on the curve', () => {
    expect(m.share(4)).toBe(0); expect(m.share(10)).toBe(1); expect(m.share(7)).toBeCloseTo(0.5, 6); expect(m.share(8)).toBeCloseTo(0.8427, 3);
    for (const x of [4, 6.3, 7, 9.1, 10]) { const s = m.standing(x, 648); expect(s.behind + s.ahead).toBe(647); }
    expect(m.standing(10, 648)).toEqual({ behind: 647, ahead: 0 });
  });
});
