-- Up Migration

-- Two lanes. Fast, while the uploader waits: virus scan, A4 rebuild, head_text (the top of page 1, for filling in the form).
-- Slow, after the upload: read_at / readability (0 to 100, how well OCR could read it) and the language check of every page.
ALTER TABLE uploads.uploads
  ADD COLUMN head_text   text,
  ADD COLUMN read_at     timestamptz,
  ADD COLUMN readability smallint CHECK (readability BETWEEN 0 AND 100),
  ADD COLUMN replaces    uuid REFERENCES uploads.uploads (id);      -- "mine is clearer": the published paper it wants to replace
UPDATE uploads.uploads SET read_at = now() WHERE status IN ('prepared', 'approved', 'rejected') AND submitted_at IS NOT NULL;
CREATE INDEX uploads_to_peek_idx ON uploads.uploads (created_at) WHERE status = 'prepared' AND head_text IS NULL AND type = 'pyq';
CREATE INDEX uploads_to_read_idx ON uploads.uploads (submitted_at) WHERE status = 'prepared' AND read_at IS NULL AND submitted_at IS NOT NULL;
CREATE INDEX uploads_slot_idx ON uploads.uploads (course, year, exam_type) WHERE type = 'pyq' AND status IN ('prepared', 'approved');

-- Down Migration

ALTER TABLE uploads.uploads DROP COLUMN replaces, DROP COLUMN readability, DROP COLUMN read_at, DROP COLUMN head_text;
