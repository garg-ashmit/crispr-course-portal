import { describe, expect, it } from 'vitest';
import { IllegalTransitionError, STATUSES, assertTransition, canTransition, isFinal } from '../src/uploads/status.js';

describe('upload status machine', () => {
  it('allows the forward path', () => {
    expect(canTransition('uploaded', 'prepared')).toBe(true);
    expect(canTransition('uploaded', 'failed')).toBe(true);
    expect(canTransition('prepared', 'approved')).toBe(true);
    expect(canTransition('prepared', 'rejected')).toBe(true);
  });

  it('cannot skip a step or go backwards', () => {
    expect(canTransition('uploaded', 'approved')).toBe(false);
    expect(canTransition('uploaded', 'rejected')).toBe(false);
    expect(canTransition('prepared', 'uploaded')).toBe(false);
    expect(() => assertTransition('uploaded', 'approved')).toThrow(IllegalTransitionError);
  });

  it('treats rejected, failed and replaced as final', () => {
    for (const s of ['rejected', 'failed', 'replaced'] as const) {
      expect(isFinal(s)).toBe(true);
      for (const t of STATUSES) expect(canTransition(s, t)).toBe(false);
    }
  });
});
