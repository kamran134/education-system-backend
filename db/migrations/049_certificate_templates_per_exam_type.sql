-- 049_certificate_templates_per_exam_type.sql
-- Date: 2026-12-14
-- Certificate templates used to be keyed by (award, pillə) only and shared by every exam type; English certificates
-- were rendered from the common templates with the {exam} phrase (044). Customer, 12.12.2026: English certificates
-- must be visible and editable separately in the admin «Sertifikatlar» list.
--
-- certificate_templates.exam_type_id: NULL = common template (used by every exam type that has no own template for
-- the slot, i.e. today's behaviour); non-NULL = template of that exam type only. When issuing, the template of the
-- result's exam type wins, the common one is the fallback.
--
-- The unique key gets exam_type_id. For the English type(s) the current common active templates are copied so they
-- show up at once. Copies share image_path / female_image_path with the originals: files are content-addressed (sha1)
-- and CertificateTemplateService.deleteFileIfUnreferenced checks all templates before unlinking, so this is safe.
BEGIN;

ALTER TABLE certificate_templates ADD COLUMN exam_type_id bigint REFERENCES exam_types(id);

DROP INDEX certificate_templates_award_level_uq;
CREATE UNIQUE INDEX certificate_templates_award_level_type_uq
    ON certificate_templates (award_code, coalesce(level_code, ''), coalesce(exam_type_id, 0));

COMMENT ON COLUMN certificate_templates.exam_type_id IS
    'NULL = common template for every exam type without its own; otherwise the template of this exam type only (049)';

-- Same selector as 044: no «İ» in the pattern, case of İ/i in regex is unreliable.
INSERT INTO certificate_templates
    (award_code, level_code, level_scale_id, name, image_path, image_width, image_height,
     female_image_path, fields, active, exam_type_id)
SELECT ct.award_code, ct.level_code, ct.level_scale_id, ct.name || ' — ' || et.name_az, ct.image_path,
       ct.image_width, ct.image_height, ct.female_image_path, ct.fields, ct.active, et.id
  FROM exam_types et
  JOIN certificate_templates ct ON ct.exam_type_id IS NULL AND ct.active
 WHERE NOT et.is_base AND et.name_az ~* 'ngilis'
   AND (ct.award_code <> 'republic_wide_student_of_the_month' OR et.republic_certificate_enabled)
   AND (ct.level_scale_id IS NULL OR ct.level_scale_id = et.level_scale_id)
   AND NOT EXISTS (
       SELECT 1 FROM certificate_templates x
        WHERE x.award_code = ct.award_code
          AND coalesce(x.level_code, '') = coalesce(ct.level_code, '')
          AND x.exam_type_id = et.id);

COMMIT;
