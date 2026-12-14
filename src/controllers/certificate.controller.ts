import { Request, Response, NextFunction } from "express";
import { CertificateTemplateService, FemaleImageSizeError } from "../services/certificate-template.service";
import { defaultCertificateLayout } from "../services/certificate-default-layout";
import { AWARD_CODES, CertificateIssueService } from "../services/certificate-issue.service";
import { ResponseHandler } from "../utils/response-handler.util";
import { CertificateField } from "../types/certificate.types";
import { pg } from "../config/pg";
import { canViewEntity } from "../utils/hierarchy-access.util";

/**
 * Same access rule as GET /api/students/:id (student.controller.ts): the student must be in the
 * caller's scope. `students` is the live view, so a hidden student reads as not found.
 * Returns the HTTP status to answer with, or null when access is granted.
 */
async function studentAccessStatus(req: Request, studentId: number): Promise<403 | 404 | null> {
    const student = await pg
        .selectFrom("students")
        .select(["id", "teacher_id", "school_id", "district_id"])
        .where("id", "=", studentId)
        .executeTakeFirst();
    if (!student) return 404;
    const allowed = await canViewEntity(req.user, "student", student.id, {
        teacherId: student.teacher_id,
        schoolId: student.school_id,
        districtId: student.district_id,
    });
    return allowed ? null : 403;
}

function sendAccessError(res: Response, status: 403 | 404): void {
    if (status === 404) res.status(404).json(ResponseHandler.notFound("Şagird tapılmadı"));
    else res.status(403).json(ResponseHandler.error("Bu sertifikata baxmaq icazəniz yoxdur"));
}

const templates = new CertificateTemplateService();
const issue = new CertificateIssueService();

export class CertificateController {
    // ---- Админ: шаблоны ----

    listTemplates = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            res.json(ResponseHandler.success(await templates.list()));
        } catch (err) {
            next(err);
        }
    };

    // Раскладка «по умолчанию» — для кнопки «Standart yerləşdirmə» в редакторе.
    getDefaultLayout = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            res.json(ResponseHandler.success(defaultCertificateLayout()));
        } catch (err) {
            next(err);
        }
    };

    // Раскладка другого шаблона той же награды, отмасштабированная под текущий —
    // кнопка "Köçür" в редакторе (CERTIFICATE_LAYOUT_REUSE_TASK.md). Ничего не сохраняет.
    getLayoutFrom = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const targetId = parseInt(req.params.id, 10);
            const sourceId = parseInt(req.params.sourceId, 10);
            if (targetId === sourceId) {
                res.status(400).json(ResponseHandler.badRequest("Şablon özündən köçürülə bilməz"));
                return;
            }
            const result = await templates.layoutFrom(targetId, sourceId);
            if (result.status === "not_found") {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            if (result.status === "empty_source") {
                res.status(409).json(ResponseHandler.badRequest("Mənbə şablonda tənzimlənmiş sahə yoxdur"));
                return;
            }
            res.json(ResponseHandler.success(result.fields));
        } catch (err) {
            next(err);
        }
    };

    getTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const template = await templates.findById(parseInt(req.params.id, 10));
            if (!template) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.success(template));
        } catch (err) {
            next(err);
        }
    };

    createTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            if (!req.file) {
                res.status(400).json(ResponseHandler.badRequest("Şəkil yüklənməyib"));
                return;
            }
            const { awardCode, levelCode, name } = req.body;
            if (!awardCode || !name) {
                res.status(400).json(ResponseHandler.badRequest("awardCode və name tələb olunur"));
                return;
            }
            // Optional: empty/absent = common template, otherwise an existing exam type (049).
            let examTypeId: number | null = null;
            const rawExamTypeId = req.body.examTypeId;
            if (rawExamTypeId !== undefined && rawExamTypeId !== null && String(rawExamTypeId).trim() !== "") {
                const parsed = Number(rawExamTypeId);
                const exists =
                    Number.isInteger(parsed) && parsed > 0
                        ? await pg.selectFrom("exam_types").select("id").where("id", "=", parsed).executeTakeFirst()
                        : undefined;
                if (!exists) {
                    res.status(400).json(ResponseHandler.badRequest("İmtahan növü tapılmadı"));
                    return;
                }
                examTypeId = parsed;
            }
            const template = await templates.create({
                awardCode,
                levelCode: levelCode || null,
                name,
                imageBuffer: req.file.buffer,
                examTypeId,
            });
            res.status(201).json(ResponseHandler.created(template));
        } catch (err: any) {
            // certificate_templates_award_level_type_uq — a template for this award/pillə/exam type already exists
            if (err?.code === "23505") {
                res.status(409).json(ResponseHandler.badRequest("Bu imtahan növü və pillə üçün şablon artıq mövcuddur"));
                return;
            }
            next(err);
        }
    };

    updateTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const id = parseInt(req.params.id, 10);
            const fields: CertificateField[] = req.body.fields ?? [];
            const active: boolean | undefined = req.body.active;
            const updated = await templates.updateFields(id, fields, active);
            if (!updated) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.updated(updated));
        } catch (err) {
            next(err);
        }
    };

    replaceTemplateImage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            if (!req.file) {
                res.status(400).json(ResponseHandler.badRequest("Şəkil yüklənməyib"));
                return;
            }
            const updated = await templates.replaceImage(parseInt(req.params.id, 10), req.file.buffer);
            if (!updated) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.updated(updated));
        } catch (err) {
            next(err);
        }
    };

    replaceTemplateFemaleImage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            if (!req.file) {
                res.status(400).json(ResponseHandler.badRequest("Şəkil yüklənməyib"));
                return;
            }
            const updated = await templates.replaceFemaleImage(parseInt(req.params.id, 10), req.file.buffer);
            if (!updated) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.updated(updated));
        } catch (err) {
            if (err instanceof FemaleImageSizeError) {
                res.status(400).json(ResponseHandler.badRequest(err.message));
                return;
            }
            next(err);
        }
    };

    removeTemplateFemaleImage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const updated = await templates.removeFemaleImage(parseInt(req.params.id, 10));
            if (!updated) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.updated(updated));
        } catch (err) {
            next(err);
        }
    };

    deleteTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const ok = await templates.deactivate(parseInt(req.params.id, 10));
            if (!ok) {
                res.status(404).json(ResponseHandler.notFound("Şablon tapılmadı"));
                return;
            }
            res.json(ResponseHandler.deleted());
        } catch (err) {
            next(err);
        }
    };

    // Не сохранённая раскладка — предпросмотр в конструкторе до нажатия "Yadda saxla".
    previewTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const templateId = parseInt(req.params.id, 10);
            const fields: CertificateField[] = req.body.fields ?? [];
            const studentResultId: number | undefined = req.body.studentResultId
                ? parseInt(req.body.studentResultId, 10)
                : undefined;
            const variant: 'male' | 'female' | undefined =
                req.body.variant === "male" || req.body.variant === "female" ? req.body.variant : undefined;

            const pdf = await issue.renderPreview(templateId, fields, studentResultId, variant);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", 'inline; filename="onizleme.pdf"');
            res.send(pdf);
        } catch (err) {
            next(err);
        }
    };

    // ---- Админ: выданные сертификаты ----

    listIssued = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const page = Math.max(1, parseInt(req.query.page as string) || 1);
            const size = Math.max(1, Math.min(200, parseInt(req.query.size as string) || 50));
            const { rows, total } = await issue.list({ limit: size, offset: (page - 1) * size });
            res.json(ResponseHandler.success({ rows, total, page, size }));
        } catch (err) {
            next(err);
        }
    };

    revokeIssued = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const ok = await issue.revoke(parseInt(req.params.id, 10), req.body.reason || "");
            if (!ok) {
                res.status(404).json(ResponseHandler.notFound("Sertifikat tapılmadı və ya artıq ləğv edilib"));
                return;
            }
            res.json(ResponseHandler.updated({ revoked: true }));
        } catch (err) {
            next(err);
        }
    };

    // Жёсткое удаление одного снапшота — не revoke, строка стирается целиком.
    deleteIssued = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const ok = await issue.deleteSnapshot(parseInt(req.params.id, 10));
            if (!ok) {
                res.status(404).json(ResponseHandler.notFound("Sertifikat tapılmadı"));
                return;
            }
            res.json(ResponseHandler.deleted());
        } catch (err) {
            next(err);
        }
    };

    // Сброс ВСЕХ снапшотов конкретного шаблона — когда шаблон был неправильным и нужно,
    // чтобы все, кто уже скачал, получили пересчитанный сертификат при следующем скачивании.
    deleteIssuedByTemplate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const deleted = await issue.deleteSnapshotsByTemplate(parseInt(req.params.id, 10));
            res.json(ResponseHandler.success({ deleted }));
        } catch (err) {
            next(err);
        }
    };

    // ---- Скачивание (доступ = доступ к странице ученика: canViewEntity, как GET /students/:id) ----

    downloadForResult = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const studentResultId = parseInt(req.params.studentResultId, 10);
            const awardCode = req.params.awardCode;
            if (!(AWARD_CODES as readonly string[]).includes(awardCode)) {
                res.status(400).json(ResponseHandler.badRequest("Naməlum mükafat növü"));
                return;
            }
            // Scope check BEFORE issueOrGet: the first download creates an issued_certificates row.
            const result = Number.isFinite(studentResultId)
                ? await pg.selectFrom("student_results").select("student_id").where("id", "=", studentResultId).executeTakeFirst()
                : undefined;
            if (!result) {
                res.status(404).json(ResponseHandler.notFound("Nəticə tapılmadı"));
                return;
            }
            const denied = await studentAccessStatus(req, result.student_id);
            if (denied) {
                sendAccessError(res, denied);
                return;
            }
            const issued = await issue.issueOrGet(studentResultId, awardCode);
            const pdf = await issue.renderPdf(issued);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `attachment; filename="sertifikat-${issued.serial}.pdf"`);
            res.send(pdf);
        } catch (err) {
            next(err);
        }
    };

    availabilityForStudent = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const studentId = parseInt(req.params.studentId, 10);
            if (!Number.isFinite(studentId)) {
                res.status(400).json(ResponseHandler.badRequest("Yanlış şagird id"));
                return;
            }
            const denied = await studentAccessStatus(req, studentId);
            if (denied) {
                sendAccessError(res, denied);
                return;
            }
            res.json(ResponseHandler.success(await issue.availabilityForStudent(studentId)));
        } catch (err) {
            next(err);
        }
    };

    // ---- Публичная проверка ----

    verifyByToken = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const issued = await issue.findByToken(req.params.token);
            if (!issued) {
                res.json(ResponseHandler.success({ valid: false }));
                return;
            }
            res.json(
                ResponseHandler.success({
                    valid: !issued.revokedAt,
                    serial: issued.serial,
                    issuedAt: issued.issuedAt,
                    revokedAt: issued.revokedAt,
                    data: issued.data,
                })
            );
        } catch (err) {
            next(err);
        }
    };
}
