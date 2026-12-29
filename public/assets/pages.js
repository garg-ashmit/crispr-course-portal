// Shared by the upload pop-up and the review page: element helper, pdf.js, and a scrollable document with the live name and quote on every page.
import { mask } from '/assets/language.js';
import { playUntil } from '/assets/pong.js';

export const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else if (k in n && k !== 'list') n[k] = v; else n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter((x) => x != null && x !== false));
  return n;
};

let pdfjs;
/** `from`: an address, or { data } of a file the browser has already */
export async function openPdf(from) {
  if (!pdfjs) { pdfjs = await import('/assets/pdf.min.mjs'); pdfjs.GlobalWorkerOptions.workerSrc = '/assets/pdf.worker.min.mjs'; }
  return pdfjs.getDocument({ ...(typeof from === 'string' ? { url: from } : from), wasmUrl: '/assets/pdfjs/', isEvalSupported: false, enableXfa: false });
}
export async function drawPage(task, no, width) {
  const page = await (await (await task).promise).getPage(no);
  const v = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * Math.min(devicePixelRatio || 1, 2) });
  const c = el('canvas', { width: Math.round(v.width), height: Math.round(v.height) });
  await page.render({ canvas: c, viewport: v }).promise;
  return c;
}

/** The same, but a page that does not come (a slow or broken connection) is asked for again. `get`: the document, or a function that opens it anew. */
export async function drawAgain(get, no, width, wanted = () => true) {
  for (let i = 0; ; i++) {
    try { return await drawPage(typeof get === 'function' ? get() : get, no, width); } catch (e) {
      if (i >= 4 || !wanted()) throw e;
      await new Promise((ok) => setTimeout(ok, 400 * 2 ** i));
      if (!wanted()) throw e;
    }
  }
}

/** where the text is in the upper half of a page, as parts of its width and height; undefined when that cannot be told (a dark photo, a blank page) */
export function textBox(canvas) {
  const [w, h] = [240, Math.round((240 * canvas.height) / canvas.width)];
  const small = el('canvas', { width: w, height: h });
  const g = small.getContext('2d', { willReadFrequently: true });
  g.drawImage(canvas, 0, 0, w, h);
  const rows = Math.floor(h * 0.5);
  const d = g.getImageData(0, 0, w, rows).data;
  const light = new Uint8Array(w * rows);
  for (let i = 0; i < light.length; i++) light[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
  const paper = [...light].sort((a, b) => a - b)[Math.floor(light.length * 0.6)];
  const [cols, lines] = [new Uint32Array(w), new Uint32Array(rows)];
  let n = 0;
  // the outermost edge is left out: shadows and black borders of scans
  for (let y = Math.floor(h * 0.02); y < rows; y++) for (let x = Math.floor(w * 0.03); x < w * 0.97; x++) if (light[y * w + x] < paper - 45) { cols[x] += 1; lines[y] += 1; n += 1; }
  if (n < 60 || n > light.length * 0.35) return undefined;
  const at = (list, part) => { let k = 0; for (let i = 0; i < list.length; i++) { k += list[i]; if (k >= n * part) return i; } return list.length - 1; };
  // a page that is not A4 stands in the middle of one
  const used = canvas.classList.contains('raw') ? Math.min(1, (canvas.width / canvas.height) / (595 / 814)) : 1;
  const x = (c) => 0.5 + (c / w - 0.5) * used;
  const box = { left: Math.max(0, x(at(cols, 0.004)) - 0.02), right: Math.min(1, x(at(cols, 0.996)) + 0.03), top: at(lines, 0.004) / h };
  return box.right - box.left > 0.15 ? box : undefined;
}

/** Pages are drawn when they come into sight, so a long document costs nothing until it is scrolled. */
export class Pages {
  /** play: the first page shows a game of pong while it is loading */
  constructor(view, { play = false } = {}) { Object.assign(this, { view, play, x: 0, y: 0 }); this.hand(); }
  /** `list`: only these pages of the file, in this order (a paper inside a bundle). raw: not on A4 yet, so it is shown the way the server will put it there */
  show(task, count, list, raw) {
    this.seen?.disconnect();
    this.from = { task, raw };
    this.pan(0, 0);
    const pages = (list ?? Array.from({ length: count || 1 }, (_, n) => n + 1)).map((no, n) => el('div', { class: `pg wait ${n ? '' : 'first'}`, 'data-n': no }, el('div', { class: 'foot' })));
    this.view.replaceChildren(...pages);
    const draw = async (p) => {
      if (p.dataset.drawn) return;
      p.dataset.drawn = '1';
      p.querySelector('.again')?.remove();
      const first = p.classList.contains('first');
      const page = drawAgain(task, Number(p.dataset.n), this.sharp ? 1200 : first ? 900 : 560, () => p.isConnected);
      try { const c = await (first && this.play ? playUntil(p, page) : page); p.classList.remove('wait'); c.classList.toggle('raw', !!raw?.()); p.prepend(c); if (first && this.put && !this.put[2] && this.view.scrollLeft === this.put[0] && this.view.scrollTop === this.put[1]) this.wide(true); this.drawn?.(p); } catch {
        delete p.dataset.drawn;
        if (p.isConnected) p.append(el('button', { class: 'again', type: 'button', onclick: () => draw(p) }, 'This page did not load. Try again'));
      }
    };
    this.seen = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) draw(e.target); }), { root: this.view, rootMargin: '300px' });
    pages.forEach((p) => this.seen.observe(p));
    this.watch?.disconnect();
    if (this.onSeen) {
      // looked at: drawn, and a good part of it (or of the window) was visible
      const ok = (e) => e.isIntersecting && e.target.querySelector('canvas') && (e.intersectionRatio >= 0.4 || e.intersectionRect.height >= 0.6 * (e.rootBounds?.height ?? Infinity));
      this.watch = new IntersectionObserver((es) => es.forEach((e) => { if (ok(e)) { this.watch.unobserve(e.target); this.onSeen(Number(e.target.dataset.n)); } }), { root: this.view, threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] });
      this.drawn = (p) => { this.watch.unobserve(p); this.watch.observe(p); };           // asks again now that there is something to see
      pages.forEach((p) => this.watch.observe(p));
    }
  }
  /** the same pages again from another version of the file, one by one in place */
  async redraw() {
    const { task, raw } = this.from;
    for (const p of this.view.querySelectorAll('.pg')) {
      const old = p.querySelector('canvas:not(.pong)');
      if (!old) continue;                                          // not drawn yet: it comes from the new version anyway
      const c = await drawAgain(task, Number(p.dataset.n), old.width / Math.min(devicePixelRatio || 1, 2), () => old.isConnected).catch(() => null);
      if (c && old.isConnected) { c.classList.toggle('raw', !!raw?.()); old.replaceWith(c); }
    }
  }
  /** wide: the top of the first page as large as its lines allow, without cutting them off; it can be scrolled and pulled around */
  wide(on) {
    const v = this.view;
    v.classList.toggle('wide', on);
    if (!on) { v.scrollTo({ top: 0, left: 0, behavior: 'instant' }); this.put = null; return; }
    const c = v.querySelector('.pg.first canvas:not(.pong)');
    const t = (c && textBox(c)) || { left: 0.09, right: 0.91, top: 0 };
    const room = v.clientWidth;
    const width = Math.min(room * 1.9, Math.max(room - 32, (room - 32) / (t.right - t.left)));
    v.style.setProperty('--w', `${width}px`);
    v.scrollTo({ top: Math.max(0, t.top * width * (842 / 595) - 20), left: Math.max(0, 16 + (t.left + t.right) / 2 * width - room / 2), behavior: 'instant' });
    this.put = [v.scrollLeft, v.scrollTop, !!c];
  }
  foot(name, quote) {
    this.view.querySelectorAll('.foot').forEach((n) => n.replaceChildren(el('i', {}, mask(quote.trim())), el('b', {}, `-${mask(name.trim())}`)));
  }
  /** While typing, the lower right corner of the first page comes close. */
  zoom(on) {
    const p = this.view.querySelector('.pg.first');
    if (!p) return;
    if (on) this.view.scrollTo({ top: p.offsetTop + p.offsetHeight - this.view.clientHeight + 40, behavior: 'instant' });
    else if (this.view.classList.contains('zoomed')) this.view.scrollTo({ top: 0, behavior: 'smooth' });
    this.view.classList.toggle('zoomed', on);
    this.pan(0, 0);
  }
  /** While the corner is close, the page can be pulled around like a map, so that the start of the line can be seen too. */
  pan(x, y) {
    const p = this.view.querySelector('.pg.first');
    const near = this.view.classList.contains('zoomed');
    this.view.classList.toggle('moved', near && !!(x || y));
    if (!p) return;
    const z = Number(getComputedStyle(this.view).getPropertyValue('--z')) || 1.9;
    const most = (edge) => Math.max(0, 16 - edge);                // until the other edge of the page is in sight
    this.x = near ? Math.min(most(p.offsetLeft + p.offsetWidth * (1 - z)), Math.max(0, x)) : 0;
    this.y = near ? Math.min(most(p.offsetTop - this.view.scrollTop + p.offsetHeight * (1 - z)), Math.max(0, y)) : 0;
    p.style.setProperty('--x', `${this.x}px`);
    p.style.setProperty('--y', `${this.y}px`);
  }
  hand() {
    const v = this.view;
    const near = () => v.classList.contains('zoomed');
    const wide = () => v.classList.contains('wide');
    let from = null;
    let pull = null;
    // the field keeps the cursor: otherwise the page would go back to its place
    v.addEventListener('mousedown', (e) => { if (near() || wide()) e.preventDefault(); });
    v.addEventListener('pointerdown', (e) => { if (wide() && e.pointerType === 'mouse' && !e.button && !e.target.closest('button')) { pull = [e.clientX + v.scrollLeft, e.clientY + v.scrollTop]; v.setPointerCapture(e.pointerId); v.classList.add('held'); return; } if (!near() || e.button) return; from = [e.clientX - this.x, e.clientY - this.y]; v.setPointerCapture(e.pointerId); v.classList.add('held'); });
    v.addEventListener('pointermove', (e) => { if (pull) v.scrollTo({ left: pull[0] - e.clientX, top: pull[1] - e.clientY, behavior: 'instant' }); if (from) this.pan(e.clientX - from[0], e.clientY - from[1]); });
    for (const t of ['pointerup', 'pointercancel']) v.addEventListener(t, () => { from = pull = null; v.classList.remove('held'); });
    v.addEventListener('wheel', (e) => { if (!near()) return; e.preventDefault(); const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY]; this.pan(this.x - dx, this.y - dy); }, { passive: false });
  }
  close() { this.seen?.disconnect(); this.watch?.disconnect(); }
}
