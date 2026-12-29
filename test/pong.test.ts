import { expect, it, vi } from 'vitest';

vi.stubGlobal('matchMedia', () => ({ matches: false }));
const { Pong } = (await import(new URL('../public/assets/pong.js', import.meta.url).href)) as any;

it('misses the last ball by a hair, soon, and without a jump', () => {
  for (let n = 0; n < 3000; n++) {
    const g = Object.create(Pong.prototype);
    g.p = [0.5, 0.5]; g.score = [0, 0]; g.serve(n % 2 ? 1 : -1);
    const dt = 1 / 60;
    for (let i = 0; i < n % 400; i++) g.play(dt);
    let t = 0;
    g.aim(() => undefined);
    while (!g.last) { g.play(dt); t += dt; if (g.soon) g.aim(g.soon); }
    const side = g.last.i; let crossed: number | undefined;
    while (g.y > -0.03 && g.y < 1.03 && t < 2) {
      const [p, x] = [g.p[side], g.x]; g.lastBall(dt); t += dt;
      expect(Math.abs(g.p[side] - p)).toBeLessThan(0.02); expect(Math.abs(g.x - x)).toBeLessThan(0.09);                       // no jump
      if (crossed === undefined && (g.y < 0.05 || g.y > 0.95)) crossed = Math.abs(g.x - g.p[side]);
    }
    expect(t).toBeLessThan(1.3); expect(crossed).toBeGreaterThan(0.145); expect(crossed).toBeLessThan(0.21);                      // half a paddle is 0.13
  }
});
