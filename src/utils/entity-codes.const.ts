/**
 * Entity code system constants.
 *
 * Hierarchy: Student (10 digits) ← Teacher (7) ← School (5) ← District (3)
 *
 * Example: student code 1501880015
 *   → teacher  : 1501880015 / 1_000         = 1501880  (7 digits)
 *   → school   : 1501880015 / 100_000       = 15018    (5 digits)
 *   → district : 1501880015 / 10_000_000    = 150      (3 digits)
 */

/** Number of digits in each entity's code. */
export const CODE_LENGTHS = {
    DISTRICT: 3,
    SCHOOL:   5,
    TEACHER:  7,
    STUDENT:  10,
    EXAM:     3,
} as const;

/** Divisors for extracting a parent entity code from a child code. */
export const CODE_DIVISORS = {
    STUDENT_TO_TEACHER:   1_000,
    STUDENT_TO_SCHOOL:    100_000,
    STUDENT_TO_DISTRICT:  10_000_000,
    TEACHER_TO_SCHOOL:    100,
    TEACHER_TO_DISTRICT:  10_000,
    SCHOOL_TO_DISTRICT:   100,
} as const;

/** Inclusive numeric boundaries for entity code ranges. */
export const CODE_RANGES = {
    STUDENT_MIN: 1_000_000_000,
    STUDENT_MAX: 9_999_999_999,
    SCHOOL_MIN:  10_000,
} as const;

/**
 * A teacher code ending in 99 is not a person but "teacher unknown yet": students are registered under it until their
 * real teacher is found (customer's rule, 10.12.2026). Suffixes 77 and 88 look alike, but their meaning is not confirmed.
 */
export const UNKNOWN_TEACHER_SUFFIX = 99;

export function isUnknownTeacherCode(teacherCode: number): boolean {
    return teacherCode % CODE_DIVISORS.TEACHER_TO_SCHOOL === UNKNOWN_TEACHER_SUFFIX;
}

/**
 * Re-embeds a child code under a new parent code, preserving the child's own suffix digits.
 * E.g. rebaseCode(1501880015, 1501881, CODE_DIVISORS.STUDENT_TO_TEACHER) → 1501881015
 * (teacher part swapped from 1501880 to 1501881, student's own "015" suffix untouched).
 * Used for the PHASE3 п.4 code cascade (teacher/school code edits propagate to descendants).
 */
export function rebaseCode(oldChildCode: number, newParentCode: number, divisor: number): number {
    return newParentCode * divisor + (oldChildCode % divisor);
}
