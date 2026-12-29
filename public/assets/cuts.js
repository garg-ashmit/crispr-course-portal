// Which pages of a file belong to which paper: the rules only, no drawing (test/split.test.ts).
/** parts = lists of 1-based pages in reading order. */
export class Cuts {
  constructor(count, starts = [1]) {
    this.count = count;
    this.removed = [];
    this.parts = [];
    for (let p = 1; p <= count; p++) { if (p === 1 || starts.includes(p)) this.parts.push([]); this.parts.at(-1).push(p); }
  }
  where(page) { for (const [i, p] of this.parts.entries()) { const k = p.indexOf(page); if (k >= 0) return [i, k]; } return null; }
  tidy() { this.parts = this.parts.filter((p) => p.length); }
  /** a click between two pages of one paper: a new paper starts with `page` */
  cutBefore(page) { const [i, k] = this.where(page); if (k) this.parts.splice(i, 1, this.parts[i].slice(0, k), this.parts[i].slice(k)); }
  /** papers i and i + 1 are one */
  join(i) { this.parts.splice(i, 2, [...this.parts[i], ...this.parts[i + 1]]); }
  /** the last page of paper i becomes the first page of the next one */
  right(i) { this.parts[i + 1].unshift(this.parts[i].pop()); this.tidy(); }
  /** the first page of paper i + 1 becomes the last page of paper i */
  left(i) { this.parts[i].push(this.parts[i + 1].shift()); this.tidy(); }
  /** one step in reading order; at the edge of a paper it changes to the neighbour */
  step(page, by) {
    const [i, k] = this.where(page);
    const p = this.parts[i];
    if (p[k + by] !== undefined) [p[k], p[k + by]] = [p[k + by], p[k]];
    else if (this.parts[i + by]) { p.splice(k, 1); if (by > 0) this.parts[i + 1].unshift(page); else this.parts[i - 1].push(page); this.tidy(); }
  }
  /** dragged next to another page */
  put(page, target, after) {
    if (page === target) return;
    const [i, k] = this.where(page);
    this.parts[i].splice(k, 1);
    const [j, m] = this.where(target);
    this.parts[j].splice(m + (after ? 1 : 0), 0, page);
    this.tidy();
  }
  remove(page) {
    if (this.parts.flat().length < 2) return;
    const [i, k] = this.where(page);
    this.parts[i].splice(k, 1);
    this.removed = [...this.removed, page].sort((a, b) => a - b);
    this.tidy();
  }
  /** back behind the nearest earlier page */
  restore(page) {
    this.removed = this.removed.filter((x) => x !== page);
    const before = this.parts.flat().filter((x) => x < page).sort((a, b) => b - a)[0];
    if (before === undefined) this.parts[0].unshift(page); else { const [i, k] = this.where(before); this.parts[i].splice(k + 1, 0, page); }
  }
}
