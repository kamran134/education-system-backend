import { Request, Response } from "express";
import { examTypeServicePg } from "../services/examType.service.pg";
import { resultTemplateService } from "../services/resultTemplate.service";
import { ResponseHandler } from "../utils/response-handler.util";
import { ValidationUtils } from "../utils/validation.util";

const MIN_GRADE = 1;
const MAX_GRADE = 11;

/**
 * Body of POST/PUT /exam-types. Checked here, before the transaction, so the admin gets every
 * problem at once in Azerbaijani instead of the first constraint violation as a raw 500.
 */
function validateExamTypeBody(body: any): string[] {
    const errors: string[] = [];
    const isBlank = (v: unknown) => typeof v !== "string" || v.trim() === "";

    if (isBlank(body?.code)) errors.push("Kod göstərilməyib");
    if (isBlank(body?.nameAz)) errors.push("Ad göstərilməyib");
    if (ValidationUtils.validateRequired(body?.levelScaleId, "levelScaleId")) errors.push("Pillə meyarı seçilməyib");
    if (body?.monthAwardMinRank != null && !Number.isInteger(body.monthAwardMinRank)) {
        errors.push("Ayın şagirdi üçün minimal pillə düzgün deyil");
    }
    if (body?.certificateExamPhrase !== undefined) {
        const phrase = body.certificateExamPhrase;
        if (typeof phrase !== "string" || phrase.trim() === "") {
            errors.push("Sertifikat üçün imtahan adı boş ola bilməz");
        } else if (phrase.trim().length > 200) {
            errors.push("Sertifikat üçün imtahan adı 200 simvoldan uzun ola bilməz");
        } else {
            body.certificateExamPhrase = phrase.trim();
        }
    }
    if (body?.republicCertificateEnabled !== undefined && typeof body.republicCertificateEnabled !== "boolean") {
        errors.push("Respublika sertifikatı seçimi düzgün deyil");
    }

    const sections = body?.sections;
    if (!Array.isArray(sections) || sections.length === 0) {
        errors.push("Ən azı bir bölmə əlavə edilməlidir");
        return errors;
    }

    const ranges: Array<{ name: string; from: number; to: number }> = [];
    sections.forEach((section: any, i: number) => {
        const label = isBlank(section?.nameAz) ? `Bölmə №${i + 1}` : `"${section.nameAz.trim()}" bölməsi`;
        if (isBlank(section?.nameAz)) errors.push(`Bölmə №${i + 1}: ad göstərilməyib`);
        if (section?.id !== undefined && !Number.isInteger(section.id)) errors.push(`${label}: id düzgün deyil`);

        const from = section?.gradeFrom;
        const to = section?.gradeTo;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < MIN_GRADE || to > MAX_GRADE || from > to) {
            errors.push(`${label}: sinif aralığı ${MIN_GRADE}-${MAX_GRADE} daxilində və başlanğıc ≤ son olmalıdır`);
        } else {
            ranges.push({ name: label, from, to });
        }

        if (!Array.isArray(section?.subjects)) {
            errors.push(`${label}: fənlər siyahısı yoxdur`);
            return;
        }
        const seen = new Set<string>();
        section.subjects.forEach((subject: any) => {
            if (isBlank(subject?.subjectCode)) {
                errors.push(`${label}: fənn seçilməmiş sətir var`);
            } else if (seen.has(subject.subjectCode)) {
                errors.push(`${label}: "${subject.nameAz || subject.subjectCode}" fənni bir neçə dəfə seçilib`);
            } else {
                seen.add(subject.subjectCode);
            }
        });
    });

    for (let a = 0; a < ranges.length; a++) {
        for (let b = a + 1; b < ranges.length; b++) {
            if (ranges[a].from <= ranges[b].to && ranges[b].from <= ranges[a].to) {
                errors.push(`${ranges[a].name} və ${ranges[b].name}: sinif aralıqları üst-üstə düşür`);
            }
        }
    }

    return errors;
}

export const getExamTypes = async (req: Request, res: Response): Promise<void> => {
    try {
        const data = await examTypeServicePg.findAll();
        res.status(200).json(ResponseHandler.success(data));
    } catch (error) {
        res.status(500).json(ResponseHandler.internalError("Error fetching exam types", error));
    }
};

export const createExamType = async (req: Request, res: Response): Promise<void> => {
    try {
        const errors = validateExamTypeBody(req.body);
        if (errors.length > 0) {
            res.status(400).json(ResponseHandler.badRequest(errors.join(", ")));
            return;
        }

        const created = await examTypeServicePg.create(req.body);
        res.status(201).json(ResponseHandler.created(created));
    } catch (error: any) {
        res.status(error?.status || 500).json(ResponseHandler.internalError(error?.message || "Error creating exam type", error));
    }
};

export const updateExamType = async (req: Request, res: Response): Promise<void> => {
    try {
        const idError = ValidationUtils.validateId(req.params.id, "id");
        if (idError) {
            res.status(400).json(ResponseHandler.badRequest(idError));
            return;
        }

        const errors = validateExamTypeBody(req.body);
        if (errors.length > 0) {
            res.status(400).json(ResponseHandler.badRequest(errors.join(", ")));
            return;
        }

        const updated = await examTypeServicePg.update(parseInt(req.params.id, 10), req.body);
        res.status(200).json(ResponseHandler.updated(updated));
    } catch (error: any) {
        res.status(error?.status || 500).json(ResponseHandler.internalError(error?.message || "Error updating exam type", error));
    }
};

/**
 * GET /exam-types/:id/results-template.xlsx?sectionId=X — IMTAHAN_NOVLERI_TASK.md §18.1.
 * Шаблон резолвится напрямую по типу+секции, без экзамена (кнопка в списке типов не привязана
 * к конкретному экзамену). Права — как у GET /exam-types (любой авторизованный, §11 журнала ТЗ).
 */
export const getResultsTemplateForSection = async (req: Request, res: Response): Promise<void> => {
    try {
        const examTypeId = parseInt(req.params.id, 10);
        const sectionId = parseInt(String(req.query.sectionId), 10);

        if (isNaN(examTypeId) || isNaN(sectionId)) {
            res.status(400).json(ResponseHandler.badRequest("İmtahan növü və ya bölmə düzgün göstərilməyib"));
            return;
        }

        const { buffer, filename } = await resultTemplateService.generateForType(examTypeId, sectionId);

        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(buffer);
    } catch (error: any) {
        res.status(error?.status || 500).json(ResponseHandler.internalError(error?.message || "Error generating results template", error));
    }
};

export const deleteExamType = async (req: Request, res: Response): Promise<void> => {
    try {
        const idError = ValidationUtils.validateId(req.params.id, "id");
        if (idError) {
            res.status(400).json(ResponseHandler.badRequest(idError));
            return;
        }

        await examTypeServicePg.delete(parseInt(req.params.id, 10));
        res.status(200).json(ResponseHandler.deleted());
    } catch (error: any) {
        res.status(error?.status || 500).json(ResponseHandler.internalError(error?.message || "Error deleting exam type", error));
    }
};
