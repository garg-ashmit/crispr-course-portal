-- Up Migration

-- How far the computer is with the file it reads now, and a moderator's wish to stop it. No foreign key: the worker keeps the upload itself locked while it reads.
CREATE TABLE uploads.reading (
  upload_id uuid PRIMARY KEY,
  done integer NOT NULL DEFAULT 0,
  total integer NOT NULL DEFAULT 0,
  stop boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE uploads.reading;
