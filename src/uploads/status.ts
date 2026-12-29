export const STATUSES = ['uploaded', 'prepared', 'approved', 'rejected', 'failed', 'replaced'] as const;
export type UploadStatus = (typeof STATUSES)[number];

// Mirrors uploads.enforce_status_transition() in the database, without its two exceptions for moderators: undo within a day, and cutting a bundle again.
const TRANSITIONS: Record<UploadStatus, readonly UploadStatus[]> = {
  uploaded: ['prepared', 'failed'],
  prepared: ['approved', 'rejected'],
  approved: ['replaced'],
  rejected: [],
  failed: [],
  replaced: [],
};

export function canTransition(from: UploadStatus, to: UploadStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isFinal(status: UploadStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export class IllegalTransitionError extends Error {
  constructor(readonly from: UploadStatus, readonly to: UploadStatus) {
    super(`illegal upload status transition ${from} -> ${to}`);
  }
}

export function assertTransition(from: UploadStatus, to: UploadStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}
