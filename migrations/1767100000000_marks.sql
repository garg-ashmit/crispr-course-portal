-- Up Migration

-- Green, yellow, red. Yellow ("good effort") is a rejection that pays one token: status 'rejected' and effort = true.
-- 'replaced': was published, until a clearer copy of the same paper took its place.
ALTER TABLE uploads.uploads DROP CONSTRAINT uploads_status_check;
ALTER TABLE uploads.uploads
  ADD CONSTRAINT uploads_status_check CHECK (status IN ('uploaded', 'prepared', 'approved', 'rejected', 'failed', 'replaced')),
  ADD COLUMN effort      boolean NOT NULL DEFAULT false,
  ADD COLUMN undo_until  timestamptz,                             -- a rejection can be taken back until then
  ADD COLUMN replaced_by uuid REFERENCES uploads.uploads (id),
  ADD COLUMN queue_pos   integer;                                 -- a moderator's order for the reading queue; NULL = automatic
-- held back until a rejection can no longer be undone
ALTER TABLE ops.outbox ADD COLUMN not_before timestamptz;

CREATE OR REPLACE FUNCTION uploads.enforce_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
       ('uploaded', 'prepared'), ('uploaded', 'failed'), ('prepared', 'approved'), ('prepared', 'rejected'), ('approved', 'replaced'))
     OR (OLD.status = 'rejected' AND NEW.status = 'prepared' AND OLD.undo_until > now())
     OR (OLD.status = 'prepared' AND NEW.status = 'uploaded' AND NEW.bundle_id IS NOT NULL) THEN      -- cut again
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'illegal upload status transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
END $$;

-- One published paper per course, year and exam. The newest one stays where there are several.
WITH r AS (
  SELECT id, first_value(id) OVER w AS newest FROM uploads.uploads
   WHERE type = 'pyq' AND status = 'approved' AND exam_type <> 'other' WINDOW w AS (PARTITION BY course, year, exam_type ORDER BY decided_at DESC, id))
UPDATE uploads.uploads u SET status = 'replaced', replaced_by = r.newest FROM r WHERE r.id = u.id AND r.newest <> u.id;
CREATE UNIQUE INDEX uploads_one_paper_idx ON uploads.uploads (course, year, exam_type) WHERE type = 'pyq' AND status = 'approved' AND exam_type <> 'other';
CREATE INDEX uploads_undo_idx ON uploads.uploads (undo_until) WHERE undo_until IS NOT NULL;

-- Down Migration

DROP INDEX uploads.uploads_undo_idx, uploads.uploads_one_paper_idx;
ALTER TABLE ops.outbox DROP COLUMN not_before;
CREATE OR REPLACE FUNCTION uploads.enforce_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) NOT IN (
       ('uploaded', 'prepared'), ('uploaded', 'failed'), ('prepared', 'approved'), ('prepared', 'rejected'), ('replaced', 'approved')) THEN
    RAISE EXCEPTION 'illegal upload status transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
UPDATE uploads.uploads SET status = 'approved' WHERE status = 'replaced';
ALTER TABLE uploads.uploads DROP COLUMN queue_pos, DROP COLUMN replaced_by, DROP COLUMN undo_until, DROP COLUMN effort, DROP CONSTRAINT uploads_status_check;
ALTER TABLE uploads.uploads ADD CONSTRAINT uploads_status_check CHECK (status IN ('uploaded', 'prepared', 'approved', 'rejected', 'failed'));
