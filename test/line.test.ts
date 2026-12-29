import { describe, expect, it } from 'vitest';
import { QUOTES } from '../src/web/drafts.js';

const { filled, fits } = (await import(new URL('../public/assets/line.js', import.meta.url).href)) as { filled(n: string, q: string): number; fits(n: string, q: string): boolean };

describe('the printed line', () => {
  it('takes 69 of the widest letters and far more ordinary ones', () => {
    expect(fits('W'.repeat(19), 'W'.repeat(49))).toBe(true);
    expect(fits('W'.repeat(20), 'W'.repeat(50))).toBe(false);
    expect(fits('ST22CSE001', 'Every paper you share today saves somebody a sleepless night before the exam tomorrow. Pass it on to your juniors.')).toBe(true);
    expect(fits('W'.repeat(60), 'i')).toBe(true); expect(fits('क'.repeat(30), 'क'.repeat(40))).toBe(false);
  });
  it('has room for every quote the app suggests, next to a long name', () => {
    for (const q of QUOTES) expect(filled('Venkata Satyanarayana Reddy', q)).toBeLessThan(1);
  });
});
