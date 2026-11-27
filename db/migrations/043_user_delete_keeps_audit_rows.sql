-- 043_user_delete_keeps_audit_rows.sql
-- Date: 2026-11-27
-- Bug: DELETE /api/users/:id answered 500 for any user who had ever sent a profile change request
-- ("violates foreign key constraint profile_change_requests_submitted_by_fkey"). On 26.11.2026 that blocked
-- 58 users; the admin saw an empty toast. Same trap for whoever reviewed a request, changed an entity code,
-- promoted grades or saved a setting: those FKs were declared without ON DELETE (= NO ACTION).
--
-- The referencing rows are history and must outlive the user account:
--   * code_change_logs is read by the results import to resolve old student codes (TRANSFERS_TASK.md §5);
--   * profile_change_requests are about the entity, not the account - a pending one stays in the moderation
--     queue and can still be approved; the list already LEFT JOINs users and shows "—" for a missing author;
--   * grade_promotion_logs, app_settings - plain audit.
-- So the link is set to NULL (as deletions.deleted_by and achievement_files.*_by already do), never cascaded.
--
-- academic_year_closures.closed_by is left as it is on purpose: CHECK (closed_reason = 'auto' OR closed_by IS NOT NULL)
-- says a manual closure is signed by a person, and the seal of an archived year should keep that signature.
-- An admin who closed a year cannot be deleted; the controller answers 409 with a readable message instead of 500.
BEGIN;

ALTER TABLE profile_change_requests ALTER COLUMN submitted_by DROP NOT NULL;
ALTER TABLE profile_change_requests DROP CONSTRAINT profile_change_requests_submitted_by_fkey;
ALTER TABLE profile_change_requests ADD CONSTRAINT profile_change_requests_submitted_by_fkey
    FOREIGN KEY (submitted_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE profile_change_requests DROP CONSTRAINT profile_change_requests_reviewed_by_fkey;
ALTER TABLE profile_change_requests ADD CONSTRAINT profile_change_requests_reviewed_by_fkey
    FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE code_change_logs ALTER COLUMN changed_by DROP NOT NULL;
ALTER TABLE code_change_logs DROP CONSTRAINT code_change_logs_changed_by_fkey;
ALTER TABLE code_change_logs ADD CONSTRAINT code_change_logs_changed_by_fkey
    FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE grade_promotion_logs ALTER COLUMN executed_by DROP NOT NULL;
ALTER TABLE grade_promotion_logs DROP CONSTRAINT grade_promotion_logs_executed_by_fkey;
ALTER TABLE grade_promotion_logs ADD CONSTRAINT grade_promotion_logs_executed_by_fkey
    FOREIGN KEY (executed_by) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE app_settings DROP CONSTRAINT app_settings_updated_by_fkey;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_updated_by_fkey
    FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL;

COMMIT;
