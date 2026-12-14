-- 048_republic_award_flag_covers_points.sql
-- Date: 2026-12-13
-- exam_types.republic_certificate_enabled (044) used to hide only the "Respublika üzrə Ayın şagirdi" certificate;
-- the +5 and the title in the student's results stayed. Customer, 13.12.2026: for English (10 questions, the district
-- winner is automatically the republic winner) the title and its +5 go away too. From now on the flag switches the
-- whole republic nomination off for the type (stats.service.pg.ts::awardStudentOfTheMonth); the column keeps its name
-- so that the API and the deployed frontend stay compatible.
--
-- Here: drop the points already awarded to such types in academic years that are not closed. Closed years are
-- byte-for-byte archive (academic_year_closures checksums) and are not touched. *_year_ratings of the open year
-- are refreshed by the next full recompute (/stats -> "update all", or any save of the exam type).
BEGIN;

COMMENT ON COLUMN exam_types.republic_certificate_enabled IS
    'false = no "Respublika üzrə Ayın şagirdi" for this type at all: no title, no +5, no certificate (044, 048)';

UPDATE student_results sr
   SET republic_wide_student_of_the_month_score = 0
  FROM exam_types et
 WHERE et.id = sr.exam_type_id
   AND NOT et.republic_certificate_enabled
   AND sr.republic_wide_student_of_the_month_score > 0
   AND (sr.academic_year IS NULL
        OR sr.academic_year NOT IN (SELECT academic_year FROM academic_year_closures));

COMMIT;
