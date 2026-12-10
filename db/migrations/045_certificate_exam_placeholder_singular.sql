-- 044 replaced only the plural "Mərkəzləşmiş İmtahanlarda" in certificate templates. The live
-- "Ayın şagirdi" template says "Mərkəzləşmiş İmtahanda" (singular), so it kept the old wording for
-- every exam type. Match both forms. issued_certificates stays untouched (snapshots).
UPDATE certificate_templates
   SET fields = regexp_replace(fields::text, 'Mərkəzləşmiş\s+[İi]mtahan(lar)?da', '{exam}', 'g')::jsonb,
       updated_at = now()
 WHERE fields::text ~ 'Mərkəzləşmiş\s+[İi]mtahan(lar)?da';
