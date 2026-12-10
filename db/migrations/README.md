# Миграции

`db/schema.sql` — снимок итогового состояния схемы, не история изменений. Он накатывался
один раз на пустую БД при переезде на Postgres (04.08.2026) и не идемпотентен — повторный
прогон на непустой базе упадёт (`CREATE TABLE` без `IF NOT EXISTS`, и это осознанно: на
пустой базе лишняя защита не нужна, а на непустой — она бы маскировала реальную ошибку).

Начиная с этой директории, любое изменение живой схемы идёт через пронумерованный SQL-файл
здесь, а `schema.sql` вручную приводится в соответствие (не автоматически!) после того, как
миграция подтверждена рабочей.

## Автоматическое применение (с 2026-08-08)

Начиная с миграции `004`, применение на прод — часть CI/CD (`.github/workflows/docker.yml`,
шаги "Copy DB migration files to server" / "Run pending DB migrations"): при каждом push в
`main` эта директория копируется на сервер и запускается `apply-pending.sh`. Он:

1. Заводит (если ещё нет) таблицу `schema_migrations` — трекинг того, что уже применено.
2. Для каждого файла `NNN_*.sql`, которого ещё нет в `schema_migrations`: делает `pg_dump`
   (кладёт в `~/rollback/` на сервере), применяет файл, записывает в `schema_migrations`.
3. Останавливается на первой же ошибке (`set -e` + `ON_ERROR_STOP=1`) — деплой самого
   backend-контейнера в этом случае не происходит, старый контейнер продолжает работать.

Бэкап перед КАЖДОЙ миграцией — по-прежнему без исключений, просто теперь его делает скрипт,
а не человек руками. Ручной способ (ниже) остаётся рабочим и нужен для миграций, применяемых
не через обычный деплой (например, экстренный хотфикс схемы без нового образа бэкенда).

## Прод уже живой

С 04.08.2026 `isim-pg` — не копия для тестов, а реальная база, которую читает и пишет
`backend-app`. Каждая миграция здесь — это правка данных настоящих детей и учителей.
Перед применением — обязательно `pg_dump` (см. ниже).

## Порядок применения

Файлы применяются строго по номеру, по одному:

```bash
# Бэкап перед КАЖДОЙ миграцией — без исключений
ssh isim "docker exec isim-pg pg_dump -U isim -d isim -F c -f /tmp/pre-migration.dump && docker cp isim-pg:/tmp/pre-migration.dump /root/rollback/pg-pre-00X-\$(date +%Y%m%d_%H%M%S).dump"

# Применение миграции (с рабочей машины, через файл на сервере, или напрямую с локального файла через stdin)
docker exec -i isim-pg psql -U isim -d isim < db/migrations/00X_name.sql
```

Если миграция не прошла (упала в середине) — она обёрнута в `BEGIN; ... COMMIT;`, так что
Postgres сам откатит незавершённую транзакцию. Восстановление из дампа нужно только если
проблема обнаружилась ПОСЛЕ коммита (данные оказались не те, что ожидались).

## Требования к файлу миграции

- Обёрнут в `BEGIN; ... COMMIT;`
- Шапка: что делает, зачем, дата, какую задачу закрывает (ссылка на `DB_REFACTOR_TASKS.md`
  или `PG_MIGRATION_TASKS.md`, где применимо)
- Только вперёд. Если откат нетривиален (не просто `DROP TABLE`) — рядом кладётся
  `00X_name_rollback.sql`
- Идемпотентность (`IF NOT EXISTS` и т.п.) — приветствуется, но не в ущерб ясности:
  на первом же прогоне миграция должна быть проверяемо детерминированной

## Список миграций

| файл | что делает |
|---|---|
| `001_levels_lookup.sql` | справочник уровней `levels` (E/D/C/B/A/Lisey) |
| `001b_levels_fk.sql` | исправление единственной мусорной записи `level='7'` → `'B'` (решение пользователя 05.08.2026) + FK `student_results.level → levels(code)` |
| `002_subjects_lookup.sql` | справочник предметов `subjects` + view `v_student_result_subject_scores` + валидация ключей `booklets.disciplines` |
| `003_student_result_status.sql` | `student_results.status` → generated-колонка от `development_score` (гейт: см. `DB_REFACTOR_TASKS.md` §4) |
| `004_code_change_log.sql` | таблица `code_change_logs` — журнал каскадных перекодировок teacher/school → потомки (`PHASE3_PLAN.md` п.4) |
| `005_regions.sql` | сущность `regions` (12 RTİ), `districts.region_id`, `region_year_ratings`, роль `regionRepresenter`, views `v_region_year_scores`/`v_region_places`. Привязка район→регион НЕ автоматическая — состав районов в проде разошёлся со справочником докса (см. шапку файла), пользователь привязывает сам через UI |
| `006_district_region_required.sql` | `districts.region_id` → `NOT NULL`. Пользователь вручную привязал все 41 район к региону через UI, привязка завершена — поле стало обязательным |
| `007_teacher_school_district_place.sql` | `v_teacher_places`/`v_school_places`: `district_place` считается (dense_rank по среднему баллу в рамках района), раньше был жёсткий `NULL` — путь B никогда не переносил эту логику с учеников на учителей/школы |
| `008_student_ranking_uses_historical_grade.sql` | `v_student_places` группировала место/districtPlace ученика по живому `students.grade` — массовое повышение класса задним числом ломало уже посчитанные места за прошедший год. Переключено на исторический `student_results.grade` (добавлен в `v_student_year_scores`) |
| `009_student_year_scores_single_grade.sql` | Инцидент сразу после 008: у части учеников `grade` расходится внутри одного `academic_year` (реальная грязь в данных) — `GROUP BY sr.grade` размножал строки, `INSERT` в `student_year_ratings` падал на PK, таблица осталась пустой. Один grade на (student_id, academic_year) теперь берётся из самого позднего по дате результата. Применена вручную на проде до пуша (см. commit) — прод был в проде неработоспособен |
| `010_school_teacher_profile_text_fields.sql` | `schools.description`/`schools.history`, `teachers.biography` — свободные текстовые поля для профиля школы/учителя, первый шаг набора по просьбе заказчика |
| `011_certificates.sql` | Именные сертификаты (`CERTIFICATES_TASK.md`): `certificate_templates` (картинка шаблона + раскладка полей `fields` jsonb, редактируется визуальным конструктором в админке), `issued_certificates` (снапшот на момент выдачи — школа/учитель не историчны в схеме, статистика пересчитывается задним числом), `certificate_serial_seq` для человекочитаемого номера |
| `012_profile_fields.sql` | Переделка профильных страниц (`PROFILES_TASK.md`): `teachers.pedagogical_start_year`/`achievements`, `schools.director_name`/`founded_year`/`achievements`, `districts.education_head_name` |
| `013_ratings_by_raw_score.sql` | Отмена решения от 04.08.2026: место учителей/школ/районов/регионов (`v_teacher_places`/`v_school_places`/`v_district_places`/`v_region_places`) переключено с `average_score` на сырой `score` — «путь B» был неверным пониманием требования заказчика, не его выбором. Ученики не менялись (уже были на `score`). См. `db/rating-semantics.md` §20.08.2026 |
| `014_teacher_grade_label.sql` | `teachers.grade_label` — класс учителя вводится вручную текстом (`PROFILES_V3_TASK.md` §2) |
| `015_academic_year_closures.sql` | `academic_year_closures` — реестр закрытых учебных годов (`ACADEMIC_YEAR_ARCHIVE_TASK.md` §3): закрытый год пересчитывать нельзя, `*_year_ratings` за него становится замороженным архивом |
| `016_teacher_pedagogical_experience.sql` | `teachers.pedagogical_experience_years` — стаж вводится числом лет, не годом начала (`BASE_FIXES_TASK.md` §2.3); `pedagogical_start_year` не удалён, но из UI и чтений убран |
| `017_profile_change_requests.sql` | `profile_change_requests` — модерация самостоятельно введённых полей школы/учителя/района (`BASE_FIXES_TASK.md` §2.4): pending-запись невидима никому, кроме владельца и админов |
| `018_student_grade_history.sql` | `student_grade_history (student_id, academic_year, grade)` — исторический класс ученика по годам (`SINIF_TARIXCESI_TASK.md`): `students.grade` живое поле, после ежегодного повышения врёт задним числом там, где показывает класс в разрезе конкретного учебного года. Пишет её повышение классов, бэкфилл прошлого — из `v_student_year_scores`, текущего 2026/2027 — из живого `students.grade` |
| `019_app_settings.sql` | `app_settings (key, value jsonb, updated_at, updated_by)` — универсальная key/value таблица настроек, меняемых админом из UI без релиза (`REYTINQ_ILI_TASK.md`). Первый ключ — `ratings.activated_academic_year`, ручной тумблер «показывать новый учебный год рейтингов на главных» |
| `020_student_profile_change_requests.sql` | `profile_change_requests.entity_type` CHECK расширен четвёртым значением `'student'` (п.3 ТЗ 04.09.2026) — учитель редактирует ФИО своего ученика через ту же очередь модерации; заявку подаёт учитель, владение проверяется через `students.teacher_id`, а не через поле токена, как у school/teacher/district |
| `021_monthly_rating_views.sql` | Десять вьюх месячного среза рейтингов — параллель годовой цепочки `v_*_year_scores`/`_places`, но с группировкой по календарной паре `(year, month)` (п.10 ТЗ 04.09.2026, `MONTHLY_RATINGS_TASK.md`). Годовые вьюхи не тронуты; `average_score` в месячном срезе нет ни на одном уровне — делитель годовых средних (сохранённый `student_count`) за месяц врёт |
| `022_student_month_scores_one_row.sql` | Чинит `v_student_month_scores` из 021: `grade` убран из GROUP BY (берётся через `min`), иначе ученик с двумя результатами в одном календарном месяце и разным классом попадал в месячный рейтинг дважды с расщеплённым баллом. Отдельным файлом, а не правкой 021: та уже отработала на проде, и `apply-pending.sh` повторно её не запустит |
| `023_exam_types_and_level_scales.sql` | Справочники для произвольных видов экзаменов (`IMTAHAN_NOVLERI_TASK.md` §4, шаг 1): `level_scales`/`level_scale_bands` (шкалы pillə процентами), `exam_types`/`exam_type_sections`/`exam_type_section_subjects` (тип → секции по классам → предметы секции); `subjects` перестаёт описывать колонки `student_results` (`result_column`/`count_column`/`min_grade`/`max_grade` убраны), `v_student_result_subject_scores` снята (пересоздаётся в 024). Сиды: одна шкала `isim_percent`, один тип `isim_merkezlesdirilmis` (`is_base = true`) с двумя секциями, все текущие `exams` привязаны к нему. Секция "5-11 sinif" намеренно создаётся без предметов — их заводит админ в редакторе типов (знаменатель процента берётся из конфига секции, а не из истории) |
| `024_student_result_subject_scores.sql` | Баллы по предметам переезжают из пяти колонок `student_results` в строки `student_result_subject_scores` (`IMTAHAN_NOVLERI_TASK.md` §4, шаг 2). Бэкфилл с обязательным фильтром по классу (lifeKnowledge/logic только `grade<=4`, english только `grade>=5` — иначе фантомные `english=0` у младших классов, см. шапку `002_subjects_lookup.sql`), сверка сумм — ноль расхождений. Также: `exam_type_id`/`section_id`/`level_scale_id`/`max_questions`/`score_percent` на `student_results`; композитный FK `(level_scale_id, level) → level_scale_bands(scale_id, code)` вместо `level → levels(code)`; `v_student_result_subject_scores` пересоздана над новой таблицей. Решение исполнителя вне текста ТЗ: NOT NULL снят с `az`/`math`/`az_count`/`math_count` (иначе вставка результата нового типа без предметов "az"/"math" падала бы на уровне БД); строки без `exam_id` (легаси JSON-импорт) получают `exam_type_id` базового типа. Расхождение `level` vs шкала `isim_percent` у total_score∈{15,25,47} — ожидаемо, не баг (заморозка §2 ТЗ). Применение и все сверки проверены на локальном одноразовом Postgres 18 (не Docker — `db/docker-compose.pg.yml` недоступен в среде исполнения, поднят через `initdb`/`pg_ctl` во временный каталог), реальный прод не трогался |
| `025_ratings_by_exam_type.sql` | Рейтинги дробятся по типу экзамена (`IMTAHAN_NOVLERI_TASK.md` §4, шаг 3): `exam_type_id` добавлен во все пять `*_year_ratings` (бэкфилл базовым типом, PK расширен до `(сущность, год, exam_type_id)`), вся цепочка views (годовая и месячная, включая `v_*_month_scores`/`_places` для учителей/школ/районов/регионов — не только студенческую, буквально названную в тексте ТЗ) партиционирована по `exam_type_id` в `GROUP BY`/`PARTITION BY`. Оговорка про `grade` в `v_student_month_scores` (022) сохранена дословно: `grade` через `min()`, не в группировке; `exam_type_id` — наоборот, в группировке. Расщепления исторических строк нет — до/после count(*)/sum(score) совпадают до единицы (проверено на локальном одноразовом Postgres 18, синтетические данные, реальный прод не трогался). Легаси-делитель среднего балла района (`students_in_district × schools_in_district`) от типа не зависит и не тронут. |
| `025b_student_fullname.sql` | `students.fullname` одной колонкой вместо трёх (`SAGIRD_FULLNAME_TASK.md`), по образцу `teachers.fullname` — включая `students_name_trgm` на выражении `fullname`. Три старые колонки (`last_name`/`first_name`/`middle_name`) НЕ удалены (склейка необратима — двойные фамилии, отсутствующее отчество; снос отдельной миграцией позже), `first_name` снят с `NOT NULL`. В той же транзакции переписаны: `user_settings.*_collumns` (11 `text[]`-колонок конфигов видимых колонок) и `user_settings.role_settings` (jsonb `{role:{tab:string[]}}}`, найден по факту разведки — в тексте ТЗ не назван явно, тот же класс бага) — `lastName`/`firstName`/`middleName` схлопнуты в один `fullname` на месте первого из трёх, `studentData.lastName`/`studentData.firstName`/`studentData.middleName` (вкладка `examResults`) — в `studentData.fullname`, без дублей, прочие ключи не тронуты. Pending-заявки на смену ФИО ученика (`profile_change_requests`, `entity_type='student'`, `status='pending'`) переписаны на `{fullname}`; `approved`/`rejected` — история, не тронуты. Применение и все сверки (`SAGIRD_FULLNAME_TASK.md §7`, включая ученика без отчества/с пустой строкой в `middle_name`/с двойной фамилией) проверены на локальном одноразовом Postgres 18 (`initdb`/`pg_ctl`, не Docker), реальный прод не трогался. |
| `025c_drop_exam_code.sql` | `exams.code` (собственное трёхзначное пространство, не часть иерархии район→школа→учитель→ученик) удалён; `UNIQUE (name, date)` занял место прежней защиты от дублей (`IMTAHAN_KODU_TASK.md`). **ГЕЙТ: миграция НЕ применена на прод** — `UNIQUE (name, date)` упадёт, если в проде уже есть два экзамена с одинаковым названием и датой, запрос заказчику отправлен 10.09.2026, ответа на момент написания нет (§3 ТЗ). Применение и работа `UNIQUE (name, date)` (вставка дубля падает) проверены на локальном одноразовом Postgres 18 (`initdb`/`pg_ctl`, не Docker), реальный прод не трогался и трогать нельзя до ответа заказчика. |
| `025d_question_counts_from_file.sql` | Отменяет часть §4/§7 `IMTAHAN_NOVLERI_TASK.md` — §16: число вопросов по предмету не свойство типа экзамена, а свойство конкретной работы. `exam_type_section_subjects.max_questions` и `exam_types.has_question_counts` удалены — конфиг секции задаёт только состав предметов, знаменатель `score_percent` считается построчно из `question_count`, обязательного на каждом результате (валидация — в приложении, `studentResult.service.pg.ts`, не CHECK constraint, история не блокируется). `student_results.max_questions`/`score_percent` (сумма/процент по конкретной работе) не тронуты. Сид: секция "5-11 sinif" базового типа досеяна предметами `az`/`math`/`english` (sort_order 1/2/3, без чисел — колонки для них уже нет), пустовала с 023 (1674 ученика 5-го класса в текущем учебном году). Применение проверено на локальном одноразовом Postgres 18 (`initdb`/`pg_ctl`, не Docker), реальный прод не трогался. |
| `026_drop_legacy_subject_columns.sql` | Уборка после переезда на справочники (`IMTAHAN_NOVLERI_TASK.md` §20) — единственная миграция серии без пути отката, кроме `pg_dump`. Предполётная проверка на проде (§20.1) нашла живой FK `certificate_templates.level_code -> levels(code)`, поэтому первым шагом (до `DROP TABLE levels`) он переносится на `level_scale_bands` (композитный `(level_scale_id, level_code)`, CHECK на парность обоих полей) — иначе миграция упала бы или CASCADE молча снял бы ограничение с шаблонов сертификатов. Дальше: `DROP VIEW v_student_result_subject_scores` (читателей нет с шага 2), `student_results` теряет десять легаси-колонок предметов (`az`/`math`/`life_knowledge`/`logic`/`english` + `*_count`), `students` — четыре (`last_name`/`first_name`/`middle_name`/`max_level`), `DROP TABLE levels` последним. Код приведён в соответствие ДО миграции: `levels.cache.ts` (старый кэш над `levels` удалён, `getBands`/`getBandsByScaleCode` — единственный источник pillə), `common.service.ts`/`participation.types.ts`/`reference.controller.ts` переведены на бэнды, `stats.service.pg.ts`/`examResults.service.pg.ts` (JOIN на `levels` → композитный JOIN на `level_scale_bands`), `certificate-issue.service.ts` (то же в raw SQL — `tsc` это не ловит) и `certificate-template.service.ts` (шаблон резолвится по `(award_code, level_scale_id, level_code)`), `student.service.pg.ts`/`studentResult.service.pg.ts` (все чтения/записи `max_level` убраны). Отдельная находка вне периметра компилятора: `studentResult.service.pg.ts::importLegacyResultsFromJson` собирал объект вставки в переменную `values` с полями `az`/`math`/... до `.values(values)` — TypeScript не делает excess-property check через промежуточную переменную, поэтому `tsc` МОЛЧАЛ, а INSERT/UPDATE упал бы в рантайме на несуществующих колонках; исправлено вручную — те же пять значений теперь пишутся в `student_result_subject_scores` тем же фильтром по классу, что и backfill 024. Применение и все проверки (§20.6, включая старт `dist/index.js` и выдачу сертификата «İnkişaf edən şagird» по новой связке) прогнаны на локальном одноразовом Postgres 18 (`initdb`/`pg_ctl`, не Docker), реальный прод не трогался. |
| `027_metodika_bal_to_xal.sql` | В сохранённом админом контенте страницы «İSİM metodikası» (`app_settings`, ключ `metodika.content`) четыре фразы с «bal» заменены на «xal» — заказчик (20.09.2026) просит писать рейтинговые очки как «xal». Точечный `replace` по фразам, не regexp по подстроке; дефолт на фронте поправлен отдельно |
| `028_metodika_bal_to_xal_2.sql` | Продолжение 027: в том же сохранённом контенте Metodika заменена фраза «ən yüksək bal toplayan» (текст заказчика из редактора, в дефолте фронта её не было) — заказчик уточнил, что «bal» на сайте быть не должно вообще |
| `029_users_email_ci_unique.sql` | Уникальный индекс `users_email_ci_key` по `lower(trim(email))` — вход стал регистронезависимым (`findByEmail`), а уникальность оставалась на сыром `email`, и `executeTakeFirst` без `ORDER BY` выбирал бы между дублями произвольно. Перед миграцией на проде проверено: 1014 пользователей, 1014 уникальных нормализованных email, дублей нет. Сами значения email не трогаются (у 702 из них заглавные/пробелы). Выражение совпадает с поиском — `findByEmail` идёт по индексу |
| `042_places_only_for_visible_teachers_and_schools.sql` | Скрытые учителя и школы (`active = false`) не ранжируются: условие в `v_teacher_places`, `v_school_places` и месячных вьюхах, места 2026/2027 переписаны. Баллы, строки и закрытые годы не менялись |
| `043_user_delete_keeps_audit_rows.sql` | Удаление пользователя больше не падает на журналах: `submitted_by`/`reviewed_by` заявок, `code_change_logs.changed_by`, `grade_promotion_logs.executed_by`, `app_settings.updated_by` → `ON DELETE SET NULL` (NOT NULL снят). `academic_year_closures.closed_by` оставлен блокирующим — контроллер отвечает 409 |
| `046_student_result_reattributions.sql` | Журнал `student_result_reattributions`: прежний снимок результатов, перезаписанный при исправлении ошибочного кода ученика (`PUT /students/:id` с `moveResults`). Данные не меняет |
| `047_move_results_off_unknown_teacher.sql` | Результаты 2026/2027 учеников, переведённых с «неизвестного» учителя (код ...99) к настоящему, переписаны на него; рейтинги 2026 пересчитаны, прежний снимок в журнале 046. Закрытые годы не тронуты |

Обновлять таблицу при добавлении новых файлов.
