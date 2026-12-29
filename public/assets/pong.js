// A small game of pong on the paper while it is being loaded. It plays by itself; whoever moves the pointer over it takes the lower paddle.
// When the page is there, the next paddle only just misses, the ball leaves, and the page appears.
const calm = matchMedia('(prefers-reduced-motion:reduce)');
const JUST = 0.17;            // from the middle of the paddle to the ball when it only just misses: half a paddle, the ball, and a hair
const [GREEN, DARK, PALE] = ['#1fae98', '#137a69', '#dfe7e5'];

export class Pong {
  constructor(box) {
    this.box = box;
    this.began = performance.now();
    if (calm.matches) return;
    this.c = document.createElement('canvas');
    this.c.className = 'pong';
    this.c.setAttribute('aria-hidden', 'true');
    box.append(this.c);
    this.move = (e) => { const r = this.c.getBoundingClientRect(); if (r.width) this.me = (e.clientX - r.left) / r.width; };
    this.away = () => { this.me = undefined; };
    box.addEventListener('pointermove', this.move);
    box.addEventListener('pointerleave', this.away);
    this.p = [0.5, 0.5];                          // upper and lower paddle, 0 to 1
    this.score = [0, 0];
    this.serve(1);
    this.at = this.began;
    this.frame = requestAnimationFrame((t) => this.tick(t));
  }
  serve(down) { this.x = 0.5; this.y = 0.5; this.vx = (Math.random() < 0.5 ? -1 : 1) * (0.25 + Math.random() * 0.3); this.vy = down * 0.62; }
  tick(now) {
    const dt = Math.min(0.04, (now - this.at) / 1000);
    this.at = now;
    if (this.last) this.lastBall(dt); else { this.play(dt); if (this.soon) this.aim(this.soon); }
    this.draw();
    if (this.last && (this.y < -0.03 || this.y > 1.03)) { this.last.done(); return; }
    this.frame = requestAnimationFrame((t) => this.tick(t));
  }
  go(i, to, speed, dt) { this.p[i] += Math.max(-speed * dt, Math.min(speed * dt, Math.min(0.87, Math.max(0.13, to)) - this.p[i])); }
  play(dt) {
    this.x += this.vx * dt;
    this.y += this.vy * dt;
    if (this.x < 0.03 || this.x > 0.97) { this.vx = Math.abs(this.vx) * (this.x < 0.5 ? 1 : -1); this.x = Math.min(0.97, Math.max(0.03, this.x)); }
    this.go(0, this.vy < 0 ? this.x : 0.5, 0.75, dt);
    this.go(1, this.me ?? (this.vy > 0 ? this.x : 0.5), this.me === undefined ? 0.75 : 6, dt);
    if (this.y < 0.05 && this.vy < 0) { if (Math.abs(this.x - this.p[0]) < 0.16) this.hit(0); else if (this.y < -0.03) { this.score[1] += 1; this.serve(1); } }
    if (this.y > 0.95 && this.vy > 0) { if (Math.abs(this.x - this.p[1]) < 0.16) this.hit(1); else if (this.y > 1.03) { this.score[0] += 1; this.serve(-1); } }
  }
  /** The last ball: the paddle it flies to runs after it and comes a hair too late. The ball bends a little, so that it is always this close. */
  aim(done) {
    const i = this.vy < 0 ? 0 : 1;
    const way = i ? 0.95 - this.y : this.y - 0.05;
    if (way / Math.abs(this.vy) < 0.3) { this.soon = done; return; }                    // too close to look natural: this one is still played
    this.soon = undefined;
    const time = Math.min(0.7, way / Math.abs(this.vy));
    const paddle = this.p[i];
    const side = Math.abs(this.x - paddle) > 0.05 ? Math.sign(this.x - paddle) : Math.sign(this.vx) || 1;
    let stop = Math.min(0.87, Math.max(0.13, paddle + side * 0.22 * time));
    let to = stop + side * JUST;
    if (to < 0.04 || to > 0.96) { stop = side > 0 ? 0.96 - JUST : 0.04 + JUST; to = side > 0 ? 0.96 : 0.04; }       // near the wall there is still room for the ball
    this.vy = (i ? 1 : -1) * (way / time);
    this.last = { i, done, stop, speed: Math.abs(stop - paddle) / time, to };
  }
  lastBall(dt) {
    const l = this.last;
    const left = (l.i ? 0.95 - this.y : this.y - 0.05) / Math.abs(this.vy);
    const bend = left > 2 * dt ? (2 * (l.to - this.x - this.vx * left)) / left ** 2 : 0;
    if (left <= 0) this.vx *= 0.8;                                                                                 // past the paddle: straight on
    this.x += this.vx * dt + 0.5 * bend * dt * dt;
    this.vx += bend * dt;
    if (this.x < 0.03 || this.x > 0.97) { this.vx = 0; this.x = Math.min(0.97, Math.max(0.03, this.x)); }
    this.y += this.vy * dt;
    if (l.i && this.me !== undefined) this.go(1, this.me, 6, dt); else this.go(l.i, l.stop, l.speed, dt);
  }
  hit(i) { this.vy = (i ? -1 : 1) * Math.min(1, Math.abs(this.vy) * 1.03); this.vx = Math.max(-0.8, Math.min(0.8, this.vx * 0.6 + (this.x - this.p[i]) * 3)); }
  draw() {
    const d = Math.min(devicePixelRatio || 1, 2);
    const [w, h] = [this.c.clientWidth, this.c.clientHeight];
    if (this.c.width !== Math.round(w * d) || this.c.height !== Math.round(h * d)) { this.c.width = Math.round(w * d); this.c.height = Math.round(h * d); }
    const g = this.c.getContext('2d');
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = PALE;
    for (let x = 10; x < w - 10; x += 16) g.fillRect(x, h / 2 - 1, 8, 2);
    g.textAlign = 'center';
    if (this.me !== undefined || this.score[1]) { g.font = '700 40px Montserrat,Helvetica,Arial,sans-serif'; g.fillText(this.score[0], w / 2, h / 2 - 20); g.fillText(this.score[1], w / 2, h / 2 + 50); }
    else { g.fillStyle = '#5b6363'; g.font = '500 12px Montserrat,Helvetica,Arial,sans-serif'; g.fillText('Move over the page to play', w / 2, h / 2 + 24); }
    g.fillStyle = DARK;
    const bar = (x, y) => { g.beginPath(); g.roundRect((x - 0.13) * w, y, 0.26 * w, 7, 4); g.fill(); };
    bar(this.p[0], 0.05 * h - 12); bar(this.p[1], 0.95 * h + 5);
    g.fillStyle = GREEN;
    g.beginPath(); g.arc(this.x * w, this.y * h, 7, 0, 7); g.fill();
  }
  /** the miss; about half a second, and not at all when the game has hardly begun */
  finish() {
    if (!this.c || performance.now() - this.began < 300) { this.stop(); return Promise.resolve(); }
    return new Promise((done) => { this.aim(done); setTimeout(done, 1400); }).then(() => this.stop());
  }
  stop() {
    cancelAnimationFrame(this.frame);
    this.c?.remove();
    this.box.removeEventListener('pointermove', this.move);
    this.box.removeEventListener('pointerleave', this.away);
  }
}

/** the game in `box` when `ready` takes longer than a moment; gives back what `ready` gives */
export async function playUntil(box, ready) {
  let game;
  const t = setTimeout(() => { game = new Pong(box); }, 350);
  try { const r = await ready; clearTimeout(t); await game?.finish(); return r; } catch (e) { clearTimeout(t); game?.stop(); throw e; }
}
