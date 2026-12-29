-- Up Migration

-- Results written by the workers (same database, same migrations: workers are the second deployable of this app).
ALTER TABLE uploads.uploads
  ADD COLUMN cleaned_key   text,                              -- sanitized copy in the quarantine bucket (PDF, images); NULL = publish the original
  ADD COLUMN thumbnail_key text,
  ADD COLUMN checks        jsonb NOT NULL DEFAULT '{}';       -- what the checks found, shown to moderators

-- Extracted text (PDF text layer, OCR, Office documents). Feeds the search index (step 5); rebuildable from the files.
CREATE TABLE uploads.upload_texts (
  upload_id  uuid PRIMARY KEY REFERENCES uploads.uploads (id),
  body       text NOT NULL,
  ocr_used   boolean NOT NULL DEFAULT false,
  language   text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER upload_texts_set_updated_at BEFORE UPDATE ON uploads.upload_texts
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Idempotency for event consumers: one row per (consumer, event id), written in the same transaction as the result.
CREATE TABLE ops.processed_events (
  consumer   text NOT NULL,
  event_id   uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
CREATE TRIGGER processed_events_set_updated_at BEFORE UPDATE ON ops.processed_events
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Down Migration

DROP TABLE ops.processed_events;
DROP TABLE uploads.upload_texts;
ALTER TABLE uploads.uploads DROP COLUMN checks, DROP COLUMN thumbnail_key, DROP COLUMN cleaned_key;
