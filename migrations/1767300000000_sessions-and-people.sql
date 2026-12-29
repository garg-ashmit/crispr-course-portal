-- Up Migration

-- A session is confirmed with Crispr One at least once an hour (a blocked or deleted person must not stay signed in here).
-- refresh_token is encrypted with a key made from the cookie: the database alone, or a copy of it, is worth nothing.
ALTER TABLE ops.web_sessions
  ADD COLUMN refresh_token text,
  ADD COLUMN checked_at    timestamptz NOT NULL DEFAULT now(),          -- last attempt; also the lock: one request at a time
  ADD COLUMN confirmed_at  timestamptz NOT NULL DEFAULT now();          -- last time Crispr One said yes
CREATE INDEX web_sessions_sub_idx ON ops.web_sessions (sub);

-- Down Migration

DROP INDEX ops.web_sessions_sub_idx;
ALTER TABLE ops.web_sessions DROP COLUMN confirmed_at, DROP COLUMN checked_at, DROP COLUMN refresh_token;
