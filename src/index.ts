import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import path from "path";
import districtRoutes from "./routes/district.routes";
import regionRoutes from "./routes/region.routes";
import schoolRoutes from "./routes/school.routes";
import teacherRoutes from "./routes/teacher.routes";
import bookletRoutes from "./routes/booklet.routes";
import examRoutes from "./routes/exam.routes";
import examTypeRoutes from "./routes/examType.routes";
import subjectRoutes from "./routes/subject.routes";
import levelScaleRoutes from "./routes/levelScale.routes";
import studentRoutes from "./routes/student.routes";
import studentResultRoutes from "./routes/studentResult.routes";
import statRoutes from "./routes/stat.routes";
import statisticsRoutes from "./routes/statistics.routes";
import userRoutes from "./routes/user.routes";
import userSettingsRoutes from "./routes/userSettings.routes";
import authRoutes from "./routes/auth.routes";
import examResultsRoutes from "./routes/examResults.routes";
import academicYearRoutes from "./routes/gradePromotion.routes";
import referenceRoutes from "./routes/reference.routes";
import certificateRoutes from "./routes/certificate.routes";
import publicRoutes from "./routes/public.routes";
import profileChangeRoutes from "./routes/profileChange.routes";
import metodikaRoutes from "./routes/metodika.routes";
import achievementFileRoutes from "./routes/achievementFile.routes";
import deletionRoutes from "./routes/deletion.routes";
import { serveAchievementFileContent } from "./controllers/achievementFile.controller";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import { JWT_SECRET } from "./config/env";
import { errorHandler } from "./middleware/errorHandler";
import { trackActivity } from "./middleware/activity.middleware";
import { startTokenCleanupScheduler } from "./services/token.service.pg";
import { loadLevelScaleBandsCache } from "./services/levels.cache";
import { academicYearClosureServicePg } from "./services/academicYearClosure.service.pg";
import { statsServicePg } from "./services/stats.service.pg";
import { pg } from "./config/pg";

dotenv.config();

// MongoDB больше не требуется: последний живой потребитель (statistics.service.ts) перенесён
// на Kysely/Postgres 08.08.2026 (см. statistics.service.pg.ts). connectDB() раньше делал
// process.exit(1) при недоступности Mongo — воспроизведено вживую при отладке региональных
// управлений: весь бэкенд крашился, если MONGO_URI недостижим, даже когда ни один реальный
// запрос Mongo не требовал. MONGO_URI/mongoose оставлены в package.json/.env только как
// историческая зависимость — не читаются нигде в рантайме.

// Запускаем планировщик очистки токенов
startTokenCleanupScheduler();

// Отключаем логи на проде
if (process.env.NODE_ENV === 'production') {
  // Сохраняем оригинальный console.log для auth-логов
  const originalLog = console.log.bind(console);
  console.log = function(...args: any[]) {
    // Пропускаем auth-логи в проде для диагностики
    if (typeof args[0] === 'string' && (args[0].startsWith('[LOGIN]') || args[0].startsWith('[REFRESH TOKEN]'))) {
      originalLog(...args);
    }
  };
  console.debug = function() {};
  console.info = function() {};
  console.warn = function() {};
  // console.error оставляем для критичных ошибок
}

const app = express();
// За nginx-proxy: без этого req.ip = IP прокси, и rate-limit считает ВСЕХ пользователей
// как один клиент (массовый вход учителей упирался в общий лимит). 1 = доверяем одному хопу.
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;
/** app_settings key a data migration sets to ask for a full recompute of the current year on the next start. */
const RECOMPUTE_REQUEST_KEY = "ratings.recompute_requested";

// Middleware
app.use(helmet());
// Отключаем HTTP логирование на проде (morgan)
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan("dev"));
}
// app.use(morgan("dev")); // Закомментировано для отключения на проде
const corsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:4200', 'http://localhost:5173', 'https://isim.kpm.az', 'https://newisim.kpm.az'];

// exposedHeaders: the frontend takes the download name of generated .xlsx templates from
// Content-Disposition — readable cross-origin (local dev) only when exposed.
app.use(cors({ origin: corsOrigins, credentials: true, exposedHeaders: ["Content-Disposition"] }));
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(cookieParser());
// Bumps users.last_seen_at for "online now" stats; never blocks a request (activity.middleware.ts).
app.use("/api", trackActivity);

// Файлы «Uğurlar» (UGURLAR_FILES_TASK.md) лежат в uploads/achievements/, но /uploads ниже раздаётся
// статикой без авторизации — префикс закрываем до неё: чужие и ещё не одобренные файлы отдаются
// только по подписанной ссылке (/api/achievement-files/:id/content). Путь сверяется после
// decodeURIComponent и normalize: express.static декодирует его сам, поэтому проверка по сырому
// req.path обходилась бы через /uploads/%61chievements/... и /uploads/x/../achievements/...
app.use('/uploads', (req, res, next) => {
    let decoded: string;
    try {
        decoded = decodeURIComponent(req.path);
    } catch {
        res.status(400).end();
        return;
    }
    if (/^\/+achievements(\/|$)/i.test(path.posix.normalize(decoded.replace(/\\/g, '/')))) {
        res.status(404).end();
        return;
    }
    next();
});

// Статические файлы для аватаров
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// Выдача файла «Uğurlar» по подписи (HMAC) — до generalLimiter: у <img src> нет Bearer, и 20
// миниатюр на профиль у школы за NAT съели бы анонимный лимит 100/мин.
app.get('/api/achievement-files/:id/content', serveAchievementFileContent);

// Общий лимит для всех запросов (более мягкий)
// Аутентифицированные пользователи (Bearer token) не подпадают под лимит —
// брутфорс-угроза актуальна только для анонимных запросов.
const generalLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 dəqiqə
    max: 100, // 100 sorğu dəqiqədə anonim IP-dən
    message: { success: false, message: 'Çox sayda sorğu göndərdiniz. Zəhmət olmasa bir az gözləyin.' },
    standardHeaders: true,
    legacyHeaders: false,
    // Пропускаем только токен с нашей подписью: раньше хватало любого "Bearer x", и лимит
    // обходился одним заголовком. Срок не проверяем намеренно — подпись уже доказывает, что
    // токен выдан логином, а маршруты просроченный токен всё равно не пустит authMiddleware;
    // иначе пачка 401 + refresh при истечении токена уходила бы в анонимный счётчик школы.
    skip: (req) => {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
        try {
            jwt.verify(authHeader.substring(7), JWT_SECRET, { ignoreExpiration: true });
            return true;
        } catch {
            return false;
        }
    },
});

// Строгий лимит только для login/register (защита от брутфорса)
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 минут
    // Ключ — голый IP, то есть счётчик общий на всю школу за NAT: на 30 попытках падала
    // вся школа разом. Перебор одного аккаунта режет loginLimiter (10 на IP+email),
    // здесь остаётся только защита от спрея по многим аккаунтам — ей хватает высокого потолка.
    max: 200,
    message: { success: false, message: 'Çox sayda giriş cəhdi. Zəhmət olmasa bir az gözləyin.' },
    skipSuccessfulRequests: true, // успешные входы не считаем
    standardHeaders: true,
    legacyHeaders: false,
    // Не считаем refresh, me, logout — только login/register
    skip: (req) => {
        const path = req.path;
        return path === '/refresh' || path === '/me' || path === '/logout' || path === '/logout-all' || path === '/sessions';
    },
});

app.use(generalLimiter);

app.get("/", (req, res) => {
    res.send("API is running!");
});

// Routes
app.use("/api/districts", districtRoutes);
app.use("/api/regions", regionRoutes);
app.use("/api/schools", schoolRoutes);
app.use("/api/teachers", teacherRoutes);
app.use("/api/booklets", bookletRoutes);
app.use("/api/exams", examRoutes);
app.use("/api/exam-types", examTypeRoutes);
app.use("/api/subjects", subjectRoutes);
app.use("/api/level-scales", levelScaleRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/student-results", studentResultRoutes);
app.use("/api/exam-results", examResultsRoutes);
app.use("/api/stats", statRoutes);
app.use("/api/statistics", statisticsRoutes);
app.use("/api/users", userRoutes);
app.use("/api/user-settings", userSettingsRoutes);
app.use("/api/academic-year", academicYearRoutes);
app.use("/api/reference", referenceRoutes);
app.use("/api/certificates", certificateRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/profile-changes", profileChangeRoutes);
app.use("/api/metodika", metodikaRoutes);
app.use("/api/achievement-files", achievementFileRoutes);
app.use("/api/deletions", deletionRoutes);
app.use("/api/auth", authLimiter, authRoutes);

app.use((req, res, next) => {
    res.status(404).json({ message: 'Məlumat tapılmadı' });
});

app.use(errorHandler);

Promise.all([loadLevelScaleBandsCache()])
    .then(async () => {
        // Авто-закрытие учебных годов (ACADEMIC_YEAR_ARCHIVE_TASK.md §3) — не фатально:
        // это предохранитель поверх ручного закрытия, не критичная для старта функциональность.
        academicYearClosureServicePg.setFinalRecompute((year) => statsServicePg.updateAllStats(year));
        try {
            const closed = await academicYearClosureServicePg.ensureFinishedYearsClosed();
            if (closed.length > 0) {
                console.log(`Avtomatik bağlanmış tədris illəri: ${closed.join(", ")}`);
            }
        } catch (err) {
            console.error("Failed to auto-close finished academic years on startup:", err);
        }

        app.listen(PORT, () => {
            console.log(`Server run on port http://localhost:${PORT}`);
        });

        // A data migration that changes results (e.g. 050) can't run the TS recompute itself; it leaves this key and
        // the first start after the deploy does the full recompute of the current year (awards included). Background:
        // it must not hold the server; the key is removed only after a successful run, so a failure retries next start.
        pg.selectFrom("app_settings").select("key").where("key", "=", RECOMPUTE_REQUEST_KEY).executeTakeFirst()
            .then(async (request) => {
                if (!request) return;
                await statsServicePg.updateAllStats();
                await pg.deleteFrom("app_settings").where("key", "=", RECOMPUTE_REQUEST_KEY).execute();
                console.log("Reytinqlər miqrasiyanın tələbi ilə yenidən hesablandı");
            })
            .catch((err) => console.error("Requested ratings recompute failed:", err));
    })
    .catch((err) => {
        console.error("Failed to load level-scale-bands cache on startup:", err);
        process.exit(1);
    });