-- Up Migration

-- The upload pop-up sends files first and the details later. submitted_at NULL = a draft only its uploader sees; removed after a day.
-- stamped_at = the final PDF (name, quote, student ID) exists: only then a moderator sees it. Rows from before this migration count as done.
ALTER TABLE uploads.uploads
  ADD COLUMN submitted_at  timestamptz DEFAULT now(),
  ADD COLUMN stamped_at    timestamptz,
  ADD COLUMN final_key     text,                                       -- what gets published: cleaned_key plus the footer and the metadata
  ADD COLUMN uploader_student_id text CHECK (length(uploader_student_id) <= 40);
UPDATE uploads.uploads SET submitted_at = created_at, stamped_at = CASE WHEN status IN ('prepared', 'approved') THEN now() END;
CREATE INDEX uploads_to_stamp_idx ON uploads.uploads (submitted_at) WHERE status = 'prepared' AND stamped_at IS NULL AND submitted_at IS NOT NULL;
CREATE INDEX uploads_drafts_idx ON uploads.uploads (created_at) WHERE submitted_at IS NULL;

-- semester 0 = elective, any semester (as in catalogue.course_offerings)
ALTER TABLE uploads.uploads DROP CONSTRAINT uploads_semester_check, ADD CONSTRAINT uploads_semester_check CHECK (semester BETWEEN 0 AND 12);

-- Who has read the upload guidelines, and which version of them.
CREATE TABLE uploads.guideline_acceptances (
  user_id    uuid PRIMARY KEY,
  version    integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER guideline_acceptances_set_updated_at BEFORE UPDATE ON uploads.guideline_acceptances
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Down Migration

DROP TABLE uploads.guideline_acceptances;
DROP INDEX uploads.uploads_drafts_idx, uploads.uploads_to_stamp_idx;
ALTER TABLE uploads.uploads DROP COLUMN uploader_student_id, DROP COLUMN final_key, DROP COLUMN stamped_at, DROP COLUMN submitted_at;
