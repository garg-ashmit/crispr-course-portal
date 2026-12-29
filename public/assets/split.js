// The strip at the bottom of the upload window: which pages of a file belong to which paper. Pure client side; the server cuts when the uploader goes on.
import { Cuts } from '/assets/cuts.js';
import { drawAgain, el } from '/assets/pages.js';
import { playUntil } from '/assets/pong.js';

const COLOURS = ['#1fae98', '#3f8fc4', '#c77d1a', '#8a5fc0', '#c4527a', '#5d8a2f'];

export class Strip {
  /** onChange(): the caller looks at `ready` (scrolled to the end) and `parts` */
  constructor({ task, count, onChange }) {
    Object.assign(this, { task, count, onChange, cuts: new Cuts(count), maybe: [], at: 1, seen: false, one: false, touched: false, thumbs: new Map() });
    this.preview = el('div', { class: 'big', 'aria-live': 'polite' });
    this.bar = el('div', { class: 'bigbar' });
    this.row = el('div', { class: 'strip', tabIndex: 0, role: 'group', 'aria-label': 'Pages. Arrow keys choose a page, Enter starts a new paper with it, Delete removes it.' });
    this.row.addEventListener('scroll', () => this.look(), { passive: true });
    this.row.addEventListener('wheel', (e) => { if (!e.deltaX && this.row.scrollWidth > this.row.clientWidth) { e.preventDefault(); this.row.scrollLeft += e.deltaY; } }, { passive: false });
    this.row.addEventListener('keydown', (e) => this.key(e));
    this.see = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) this.draw(e.target); }), { root: this.row, rootMargin: '0px 400px' });
    this.paint();
    this.show(1);
  }
  get parts() { return this.cuts.parts; }
  /** what the app found; ignored once the uploader has changed something */
  suggest(starts, maybe) {
    this.maybe = maybe;
    if (!this.touched) { const c = new Cuts(this.count, starts); if (this.one) this.split = c; else this.cuts = c; this.seen = false; }
    this.paint();
  }
  /** "This is one paper": really joined, so its pages can still be moved. Unticking brings the cuts back. */
  single(on) {
    this.one = on;
    if (on) { this.split = this.cuts; this.cuts = new Cuts(this.count); this.cuts.parts = [this.split.parts.flat()]; this.cuts.removed = [...this.split.removed]; }
    else this.cuts = this.split;
    if (this.cuts.removed.includes(this.at)) this.show(this.cuts.parts[0][0]);
    this.paint();
  }
  change(fn) { this.touched = true; fn(this.cuts); if (this.cuts.removed.includes(this.at)) this.show(this.cuts.parts.flat().find((p) => p > this.at) ?? this.cuts.parts.flat().at(-1)); this.paint(); }
  look() { if (!this.seen && this.row.clientWidth && this.row.scrollLeft + this.row.clientWidth >= this.row.scrollWidth - 12) { this.seen = true; this.onChange(); } }
  close() { this.closed = true; this.see.disconnect(); }

  key(e) {
    const list = this.parts.flat();
    const i = list.indexOf(this.at);
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); const p = list[i + (e.key === 'ArrowRight' ? 1 : -1)]; if (p) { this.show(p); this.thumbs.get(p)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } }
    else if (e.key === 'Delete') { e.preventDefault(); this.change((c) => c.remove(this.at)); }
    else if (e.key === 'Enter' && e.target === this.row && !this.one) { e.preventDefault(); const [n, k] = this.cuts.where(this.at); this.change((c) => (k ? c.cutBefore(this.at) : n ? c.join(n - 1) : 0)); }
  }
  thumb(p) {
    let t = this.thumbs.get(p);
    if (!t) {
      t = el('div', { class: 'th', role: 'button', draggable: true, 'aria-label': `Page ${p}`, onclick: () => { this.show(p); this.row.focus({ preventScroll: true }); } }, el('span', {}, p));
      t.dataset.p = p;
      t.addEventListener('dragstart', (e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-page', String(p)); t.classList.add('drag'); });
      t.addEventListener('dragend', () => t.classList.remove('drag'));
      const side = (e) => { const r = t.getBoundingClientRect(); return e.clientX > r.left + r.width / 2; };
      t.addEventListener('dragover', (e) => { if (!e.dataTransfer.types.includes('text/x-page')) return; e.preventDefault(); e.stopPropagation(); t.classList.toggle('after', side(e)); t.classList.toggle('before', !side(e)); });
      t.addEventListener('dragleave', () => t.classList.remove('before', 'after'));
      t.addEventListener('drop', (e) => { const from = Number(e.dataTransfer.getData('text/x-page')); t.classList.remove('before', 'after'); if (!from) return; e.preventDefault(); e.stopPropagation(); const a = side(e); this.change((c) => c.put(from, p, a)); this.show(from); });
      this.thumbs.set(p, t);
      this.see.observe(t);
    }
    t.classList.toggle('on', p === this.at);
    return t;
  }
  async draw(t) {
    if (t.dataset.drawn) return;
    t.dataset.drawn = '1';
    try { t.prepend(await drawAgain(this.task, Number(t.dataset.p), 96, () => t.isConnected)); } catch { delete t.dataset.drawn; }
  }
  paint() {
    const x = this.row.scrollLeft;
    const focused = this.row.contains(document.activeElement);
    const btn = (cls, text, label, fn) => el('button', { class: cls, type: 'button', title: label, 'aria-label': label, tabIndex: -1, onclick: () => this.change(fn) }, text);
    const parts = this.parts;
    const kids = [];
    parts.forEach((p, i) => {
      if (i) {
        kids.push(el('div', { class: 'joint' }, btn('mv', '→', `Move page ${parts[i - 1].at(-1)} to paper ${i + 1}`, (c) => c.right(i - 1)), btn('mv', '←', `Move page ${p[0]} to paper ${i}`, (c) => c.left(i - 1)), btn('jn', 'Join', `Papers ${i} and ${i + 1} are one paper`, (c) => c.join(i - 1))));
      }
      const pages = [];
      p.forEach((n, k) => {
        if (k) pages.push(this.one ? el('i', { class: 'sp' }) : btn(`snip ${this.maybe.includes(n) ? 'ask' : ''}`, '✂', this.maybe.includes(n) ? `Does a new paper start with page ${n}? Click to cut here` : `A new paper starts with page ${n}`, (c) => c.cutBefore(n)));
        pages.push(this.thumb(n));
      });
      const g = el('div', { class: 'part' }, el('small', {}, this.one ? 'One paper' : `Paper ${i + 1}`), el('div', {}, pages));
      g.style.setProperty('--c', COLOURS[i % COLOURS.length]);
      kids.push(g);
    });
    if (this.cuts.removed.length) kids.push(el('div', { class: 'part bin' }, el('small', {}, 'Removed'), el('div', {}, this.cuts.removed.map((n) => btn('back', `Put back page ${n}`, `Put back page ${n}`, (c) => c.restore(n))))));
    this.row.replaceChildren(...kids);
    this.row.scrollLeft = x;
    if (focused) this.row.focus({ preventScroll: true });
    this.label();
    requestAnimationFrame(() => this.look());
    this.onChange();
  }
  label() {
    const list = this.parts.flat();
    const i = list.indexOf(this.at);
    const n = this.parts.findIndex((p) => p.includes(this.at)) + 1;
    const b = (text, off, fn) => el('button', { type: 'button', disabled: off, onclick: () => this.change(fn) }, text);
    const focus = [...this.bar.children].indexOf(document.activeElement);
    this.bar.replaceChildren(el('span', {}, this.one ? `Page ${this.at}` : `Page ${this.at}, paper ${n}`), b('← Move', i === 0, (c) => c.step(this.at, -1)), b('Move →', i === list.length - 1, (c) => c.step(this.at, 1)), b('Remove page', list.length < 2, (c) => c.remove(this.at)));
    if (focus > 0) this.bar.children[focus].focus();
  }
  async show(p) {
    this.at = p;
    this.thumbs.forEach((t, n) => t.classList.toggle('on', n === p));
    this.label();
    const wanted = () => this.at === p && !this.closed;
    const page = drawAgain(this.task, p, 620, wanted);
    let sheet;
    // nothing there yet: an empty sheet with the game, instead of nothing at all
    if (!this.preview.querySelector('canvas:not(.pong)')) this.preview.replaceChildren(sheet = el('div', { class: 'sheet0' }));
    try { const c = await (sheet ? playUntil(sheet, page) : page); if (wanted()) this.preview.replaceChildren(c); } catch {
      if (wanted()) this.preview.replaceChildren(el('div', { class: 'sheet0' }, el('button', { class: 'again', type: 'button', onclick: () => { this.preview.replaceChildren(); this.show(p); } }, 'This page did not load. Try again')));
    }
  }
}
