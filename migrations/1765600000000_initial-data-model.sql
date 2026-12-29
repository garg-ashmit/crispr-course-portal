-- Up Migration

CREATE SCHEMA uploads;
CREATE SCHEMA moderation;
CREATE SCHEMA ops;

-- The dev stack creates content_app / content_ro. Grants are skipped where a role does not exist (CI scratch databases).
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['content_app', 'content_ro'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT USAGE ON SCHEMA uploads, moderation, ops TO %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'content_app') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA uploads, moderation, ops GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO content_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA uploads, moderation, ops GRANT USAGE, SELECT ON SEQUENCES TO content_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'content_ro') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA uploads, moderation, ops GRANT SELECT ON TABLES TO content_ro;
  END IF;
END $$;

CREATE FUNCTION ops.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- uploads.uploads: one row per submitted file. user_id is Crispr One's user id (no foreign key across databases).
-- Status machine: uploaded -> prepared | failed;  prepared -> approved | rejected.  approved, rejected, failed are final.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE uploads.uploads (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  status           text NOT NULL DEFAULT 'uploaded'
                   CHECK (status IN ('uploaded', 'prepared', 'approved', 'rejected', 'failed')),
  course           text NOT NULL,
  semester         smallint NOT NULL CHECK (semester BETWEEN 1 AND 12),
  year             smallint NOT NULL CHECK (year BETWEEN 1990 AND 2100),
  type             text NOT NULL CHECK (type IN ('pyq', 'notes', 'book', 'other')),
  title            text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  original_name    text,
  content_type     text,
  size_bytes       bigint CHECK (size_bytes >= 0),
  bucket           text NOT NULL DEFAULT 'quarantine',
  object_key       text NOT NULL,
  sha256           text,
  duplicate_of     uuid REFERENCES uploads.uploads (id),
  pages            integer,
  failure_reason   text,
  rejection_reason text,
  moderator_id     uuid,
  claimed_by       uuid,
  claimed_at       timestamptz,
  published_bucket text,
  published_key    text,
  decided_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket, object_key),
  CHECK (status <> 'rejected' OR rejection_reason IS NOT NULL),
  CHECK (status <> 'failed'   OR failure_reason IS NOT NULL),
  -- nobody approves their own upload
  CHECK (moderator_id IS NULL OR moderator_id <> user_id)
);
CREATE INDEX uploads_user_idx ON uploads.uploads (user_id, created_at DESC);
CREATE INDEX uploads_status_idx ON uploads.uploads (status, created_at);
CREATE INDEX uploads_sha256_idx ON uploads.uploads (sha256) WHERE sha256 IS NOT NULL;
CREATE TRIGGER uploads_set_updated_at BEFORE UPDATE ON uploads.uploads
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Database-level guard for the status machine, so no code path can skip a step.
CREATE FUNCTION uploads.enforce_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) NOT IN (
       ('uploaded', 'prepared'), ('uploaded', 'failed'), ('prepared', 'approved'), ('prepared', 'rejected')) THEN
    RAISE EXCEPTION 'illegal upload status transition % -> %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER uploads_status_transition BEFORE UPDATE OF status ON uploads.uploads
  FOR EACH ROW EXECUTE FUNCTION uploads.enforce_status_transition();

-- ---------------------------------------------------------------------------------------------------------------
-- moderation.decisions: one final decision per upload.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE moderation.decisions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id    uuid NOT NULL UNIQUE REFERENCES uploads.uploads (id),
  moderator_id uuid NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (decision <> 'rejected' OR reason IS NOT NULL)
);
CREATE TRIGGER decisions_set_updated_at BEFORE UPDATE ON moderation.decisions
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- ---------------------------------------------------------------------------------------------------------------
-- moderation.audit_log: APPEND-ONLY (bigint identity, no updated_at, no UPDATE/DELETE).
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE moderation.audit_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id   uuid NOT NULL,
  action     text NOT NULL,
  upload_id  uuid,
  detail     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_upload_idx ON moderation.audit_log (upload_id, id);

CREATE FUNCTION ops.forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on %.% is not allowed (append-only)', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME;
END $$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON moderation.audit_log
  FOR EACH ROW EXECUTE FUNCTION ops.forbid_change();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON moderation.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION ops.forbid_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'content_app') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON moderation.audit_log FROM content_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- ops.outbox: events are written in the same transaction as the data; the relay publishes them.
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.outbox (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- becomes the envelope id
  type           text NOT NULL,                                -- routing key, e.g. upload.received
  version        integer NOT NULL DEFAULT 1,
  correlation_id uuid,
  data           jsonb NOT NULL,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz,
  attempts       integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON ops.outbox (created_at) WHERE sent_at IS NULL;
CREATE TRIGGER outbox_set_updated_at BEFORE UPDATE ON ops.outbox
  FOR EACH ROW EXECUTE FUNCTION ops.set_updated_at();

-- Down Migration

DROP SCHEMA ops CASCADE;
DROP SCHEMA moderation CASCADE;
DROP SCHEMA uploads CASCADE;
