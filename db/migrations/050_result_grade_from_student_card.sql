-- 050_result_grade_from_student_card.sql
-- Date: 2026-12-17
-- Owner's decision 17.12.2026 (complaint: certificate ISIM-2026-000159 printed grade 2 for a 3rd-grade student — the
-- district's November file had "2" in the "Sinif" column). From now on the grade of a current-year result is taken
-- from the student's card (studentResult.service.pg.ts, import and manual edit); results of other academic years
-- can't be added or changed any more. This migration repairs the results of 2026/2027 written before:
--   * grade <> card grade and the card grade lies in the same section -> grade := card grade (subjects, percent and
--     pillə don't depend on the grade inside a section, so nothing else changes);
--   * grade <> card grade across sections: exactly one row (Quba, 1409999005, exam 31: file "4" = section
--     "4-cü siniflər", card 3) — its scores belong to the other section, so it is deleted; the district re-uploads it;
--   * snapshots of issued certificates on the repaired results get the new grade (same serial and QR);
--   * app_settings 'ratings.recompute_requested' asks the first start after the deploy for a full recompute of the
--     year: student ratings and "Ayın şagirdi" are per grade (index.ts).
-- Closed years are not touched.
BEGIN;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM academic_year_closures WHERE academic_year = 2026) THEN
        RAISE EXCEPTION '050: 2026/2027 is closed';
    END IF;
END $$;

-- The cross-section row, deleted only if it is still exactly that row.
DELETE FROM student_results sr
USING students_all s
WHERE sr.id = 24353 AND s.id = sr.student_id
  AND s.code = 1409999005 AND sr.exam_id = 31 AND sr.grade = 4 AND s.grade = 3;
UPDATE students_all SET status = NULL WHERE code = 1409999005;

CREATE TEMP TABLE _g_target ON COMMIT DROP AS
SELECT sr.id AS result_id, sr.grade AS old_grade, s.grade AS new_grade
FROM student_results sr
JOIN students_all s        ON s.id = sr.student_id
JOIN exam_type_sections ts ON ts.id = sr.section_id
WHERE sr.academic_year = 2026
  AND s.grade IS NOT NULL
  AND sr.grade <> s.grade
  AND s.grade BETWEEN ts.grade_from AND ts.grade_to;

UPDATE student_results sr SET grade = t.new_grade FROM _g_target t WHERE sr.id = t.result_id;

UPDATE issued_certificates ic
SET data = jsonb_set(ic.data, '{grade}', to_jsonb(t.new_grade))
FROM _g_target t
WHERE ic.student_result_id = t.result_id;

INSERT INTO app_settings (key, value) VALUES ('ratings.recompute_requested', '{"by": "050_result_grade_from_student_card"}')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

DO $$
DECLARE
    fixed   bigint;
    certs   bigint;
    left_   bigint;
BEGIN
    SELECT count(*) INTO fixed FROM _g_target;
    SELECT count(*) INTO certs FROM issued_certificates ic JOIN _g_target t ON t.result_id = ic.student_result_id;
    SELECT count(*) INTO left_
    FROM student_results sr JOIN students_all s ON s.id = sr.student_id
    WHERE sr.academic_year = 2026 AND s.grade IS NOT NULL AND sr.grade <> s.grade;
    RAISE NOTICE '050: % results got the card grade, % certificate snapshots updated, % mismatches left', fixed, certs, left_;
END $$;

COMMIT;
