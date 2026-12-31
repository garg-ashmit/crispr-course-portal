-- Up Migration

-- Moderators keep the list of courses in the moderator portal. A retired course is not offered any more unless it holds files; nothing is deleted with files in it.
ALTER TABLE catalogue.courses ADD COLUMN retired_at timestamptz;

-- Down Migration
ALTER TABLE catalogue.courses DROP COLUMN retired_at;
