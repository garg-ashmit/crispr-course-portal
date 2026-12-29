-- Up Migration

-- browser sign-in sessions, publish/browse/search, downloads, ledger requests, leaderboard.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Who uploaded (display only; roles decide token eligibility: teachers never earn).
ALTER TABLE uploads.uploads
  ADD COLUMN uploader_name  text CHECK (length(uploader_name) <= 120),
  ADD COLUMN uploader_roles text[] NOT NULL DEFAULT '{}',
  ADD COLUMN exam_type      text CHECK (exam_type IN ('sessional_1', 'sessional_2', 'end_sem', 'end_sem_reexam', 'other')),
  ADD COLUMN download_count bigint NOT NULL DEFAULT 0,
  ADD COLUMN search_doc     tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(course, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(original_name, '')), 'C')) STORED;
CREATE INDEX uploads_search_idx ON uploads.uploads USING gin (search_doc) WHERE status = 'approved';
CREATE INDEX uploads_title_trgm_idx ON uploads.uploads USING gin ((lower(title || ' ' || course)) gin_trgm_ops) WHERE status = 'approved';
CREATE INDEX uploads_published_idx ON uploads.uploads (decided_at DESC) WHERE status = 'approved';

-- Browser login (authorization code + PKCE). One row per started login; deleted when used or after 10 minutes.
CREATE TABLE ops.login_states (
  state         text PRIMARY KEY,
  code_verifier text NOT NULL,
  nonce         text NOT NULL,
  return_to     text NOT NULL DEFAULT '/',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Server-side sessions (no sessions in memory). The cookie carries a random id; we store its sha256.
CREATE TABLE ops.web_sessions (
  id_hash     text PRIMARY KEY,
  sub         uuid NOT NULL,
  email       text,
  name        text,
  roles       text[] NOT NULL DEFAULT '{}',
  mfa         boolean NOT NULL DEFAULT false,
  csrf        text NOT NULL,
  id_token    text,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX web_sessions_expiry_idx ON ops.web_sessions (expires_at);
CREATE TRIGGER web_sessions_set_updated_at BEFORE UPDATE ON ops.web_sessions
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Ledger earn requests, written in the same transaction as the approval and worked off by the ledger worker
-- (reason upload_approved, reference = upload id, idempotency key upload_approved:<upload id>; never an amount).
-- state: pending -> done (ledger paid) | stubbed (LEDGER_MODE=stub, would earn) | exempt (409 exempt_role or teacher) | failed (terminal 4xx)
CREATE TABLE ops.ledger_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id       uuid NOT NULL UNIQUE REFERENCES uploads.uploads (id),
  user_id         uuid NOT NULL,
  reason          text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  state           text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'stubbed', 'exempt', 'failed')),
  amount          integer,
  txn_id          uuid,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  settled_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_requests_pending_idx ON ops.ledger_requests (next_attempt_at) WHERE state = 'pending';
CREATE INDEX ledger_requests_user_idx ON ops.ledger_requests (user_id, settled_at);
CREATE TRIGGER ledger_requests_set_updated_at BEFORE UPDATE ON ops.ledger_requests
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Down Migration

DROP TABLE ops.ledger_requests;
DROP TABLE ops.web_sessions;
DROP TABLE ops.login_states;
DROP INDEX uploads.uploads_published_idx;
DROP INDEX uploads.uploads_title_trgm_idx;
DROP INDEX uploads.uploads_search_idx;
ALTER TABLE uploads.uploads DROP COLUMN search_doc, DROP COLUMN download_count, DROP COLUMN exam_type,
  DROP COLUMN uploader_roles, DROP COLUMN uploader_name;
