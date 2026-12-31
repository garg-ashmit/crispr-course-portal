import type { Pool } from 'pg';
import type { UploadRow } from '../content/service.js';

/** The two sides of the site. Both are views of uploads.uploads: papers are type 'pyq', material is everything else. */
export type Mode = 'pyq' | 'material';
export const PROGRAMMES: Record<string, string> = {
  CSE: 'Computer Science', CSA: 'AI and Machine Learning', CSD: 'Data Science', CSH: 'HCI and Gaming', ECE: 'Electronics', ECI: 'Internet of Things',
};

export interface Course {
  code: string;
  title: string;
  credits: number | null;
  /** published files on the side being looked at */
  files: number;
}

const side = (m: Mode) => (m === 'pyq' ? `u.type = 'pyq'` : `u.type <> 'pyq'`);
const files = (m: Mode, code = 'c.code') => `(SELECT count(*)::int FROM uploads.uploads u WHERE u.course = ${code} AND u.status = 'approved' AND ${side(m)}) AS files`;

/** "csl 301", "CSL-301" and "csl301" are the same course. */
export function normalizeCode(s: string): string {
  const t = s.trim().toUpperCase();
  const m = /^([A-Z]{2,4}F?)[\s-]*(\d{2,3})$/.exec(t);
  return m ? `${m[1]}${m[2]}` : t;
}

export async function getCourse(pool: Pool, code: string): Promise<Course | undefined> {
  return (await pool.query<Course>(`SELECT code, title, credits, 0 AS files FROM catalogue.courses WHERE code = $1`, [code])).rows[0];
}

export async function coursesOf(pool: Pool, mode: Mode, programme: string): Promise<(Course & { semester: number })[]> {
  const r = await pool.query<Course & { semester: number }>(
    `SELECT c.code, c.title, c.credits, o.semester, ${files(mode)}
       FROM catalogue.course_offerings o JOIN catalogue.courses c ON c.code = o.course_code
      WHERE o.programme = $1 AND (c.retired_at IS NULL OR EXISTS (SELECT 1 FROM uploads.uploads u WHERE u.course = c.code AND u.status = 'approved')) ORDER BY o.semester, c.code`, [programme]);
  return r.rows;
}

/** Folders that hold files but are not in the official documents (older codes, open courses). */
export async function otherCourses(pool: Pool, mode: Mode): Promise<Course[]> {
  const r = await pool.query<Course>(
    `SELECT u.course AS code, coalesce(max(c.title), '') AS title, max(c.credits) AS credits, count(*)::int AS files
       FROM uploads.uploads u LEFT JOIN catalogue.courses c ON c.code = u.course
      WHERE u.status = 'approved' AND ${side(mode)} AND NOT EXISTS (SELECT 1 FROM catalogue.course_offerings o WHERE o.course_code = u.course)
      GROUP BY u.course ORDER BY u.course LIMIT 200`);
  return r.rows;
}

/**
 * Courses by code, name or nickname, forgiving spelling mistakes ("operatng sytems", "dbms", "csl 20"). Trigram similarity in Postgres:
 * the list is a few hundred rows, so this needs no separate search server and can never be out of date.
 */
export async function findCourses(pool: Pool, mode: Mode, query: string, limit = 8): Promise<Course[]> {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
  if (q.length < 2) return [];
  const r = await pool.query<Course>(
    `WITH s AS (
       SELECT c.code, c.title, c.credits,
              CASE WHEN lower(c.code) = $2 THEN 4 WHEN starts_with(lower(c.code), $2) THEN 3 ELSE 0 END
              + CASE WHEN $1 = ANY (string_to_array(lower(c.aliases), ' ')) OR lower(c.aliases) = $1 THEN 2.5 ELSE 0 END
              + CASE WHEN strpos(lower(c.title), $1) > 0 THEN 1 ELSE 0 END
              + greatest(similarity($1, lower(c.title)), word_similarity($1, lower(c.title)), 0.9 * word_similarity($1, lower(c.aliases))) AS score,
              EXISTS (SELECT 1 FROM catalogue.course_offerings o WHERE o.course_code = c.code) AS current
         FROM catalogue.courses c WHERE c.retired_at IS NULL OR EXISTS (SELECT 1 FROM uploads.uploads u WHERE u.course = c.code AND u.status = 'approved'))
     SELECT code, title, credits, ${files(mode, 's.code')} FROM s WHERE score >= 0.34 ORDER BY score + CASE WHEN current THEN 0.3 ELSE 0 END DESC, code LIMIT $3   -- old codes after today's`,
    [q, q.replace(/[\s-]/g, ''), limit]);
  return r.rows;
}

export interface CodeRow { code: string; title: string; credits: number | null; papers: number; material: number; same: string[] }

/** Every course code, with the other codes that carry the same title (ECE309 = ECL119 = ECL216). */
export async function allCodes(pool: Pool): Promise<CodeRow[]> {
  return (await pool.query<CodeRow>(
    `WITH n AS (SELECT code, regexp_replace(lower(title), '[^a-z]', '', 'g') AS k FROM catalogue.courses),
          f AS (SELECT course, count(*) FILTER (WHERE type = 'pyq')::int AS papers, count(*) FILTER (WHERE type <> 'pyq')::int AS material FROM uploads.uploads WHERE status = 'approved' GROUP BY course)
     SELECT c.code, c.title, c.credits, coalesce(f.papers, 0) AS papers, coalesce(f.material, 0) AS material,
            CASE WHEN n.k ~ '^(mini|minor|major)?(project|internship)' THEN '{}' ELSE ARRAY(SELECT o.code FROM n o WHERE o.k = n.k AND o.code <> c.code ORDER BY o.code) END AS same
       FROM catalogue.courses c JOIN n USING (code) LEFT JOIN f ON f.course = c.code ORDER BY c.code`)).rows;
}

export async function folder(pool: Pool, mode: Mode, code: string): Promise<UploadRow[]> {
  const r = await pool.query<UploadRow>(
    `SELECT u.*, (SELECT count(*)::int FROM uploads.votes v WHERE v.upload_id = u.id) AS votes FROM uploads.uploads u WHERE u.course = $1 AND u.status = 'approved' AND ${side(mode)}
      ORDER BY u.year DESC, u.title, u.id LIMIT 1000`, [code]);
  return r.rows;
}

export async function countFiles(pool: Pool, mode: Mode, code: string): Promise<number> {
  return (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM uploads.uploads u WHERE u.course = $1 AND u.status = 'approved' AND ${side(mode)}`, [code])).rows[0]!.n;
}

/** 2024 -> "2024-25" */
export const academicYear = (y: number): string => `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
