-- 042_places_only_for_visible_teachers_and_schools.sql
-- Date: 2026-11-05
-- Owner's decision 05.11.2026: hidden teachers and schools (active = false, the "reytinqlərdə göstər" checkbox) are
-- formal entries for students without a real teacher, so they must not take places. Before this migration they
-- were left out of the lists but still ranked: in 2026/2027 three hidden teachers held places 1-3 and the best real
-- teacher was 4th.
--
-- The rule: only visible entities are ranked, so the filter sits before dense_rank and the others move up.
-- A hidden one keeps its score and its *_year_ratings row, its places are NULL.
--
-- Scores are not touched: the points of real students still count for their school, district and region, also
-- when the teacher or the school is hidden. Students' places do not depend on this flag.
--
-- CREATE OR REPLACE VIEW is legal: columns stay the same, only WHERE changes.
--
-- Archive: only the open year 2026/2027 is rewritten. The stored places of closed years stay as they were sealed
-- (the recompute never runs for them). The monthly place views are not stored, so their slices change for every
-- year. The year checksums hold count(*) and sum(score) and neither changes here.
BEGIN;

-- 1. Views.
CREATE OR REPLACE VIEW v_teacher_places AS
SELECT ts.teacher_id,
       ts.academic_year,
       ts.exam_type_id,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id ORDER BY ts.score DESC) AS place,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id, t.district_id ORDER BY ts.score DESC) AS district_place,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id ORDER BY ts.average_score DESC) AS average_place,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id, t.district_id ORDER BY ts.average_score DESC) AS average_district_place,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id, t.school_id ORDER BY ts.score DESC) AS school_place,
       dense_rank() OVER (PARTITION BY ts.academic_year, ts.exam_type_id, t.school_id ORDER BY ts.average_score DESC) AS average_school_place
FROM v_teacher_year_scores ts
JOIN teachers t ON t.id = ts.teacher_id
WHERE ts.score > 0 AND t.active;

CREATE OR REPLACE VIEW v_school_places AS
SELECT ss.school_id,
       ss.academic_year,
       ss.exam_type_id,
       dense_rank() OVER (PARTITION BY ss.academic_year, ss.exam_type_id ORDER BY ss.score DESC) AS place,
       dense_rank() OVER (PARTITION BY ss.academic_year, ss.exam_type_id, sc.district_id ORDER BY ss.score DESC) AS district_place,
       dense_rank() OVER (PARTITION BY ss.academic_year, ss.exam_type_id ORDER BY ss.average_score DESC) AS average_place,
       dense_rank() OVER (PARTITION BY ss.academic_year, ss.exam_type_id, sc.district_id ORDER BY ss.average_score DESC) AS average_district_place
FROM v_school_year_scores ss
JOIN schools sc ON sc.id = ss.school_id
WHERE ss.score > 0 AND sc.active;

CREATE OR REPLACE VIEW v_teacher_month_places AS
SELECT ts.teacher_id,
       ts.year,
       ts.month,
       ts.exam_type_id,
       dense_rank() OVER (PARTITION BY ts.year, ts.month, ts.exam_type_id ORDER BY ts.score DESC)                   AS place,
       dense_rank() OVER (PARTITION BY ts.year, ts.month, ts.exam_type_id, t.district_id ORDER BY ts.score DESC)    AS district_place
FROM v_teacher_month_scores ts
JOIN teachers t ON t.id = ts.teacher_id
WHERE ts.score > 0 AND t.active;

CREATE OR REPLACE VIEW v_school_month_places AS
SELECT ss.school_id,
       ss.year,
       ss.month,
       ss.exam_type_id,
       dense_rank() OVER (PARTITION BY ss.year, ss.month, ss.exam_type_id ORDER BY ss.score DESC)                    AS place,
       dense_rank() OVER (PARTITION BY ss.year, ss.month, ss.exam_type_id, sc.district_id ORDER BY ss.score DESC)    AS district_place
FROM v_school_month_scores ss
JOIN schools sc ON sc.id = ss.school_id
WHERE ss.score > 0 AND sc.active;

-- 2. Stored places of the open year. Only the place columns, so the rows and their scores stay. Checked on prod
--    before writing this: stored scores of 2026 equal the live ones, so ranking through the views is consistent.
UPDATE teacher_year_ratings r
SET place = p.place,
    district_place = p.district_place,
    average_place = p.average_place,
    average_district_place = p.average_district_place,
    school_place = p.school_place,
    average_school_place = p.average_school_place
FROM teacher_year_ratings r0
LEFT JOIN v_teacher_places p
       ON p.teacher_id = r0.teacher_id AND p.academic_year = r0.year AND p.exam_type_id = r0.exam_type_id
WHERE r.teacher_id = r0.teacher_id AND r.year = r0.year AND r.exam_type_id = r0.exam_type_id
  AND r0.year = 2026;

UPDATE school_year_ratings r
SET place = p.place,
    district_place = p.district_place,
    average_place = p.average_place,
    average_district_place = p.average_district_place
FROM school_year_ratings r0
LEFT JOIN v_school_places p
       ON p.school_id = r0.school_id AND p.academic_year = r0.year AND p.exam_type_id = r0.exam_type_id
WHERE r.school_id = r0.school_id AND r.year = r0.year AND r.exam_type_id = r0.exam_type_id
  AND r0.year = 2026;

COMMIT;
