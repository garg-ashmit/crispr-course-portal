-- Up Migration

-- Publish order. created_at is the transaction start time, so rows written in one transaction tie and a random uuid
-- cannot break the tie. seq is internal (never exposed in an API).
ALTER TABLE ops.outbox ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;
CREATE UNIQUE INDEX outbox_seq_idx ON ops.outbox (seq);
DROP INDEX ops.outbox_pending_idx;
CREATE INDEX outbox_pending_idx ON ops.outbox (seq) WHERE sent_at IS NULL;

-- Down Migration

DROP INDEX ops.outbox_pending_idx;
CREATE INDEX outbox_pending_idx ON ops.outbox (created_at) WHERE sent_at IS NULL;
ALTER TABLE ops.outbox DROP COLUMN seq;
