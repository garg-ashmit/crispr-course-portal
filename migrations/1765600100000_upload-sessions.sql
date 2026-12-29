-- Up Migration

-- One row per resumable (S3 multipart) upload. The uploads.uploads row is created only when the file is complete,
-- so the upload status machine (uploaded -> ...) is unchanged. id becomes uploads.uploads.id.
CREATE TABLE uploads.upload_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  state         text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'completed', 'aborted')),
  s3_upload_id  text NOT NULL,
  bucket        text NOT NULL,
  object_key    text NOT NULL,
  course        text NOT NULL,
  semester      smallint NOT NULL CHECK (semester BETWEEN 1 AND 12),
  year          smallint NOT NULL CHECK (year BETWEEN 1990 AND 2100),
  type          text NOT NULL CHECK (type IN ('pyq', 'notes', 'book', 'other')),
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  original_name text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes > 0),
  part_size     bigint NOT NULL CHECK (part_size > 0),
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket, object_key)
);
CREATE INDEX upload_sessions_user_idx ON uploads.upload_sessions (user_id, created_at DESC);
CREATE TRIGGER upload_sessions_set_updated_at BEFORE UPDATE ON uploads.upload_sessions
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Down Migration

DROP TABLE uploads.upload_sessions;
