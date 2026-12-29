-- Up Migration

-- One PDF (or a pile of photos) that holds several papers. The bundle stays a draft row (is_bundle) and is kept while any of its parts exists, so that a
-- moderator can look back at it; every paper becomes a row of its own that names its bundle and the pages it was cut from.
ALTER TABLE uploads.uploads
  ADD COLUMN is_bundle    boolean NOT NULL DEFAULT false,
  ADD COLUMN bundle_id    uuid REFERENCES uploads.uploads (id),
  ADD COLUMN bundle_pages integer[],                    -- 1-based pages of the bundle, in reading order
  ADD COLUMN page_heads   text[],                       -- the top of every page: where does a new paper start?
  ADD CONSTRAINT uploads_bundle_check CHECK ((bundle_id IS NULL) = (bundle_pages IS NULL));
CREATE INDEX uploads_bundle_idx ON uploads.uploads (bundle_id) WHERE bundle_id IS NOT NULL;
CREATE INDEX uploads_to_cut_idx ON uploads.uploads (created_at) WHERE status = 'uploaded' AND bundle_id IS NOT NULL;

-- Down Migration

ALTER TABLE uploads.uploads DROP CONSTRAINT uploads_bundle_check, DROP COLUMN page_heads, DROP COLUMN bundle_pages, DROP COLUMN bundle_id, DROP COLUMN is_bundle;
