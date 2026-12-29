/** Server side of public/assets/language.js, the one implementation of the language check. */
export type Rating = 'clean' | 'unsure' | 'blocked';
const mod = (await import(new URL('../../public/assets/language.js', import.meta.url).href)) as { BLOCKED: string[]; rate(t: string): Rating; hasBlocked(t: string): boolean };
export const BLOCKED = mod.BLOCKED;
export const rate = mod.rate;
export const hasBlocked = mod.hasBlocked;
