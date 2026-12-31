// Every moderation page: the review panel, the pop-up with card mode, undo, fixing cuts, and the reading queue.
// Pages are rendered here in the browser; every decision is checked again by the server.
import { hasBlocked } from '/assets/language.js';
import { fits } from '/assets/line.js';
import { Pages, el, openPdf } from '/assets/pages.js';

const { csrf, code, until } = document.getElementById('mod').dataset;
/** Inside the portal the sign-in is renewed every few minutes. That needs one look at Crispr One: done between two files, and the pop-up opens again where it was. */
const over = () => Number(until) > 0 && Date.now() > Number(until) - 75_000;
const renew = (id) => { const u = new URL(location.href); if (id) u.searchParams.set('open', id); else u.searchParams.delete('open'); location.replace(u); };
const ask = document.querySelector('.ask');

async function send(url, fields = {}) {
  const r = await fetch(url, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams({ csrf, ...fields }) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && Number(until) > 0) throw new Error('Your sign-in had to be renewed. Reload the page and do it once more.');
  if (!r.ok) throw Object.assign(new Error([j.title, j.detail].filter(Boolean).join('. ') || 'The server did not answer. Please try again.'), { code: j.code });
  return j;
}
const post = (id, what, fields) => send(`/moderate/${id}/${what}`, fields);

/** Resolves to the reason ('' for anything but a rejection), or null when cancelled. */
function confirmIt({ head, text, yes, reject, mid }) {
  const why = ask.querySelector('.why');
  const go = ask.querySelector('[value=yes]');
  const reason = why.querySelector('textarea');
  ask.querySelector('h2').textContent = head;
  ask.querySelector('p').textContent = text;
  why.hidden = !reject;
  go.textContent = yes;
  go.className = mid ? 'btn yellow' : reject ? 'btn red' : 'btn';
  reason.value = '';
  const ready = () => { go.disabled = !!reject && reason.value.trim().length < 3; };
  reason.oninput = ready;
  why.querySelectorAll('.chip').forEach((c) => { c.onclick = () => { reason.value = `${c.textContent}. `; ready(); reason.focus(); }; });
  ready();
  ask.returnValue = '';
  ask.showModal();
  return new Promise((done) => { ask.onclose = () => done(ask.returnValue === 'yes' ? reason.value.trim() : null); });
}
ask.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && e.target.tagName === 'TEXTAREA') { e.preventDefault(); const y = ask.querySelector('[value=yes]'); if (!y.disabled) ask.close('yes'); } });

const STAMP = { approve: ['✓ Published', ''], effort: ['★ Good effort', 'mid'], reject: ['✕ Rejected', 'no'] };

/** One file: its pages, what has to be seen and ticked, and the three decisions. */
class Panel {
  constructor(p, { done, changed }) {
    Object.assign(this, { p, id: p.dataset.id, title: p.dataset.title, green: !!p.dataset.green, pyq: !!p.dataset.pyq, done, changed, busy: false, seen: new Set() });
    this.need = p.dataset.need.split(',').filter(Boolean).map(Number);
    this.pdf = Number(p.dataset.pages) > 0;
    this.name = p.querySelector('[name=name]');
    this.quote = p.querySelector('[name=quote]');
    this.sayBox = p.querySelector('.say');
    this.leftBox = p.querySelector('.left');
    this.buttons = Object.fromEntries([...p.querySelectorAll('[data-do]')].map((b) => [b.dataset.do, b]));
    this.locked = !!this.buttons.approve?.disabled;                 // never scanned
    this.warns = [...p.querySelectorAll('[data-warn]')];
    this.view = new Pages(p.querySelector('.view'));
    this.view.onSeen = (n) => { this.seen.add(n); this.check(); };
    if (this.pdf) {
      this.task = openPdf(`/moderate/${this.id}/file?blank=1`);
      this.view.show(this.task, Number(p.dataset.pages));
      let timer;
      for (const f of [this.name, this.quote]) {
        f.addEventListener('input', () => this.check());
        f.addEventListener('focus', () => { clearTimeout(timer); this.view.zoom(true); });
        f.addEventListener('blur', () => { timer = setTimeout(() => this.view.zoom(false), 250); });
      }
    }
    this.warns.forEach((w) => w.addEventListener('change', () => this.check()));
    for (const [k, b] of Object.entries(this.buttons)) b.addEventListener('click', () => this.decide(k));
    this.details();
    p.querySelector('[data-cuts]')?.addEventListener('click', () => fixCuts(this.id, this.changed));
    this.check();
  }
  edited() { return this.pdf && (this.name.value.trim() !== this.p.dataset.name || this.quote.value.trim() !== this.p.dataset.quote); }
  tell(text, ok) { this.sayBox.textContent = text; this.sayBox.classList.toggle('ok', !!ok); }
  check() {
    let bad = false;
    for (const f of [this.name, this.quote]) { const b = hasBlocked(f.value); f.classList.toggle('badword', b); bad ||= b; }
    const none = !this.p.dataset.name && !this.p.dataset.quote && !this.edited();          // files of the archive have no name and no quote of their own
    const empty = this.pdf && !none && (!this.name.value.trim() || !this.quote.value.trim());
    this.view.foot(this.name.value, this.quote.value);
    const long = this.edited() && !fits(this.name.value, this.quote.value);
    const left = this.need.filter((n) => !this.seen.has(n));
    const boxes = this.warns.filter((w) => !w.checked).length;
    if (this.buttons.approve) {
      this.buttons.approve.disabled = this.busy || this.locked || bad || empty || long || left.length > 0 || boxes > 0;
      this.leftBox.replaceChildren(...(left.length ? ['Before publishing, look at page ', ...left.slice(0, 8).flatMap((n, i) => [i ? ', ' : '', el('button', { type: 'button', onclick: () => this.jump(n) }, n)]), left.length > 8 ? ` and ${left.length - 8} more.` : '.'] : []),
        boxes ? ` ${left.length ? 'Also tick' : 'Before publishing, tick'} the point${boxes === 1 ? '' : 's'} above.` : '');
    }
    this.tell(bad ? 'Remove the vulgar words before publishing.' : empty ? 'Name and quote cannot be empty.' : long ? 'Name and quote are too long for one line. Please shorten them.' : '');
  }
  jump(n) { const v = this.view.view; const pg = v.querySelector(`.pg[data-n="${n}"]`); if (pg) v.scrollTo({ top: pg.offsetTop - 8, behavior: 'smooth' }); }
  scroll(by) { const v = this.view.view; v.scrollBy({ top: by * v.clientHeight * 0.45, behavior: 'smooth' }); }
  lock(on) { this.busy = on; for (const b of Object.values(this.buttons)) b.disabled = on; if (this.pdf) this.name.disabled = this.quote.disabled = on; if (!on) this.check(); }

  /** `reason`: given by card mode, which does not ask */
  async decide(kind, reason) {
    if (this.busy || this.p.classList.contains('done')) return;
    const edited = kind === 'approve' && this.edited();
    if (reason === undefined && !(kind === 'effort' && this.green)) {
      reason = await confirmIt(kind === 'effort' ? { head: 'Good effort: not published, 1 token?', text: this.title, yes: 'Give 1 token', reject: true, mid: true } : kind === 'reject' ? { head: 'Reject this file?', text: this.title, yes: 'Reject', reject: true }
        : { head: this.green ? 'Publish this copy instead?' : 'Publish this file?', yes: 'Publish',
          text: `${this.title}${this.green ? ' is published already. This copy takes its place; the other student keeps the tokens.' : ' becomes visible to everybody who is signed in.'}${edited ? ' Your changes to the name and quote are printed on it first.' : ''}` });
      if (reason === null) return;
    }
    this.lock(true);
    try {
      if (edited) {
        this.tell('Printing the new name and quote...', true);
        await post(this.id, 'footer', { name: this.name.value, quote: this.quote.value });
        await this.stamped();
        this.p.dataset.name = this.name.value.trim(); this.p.dataset.quote = this.quote.value.trim();
      }
      const r = await post(this.id, kind, kind === 'approve' ? { seen: [...this.seen].join(), ticked: this.warns.filter((w) => w.checked).map((w) => w.dataset.warn).join(), replace: this.green ? '1' : '' } : { reason: reason ?? '' });
      this.tell('');
      this.p.classList.add('done');
      this.p.querySelector('.facts').prepend(el('div', { class: `stamp ${STAMP[kind][1]}` }, STAMP[kind][0]));
      this.done(kind, r);
    } catch (e) { this.lock(false); this.tell(e.message); }
  }
  async stamped() {
    const until = Date.now() + 60_000;
    for (;;) {
      if ((await (await fetch(`/moderate/${this.id}/state`)).json()).stamped) return;
      if (Date.now() > until) throw new Error('Printing takes longer than usual. Your change is saved: open the file again in a minute.');
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  /** a wrong course, exam or year */
  details() {
    const save = this.p.querySelector('[data-details]');
    if (!save) return;
    const f = [...this.p.querySelectorAll('.what [name]')];
    const was = f.map((x) => x.value);
    f.forEach((x) => x.addEventListener('input', () => { save.hidden = f.every((y, i) => y.value.trim() === was[i]); }));
    save.addEventListener('click', async () => {
      save.disabled = true;
      try { await post(this.id, 'details', Object.fromEntries(f.map((x) => [x.name, x.value]))); this.changed('Corrected. The file moved to its new place and is back in a moment.'); } catch (e) { this.tell(e.message); save.disabled = false; }
    });
  }
  close() { this.view.close(); this.task?.then((t) => t.destroy()).catch(() => undefined); }
}

// ------------------------------------------------------------------ the page with one file, or up to four side by side
const desk = document.querySelector('.desk');
if (desk) {
  const all = [...desk.querySelectorAll('.panel')];
  const home = `/moderate/c/${code}`;
  const done = () => { if (all.every((x) => x.classList.contains('done'))) setTimeout(() => { location.href = all.length === 1 && desk.dataset.next ? `/moderate/view?id=${desk.dataset.next}` : home; }, 900); };
  all.forEach((p) => new Panel(p, { done, changed: () => { location.href = home; } }));
}

// ------------------------------------------------------------------ the pop-up over the list; card mode once a paper has its green copy
const CARD_REASON = 'This paper is already published, and this copy did not add anything.';
class Deck {
  constructor(ids, at) {
    Object.assign(this, { ids, at, log: [], touched: false, busy: false });
    this.head = el('h2', { id: 'deck-t' });
    this.hint = el('p', { class: 'keys', role: 'status' });
    this.undoBtn = el('button', { class: 'btn ghost sm', type: 'button', hidden: true, onclick: () => this.undo() }, 'Undo (Z)');
    this.box = el('div', { class: 'desk n1' });
    this.dlg = el('dialog', { class: 'deck', 'aria-labelledby': 'deck-t' }, el('header', {}, this.head, this.hint, this.undoBtn,
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => this.go(-1) }, '‹ Previous'), el('button', { class: 'btn ghost sm', type: 'button', onclick: () => this.go(1) }, 'Next ›'),
      el('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => this.close() }, '×')), this.box);
    this.dlg.addEventListener('cancel', (e) => { e.preventDefault(); this.close(); });
    this.dlg.addEventListener('keydown', (e) => this.key(e));
    document.body.append(this.dlg);
    this.dlg.showModal();
    this.open();
  }
  close() { this.panel?.close(); this.dlg.close(); this.dlg.remove(); if (this.touched) location.reload(); }
  async open() {
    if (!this.ids.length) { this.close(); return; }
    this.at = Math.max(0, Math.min(this.at, this.ids.length - 1));
    const id = this.ids[this.at];
    if (over()) { renew(id); return; }
    this.panel?.close();
    this.panel = undefined;
    this.head.textContent = `${this.at + 1} of ${this.ids.length}`;
    const r = await fetch(`/moderate/${id}/panel`).catch(() => null);
    if (id !== this.ids[this.at]) return;
    if (!r?.ok) {
      if (r?.status === 409 || r?.status === 404) { this.touched = true; this.ids.splice(this.at, 1); this.open(); return; }   // somebody else decided it
      this.box.replaceChildren(el('p', { class: 'lead' }, 'The file could not be opened. Please try again.'));
      return;
    }
    const t = document.createElement('template');
    t.innerHTML = await r.text();
    const p = t.content.firstElementChild;
    this.box.replaceChildren(p);
    this.panel = new Panel(p, { done: (kind, x) => this.decided(id, kind, x), changed: () => { location.reload(); } });
    this.hint.textContent = this.panel.green ? '↑ ↓ scroll   ← ★ good effort   → ✕ reject   Z undo' : `↑ ↓ scroll${this.panel.pyq ? '   ← ★ good effort' : ''}   → ✕ reject   Z undo`;
    this.dlg.classList.toggle('cards', this.panel.green);
    p.querySelector('.view').focus({ preventScroll: true });
  }
  go(by) { if (this.busy) return; this.at = (this.at + by + this.ids.length) % this.ids.length; this.open(); }
  decided(id, kind, r) {
    this.touched = this.busy = true;
    this.log.push({ id, kind, at: this.at });
    this.panel.p.classList.add(`off-${kind}`);
    this.undoBtn.hidden = kind === 'approve';
    const note = kind === 'effort' && r.token === false ? 'Marked yellow. No token: this student has had three since Monday, or takes no tokens.' : '';
    setTimeout(() => { this.busy = false; this.ids.splice(this.ids.indexOf(id), 1); this.open().then(() => { if (note) this.panel?.tell(note, true); }); }, matchMedia('(prefers-reduced-motion:reduce)').matches ? 0 : 280);
  }
  /** quick presses wait for each other */
  undo() { this.line = (this.line ?? Promise.resolve()).then(() => this.undoOne()); }
  async undoOne() {
    while (this.busy) await new Promise((r) => setTimeout(r, 40));
    const last = this.log.at(-1);
    if (!last || last.kind === 'approve') return;
    this.busy = true;
    try {
      await post(last.id, 'undo');
      this.log.pop();
      this.ids.splice(last.at, 0, last.id);
      this.at = last.at;
      this.undoBtn.hidden = !this.log.length || this.log.at(-1).kind === 'approve';
      await this.open();
    } catch (e) { this.panel?.tell(e.message); }
    this.busy = false;
  }
  key(e) {
    if (e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'checkbox') return;
    const k = e.key;
    if (k === 'z' || k === 'Z') { e.preventDefault(); this.undo(); return; }
    if (!this.panel || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(k)) return;
    e.preventDefault();
    if (k === 'ArrowUp' || k === 'ArrowDown') { this.panel.scroll(k === 'ArrowDown' ? 1 : -1); return; }
    if (e.repeat || this.busy) return;                         // a key held down must not sort the whole pile
    if (!this.panel.green) { if (k === 'ArrowRight' || this.panel.pyq) this.panel.decide(k === 'ArrowLeft' ? 'effort' : 'reject'); return; }          // asks for the reason
    if (k === 'ArrowLeft') this.panel.decide('effort', ''); else this.panel.decide('reject', CARD_REASON);
  }
}
const files = [...document.querySelectorAll('[data-open]')];
files.forEach((a, i) => a.addEventListener('click', (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  new Deck(files.map((x) => x.dataset.open), i);
}));
const again = new URL(location.href).searchParams.get('open'), place = files.findIndex((x) => x.dataset.open === again);
if (again) { const u = new URL(location.href); u.searchParams.delete('open'); history.replaceState(null, '', u); if (place >= 0) new Deck(files.map((x) => x.dataset.open), place); }

// ------------------------------------------------------------------ the strip, for a moderator
async function fixCuts(id, changed) {
  const [{ Strip }, c] = await Promise.all([import('/assets/split.js'), fetch(`/moderate/${id}/cuts`).then((r) => r.json()),
    document.querySelector('link[href="/assets/upload.css"]') ?? new Promise((ok) => { document.head.append(el('link', { rel: 'stylesheet', href: '/assets/upload.css', onload: ok, onerror: ok })); })]);
  const task = openPdf(`/moderate/${id}/file?whole=1`);
  const says = el('p', { class: 'say', role: 'status' });
  const save = el('button', { class: 'btn sm', type: 'button' }, 'Save the cuts');
  const strip = new Strip({ task, count: c.pages, onChange: () => { if (save.isConnected) save.disabled = !strip.touched; } });
  strip.cuts.parts = c.parts.map((p) => [...p]);
  strip.cuts.removed = [...c.removed];
  strip.maybe = c.maybe;
  if (c.starts?.length > 1) { for (const p of c.starts) if (p > 1) strip.cuts.cutBefore(p); strip.touched = true; }
  strip.show(strip.cuts.parts[0][0]);
  strip.paint();
  const dlg = el('dialog', { class: 'up', 'aria-label': 'Fix the cuts' },
    el('header', {}, el('h2', {}, 'Fix the cuts'), el('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '×')),
    el('div', { class: 'mid cut' }, el('div', { class: 'left' }, strip.preview, strip.bar),
      el('div', { class: 'right' }, el('p', { class: 'lead' }, 'Each colour is one paper.'), el('ul', { class: 'hints' }, el('li', {}, 'Papers of this file that are decided already are not shown.'),
        el('li', {}, 'Course, name and quote stay with the paper that keeps most of its pages. Please check the course of a new paper afterwards.'), el('li', {}, 'The computer cuts and reads changed papers again. They come back in a minute or two.')), says), strip.row),
    el('footer', {}, el('p', {}), el('button', { class: 'btn ghost sm', type: 'button', onclick: () => dlg.close() }, 'Cancel'), save));
  save.disabled = !strip.touched;
  save.onclick = async () => {
    save.disabled = true;
    try { await post(id, 'cuts', { parts: JSON.stringify(strip.parts) }); dlg.close(); changed(); } catch (e) { says.textContent = e.message; save.disabled = false; }
  };
  dlg.addEventListener('keydown', (e) => e.stopPropagation());
  dlg.addEventListener('close', () => { strip.close(); task.then((t) => t.destroy()).catch(() => undefined); dlg.remove(); });
  document.body.append(dlg);
  dlg.showModal();
}

// ------------------------------------------------------------------ several files at once: any number yellow or red, one alone green
const bar = document.querySelector('.pickbar');
if (bar) {
  const boxes = [...document.querySelectorAll('#pick [name=id]')], picked = () => boxes.filter((x) => x.checked), say = bar.querySelector('[role=status]'), btn = (k) => bar.querySelector(`[data-many=${k}]`);
  const show = () => {
    const p = picked(); bar.hidden = !p.length; bar.querySelector('b').textContent = `${p.length} selected`;
    btn('approve').disabled = p.length !== 1; btn('approve').title = p.length === 1 ? 'Opens the file with its checks' : 'Only one file can be published at a time';
    btn('effort').disabled = p.some((x) => !x.dataset.pyq);
    bar.querySelector('#compare').disabled = p.length < 2 || p.length > Number(document.getElementById('pick').dataset.max);
  };
  boxes.forEach((x) => x.addEventListener('change', show)); show();
  bar.addEventListener('click', async (e) => {
    const kind = e.target.closest('[data-many]')?.dataset.many, p = picked();
    if (!kind || !p.length) return;
    if (kind === 'none') { p.forEach((x) => { x.checked = false; }); show(); return; }
    if (kind === 'approve') { new Deck(files.map((x) => x.dataset.open), files.findIndex((x) => x.dataset.open === p[0].value)); return; }
    const reason = await confirmIt({ head: `${kind === 'effort' ? 'Good effort, 1 token each' : 'Reject, 0 tokens'}: ${p.length} file${p.length === 1 ? '' : 's'}?`, text: 'Everyone gets the same reason. You can undo this for a day.', yes: kind === 'effort' ? 'Give 1 token each' : 'Reject', reject: true, mid: kind === 'effort' });
    if (reason === null) return;
    let bad = '';
    for (const [i, x] of p.entries()) { say.textContent = `${i + 1} of ${p.length}...`; try { await post(x.value, kind, { reason }); x.checked = false; } catch (err) { bad = err.message; } }
    if (bad) { say.textContent = `Some files were not changed: ${bad}`; show(); setTimeout(() => location.reload(), 4000); } else location.reload();
  });
}

// ------------------------------------------------------------------ overview: undo, and the reading queue
document.querySelectorAll('[data-undo]').forEach((b) => b.addEventListener('click', async () => {
  b.disabled = true;
  try { await post(b.closest('li').dataset.id, 'undo'); location.reload(); } catch (e) { b.replaceWith(e.message); }
}));
document.querySelectorAll('[data-link]').forEach((li) => {
  const yes = li.querySelector('[data-yes]');
  li.querySelector('input').addEventListener('change', (e) => { yes.disabled = !e.target.checked; });
  const go = async (ok) => { try { await send('/moderate/link', { id: li.dataset.link, ok }); location.reload(); } catch (e) { alert(e.message); } };
  yes.addEventListener('click', () => go('1'));
  li.querySelector('[data-no]').addEventListener('click', () => go(''));
});

// ------------------------------------------------------------------ the OCR queue at the bottom of the screen
const ocr = document.querySelector('.ocr');
if (ocr) {
  const root = document.documentElement, remember = (v) => { try { if (v === undefined) return localStorage.ocr === 'closed'; localStorage.ocr = v ? 'closed' : 'open'; } catch { /* private window */ } return v; };
  const list = () => ocr.querySelector('.ocr-list');
  const fold = (shut) => { ocr.classList.toggle('shut', shut); ocr.querySelector('.ocr-fold')?.setAttribute('aria-expanded', String(!shut)); root.style.setProperty('--ocr', `${ocr.offsetHeight}px`); };
  let moving, stopped = false;
  const load = async () => {
    const r = await fetch('/moderate/strip').catch(() => null);
    if (r?.status === 401) { stopped = true; return; }                       // the sign-in is over: the next real click renews it
    if (!r?.ok || moving || ocr.matches(':hover, :focus-within') && !ocr.dataset.force) return;
    delete ocr.dataset.force;
    const at = list()?.scrollLeft ?? 0;
    ocr.innerHTML = await r.text(); if (list()) list().scrollLeft = at;
    fold(ocr.classList.contains('shut'));
  };
  const save = async () => { try { await send('/moderate/queue', { ids: [...list().children].filter((x) => !x.classList.contains('now')).map((x) => x.dataset.id).join() }); } catch (e) { alert(e.message); } ocr.dataset.force = '1'; await load(); };
  /** the file that is being read: the computer stops, and the file gets the place it was put to */
  const later = async (li) => { const ids = [...list().children].map((x) => x.dataset.id).join(); try { await post(li.dataset.id, 'back', { ids }); } catch (x) { alert(x.message); } ocr.dataset.force = '1'; await load(); };
  ocr.addEventListener('dragstart', (e) => { moving = e.target.closest('.ocr-doc[draggable]'); if (moving) { e.dataTransfer.effectAllowed = 'move'; requestAnimationFrame(() => moving?.classList.add('drag')); } });
  ocr.addEventListener('dragover', (e) => {
    if (!moving) return;
    e.preventDefault();
    const box = list().getBoundingClientRect(), over = e.target.closest('.ocr-doc');
    if (e.clientX > box.right - 60) list().scrollLeft += 14; else if (e.clientX < box.left + 60) list().scrollLeft -= 14;
    if (!over || over === moving || over.classList.contains('now')) return;
    const r = over.getBoundingClientRect(); over[e.clientX > r.left + r.width / 2 ? 'after' : 'before'](moving);
  });
  ocr.addEventListener('dragend', () => { const m = moving; moving = undefined; if (m) { m.classList.remove('drag'); if (!m.classList.contains('now')) save(); else if (m.previousElementSibling) later(m); } });
  ocr.addEventListener('drop', (e) => e.preventDefault());
  ocr.addEventListener('click', async (e) => {
    if (e.target.closest('.ocr-fold')) { fold(remember(!ocr.classList.contains('shut'))); return; }
    const b = e.target.closest('[data-move]'), li = e.target.closest('.ocr-doc');
    if (!b) { li?.focus(); return; }
    const first = [...list().children].find((x) => !x.classList.contains('now') && x !== li);
    if (b.dataset.move === 'first') { first?.before(li); save(); }
    if (b.dataset.move === 'left' && li.previousElementSibling && !li.previousElementSibling.classList.contains('now')) { li.previousElementSibling.before(li); save(); }
    if (b.dataset.move === 'right' && li.nextElementSibling) { li.nextElementSibling.after(li); save(); }
    if (b.dataset.move === 'later') { const next = li.nextElementSibling; if (next) { b.disabled = true; next.after(li); await later(li); } return; }
    if (b.dataset.move === 'back') { b.disabled = true; b.textContent = 'Stopping...'; try { await post(li.dataset.id, 'back'); } catch (x) { alert(x.message); } ocr.dataset.force = '1'; await load(); }
    if (b.dataset.move === 'out') {
      const reason = await confirmIt({ head: 'Throw this file out of the queue?', text: `${li.querySelector('b').textContent} is rejected without being read, and the others move up. You can undo this for a day.`, yes: 'Throw out', reject: true });
      if (reason) try { b.disabled = true; await post(li.dataset.id, 'reject', { reason, stop: li.classList.contains('now') ? '1' : '' }); ocr.dataset.force = '1'; await load(); if (!code && !desk) location.reload(); } catch (x) { alert(x.message); }
    }
  });
  ocr.addEventListener('wheel', (e) => { const l = list(); if (l && !e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX) && l.scrollWidth > l.clientWidth) { l.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
  fold(remember() ?? false);
  addEventListener('resize', () => fold(ocr.classList.contains('shut')));
  setInterval(() => { if (!document.hidden && !stopped) load(); }, 6000);
}

// "Scroll all files together": by share of the length, so files with a different number of pages stay in step
const sync = document.getElementById('sync');
if (sync) {
  const views = [...document.querySelectorAll('.panel .view')];
  let from;
  views.forEach((v) => {
    for (const t of ['wheel', 'touchstart', 'pointerdown', 'keydown']) v.addEventListener(t, () => { from = v; }, { passive: true });
    v.addEventListener('scroll', () => {
      if (!sync.checked || from !== v) return;
      const share = v.scrollTop / Math.max(1, v.scrollHeight - v.clientHeight);
      views.forEach((o) => { if (o !== v) o.scrollTop = share * (o.scrollHeight - o.clientHeight); });
    }, { passive: true });
  });
}
