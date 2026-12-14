import fs from "fs";
import path from "path";
import crypto from "crypto";
import sharp from "sharp";
import { sql } from "kysely";
import { pg } from "../config/pg";
import { CertificateField } from "../types/certificate.types";
import { defaultCertificateLayout, defaultVerificationFields } from "./certificate-default-layout";
import { scaleLayout } from "./certificate-layout.util";
import { resolveExamTypeId } from "./examType.service.pg";

export interface CertificateTemplate {
    id: number;
    awardCode: string;
    levelCode: string | null;
    // level_scale_id добавлена миграцией 026 (IMTAHAN_NOVLERI_TASK.md §20.3) — шаблон,
    // градуированный по pillə, привязан к конкретной шкале level_scales; либо оба поля NULL
    // (награда без градации), либо оба заданы (CHECK certificate_templates_level_pair_chk).
    levelScaleId: number | null;
    /** null = common template (every exam type without its own); otherwise this exam type only (049). */
    examTypeId: number | null;
    name: string;
    imagePath: string;
    imageWidth: number;
    imageHeight: number;
    /** Background for female students; null = no female variant (same size as imagePath). */
    femaleImagePath: string | null;
    fields: CertificateField[];
    active: boolean;
    createdAt: Date;
    updatedAt: Date;
}

/** Thrown when an uploaded female variant differs in size from the template's main image; the controller maps it to 400. */
export class FemaleImageSizeError extends Error {
    constructor(width: number, height: number) {
        super(`Qız variantının ölçüsü əsas şəkillə eyni olmalıdır (${width}×${height})`);
        this.name = "FemaleImageSizeError";
    }
}

const CERTIFICATES_DIR = path.join(process.cwd(), "uploads", "certificates");

// Соотношение сторон присланных портретных шаблонов (2480×3508). Заводская раскладка
// подобрана именно под него — за пределами разумного допуска координаты бессмысленны.
const PORTRAIT_RATIO = 2480 / 3508;
function isPortraitLike(width: number, height: number): boolean {
    return Math.abs(width / height - PORTRAIT_RATIO) <= 0.05;
}

function toTemplate(row: any): CertificateTemplate {
    return {
        id: row.id,
        awardCode: row.award_code,
        levelCode: row.level_code,
        levelScaleId: row.level_scale_id,
        examTypeId: row.exam_type_id ?? null,
        name: row.name,
        imagePath: row.image_path,
        imageWidth: row.image_width,
        imageHeight: row.image_height,
        femaleImagePath: row.female_image_path ?? null,
        fields: row.fields ?? [],
        active: row.active,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export class CertificateTemplateService {
    async list(): Promise<CertificateTemplate[]> {
        const rows = await pg
            .selectFrom("certificate_templates")
            .selectAll()
            .orderBy(sql`exam_type_id nulls first`)
            .orderBy("award_code", "asc")
            .orderBy("level_code", "asc")
            .execute();
        return rows.map(toTemplate);
    }

    async findById(id: number): Promise<CertificateTemplate | null> {
        const row = await pg.selectFrom("certificate_templates").selectAll().where("id", "=", id).executeTakeFirst();
        return row ? toTemplate(row) : null;
    }

    // Активный шаблон под конкретную пиллю. levelCode/levelScaleId передаются как есть — для
    // наград без градации по пилле (award_code без уровня) вызывающий код передаёт null в оба.
    // Ключ поиска — (award_code, level_scale_id, level_code), а не только (award_code,
    // level_code): с IMTAHAN_NOVLERI_TASK.md §20.3 level_code сам по себе не глобально уникален,
    // шаблон градуирован по конкретной шкале pillə (level_scale_bands).
    async findActive(
        awardCode: string,
        levelCode: string | null,
        levelScaleId: number | null = null,
        examTypeId: number | null = null
    ): Promise<CertificateTemplate | null> {
        if (levelCode !== null && levelScaleId === null) {
            throw new Error("findActive: levelCode задан без levelScaleId");
        }
        const find = async (typeId: number | null) => {
            let query = pg
                .selectFrom("certificate_templates")
                .selectAll()
                .where("award_code", "=", awardCode)
                .where("exam_type_id", typeId === null ? "is" : "=", typeId);
            query =
                levelCode === null
                    ? query.where("level_code", "is", null)
                    : query.where("level_code", "=", levelCode).where("level_scale_id", "=", levelScaleId!);
            return query.executeTakeFirst();
        };
        // The exam type's own template wins, active or not: a deactivated own template means "no certificate"
        // for the type (as the admin list says), not a silent switch to the common one. No own template ->
        // the common one (049).
        const row = (examTypeId !== null ? await find(examTypeId) : undefined) ?? (await find(null));
        return row?.active ? toTemplate(row) : null;
    }

    /**
     * Пережимает картинку через sharp ДО сохранения — обязательный шаг, не оптимизация:
     * заказчик прислал шаблоны в CMYK (Photoshop-экспорт), а pdf-lib встраивает CMYK JPEG
     * через эвристическую инверсию Decode-массива (см. node_modules/pdf-lib JpegEmbedder) —
     * не гарантия правильных цветов для любого файла. .jpeg() без explicit toColorspace('cmyk')
     * сам приводит к sRGB, снимая этот риск полностью, вне зависимости от того, что прислал админ.
     * Имя файла — sha1 содержимого: уже выданные сертификаты ссылаются на конкретный файл
     * (issued_certificates.image_path), перезапись сломала бы воспроизводимость их PDF.
     */
    async saveImage(buffer: Buffer): Promise<{ imagePath: string; width: number; height: number }> {
        const normalized = await sharp(buffer)
            .resize({ width: 2480, withoutEnlargement: true })
            .jpeg({ quality: 82 })
            .toBuffer();

        const hash = crypto.createHash("sha1").update(normalized).digest("hex");
        const filename = `${hash}.jpg`;
        const fullPath = path.join(CERTIFICATES_DIR, filename);

        if (!fs.existsSync(CERTIFICATES_DIR)) {
            fs.mkdirSync(CERTIFICATES_DIR, { recursive: true });
        }
        if (!fs.existsSync(fullPath)) {
            fs.writeFileSync(fullPath, normalized);
        }

        const meta = await sharp(normalized).metadata();
        return {
            // Ведущий слэш — как у avatarUrl (avatar.util.ts): фронт склеивает его с
            // getAssetBaseUrl() без разделителя (resolveAssetUrl), без слэша URL был бы битым.
            imagePath: `/uploads/certificates/${filename}`,
            width: meta.width!,
            height: meta.height!,
        };
    }

    /**
     * Самый свежий настроенный шаблон той же награды — источник для автонаследования
     * раскладки в create() (CERTIFICATE_LAYOUT_REUSE_TASK.md). Только тот же award_code:
     * у разных наград (developing_student vs будущий student_of_the_month) разные картинки
     * и разная вёрстка, координаты одной награды бессмысленны для другой.
     */
    private async findLayoutSource(awardCode: string, examTypeId: number | null): Promise<CertificateTemplate | null> {
        const base = () =>
            pg
                .selectFrom("certificate_templates")
                .selectAll()
                .where("award_code", "=", awardCode)
                .where("active", "=", true)
                .where(sql<boolean>`jsonb_array_length(fields) > 0`)
                .orderBy("updated_at", "desc")
                .limit(1);
        // Prefer the same exam type (null-safe: common templates match common ones), else any of the award.
        const row =
            (await base()
                .where("exam_type_id", examTypeId === null ? "is" : "=", examTypeId)
                .executeTakeFirst()) ?? (await base().executeTakeFirst());
        return row ? toTemplate(row) : null;
    }

    /**
     * Шкала для НОВОГО шаблона, градуированного по pillə. Админ-форма загрузки шаблона (§20.3
     * не расширяет её) не выбирает шкалу явно — сегодня она всё равно одна на систему
     * (IMTAHAN_NOVLERI_TASK.md §2, "почему одна шкала"), резолвится тем же способом, что и
     * остальной код: через базовый тип экзамена (resolveExamTypeId() без аргумента → is_base)
     * → exam_types.level_scale_id.
     */
    private async resolveDefaultLevelScaleId(): Promise<number> {
        const baseExamTypeId = await resolveExamTypeId();
        const row = await pg
            .selectFrom("exam_types")
            .select("level_scale_id")
            .where("id", "=", baseExamTypeId)
            .executeTakeFirstOrThrow();
        return row.level_scale_id;
    }

    async create(data: {
        awardCode: string;
        levelCode: string | null;
        name: string;
        imageBuffer: Buffer;
        examTypeId?: number | null;
    }): Promise<CertificateTemplate> {
        const { imagePath, width, height } = await this.saveImage(data.imageBuffer);
        const levelScaleId = data.levelCode === null ? null : await this.resolveDefaultLevelScaleId();

        // Наследуем раскладку с самого свежего настроенного шаблона той же награды вместо
        // заводской — админ, который уже довёл один шаблон до ума, не должен переделывать
        // расстановку с нуля для каждого следующего. Заводская — только если наследовать
        // не от кого (первый шаблон этой награды) И картинка портретная — заводская
        // раскладка подобрана пиксельным анализом ПОД портретные шаблоны (2480×3508),
        // на альбомной («Ayın şagirdi» и т.п.) её координаты — мусор за краем картинки
        // (CERTIFICATES_V2_TASK.md §3). Для альбома без источника — не пусто: без QR/номера
        // сертификат нельзя проверить ни для одной награды, поэтому хотя бы их подставляем
        // пропорционально; остальное (фраза, ФИО и т.д.) админ расставляет сам.
        const source = await this.findLayoutSource(data.awardCode, data.examTypeId ?? null);
        const fields = source
            ? scaleLayout(source.fields, { width: source.imageWidth, height: source.imageHeight }, { width, height })
            : isPortraitLike(width, height)
              ? defaultCertificateLayout()
              : defaultVerificationFields(width, height);

        const row = await pg
            .insertInto("certificate_templates")
            .values({
                award_code: data.awardCode,
                level_code: data.levelCode,
                level_scale_id: levelScaleId,
                exam_type_id: data.examTypeId ?? null,
                name: data.name,
                image_path: imagePath,
                image_width: width,
                image_height: height,
                // Не пустой массив: админ должен увидеть готовый сертификат сразу после
                // загрузки картинки и лишь подвинуть при необходимости.
                fields: JSON.stringify(fields),
            })
            .returningAll()
            .executeTakeFirstOrThrow();
        return toTemplate(row);
    }

    /** Раскладка source-шаблона, отмасштабированная под размеры target — для явного
     * копирования из редактора (кнопка "Köçür"), не сохраняет. */
    async layoutFrom(
        targetId: number,
        sourceId: number
    ): Promise<{ status: "ok"; fields: CertificateField[] } | { status: "not_found" } | { status: "empty_source" }> {
        const target = await this.findById(targetId);
        const source = await this.findById(sourceId);
        if (!target || !source) return { status: "not_found" };
        if (source.fields.length === 0) return { status: "empty_source" };
        return {
            status: "ok",
            fields: scaleLayout(
                source.fields,
                { width: source.imageWidth, height: source.imageHeight },
                { width: target.imageWidth, height: target.imageHeight }
            ),
        };
    }

    async updateFields(id: number, fields: CertificateField[], active?: boolean): Promise<CertificateTemplate | null> {
        const row = await pg
            .updateTable("certificate_templates")
            .set({
                fields: JSON.stringify(fields),
                ...(active !== undefined && { active }),
                updated_at: new Date(),
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();
        return row ? toTemplate(row) : null;
    }

    async replaceImage(id: number, buffer: Buffer): Promise<CertificateTemplate | null> {
        const { imagePath, width, height } = await this.saveImage(buffer);
        const current = await this.findById(id);
        // A size change makes the female variant invalid (layout is rescaled to the new main image),
        // so drop it; the admin has to upload a matching one again.
        const sizeChanged = !!current && (current.imageWidth !== width || current.imageHeight !== height);
        const row = await pg
            .updateTable("certificate_templates")
            .set({
                image_path: imagePath,
                image_width: width,
                image_height: height,
                ...(sizeChanged && { female_image_path: null }),
                updated_at: new Date(),
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();
        return row ? toTemplate(row) : null;
    }

    /**
     * Sets the female-variant background. Must have exactly the same pixel size as the main image
     * (after saveImage normalisation), otherwise FemaleImageSizeError. Returns null if the template
     * does not exist.
     */
    async replaceFemaleImage(id: number, buffer: Buffer): Promise<CertificateTemplate | null> {
        const template = await this.findById(id);
        if (!template) return null;

        const { imagePath, width, height } = await this.saveImage(buffer);
        if (width !== template.imageWidth || height !== template.imageHeight) {
            // saveImage names files by content hash, so the same file may already be in use elsewhere;
            // only remove it when nothing references it.
            await this.deleteFileIfUnreferenced(imagePath);
            throw new FemaleImageSizeError(template.imageWidth, template.imageHeight);
        }

        const row = await pg
            .updateTable("certificate_templates")
            .set({ female_image_path: imagePath, updated_at: new Date() })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();
        return row ? toTemplate(row) : null;
    }

    /**
     * Clears the female variant. The file stays on disk: issued_certificates.image_path may still
     * point at it (see saveImage).
     */
    async removeFemaleImage(id: number): Promise<CertificateTemplate | null> {
        const row = await pg
            .updateTable("certificate_templates")
            .set({ female_image_path: null, updated_at: new Date() })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();
        return row ? toTemplate(row) : null;
    }

    private async deleteFileIfUnreferenced(imagePath: string): Promise<void> {
        const [inTemplates, inIssued] = await Promise.all([
            pg
                .selectFrom("certificate_templates")
                .select("id")
                .where((eb) => eb.or([eb("image_path", "=", imagePath), eb("female_image_path", "=", imagePath)]))
                .limit(1)
                .executeTakeFirst(),
            pg.selectFrom("issued_certificates").select("id").where("image_path", "=", imagePath).limit(1).executeTakeFirst(),
        ]);
        if (inTemplates || inIssued) return;
        try {
            fs.unlinkSync(path.join(CERTIFICATES_DIR, path.basename(imagePath)));
        } catch {
            // already gone, nothing to clean up
        }
    }

    async deactivate(id: number): Promise<boolean> {
        const row = await pg
            .updateTable("certificate_templates")
            .set({ active: false, updated_at: new Date() })
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst();
        return !!row;
    }
}
