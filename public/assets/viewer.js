// Reads a published file on its page: PDF, pictures, Word and PowerPoint. Everything is drawn in the visitor's browser. Word and PowerPoint files come from
// other people: they are drawn inside a shadow root, so their styles stay there, and the page's rules (CSP) keep scripts and foreign addresses out.
import { drawPage, el, openPdf } from '/assets/pages.js';

const script = (src) => new Promise((ok, no) => { document.head.append(el('script', { src, onload: ok, onerror: () => no(new Error('not loaded')) })); });
const STEPS = [0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3];

export async function start(box) {
  if (box.dataset.started) return;
  box.dataset.started = '1';
  const { kind, src, pages, title } = box.dataset;
  // the first page is on the screen at once, as a small picture, until the sharp one is drawn
  const first = kind === 'pdf' ? box.querySelector('.first') : null;
  const body = el('div', { class: 'vbody', tabIndex: 0, 'aria-label': title }, first);
  const now = el('span', { role: 'status' });
  let zoom = 1;
  let apply = () => undefined;
  const set = (z) => { zoom = Math.min(3, Math.max(0.5, z)); now.textContent = `${Math.round(zoom * 100)}%`; apply(); };
  const step = (d) => set(d > 0 ? STEPS.find((s) => s > zoom + 0.01) ?? 3 : STEPS.findLast((s) => s < zoom - 0.01) ?? 0.5);
  const b = (text, label, fn) => el('button', { type: 'button', title: label, 'aria-label': label, onclick: fn }, text);
  const where = el('span', {});
  box.replaceChildren(el('div', { class: 'vbar' }, where, el('span', { class: 'gap' }), b('−', 'Smaller', () => step(-1)), now, b('+', 'Larger', () => step(1)), b('Fit', 'Fit the width', () => set(1)),
    document.fullscreenEnabled ? b('Full screen', 'Full screen', () => (document.fullscreenElement ? document.exitFullscreen() : box.requestFullscreen())) : ''), body);
  body.addEventListener('keydown', (e) => { if (e.key === '+' || e.key === '=') step(1); else if (e.key === '-') step(-1); else if (e.key === '0') set(1); else return; e.preventDefault(); });
  const width = (max) => Math.max(240, Math.min(max, body.clientWidth - 36));
  try {
    if (kind === 'pdf') apply = await pdf({ body, where, src, count: Number(pages), width: () => width(900) * zoom });
    else if (kind === 'image') {
      const img = el('img', { src, alt: title });
      await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('not a picture')); });
      body.replaceChildren(img);
      apply = () => { img.style.width = `${Math.min(width(1100), img.naturalWidth) * zoom}px`; };
    } else apply = await office({ body, where, src, kind, zoom: () => zoom });
    set(1);
    let last = body.clientWidth;
    new ResizeObserver(() => { if (box.isConnected && Math.abs(body.clientWidth - last) > 20) { last = body.clientWidth; apply(); } }).observe(body);
  } catch { box.replaceChildren(el('p', { class: 'muted' }, 'This file cannot be shown here. Please download it.')); }
}

async function pdf({ body, where, src, count, width }) {
  const task = openPdf(src);
  const doc = await (await task).promise;
  const n = doc.numPages || count;
  const v = (await doc.getPage(1)).getViewport({ scale: 1 });
  const small = body.querySelector('.first');
  const sheets = Array.from({ length: n }, (_, i) => el('div', { class: 'sheetp', 'data-n': i + 1 }));
  if (small) { small.className = 'under'; sheets[0].append(small); }
  const go = el('input', { type: 'number', min: 1, max: n, value: 1, 'aria-label': 'Page', onchange: () => { const p = sheets[Math.min(n, Math.max(1, Number(go.value) || 1)) - 1]; body.scrollTo({ top: p.offsetTop - body.offsetTop - 10 }); } });
  where.replaceChildren('Page ', go, ` of ${n}`);
  body.replaceChildren(...sheets);
  const draw = async (p) => {
    const w = Math.round(width());
    if (p.dataset.w === String(w)) return;
    p.dataset.w = String(w);
    try { const c = await drawPage(task, Number(p.dataset.n), w); if (p.dataset.w === String(w)) p.replaceChildren(c); } catch { p.dataset.w = ''; }
  };
  const near = new Set();
  const see = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { near.add(e.target); draw(e.target); } else near.delete(e.target); }), { root: body, rootMargin: '600px' });
  sheets.forEach((p) => see.observe(p));
  body.addEventListener('scroll', () => {
    const mid = body.scrollTop + body.offsetTop + body.clientHeight / 3;
    const at = sheets.findLast((p) => p.offsetTop <= mid) ?? sheets[0];
    if (document.activeElement !== go) go.value = at.dataset.n;
  }, { passive: true });
  let later;
  return () => {
    const share = body.scrollTop / Math.max(1, body.scrollHeight);                     // stay at the same place of the text
    sheets.forEach((p) => { p.style.width = `${width()}px`; p.style.height = `${(width() * v.height) / v.width}px`; });
    body.scrollTop = share * body.scrollHeight;
    clearTimeout(later);
    later = setTimeout(() => near.forEach(draw), 120);                                  // sharp again after the last click
  };
}

async function office({ body, where, src, kind, zoom }) {
  const file = await fetch(src);
  if (!file.ok) throw new Error('not there');
  const data = await file.arrayBuffer();
  const host = el('div', { class: 'office' });
  const root = host.attachShadow({ mode: 'open' });
  body.replaceChildren(host);
  const inside = el('div', {});
  root.append(inside);
  if (kind === 'word') {
    if (!window.docx) { await script('/assets/jszip.min.js'); await script('/assets/docx-preview.min.js'); }
    const styles = el('div', {});
    root.prepend(styles, el('style', {}, '.docx-wrapper{background:none!important;padding:0!important}.docx-wrapper>section.docx{margin-bottom:16px!important;box-shadow:0 2px 14px rgba(13,27,29,.18)!important;max-width:100%}'));
    await window.docx.renderAsync(data, inside, styles, { ignoreFonts: true, renderAltChunks: false, renderComments: false, useBase64URL: false });
    where.textContent = 'Word document';
  } else {
    const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import('/assets/pptx-renderer.js');
    const v = await PptxViewer.open(data, inside, { zipLimits: RECOMMENDED_ZIP_LIMITS, lazySlides: true, lazyMedia: true });
    const n = v.slideCount ?? v.presentation?.slides?.length;
    where.textContent = n ? `${n} slide${n === 1 ? '' : 's'}` : 'Slides';
  }
  return () => { host.style.zoom = zoom(); };
}
