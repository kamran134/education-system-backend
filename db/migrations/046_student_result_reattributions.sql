-- 046_student_result_reattributions.sql
-- Date: 2026-12-10
-- Customer's bug report: a student had a wrong code (someone else's teacher), the code was corrected, but the points
-- earned before the correction are still counted for the wrong teacher. That is the result snapshot (038) doing its
-- job: it cannot tell a real move (points stay, owner's decision of 19.10.2026) from a correction of a wrong code
-- (points must follow). The administrator now says which of the two it is when editing the student
-- (PUT /students/:id, moveResults = true), and the current-year results get the snapshot of the right teacher.
--
-- That overwrites the snapshot, so every overwritten row is journaled here: it is the only way back.
-- No existing data is changed by this migration.
BEGIN;

CREATE TABLE student_result_reattributions (
    id               bigserial   PRIMARY KEY,
    result_id        bigint      NOT NULL REFERENCES student_results(id) ON DELETE CASCADE,
    old_teacher_id   bigint,
    old_school_id    bigint,
    old_district_id  bigint,
    new_teacher_id   bigint,
    changed_by       bigint      REFERENCES users(id) ON DELETE SET NULL,
    changed_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX student_result_reattributions_result_idx ON student_result_reattributions (result_id);

COMMENT ON TABLE student_result_reattributions IS
    'Journal (046): results whose teacher / school / district snapshot was rewritten because the student''s code had been wrong.';

COMMIT;
