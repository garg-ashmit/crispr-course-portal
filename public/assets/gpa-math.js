// The arithmetic of the GPA page, without any drawing (test/gpa.test.ts). Grades are their points: AA = 10 ... DD = 4.
export const GRADES = [['AA', 10], ['AB', 9], ['BB', 8], ['BC', 7], ['CC', 6], ['CD', 5], ['DD', 4]];
export const letter = (p) => GRADES.find(([, x]) => x === p)[0];
const sum = (l, f) => l.reduce((a, x) => a + f(x), 0);
export const creditsOf = (courses) => sum(courses, (c) => c.credits);
export const sgpaOf = (courses, grade) => { const c = creditsOf(courses); return c ? sum(courses, (x) => x.credits * grade[x.id]) / c : 0; };
/** cgpa so far over `had` credits, then a semester of `now` credits */
export const after = (cgpa, had, sgpa, now) => (had + now ? (cgpa * had + sgpa * now) / (had + now) : 0);
export const sgpaFor = (goal, cgpa, had, now) => (now ? (goal * (had + now) - cgpa * had) / now : 0);

/**
 * Grades that add up to at least `need` grade points (credits x points), as close to it as possible, spread evenly. `fixed` grades do not move; among
 * equally even answers the one closest to `was` wins. null when even AA everywhere else is not enough. exact: only `need` itself will do.
 */
export function solve(courses, need, fixed = {}, was = {}, exact = false) {
  const total = creditsOf(courses);
  if (!total) return null;
  const goal = need / total;
  const top = total * 10;
  let cost = new Array(top + 1).fill(Infinity);
  cost[0] = 0;
  const from = [];
  courses.forEach((c, i) => {
    const next = new Array(top + 1).fill(Infinity);
    const pick = new Array(top + 1).fill(0);
    const may = fixed[c.id] ? [fixed[c.id]] : GRADES.map(([, p]) => p);
    for (let s = 0; s <= top; s++) {
      if (cost[s] === Infinity) continue;
      for (const p of may) {
        const t = s + c.credits * p;
        const k = cost[s] + c.credits * (p - goal) ** 2 + (was[c.id] ? 0.02 * Math.abs(p - was[c.id]) : 0) + 0.0001 * i * p;
        if (k < next[t]) { next[t] = k; pick[t] = p; }
      }
    }
    from.push(pick);
    cost = next;
  });
  let s = Math.max(0, Math.ceil(need - 1e-9));
  while (s <= top && cost[s] === Infinity) { if (exact) return null; s++; }
  if (s > top) return null;
  const grade = {};
  for (let i = courses.length - 1; i >= 0; i--) { const p = from[i][s]; grade[courses[i].id] = p; s -= courses[i].credits * p; }
  return grade;
}

/**
 * Somebody gives one subject another grade; the others follow so that the SGPA stays exactly the same. `recent`: subjects changed before, the latest first.
 * They stay where they were put as long as that is possible; the one changed longest ago gives way first. null when the SGPA cannot be kept: such a grade
 * is not offered (see choices), so the plan never falls below what was asked for.
 */
export function move(courses, grade, recent, id, to) {
  const goal = sum(courses, (c) => c.credits * grade[c.id]);
  const hold = [id, ...recent.filter((x) => x !== id && grade[x])];
  for (let n = hold.length; n >= 1; n--) {
    const g = solve(courses, goal, Object.fromEntries(hold.slice(0, n).map((x) => [x, x === id ? to : grade[x]])), grade, true);
    if (g) return { grade: g, recent: hold.slice(0, n) };
  }
  return null;
}
/** the grades each subject can take while the SGPA stays exactly the same */
export function choices(courses, grade) {
  const goal = sum(courses, (c) => c.credits * grade[c.id]);
  return Object.fromEntries(courses.map((c) => {
    let sums = new Set([0]);
    for (const x of courses) if (x !== c) sums = new Set([...sums].flatMap((v) => GRADES.map(([, p]) => v + x.credits * p)));
    return [c.id, GRADES.map(([, p]) => p).filter((p) => sums.has(goal - c.credits * p))];
  }));
}

// ---- where does a CGPA land: a bell curve cut off at 4 and 10
export const CURVE = { from: 4, to: 10, mean: 7, sd: 1 };
export const height = (x) => Math.exp(-(((x - CURVE.mean) / CURVE.sd) ** 2) / 2);
const phi = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989422804 * Math.exp((-z * z) / 2) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return z > 0 ? 1 - d : d; };
export function share(x) {
  const z = (v) => phi((v - CURVE.mean) / CURVE.sd);
  return Math.min(1, Math.max(0, (z(x) - z(CURVE.from)) / (z(CURVE.to) - z(CURVE.from))));
}
/** among `seats` students, you included */
export function standing(x, seats) { const behind = Math.round(share(x) * (seats - 1)); return { behind, ahead: seats - 1 - behind }; }
