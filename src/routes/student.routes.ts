import express from "express";
import multer from "multer";
import { getStudents, getStudent, deleteAllStudents, deleteStudent, deleteStudents, searchStudents, repairStudents, updateStudent, getResultsOfOtherTeachers, getGradeChangeImpact, updateStudentProfile, createStudent, uploadStudentAvatar, deleteStudentAvatar, bulkUploadAvatars, importLegacyStudents } from "../controllers/student.controller";
import { authMiddleware, canDelete } from "../middleware/auth.middleware";
import { avatarUpload, bulkAvatarUpload } from "../config/multer";

const upload = multer({ dest: "uploads/temp/", limits: { fileSize: 50 * 1024 * 1024 } });

const router = express.Router();

router.route("/")
    .get(authMiddleware([]), getStudents) // Allow all authenticated users
    .post(authMiddleware(["superadmin", "admin", "moderator"]), createStudent)
    .delete(canDelete, deleteAllStudents);
router.route("/repair")
    .get(authMiddleware(["superadmin", "admin"]), repairStudents);
router.route("/legacy-import")
    .post(authMiddleware(["superadmin", "admin"]), upload.single("file"), importLegacyStudents);
// router.route("/forStats")
//     .get(getStudentsForStats);
router.route("/search/:searchString").get(authMiddleware([]), searchStudents); // Allow all authenticated users
router.route("/delete/:studentIds")
    .delete(canDelete, deleteStudents);
router.route("/:id").get(authMiddleware([]), getStudent) // Allow all authenticated users
    .put(authMiddleware(["superadmin", "admin", "moderator"]), updateStudent)
    .delete(canDelete, deleteStudent);
router.route("/:id/other-teacher-results")
    .get(authMiddleware(["superadmin", "admin", "moderator"]), getResultsOfOtherTeachers);
router.route("/:id/grade-change-impact")
    .get(authMiddleware(["superadmin", "admin", "moderator"]), getGradeChangeImpact);
router.route("/:id/profile")
    .patch(authMiddleware([]), updateStudentProfile); // owner (учитель ученика) or admin, checked in controller
router.route("/:id/avatar")
    .post(authMiddleware([]), avatarUpload.single('avatar'), uploadStudentAvatar) // owner (teacher/schoolDirector) or admin, checked in controller
    .delete(authMiddleware([]), deleteStudentAvatar);
router.route("/bulk-upload/avatars")
    .post(authMiddleware(["superadmin", "admin"]), bulkAvatarUpload.array('avatars', 500), bulkUploadAvatars);

export default router;