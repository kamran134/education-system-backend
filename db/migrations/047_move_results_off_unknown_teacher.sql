-- 047_move_results_off_unknown_teacher.sql
-- Date: 2026-12-10
-- Customer's rule (voice message of 10.12.2026): a teacher code ending in 99 means "teacher unknown yet"; a student is
-- registered under it until his real teacher is found. Once he is moved to the real teacher, the points earned
-- under 99 must count for that teacher. (A real move between two real teachers still leaves the points: 038.)
--
-- From now on PUT /students/:id does it by itself. This migration repairs the students moved before: results of
-- 2026/2027 whose snapshot teacher is a 99 one, while the student's current teacher is not. The old snapshot is
-- journaled in student_result_reattributions (046). Closed years are not touched.
BEGIN;

CREATE TEMP TABLE _um_target ON COMMIT DROP AS
SELECT sr.id AS result_id, sr.student_id,
       sr.teacher_id AS old_teacher_id, sr.school_id AS old_school_id, sr.district_id AS old_district_id,
       t.id AS teacher_id, t.school_id, sc.district_id
FROM student_results sr
JOIN teachers_all o      ON o.id = sr.teacher_id
JOIN students_all s      ON s.id = sr.student_id
JOIN teachers_all t      ON t.id = s.teacher_id
LEFT JOIN schools_all sc ON sc.id = t.school_id
WHERE sr.academic_year = 2026
  AND NOT EXISTS (SELECT 1 FROM academic_year_closures c WHERE c.academic_year = 2026)
  AND o.code % 100 = 99
  AND t.code % 100 <> 99;

CREATE TEMP TABLE _um_before ON COMMIT DROP AS
SELECT coalesce(sum(points), 0) AS points FROM v_result_points WHERE academic_year = 2026;

INSERT INTO student_result_reattributions (result_id, old_teacher_id, old_school_id, old_district_id, new_teacher_id)
SELECT result_id, old_teacher_id, old_school_id, old_district_id, teacher_id FROM _um_target;

UPDATE student_results sr
SET teacher_id = x.teacher_id, school_id = x.school_id, district_id = x.district_id
FROM _um_target x
WHERE sr.id = x.result_id;

-- Stored ratings of 2026 (teacher -> school -> district -> region), same statements as stats.service.pg.ts recompute*.
-- Students' own ratings do not depend on the teacher. Only if something moved.
DO $$
DECLARE
    moved    bigint;
    students bigint;
    cross_d  bigint;
    twins    bigint;
BEGIN
    SELECT count(*), count(DISTINCT student_id), count(*) FILTER (WHERE old_district_id IS DISTINCT FROM district_id)
    INTO moved, students, cross_d FROM _um_target;

    IF (SELECT coalesce(sum(points), 0) FROM v_result_points WHERE academic_year = 2026) <> (SELECT points FROM _um_before) THEN
        RAISE EXCEPTION '047 self-check failed: the points of 2026 changed in total';
    END IF;

    IF moved > 0 THEN
        DELETE FROM teacher_year_ratings WHERE year = 2026;
        INSERT INTO teacher_year_ratings (teacher_id, year, exam_type_id, score, average_score, place, district_place,
            average_place, average_district_place, school_place, average_school_place)
        SELECT v.teacher_id, v.academic_year, v.exam_type_id, v.score, v.average_score, p.place, p.district_place,
            p.average_place, p.average_district_place, p.school_place, p.average_school_place
        FROM v_teacher_year_scores v
        LEFT JOIN v_teacher_places p ON p.teacher_id = v.teacher_id AND p.academic_year = v.academic_year AND p.exam_type_id = v.exam_type_id
        WHERE v.academic_year = 2026;

        DELETE FROM school_year_ratings WHERE year = 2026;
        INSERT INTO school_year_ratings (school_id, year, exam_type_id, score, average_score, place, district_place,
            average_place, average_district_place)
        SELECT v.school_id, v.academic_year, v.exam_type_id, v.score, v.average_score, p.place, p.district_place,
            p.average_place, p.average_district_place
        FROM v_school_year_scores v
        LEFT JOIN v_school_places p ON p.school_id = v.school_id AND p.academic_year = v.academic_year AND p.exam_type_id = v.exam_type_id
        WHERE v.academic_year = 2026;

        DELETE FROM district_year_ratings WHERE year = 2026;
        INSERT INTO district_year_ratings (district_id, year, exam_type_id, score, average_score, place, average_place)
        SELECT v.district_id, v.academic_year, v.exam_type_id, v.score, v.average_score, p.place, p.average_place
        FROM v_district_year_scores v
        LEFT JOIN v_district_places p ON p.district_id = v.district_id AND p.academic_year = v.academic_year AND p.exam_type_id = v.exam_type_id
        WHERE v.academic_year = 2026;

        DELETE FROM region_year_ratings WHERE year = 2026;
        INSERT INTO region_year_ratings (region_id, year, exam_type_id, score, average_score, place, average_place)
        SELECT v.region_id, v.academic_year, v.exam_type_id, v.score, v.average_score, p.place, p.average_place
        FROM v_region_year_scores v
        LEFT JOIN v_region_places p ON p.region_id = v.region_id AND p.academic_year = v.academic_year AND p.exam_type_id = v.exam_type_id
        WHERE v.academic_year = 2026;
    END IF;

    -- Nothing is done about these, just for the deploy log: a student still under a 99 teacher and a namesake of the
    -- same grade with a real teacher in the same school are probably one person imported twice.
    SELECT count(*) INTO twins
    FROM students a
    JOIN teachers ta ON ta.id = a.teacher_id AND ta.code % 100 = 99
    JOIN students b  ON b.school_id = a.school_id AND b.grade = a.grade AND b.id <> a.id
                    AND lower(regexp_replace(trim(b.fullname), '\s+', ' ', 'g')) = lower(regexp_replace(trim(a.fullname), '\s+', ' ', 'g'))
    JOIN teachers tb ON tb.id = b.teacher_id AND tb.code % 100 <> 99;

    RAISE NOTICE '047: % results of % students moved off "unknown" teachers (% changed district); probable duplicates: %',
        moved, students, cross_d, twins;
END $$;

COMMIT;
