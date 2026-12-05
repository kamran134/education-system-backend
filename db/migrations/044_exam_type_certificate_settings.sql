-- The exam name in the certificate sentence becomes a property of the exam type (placeholder {exam}
-- in the static text of certificate_templates.fields), and the "Respublika üzrə Ayın şagirdi"
-- certificate can be switched off per exam type (English: only 10 questions, the district winner
-- would automatically be the republic winner). issued_certificates is deliberately not touched.
ALTER TABLE exam_types
    ADD COLUMN certificate_exam_phrase text NOT NULL DEFAULT 'Mərkəzləşdirilmiş İmtahanda',
    ADD COLUMN republic_certificate_enabled boolean NOT NULL DEFAULT true;

UPDATE exam_types
   SET certificate_exam_phrase = 'İNGİLİS DİLİ üzrə Mərkəzləşdirilmiş İmtahanda',
       republic_certificate_enabled = false
 WHERE NOT is_base AND name_az ~* 'ngilis';   -- без «İ»: регистр İ/i в regex ненадёжен

UPDATE certificate_templates
   SET fields = replace(replace(fields::text,
                    'Mərkəzləşmiş İmtahanlarda', '{exam}'),
                    'Mərkəzləşmiş imtahanlarda', '{exam}')::jsonb,
       updated_at = now()
 WHERE fields::text LIKE '%Mərkəzləşmiş%';
