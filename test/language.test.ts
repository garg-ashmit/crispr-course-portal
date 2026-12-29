import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BLOCKED, hasBlocked, rate } from '../src/content/language.js';

describe('language check', () => {
  it('catches disguised words', () => {
    for (const t of ['what the fuck', 'FuCk1ng hell', 'f u c k', 'f.u.c.k', 'sh1t', 'fuuuuck', 'chutiya', '@sshole', 'm@d@rch0d', 'बहनचोद']) expect(hasBlocked(t), t).toBe(true);
  });
  it('leaves ordinary words alone', () => {
    for (const t of ['class assignment', 'Scunthorpe', 'Dickens', 'grape', 'analysis', 'cocktail', 'Essex', 'shift register', 'assassin', 'a b c d', 'Rahul & Priya', 'जय हिन्द', 'ST22CSE001', "Don't panic!"]) expect(hasBlocked(t), t).toBe(false);
  });
  it('sees through symbols, look-alike letters and gaps', () => {
    for (const t of ['F*ck', '@ss', 'a$$', 'fck', 'ch*tiya', 'fück', 'sh#t', 'fu\u0441k', 'what the f*ck', 's**t']) expect(rate(t), t).toBe('blocked');
    for (const t of ['f***', 'fu ck', 'mc bc', 'wtf bro', 'the pen is mightier']) expect(rate(t), t).toBe('unsure');
    for (const t of ['pass', 'assess', 'C++ & C#', '5* hotel', 'a*b = b*a', 'Keep going...', '100% effort', '*star*', 'M.C. Escher art', 'Shital']) expect(rate(t), t).toBe('clean');
  });
  it('uses the same words for documents', () => {
    expect(readFileSync(new URL('../workers/content_workers/job/blocked_words.txt', import.meta.url), 'utf8').trim().split('\n')).toEqual(BLOCKED);
  });
});
