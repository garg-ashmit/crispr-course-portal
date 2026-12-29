-- Up Migration

-- Course material: official documents (schemes, syllabi), modules, helpful votes, links.
CREATE TABLE catalogue.documents (
  id         text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{32}$'),      -- also the file name in OFFICIAL_DIR: <id>.pdf
  programme  text NOT NULL CHECK (programme IN ('CSE', 'CSA', 'CSD', 'CSH', 'ECE', 'ECI')),
  batch      smallint NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('syllabus', 'scheme', 'elective')),
  pages      integer NOT NULL
);
CREATE TABLE catalogue.syllabi (
  course_code text PRIMARY KEY REFERENCES catalogue.courses (code) ON UPDATE CASCADE ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES catalogue.documents (id),
  from_page   integer NOT NULL,
  to_page     integer NOT NULL CHECK (to_page >= from_page)
);
CREATE TABLE catalogue.modules (
  course_code text NOT NULL REFERENCES catalogue.courses (code) ON UPDATE CASCADE ON DELETE CASCADE,
  no          smallint NOT NULL CHECK (no BETWEEN 1 AND 20),
  title       text NOT NULL,
  topics      text NOT NULL,
  PRIMARY KEY (course_code, no)
);

ALTER TABLE uploads.uploads DROP CONSTRAINT uploads_type_check,
  ADD CONSTRAINT uploads_type_check CHECK (type IN ('pyq', 'notes', 'slides', 'assignment', 'lab', 'book', 'other')),
  ADD COLUMN module smallint CHECK (module BETWEEN 0 AND 20);          -- 0 = the whole course, NULL = not sure
ALTER TABLE uploads.upload_sessions DROP CONSTRAINT upload_sessions_type_check,
  ADD CONSTRAINT upload_sessions_type_check CHECK (type IN ('pyq', 'notes', 'slides', 'assignment', 'lab', 'book', 'other'));

CREATE TABLE uploads.votes (
  upload_id  uuid NOT NULL REFERENCES uploads.uploads (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, user_id)
);
CREATE TABLE uploads.links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  who          text NOT NULL,
  course       text NOT NULL,
  module       smallint CHECK (module BETWEEN 0 AND 20),
  title        text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  url          text NOT NULL CHECK (url LIKE 'https://%' AND length(url) <= 500),
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'rejected')),
  moderator_id uuid,
  decided_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (moderator_id IS NULL OR moderator_id <> user_id)
);
CREATE UNIQUE INDEX links_once_idx ON uploads.links (course, url) WHERE status <> 'rejected';

-- Example modules. The official documents of a college belong to the college and are not part of this repository.
INSERT INTO catalogue.modules (course_code, no, title, topics) VALUES
  ('CSL101', 1, 'Values and variables', 'types, input and output, expressions, operators'),
  ('CSL101', 2, 'Control flow', 'conditions, loops, functions, recursion'),
  ('CSL101', 3, 'Data in memory', 'arrays, strings, pointers, structures, files'),
  ('CSL205', 1, 'Growth of functions', 'big O notation, recurrences, the master theorem'),
  ('CSL205', 2, 'Greedy methods and dynamic programming', 'knapsack, longest common subsequence, minimum spanning trees, shortest paths'),
  ('CSL205', 3, 'Hard problems', 'NP completeness, reductions, approximation'),
  ('CSL207', 1, 'Introduction', 'services of an operating system, system calls, kernel, processes, threads, scheduling'),
  ('CSL207', 2, 'Synchronization and deadlocks', 'critical section, semaphores, monitors, deadlock, the banker’s algorithm'),
  ('CSL207', 3, 'Memory management techniques', 'paging, segmentation, virtual memory, page faults, page replacement, thrashing'),
  ('CSL207', 4, 'File systems', 'directories, allocation, disk scheduling, caching'),
  ('CSL301', 1, 'Relational model', 'relations, keys, relational algebra, SQL'),
  ('CSL301', 2, 'Design', 'functional dependencies, normal forms'),
  ('CSL301', 3, 'Transactions', 'schedules, serializability, locking, recovery'),
  ('CSL303', 1, 'Regular languages', 'finite automata, regular expressions, the pumping lemma'),
  ('CSL303', 2, 'Context-free languages', 'grammars, pushdown automata'),
  ('CSL303', 3, 'Computability', 'Turing machines, undecidable problems');

-- Down Migration

DROP TABLE uploads.links, uploads.votes, catalogue.modules, catalogue.syllabi, catalogue.documents;
UPDATE uploads.uploads SET type = 'other' WHERE type = 'assignment';
UPDATE uploads.upload_sessions SET type = 'other' WHERE type = 'assignment';
ALTER TABLE uploads.uploads DROP COLUMN module, DROP CONSTRAINT uploads_type_check,
  ADD CONSTRAINT uploads_type_check CHECK (type IN ('pyq', 'notes', 'slides', 'lab', 'book', 'other'));
ALTER TABLE uploads.upload_sessions DROP CONSTRAINT upload_sessions_type_check,
  ADD CONSTRAINT upload_sessions_type_check CHECK (type IN ('pyq', 'notes', 'slides', 'lab', 'book', 'other'));
