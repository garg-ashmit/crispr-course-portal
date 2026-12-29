-- Up Migration

-- The number at the bell is asked with the person's own access token (10 minutes). Encrypted like refresh_token, with a key made from the cookie.
ALTER TABLE ops.web_sessions
  ADD COLUMN access_token   text,
  ADD COLUMN access_expires timestamptz;

-- The uploader was deleted: the workers print the published file again without name and student ID, then set this back to false.
ALTER TABLE uploads.uploads ADD COLUMN reprint boolean NOT NULL DEFAULT false;
CREATE INDEX uploads_reprint_idx ON uploads.uploads (id) WHERE reprint;

-- Down Migration

DROP INDEX uploads.uploads_reprint_idx;
ALTER TABLE uploads.uploads DROP COLUMN reprint;
ALTER TABLE ops.web_sessions DROP COLUMN access_expires, DROP COLUMN access_token;
