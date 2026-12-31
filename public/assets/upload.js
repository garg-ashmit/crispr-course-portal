// The upload pop-up. Runs in the visitor's browser: page previews (pdf.js), the live name and quote, all animations.
// The server only receives files, checks them, and stamps the final PDF once. Its answers decide; nothing here is trusted.
import { hasBlocked, rate } from '/assets/language.js';
import { filled, fits } from '/assets/line.js';
import { Pages, drawAgain, el, openPdf } from '/assets/pages.js';
import { photosToPdf } from '/assets/photos.js';
import { Pong } from '/assets/pong.js';
import { Strip } from '/assets/split.js';

const YEAR = new Date().getFullYear() - (new Date().getMonth() < 7 ? 1 : 0); // the academic year starts in August
const LAST_SESSIONAL_YEAR = 2024; // 2024-25; since 2025-26 there is one mid sem instead (src/content/guess.ts)
const examFits = (exam, year) => (exam.startsWith('sessional') ? year <= LAST_SESSIONAL_YEAR : exam !== 'mid_sem' || year > LAST_SESSIONAL_YEAR);
const YEARS = Array.from({ length: YEAR - 2015 }, (_, i) => YEAR - i);
const ay = (y) => `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
const TYPES = { pyq: [/\.(pdf|png|jpe?g)$/i, '.pdf,.png,.jpg,.jpeg', 'PDF or photo', 'Question papers must be a PDF or a photo.'], material: [/\.(pdf|png|jpe?g|docx|pptx)$/i, '.pdf,.png,.jpg,.jpeg,.docx,.pptx', 'PDF, photo, Word or PowerPoint', 'Only PDF, PNG, JPEG, DOCX and PPTX files.'] };
const PHOTO = /\.(png|jpe?g)$/i;
const MAX_PHOTOS = 100;
const CUT = 1.5;   // between the files and the names: which pages belong together (question papers only)
const LONG = 5;    // a file with this many pages could be anything: the uploader or the app has to say whether it is one paper
const codeOf = (t) => /^[A-Za-z]{2,4}F?[\s-]*\d{2,3}/.exec(t)?.[0].toUpperCase().replace(/[\s-]/g, '') ?? '';

class Popup {
  constructor(info, side, course, kind) {
    Object.assign(this, { info, side, kind: info.kinds.some((k) => k.v === kind) ? kind : '', modules: [], course: course || '', courseTitle: '', files: [], step: info.guidelines ? 0 : 1, all: true, cycle: false, at: 0, shared: { name: info.studentId, quote: this.quote(info) } });
    this.left = el('div', { class: 'left' });
    this.right = el('div', { class: 'right' });
    this.mid = el('div', { class: 'mid' }, this.left, this.right);
    this.title = el('h2', { id: 'up-title' });
    this.dots = el('div', { class: 'steps', 'aria-hidden': 'true' });
    this.note = el('p', { role: 'status' });
    this.back = el('button', { class: 'btn ghost sm', type: 'button', onclick: () => this.goBack() }, 'Back');
    this.next = el('button', { class: 'btn sm', type: 'button', onclick: () => this.forward() });
    this.dlg = el('dialog', { class: 'up', 'aria-labelledby': 'up-title' },
      el('header', {}, this.title, this.dots, el('button', { class: 'x', type: 'button', 'aria-label': 'Close', onclick: () => this.close() }, '×')), this.mid,
      el('footer', {}, this.note, this.back, this.next));
    this.dlg.addEventListener('cancel', (e) => { e.preventDefault(); this.close(); });
    document.body.append(this.dlg);
    this.dlg.showModal();
    this.render();
    this.watch = setInterval(() => { this.refresh(); this.looks(); }, 700);              // the server checks every file in the background, whatever screen is open
  }

  quote(info = this.info, name = '') { const l = info.quotes.filter((q) => fits(name, q)); return l[Math.floor(Math.random() * l.length)] ?? ''; }

  async api(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: { 'x-csrf': this.info.csrf, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error([j.title, j.detail].filter(Boolean).join('. ') || 'The server did not answer. Please try again.');
    return j;
  }

  close() {
    const open = this.files.filter((f) => !f.no);
    if (this.step < 4 && open.length && !confirm(this.sent?.length ? 'The papers you uploaded are safe. Discard the others?' : 'Close and discard these files?')) return;
    // a bundle takes its papers with it, except the ones that were uploaded already
    if (this.step < 4) new Set([...this.files.filter((f) => !f.from), ...(this.sources ?? [])]).forEach((f) => this.discard(f));
    clearInterval(this.poll);
    clearInterval(this.watch);
    this.pong?.stop();
    this.dlg.close();
    this.dlg.remove();
    if (this.step === 4 || document.getElementById('open-upload')) location.href = this.step === 4 ? '/my' : `/${this.side}`;
  }
  discard(f) {
    f.xhr?.abort();
    if (f.id) this.api(`/drafts/${f.id}`, 'DELETE').catch(() => undefined);
    f.task?.then((t) => t.destroy()).catch(() => undefined);
    f.task = f.id = undefined;
  }

  goBack() {
    if (this.step === CUT && this.lateCut) { const { f, step } = this.lateCut; this.lateCut = null; f.many = false; f.question = true; this.go(step); return; }
    if (this.step === 3) this.go(2);
    else if (this.step === 2 && this.toCut?.length) { this.cutAt = this.toCut.length - 1; this.go(CUT); }
    else if (this.step === CUT && this.cutAt > 0) { this.cutAt--; this.go(CUT); }
    else this.go(1);
  }
  go(step) { if (step === 1 && this.sources) this.files = this.sources; this.step = step; this.note.className = ''; this.render(); }
  render() {
    this.pong?.stop(); this.pong = null;
    this.questions();
    this.mid.classList.toggle('cut', this.step === CUT);
    this.mid.classList.toggle('look', this.step === 3 && this.side === 'pyq');
    this.strip_?.remove();
    if (this.step === CUT) { this.cutter(); return; }
    this.title.textContent = ['Before your first upload', this.side === 'pyq' ? 'Upload question papers' : 'Upload course material', 'Your name and quote', this.side === 'pyq' ? 'Which paper is it?' : 'Check and upload', 'Thank you'][this.step];
    this.dots.replaceChildren(...[1, 2, 3].map((n) => el('i', { class: this.step >= n ? 'on' : '' })));
    this.back.hidden = !(this.step === 2 || this.step === 3);
    this.next.disabled = false;
    this.next.hidden = false;
    this.next.className = 'btn sm';
    this.next.textContent = ['I understand', 'Next', 'Next', this.side === 'pyq' ? 'Upload this paper' : this.good().length > 1 ? `Upload ${this.good().length} files` : 'Upload', 'See my uploads'][this.step];
    this.mid.classList.toggle('one', this.step === 0 || this.step === 4);
    this.left.hidden = this.step === 0 || this.step === 4;
    this.note.textContent = this.step && this.step < 4 ? 'Your uploads can be traced back to you through your account. A moderator gives the final approval.' : '';
    [() => this.guidelines(), () => this.chooser(), () => this.names(), () => (this.side === 'pyq' ? this.papers() : this.review()), () => this.thanks()][this.step]();
    this.dlg.querySelector('.right').scrollTop = 0;
  }
  async forward() {
    if (this.step === 4) { location.href = '/my'; return; }
    if (this.step === 0) this.next.disabled = true;
    try {
      if (this.step === 0) await this.api('/upload/guidelines', 'POST');
      if (this.step === 1 && this.side === 'pyq') { await this.toCutter(); return; }
      if (this.step === CUT) { if (this.cutAt < this.toCut.length - 1) { this.cutAt++; this.go(CUT); } else await this.cut(); return; }
      if (this.step === 3) { await (this.side === 'pyq' ? this.sendPaper() : this.submit()); return; }
      this.go(this.step + 1);
    } catch (e) { if (!e.refused) this.fail(e.message); this.next.disabled = false; this.check(); }
  }
  fail(text) { this.note.textContent = text; this.note.className = 'err'; }
  good() { return this.files.filter((f) => f.state === 'ready'); }

  // ------------------------------------------------------------------ step 0
  guidelines() {
    this.right.replaceChildren(el('div', { class: 'guide' }, el('p', { class: 'lead' }, 'Thank you for sharing with your juniors and batchmates. You see this once.'), el('ul', {}, ...[
      ['Only study material.', 'Question papers, notes, slides, lab files. Readable, complete, and in the right course.'],
      ['Only what you may share.', 'No paid courses, no scanned or downloaded textbooks, nothing private about other people.'],
      ['Clean language.', 'Files, names and quotes with vulgar words are refused.'],
      this.info.studentId && ['Your student ID goes with the file.', `Your student ID (${this.info.studentId}) is saved with your upload and written into the PDF’s metadata, even if you show a stage name. Anyone who downloads the file can read it there. This way you get the credit wherever the file ends up.`],
      ['You are responsible for what you upload.', 'A virus scan and a moderator check every file before it is published.'],
      this.info.tokens && ['You earn 3 tokens', 'for every file a moderator approves.'],
    ].filter(Boolean).map(([b, t]) => el('li', {}, el('b', {}, b), ` ${t}`)))));
  }

  // ------------------------------------------------------------------ step 1: files
  chooser() {
    this.stack = el('div', { class: 'stack' });
    this.left.replaceChildren(this.stack);
    const input = el('input', { type: 'file', multiple: true, accept: TYPES[this.side][1], onchange: () => { this.add(input.files); input.value = ''; } });
    const drop = el('label', { class: 'drop' }, el('b', {}, 'Choose files or drop them here'), `${TYPES[this.side][2]}, up to ${Math.floor(this.info.maxBytes / 1048576)} MB each`, this.side === 'pyq' && el('span', {}, 'Photos of a paper: choose all of them together.'), input);
    for (const t of ['dragover', 'dragleave', 'drop']) this.dlg[`on${t}`] = (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); if (this.step !== 1) return; drop.classList.toggle('over', t === 'dragover'); if (t === 'drop') this.add(e.dataTransfer.files); };
    const course = this.side === 'pyq' ? null : this.courseField({ get: () => [this.course, this.courseTitle, this.courseNew], set: (c, t, n) => { this.course = c; this.courseTitle = t; this.courseNew = n; this.check(); this.loadModules(); } }).box;
    this.list = el('div', { style: 'display:flex;flex-direction:column;gap:10px' });
    this.right.replaceChildren(...[course, drop, this.list].filter(Boolean));
    this.files.forEach((f) => { f.card = undefined; f.row = undefined; });
    this.loadModules();
    this.paint();
    clearInterval(this.poll);
  }
  /** the modules of the chosen course, for the list next to every file */
  async loadModules() {
    const c = this.side === 'material' ? this.codeOnly() : '';
    if (c === this.modulesFor) return;
    this.modulesFor = c;
    const list = c ? await this.api(`/modules.json?course=${c}`).then((r) => r.modules).catch(() => []) : [];
    if (c !== this.modulesFor) return;
    this.modules = list;
    this.files.forEach((f) => this.moduleList(f));
  }
  /** only a number in the file name counts ("unit 2", "Module-3"); matching by words was wrong too often */
  moduleList(f) {
    if (!f.mod) return;
    const has = (n) => n === '' || n === '0' || this.modules.some((m) => String(m.no) === n);
    if (!f.modTouched) f.module = /(?:module|unit|mod)[\s_.-]*0?(\d{1,2})(?!\d)/i.exec(f.label)?.[1] ?? f.module ?? '';
    const now = has(f.module ?? '') ? f.module ?? '' : '';
    f.mod.replaceChildren(...[['', 'Module: not sure'], ['0', 'Whole course'], ...this.modules.map((m) => [String(m.no), `${m.no}. ${m.title}`])].map(([v, t]) => el('option', { value: v, selected: v === now }, t)));
  }
  /**
   * A course is picked, never written: typing only searches, and forgives mistakes. `set` gets (code, title, isNew), and '' as long as nothing is picked.
   * A course that is really missing can be proposed; a moderator checks it.
   */
  courseField({ get, set }) {
    const hits = el('div', { class: 'hits', hidden: true });
    const input = el('input', { type: 'text', placeholder: 'Search by name or code: operating systems, CSL207', autocomplete: 'off', maxLength: 80 });
    const code = el('input', { type: 'text', placeholder: 'CSL999', maxLength: 8, 'aria-label': 'Code of the new course' });
    const name = el('input', { type: 'text', placeholder: 'Full name of the course', maxLength: 100, 'aria-label': 'Name of the new course' });
    const label = el('label', {}, 'Course', input);
    const own = el('div', { class: 'newc', hidden: true }, el('p', {}, 'Your course is not in the list? Write its code and name as on the paper. A moderator checks it.'), code, name,
      el('button', { class: 'shuffle', type: 'button', onclick: () => { typed = ''; set('', '', false); paint(); input.focus(); } }, 'Back to the list'));
    let typed = '';
    let timer;
    const paint = () => { const [c, t, n] = get(); own.hidden = !n; label.hidden = !!n; if (n && c) { code.value = c; name.value = t; } if (!n) input.value = c ? `${c} ${t}`.trim() : typed; };
    const pick = (c) => { typed = ''; set(c.code, c.title, false); hits.hidden = true; paint(); };
    const search = (q) => (q.length < 2 ? Promise.resolve([]) : fetch(`/search.json?side=${this.side}&q=${encodeURIComponent(q)}`).then((x) => x.json()).then((r) => r.courses).catch(() => []));
    const exact = async (q) => (codeOf(q) ? (await search(codeOf(q))).find((x) => x.code === codeOf(q)) : undefined);
    const propose = () => { hits.hidden = true; code.value = codeOf(typed); name.value = codeOf(typed) ? '' : typed; set('', name.value, true); paint(); (code.value ? name : code).focus(); };
    const proposed = () => { const c = codeOf(code.value); set(/^[A-Z]{2,4}\d{3}$/.test(c) && name.value.trim().length >= 3 && !hasBlocked(name.value) ? c : '', name.value.trim(), true); };
    name.addEventListener('input', proposed);
    code.addEventListener('input', proposed);
    code.addEventListener('blur', async () => { const x = await exact(code.value); if (x && !own.hidden) pick(x); });          // it is in the list after all
    input.addEventListener('input', () => {
      typed = input.value.trim();
      if (get()[0]) set('', '', false);
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = typed;
        const list = await search(q);
        if (q !== typed || document.activeElement !== input) return;
        hits.replaceChildren(...list.map((c) => el('a', { href: '#', onclick: (e) => { e.preventDefault(); pick(c); } }, el('b', {}, c.code), el('span', {}, c.title), '')),
          list.length ? '' : el('p', {}, 'Nothing found. Try the code, or fewer words.'), el('a', { href: '#', class: 'none', onclick: (e) => { e.preventDefault(); propose(); } }, 'My course is not in the list'));
        hits.hidden = q.length < 2;
      }, 120);
    });
    // Enter takes the first suggestion, Escape closes only the suggestions
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !hits.hidden) { e.preventDefault(); e.stopPropagation(); hits.hidden = true; } if (e.key === 'Enter' && !hits.hidden) { e.preventDefault(); e.stopPropagation(); hits.querySelector('a:not(.none)')?.click(); } });
    input.addEventListener('blur', () => setTimeout(async () => { hits.hidden = true; if (!get()[0] && !get()[2] && typed) { const x = await exact(typed); if (x && !get()[0]) pick(x); } }, 200));
    paint();
    const [c, t, n] = get();
    if (c && !t && !n) exact(c).then((x) => { if (get()[0] !== c) return; if (x) pick(x); else { typed = c; set('', '', false); } });
    return { box: el('div', { class: 'pick' }, label, hits, own), input, paint };
  }
  /** photos chosen together become one PDF, here in the browser */
  async join(photos) {
    const many = photos.length > 1;
    const f = { label: many ? `${photos.length} photos` : photos[0].name, photos: photos.length, p: 0, state: 'joining', year: YEAR, kind: '', title: '', name: '', quote: '' };
    this.files.push(f);
    if (!many && hasBlocked(photos[0].name.replace(/[_.-]+/g, ' '))) { this.refuse(f, 'Please rename the file. Its name contains a vulgar word.'); return; }
    if (photos.length > MAX_PHOTOS) { this.refuse(f, `At most ${MAX_PHOTOS} photos at a time.`); return; }
    try {
      const pdf = await photosToPdf(photos, (p) => { f.p = p; this.paint(); });
      f.file = new File([pdf], `${many ? f.label : f.label.replace(/\.[^.]+$/, '')}.pdf`, { type: 'application/pdf' });
      f.p = 0;
      if (pdf.size > this.info.maxBytes) this.refuse(f, 'These photos are too large together. Please add fewer.'); else { f.state = 'queued'; this.open(f); }
    } catch (e) { this.refuse(f, e.message || 'These photos cannot be opened.'); }
    if (this.files.includes(f)) { this.paint(); this.pump(); }
  }
  add(list) {
    if (this.side === 'pyq') {
      const photos = [...list].filter((x) => PHOTO.test(x.name) && x.size);
      list = [...list].filter((x) => !photos.includes(x));
      if (photos.length && this.files.length >= this.info.maxFiles) this.fail(`At most ${this.info.maxFiles} files at a time.`); else if (photos.length) this.join(photos);
    }
    for (const file of list) {
      if (this.files.length >= this.info.maxFiles) { this.fail(`At most ${this.info.maxFiles} files at a time.`); break; }
      const f = { file, label: file.name, p: 0, state: 'queued', year: YEAR, kind: this.guess(file.name), title: file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120), name: '', quote: '' };
      const y = /(20[12]\d)/.exec(file.name); if (y && Number(y[1]) <= YEAR) f.year = Number(y[1]);
      if (!TYPES[this.side][0].test(file.name)) this.refuse(f, TYPES[this.side][3]);
      else if (file.size > this.info.maxBytes) this.refuse(f, 'This file is too large.');
      else if (!file.size) this.refuse(f, 'This file is empty.');
      else if (hasBlocked(file.name.replace(/[_.-]+/g, ' '))) this.refuse(f, 'Please rename the file. Its name contains a vulgar word.');
      this.files.push(f);
      if (!f.no) this.open(f);
    }
    this.paint();
    this.pump();
  }
  guess(name) {
    const n = name.toLowerCase().replace(/[_-]+/g, ' ');
    return this.side === 'pyq' ? '' : this.kind || (/slide|ppt|lecture/.test(n) ? 'slides' : /assignment|tutorial|practice|question bank/.test(n) ? 'assignment' : /lab|practical/.test(n) ? 'lab' : /book/.test(n) ? 'book' : 'notes');
  }
  /** The browser has the file already: it counts the pages and shows them, so nobody waits for the server's A4 version. */
  async open(f) {
    if (!/\.(pdf|png|jpe?g)$/i.test(f.file.name)) { f.pdf = false; f.local = true; } else {
      try { f.pages = (await (await this.load(f)).promise).numPages; f.pdf = f.local = true; } catch (e) {
        if (f.no) return;
        if (e?.name === 'PasswordException') { this.discard(f); this.refuse(f, 'This PDF has a password. Please remove it and add the file again.'); this.paint(); this.pump(); return; }
        f.local = false;                                        // the server can repair what the browser cannot read: then its version is shown
        f.task = undefined;
      }
    }
    if (f.no) return;
    if (f.local && f.state === 'working' && f.id) f.state = 'ready';
    this.decide(f);
    this.paint();
  }
  refuse(f, why) { f.state = 'refused'; f.no = true; f.why = why; }
  pump() {
    while (this.files.filter((f) => f.state === 'uploading').length < 2) {
      const f = this.files.find((x) => x.state === 'queued');
      if (!f) return;
      f.state = 'uploading';
      const x = f.xhr = new XMLHttpRequest();
      const form = new FormData();
      form.append('file', f.file, f.file.name);
      x.open('POST', `/drafts?side=${this.side}`);
      x.setRequestHeader('x-csrf', this.info.csrf);
      x.upload.onprogress = (e) => { f.p = e.loaded / e.total; if (f.p >= 1) f.state = 'working'; this.paint(); };
      x.onload = () => {
        let j = {}; try { j = JSON.parse(x.responseText); } catch { /* not JSON */ }
        if (x.status === 201) { f.id = j.id; f.state = f.local ? 'ready' : 'working'; } else this.refuse(f, [j.title, j.detail].filter(Boolean).join('. ') || 'The upload failed.');
        this.paint(); this.pump();
      };
      x.onerror = () => { this.refuse(f, 'The connection was lost. Remove the file and add it again.'); this.paint(); this.pump(); };
      x.send(form);
      this.paint();
    }
  }
  /** virus check and A4 version, in the background */
  async refresh() {
    const open = [...new Set([...(this.sources ?? []), ...this.files])].filter((f) => f.id && !f.from && !f.checked && !f.no);
    if (!open.length || this.asking) return;
    this.asking = true;
    try {
      for (const r of (await this.api(`/drafts?ids=${open.map((f) => f.id)}`)).items) {
        const f = open.find((x) => x.id === r.id);
        if (!f || f.no || r.state === 'working') continue;
        if (r.state === 'refused') { this.late(f, r.why); continue; }
        f.checked = true;
        if (!f.local) { f.pdf = r.pdf; f.pages = r.pages; } else if (r.trimmed) this.swap(f);
        f.state = 'ready';
        this.decide(f);
      }
      this.paint();
    } catch { /* asked again in a moment */ } finally { this.asking = false; }
  }
  /** The server cut a scanner's logo off the pages; everything else looks the same already. Its version takes the place of the browser's. */
  swap(f) {
    f.task?.then((t) => t.destroy()).catch(() => undefined);
    f.local = false;
    f.task = undefined;
    const now = this.step === 2 ? this.files[this.at] : this.step === 3 ? this.now : undefined;
    if (this.step === 1) f.drawn = false; else if (now && (now === f || now.from === f)) this.pages?.redraw();
  }
  /** the check found something, perhaps two screens later */
  late(f, why) {
    this.refuse(f, why);
    if (this.step === 1) return;
    const text = `${f.label} was refused. ${why}`;
    if (this.side === 'pyq' && (this.step === 3 || this.lateCut)) {
      const mine = this.step === 3 && (this.now === f || this.now?.from === f);
      const now = this.now;
      this.files = this.files.filter((x) => x === now || (x !== f && x.from !== f));
      if (mine) this.leave(now); else { this.all_ = this.sent.length + this.files.length; this.counter(); }
    } else this.go(1);
    this.fail(text);
  }
  /** waits until the server has checked the file; by then it nearly always has */
  async passed(f) {
    while (!f.checked && !f.no && this.dlg.open) await new Promise((ok) => setTimeout(ok, 200));
    if (!f.checked) throw Object.assign(new Error(f.why ?? 'Closed'), { refused: true });
  }
  paint() {
    if (this.step !== 1) return;
    // there, but its first page is not on the screen yet: the bar goes on until it is
    const opening = (f) => f.state === 'ready' && f.pdf && !f.shown;
    const text = (f) => (f.no ? f.why : f.state === 'joining' ? (f.photos > 1 ? 'Joining the photos' : 'Preparing the photo') : f.state === 'queued' ? 'Waiting' : f.state === 'uploading' ? `Uploading ${Math.round(f.p * 100)}%` : f.state === 'working' ? 'Checking and transforming to A4' : opening(f) ? 'Opening the first page' : `${f.checked ? 'Ready' : 'Uploaded'}${f.pages ? `, ${f.pages} page${f.pages === 1 ? '' : 's'}` : ''}${f.checked ? '' : '. The virus check runs in the background'}`);
    this.files.forEach((f) => {
      if (!f.row) {
        f.mod = el('select', { class: 'wide', 'aria-label': 'Module', onchange: (e) => { f.module = e.target.value; f.modTouched = true; } });
        const kind = el('select', { 'aria-label': 'Folder', onchange: (e) => { f.kind = e.target.value; } }, this.info.kinds.map((k) => el('option', { value: k.v, selected: k.v === f.kind }, k.t)));
        const year = el('select', { 'aria-label': 'Academic year', onchange: (e) => { f.year = Number(e.target.value); } }, YEARS.map((y) => el('option', { value: y, selected: y === f.year }, ay(y))));
        f.st = el('span', { class: 'st' }); f.bar = el('div', { class: 'prog' }, el('i'));
        f.ds = this.side === 'pyq' ? this.howMany(f) : el('div', { class: 'ds' }, el('input', { class: 'wide', type: 'text', value: f.title, maxLength: 120, 'aria-label': 'Title', oninput: (e) => { f.title = e.target.value; e.target.classList.toggle('badword', hasBlocked(f.title)); this.check(); } }), kind, year, f.mod);
        this.moduleList(f);
        f.row = el('div', { class: 'frow' }, el('span', { class: 'nm', title: f.label }, f.label), el('button', { type: 'button', 'aria-label': `Remove ${f.label}`, onclick: () => { this.discard(f); this.files = this.files.filter((x) => x !== f); f.row.remove(); f.card?.remove(); this.paint(); this.pump(); } }, 'Remove'), f.st, f.bar, f.ds);
        this.list.append(f.row);
      }
      f.row.className = `frow ${f.no ? 'no' : f.state === 'ready' ? 'ok' : ''}`;
      f.st.textContent = text(f);
      f.bar.hidden = f.no || (f.state === 'ready' && !opening(f));
      f.bar.classList.toggle('busy', f.state === 'working' || opening(f));
      f.bar.style.setProperty('--p', f.p);
      if (this.side === 'pyq') f.ds.paint(); else f.ds.hidden = f.no;
      if (!f.card) { f.card = this.card(f); this.stack.append(f.card); }
      f.card.classList.toggle('no', !!f.no);
      f.cbar.hidden = f.bar.hidden; f.cbar.classList.toggle('busy', f.state === 'working' || opening(f)); f.cbar.style.setProperty('--p', f.p);
      if (!f.no && !f.drawn && (f.local ? f.pdf : f.checked && f.pdf)) { f.drawn = true; this.firstPage(f); }
      if (f.state === 'ready' && !f.pdf) f.shown = true;
    });
    this.stack.querySelector('.empty')?.remove();
    if (!this.files.length) this.stack.append(el('div', { class: 'empty' }, 'Your pages appear here.'));
    this.fan();
    this.game();
    this.check();
  }
  /** pong on the sheet in front, until its first page is there */
  game() {
    const f = this.files.filter((x) => !x.no).at(-1);
    if (this.pong && (this.pong.f !== f || f.shown)) { this.pong.stop(); this.pong = null; }
    if (f && !f.shown && !this.pong) { this.pong = new Pong(f.card); this.pong.f = f; }
  }
  /** One paper or several? Preselected from what the app sees; the uploader has the last word. */
  decide(f) {
    if (this.side !== 'pyq' || f.asked || this.step !== 1) return;
    if (!(f.pages > 1)) f.many = false; else if (f.starts) f.many = f.starts.starts.length > 1; else f.many = f.pages < LONG || f.photos > 1 ? false : undefined;
  }
  howMany(f) {
    const says = el('span', { 'aria-live': 'polite' });
    const pick = [['One paper', false], ['Several papers', true]].map(([t, v]) => el('button', { type: 'button', role: 'radio', onclick: () => { f.many = v; f.asked = true; this.paint(); } }, t));
    const box = el('div', { class: 'many', hidden: true }, says, el('div', { class: 'two', role: 'radiogroup', 'aria-label': `Papers in ${f.label}` }, pick));
    box.paint = () => {
      box.hidden = f.no || f.state !== 'ready' || !(f.pages > 1);
      if (box.hidden) return;
      pick.forEach((b, i) => { const on = f.many === !!i; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
      const n = f.starts?.starts.length;
      box.classList.toggle('need', f.many === undefined);
      const t = f.many === undefined ? 'Is this one paper or several?' : !f.starts ? (f.asked ? '' : 'Please check:') : n > 1 ? `The app sees ${n} papers.` : f.starts.maybe.length ? `The app sees one paper, but is not sure about page ${f.starts.maybe.join(', ')}.` : 'The app sees one paper.';
      if (says.textContent !== t) says.textContent = t;
    };
    return box;
  }
  card(f) {
    f.cbar = el('div', { class: 'prog' }, el('i'));
    f.face = el('div', { class: 'ph' }, el('b', {}, (f.label.split('.').pop() || '').toUpperCase().slice(0, 4)), f.label);
    f.drawn = false;
    return el('div', { class: 'sheetcard' }, f.face, f.cbar);
  }
  /** `top` in front, the ones before it step to the lower left, refused files last; at most six are visible */
  fan(top) {
    const good = this.files.filter((f) => !f.no);
    const k = good.indexOf(top ?? good.at(-1));
    const order = [...good.slice(0, k + 1).reverse(), ...good.slice(k + 1).reverse(), ...this.files.filter((f) => f.no).reverse()];
    const n = Math.min(order.length - 1, 5);
    order.forEach((f, d) => {
      f.card?.style.setProperty('--i', Math.min(d, 5)); f.card?.style.setProperty('--n', n); f.card?.classList.toggle('far', d > 5);
    });
  }
  /** a paper of a bundle shows the pages of the bundle, so nobody waits until it has been cut */
  load(f) {
    if (f.from) return this.load(f.from);
    if (!f.task) {
      const own = async () => openPdf({ data: await (PHOTO.test(f.file.name) ? await photosToPdf([f.file], () => 0) : f.file).arrayBuffer() });
      const t = f.task = f.no ? Promise.reject(new Error('gone')) : f.local !== false ? own() : f.id ? openPdf(`/drafts/${f.id}/file`) : Promise.reject(new Error('gone'));
      t.then((x) => x.promise).catch(() => { if (f.task === t) f.task = undefined; });      // a failed opening is not kept: the next try starts anew
    }
    return f.task;
  }
  async firstPage(f) {
    const c = await drawAgain(() => this.load(f), f.list?.[0] ?? 1, 420, () => this.dlg.open && !(f.from ?? f).no).catch(() => null);       // null: the name stays on the sheet
    c?.classList.toggle('raw', !!(f.from ?? f).local);
    // it is shown when its upload is through; until then there is pong
    while (!f.from && !f.id && !f.no && this.step === 1 && this.dlg.open && this.files.includes(f)) await new Promise((ok) => setTimeout(ok, 60));
    if (f.no) return;
    if (c && this.pong?.f === f) { const g = this.pong; g.leaving = true; await g.finish(); if (this.pong === g) this.pong = null; }
    f.shown = true;
    if (c) { f.face.replaceWith(c); f.face = c; }
    if (this.step === 1) this.paint();
  }
  check() {
    if (this.step !== 1) return;
    const live = this.files.filter((f) => !f.no);
    const code = this.side === 'pyq' || this.codeOnly();
    const missing = !live.length ? 'Add at least one file.' : !code ? 'Choose the course from the list.' : live.some((f) => f.state !== 'ready') ? 'Wait until every file is uploaded.'
      : this.side === 'pyq' && live.some((f) => f.many === undefined) ? 'Say for every file whether it is one paper or several.'
      : live.some((f) => this.side === 'material' && (f.title.trim().length < 3 || hasBlocked(f.title))) ? 'Give every file a proper title: 3 letters or more, in clean language.' : '';
    this.next.disabled = !!missing;
    this.next.title = missing;
    if (this.note.className !== 'err') this.note.textContent = live.length && /^(Say|Give|Choose)/.test(missing) ? missing : 'Your uploads can be traced back to you through your account. A moderator gives the final approval.';
  }
  codeOnly() { return codeOf(this.course); }
  shortName(f) { return this.side === 'pyq' ? f.label : f.title.trim(); }
  finalName(f) {
    if (this.side === 'pyq') return f.label;                  // it gets its real name in the next step
    const t = `${this.codeOnly()} ${f.title.trim()}`;
    return `${t}.${f.pdf ? 'pdf' : f.label.split('.').pop().toLowerCase()}`;
  }

  // ------------------------------------------------------------------ between 1 and 2, question papers: which pages belong together
  /** where the app thinks that papers begin; asked in the background on every screen */
  async looks() {
    if (this.side !== 'pyq' || this.looking) return;
    this.looking = true;
    for (const f of new Set([...(this.sources ?? []), ...this.files])) {
      if (f.from || f.no || !f.id || !f.checked || !(f.pages > 1) || f.starts) continue;
      try {
        const r = await this.api(`/drafts/${f.id}/starts`);
        if (!r.ready) continue;
        f.starts = r;
        f.strip?.suggest(r.starts, r.maybe);
        this.decide(f);
        this.paint();
        // the uploader went on with "one paper" before this was known
        if (this.step !== 1 && this.files.includes(f) && !f.many && !f.viewed && r.starts.length > 1) { f.question = true; this.questions(); }
        if (this.step === 3) this.counter();
      } catch { /* asked again in a moment */ }
    }
    this.looking = false;
  }
  questions() {
    this.askbar?.remove();
    const f = [2, 3].includes(this.step) && this.files.find((x) => x.question && !x.no);
    if (!f) return;
    const p = f.starts.starts;
    this.askbar = el('div', { class: 'askbar', role: 'alertdialog', 'aria-label': 'One paper or several?' },
      el('p', {}, el('b', {}, `${f.label} looks like ${p.length} papers.`), ` They seem to begin on page ${p.slice(0, -1).join(', ')} and ${p.at(-1)}.`),
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => {
        f.question = false; f.viewed = true;
        this.api(`/drafts/${f.id}/split`, 'POST', { parts: [Array.from({ length: f.pages }, (_, i) => i + 1)] }).catch(() => undefined);        // the moderator is told what the app saw
        this.questions();
      } }, 'It is one paper'),
      el('button', { class: 'btn sm', type: 'button', onclick: () => { f.question = false; f.many = f.asked = true; this.lateCut = { f, step: this.step }; this.toCut = [f]; this.cutAt = 0; this.go(CUT); } }, 'Split it'));
    this.dlg.append(this.askbar);
  }
  /** Nobody waits here: what the uploader said counts, and the app goes on looking in the background. */
  async toCutter() {
    this.files.filter((f) => f.no).forEach((f) => f.card?.remove());
    this.files = this.sources = this.good();
    this.lateCut = null;
    this.files.forEach((f) => { f.viewed = !!f.starts; f.question = false; });               // what the app saw was on the screen
    this.toCut = this.files.filter((f) => f.pages > 1 && (f.many || f.photos > 1));        // photos: always, their order may be wrong
    this.cutAt = 0;
    if (this.toCut.length) this.go(CUT); else await this.cut();
  }
  cutter() {
    const f = this.toCut[this.cutAt];
    clearInterval(this.poll);
    if (!f.strip) {
      f.strip = new Strip({ task: () => this.load(f), count: f.pages, onChange: () => this.cutCheck() });
      if (f.starts) f.strip.suggest(f.starts.starts, f.starts.maybe);
    }
    const s = f.strip;
    if (s.one !== !f.many) s.single(!f.many);
    this.title.textContent = 'Which pages belong together?';
    this.dots.replaceChildren(...[1, 2, 3].map((n) => el('i', { class: n === 1 ? 'on' : '' })));
    this.back.hidden = this.next.hidden = false;
    this.next.className = 'btn sm';
    this.next.textContent = 'Next';
    this.left.hidden = false;
    this.mid.classList.remove('one');
    this.right.onkeydown = null;
    this.left.replaceChildren(s.preview, s.bar);
    const one = el('input', { type: 'checkbox', checked: s.one, onchange: () => { f.many = !one.checked; f.asked = true; s.single(one.checked); } });
    this.right.replaceChildren(
      el('p', { class: 'lead' }, this.toCut.length > 1 ? `File ${this.cutAt + 1} of ${this.toCut.length}: ${f.label}` : f.label),
      this.cutWait = el('div', { class: 'reading' }, el('i'), 'Looking for the first page of every paper. You can already cut.'),
      this.cutSays = el('p', { style: 'margin:0', 'aria-live': 'polite' }),
      this.cutOne = el('label', { class: 'check' }, one, 'This is one paper, don’t split it'),
      el('ul', { class: 'hints' }, el('li', {}, 'Click the scissors between two pages to start a new paper there.'), el('li', {}, 'Drag a page, or use the arrows, to move it.'), el('li', {}, 'Remove blank pages and pages that do not belong here.')),
      this.cutEnd = el('div', { class: 'notice info' }, 'Please scroll through the small pages to the end, then you can go on.'));
    this.mid.append(this.strip_ = s.row);
    this.cutCheck();
    requestAnimationFrame(() => s.look());
    this.looks();
  }
  cutCheck() {
    const f = this.step === CUT ? this.toCut[this.cutAt] : null;
    const s = f?.strip;
    if (!s || !this.cutSays) return;
    const n = s.parts.length;
    const known = !!f.starts || s.touched || s.one;
    this.cutWait.hidden = known;
    this.cutSays.hidden = !known;
    const ask = s.maybe.filter((p) => { const w = s.cuts.where(p); return w && w[1] > 0; });
    this.cutSays.textContent = [n > 1 ? `${n} papers. Each colour is one paper.` : s.one ? 'One paper.' : 'The app found no second paper. Cut with the scissors where the next one starts.', !s.one && ask.length ? `Not sure about page ${ask.join(', ')}. Look at the yellow scissors.` : ''].filter(Boolean).join(' ');
    this.cutOne.hidden = !s.one && n < 2;
    this.cutEnd.hidden = s.seen;
    this.next.disabled = !(known && s.seen);
    this.next.title = this.next.disabled ? 'Scroll through the small pages to the end' : '';
  }
  /** tells the server; every paper goes on as a file of its own */
  async cut() {
    this.next.disabled = this.back.disabled = true;
    this.next.textContent = 'One moment...';
    try {
      const out = [];
      const late = this.lateCut;                                   // one file out of the middle: the others stay as they are
      this.toCut.forEach((f) => { f.viewed = true; });
      for (const f of late ? this.files : this.sources) {
        if (late && f !== late.f) { out.push(f); continue; }
        // one paper: only told to the server when it was cut before, or when the app sees more papers in it (the moderator is told)
        const parts = this.toCut.includes(f) ? f.strip.parts : f.cutKey || f.starts?.starts.length > 1 ? [Array.from({ length: f.pages }, (_, i) => i + 1)] : null;
        if (!parts) { out.push(f); continue; }
        const key = JSON.stringify(parts);
        if (f.cutKey !== key) {
          await this.passed(f);
          const { ids } = await this.api(`/drafts/${f.id}/split`, 'POST', { parts, photos: f.photos > 1 });
          f.made = ids[0] === f.id ? [f] : ids.map((id, i) => {
            const p = { id, from: f, checked: true, list: [...parts[i]], pages: parts[i].length, pdf: true, state: 'ready', label: ids.length > 1 ? `${f.label}, paper ${i + 1}` : f.label, name: f.name, quote: f.quote };
            p.face = el('div', { class: 'ph' }, p.label);
            this.firstPage(p);
            return p;
          });
          f.cutKey = key;
        }
        out.push(...f.made);
      }
      this.files = out;
      this.at = 0;
      this.lateCut = null;
      this.go(late?.step ?? 2);
    } finally { this.back.disabled = false; if (this.step === CUT || this.step === 1) this.next.textContent = 'Next'; }
  }

  // ------------------------------------------------------------------ step 2: name and quote
  names() {
    clearInterval(this.poll);
    this.right.onkeydown = null;
    this.files.filter((f) => f.no).forEach((f) => f.card?.remove());
    this.files = this.good();
    this.at = Math.min(this.at, this.files.length - 1);
    this.files.forEach((f) => { f.name ||= this.info.studentId || this.info.name; f.quote ||= this.quote(this.info, f.name); });
    this.stack = el('div', { class: 'stack behind' }, this.files.map((f) => { const face = f.face; f.card = el('div', { class: 'sheetcard' }, face); return f.card; }));
    this.view = el('div', { class: 'view', tabIndex: 0, 'aria-label': 'Preview' });
    this.pages = new Pages(this.view, { play: true });
    this.count = el('span', { 'aria-live': 'polite' });
    this.turn = el('div', { class: 'turn', hidden: !(this.files.length > 1) }, el('button', { type: 'button', 'aria-label': 'Previous file', onclick: () => this.show((this.at + this.files.length - 1) % this.files.length) }, '‹'), this.count, el('button', { type: 'button', 'aria-label': 'Next file', onclick: () => this.show((this.at + 1) % this.files.length) }, '›'));
    // once the page moves or grows, the cards behind it would show through
    this.view.addEventListener('scroll', () => this.view.classList.toggle('cover', this.view.scrollTop > 6), { passive: true });
    this.left.replaceChildren(this.stack, this.view, this.turn, el('div', { class: 'panhint' }, 'Drag the page to see the whole line'));
    this.form = el('div', { style: 'display:flex;flex-direction:column;gap:16px' });
    const many = this.files.length > 1;
    const all = el('input', { type: 'checkbox', checked: this.all, onchange: () => { this.all = all.checked; if (!this.all) Object.assign(this.files[0], this.shared); this.nameForm(); this.live(); } });
    const cyc = el('input', { type: 'checkbox', checked: this.cycle, onchange: () => { this.cycle = cyc.checked; this.nameForm(); this.live(); } });
    this.cycBox = el('label', { class: 'check' }, cyc, 'Repeat the filled rows for the remaining files');
    this.right.replaceChildren(...[
      el('p', { class: 'muted', style: 'margin:0' }, 'Both are printed in small letters at the bottom right of every page.'),
      many && el('div', { style: 'display:flex;flex-wrap:wrap;gap:8px 24px' }, el('label', { class: 'check' }, all, 'Apply to all files'), this.cycBox),
      this.form, this.full = el('p', { class: 'full', role: 'status', hidden: true }, 'The printed line is full. Shorten the name or the quote to write more.'), this.doubt = el('div', { class: 'notice info', hidden: true }, 'We are not sure about these words. You can go on, but a moderator will look at them.')].filter(Boolean));
    this.nameForm();
    this.show(this.at);
  }
  field(label, key, max, target, i) {
    const cnt = el('span', { class: 'cnt' });
    const input = el(key === 'quote' && label ? 'textarea' : 'input', { value: target[key], maxLength: max, rows: 2, 'aria-label': label ? null : `${key} for file ${i + 1}`,
      oninput: (e) => { if (!e.isComposing) this.trim(input, key, target); target[key] = input.value.replace(/\n/g, ' '); f(); if (i != null) { target.touched = true; if (this.cycle) this.fill(); } this.live(); },
      onfocus: () => { if (i != null && i !== this.at) this.show(i); requestAnimationFrame(() => this.zoom(true)); }, oncompositionend: () => input.dispatchEvent(new Event('input')), onblur: () => { this.unzoom = setTimeout(() => this.zoom(false), 250); } });
    const f = () => { cnt.textContent = `line ${Math.round(100 * Math.min(1, filled(target.name, target.quote)))}% full`; const b = hasBlocked(input.value); input.classList.toggle('badword', b); input.setAttribute('aria-invalid', b); };
    f(); input.count = f; (this.counts ??= []).push(f);
    input.sync = () => { input.value = target[key]; f(); };
    return label ? el('label', {}, el('span', {}, label, cnt), input) : input;
  }
  /** what does not fit on the printed line is not taken: measured in real letter widths, so 60 W and 60 i are not the same */
  trim(input, key, target) {
    const ok = () => (key === 'name' ? fits(input.value, target.quote) : fits(target.name, input.value));
    this.full.hidden = ok();
    let at = input.selectionStart;
    while (input.value && !ok()) {
      const n = at > 1 && /[\udc00-\udfff]/.test(input.value[at - 1]) ? 2 : 1;
      if (at <= 0) at = input.value.length;
      input.value = input.value.slice(0, at - n) + input.value.slice(at);
      at -= n;
    }
    if (!this.full.hidden) input.setSelectionRange(at, at);
  }
  nameForm() {
    this.counts = [];
    if (this.cycBox) { this.cycBox.hidden = this.all; }
    if (this.files.length === 1 || this.all) {
      this.form.replaceChildren(this.field('Name (your student ID, real name or stage name)', 'name', 60, this.shared), this.field('Quote', 'quote', 200, this.shared),
        el('button', { class: 'shuffle', type: 'button', onclick: () => { this.shared.quote = this.quote(this.info, this.shared.name); this.full.hidden = true; this.nameForm(); this.live(); this.zoom(true); clearTimeout(this.unzoom); this.unzoom = setTimeout(() => this.zoom(false), 1500); } }, 'Another quote'));
      return;
    }
    this.rows = this.files.map((f, i) => el('tr', {}, el('td', {}, this.finalName(f)), el('td', {}, f.nameIn = this.field('', 'name', 60, f, i)), el('td', {}, f.quoteIn = this.field('', 'quote', 200, f, i))));
    this.form.replaceChildren(el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['File', 'Name', 'Quote'].map((t) => el('th', {}, t)))), el('tbody', {}, this.rows))));
    this.fill();
  }
  /** "Repeat": the rows up to the last one somebody typed in are the pattern for all others. */
  fill() {
    const k = Math.max(0, this.files.findLastIndex((f) => f.touched)) + 1;
    this.files.forEach((f, i) => {
      const off = this.cycle && i >= k;
      if (off) { f.name = this.files[i % k].name; f.quote = this.files[i % k].quote; f.nameIn.sync(); f.quoteIn.sync(); }
      f.nameIn.disabled = f.quoteIn.disabled = off;
      this.rows[i].classList.toggle('off', off);
    });
  }
  textOf(f) { return this.files.length === 1 || this.all ? this.shared : f; }
  live() {
    const f = this.files[this.at];
    const { name, quote } = this.textOf(f);
    this.pages.foot(name, quote);
    this.counts?.forEach((c) => c());
    this.rows?.forEach((r, i) => r.classList.toggle('at', i === this.at));
    const all = this.files.map((x) => this.textOf(x));
    const bad = all.some((x) => hasBlocked(x.name) || hasBlocked(x.quote));
    const empty = all.some((x) => !x.name.trim() || !x.quote.trim());
    const long = all.some((x) => !fits(x.name, x.quote));
    this.next.disabled = bad || empty || long;
    this.doubt.hidden = bad || !all.some((x) => rate(x.name) === 'unsure' || rate(x.quote) === 'unsure');
    this.next.className = `btn sm ${bad ? 'stop' : ''}`;
    this.next.textContent = bad ? 'Remove the vulgar words' : empty ? 'Fill in name and quote' : long ? 'Shorten name or quote' : 'Next';
  }
  zoom(on) { clearTimeout(this.unzoom); if (this.files[this.at].pdf) this.pages.zoom(on); }
  show(i) {
    this.at = i;
    const f = this.files[i];
    this.fan(f);
    this.count.textContent = `${i + 1} of ${this.files.length}: ${this.shortName(f)}`;
    this.view.classList.remove('cover');
    this.view.classList.remove('swap'); void this.view.offsetWidth; this.view.classList.add('swap');
    if (!f.pdf) {
      this.pages.close();
      this.view.replaceChildren(el('div', { class: 'pg first' }, el('div', { class: 'ph', style: 'padding:32px;text-align:center;line-height:22px' }, el('b', {}, this.finalName(f)), el('p', {}, 'Word and PowerPoint files are published as they are for now, without the printed line. Your name and quote are saved with the upload.'))));
      this.live();
      return;
    }
    this.pages.show(() => this.load(f), f.pages, f.list, () => (f.from ?? f).local);
    this.live();
  }

  // ------------------------------------------------------------------ step 3, question papers: one after the other
  papers() {
    this.sent ??= [];
    this.all_ = this.sent.length + this.files.length;
    this.view.classList.add('cover');
    this.turn.hidden = true;
    this.back.hidden = this.sent.length > 0;
    this.pages.sharp = true;
    this.whole = el('button', { class: 'whole', type: 'button', onclick: () => { this.far = !this.far; this.near(); } });
    this.left.replaceChildren(this.view, this.whole);
    this.ask();
    this.next.textContent = 'Upload this paper';
    this.paper(this.nextPaper());
  }
  /** the papers whose first page has been read come first, so that nobody waits for the others */
  nextPaper() { return this.files.find((f) => this.scanned(f)) ?? this.files.find((f) => f.g) ?? this.files[0]; }
  /** first page read, and looked for more papers in it */
  scanned(f) { return !!f.g && (!!f.from || !(f.pages > 1) || !!f.starts); }
  /** opens near the top, where course, exam and date are; the button shows the whole page */
  near() { this.pages.wide(!this.far); this.whole.textContent = this.far ? 'Zoom in' : 'Whole page'; }
  /** what the app thinks; asked again until page 1 of every paper has been read */
  async ask() {
    clearInterval(this.poll);
    const go = async () => {
      const open = this.files.filter((f) => !f.g);
      if (!open.length || this.step !== 3) { clearInterval(this.poll); return; }
      try {
        // all of them each time: the papers of one batch help each other
        for (const x of (await this.api(`/drafts/guess?ids=${this.files.map((f) => f.id)}`)).items) {
          const f = this.files.find((y) => y.id === x.id);
          if (!f || x.pending || (f.g && f.p3)) continue;             // on the screen already: nothing changes under the uploader's hands
          f.g = x;
          if (f === this.now) this.fillPaper(f);
        }
        this.counter();
        // still waiting for this one while another is ready: take that one, unless somebody is typing already
        const now = this.now;
        const ready = this.nextPaper();
        if (!now.g && ready?.g && !Object.keys(now.p3.touched).length && !this.right.contains(document.activeElement) && !this.back.disabled) { now.p3 = undefined; this.paper(ready); }
      } catch { /* asked again in a moment */ }
    };
    this.poll = setInterval(go, 900);
    await go();
  }
  counter() {
    if (!this.scan) return;
    const done = this.sent.length + this.files.filter((f) => this.scanned(f)).length;
    this.scan.hidden = this.all_ < 2;
    this.scan.classList.toggle('all', done >= this.all_);
    this.scan.style.setProperty('--p', done / this.all_);
    this.scan.firstChild.textContent = done >= this.all_ ? `All ${this.all_} scanned` : `Scanned ${done}/${this.all_}`;
  }
  paper(f) {
    this.now = f;
    f.p3 ??= { course: '', title: '', exam: '', year: 0, touched: {} };
    this.pages.show(() => this.load(f), f.pages, f.list, () => (f.from ?? f).local);
    this.pages.foot(this.textOf(f).name, this.textOf(f).quote);
    this.near();
    this.view.classList.remove('swap'); void this.view.offsetWidth; this.view.classList.add('swap');
    const v = f.p3;
    const mark = () => el('small', { class: 'mark' });
    const touch = (k) => { v.touched[k] = true; this.marks(f); this.slot(f); };
    this.cf = this.courseField({ get: () => [v.course, v.title, v.isNew], set: (c, t, n) => { v.course = c; v.title = t; v.isNew = n; touch('course'); } });
    this.xf = el('select', { onchange: () => { v.exam = this.xf.value; touch('exam'); } });
    this.yf = el('select', { onchange: () => { v.year = Number(this.yf.value); this.examList(f); touch('year'); } }, YEARS.map((y) => el('option', { value: y }, ay(y))));
    this.mk = { course: mark(), exam: mark(), year: mark() };
    this.cf.box.append(this.mk.course);
    this.there = el('div', { hidden: true });
    this.right.replaceChildren(
      this.scan = el('div', { class: 'scan', role: 'status' }, el('b', {}), el('div', {}, el('i'))),
      el('p', { class: 'lead', 'aria-live': 'polite' }, this.all_ > 1 ? `Paper ${this.sent.length + 1} of ${this.all_}` : 'Your paper'),
      this.reading = el('div', { class: 'reading', hidden: !!f.g }, el('i'), 'Reading the first page. You can already type.'),
      this.cf.box, el('label', {}, 'Exam', this.xf, this.mk.exam), el('label', {}, 'Academic year', this.yf, this.mk.year), this.there,
      this.files.length > 1 || this.sent.length ? el('button', { class: 'shuffle', type: 'button', onclick: () => { this.discard(f); this.sources = this.sources.filter((x) => x !== f); if (f.from) f.from.cutKey = ''; this.leave(f); } }, 'Leave this paper out') : '');
    this.right.onkeydown = (e) => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON' && !this.next.disabled) { e.preventDefault(); this.forward(); } };
    this.counter();
    this.fillPaper(f);
  }
  fillPaper(f) {
    const v = f.p3;
    const g = f.g ?? {};
    this.reading.hidden = !!f.g;
    if (g.course && !v.touched.course) { v.course = g.course.value; v.title = g.title ?? ''; v.isNew = !!g.isNew; this.cf.paint(); }
    if (g.year && !v.touched.year) v.year = g.year.value;
    if (g.exam && !v.touched.exam) v.exam = g.exam.value;
    if (v.year) this.yf.value = v.year; else this.yf.selectedIndex = -1;
    this.examList(f);
    this.marks(f);
    this.slot(f);
  }
  examList(f) {
    const v = f.p3;
    const list = this.info.exams.filter((k) => !v.year || examFits(k.v, v.year));
    if (!list.some((k) => k.v === v.exam)) v.exam = '';
    this.xf.replaceChildren(...(v.exam ? [] : [el('option', { value: '' }, 'Which exam?')]), ...list.map((k) => el('option', { value: k.v, selected: k.v === v.exam }, k.t)));
  }
  marks(f) {
    const v = f.p3;
    const have = { course: !!codeOf(v.course), exam: !!v.exam, year: !!v.year };
    for (const k of ['course', 'exam', 'year']) {
      const trust = v.touched[k] ? 'own' : f.g?.[k]?.trust;
      const m = this.mk[k];
      m.className = `mark ${!have[k] ? (f.g || v.touched[k] ? 'need' : '') : trust === 'check' ? 'look' : ''}`;
      m.textContent = !have[k] ? (f.g || v.touched[k] ? (k !== 'course' ? 'Please fill this in.' : v.isNew ? 'Please write the code (like CSL999) and the name.' : 'Please pick a course from the list.') : '') : k === 'course' && v.isNew ? 'A moderator will check this new course.' : trust === 'check' ? 'Our best guess. Please check it.' : trust === 'sure' ? 'Read from the paper.' : '';
    }
    this.next.disabled = !(have.course && have.exam && have.year) || (!!v.there && !v.clearer);
    this.next.title = this.next.disabled ? 'Fill in course, exam and year' : '';
  }
  /** is this paper in the library already? */
  async slot(f) {
    const v = f.p3;
    const key = [codeOf(v.course), v.year, v.exam].join('|');
    if (v.key === key) { this.showThere(f); return; }
    v.key = key; v.there = undefined; v.clearer = false;
    this.showThere(f);
    if (!codeOf(v.course) || !v.year || !v.exam) return;
    try {
      const r = await this.api(`/drafts/slot?course=${codeOf(v.course)}&year=${v.year}&exam=${v.exam}`);
      if (v.key === key) { v.there = r.there; if (f === this.now) this.showThere(f); }
    } catch { /* the server checks again when the paper is uploaded */ }
  }
  showThere(f) {
    const t = f.p3.there;
    this.there.hidden = !t;
    if (t) {
      const box = el('input', { type: 'checkbox', checked: f.p3.clearer, onchange: () => { f.p3.clearer = box.checked; this.marks(f); } });
      this.there.replaceChildren(el('div', { class: 'have' }, t.thumb && el('a', { href: `/items/${t.id}`, target: '_blank', rel: 'noopener' }, el('img', { src: `/items/${t.id}/thumb`, alt: 'The published paper' })),
        el('div', {}, el('b', {}, 'We already have this paper'), el('p', {}, t.title), el('label', { class: 'check' }, box, 'My copy is clearer or more complete'))));
    }
    this.marks(f);
  }
  async sendPaper() {
    const f = this.now;
    const v = f.p3;
    this.next.disabled = this.back.disabled = true;
    this.next.textContent = f.from || !(f.pages > 1) || f.starts ? 'Uploading...' : 'Looking at the pages...';
    const t = this.textOf(f);
    try {
      // the virus check may still run: the server finishes alone. Only a paper that could be several is looked at first.
      while (!this.scanned({ ...f, g: 1 }) && !f.no && this.dlg.open) await new Promise((ok) => setTimeout(ok, 200));
      if (f.no) throw Object.assign(new Error(f.why), { refused: true });
      if (f.question) throw new Error('Please answer the question about this file first.');
      const r = await this.api('/drafts/submit', 'POST', { files: [{ id: f.id, side: 'pyq', course: codeOf(v.course), year: v.year, kind: v.exam, name: t.name.trim(), quote: t.quote.trim(), clearer: !!v.clearer, ...(v.isNew ? { newCourse: v.title } : {}) }] });
      this.sent.push(...r.names);
      f.id = undefined;                                           // it is no draft any more
      this.view.classList.add('gone');
      await new Promise((ok) => setTimeout(ok, matchMedia('(prefers-reduced-motion:reduce)').matches ? 0 : 320));
      this.view.classList.remove('gone');
      this.leave(f);
    } catch (e) { if (e.refused) return; v.key = ''; this.slot(f); this.next.textContent = 'Upload this paper'; this.fail(e.message); this.marks(f); }
  }
  leave(f) {
    f.task?.then((x) => x.destroy()).catch(() => undefined);
    this.files = this.files.filter((x) => x !== f);
    this.all_ = this.sent.length + this.files.length;
    this.back.disabled = false;
    this.back.hidden = this.sent.length > 0;
    this.note.className = '';
    this.note.textContent = this.sent.length ? `Uploaded: ${this.sent.at(-1)}` : '';
    if (!this.files.length) { if (this.sent.length) { this.go(4); } else this.go(1); return; }
    this.next.textContent = 'Upload this paper';
    this.paper(this.nextPaper());
  }

  // ------------------------------------------------------------------ step 3 and 4
  review() {
    this.pages?.close();
    this.view?.remove();
    this.stack = el('div', { class: 'stack' }, this.files.map((f) => (f.card = el('div', { class: 'sheetcard' }, f.face))));
    this.left.replaceChildren(this.stack);
    this.fan();
    this.right.replaceChildren(el('p', { class: 'lead' }, `${this.files.length} file${this.files.length === 1 ? '' : 's'} for ${this.codeOnly()} ${this.courseTitle}`),
      el('ul', { class: 'sum' }, this.files.map((f) => { const t = this.textOf(f); return el('li', {}, el('b', {}, this.finalName(f)), el('br'), `${this.info.kinds.find((k) => k.v === f.kind)?.t}, ${f.mod.selectedOptions[0]?.textContent.replace(/^Module: not/, 'module not') ?? ''}`, el('br'), el('small', {}, `${t.quote.trim()} -${t.name.trim()}`)); })));
  }
  async submit() {
    this.next.disabled = this.back.disabled = true;
    this.next.textContent = 'Uploading...';
    try {
      const r = await this.api('/drafts/submit', 'POST', { files: this.files.map((f) => ({ id: f.id, side: this.side, course: this.codeOnly(), year: f.year, kind: f.kind, title: f.title.trim(), ...(this.courseNew ? { newCourse: this.courseTitle } : {}), module: this.modules.some((m) => String(m.no) === f.mod.value) || f.mod.value === '0' ? f.mod.value : '', name: this.textOf(f).name.trim(), quote: this.textOf(f).quote.trim() })) });
      this.names_ = r.names;
      this.go(4);
    } catch (e) { if (e.refused) return; this.next.disabled = false; this.next.textContent = 'Try again'; this.fail(e.message); } finally { this.back.disabled = false; }
  }
  thanks() {
    const tick = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    tick.setAttribute('viewBox', '0 0 24 24'); tick.setAttribute('width', '44'); tick.setAttribute('height', '44');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    for (const [k, v] of Object.entries({ d: 'M5 12.5l4.5 4.5L19 7.5', fill: 'none', stroke: '#0d1b1d', 'stroke-width': '2.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) p.setAttribute(k, v);
    tick.append(p);
    const n = this.sent?.length ?? this.files.length;
    this.right.onkeydown = null;
    this.right.replaceChildren(el('div', { class: 'done' }, el('div', { class: 'tick' }, tick), el('h1', {}, n === 1 ? 'Your file is on its way' : `Your ${n} files are on their way`),
      el('p', { class: 'lead' }, `The server finishes its checks alone, then a moderator looks at ${n === 1 ? 'it' : 'them'}. You can close this window. What happens to ${n === 1 ? 'it' : 'them'} is shown under My uploads.${this.info.tokens ? ' You earn a token for every approved file.' : ''}`)));
  }
}

let busy = false;
export async function openUpload(side, course, kind) {
  if (busy || document.querySelector('dialog.up')) return;
  busy = true;
  try {
    const css = document.querySelector('link[href="/assets/upload.css"]') ?? await new Promise((ok, no) => { const l = el('link', { rel: 'stylesheet', href: '/assets/upload.css', onload: () => ok(l), onerror: no }); document.head.append(l); });
    const r = css && await fetch('/upload.json');
    if (r.status === 401) { location.href = `/login?return_to=${encodeURIComponent(`/upload?side=${side}${course ? `&course=${course}` : ''}`)}`; return; }
    if (!r.ok) throw new Error('not available');
    window.crisperUpload = new Popup(await r.json(), side, course, kind);
  } catch { alert('The upload window could not open. Please reload the page.'); } finally { busy = false; }
}
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[href^="/upload?"]');
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey) return;
  e.preventDefault();
  const q = new URL(a.href).searchParams;
  openUpload(q.get('side') === 'material' ? 'material' : 'pyq', q.get('course') || '', q.get('kind') || '');
});
const auto = document.getElementById('open-upload');
if (auto) openUpload(auto.dataset.side, auto.dataset.course);
