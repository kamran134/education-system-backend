import { sql, ExpressionBuilder, Expression, Transaction } from "kysely";
import { pg } from "../config/pg";
import { DB } from "../types/db";
import { PaginationOptions, FilterOptionsPg, SortOptions, BulkOperationResult } from "../types/common.types";
import { RequestParser } from "../utils/request-parser.util";
import { escapeRegex } from "../utils/validation.util";
import { CODE_DIVISORS, UNKNOWN_TEACHER_SUFFIX } from "../utils/entity-codes.const";
import { getCurrentAcademicYear, parseMonthFilter } from "../utils/academic-year.util";
import { resultYearBlockReason, gradeLabel } from "../utils/result-year-guard.util";
import { resolveRatingYear } from "./ratingYear.service.pg";
import { resolveExamTypeId } from "./examType.service.pg";
import { deleteEntity, deleteEntities, assertCodeNotDeleted, refreshRatingsInBackground } from "./deletion.service.pg";
import { academicYearClosureServicePg } from "./academicYearClosure.service.pg";
import { rankMetric, denseRankByMetric, RankBasis } from "../utils/rank-metric.util";

export interface YearRatingRow {
    year: number;
    score: number | null;
    averageScore: number | null;
    place: number | null;
    districtPlace: number | null;
}

/** Current-year results of a student that count for a teacher other than his current one (result snapshot, 038). */
/** What a new card grade does to this year's results (StudentServicePg.gradeChangeImpact). */
export interface GradeChangeImpact {
    /** This year's results whose grade would follow the card; 0 when this year's results can't be changed. */
    resultCount: number;
    /** Live certificates issued on those results — their snapshot gets the new grade. */
    certificateCount: number;
    /** Set when the change is refused: a result's section doesn't cover the new grade. */
    error: string | null;
}

export interface OtherTeacherResults {
    teacherId: number | null;
    teacherCode: number | null;
    teacherName: string | null;
    count: number;
    points: number;
}

export interface EntitySummary {
    id: number;
    code: number;
    name: string;
}

export interface TeacherSummary {
    id: number;
    code: number;
    fullname: string;
}

export interface Student {
    id: number;
    code: number;
    fullname: string;
    grade: number | null;
    teacherId: number | null;
    schoolId: number | null;
    districtId: number | null;
    teacher: TeacherSummary | null;
    school: EntitySummary | null;
    district: EntitySummary | null;
    status: string | null;
    avatarUrl: string | null;
    /** 'm' | 'f' | null (null = unknown). Selects the certificate background variant. */
    gender: string | null;
    score: number | null;
    averageScore: number | null;
    place: number | null;
    districtPlace: number | null;
    filterPlace: number | null;
    /** Stored places of the yearly list (039, all within the grade); null on the monthly and single-record paths. */
    averagePlace: number | null;
    averageDistrictPlace: number | null;
    schoolPlace: number | null;
    averageSchoolPlace: number | null;
    participationCount: number;
    ratings: YearRatingRow[];
    /** Класс ученика в ЗАПРОШЕННОМ учебном году (см. student_grade_history). null = за тот год
     *  класс неизвестен. `grade` рядом остаётся живым классом из реестра — их нельзя путать. */
    yearGrade: number | null;
}

export interface StudentCreate {
    code: number;
    fullname: string;
    grade?: number | null;
    teacherId?: number | null;
    schoolId?: number | null;
    districtId?: number | null;
    status?: string;
    gender?: 'm' | 'f' | null;
}

export interface ExamSummary {
    id: number;
    name: string;
    date: Date;
}

export interface StudentResultSubjectScoreRow {
    subjectCode: string;
    nameAz: string;
    score: number;
    questionCount: number | null;
}

export interface StudentResultRow {
    id: number;
    examId: number | null;
    exam: ExamSummary | null;
    grade: number;
    // disciplines — массив по фактическому набору предметов результата (IMTAHAN_NOVLERI_TASK.md
    // §4/§6, шаг 2), заменяет пять захардкоженных полей az/math/lifeKnowledge/logic/english.
    // Читается из student_result_subject_scores, а не из легаси-колонок student_results.
    disciplines: StudentResultSubjectScoreRow[];
    maxQuestions: number | null;
    scorePercent: number | null;
    totalScore: number; score: number; level: string; status: string | null;
    participationScore: number; developmentScore: number | null;
    studentOfTheMonthScore: number | null; republicWideStudentOfTheMonthScore: number | null;
    /** Рейтинговый балл, набранный ЭТИМ результатом = сумма тех же четырёх слагаемых, из которых
     *  v_student_year_scores складывает годовой рейтинг. Не путать со `score`: та колонка в БД
     *  жёстко равна 1 у каждого результата (см. studentResult.service.pg.ts — «одно участие»),
     *  и именно её экспорт выводил как «Reytinq xalı», из-за чего в Excel везде стояла единица. */
    ratingScore: number;
    month: number; year: number;
    /** Учебный год результата — generated-колонка student_results.academic_year (сентябрь-декабрь
     *  → year, январь-июнь → year - 1, июль-август → null). Отдавать её обязательно: `year` — это
     *  КАЛЕНДАРНЫЙ год, и фронт, вычисляя учебный год из него сам, ошибался на весенних месяцах. */
    academicYear: number | null;
    // YENI_DUZELISLER_2026-09-17 п.6a: тип экзамена результата — раньше выбирался (sr.exam_type_id
    // через selectAll("sr")), но при маппинге выбрасывался. Нужен фронту, чтобы отделить результаты
    // "не основного" типа в отдельный свёрнутый блок профиля ученика (п.6).
    examTypeId: number | null;
    examTypeName: string | null;
    examTypeIsBase: boolean;
}

type StudentRow = {
    id: number; code: number; fullname: string;
    grade: number | null; teacher_id: number | null; school_id: number | null; district_id: number | null;
    status: string | null; avatar_url: string | null; gender: string | null;
};

/**
 * Postgres-версия StudentService. См. district/school/teacher.service.pg.ts для общих решений.
 *
 * Экспортированные в Mongo-версии хелперы deleteStudentsBySchoolId/BySchoolsIds/ByDistrictId
 * и buildExamFilter не перенесены — проверено (04.08.2026), нигде за пределами
 * student.service.ts не вызывались, мёртвый код. deleteStudentsByTeacherId/ByTeachersIds тоже
 * не перенесены — их звал только старый teacher.service.ts, а он уже заменён (каскад теперь
 * внутри teacher.service.pg.ts). getResultsByStudentId/deleteByStudentId (studentResult.service.ts,
 * ещё на Mongo) не задействуются — здесь свои, минимальные, через student_results напрямую:
 * полный перенос studentResult.service.ts — отдельная, более крупная задача вместе со stats.service.ts.
 */
export class StudentServicePg {
    async findById(id: number): Promise<Student | null> {
        const row = await pg.selectFrom("students").selectAll().where("id", "=", id).executeTakeFirst();
        if (!row) return null;
        return (await this.attachExtras([row]))[0];
    }

    async findByCode(code: number): Promise<Student | null> {
        const row = await pg.selectFrom("students").selectAll().where("code", "=", code).executeTakeFirst();
        if (!row) return null;
        return (await this.attachExtras([row]))[0];
    }

    async getResultsByStudentId(studentId: number): Promise<StudentResultRow[]> {
        const rows = await pg
            .selectFrom("student_results as sr")
            .leftJoin("exams as e", "e.id", "sr.exam_id")
            // YENI_DUZELISLER_2026-09-17 п.6a: тип экзамена нужен, чтобы фронт отделил результаты
            // "не основного" типа (см. StudentResultRow.examType*).
            .leftJoin("exam_types as et", "et.id", "sr.exam_type_id")
            .selectAll("sr")
            .select([
                "e.id as exam_id_full", "e.name as exam_name", "e.date as exam_date",
                "et.id as exam_type_id_full", "et.name_az as exam_type_name", "et.is_base as exam_type_is_base",
            ])
            .where("sr.student_id", "=", studentId)
            .orderBy("sr.year", "desc")
            .orderBy("sr.month", "desc")
            .execute();

        if (rows.length === 0) return [];

        // Баллы по предметам — из student_result_subject_scores (024_student_result_subject_scores.sql),
        // не из легаси-колонок sr.az/math/... (см. StudentResultRow.disciplines). §16: per-subject
        // maxQuestions больше не существует как отдельное понятие (exam_type_section_subjects.max_questions
        // снят 025d_question_counts_from_file.sql) — questionCount на строке баллов И ЕСТЬ число
        // вопросов по предмету в этой работе, JOIN на конфиг секции не нужен.
        const resultIds = rows.map((r) => r.id);

        const subjectScoreRows = await pg
            .selectFrom("student_result_subject_scores as srs")
            .innerJoin("subjects as s", "s.code", "srs.subject_code")
            .select(["srs.result_id", "srs.subject_code", "s.name_az", "srs.score", "srs.question_count"])
            .where("srs.result_id", "in", resultIds)
            .execute();

        return rows.map((r) => ({
            id: r.id, examId: r.exam_id,
            exam: r.exam_id_full ? { id: r.exam_id_full, name: r.exam_name!, date: r.exam_date! } : null,
            grade: r.grade,
            disciplines: subjectScoreRows
                .filter((s) => s.result_id === r.id)
                .map((s) => ({
                    subjectCode: s.subject_code,
                    nameAz: s.name_az,
                    score: s.score,
                    questionCount: s.question_count,
                })),
            maxQuestions: r.max_questions,
            scorePercent: r.score_percent,
            totalScore: r.total_score, score: r.score, level: r.level, status: r.status,
            participationScore: r.participation_score, developmentScore: r.development_score,
            studentOfTheMonthScore: r.student_of_the_month_score,
            republicWideStudentOfTheMonthScore: r.republic_wide_student_of_the_month_score,
            ratingScore: (r.participation_score ?? 0) + (r.development_score ?? 0)
                + (r.student_of_the_month_score ?? 0) + (r.republic_wide_student_of_the_month_score ?? 0),
            month: r.month, year: r.year, academicYear: r.academic_year,
            // YENI_DUZELISLER_2026-09-17 п.6a: результат без типа (старые строки до 023-й миграции)
            // считаем базовым, чтобы не пропасть из основной таблицы профиля ученика.
            examTypeId: r.exam_type_id_full, examTypeName: r.exam_type_name,
            examTypeIsBase: r.exam_type_is_base ?? true,
        }));
    }

    /** Резолвит teacher/school/district по коду ученика — арифметика вместо трёх последовательных Mongo find. */
    async assignTeacherToStudent(studentCode: number): Promise<{ teacherId: number | null; schoolId: number | null; districtId: number | null }> {
        const teacherCode = Math.floor(studentCode / CODE_DIVISORS.STUDENT_TO_TEACHER);
        const teacher = await pg.selectFrom("teachers").select(["id", "school_id", "district_id"]).where("code", "=", teacherCode).executeTakeFirst();
        if (!teacher) return { teacherId: null, schoolId: null, districtId: null };
        return { teacherId: teacher.id, schoolId: teacher.school_id, districtId: teacher.district_id };
    }

    async create(data: StudentCreate): Promise<Student> {
        await assertCodeNotDeleted("student", data.code);
        let { teacherId, schoolId, districtId } = data;
        if (teacherId === undefined) {
            const resolved = await this.assignTeacherToStudent(data.code);
            teacherId = resolved.teacherId ?? undefined;
            schoolId = schoolId ?? resolved.schoolId ?? undefined;
            districtId = districtId ?? resolved.districtId ?? undefined;
        }

        const row = await pg
            .insertInto("students")
            .values({
                code: data.code, fullname: data.fullname, grade: data.grade ?? null,
                teacher_id: teacherId ?? null, school_id: schoolId ?? null, district_id: districtId ?? null,
                status: data.status ?? null, gender: data.gender ?? null,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
        return (await this.attachExtras([row]))[0];
    }

    /**
     * `moveResults` — which results of the current academic year must count for the student's (new) teacher:
     *   "all"            the administrator says the code had simply been wrong;
     *   "unknownTeacher" the student leaves an "unknown teacher" (code ...99): only what he earned under such ones.
     * Without it the result snapshot (038) stays: a real move leaves the points where they were earned.
     * A changed code is logged in code_change_logs.
     */
    async update(
        id: number,
        data: Partial<StudentCreate>,
        options: { changedBy?: number | null; moveResults?: "all" | "unknownTeacher" } = {}
    ): Promise<Student> {
        if (data.code !== undefined) await assertCodeNotDeleted("student", data.code);

        const changedBy = options.changedBy ?? null;
        const academicYear = getCurrentAcademicYear();
        let moveResults = options.moveResults;
        if (moveResults === "all") {
            await academicYearClosureServicePg.assertYearNotClosed(academicYear);
        } else if (moveResults && (await academicYearClosureServicePg.getClosure(academicYear))) {
            moveResults = undefined; // nobody asked for it, so a closed year must not block the edit
        }

        const { row, moved, regraded } = await pg.transaction().execute(async (trx) => {
            const before = await trx.selectFrom("students").select(["code", "grade"]).where("id", "=", id).executeTakeFirst();
            const row = await this.updateRow(trx, id, data);
            // The grade of this year's results is the card grade (050): a corrected card grade rewrites them too.
            let regraded = 0;
            if (before && row.grade != null && before.grade !== row.grade) {
                const sync = await this.syncResultGrades(trx, id, row.grade, true);
                if (sync.error) {
                    const err: any = new Error(sync.error);
                    err.status = 409;
                    throw err;
                }
                regraded = sync.resultCount;
            }
            if (before && before.code !== row.code) {
                await trx.insertInto("code_change_logs").values({
                    entity_type: "student", entity_id: id, old_code: before.code, new_code: row.code, changed_by: changedBy,
                }).execute();
            }
            const moved = moveResults
                ? await this.moveResultsToCurrentTeacher(trx, id, academicYear, changedBy, moveResults === "unknownTeacher")
                : 0;
            return { row, moved, regraded };
        });
        if (moved > 0 || regraded > 0) refreshRatingsInBackground();
        return (await this.attachExtras([row]))[0];
    }

    /**
     * Rewrites the snapshot of the results that count for another teacher, journaling the old one (046).
     * The chain is the trigger's (038): student -> teacher -> teacher's school -> school's district.
     */
    private async moveResultsToCurrentTeacher(
        trx: Transaction<DB>, studentId: number, academicYear: number, changedBy: number | null, onlyUnknownTeacher: boolean
    ): Promise<number> {
        const { rows } = await sql<{ result_id: number }>`
            WITH target AS (
                SELECT sr.id AS result_id,
                       sr.teacher_id AS old_teacher_id, sr.school_id AS old_school_id, sr.district_id AS old_district_id,
                       t.id AS teacher_id, t.school_id, sc.district_id
                FROM student_results sr
                JOIN students_all s      ON s.id = sr.student_id
                JOIN teachers_all t      ON t.id = s.teacher_id
                LEFT JOIN schools_all sc ON sc.id = t.school_id
                WHERE sr.student_id = ${studentId}
                  AND sr.academic_year = ${academicYear}
                  AND sr.teacher_id IS DISTINCT FROM t.id
                  AND (NOT ${onlyUnknownTeacher}::boolean OR EXISTS (
                      SELECT 1 FROM teachers_all o
                      WHERE o.id = sr.teacher_id AND o.code % 100 = ${UNKNOWN_TEACHER_SUFFIX}::bigint
                  ))
                FOR UPDATE OF sr
            ), journal AS (
                INSERT INTO student_result_reattributions
                    (result_id, old_teacher_id, old_school_id, old_district_id, new_teacher_id, changed_by)
                SELECT result_id, old_teacher_id, old_school_id, old_district_id, teacher_id, ${changedBy}::bigint FROM target
            )
            UPDATE student_results sr
            SET teacher_id = target.teacher_id, school_id = target.school_id, district_id = target.district_id
            FROM target
            WHERE sr.id = target.result_id
            RETURNING target.result_id
        `.execute(trx);
        return rows.length;
    }

    /** What changing the card grade to `grade` would do to this year's results (the edit dialog warns with it). */
    async gradeChangeImpact(studentId: number, grade: number): Promise<GradeChangeImpact> {
        return await pg.transaction().execute((trx) => this.syncResultGrades(trx, studentId, grade, false));
    }

    /**
     * Results of the current academic year take the card grade `grade` (050). Nothing happens when this year's results
     * can't be written (closed, summer after the promotion etc., resultYearBlockReason): the card alone changes.
     * A result whose section doesn't cover the new grade can't follow it (its subjects belong to that section) —
     * reported as `error`, the caller refuses the change. With `apply`, also rewrites the grade in the snapshots of
     * certificates issued on those results (same serial and QR) and in this year's student_grade_history row.
     */
    private async syncResultGrades(trx: Transaction<DB>, studentId: number, grade: number, apply: boolean): Promise<GradeChangeImpact> {
        const academicYear = getCurrentAcademicYear();
        const none: GradeChangeImpact = { resultCount: 0, certificateCount: 0, error: null };
        if (await resultYearBlockReason(academicYear)) return none;

        const rows = await trx
            .selectFrom("student_results as sr")
            .leftJoin("exam_type_sections as ts", "ts.id", "sr.section_id")
            .select(["sr.id", "sr.grade", "ts.grade_from", "ts.grade_to", "ts.name_az"])
            .where("sr.student_id", "=", studentId)
            .where("sr.academic_year", "=", academicYear)
            .where("sr.grade", "<>", grade)
            .execute();
        const outside = rows.filter((r) => r.grade_from != null && r.grade_to != null && (grade < r.grade_from || grade > r.grade_to));
        if (outside.length > 0) {
            const sections = [...new Set(outside.map((r) => `«${r.name_az}»`))].join(", ");
            return {
                resultCount: rows.length,
                certificateCount: 0,
                error: `Şagirdin bu tədris ilində ${sections} bölməsi üzrə ${outside.length} nəticəsi var — ${gradeLabel(grade)} ` +
                    `bu bölməyə aid deyil. Sinfi dəyişmək üçün əvvəlcə həmin nəticələri silin.`,
            };
        }

        const ids = rows.map((r) => r.id);
        const certificateCount = ids.length === 0 ? 0 : Number((await trx
            .selectFrom("issued_certificates")
            .select(({ fn }) => fn.countAll().as("c"))
            .where("student_result_id", "in", ids)
            .where("revoked_at", "is", null)
            .executeTakeFirstOrThrow()).c);

        if (apply) {
            if (ids.length > 0) {
                await trx.updateTable("student_results").set({ grade }).where("id", "in", ids).execute();
                await sql`
                    UPDATE issued_certificates SET data = jsonb_set(data, '{grade}', to_jsonb(${grade}::int))
                    WHERE student_result_id IN (${sql.join(ids)})
                `.execute(trx);
            }
            await trx.updateTable("student_grade_history").set({ grade })
                .where("student_id", "=", studentId).where("academic_year", "=", academicYear).execute();
        }
        return { resultCount: ids.length, certificateCount, error: null };
    }

    /** See OtherTeacherResults; the edit dialog shows it so that a wrong code corrected earlier can still be fixed. */
    async getResultsOfOtherTeachers(studentId: number): Promise<OtherTeacherResults[]> {
        const { rows } = await sql<OtherTeacherResults>`
            SELECT sr.teacher_id AS "teacherId", t.code AS "teacherCode", t.fullname AS "teacherName",
                   count(*)::int AS count, coalesce(sum(p.points), 0)::float8 AS points
            FROM student_results sr
            JOIN students s ON s.id = sr.student_id
            CROSS JOIN LATERAL (
                SELECT coalesce(sr.participation_score, 0) + coalesce(sr.development_score, 0)
                     + coalesce(sr.student_of_the_month_score, 0)
                     + coalesce(sr.republic_wide_student_of_the_month_score, 0) AS points
            ) p
            LEFT JOIN teachers_all t ON t.id = sr.teacher_id
            WHERE sr.student_id = ${studentId}
              AND sr.academic_year = ${getCurrentAcademicYear()}
              AND sr.teacher_id IS DISTINCT FROM s.teacher_id
            GROUP BY sr.teacher_id, t.code, t.fullname
            ORDER BY t.code
        `.execute(pg);
        return rows;
    }

    private async updateRow(db: Transaction<DB>, id: number, data: Partial<StudentCreate>) {
        const row = await db
            .updateTable("students")
            .set({
                ...(data.code !== undefined && { code: data.code }),
                ...(data.fullname !== undefined && { fullname: data.fullname }),
                ...(data.grade !== undefined && { grade: data.grade }),
                ...(data.teacherId !== undefined && { teacher_id: data.teacherId }),
                ...(data.schoolId !== undefined && { school_id: data.schoolId }),
                ...(data.districtId !== undefined && { district_id: data.districtId }),
                ...(data.status !== undefined && { status: data.status }),
                ...(data.gender !== undefined && { gender: data.gender }),
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();

        if (!row) throw new Error("Student not found");
        return row;
    }

    /**
     * Применяет ФИО ученика после подтверждения заявки на модерацию (п.3 ТЗ 04.09.2026) —
     * сознательно НЕ через общий update(): туда не должно долетать ничего, кроме этого поля,
     * даже если approve() когда-нибудь передаст сюда более широкий объект.
     */
    async updateProfile(id: number, data: { fullname: string }): Promise<Student> {
        const row = await pg
            .updateTable("students")
            .set({ fullname: data.fullname })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst();

        if (!row) throw new Error("Student not found");
        return (await this.attachExtras([row]))[0];
    }

    /** Soft delete (SOFT_DELETE_TASK.md): hides the student, results and rating rows stay. One batch per student. */
    async delete(id: number, deletedBy: number | null = null): Promise<void> {
        await deleteEntity("student", id, deletedBy);
    }

    async deleteBulk(ids: number[], deletedBy: number | null = null): Promise<BulkOperationResult> {
        const deleted = await deleteEntities("student", ids, deletedBy);
        return { insertedCount: 0, modifiedCount: 0, deletedCount: deleted, errors: [] };
    }

    /** Поиск по имени (частями, через все слова) или по коду — см. buildFilter для точной семантики. */
    async search(searchString: string): Promise<Student[]> {
        let query = pg.selectFrom("students").selectAll();
        query = this.applyTextSearch(query, searchString.trim());
        const rows = await query.limit(50).execute();
        return await this.attachExtras(rows);
    }

    async getFilteredStudents(
        pagination: PaginationOptions,
        filters: FilterOptionsPg,
        sort: SortOptions
    ): Promise<{ data: Student[]; totalCount: number; filterPlaceBasis: RankBasis }> {
        // Месячный режим (п.10 ТЗ 04.09.2026, MONTHLY_RATINGS_TASK.md) — отдельная ветка, не
        // общий билдер с условными выражениями внутри: годовая ветка ниже должна остаться
        // нетронутой байт-в-байт. Год здесь пришёл явно вместе с месяцем — resolveRatingYear()
        // не зовётся вовсе, в отличие от годового пути ниже.
        const monthFilter = parseMonthFilter(filters.month);
        if (monthFilter) {
            return this.getFilteredStudentsByMonth(pagination, filters, sort, monthFilter);
        }

        const currentYear = filters.academicYear ?? getCurrentAcademicYear();
        const isCurrentYear = currentYear === getCurrentAcademicYear();
        // IMTAHAN_NOVLERI_TASK.md §4 шаг 3: student_year_ratings.exam_type_id обязателен с
        // 025_ratings_by_exam_type.sql (PK расширен до (student_id, year, exam_type_id)). Без
        // фильтра по типу в джойне ниже строка ученика задвоилась бы, как только у второго типа
        // экзамена появится рейтинг за тот же год. Без examTypeId в фильтрах — базовый тип,
        // существующий реестр/"İlin şagirdləri" (features/stats) продолжают видеть то же, что и
        // раньше; features/type-ratings передаёт выбранный тип явно.
        const examTypeId = await resolveExamTypeId(filters.examTypeId);

        // Год явных БАЛЛОВ (student_year_ratings), отдельный от currentYear (года КЛАССА, см.
        // yearGradeExpr ниже) — REYTINQ_ILI_TASK.md §5. Явный filters.academicYear (/stats)
        // побеждает резолвер и тут, и там, оба совпадают — резолвер вступает только когда год
        // не выбран (реестр учеников): тогда балл берётся за последний год, за который рейтинги
        // реально есть, а класс — за живой текущий (иначе повторили бы баг из
        // SINIF_TARIXCESI_TASK.md — класс "уезжал" бы в прошлый год вместе с баллом).
        const ratingYear = filters.academicYear ?? (await resolveRatingYear());

        // Класс ученика ЗА ВЫБРАННЫЙ ГОД — единственное выражение, используемое везде ниже без
        // вариаций (filterPlace, отбор по фильтру класса, сортировка, колонка в ответе).
        // Правило простое: ТЕКУЩИЙ год — это живой students.grade (реестр и есть истина, пока год
        // идёт: ученика могли завести или поправить ему класс вчера, а student_grade_history за
        // текущий год обновляется только на повышении). ПРОШЛЫЙ год — только история; живой класс
        // там — ровно то враньё задним числом, из-за которого заведена задача
        // (SINIF_TARIXCESI_TASK.md). Отсутствие строки в истории за прошлый год показываем как
        // "нет данных", а не как правдоподобное, но неверное число.
        const yearGradeExpr = isCurrentYear
            ? sql<number | null>`students.grade`
            : sql<number | null>`sgh.grade`;

        // filterPlace: dense rank by score within the current filter scope (region/district/school/
        // teacher/grade), excluding code/search — text search must not reshuffle rankings — partitioned
        // by grade, matching the old Mongo-version buildScorePlaceMap. A joined derived table instead of
        // a second JS ranking pass, same technique already used for participation_count below.
        const rankFilterOptions = { ...filters, code: undefined, search: undefined };
        const rank = rankMetric(sort.sortColumn, { score: "student_year_ratings.score", averageScore: "student_year_ratings.average_score" });
        const filterPlaceSubquery = this.applyRatedOnly(this.applyFilter(
            pg.selectFrom("students")
                // Балл — за ratingYear (не currentYear): "место в рамках фильтра" ранжирует
                // по баллу того года, что реально показан на карточке/в колонке, а не по баллу
                // текущего года, где может не быть ни одного результата.
                .leftJoin("student_year_ratings", (join) =>
                    join.onRef("student_year_ratings.student_id", "=", "students.id")
                        .on("student_year_ratings.year", "=", ratingYear)
                        .on("student_year_ratings.exam_type_id", "=", examTypeId)
                )
                .leftJoin("student_grade_history as sgh", (join) =>
                    join.onRef("sgh.student_id", "=", "students.id").on("sgh.academic_year", "=", currentYear)
                ),
            rankFilterOptions,
            yearGradeExpr
        ), filters, "student_year_ratings.score").select([
            "students.id as student_id",
            // "место в рамках фильтра" считается внутри того класса, который показан в строке
            // (year_grade), а не живого students.grade — иначе после повышения место "уезжает"
            // в чужой класс вместе со строкой.
            denseRankByMetric(rank.expr, sql`coalesce(${yearGradeExpr}, 0)`).as("filter_place"),
        ]);

        // participationCount — теперь просто COUNT по academic_year (generated column), без ручного $or по месяцам.
        let base = pg
            .selectFrom("students")
            // Балл — за ratingYear, класс (ниже, sgh) — за currentYear. Разные годы намеренно:
            // REYTINQ_ILI_TASK.md §5.
            .leftJoin("student_year_ratings", (join) =>
                join.onRef("student_year_ratings.student_id", "=", "students.id")
                    .on("student_year_ratings.year", "=", ratingYear)
                    .on("student_year_ratings.exam_type_id", "=", examTypeId)
            )
            .leftJoin("student_grade_history as sgh", (join) =>
                join.onRef("sgh.student_id", "=", "students.id").on("sgh.academic_year", "=", currentYear)
            )
            .leftJoin(
                pg.selectFrom("student_results")
                    .select(["student_id", ({ fn }) => fn.countAll().as("participation_count")])
                    .where("academic_year", "=", currentYear)
                    .groupBy("student_id")
                    .as("participation"),
                (join) => join.onRef("participation.student_id", "=", "students.id")
            )
            .leftJoin(filterPlaceSubquery.as("fp"), (join) => join.onRef("fp.student_id", "=", "students.id"))
            // Only for the "teacher"/"school"/"district" sort below — attachExtras() fetches the
            // actual teacher/school/district data separately, these joins aren't selected from.
            .leftJoin("teachers as t", "t.id", "students.teacher_id")
            .leftJoin("schools as sc", "sc.id", "students.school_id")
            .leftJoin("districts as d", "d.id", "students.district_id")
            .selectAll("students")
            .select([
                "student_year_ratings.score as current_score",
                "student_year_ratings.average_score as current_average_score",
                "student_year_ratings.place as current_place",
                "student_year_ratings.district_place as current_district_place",
                "student_year_ratings.average_place as current_average_place",
                "student_year_ratings.average_district_place as current_average_district_place",
                "student_year_ratings.school_place as current_school_place",
                "student_year_ratings.average_school_place as current_average_school_place",
                sql<number>`coalesce(participation.participation_count, 0)`.as("participation_count"),
                "fp.filter_place as filter_place",
                yearGradeExpr.as("year_grade"),
            ]);
        base = this.applyFilter(base, filters, yearGradeExpr);
        base = this.applyRatedOnly(base, filters, "student_year_ratings.score");

        // "teacher"/"school"/"district" are the literal sortColumn keys students-year-tab sends
        // (TableColumn.key there, e.g. teacher's field is 'teacher.fullname' but the sort key is
        // just 'teacher') — checked against the raw value, since mapSortColumn has no entries for them.
        const joinedNameSortColumns: Record<string, any> = {
            teacher: sql`t.fullname COLLATE az_ci`,
            school: sql`sc.name COLLATE az_ci`,
            district: sql`d.name COLLATE az_ci`,
        };
        const { column, needsRatingJoin } = this.mapSortColumn(sort.sortColumn);
        const azCollatedColumns: Record<string, any> = {
            fullname: sql`students.fullname COLLATE az_ci`,
        };
        const orderExpr = joinedNameSortColumns[sort.sortColumn] ?? (needsRatingJoin
            ? sql.ref(column)
            : azCollatedColumns[column] ?? sql.ref(`students.${column}`));
        const dirSql = sort.sortDirection === "asc" ? sql`ASC` : sql`DESC`;
        // NULLS LAST явно: ученики без строки в student_year_ratings (LEFT JOIN) иначе всплывают
        // в начало при DESC — Postgres по умолчанию сортирует NULL как "больше всех" значений.
        const query = base.orderBy(sql`${orderExpr} ${dirSql} NULLS LAST`).limit(pagination.size).offset(pagination.skip);

        const [rows, countRow] = await Promise.all([
            query.execute(),
            this.applyRatedOnly(this.applyFilter(
                // Join нужен только затем, чтобы applyFilter мог фильтровать по тому же
                // "классу за год" (grades), что и основной запрос — иначе count разойдётся с
                // фактическим числом строк на странице.
                pg.selectFrom("students")
                    .leftJoin("student_grade_history as sgh", (join) =>
                        join.onRef("sgh.student_id", "=", "students.id").on("sgh.academic_year", "=", currentYear)
                    )
                    // Read only by the ratedOnly condition. The join is on the full PK, so at most
                    // one row per student and the count without the flag is unchanged.
                    .leftJoin("student_year_ratings", (join) =>
                        join.onRef("student_year_ratings.student_id", "=", "students.id")
                            .on("student_year_ratings.year", "=", ratingYear)
                            .on("student_year_ratings.exam_type_id", "=", examTypeId)
                    ),
                filters,
                yearGradeExpr
            ), filters, "student_year_ratings.score")
                .select(({ fn }) => [fn.countAll().as("count")])
                .executeTakeFirstOrThrow(),
        ]);

        const data = await this.attachExtras(rows);
        return { data, totalCount: Number(countRow.count), filterPlaceBasis: rank.basis };
    }

    /**
     * Месячный срез «İlin şagirdləri» — параллель getFilteredStudents, но читает
     * v_student_month_scores/v_student_month_places по (student_id, year, month) вместо
     * student_year_ratings по ratingYear. Класс — исторический из v_student_month_scores.grade
     * (уже посчитан в самой вьюхе из student_results, см. 021_monthly_rating_views.sql), а не
     * через yearGradeExpr/student_grade_history: массовое повышение классов не должно задним
     * числом менять уже посчитанный месяц. averageScore — всегда null, колонки среднего балла
     * за месяц не существует (см. шапку миграции) — 0 фронт нарисовал бы как настоящий ноль.
     */
    private async getFilteredStudentsByMonth(
        pagination: PaginationOptions,
        filters: FilterOptionsPg,
        sort: SortOptions,
        monthFilter: { year: number; month: number }
    ): Promise<{ data: Student[]; totalCount: number; filterPlaceBasis: RankBasis }> {
        // Класс ученика ЗА ЭТОТ МЕСЯЦ — единственное выражение для фильтра/сортировки/ответа, как
        // yearGradeExpr в годовой ветке.
        const monthGradeExpr = sql<number | null>`sms.grade`;

        // filterPlace: dense rank by score within the current filter scope, excluding code/search —
        // same reasoning as in getFilteredStudents, partitioned by the month's grade.
        const rankFilterOptions = { ...filters, code: undefined, search: undefined };
        const rank = rankMetric(sort.sortColumn, { score: "sms.score" });
        const filterPlaceSubquery = this.applyRatedOnly(this.applyFilter(
            pg.selectFrom("students")
                .leftJoin("v_student_month_scores as sms", (join) =>
                    join.onRef("sms.student_id", "=", "students.id").on("sms.year", "=", monthFilter.year).on("sms.month", "=", monthFilter.month)
                ),
            rankFilterOptions,
            monthGradeExpr
        ), filters, "sms.score").select([
            "students.id as student_id",
            denseRankByMetric(rank.expr, sql`coalesce(${monthGradeExpr}, 0)`).as("filter_place"),
        ]);

        let base = pg
            .selectFrom("students")
            .leftJoin("v_student_month_scores as sms", (join) =>
                join.onRef("sms.student_id", "=", "students.id").on("sms.year", "=", monthFilter.year).on("sms.month", "=", monthFilter.month)
            )
            .leftJoin("v_student_month_places as smp", (join) =>
                join.onRef("smp.student_id", "=", "students.id").on("smp.year", "=", monthFilter.year).on("smp.month", "=", monthFilter.month)
            )
            .leftJoin(filterPlaceSubquery.as("fp"), (join) => join.onRef("fp.student_id", "=", "students.id"))
            // Only for the "teacher"/"school"/"district" sort below — same as in getFilteredStudents.
            .leftJoin("teachers as t", "t.id", "students.teacher_id")
            .leftJoin("schools as sc", "sc.id", "students.school_id")
            .leftJoin("districts as d", "d.id", "students.district_id")
            .selectAll("students")
            .select([
                "sms.score as current_score",
                "smp.place as current_place",
                "smp.district_place as current_district_place",
                sql<number>`coalesce(sms.participation_count, 0)`.as("participation_count"),
                "fp.filter_place as filter_place",
                sql<number | null>`sms.grade`.as("year_grade"),
            ]);
        base = this.applyFilter(base, filters, monthGradeExpr);
        base = this.applyRatedOnly(base, filters, "sms.score");

        const joinedNameSortColumns: Record<string, any> = {
            teacher: sql`t.fullname COLLATE az_ci`,
            school: sql`sc.name COLLATE az_ci`,
            district: sql`d.name COLLATE az_ci`,
        };
        const { column, needsRatingJoin } = this.mapSortColumnMonth(sort.sortColumn);
        const azCollatedColumns: Record<string, any> = {
            fullname: sql`students.fullname COLLATE az_ci`,
        };
        const orderExpr = joinedNameSortColumns[sort.sortColumn] ?? (needsRatingJoin
            ? sql.ref(column)
            : azCollatedColumns[column] ?? sql.ref(`students.${column}`));
        const dirSql = sort.sortDirection === "asc" ? sql`ASC` : sql`DESC`;
        // NULLS LAST: ученики без результата в этом месяце иначе всплывают в начало при DESC.
        const query = base.orderBy(sql`${orderExpr} ${dirSql} NULLS LAST`).limit(pagination.size).offset(pagination.skip);

        const [rows, countRow] = await Promise.all([
            query.execute(),
            this.applyRatedOnly(this.applyFilter(
                // Join нужен только затем, чтобы applyFilter мог фильтровать по тому же "классу за
                // месяц" (grades), что и основной запрос — иначе count разойдётся с фактическим
                // числом строк на странице.
                pg.selectFrom("students")
                    .leftJoin("v_student_month_scores as sms", (join) =>
                        join.onRef("sms.student_id", "=", "students.id").on("sms.year", "=", monthFilter.year).on("sms.month", "=", monthFilter.month)
                    ),
                filters,
                monthGradeExpr
            ), filters, "sms.score")
                .select(({ fn }) => [fn.countAll().as("count")])
                .executeTakeFirstOrThrow(),
        ]);

        const data = await this.attachExtras(rows);
        return { data, totalCount: Number(countRow.count), filterPlaceBasis: rank.basis };
    }

    /**
     * Реальная функция (school_id/teacher_id/district_id ученика все nullable и в Postgres).
     */
    async repairStudentAssignments(): Promise<{
        repairedStudents: number[];
        failedStudents: Array<{ code: number; reason: string }>;
        missedDistricts: number[];
        missedSchools: number[];
        missedTeachers: number[];
    }> {
        const students = await pg.selectFrom("students").selectAll()
            .where(({ eb, or }) => or([eb("teacher_id", "is", null), eb("school_id", "is", null), eb("district_id", "is", null)]))
            .execute();

        const repairedStudents: number[] = [];
        const failedStudents: Array<{ code: number; reason: string }> = [];
        const missedDistricts: number[] = [];
        const missedSchools: number[] = [];
        const missedTeachers: number[] = [];

        const [allTeachers, allSchools, allDistricts] = await Promise.all([
            pg.selectFrom("teachers").select(["id", "code"]).execute(),
            pg.selectFrom("schools").select(["id", "code"]).execute(),
            pg.selectFrom("districts").select(["id", "code"]).execute(),
        ]);
        const teacherByCode = new Map(allTeachers.map((t) => [t.code, t.id]));
        const schoolByCode = new Map(allSchools.map((s) => [s.code, s.id]));
        const districtByCode = new Map(allDistricts.map((d) => [d.code, d.id]));

        for (const student of students) {
            try {
                const teacherCode = Math.floor(student.code / CODE_DIVISORS.STUDENT_TO_TEACHER);
                const schoolCode = Math.floor(student.code / CODE_DIVISORS.STUDENT_TO_SCHOOL);
                const districtCode = Math.floor(student.code / CODE_DIVISORS.STUDENT_TO_DISTRICT);
                const patch: { teacher_id?: number; school_id?: number; district_id?: number } = {};

                if (student.teacher_id === null) {
                    const id = teacherByCode.get(teacherCode);
                    if (id !== undefined) patch.teacher_id = id; else missedTeachers.push(student.code);
                }
                if (student.school_id === null) {
                    const id = schoolByCode.get(schoolCode);
                    if (id !== undefined) patch.school_id = id; else missedSchools.push(student.code);
                }
                if (student.district_id === null) {
                    const id = districtByCode.get(districtCode);
                    if (id !== undefined) patch.district_id = id; else missedDistricts.push(student.code);
                }

                if (Object.keys(patch).length > 0) {
                    await pg.updateTable("students").set(patch).where("id", "=", student.id).execute();
                    repairedStudents.push(student.code);
                }
            } catch (error) {
                failedStudents.push({ code: student.code, reason: error instanceof Error ? error.message : "Unknown" });
            }
        }

        return { repairedStudents, failedStudents, missedDistricts, missedSchools, missedTeachers };
    }

    /** Одноразовый импорт исторических данных 2024 года — см. LEGACY_IMPORT_PLAN.md. */
    async importLegacyStudents(records: any[]): Promise<{ inserted: number; updated: number; skipped: number; errors: number; details: { skippedCodes: number[]; errorMessages: string[] } }> {
        const LEGACY_YEAR = 2024;
        // IMTAHAN_NOVLERI_TASK.md §4 шаг 3: exam_type_id обязателен в student_year_ratings с
        // 025_ratings_by_exam_type.sql. Легаси-импорт 2024 года логически принадлежит базовому
        // типу — единственному, существовавшему на момент этих данных.
        const baseExamTypeId = await resolveExamTypeId();
        let inserted = 0, updated = 0, skipped = 0, errors = 0;
        const skippedCodes: number[] = [];
        const errorMessages: string[] = [];

        for (const record of records) {
            try {
                const code = Number(record.code);
                if (!code || isNaN(code)) {
                    errors++;
                    errorMessages.push(`Record skipped: missing or invalid code (${JSON.stringify(record.code)})`);
                    continue;
                }

                const existing = await pg.selectFrom("students").select("id").where("code", "=", code).executeTakeFirst();
                if (existing) {
                    const has2024 = await pg.selectFrom("student_year_ratings").select("year").where("student_id", "=", existing.id).where("year", "=", LEGACY_YEAR).executeTakeFirst();
                    if (has2024) {
                        skipped++;
                        skippedCodes.push(code);
                        continue;
                    }
                    const score = typeof record.score === "number" ? record.score : 0;
                    const averageScore = typeof record.averageScore === "number" ? record.averageScore : 0;
                    await pg.insertInto("student_year_ratings").values({ student_id: existing.id, year: LEGACY_YEAR, exam_type_id: baseExamTypeId, score, average_score: averageScore, place: null, district_place: null }).execute();
                    updated++;
                    continue;
                }

                const districtCode = Math.floor(code / CODE_DIVISORS.STUDENT_TO_DISTRICT);
                const schoolCode = Math.floor(code / CODE_DIVISORS.STUDENT_TO_SCHOOL);
                const teacherCode = Math.floor(code / CODE_DIVISORS.STUDENT_TO_TEACHER);

                const [districtRow, schoolRow, teacherRow] = await Promise.all([
                    pg.selectFrom("districts").select("id").where("code", "=", districtCode).executeTakeFirst(),
                    pg.selectFrom("schools").select("id").where("code", "=", schoolCode).executeTakeFirst(),
                    pg.selectFrom("teachers").select("id").where("code", "=", teacherCode).executeTakeFirst(),
                ]);

                const score = typeof record.score === "number" ? record.score : 0;
                const averageScore = typeof record.averageScore === "number" ? record.averageScore : 0;

                const fullname = [record.lastName, record.firstName, record.middleName].filter(Boolean).join(" ") || String(code);

                const created = await pg
                    .insertInto("students")
                    .values({
                        code, fullname,
                        grade: typeof record.grade === "number" ? record.grade : null,
                        district_id: districtRow?.id ?? null, school_id: schoolRow?.id ?? null, teacher_id: teacherRow?.id ?? null,
                    })
                    .returning("id")
                    .executeTakeFirstOrThrow();
                await pg.insertInto("student_year_ratings").values({ student_id: created.id, year: LEGACY_YEAR, exam_type_id: baseExamTypeId, score, average_score: averageScore, place: null, district_place: null }).execute();
                inserted++;
            } catch (err: any) {
                errors++;
                errorMessages.push(`Student code ${record.code}: ${err.message}`);
            }
        }

        return { inserted, updated, skipped, errors, details: { skippedCodes, errorMessages } };
    }

    private applyTextSearch<Q extends { where: any }>(query: Q, searchTrim: string): Q {
        if (/^\d+$/.test(searchTrim)) {
            const code = parseInt(searchTrim, 10);
            const { start, end } = RequestParser.parseCodeRange(code, 10);
            return query.where("code" as any, ">=", parseInt(start)).where("code" as any, "<=", parseInt(end));
        }

        const terms = searchTrim.split(/\s+/).map(escapeRegex);
        let q = query;
        for (const term of terms) {
            q = q.where((eb: ExpressionBuilder<DB, "students">) => eb("fullname", "ilike", `%${term}%`)) as Q;
        }
        return q;
    }

    // ratedOnly (/stats, DUZELISLER_2026-10-29 G1): keep only students with score > 0 in the shown
    // year/month (scoreRef). Without the flag the query is returned unchanged.
    private applyRatedOnly<Q extends { where: any }>(query: Q, filters: FilterOptionsPg, scoreRef: string): Q {
        return filters.ratedOnly ? query.where(scoreRef as any, ">", 0) : query;
    }

    // gradeExpr — выражение "класс ученика за выбранный год" (см. getFilteredStudents:
    // yearGradeExpr). Все три места, откуда сейчас зовётся applyFilter, добавляют join на
    // student_grade_history и передают его явно; дефолт на живой students.grade — только
    // подстраховка на случай нового вызова без join (сегодня такого нет).
    private applyFilter<Q extends { where: any }>(query: Q, filters: FilterOptionsPg, gradeExpr: Expression<number | null> = sql.ref("students.grade")): Q {
        let q = query;
        // Приоритет как в Mongo-версии: teacherIds > schoolIds > districtIds — только самый специфичный.
        if (filters.teacherIds && filters.teacherIds.length > 0) {
            q = q.where("students.teacher_id" as any, "in", filters.teacherIds);
        } else if (filters.schoolIds && filters.schoolIds.length > 0) {
            q = q.where("students.school_id" as any, "in", filters.schoolIds);
        } else if (filters.districtIds && filters.districtIds.length > 0) {
            q = q.where("students.district_id" as any, "in", filters.districtIds);
        }

        if (filters.grades && filters.grades.length > 0) {
            // Фильтр — по классу ЗА ВЫБРАННЫЙ ГОД (gradeExpr), не по живому students.grade.
            // Побочный эффект, задуманный: при выборе прошлого года + фильтра по классу ученики,
            // у которых класс за тот год неизвестен (нет строки в student_grade_history),
            // из выдачи выпадают — показать их в произвольном классе было бы хуже.
            q = q.where(gradeExpr, "in", filters.grades);
        }

        if (filters.code) {
            const { start, end } = RequestParser.parseCodeRange(filters.code, 10);
            q = q.where("students.code" as any, ">=", parseInt(start)).where("students.code" as any, "<=", parseInt(end));
        }

        if (filters.search) {
            const searchTrim = filters.search.trim();
            if (/^\d+$/.test(searchTrim)) {
                const code = parseInt(searchTrim, 10);
                const { start, end } = RequestParser.parseCodeRange(code, 10);
                q = q.where("students.code" as any, ">=", parseInt(start)).where("students.code" as any, "<=", parseInt(end));
            } else {
                const terms = searchTrim.split(/\s+/).map(escapeRegex);
                for (const term of terms) {
                    q = q.where((eb: any) => eb("students.fullname", "ilike", `%${term}%`)) as Q;
                }
            }
        }

        return q;
    }

    private mapSortColumn(column: string): { column: string; needsRatingJoin: boolean } {
        if (column === "score") return { column: "current_score", needsRatingJoin: true };
        if (column === "averageScore") return { column: "current_average_score", needsRatingJoin: true };
        if (column === "place") return { column: "current_place", needsRatingJoin: true };
        if (column === "districtPlace") return { column: "current_district_place", needsRatingJoin: true };
        if (column === "averagePlace") return { column: "current_average_place", needsRatingJoin: true };
        if (column === "averageDistrictPlace") return { column: "current_average_district_place", needsRatingJoin: true };
        if (column === "schoolPlace") return { column: "current_school_place", needsRatingJoin: true };
        if (column === "averageSchoolPlace") return { column: "current_average_school_place", needsRatingJoin: true };
        // participation_count is a bare SELECT alias (coalesce(participation.participation_count, 0)),
        // not a students table column — needs the same unprefixed sql.ref as current_score/current_place.
        if (column === "participationCount") return { column: "participation_count", needsRatingJoin: true };
        // Same for filter_place — a DENSE_RANK() window function result joined in from a derived table.
        if (column === "filterPlace") return { column: "filter_place", needsRatingJoin: true };
        // grade — сортировка по классу ЗА ВЫБРАННЫЙ ГОД (year_grade, алиас select-а в base), а не
        // по живому students.grade: иначе после повышения сортировка расходится с показанным столбцом.
        if (column === "grade") return { column: "year_grade", needsRatingJoin: true };
        const map: Record<string, string> = {
            code: "code", fullname: "fullname",
            status: "status",
        };
        return { column: map[column] ?? "fullname", needsRatingJoin: false };
    }

    /**
     * Как mapSortColumn, но для месячного среза (getFilteredStudentsByMonth): averageScore не
     * существует в месячном срезе — сортировка по нему подменяется на score (требование 4
     * MONTHLY_RATINGS_TASK.md), а не роняет запрос и не молчит, указывая на несуществующую колонку.
     */
    private mapSortColumnMonth(column: string): { column: string; needsRatingJoin: boolean } {
        if (column === "score") return { column: "current_score", needsRatingJoin: true };
        if (column === "averageScore") return { column: "current_score", needsRatingJoin: true };
        if (column === "place") return { column: "current_place", needsRatingJoin: true };
        if (column === "districtPlace") return { column: "current_district_place", needsRatingJoin: true };
        if (column === "participationCount") return { column: "participation_count", needsRatingJoin: true };
        if (column === "filterPlace") return { column: "filter_place", needsRatingJoin: true };
        if (column === "grade") return { column: "year_grade", needsRatingJoin: true };
        const map: Record<string, string> = {
            code: "code", fullname: "fullname",
            status: "status",
        };
        return { column: map[column] ?? "fullname", needsRatingJoin: false };
    }

    private async attachExtras(rows: (StudentRow & Partial<{ current_score: number | null; current_average_score: number | null; current_place: number | null; current_district_place: number | null; current_average_place: number | null; current_average_district_place: number | null; current_school_place: number | null; current_average_school_place: number | null; participation_count: number; filter_place: number | null; year_grade: number | null }>)[]): Promise<Student[]> {
        if (rows.length === 0) return [];
        const studentIds = rows.map((r) => r.id);
        const teacherIds = [...new Set(rows.map((r) => r.teacher_id).filter((id): id is number => id !== null))];
        const schoolIds = [...new Set(rows.map((r) => r.school_id).filter((id): id is number => id !== null))];
        const districtIds = [...new Set(rows.map((r) => r.district_id).filter((id): id is number => id !== null))];
        const currentYear = getCurrentAcademicYear();
        // Только для одиночных путей (getById/findByCode/search, см. комментарий ниже) — там
        // строки приходят без current_score из SQL, и "current" нужно искать по резолверу, а не
        // по currentYear (REYTINQ_ILI_TASK.md §5). Для списочного пути (getFilteredStudents)
        // это не читается вовсе: row.current_score уже посчитан там правильно (за ratingYear
        // с учётом filters.academicYear) и имеет приоритет в маппинге ниже.
        const ratingYear = await resolveRatingYear();

        const needsRatingsQuery = rows.some((r) => r.current_score === undefined);
        const needsParticipationQuery = rows.some((r) => r.participation_count === undefined);
        // year_grade приходит уже посчитанным из getFilteredStudents (см. yearGradeExpr там).
        // Одиночные пути (getById/findByCode/search) года не выбирают — для них "запрошенный год"
        // это всегда текущий, а класс за текущий год по тому же правилу равен живому row.grade.
        // Запрос к student_grade_history тут поэтому не нужен: единственный потребитель
        // прошлогоднего класса — /stats, а он всегда идёт через getFilteredStudents.
        //
        // Именно поэтому create()/update()/importLegacyStudents() историю НЕ пишут (это осознанно,
        // а не забытый случай): пока год текущий, истина — живой students.grade, а в историю
        // ученик попадёт снимком уходящего года на ближайшем повышении классов
        // (GradePromotionServicePg — единственное место, где класс меняется массово).

        // IMTAHAN_NOVLERI_TASK.md §14 «попутно найденный дефект»: после 025 PK стал
        // (student_id, year, exam_type_id) — без фильтра по типу сущность с результатами двух
        // типов за один год отдала бы две строки, и история в профиле показала бы год дважды.
        // По решению заказчика (§14) профили видят только базовый тип.
        const profileHistoryExamTypeId = await resolveExamTypeId();
        const [ratingsRows, teacherRows, schoolRows, districtRows, participationRows] = await Promise.all([
            pg.selectFrom("student_year_ratings").select(["student_id", "year", "score", "average_score", "place", "district_place"]).where("student_id", "in", studentIds).where("exam_type_id", "=", profileHistoryExamTypeId).orderBy("year").execute(),
            teacherIds.length > 0 ? pg.selectFrom("teachers").select(["id", "code", "fullname"]).where("id", "in", teacherIds).execute() : [],
            schoolIds.length > 0 ? pg.selectFrom("schools").select(["id", "code", "name"]).where("id", "in", schoolIds).execute() : [],
            districtIds.length > 0 ? pg.selectFrom("districts").select(["id", "code", "name"]).where("id", "in", districtIds).execute() : [],
            needsParticipationQuery
                ? pg.selectFrom("student_results").select(["student_id", ({ fn }) => fn.countAll().as("c")]).where("academic_year", "=", currentYear).where("student_id", "in", studentIds).groupBy("student_id").execute()
                : [],
        ]);

        const ratingsByStudent = new Map<number, YearRatingRow[]>();
        for (const r of ratingsRows) {
            if (!ratingsByStudent.has(r.student_id)) ratingsByStudent.set(r.student_id, []);
            ratingsByStudent.get(r.student_id)!.push({ year: r.year, score: r.score, averageScore: r.average_score, place: r.place, districtPlace: r.district_place });
        }
        const teacherById = new Map(teacherRows.map((t) => [t.id, t]));
        const schoolById = new Map(schoolRows.map((s) => [s.id, s]));
        const districtById = new Map(districtRows.map((d) => [d.id, d]));
        const participationById = new Map(participationRows.map((p: any) => [p.student_id, Number(p.c)]));

        return rows.map((row) => {
            const ratings = ratingsByStudent.get(row.id) ?? [];
            // row.current_score !== undefined = строку отдал СПИСОЧНЫЙ путь (getFilteredStudents):
            // там рейтинг уже приджойнен за нужный год, и null означает «за этот год рейтинга нет» —
            // это значимое значение, а не отсутствие данных. Подменять его строкой из ratings[]
            // нельзя: ratingYear здесь считает резолвер (последний год с рейтингами), и на /stats
            // с выбранным 2026/2027 вместо честных нулей показывались прошлогодние баллы, причём
            // сортировка при этом шла по настоящим NULL — то есть список ещё и был в случайном
            // порядке. `??` этого не ловил: он не отличает null от undefined.
            const hasJoinedRating = row.current_score !== undefined;
            const current = hasJoinedRating ? undefined : ratings.find((r) => r.year === ratingYear);
            const teacher = row.teacher_id !== null ? teacherById.get(row.teacher_id) : undefined;
            const school = row.school_id !== null ? schoolById.get(row.school_id) : undefined;
            const district = row.district_id !== null ? districtById.get(row.district_id) : undefined;
            const yearGrade = row.year_grade !== undefined ? row.year_grade : row.grade;

            return {
                id: row.id, code: row.code, fullname: row.fullname,
                grade: row.grade, teacherId: row.teacher_id, schoolId: row.school_id, districtId: row.district_id,
                teacher: teacher ? { id: teacher.id, code: teacher.code, fullname: teacher.fullname } : null,
                school: school ? { id: school.id, code: school.code, name: school.name } : null,
                district: district ? { id: district.id, code: district.code, name: district.name } : null,
                status: row.status, avatarUrl: row.avatar_url, gender: row.gender,
                score: (hasJoinedRating ? row.current_score : current?.score) ?? null,
                averageScore: (hasJoinedRating ? row.current_average_score : current?.averageScore) ?? null,
                place: (hasJoinedRating ? row.current_place : current?.place) ?? null,
                districtPlace: (hasJoinedRating ? row.current_district_place : current?.districtPlace) ?? null,
                filterPlace: row.filter_place ?? null,
                averagePlace: row.current_average_place ?? null,
                averageDistrictPlace: row.current_average_district_place ?? null,
                schoolPlace: row.current_school_place ?? null,
                averageSchoolPlace: row.current_average_school_place ?? null,
                participationCount: (row.participation_count ?? participationById.get(row.id)) ?? 0,
                ratings,
                yearGrade: yearGrade ?? null,
            };
        });
    }
}

export const studentServicePg = new StudentServicePg();
