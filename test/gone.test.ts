import { expect, it } from 'vitest';
import { gone } from '../src/tools/gone.js';

it('a file that is gone from the app leaves the backup after 14 days, not before, and never one the app has', () => {
  const day = 86_400_000, t = Date.parse('2027-01-01T02:40:00Z');
  const first = gone(['q/a', 'q/b', 'p/c'], new Set(['q/a']), '', t, 14);
  expect(first).toMatchObject({ remove: [], waiting: 2 });
  expect(gone(['q/a', 'q/b', 'p/c'], new Set(['q/a']), first.list, t + 14 * day - 1, 14)).toMatchObject({ remove: [], list: first.list });
  expect(gone(['q/a', 'q/b', 'p/c'], new Set(['q/a']), first.list, t + 14 * day, 14)).toEqual({ remove: ['q/b', 'p/c'], list: '', waiting: 0 });
  // q/b was only away for a while: when it goes again, its 14 days start again
  const back = gone(['q/a', 'q/b', 'p/c'], new Set(['q/a', 'q/b']), first.list, t + 5 * day, 14);
  expect(back.list).toBe(`p/c\t${new Date(t).toISOString()}\n`);
  expect(gone(['q/a', 'q/b'], new Set(['q/a']), back.list, t + 14 * day, 14)).toMatchObject({ remove: [], waiting: 1 });
  for (const wrong of [0, -1, NaN]) expect(() => gone([], new Set(), '', t, wrong)).toThrow();
});
