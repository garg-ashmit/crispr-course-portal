import type { Pool } from 'pg';
import { inTx, type UploadRow } from '../content/service.js';
import { ID } from '../content/college.js';
import type { ObjectStore } from '../storage/object-store.js';

export const ERASED_NAME = 'deleted user';

/** The original upload of a deleted person: deleted by the workers after the new copy is checked, and closed from the first moment. */
export const originalGone = (u: Pick<UploadRow, 'uploader_name'>): boolean => u.uploader_name === ERASED_NAME;

/** Does a text contain a student ID, or a part of the name this person used? */
export function names(u: Pick<UploadRow, 'uploader_name' | 'uploader_student_id' | 'footer_author'>, text: string): boolean {
  const words = (t: string) => t.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w.length > 2);
  const own = new Set([u.uploader_name, u.uploader_student_id, u.footer_author].flatMap((x) => words(x ?? '')));
  return new RegExp(ID, 'i').test(text) || words(text).some((w) => own.has(w));
}

/**
 * user.deleted: signs the person out, removes everything that is not published, and takes name and student ID off what is. Safe to repeat.
 * Published files stay; the workers print them again without name and student ID (reprint), and take the
 * names out of Word and PowerPoint files. The workers delete the original upload once the new copy is checked; until then nobody can open it (originalGone). The quote stays, unless it names the person.
 * Kept: bare ids in decisions, the audit log and the ledger requests: once the account is gone such an id leads to nobody.
 */
export async function eraseUser(pool: Pool, store: ObjectStore, sub: string): Promise<void> {
  const files = await inTx(pool, async (c) => {
    await c.query(`DELETE FROM ops.web_sessions WHERE sub = $1`, [sub]);
    const rows = (await c.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE user_id = $1 AND status NOT IN ('approved', 'replaced') FOR UPDATE`, [sub])).rows;
    const ids = rows.map((r) => r.id);
    const kept = (await c.query<UploadRow>(`SELECT * FROM uploads.uploads WHERE user_id = $1 AND status IN ('approved', 'replaced') FOR UPDATE`, [sub])).rows;
    const named = kept.filter((u) => names(u, u.footer_quote ?? '')).map((u) => u.id);
    await c.query(`UPDATE uploads.uploads SET reprint = true WHERE id = ANY ($1) AND (final_key IS NOT NULL OR cleaned_key IS NOT NULL OR content_type LIKE 'application/vnd.openxmlformats-officedocument.%')`, [kept.map((u) => u.id)]);
    await c.query(`UPDATE uploads.uploads SET status = 'failed', failure_reason = 'account_deleted' WHERE id = ANY ($1) AND status = 'uploaded'`, [ids]);
    await c.query(`UPDATE uploads.uploads SET status = 'rejected', rejection_reason = 'The account was deleted.', decided_at = now() WHERE id = ANY ($1) AND status = 'prepared'`, [ids]);
    await c.query(`DELETE FROM uploads.upload_texts WHERE upload_id = ANY ($1)`, [ids]);
    await c.query(
      `UPDATE uploads.uploads SET uploader_name = $2, uploader_student_id = NULL, original_name = NULL, footer_author = NULL, undo_until = NULL, checks = checks #- '{bundle,name}',
              footer_quote = CASE WHEN id = ANY ($3) OR id = ANY ($4) THEN NULL ELSE footer_quote END, page_heads = CASE WHEN id = ANY ($3) THEN NULL ELSE page_heads END,
              head_text = CASE WHEN id = ANY ($3) THEN NULL ELSE head_text END WHERE user_id = $1`, [sub, ERASED_NAME, ids, named]);
    await c.query(`UPDATE ops.ledger_requests SET state = 'failed', last_error = 'account deleted' WHERE user_id = $1 AND state = 'pending'`, [sub]);
    await c.query(`DELETE FROM ops.outbox WHERE sent_at IS NULL AND type IN ('upload.approved', 'upload.rejected') AND data->>'user_id' = $1`, [sub]);
    await c.query(`DELETE FROM uploads.votes WHERE user_id = $1`, [sub]);
    await c.query(`DELETE FROM uploads.links WHERE user_id = $1 AND status <> 'approved'`, [sub]);
    await c.query(`UPDATE uploads.links SET who = $2 WHERE user_id = $1`, [sub, ERASED_NAME]);
    await c.query(`DELETE FROM uploads.guideline_acceptances WHERE user_id = $1`, [sub]);
    return rows;
  });
  const open = (await pool.query<{ bucket: string; object_key: string; s3_upload_id: string }>(
    `DELETE FROM uploads.upload_sessions WHERE user_id = $1 RETURNING bucket, object_key, s3_upload_id`, [sub])).rows;
  for (const s of open) await store.abortMultipart(s.bucket, s.object_key, s.s3_upload_id).catch(() => undefined);     // gone already
  for (const f of files) for (const k of ['', '.clean', '.thumb', '.final']) await store.deleteObject(f.bucket, `${f.object_key}${k}`);
}
