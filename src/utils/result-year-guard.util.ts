import { pg } from "../config/pg";
import { getCurrentAcademicYear } from "./academic-year.util";
import { azOrdinal } from "./az-format.util";

/**
 * Why results of `academicYear` can't be written now, or null when they can (owner's decision 17.12.2026, 050).
 * The grade of a result is the student's card grade, so results are written only in the current academic year and
 * only while the cards hold this year's grades: not another year, not a closed one, not before this year's grade
 * promotion (cards still hold last year's grades) and not after the promotion into the next year (June results
 * uploaded in July would get next year's grades).
 */
export async function resultYearBlockReason(academicYear: number): Promise<string | null> {
    const label = (y: number) => `${y}/${y + 1}`;
    const current = getCurrentAcademicYear();
    if (academicYear !== current) {
        return `Nəticələri yalnız cari ${label(current)} tədris ili üçün əlavə etmək və dəyişmək olar — ` +
            `bu imtahan ${label(academicYear)} tədris ilinə aiddir`;
    }
    const [closure, promotions] = await Promise.all([
        pg.selectFrom("academic_year_closures").select("academic_year").where("academic_year", "=", academicYear).executeTakeFirst(),
        pg.selectFrom("grade_promotion_logs").select("academic_year")
            .where("academic_year", "in", [academicYear, academicYear + 1]).where("status", "=", "completed").execute(),
    ]);
    if (closure) return `${label(academicYear)} tədris ili bağlanıb — nəticələri dəyişmək olmaz`;
    if (promotions.some((p) => Number(p.academic_year) === academicYear + 1)) {
        return `Şagirdlər artıq ${label(academicYear + 1)} tədris ilinə keçirilib — ${label(academicYear)} ilinin nəticələrini dəyişmək olmaz`;
    }
    if (!promotions.some((p) => Number(p.academic_year) === academicYear)) {
        return `Şagirdlərin sinifləri ${label(academicYear)} tədris ilinə hələ keçirilməyib — əvvəlcə sinifləri yüksəldin, sonra nəticələri yükləyin`;
    }
    return null;
}

/** Same check, as a 409 error for the write paths. */
export async function assertResultYearWritable(academicYear: number): Promise<void> {
    const reason = await resultYearBlockReason(academicYear);
    if (reason) {
        const err: any = new Error(reason);
        err.status = 409;
        throw err;
    }
}

/** "3-cü sinif" etc. for messages about a section that doesn't cover a grade. */
export function gradeLabel(grade: number): string {
    return `${azOrdinal(grade)} sinif`;
}
