// The GPA page. All numbers stay in this browser (localStorage); the server only sends the subjects and credits of every branch.
import { CURVE, GRADES, after, choices, creditsOf, height, letter, move, sgpaFor, sgpaOf, share, solve, standing } from '/assets/gpa-math.js';
import { el } from '/assets/pages.js';

const KEY = 'gpa-1';
const two = (x) => (Number.isFinite(x) ? x.toFixed(2) : '–');
const clamp = (x, a = 4, b = 10) => Math.min(b, Math.max(a, x));
const svg = (tag, props = {}, ...kids) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(props)) n.setAttribute(k, v); n.append(...kids); return n; };
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; } };

export function start(root, data) { if (!root.dataset.started) { root.dataset.started = '1'; new Gpa(root, data); } }

class Gpa {
  constructor(root, data) {
    Object.assign(this, { root, data });
    const had = load();
    const sem = data.me?.semester ?? had.sem ?? 1;
    this.s = { branch: data.me?.programme ?? had.branch ?? 'CSE', sem, cgpa: had.at === sem ? had.cgpa ?? '' : '', credits: null, target: had.target ?? 8, future: {} };
    this.subjects();
    this.build();
  }
  save() { try { localStorage.setItem(KEY, JSON.stringify({ branch: this.s.branch, sem: this.s.sem, at: this.s.sem, cgpa: this.s.cgpa, target: this.s.target })); } catch { /* private window */ } }
  subjects() {
    this.list = this.data.plan[this.s.branch][this.s.sem - 1].filter((c) => c.credits).map((c, i) => ({ id: `c${i}`, on: true, ...c, grade: 8 }));
    this.next = this.list.length;
    this.free();
  }
  free() { this.grade = null; this.recent = []; this.said = ''; }
  get taken() { return this.list.filter((c) => c.on && c.credits > 0); }
  get now() { return creditsOf(this.taken); }
  get had() { return this.s.sem === 1 ? 0 : this.s.credits ?? this.data.plan[this.s.branch].slice(0, this.s.sem - 1).reduce((a, l) => a + creditsOf(l), 0); }
  /** null while the CGPA so far is missing or not between 4 and 10 */
  get cgpa() { if (this.s.sem === 1) return 0; const x = Number(this.s.cgpa); return this.s.cgpa !== '' && x >= 4 && x <= 10 ? x : null; }

  build() {
    const pick = (label, value, options, change) => el('label', {}, label, el('select', { onchange: (e) => change(e.target.value) }, options.map(([v, t]) => el('option', { value: v, selected: String(v) === String(value) }, t))));
    const again = () => { this.s.credits = null; this.subjects(); this.save(); this.build(); };
    this.creditBox = el('input', { type: 'number', min: 0, max: 200, value: this.had, oninput: (e) => { this.s.credits = Math.max(0, Math.round(Number(e.target.value) || 0)); this.update(); } });
    this.past = this.s.sem === 1 ? null : el('input', { type: 'number', min: 4, max: 10, step: 0.01, inputMode: 'decimal', placeholder: '4.00 to 10.00', value: this.s.cgpa, 'aria-describedby': 'g-ask', oninput: (e) => { this.s.cgpa = e.target.value; this.save(); this.update(); } });
    this.ask = el('p', { class: 'g-ask', id: 'g-ask', role: 'status' });
    const you = el('section', { class: 'g-card g-you' },
      pick('Branch', this.s.branch, Object.entries(this.data.programmes).map(([k, v]) => [k, `${k}, ${v}`]), (v) => { this.s.branch = v; again(); }),
      pick('Semester you are in', this.s.sem, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, `Semester ${n}`]), (v) => { this.s.sem = Number(v); this.s.future = {}; this.s.cgpa = ''; again(); this.past?.focus(); }),
      ...(this.s.sem === 1 ? [el('p', { class: 'g-note' }, 'In your first semester the CGPA is simply your SGPA.')] : [
        el('label', { class: 'g-past' }, `Your CGPA after semester ${this.s.sem - 1}`, this.past),
        el('label', {}, 'Credits until then', this.creditBox), this.ask]));
    this.rest = [this.first(), this.second(), this.facts(), this.curve()];
    this.root.replaceChildren(you, ...this.rest);
    this.update();
  }

  // ------------------------------------------------------------------ 1: from grades to CGPA
  first() {
    this.rows = el('div', { class: 'g-rows' });
    this.out1 = [el('b', {}), el('b', {})];
    this.drawRows();
    const name = el('input', { type: 'text', maxLength: 60, placeholder: 'Another subject', 'aria-label': 'Name of another subject' });
    const cr = el('input', { type: 'number', min: 1, max: 20, value: 3, 'aria-label': 'Its credits' });
    const add = () => { this.list.push({ id: `c${this.next++}`, code: '', title: name.value.trim() || 'Another subject', credits: Math.min(20, Math.max(1, Math.round(Number(cr.value) || 3))), on: true, grade: 8 }); name.value = ''; this.free(); this.drawRows(); this.update(); };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    return el('section', { class: 'g-card' }, el('h2', {}, 'What will my CGPA be?'), el('p', { class: 'muted' }, 'Tick the subjects you take and choose the grade you expect in each.'), this.rows,
      el('div', { class: 'g-add' }, name, cr, el('button', { class: 'btn ghost sm', type: 'button', onclick: add }, 'Add')),
      el('div', { class: 'g-result' }, el('div', {}, el('span', {}, 'SGPA this semester'), this.out1[0]), el('div', { class: 'main' }, el('span', {}, 'Your CGPA would be'), this.out1[1])));
  }
  /** the row of grade buttons; show(grade, allowed) paints it */
  pills(label, pick) {
    const all = GRADES.map(([l, p]) => el('button', { type: 'button', role: 'radio', onclick: () => pick(p) }, l));
    const show = (v, can) => all.forEach((b, i) => {
      const p = GRADES[i][1];
      b.classList.toggle('on', p === v); b.setAttribute('aria-checked', String(p === v));
      b.disabled = !!can && !can.includes(p); b.title = b.disabled ? 'Not possible with this SGPA' : `${p} points`;
    });
    return { box: el('div', { class: 'g-pills', role: 'radiogroup', 'aria-label': label }, all), show };
  }
  drawRows() {
    this.rows.replaceChildren(...this.list.map((c) => {
      const row = el('div', { class: `g-row ${c.on ? '' : 'off'}` });
      const pills = this.pills(`Expected grade in ${c.title}`, (p) => { c.grade = p; pills.show(p); this.update(); });
      pills.show(c.grade);
      row.append(el('label', { class: 'g-name' }, el('input', { type: 'checkbox', checked: c.on, onchange: (e) => { c.on = e.target.checked; row.classList.toggle('off', !c.on); this.free(); this.update(); } }), el('span', {}, c.code ? el('b', {}, c.code) : '', ` ${c.title}`)),
        el('label', { class: 'g-cr' }, el('input', { type: 'number', min: 1, max: 20, value: c.credits, 'aria-label': `Credits of ${c.title}`, onchange: (e) => { c.credits = Math.min(20, Math.max(1, Math.round(Number(e.target.value) || 1))); e.target.value = c.credits; this.free(); this.update(); } }), 'credits'), pills.box);
      return row;
    }));
  }

  // ------------------------------------------------------------------ 2: from a wish to grades
  second() {
    this.slide = el('input', { type: 'range', min: 4, max: 10, step: 0.01, value: this.s.target, 'aria-label': 'SGPA this semester', oninput: (e) => this.aim(Number(e.target.value)) });
    this.goal = el('input', { type: 'number', min: 4, max: 10, step: 0.01, inputMode: 'decimal', 'aria-label': 'CGPA after this semester', oninput: (e) => {
      if (this.cgpa === null || e.target.value === '') return;
      const x = sgpaFor(Number(e.target.value), this.cgpa, this.had, this.now);
      this.hint.textContent = x > 10.005 ? `Not possible this semester: even 10.00 gives you ${two(after(this.cgpa, this.had, 10, this.now))}.` : x < 3.995 ? `You cannot fall that low: 4.00 still gives you ${two(after(this.cgpa, this.had, 4, this.now))}.` : '';
      this.aim(clamp(x), true);
    }, onblur: () => { this.hint.textContent = ''; this.update(); } });
    this.num = el('button', { class: 'g-num', type: 'button', 'aria-expanded': 'false', onclick: () => { this.openPlan = !this.openPlan; this.update(); } });
    this.hint = el('p', { class: 'g-hint', role: 'status' });
    this.plan = el('div', { class: 'g-plan', hidden: true });
    this.openPlan = false; this.key = null;
    return el('section', { class: 'g-card' }, el('h2', {}, 'What do I need?'), el('p', { class: 'muted' }, 'Move the slider, or type the CGPA you want. Click the SGPA to see which grades get you there.'),
      el('div', { class: 'g-two' }, el('div', {}, el('span', {}, 'SGPA this semester'), this.num), el('div', { class: 'arrow', 'aria-hidden': 'true' }, '→'), el('div', {}, el('span', {}, 'CGPA after it'), this.goal)),
      el('div', { class: 'g-slide' }, this.slide, el('div', { class: 'g-scale', 'aria-hidden': 'true' }, [4, 5, 6, 7, 8, 9, 10].map((n) => el('i', {}, n)))), this.hint, this.plan);
  }
  aim(x, typing) { this.s.target = clamp(x); this.free(); this.save(); this.update(typing); }
  /** which grades: one row for every number of credits, each opens into its subjects */
  drawPlan() {
    this.plan.hidden = !this.openPlan;
    this.num.setAttribute('aria-expanded', String(this.openPlan));
    if (!this.openPlan) return;
    const c = this.taken;
    if (!c.length) { this.plan.replaceChildren(el('p', { class: 'muted' }, 'Tick at least one subject above.')); return; }
    if (!this.grade) this.grade = solve(c, this.s.target * this.now);
    const real = sgpaOf(c, this.grade);
    const sizes = [...new Set(c.map((x) => x.credits))].sort((a, b) => b - a);
    const key = c.map((x) => x.id + x.credits).join();
    if (this.key !== key) {                                          // new subjects: build; otherwise only the numbers change, so the slider above can be dragged
      this.key = key;
      this.parts = {};
      this.open ??= new Set();
      this.sum = el('p', { class: 'g-sum' });
      this.note = el('p', { class: 'g-hint', role: 'status' });
      this.plan.replaceChildren(this.sum, ...sizes.map((n) => {
        const l = c.filter((x) => x.credits === n);
        const chips = el('span', { class: 'g-chips' });
        const box = el('details', { class: 'g-group', open: this.open.has(n), ontoggle: () => { if (box.open) this.open.add(n); else this.open.delete(n); } },
          el('summary', {}, el('span', { class: 'g-of' }, el('b', {}, `${n} credit${n === 1 ? '' : 's'}${l.length > 1 ? ' each' : ''}`), el('small', {}, l.map((x) => x.code || x.title).join(', '))), chips),
          l.map((x) => {
            const pills = this.pills(`Grade in ${x.title}`, (v) => {
              const was = this.grade;
              const r = move(c, was, this.recent, x.id, v);
              if (!r) return;
              this.grade = r.grade; this.recent = r.recent;
              const others = c.filter((y) => y.id !== x.id && was[y.id] !== r.grade[y.id]).map((y) => `${y.code || y.title} ${letter(was[y.id])} → ${letter(r.grade[y.id])}`);
              this.said = others.length ? `SGPA kept. Changed: ${others.join(', ')}.` : '';
              this.update();
            });
            this.parts[x.id] = pills;
            return el('div', { class: 'g-sub' }, el('span', { class: 'g-subname' }, x.code ? el('b', {}, x.code) : '', ` ${x.title}`), pills.box);
          }));
        this.parts[`n${n}`] = { chips, l };
        return box;
      }), this.note, this.locked = el('p', { class: 'g-note' }, 'Grey grades are not possible with this SGPA: the other subjects could not make up for them. Move the slider above to change the SGPA.'), el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { this.free(); this.update(); } }, 'Spread evenly again'));
    }
    this.sum.replaceChildren('Closest SGPA you can really get: ', el('b', {}, two(real)), real - this.s.target > 0.004 ? ` (you asked for ${two(this.s.target)}, grades only allow certain steps)` : '');
    this.note.textContent = this.said;
    const can = choices(c, this.grade);
    for (const x of c) this.parts[x.id].show(this.grade[x.id], can[x.id]);
    this.locked.hidden = c.every((x) => can[x.id].length === GRADES.length);
    for (const n of sizes) { const { chips, l } = this.parts[`n${n}`]; chips.replaceChildren(...GRADES.map(([t, v]) => [t, l.filter((x) => this.grade[x.id] === v).length]).filter(([, k]) => k).map(([t, k]) => el('span', {}, el('b', {}, k), ` × ${t}`))); }
  }

  // ------------------------------------------------------------------ 3: how far up and down
  facts() {
    this.max = el('b', {}); this.min = el('b', {}); this.maxText = el('p', {}); this.minText = el('p', {});
    const left = [];
    for (let n = this.s.sem + 1; n <= 8; n++) left.push(n);
    this.left = left.map((n) => ({ n, credits: creditsOf(this.data.plan[this.s.branch][n - 1]) }));
    this.end = el('b', {});
    const boxes = left.map((n) => el('label', {}, `Sem ${n}`, el('input', { type: 'number', min: 4, max: 10, step: 0.1, inputMode: 'decimal', value: (this.s.future[n] ?? 10).toFixed(1), oninput: (e) => { this.s.future[n] = e.target.value === '' ? 10 : clamp(Number(e.target.value)); this.update(); }, onblur: (e) => { e.target.value = String(Number((this.s.future[n] ?? 10).toFixed(2))); } })));
    return el('section', { class: 'g-card' }, el('h2', {}, 'How far can I still get?'),
      el('div', { class: 'g-facts' }, el('div', {}, el('span', {}, 'The highest you can reach'), this.max, this.maxText), el('div', {}, el('span', {}, 'The lowest you can fall'), this.min, this.minText)),
      left.length ? el('details', { class: 'g-future' }, el('summary', {}, 'Plan the coming semesters yourself'), el('div', { class: 'g-boxes' }, boxes), el('p', { class: 'g-sum' }, 'CGPA at the end of semester 8: ', this.end)) : '');
  }

  // ------------------------------------------------------------------ 4: among the others
  curve() {
    const [W, H, L, B] = [720, 250, 20, 34];
    this.x = (v) => L + ((v - CURVE.from) / (CURVE.to - CURVE.from)) * (W - 2 * L);
    const y = (v) => H - B - height(v) * (H - B - 46);
    const line = (a, b) => { const p = []; for (let i = 0; i <= 80; i++) { const v = a + ((b - a) * i) / 80; p.push(`${this.x(v).toFixed(1)},${y(v).toFixed(1)}`); } return p; };
    this.under = (v) => `M${this.x(CURVE.from)},${H - B} L${line(CURVE.from, Math.max(CURVE.from + 0.001, v)).join(' L')} L${this.x(v).toFixed(1)},${H - B} Z`;
    this.area = svg('path', { class: 'behind' });
    this.stem = svg('line', { class: 'stem', y2: H - B }); this.dot = svg('circle', { class: 'dot', r: 6 }); this.tag = svg('text', { class: 'tag', 'text-anchor': 'middle' });
    this.yOf = y;
    this.hair = svg('line', { class: 'hair', y1: 20, y2: H - B, visibility: 'hidden' });
    this.tip = el('div', { class: 'g-tip', hidden: true });
    const pic = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Bell curve of CGPAs from 4 to 10 with your place on it' },
      svg('path', { class: 'all', d: this.under(CURVE.to) }), this.area, svg('path', { class: 'line', d: `M${line(CURVE.from, CURVE.to).join(' L')}` }), svg('line', { class: 'base', x1: L, x2: W - L, y1: H - B, y2: H - B }),
      ...[4, 5, 6, 7, 8, 9, 10].map((v) => { const t = svg('text', { class: 'tick', x: this.x(v), y: H - B + 20, 'text-anchor': 'middle' }); t.textContent = v; return t; }), this.hair, this.stem, this.dot, this.tag);
    const box = el('div', { class: 'g-chart' }, pic, this.tip);
    pic.addEventListener('pointermove', (e) => {
      const r = pic.getBoundingClientRect();
      const v = Math.round(clamp(CURVE.from + (((e.clientX - r.left) / r.width) * W - L) / (W - 2 * L) * (CURVE.to - CURVE.from)) * 10) / 10;
      const s = standing(v, this.data.seats);
      this.hair.setAttribute('x1', this.x(v)); this.hair.setAttribute('x2', this.x(v)); this.hair.setAttribute('visibility', 'visible');
      this.tip.hidden = false;
      this.tip.replaceChildren(el('b', {}, `CGPA ${v.toFixed(1)}`), `ahead of about ${s.behind}`, el('br'), `about ${s.ahead} ahead`);
      this.tip.style.left = `${Math.min(88, Math.max(12, (this.x(v) / W) * 100))}%`;
    });
    pic.addEventListener('pointerleave', () => { this.hair.setAttribute('visibility', 'hidden'); this.tip.hidden = true; });
    this.stand = [el('b', {}), el('b', {})];
    return el('section', { class: 'g-card' }, el('h2', {}, 'Where would I stand?'), this.who = el('p', { class: 'muted' }), box,
      el('div', { class: 'g-facts' }, el('div', { class: 'key' }, el('span', {}, 'Students behind you'), this.stand[0]), el('div', {}, el('span', {}, 'Students ahead of you'), this.stand[1])),
      el('p', { class: 'g-note' }, `This is an estimate, not real marks: it assumes a normal curve around ${CURVE.mean.toFixed(1)} between 4 and 10, and all ${this.data.seats} B.Tech seats of one year. Nobody’s real CGPA is used.`));
  }

  update(typing) {
    const [c, cg, had, now] = [this.taken, this.cgpa, this.had, this.now];
    // everything below needs the CGPA so far: closed until it is there
    this.root.classList.toggle('g-closed', cg === null);
    for (const x of this.rest) x.inert = cg === null;
    if (this.past) {
      const wrong = this.s.cgpa !== '' || this.past.validity.badInput;
      this.past.setAttribute('aria-invalid', String(cg === null && wrong));
      this.ask.textContent = cg !== null ? '' : wrong ? 'The CGPA must be between 4.00 and 10.00.' : `Enter your CGPA after semester ${this.s.sem - 1} first, then the calculator opens.`;
    }
    const mine = Object.fromEntries(c.map((x) => [x.id, x.grade]));
    const sg1 = c.length ? sgpaOf(c, mine) : NaN;
    const cga = (s) => (cg === null || !now ? NaN : after(cg, had, s, now));
    this.out1[0].textContent = two(sg1);
    this.out1[1].textContent = cg === null ? 'enter your CGPA first' : two(cga(sg1));
    this.out1[1].classList.toggle('ask', cg === null);
    if (this.creditBox && document.activeElement !== this.creditBox) this.creditBox.value = had;
    const t = this.s.target;
    this.slide.value = t; this.slide.style.setProperty('--at', `${((t - 4) / 6) * 100}%`);
    this.num.textContent = two(t);
    this.goal.disabled = cg === null; this.goal.placeholder = cg === null ? 'enter your CGPA first' : '';
    if (!typing) this.goal.value = cg === null ? '' : two(cga(t));
    this.drawPlan();
    const end = (of) => { let [v, k] = [cga(t), had + now]; for (const f of this.left) { v = after(v, k, of(f.n), f.credits); k += f.credits; } return v; };
    const last = this.left.length ? `This semester ${two(t)} (your slider), then ` : `With ${two(t)} this semester (your slider).`;
    this.max.textContent = two(end(() => 10)); this.min.textContent = two(end(() => 4));
    this.maxText.textContent = this.left.length ? `${last}10.0 in every one. Never higher than this.` : last; this.minText.textContent = this.left.length ? `${last}4.0 in every one.` : last;
    this.end.textContent = two(end((n) => this.s.future[n] ?? 10));
    const at = cga(t);
    const here = Number.isFinite(at) ? clamp(at) : null;
    this.who.textContent = here === null ? 'Enter your CGPA above to see your place.' : `With a CGPA of ${two(at)} after this semester, among the ${this.data.seats} B.Tech students of one year:`;
    for (const n of [this.area, this.stem, this.dot, this.tag]) n.setAttribute('visibility', here === null ? 'hidden' : 'visible');
    const s = here === null ? null : standing(here, this.data.seats);
    this.stand[0].textContent = s ? `about ${s.behind}` : '–'; this.stand[1].textContent = s ? `about ${s.ahead}` : '–';
    if (here === null) return;
    this.area.setAttribute('d', this.under(here));
    const [x, y] = [this.x(here), this.yOf(here)];
    this.stem.setAttribute('x1', x); this.stem.setAttribute('x2', x); this.stem.setAttribute('y1', y); this.dot.setAttribute('cx', x); this.dot.setAttribute('cy', y);
    // beside the point on the side where the curve falls; near the right end above it, where there is room
    const side = here < CURVE.mean ? 'end' : x < 540 ? 'start' : 'end';
    this.tag.setAttribute('text-anchor', side); this.tag.setAttribute('x', side === 'start' ? x + 14 : here < CURVE.mean ? Math.max(190, x - 14) : x + 8); this.tag.setAttribute('y', here < CURVE.mean || side === 'start' ? y - 8 : y - 70); this.tag.textContent = `You: ${two(at)}, top ${Math.max(1, Math.round((1 - share(here)) * 100))}%`;
  }
}
