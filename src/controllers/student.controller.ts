import { Request, Response } from "express";
import { StudentUseCase } from "../usecases/student.usecase";
import { StudentServicePg } from "../services/student.service.pg";
import { RequestParser } from "../utils/request-parser.util";
import { ResponseHandler } from "../utils/response-handler.util";
import { pg } from "../config/pg";
import { saveEntityAvatarPg, removeEntityAvatarPg, canManageStudentAvatar, canRequestStudentProfileChange, isAdminLike } from "../utils/avatar.util";
import { districtIdsOfRegion, narrowToScope } from "../utils/region-scope.util";
import { canViewEntity } from "../utils/hierarchy-access.util";
import { profileChangeRequestServicePg } from "../services/profileChangeRequest.service.pg";
import fs from 'fs';
import path from 'path';
import { smartCrop } from '../utils/smart-crop.util';

export class StudentController {
    private studentUseCase: StudentUseCase;

    constructor() {
        this.studentUseCase = new StudentUseCase(new StudentServicePg());
    }

    async getStudents(req: Request, res: Response): Promise<void> {
        try {
            const pagination = RequestParser.parsePagination(req);
            const filters = RequestParser.parseFilterOptionsPg(req);
            const sort = RequestParser.parseSorting(req, 'averageScore', 'desc');

            // Role-based filtering
            if (req.user?.role === 'districtRepresenter' && req.user.districtId) {
                filters.districtIds = narrowToScope(filters.districtIds, [parseInt(req.user.districtId, 10)]);
            } else if (req.user?.role === 'schoolDirector' && req.user.schoolId) {
                filters.schoolIds = narrowToScope(filters.schoolIds, [parseInt(req.user.schoolId, 10)]);
            } else if (req.user?.role === 'teacher' && req.user.teacherId) {
                filters.teacherIds = narrowToScope(filters.teacherIds, [parseInt(req.user.teacherId, 10)]);
                delete filters.schoolIds;
                delete filters.districtIds;
            } else if (req.user?.role === 'student' && req.user.studentId) {
                const studentResult = await this.studentUseCase.getStudentById(req.user.studentId);
                res.status(200).json(ResponseHandler.success({
                    data: [studentResult],
                    totalCount: 1,
                    page: 1,
                    size: 1,
                    totalPages: 1
                }));
                return;
            } else if (req.user?.role === 'regionRepresenter' && req.user.regionId) {
                filters.districtIds = narrowToScope(filters.districtIds, await districtIdsOfRegion(parseInt(req.user.regionId, 10)));
            }

            const result = await this.studentUseCase.getStudents(pagination, filters, sort);
            res.status(200).json(ResponseHandler.success(result));
        } catch (error: any) {
            console.error('Error in getStudents:', error);
            res.status(500).json(ResponseHandler.internalError('Error fetching students', error));
        }
    }

    async getStudent(req: Request, res: Response): Promise<void> {
        try {
            const { id } = req.params;
            const student = await this.studentUseCase.getStudentById(id);

            const canView = await canViewEntity(req.user, 'student', student.id, {
                teacherId: student.teacherId,
                schoolId: student.schoolId,
                districtId: student.districtId,
            });
            if (!canView) {
                res.status(403).json(ResponseHandler.error('Bu profilə baxmaq icazəniz yoxdur'));
                return;
            }

            res.status(200).json(ResponseHandler.success(student));
        } catch (error: any) {
            console.error('Error in getStudent:', error);
            if (error.message === 'Student not found') {
                res.status(404).json(ResponseHandler.notFound(error.message));
            } else if (error.message.includes('valid id') || error.message.includes('required')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error fetching student', error));
            }
        }
    }

    async createStudent(req: Request, res: Response): Promise<void> {
        try {
            const studentData = req.body;
            const student = await this.studentUseCase.createStudent(studentData);
            res.status(201).json(ResponseHandler.created(student, 'Məlumat uğurla yaradıldı'));
        } catch (error: any) {
            console.error('Error in createStudent:', error);
            if (error.status === 409) {
                // Code owned by a soft-deleted student (deletion.service.pg.ts::assertCodeNotDeleted).
                res.status(409).json(ResponseHandler.error(error.message));
            } else if (error.message.includes('already exists') || error.message.includes('required') || error.message.includes('must be')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error creating student', error));
            }
        }
    }

    /** This year's results that count for a teacher other than the student's current one (edit dialog). */
    async getResultsOfOtherTeachers(req: Request, res: Response): Promise<void> {
        try {
            const data = await this.studentUseCase.getResultsOfOtherTeachers(req.params.id);
            res.status(200).json(ResponseHandler.success(data));
        } catch (error: any) {
            console.error('Error in getResultsOfOtherTeachers:', error);
            if (error.message.includes('valid id')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error fetching student results', error));
            }
        }
    }

    /** What a new card grade would do to this year's results — the edit dialog warns before saving. */
    async getGradeChangeImpact(req: Request, res: Response): Promise<void> {
        try {
            const data = await this.studentUseCase.getGradeChangeImpact(req.params.id, req.query.grade);
            res.status(200).json(ResponseHandler.success(data));
        } catch (error: any) {
            console.error('Error in getGradeChangeImpact:', error);
            if (error.message.includes('valid id')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error checking grade change', error));
            }
        }
    }

    async updateStudent(req: Request, res: Response): Promise<void> {
        try {
            const { id } = req.params;
            const updateData = req.body;
            const student = await this.studentUseCase.updateStudent(id, updateData, req.user ? parseInt(req.user.userId, 10) : null);
            res.status(200).json(ResponseHandler.updated(student, 'Məlumat uğurla yeniləndi'));
        } catch (error: any) {
            console.error('Error in updateStudent:', error);
            if (error.status === 409) {
                res.status(409).json(ResponseHandler.error(error.message));
            } else if (error.message === 'Student not found') {
                res.status(404).json(ResponseHandler.notFound(error.message));
            } else if (
                error.message.includes('already exists') || error.message.includes('valid id') || error.message.includes('required')
                // DUZELISLER_2026-09-29 п.2b: бизнес-ошибки валидации (учитель по коду/id не найден,
                // дубликат кода, длина кода — ValidationUtils.validateCode) раньше отдавались как 500
                // ("Kodun müəllim hissəsini dəyişmək olmaz..." и т.п.), фронт показывал общий тост
                // вместо текста ошибки.
                || error.message.includes('tapılmadı') || error.message.includes('istifadə olunur') || error.message.includes('must be between')
            ) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error updating student', error));
            }
        }
    }

    /**
     * Заявка на правку ФИО ученика (п.3 ТЗ 04.09.2026) — подаёт учитель этого ученика, идёт
     * через ту же очередь модерации, что и у school/teacher/district (profile_change_requests):
     * имя — то, по чему сущность узнают в рейтингах и сертификатах, тихая правка без следа не
     * годится (согласовано с заказчиком 05.09.2026). НЕ полный updateStudent — только эти три
     * поля, code/teacher/school/grade сюда не входят. Директор школы намеренно не допущен —
     * заказчик просил это право только для учителей; canRequestStudentProfileChange проверяет
     * teacher_id ученика в БД, а не просто роль.
     */
    async updateProfile(req: Request, res: Response): Promise<void> {
        try {
            const { id } = req.params;

            if (!(await canRequestStudentProfileChange(req.user, id))) {
                res.status(403).json(ResponseHandler.error('Bu məlumatları dəyişməyə icazəniz yoxdur'));
                return;
            }

            const { fullname } = req.body;
            const validationError = this.studentUseCase.validateProfilePayload({ fullname });
            if (validationError) {
                res.status(400).json(ResponseHandler.badRequest(validationError));
                return;
            }

            if (isAdminLike(req.user?.role)) {
                const student = await this.studentUseCase.updateStudentProfile(id, { fullname });
                res.status(200).json(ResponseHandler.updated(student, 'Profil uğurla yeniləndi'));
                return;
            }

            const submittedBy = parseInt(req.user!.userId, 10);
            const request = await profileChangeRequestServicePg.submit('student', parseInt(id, 10), { fullname }, submittedBy);
            res.status(202).json(ResponseHandler.success(request, 'Məlumatlar admin təsdiqinə göndərildi'));
        } catch (error: any) {
            console.error('Error in updateProfile (student):', error);
            res.status(500).json(ResponseHandler.internalError('Error updating student profile', error));
        }
    }

    async deleteStudent(req: Request, res: Response): Promise<void> {
        try {
            const { id } = req.params;
            await this.studentUseCase.deleteStudent(id, parseInt(req.user!.userId, 10));
            res.status(200).json(ResponseHandler.deleted('Məlumat uğurla silindi'));
        } catch (error: any) {
            console.error('Error in deleteStudent:', error);
            if (error.message === 'Student not found') {
                res.status(404).json(ResponseHandler.notFound(error.message));
            } else if (error.message.includes('valid id') || error.message.includes('required')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error deleting student', error));
            }
        }
    }

    async deleteStudents(req: Request, res: Response): Promise<void> {
        try {
            const { studentIds } = req.params;
            const ids = studentIds.split(',');
            const result = await this.studentUseCase.deleteStudents(ids, parseInt(req.user!.userId, 10));
            res.status(200).json(ResponseHandler.success(result, 'Məlumat uğurla silindi'));
        } catch (error: any) {
            console.error('Error in deleteStudents:', error);
            if (error.message.includes('must be an array') || error.message.includes('at least')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else if (error.status === 404) {
                res.status(404).json(ResponseHandler.notFound(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error deleting students', error));
            }
        }
    }

    async deleteAllStudents(req: Request, res: Response): Promise<void> {
        try {
            // This is a dangerous operation, should be protected with special authorization
            // For now, we'll just return an error
            res.status(403).json(ResponseHandler.error('Əməliyyata icazə verilmir'));
        } catch (error: any) {
            console.error('Error in deleteAllStudents:', error);
            res.status(500).json(ResponseHandler.internalError('Error deleting all students', error));
        }
    }

    async searchStudents(req: Request, res: Response): Promise<void> {
        try {
            const { searchString } = req.params;
            const students = await this.studentUseCase.searchStudents(searchString);
            res.status(200).json(ResponseHandler.success(students));
        } catch (error: any) {
            console.error('Error in searchStudents:', error);
            if (error.message.includes('at least')) {
                res.status(400).json(ResponseHandler.badRequest(error.message));
            } else {
                res.status(500).json(ResponseHandler.internalError('Error searching students', error));
            }
        }
    }

    async repairStudents(req: Request, res: Response): Promise<void> {
        try {
            const result = await this.studentUseCase.repairStudents();
            res.status(200).json(ResponseHandler.success(result, 'Məlumat uğurla bərpa edildi'));
        } catch (error: any) {
            console.error('Error in repairStudents:', error);
            res.status(500).json(ResponseHandler.internalError('Error repairing students', error));
        }
    }

    async uploadStudentAvatar(req: Request, res: Response): Promise<void> {
        try {
            const studentId = parseInt(req.params.id, 10);

            if (!(await canManageStudentAvatar(req.user, req.params.id))) {
                if (req.file) fs.unlinkSync(req.file.path);
                res.status(403).json(ResponseHandler.error('Bu fotonu dəyişməyə icazəniz yoxdur'));
                return;
            }

            if (!req.file) {
                res.status(400).json(ResponseHandler.badRequest('Fayl yüklənməyib'));
                return;
            }

            const avatarUrl = await saveEntityAvatarPg('students', studentId, req.file, '/uploads/students/avatars');

            if (!avatarUrl) {
                res.status(404).json(ResponseHandler.notFound('Şagird tapılmadı'));
                return;
            }

            res.status(200).json(ResponseHandler.success({
                message: 'Avatar uğurla yükləndi',
                avatarUrl
            }));
        } catch (error: any) {
            console.error('Error uploading student avatar:', error);

            if (req.file) {
                try {
                    fs.unlinkSync(req.file.path);
                } catch (unlinkError) {
                    console.error('Error deleting file:', unlinkError);
                }
            }

            res.status(500).json(ResponseHandler.internalError('Avatar yüklənərkən xəta baş verdi', error));
        }
    }

    async deleteStudentAvatar(req: Request, res: Response): Promise<void> {
        try {
            const studentId = parseInt(req.params.id, 10);

            if (!(await canManageStudentAvatar(req.user, req.params.id))) {
                res.status(403).json(ResponseHandler.error('Bu fotonu dəyişməyə icazəniz yoxdur'));
                return;
            }

            const found = await removeEntityAvatarPg('students', studentId);

            if (!found) {
                res.status(404).json(ResponseHandler.notFound('Şagird tapılmadı'));
                return;
            }

            res.status(200).json(ResponseHandler.success({
                message: 'Avatar uğurla silindi'
            }));
        } catch (error: any) {
            console.error('Error deleting student avatar:', error);
            res.status(500).json(ResponseHandler.internalError('Avatar silinərkən xəta baş verdi', error));
        }
    }

    /**
     * Массовая загрузка аватаров студентов
     * POST /api/students/bulk-upload-avatars
     */
    async bulkUploadAvatars(req: Request, res: Response): Promise<void> {
        try {
            const files = req.files as Express.Multer.File[];

            if (!files || files.length === 0) {
                res.status(400).json(ResponseHandler.badRequest('Heç bir fayl yüklənməyib'));
                return;
            }

            const uploadPath = 'uploads/students/avatars/';
            if (!fs.existsSync(uploadPath)) {
                fs.mkdirSync(uploadPath, { recursive: true });
            }

            const results = {
                successful: [] as string[],
                notFound: [] as string[],
                corrupted: [] as string[],
                total: files.length
            };

            for (const file of files) {
                try {
                    const rawName = path.parse(file.originalname).name;

                    if (!/^\d{10}$/.test(rawName)) {
                        results.notFound.push(rawName.slice(0, 20));
                        fs.unlinkSync(file.path);
                        continue;
                    }
                    const studentCode = parseInt(rawName, 10);

                    const student = await pg.selectFrom('students').select('id').where('code', '=', studentCode).executeTakeFirst();

                    if (!student) {
                        results.notFound.push(rawName);
                        fs.unlinkSync(file.path);
                        continue;
                    }

                    const fileBuffer = fs.readFileSync(file.path);
                    const croppedBuffer = await smartCrop(fileBuffer, 600, 800);

                    const filename = `${student.id}.jpg`;
                    const finalPath = path.join(uploadPath, filename);

                    if (fs.existsSync(finalPath)) {
                        fs.unlinkSync(finalPath);
                    }

                    fs.writeFileSync(finalPath, croppedBuffer);

                    await pg.updateTable('students').set({ avatar_url: `/uploads/students/avatars/${filename}` }).where('id', '=', student.id).execute();

                    results.successful.push(String(studentCode));

                    fs.unlinkSync(file.path);

                } catch (fileError: any) {
                    console.error(`Error processing file ${file.originalname}:`, fileError);
                    const rawErrName = path.parse(file.originalname).name;
                    results.corrupted.push(rawErrName.slice(0, 20));

                    try {
                        fs.unlinkSync(file.path);
                    } catch (unlinkError) {
                        console.error('Error deleting temp file:', unlinkError);
                    }
                }
            }

            res.status(200).json(ResponseHandler.success({
                message: 'Kütləvi yükləmə tamamlandı',
                results
            }));

        } catch (error: any) {
            console.error('Error in bulk upload avatars:', error);

            if (req.files) {
                const files = req.files as Express.Multer.File[];
                files.forEach(file => {
                    try {
                        if (fs.existsSync(file.path)) {
                            fs.unlinkSync(file.path);
                        }
                    } catch (unlinkError) {
                        console.error('Error deleting temp file:', unlinkError);
                    }
                });
            }

            res.status(500).json(ResponseHandler.internalError('Kütləvi yükləmə zamanı xəta baş verdi', error));
        }
    }

    async importLegacyStudents(req: Request, res: Response): Promise<void> {
        try {
            if (!req.file) {
                res.status(400).json(ResponseHandler.badRequest('Fayl yüklənməyib'));
                return;
            }

            const result = await this.studentUseCase.importLegacyStudents(req.file.path);
            const { inserted, skipped, errors } = result;
            const total = inserted + skipped + errors;

            res.json(ResponseHandler.success(
                result,
                `${total} qeyd emal edildi: ${inserted} əlavə edildi, ${skipped} buraxıldı, ${errors} xəta`
            ));
        } catch (error: any) {
            res.status(500).json(ResponseHandler.internalError('Legacy import failed', error));
        } finally {
            if (req.file) {
                try {
                    fs.unlinkSync(req.file.path);
                } catch (unlinkError) {
                    console.error('Error deleting temp file:', unlinkError);
                }
            }
        }
    }
}

// Create instance and export methods for backward compatibility
const studentController = new StudentController();

export const getStudents = (req: Request, res: Response) => studentController.getStudents(req, res);
export const getStudent = (req: Request, res: Response) => studentController.getStudent(req, res);
export const createStudent = (req: Request, res: Response) => studentController.createStudent(req, res);
export const getResultsOfOtherTeachers = (req: Request, res: Response) => studentController.getResultsOfOtherTeachers(req, res);
export const getGradeChangeImpact = (req: Request, res: Response) => studentController.getGradeChangeImpact(req, res);
export const updateStudent = (req: Request, res: Response) => studentController.updateStudent(req, res);
export const updateStudentProfile = (req: Request, res: Response) => studentController.updateProfile(req, res);
export const deleteStudent = (req: Request, res: Response) => studentController.deleteStudent(req, res);
export const deleteStudents = (req: Request, res: Response) => studentController.deleteStudents(req, res);
export const deleteAllStudents = (req: Request, res: Response) => studentController.deleteAllStudents(req, res);
export const searchStudents = (req: Request, res: Response) => studentController.searchStudents(req, res);
export const repairStudents = (req: Request, res: Response) => studentController.repairStudents(req, res);
export const uploadStudentAvatar = (req: Request, res: Response) => studentController.uploadStudentAvatar(req, res);
export const deleteStudentAvatar = (req: Request, res: Response) => studentController.deleteStudentAvatar(req, res);
export const bulkUploadAvatars = (req: Request, res: Response) => studentController.bulkUploadAvatars(req, res);
export const importLegacyStudents = (req: Request, res: Response) => studentController.importLegacyStudents(req, res);
