# История версий BillOK

## 2.4.3 — TASK-BILLOK-030

- В завершённых групповых чеках восстановлен штатный редактор частей с карандашом, сохранением и отменой; цены, назначения и расчётные объединения сохраняются атомарно с проверкой ревизии.
- В редакторах частей показаны индивидуальные суммы и цвета с учётом полномочий. Представитель объединения может редактировать разрешённые части в черновике, в том числе по гостевой ссылке.
- Сохранены идентификаторы, чаевые и история переводов; схема БД, Docker, доверенный CI и механизм выкладки не изменены.

## 2.4.2 — TASK-BILLOK-029

- Параметризованы все 28 ранее использовавшихся unsafe raw-запросов рабочего приложения с сохранением блокировок, транзакций и полномочий.
- Добавлен AST-контроль безопасного SQL в штатную проверку качества и регрессионные тесты на изолированной PostgreSQL.
- Документированы служебные исключения и ограничения аудита. Схема БД, Docker, доверенный CI и защита развёртывания не изменены.

## 2.4.1 — TASK-BILLOK-028

- Во взаиморасчётах группы отправитель может отозвать неподтверждённое сообщение об оплате, в том числе при изменении направления задолженности. Повторные запросы и конкурентное подтверждение защищены блокировкой группы и аудитом.
- Только получатель может отменить собственное подтверждение поступления. История сохраняется, баланс пересчитывается, первоначальное заявление возвращается к ожиданию проверки при наличии такого заявления; запоздалые запросы не восстанавливают отозванное состояние.
- Для зарегистрированных участников и гостей используются общие платёжные действия и явно обозначенная форма собственного входящего перевода без предварительного заявления. Схема БД, Docker, конфигурация CI и механизм защиты развёртывания не изменены.

## 2.4.0 — TASK-BILLOK-027

- Групповые ручные чеки поддерживают редактирование сохранённых позиций, добавление новых блюд с сохранением идентификатора чека, распределённых частей, личных чаевых и ранее подтверждённых переводов. Участники конкретного чека выбираются из постоянной группы; поддерживаются персональное распределение и объединения для совместной оплаты.
- В полном групповом чеке каждое блюдо оформлено отдельной карточкой с цветными плашками участников, количеством частей и стоимостью доли под именем; те же цвета и обозначения используются при распределении и редактировании; распределение частей в черновике использует общий редактор обычного и группового чека с карандашом, сохранением и отменой; исходное количество остаётся необязательным, назначение нескольких частей защищено от случайного сброса; личное распределение не смешивается с ответственностью за перевод.
- Взаиморасчёты учитывают общий баланс группы, частичные переводы и переплаты. «Я оплатил» сообщает о переводе, а получатель фиксирует фактическую сумму и при необходимости корректирует её с аудитом. Направление задолженности обозначено словами; сохранены четыре способа распределения обычного расхода.
- Гостю постоянной группы доступна защищённая персональная ссылка на собственные чеки, распределение частей, реквизиты, взаиморасчёты и историю переводов. Отзыв ссылки прекращает доступ всех связанных браузерных сессий без изменения финансового учёта.
- Подготовлены две аддитивные миграции PostgreSQL с проверкой сохранения исторических переводов, ограничений уникальности и каскадного удаления гостевых данных. Конфигурация CI, Docker и защита развёртывания не изменены; подключение миграций к штатному production-deployer требует отдельного согласования.

## 2.3.0 — TASK-BILLOK-026

- Создатель может исправлять цену и добавлять позиции в существующем чеке. После завершения доступен явный возврат к редактированию без пересоздания чека, изменения ссылок или потери ранее распределённых частей.
- Повторное завершение учитывает подтверждённые плательщиком поступления, включая частичные, сохраняет ранее классифицированные чаевые и возвраты. Участник видит поступления и актуальный остаток в существующем блоке оплаты; отдельного механизма доплаты нет.
- Устаревшие платёжные действия отклоняются по ревизии расчёта. Не изменяются схема БД, конфигурация CI и Docker.

## 2.2.1 — TASK-BILLOK-025

- Подготовлена ограниченная политика хранения временных материалов BillOK: зарегистрированный жизненный цикл задач, проверка приёмки, защищённая очистка воспроизводимых каталогов и журналов, без удаления неизвестных рабочих деревьев и старых томов по имени или возрасту.
- Введена идентификация Docker-ресурсов по проекту и задаче/запуску CI; подготовлен выделенный BuildKit с проверяемым владением, журналом сборки и очисткой только собственного кеша после приёмки.
- Добавлен ограниченный read-only отчёт о метаданных резервных копий. Установка root-помощников, проверка выделенного builder и согласование контракта доверенного CI с механизмом выкладки — отдельная эксплуатационная приёмка. Финансовая логика, БД и рабочие резервные копии не изменяются.

## 2.2.0 — TASK-BILLOK-024

- В итоговой детализации чеков блюда каждого участника отображаются по русскому алфавиту без изменения исходных позиций, долей, сумм и истории платежей.

## 2.1.1 — TASK-BILLOK-023

- Подготовлено разделение административной и прикладной ролей PostgreSQL 16 с сохранением данных, схемы, имён подключения и SCRAM-паролей. Прикладная роль лишается системных и DDL-полномочий; постоянный маркер безопасности V2 доступен ей только для чтения.
- Добавлены изолированные проверки разделения ролей, запретов, резервного копирования и отката; фактическое изменение production/test ролей и HBA требует отдельного согласования точного эксплуатационного плана.

## 2.1.0 — TASK-BILLOK-020

- Исправлена production-сборка: общий браузерный QA-модуль перенесён из исключённого Docker каталога e2e в scripts, без изменения проверок и номера ещё не установленного выпуска.

- Подготовлены защищённые режимы PRIVATE/PUBLIC Nginx, безопасный root-controlled переключатель доступа и hook продления сертификата BillOK.
- Сохранены закрытая регистрация, Passkey, независимые гостевые сессии, финансовая модель и доступ через WireGuard. PUBLIC требует отдельного согласования и принятия задач безопасности.
- Добавлены адресные проверки HTTPS-прокси, журналов, конфигурации и мобильных сценариев.

## 2.0.1 — TASK-BILLOK-021 (Sub-Issue #62)

- Устранена ошибка HTTP 500 при переходе на вход за HTTPS-прокси: приложение использует стандартные канонические маршруты Next.js без языковых rewrite и без сетевого обращения к собственному публичному адресу.
- Удалены динамический сегмент языка, конфигурация и зависимость next-intl. Сохранены единственные русские словари, типизированные ключи, ICU-форматирование и финансовые расчёты; прежние /ru/... ссылки перенаправляются на канонические URL с повторной проверкой доступа.
- Выход подтверждается только после серверного аннулирования сессии или достоверного подтверждения её неактивности. При неподтверждённом выходе интерфейс сообщает об ошибке, не выдавая её за успешное завершение сессии.
- Добавлена воспроизводимая проверка standalone-сборки с HTTPS, реальным Chromium/Passkey и отдельной PostgreSQL в сетевой изоляции. Проверяются панель владельца, мобильные ширины, старые ссылки, завершение сессии в двух вкладках и повторный вход. Схема БД, мигратор 2.0.0, Docker и обязательный CI не меняются.

## 2.0.0 — TASK-BILLOK-021

- Пользовательские и гостевые сессии привязаны к неэкспортируемому ключу конкретного браузера. Подписываются запросы, а не только начальный вход; проверяются цель, тело, срок и однократность доказательства. Скопированные cookies и идентификаторы сами по себе не предоставляют доступа.
- Passkey остаётся единственным способом входа зарегистрированных пользователей. Гостям Passkey не требуется. Персональная ссылка отделена от идентификатора сессии; независимое устройство восстанавливает доступ только через разрешённый обмен действительной ссылки.
- Введены атомарный переход PostgreSQL, отзыв старых сессий, однократное перевыпускание прежних персональных ссылок и сохранение общих ссылок, чеков, долей, платежей, участников и истории. После перехода зарегистрированным пользователям требуется повторный вход; гостям при необходимости выдаётся новая персональная ссылка.
- Защищены навигация, серверный рендеринг, API, SSE, присутствие и гостевые push-подписки; при смене подтверждённой области доступа очищается прежнее приватное представление. OpenPGP-операции связаны со стабильной проверенной сессией, а не с обновляемыми байтами JWT.
- Обновлены проверки мобильного интерфейса, авторизации, восстановления Passkey, изоляции ролей, гонок и точных финансовых расчётов. Сохранены обязательные пять заданий CI и прежние ограничения безопасности.
- Для production требуется отдельно согласованное подключение мигратора к штатному deployer, проверенное резервирование и восстановление, запрет отката на старый механизм после COMMIT. До эксплуатационной приёмки выпуск не развёртывается; PUBLIC не открывается.

## 1.7.0 — TASK-BILLOK-019

- Обновлены совместимые зависимости безопасности и инструменты сборки, включая TypeScript 6.0.3, Next.js 16.4.6, Vitest 4.1.12, Vite 8.3.5, Nodemailer 10.5.0, согласованные tRPC 11.28.0 и React Query 5.107.1. Обновление shadcn 4.23.1 исключает прежнюю цепочку MCP/Express/Hono с устаревшими Zod, body-parser и qs; они не устанавливаются отдельно.
- Исправлено сохранение названия ручного группового черновика и восстановление формы из свежих данных без потери личных чаевых, долей и полномочий автора.
- Исправлен выбор защищённого cookie по серверному Auth.js URL за HTTPS-прокси; закрытые страницы возвращаются на Passkey-вход после подтверждённого завершения сессии, не затрагивая публичные гостевые ссылки.
- В закрытой панели обновлений добавлены анализ V2 с конкретными компонентами и четырьмя итоговыми вердиктами, полное и частичное принятие, сохранение прежних ревизий анализа и согласованного объёма.
- Добавлены защищённый импорт и экспорт V2 и атомарный пакетный пересмотр с единым Passkey. Исторический формат V1 читается без автоматического изменения решений.
- Добавлены автоматические подтверждённые связи с TASK-BILLOK, Issue и PR, отдельная история внедрения и строгая проверка CI и локальной квитанции выкладки. Сведения GitHub сами по себе не разрешают внедрение.
- Подготовлена аддитивная транзакционная миграция PostgreSQL с проверкой исходной и новой схемы. В CI добавлены адресная проверка миграции/резервного копирования и восстановления, интеграция OpenPGP/WebAuthn и мобильная проверка V2. Изменение production-схемы и установка совместимого root-controlled deployer, сборщика и криптографического bundle требуют отдельного разрешения владельца.
- Правила финансовых расчётов, Docker, прокси и SMTP не изменены. Переработка постоянных групп остаётся отложенной.

## 1.6.0 — TASK-BILLOK-017

- В закрытой панели обновлений пять контрастных текстовых рекомендаций ChatGPT, отдельное зелёное значение recommend_adopt и сохранение независимого решения владельца.
- Неприменимые и уже реализованные изменения исключены из нового голосования и его счётчиков; отдельные фильтры, доказательства и история доступны, все SHA и решения сохраняются.
- Актуальная рекомендация и ревизия проверяются при записи голоса под существующей транзакционной блокировкой. Повторный анализ не изменяет ранее принятые решения и связанные задачи.
- Строгий контракт v1 расширен одним значением без изменения схемы PostgreSQL, формата OpenPGP, Passkey и контрольных сумм. До выкладки необходима отдельно согласованная установка совместимого bundle подписывающей службы.

## 1.5.0 — TASK-BILLOK-018

- Автоматическое восстановление OpenPGP после загрузки VPS дополнено устойчивой фиксацией подтверждённого поколения, уведомлением владельца через существующую очередь SMTP и пояснениями состояния в закрытой панели.
- Импорт анализа больше не требует ручного ввода SHA-256: проверенная подписанная оболочка остаётся источником контрольной суммы, сохранены подтверждение Passkey и проверки повторного импорта.
- Расширены допустимые имена входящих контейнеров, включая кириллицу, пробелы, точки и .json.gpg. Правила чтения и очистки согласованы, сохранены квоты и проверка файлов.
- Обновление двух установленных root-helper требует отдельного согласования до эксплуатационной приёмки. Схема БД, формат контейнера v1, CI, Docker, SFTP и действующая архитектура хранения ключей не изменены.

## 1.4.3 — TASK-BILLOK-014

- Исправлено отображение статуса канала ShareTab: защищённый запрос проверяет актуальный снимок и подтверждённую запись PostgreSQL вместо локальной переменной отдельной сборки Next.js. Различаются отключённый канал, ожидание, успешная проверка и ошибка; сохранены последняя успешная дата, защита от отката и недельное расписание.

## 1.4.2 — TASK-BILLOK-016

- Подготовлено штатное обновление снимка сборщика после успешной выкладки BillOK при несовпадении SHA, с повтором в следующем цикле и сохранением недельного расписания и всех защит. Установка отдельного обработчика systemd требует согласования.
- В защищённом обмене показаны путь SFTP на VPS, копирование пути, правила атомарной доставки контейнера и явное обновление списка входящих файлов.

## 1.4.1 — TASK-BILLOK-015

- Исправлена привязка OpenPGP-операций к проверенному входу Passkey: штатное обновление JWT больше не сбрасывает задание. Независимые входы, отзыв, TTL и одноразовые доказательства изолированы; прочие действия владельца сохраняют прежнюю привязку.
- Названия полей и важных статусов в криптографическом интерфейсе выделены полужирным; полные отпечатки и SHA-256 сохранены.

## 1.4.0 — TASK-BILLOK-013

- Добавлен операторский механизм проверки новых ревизий ShareTab только на чтение, первичный реестр 54 коммитов и правила выборочного заимствования без автоматического изменения main или выкладки.

- Подготовлены строгий формат анализа с независимой проверкой SHA-256, календарные недельные выпуски, проверяемые операции изменения решений и формирования JSON-экспорта и текста почтового уведомления; подключение хранилища, интерфейса и доставки требует отдельного согласования.

- Добавлена серверная основа раздела «Обновления»: отдельные таблицы PostgreSQL, приём недельного снимка, очередь уведомлений, защищённые запросы анализа, решения и выгрузка. Подготовлены ограниченный приём пары входящих файлов и отдельная привязка Passkey; импорт остаётся заблокированным до криптографической интеграции. Production-миграция и настройка каналов требуют отдельного разрешения.

- Адаптированы внутренняя оболочка, файловый приём и привязка Passkey под один OpenPGP-контейнер; удалена открытая выгрузка голосования. Подготовлен внутренний адаптер GnuPG и проверен двусторонний обмен на временных ключах, включая отказ при отзыве. Активация требует доверенного реестра, изоляции и реального теста Kleopatra.

- Подготовлены реестр доверенных ключей, доказательство владения, отзыв и локальная блокировка через Passkey, раздельные криптографические службы, закрытые предпросмотр импорта и экспорт одного .gpg, журнал обмена. Эксплуатационное включение и миграция требуют отдельной приёмки.

- Исправлено сравнение открытых сертификатов в раздельных GnuPG-хранилищах; добавлена строгая проверка снимка голосования перед подписанием и сквозной QA-сценарий PostgreSQL, GnuPG, Unix IPC и ES256 WebAuthn.

- Учтён фактический профиль Kleopatra: SHA-512 для входящей электронной подписи и ограниченная некритическая нотация manu; SHA-256 исходных данных и строгие проверки сохранены.

- Усилены ограничения распаковки OpenPGP, безопасный аудит целей отказа, проверки отозванного Passkey, отказов криптослужб и повторного экспорта; добавлены мобильные QA-сценарии голосования и экранов обмена.

## 1.3.0 — TASK-BILLOK-012

- Обычные зарегистрированные пользователи могут менять собственный email после подтверждения действующим Passkey и подтверждения нового адреса. Для системного владельца запрет сохранён.
- При смене сохраняются UUID, ключи доступа и финансовые данные; старые сессии и доказательства восстановления аннулируются. Уведомление на прежний адрес отправляется через зашифрованную очередь, события фиксируются в журнале безопасности.
- Добавлены изолированные таблицы запросов и уведомлений; production-миграция требует отдельного согласования.

## 1.2.0 — TASK-BILLOK-011

- Список приглашений в панели владельца представлен вертикальными карточками с датой и временем создания, окончания действия, использования и отзыва.
- В журнале безопасности добавлены текущие сведения об учётной записи, сокращённый UUID с раскрытием и копированием, точный серверный фильтр по UUID и дозагрузка всей отфильтрованной истории.

## 1.1.2 — TASK-BILLOK-010

- Исправлено отображение журнала аудита и событий безопасности: вертикальные записи, русские названия, даты и точное время без горизонтальной прокрутки и обрезания.
- Отображается сохранённый срок действия и время отзыва приглашения без раскрытия кода. Исправлена дозагрузка записей с сохранением предыдущих страниц и повтором при ошибке.

## 1.1.1 — TASK-BILLOK-009

- Исправлено накопление временных PostgreSQL-томов после мобильного CI: идентифицированные контейнеры и именованные тома удаляются после тестов.
- Добавлена защищённая профилактическая очистка осиротевших QA-ресурсов в существующем механизме обслуживания ci-runner; пороги контроля дисков и защита других проектов сохранены.

## 1.1.0 — TASK-BILLOK-008

- В карточке версии владельца показываются задача, PR и подтверждённое время выкладки при наличии метаданных установленного SHA.

- Статистика всех ручных чеков по состоянию распределения; ошибки загрузки не выдаются за нулевое количество.
- Убраны избыточный индикатор соединения с БД и глобальная лента действий владельца; независимый мониторинг, аудит и пользовательская история сохранены.
- Очистка неиспользуемых технических записей отделена от статистики чеков; правила удаления не изменены.

## 1.0.0 — начало самостоятельного версионирования

- Первая собственная версия BillOK: ручное разделение чеков в RUB, Passkey, приглашения, группы участников, учёт поступлений и чаевых, отдельная вкладка ссылок.
- Переход от номера исходного проекта 0.8.0 к 1.0.0 не изменяет данные, авторизацию или расчёты.
- Правила последующих выпусков: [MAJOR.MINOR.PATCH](docs/versioning.md). Фактический выпуск определяется успешным развёртыванием проверенного main; наличие версии в ветке PR не означает публикацию.

## Архив истории upstream (ShareTab)

Следующий исторический материал относится к исходному проекту и не описывает текущие возможности BillOK.

ShareTab stopped publishing numbered (semver) versions after v0.8.0. Each push to `main` is now released as a build: see [GitHub Releases](https://github.com/sw-carlos-cristobal/sharetab/releases) (tags `build/YYYY.MM.DD.N`) for the commits in each build. This file is no longer updated per release; the section below summarizes notable changes since v0.8.0.

## Since v0.8.0 (rolling builds, 2026-05-08 through build 2026.09.26.5)

### Features

- Historical upstream SSO feature (#190): removed from BillOK. External identity providers and related account-linking code are intentionally unavailable; WebAuthn/Passkeys is the sole planned sign-in method.
- admin toggle and `DISABLE_GUEST_UPLOADS` env var to turn off guest receipt uploads and AI scans (#200)
- multi-currency expenses with automatic exchange-rate conversion (#149, #150)
- claim sessions (added in v0.8.0) gained switching between people, splitting an item between people, auto-splitting multi-quantity items, joining as a group that pays a proportional share, a finalize button, conflict detection on save, My Splits history for signed-in users, and claiming from a group receipt scan (#101, #102, #112, #113, #114)
- Venmo pay buttons on split results, claim pages, and group balances, for USD only and behind an admin toggle (#118, #119, #120, #121, #122)
- translations for the remaining untranslated group-page text (#136) and the admin dashboard (#137)
- commit hash shown in startup logs and the admin UI (#97)
- claim sessions: a person's identity now needs their token; personal links continue a session on another device, and rejoining under a taken name needs that person's link (#210)
- default Claude model for the `claude` and `meridian` providers is now `claude-sonnet-5` (#215)

### Bug Fixes

- enforce case-insensitive email uniqueness in the database (#194)
- guest claim sessions: retry transaction conflicts and stop cross-session aborts (#202); rate-limit `guest.joinSession` per person and per share token (#207)
- fresh Docker installs no longer crash-loop on the GuestSplit migration (#193)
- SQL migrations in `prisma/migrations/` run automatically on container startup (#139)
- Meridian receipt scanning restored in the Docker image; the OpenAI Codex default model is now `gpt-5.5`, since the backend rejects `gpt-5.4` for ChatGPT accounts; installs that saved `gpt-5.4` (the old `.env.example` and Unraid template did) must change it, see README Upgrading (#211)
- a Claude login that Claude Code cleared after a failed refresh is reported as expired, so the re-login button and expiry email appear (#217)
- security: 8 findings from a code review (#106), authorization checks on expense update/delete (#123), rate limits on guest split/claim creation (#124), HMAC-signed impersonation cookie (#125), Zod validation of JSON fields on financial paths (#133), fixes from a deep code audit (#157)

### Removed

- the `ocr` (Tesseract.js) receipt provider; nothing falls back to OCR any more (it used to be the automatic last resort, and the default was `openai,ocr`), so an install with no other working provider loses receipt scanning; `ocr` in `AI_PROVIDER_PRIORITY` is ignored (#143, #146)
- semver release scripts and workflows, replaced by per-push build releases and a manual promote-to-stable workflow (8cea7c7, b4013b4)

### Other Changes

- `GuestSplit.status` converted to an enum and an `updatedAt` column added; the SQL migration for it runs on container startup (#127, #139)
- strict TypeScript flags, Prettier, and lint hardening, with every gate in the required CI job (#165)
- Dependabot configuration: grouped npm minor/patch and Actions updates, plus Docker base image updates (#168)
- Docker image smoke test (`npm run test:docker`, `scripts/docker-smoke.sh`); `docker.yml` pushes an image only after it passes (#211, #216)

## [v0.8.0] - 2026-05-08

### Features

- shareable guest split sessions + save-for-later fix (#93) (447e8e8)
- add split line item for receipt item assignment (#92) (7123a68)

### Bug Fixes

- split item edge cases (rounded prices, index shift) (#94) (f52f2d0)
- security: resolve Dependabot alerts for @anthropic-ai/sdk and postcss (6e4c428)
- docker: remove BuildKit npm cache mounts causing EEXIST failures (13471b2)
- docker: copy tesseract.js transitive deps for OCR worker (0e82856)

### Other Changes

- test: add e2e tests for admin AI provider UI (#91) (9949850)
- chore(deps): bump icu-minify (#95), ip-address (#90), and @anthropic-ai/sdk (#89)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.7.0...v0.8.0

## [v0.7.0] - 2026-04-27

### Features

- i18n: propagate locale to all formatCents call sites (#87) (5266efd)
- admin: pagination, search, filtering, and sorting for admin tables (#86) (e159f09)
- admin AI provider testing, OCR tuning, and perf docs (#85) (68c9746)
- add ANTHROPIC_HEALTH_MODEL to Docker and Unraid templates (b3449a7)

### Bug Fixes

- reduce token drain from Meridian health poller (c02b9e9)

### Other Changes

- docs: add ANTHROPIC_HEALTH_MODEL to env example and README (0dcb0c7)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.6.2...v0.7.0

## [v0.6.2] - 2026-04-22

### Features

- auto-refresh Meridian OAuth tokens in health poller (#82) (344a4d0)

### Other Changes

- docs: fix stale claims, add i18n section, fix Docker env pass-through (d2490bb)
- docs: refresh GIFs for i18n, add admin dashboard demo (c95e607)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.6.1...v0.6.2

## [v0.6.1] - 2026-04-21

### Features

- add translations for 6 new languages (#79) (b27e4ee)
- Add Swedish translation (#80) (fd8ef57)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.6.0...v0.6.1

## [v0.6.0] - 2026-04-21

### Features

- add i18n multilingual support with next-intl (#77) (065eb0b)

### Other Changes

- chore(deps): bump hono in the npm_and_yarn group across 1 directory (#75) (b46eee9)
- Improve CI/CD release flow and add LLM-friendly repo commands (1b59885)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.5.12...v0.6.0

## [v0.5.12] - 2026-04-14

### Bug Fixes

- resolve admin mobile overflow and version drift on main (f8800f0)
- reduce Meridian and OpenAI Codex OAuth auth health check frequency (4e9f442)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.5.10...v0.5.12

## [v0.5.10] - 2026-04-13

### Features

- add OpenAI Codex OAuth support (#73) (481aad7)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.4.3...v0.5.10

## [v0.4.3] - 2026-04-06

### Other Changes

- docs: expand startup config summary with provider and auth readiness details

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.4.2...v0.4.3

## [v0.4.2] - 2026-04-06

### Bug Fixes

- add claude wrapper and persistent meridian auth (2a0aacc)

### Other Changes

- docs: add LOG_LEVEL and rate limit env vars to Unraid template (72a7a32)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.4.1...v0.4.2

## [v0.4.1] - 2026-04-06

### Bug Fixes

- wrap expense+assignments+activity in single transaction for atomicity (#47) (c6e7213)
- invalidate AI provider cache on extraction failure and retry (#46) (8e5fc3a)

### Other Changes

- test: cleanup e2e tests, add guest remapping regression, and retry dedup test (#50, #53, #54, #55, #56, #59) (35c0e4e)
- test: make registry fallback test deterministic and add cache transition tests (#48, #52, #57) (99bd537)
- docs: update AI provider docs, add OPENAI_MODEL/MERIDIAN_PORT, and v0.4.0 changelog (#60, #61, #62, #63, #64, #65, #66) (390e47e)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.4.0...v0.4.1

## [v0.4.0] - 2026-04-05

### Features

- add OCR receipt scanning fallback via Tesseract.js — no API key needed (24febc7)
- comprehensive OCR parser improvements and 50 unit tests (a0ad840)
- OCR image preprocessing and distorted receipt tests (26596c2)
- add receipt ownership (uploadedById) to fix cross-user access (9943c71)
- add mock AI provider and SMTP server for CI testing (7e02ec5)

### Bug Fixes

- separator-aware date disambiguation and undefined for unparseable dates (#45, #49) (37c75ed)
- invalidate AI provider cache on extraction failure and retry (#46) (8e5fc3a)
- wrap expense+assignments+activity in single transaction for atomicity (#47) (c6e7213)
- normalize receipt dates to ISO YYYY-MM-DD format (#33) (7e8815b)
- validate assignment indices before blank-name filtering in createSplit (9b1afe6)
- batch receipt item assignments with deleteMany+createMany in transaction (#30) (7a45f82)
- make OpenAI model configurable via OPENAI_MODEL env var (#27) (f900245)
- make Meridian port configurable, validate health in isAvailable (#26) (f3c0b35)
- retryProcessing now actually reprocesses the receipt (#28) (239d0a0)
- validate payer, assignees, and item IDs in receipt-to-expense (#17) (ee8b904)
- filter blank names and remap indices in guest.createSplit (#38) (ee5a937)
- block receipt-to-expense creation on archived groups (#39) (097b071)
- scope OCR O→0 normalization to price context only (#32) (2e2e26e)
- validate OPENAI_API_KEY before constructing provider (#24) (0c1f65f)
- data integrity — dedup items, preserve on failure, fix tax split, reject negative prices (7f0354d)

### Security

- fix 6 vulnerabilities in upload, AI, and guest flows (35613f7)
- address CI audit and secret-handling review feedback (eed32fd)

### Tests

- add guest API security tests and OCR regression tests (#43, #20) (584c7e0)
- add 10 photorealistic receipt OCR tests (dbb8bc0)
- add 22 real-world receipt images for OCR testing (384af46)
- add fallback test for isAvailable() returning false (#35) (093de26)

### Other Changes

- refactor: extract normalizeDate to its own module for testability (1526138)
- perf: cache AI provider with 60s TTL to avoid repeated isAvailable() calls (#31) (ff6258f)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.3.0...v0.4.0

## [v0.3.0] - 2026-04-01

### Features

- add server logs viewer to admin dashboard (1f9f84f)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/v0.2.0...v0.3.0

## [v0.2.0] - 2026-04-01

### Features

- add release workflow with semver and changelog (b9fb31d)
- print config summary on container startup (6ecfa16)
- add ADMIN_EMAIL to Unraid template (ae4ec66)
- add admin dashboard with system health, user/group management, and storage stats (0bdb57d)
- add receipt rescan with user correction prompt (478a293)
- add group archiving with toggle filter and full test coverage (9964b37)
- embed Meridian proxy for Claude Max receipt scanning; remove claude-sdk (9021488)
- add Meridian proxy support for fast Claude Max receipt scanning (0570af3)
- allow editing and deleting placeholder members (c21ccd9)
- add From/To fields to settle-up dialog (2341b59)
- add zoom and pan to receipt image viewer (ae1df47)
- mount Claude credentials file for auto-refreshing claude-sdk token (777a34c)
- add "Forgot password?" link on login page (f00ab38)
- add password change flow on settings page (0771ef9)
- allow logged-in users to access guest split flow (3219d5f)
- add dev-start.sh for local development without Docker (6748ed8)
- add dev-stop.sh to stop local postgres cluster (a656f93)
- emerald theme with dark mode, per-person dashboard debts, group search, and sticky sidebar (22eff3f)
- add guest bill splitting, shareable links, magic link auth, and humorous loading messages (e6fb149)
- add expense edit page (56c00f9)
- add structured JSON logging for Docker container logs (047ef96)
- add receipt image preview and editable items (7339b3a)
- add pending receipts and placeholder members (350725f)
- add claude-sdk provider using Agent SDK for Max/Pro subscriptions (e5986a3)
- fix Claude OAuth with anthropic-beta header + add test receipt (86e8271)
- add Claude OAuth token support for AI provider (8b018fa)
- bundle PostgreSQL inside Docker container (all-in-one) (c43e486)
- add Unraid template, image serving, and Docker hardening (Phase 6) (52d8178)
- add PWA support, mobile nav, auth middleware, and seed data (Phase 5) (6f60a51)
- add settlement UI and AI receipt scanning (Phases 3+4) (94d8d65)
- implement Phase 1 (foundation) and Phase 2 (groups & expenses UI) (361c2ed)

### Bug Fixes

- stabilize admin and receipt-ui e2e tests (e84df7b)
- admin e2e test CI compatibility (19e5cfc)
- resolve build type error in getReceiptItems return type (811d2a7)
- address code quality and logic issues from codebase review (3dedee9)
- address security vulnerabilities, bugs, and code quality issues (58ecc5e)
- resolve remaining CI test failures (18a6e60)
- resolve CI test failures from group pagination (4827f24)
- expense list icon consistency, group pagination, and e2e test cleanup (071ca29)
- improve not-found UX, percentage split pre-fill, and back button navigation (c581d88)
- resolve infinite re-renders, nativeButton warnings, and settle dialog pre-population (5af854e)
- sidebar shows 'User' instead of name after profile update (e479339)
- resolve CRLF line endings in entrypoint; enforce LF for shell scripts (c4b8867)
- make credentials writable so SDK can auto-refresh expired tokens (132bb5e)
- resolve relative UPLOAD_DIR paths; fix settle dialog test selector (3728fdf)
- update 6 failing e2e tests to match current UI (6908e24)
- restore credentials symlink for meridian; add pending receipt delete button (43d9327)
- show user name in sidebar; optimize claude-sdk scan turns (5c28a68)
- redistribute expense shares when a placeholder member is removed (e2d95c7)
- pre-populate name field on settings page from session (4592996)
- restore o+x on /root dirs and chmod 644 credentials on every start (acd2e57)
- symlink claude credentials into nextjs home dir (9ddabf0)
- also chmod /root and /root/.claude dirs for nextjs traversal (be8faa1)
- chmod credentials file so nextjs user can read it (29c4803)
- bundle claude-agent-sdk in standalone and set HOME for nextjs user (28d999a)
- suppress Turbopack NFT tracing warning for resolve() calls (45e5891)
- install claude CLI in Docker image for claude-sdk AI provider (980d20a)
- mount Claude credentials as rw so SDK can refresh expired tokens (304710f)
- make auth rate limit configurable to prevent CI test failures (c9fceef)
- chown uploads dir on startup to fix receipt upload permission error (8340fc4)
- use 127.0.0.1 in HEALTHCHECK to avoid IPv6 resolution failure (d14843b)
- remove stale PostgreSQL PID file on container restart (e874f52)
- update Unraid community template with missing env vars and correct repo URLs (bb64048)
- tag image as sharetab:latest and fix postgres permissions on bind-mounts (d2fb05a)
- make Docker build work on Unraid with Prisma 7 (cb3175c)
- run prisma generate on startup to ensure client is up to date (e564d7c)
- remove --skip-generate flag, not valid in Prisma v7 db push (52859d4)
- support running dev scripts as root via postgres OS user delegation (83df5c4)
- move cleanup trap, add pg_isready timeout, fix executable bits (84b15e3)
- enable implicit TLS for SMTP port 465 in email provider (bbe1148)
- resolve sidebar Dashboard link test on expense edit page (5430300)
- resolve last 3 test failures from design/responsive changes (2298c66)
- remove fixed max-width that caused content clipping with sidebar (a643d44)
- mobile scroll and desktop content clipping (cfa869d)
- responsive layout improvements for all viewport sizes (75e78cf)
- use h-dvh for sidebar height and add responsive layout regression tests (8355035)
- make card grids responsive to actual available content width (f7dad41)
- prevent main content overflow on narrow browser windows (7b823fe)
- prevent sidebar bottom section from being cut off on short viewports (be427ba)
- hardcode Inter font stack in CSS theme instead of referencing CSS variables (9bbca79)
- resolve Base UI warnings, infinite re-render in expense form, and flaky e2e tests (f77aa1b)
- sidebar and mobile menu navigation on pages with forms (22e8887)
- back button navigation on expense pages (f7315f9)
- increase timeout for AI receipt tests — all 5 pass (73f0c21)
- upgrade OAuth model to claude-haiku-4-5 (494c1ed)

### Other Changes

- ci: add ADMIN_EMAIL to test workflow for admin page tests (4931adb)
- docs: add screenshots and visual demo to README (fca6012)
- docs: update CLAUDE.md and README.md with current state (4d6e339)
- docs: update .env.example with all available env vars (5d54f1b)
- test: add integration tests for balance calculation and AI provider registry (25236a2)
- test: add Vitest unit tests for core utility modules (efc17d6)
- refactor: distribute regression tests into feature files; update .env.example (03b47c1)
- test: add regression tests for exploratory testing fixes (4a3819b)
- test: add e2e test for profile name update reflecting in sidebar (051f09e)
- docs: update README and CLAUDE.md with recent features (4588a02)
- refactor: centralize upload dir resolution into getUploadDir() (803599f)
- ci: split test and docker build into independent workflows (ac760a0)
- ci: cancel in-progress runs when new code is pushed (76c1b66)
- test: add password change/forgot password tests + CI test pipeline (b86dcfd)
- ci: add GitHub Actions workflow to build and push Docker image to GHCR (457c3c7)
- docs: add AUTH_TRUST_HOST and email magic link vars to README (f77d487)
- docs: add local dev setup implementation plan (f8af25d)
- docs: add local dev setup design spec (e1cfe34)
- test: add e2e tests for magic link auth flow (8d4e316)
- test: add e2e tests for guest bill split feature (d82c1ee)
- docs: document responsive layout architecture and testing practices (3edf700)
- test: add live viewport resize regression tests (4b5bdfe)
- refactor: switch card grids to container queries and auto-fit (a535873)
- test: add e2e tests for groups search and filter (9c563b7)
- test: add e2e tests for placeholders, pending receipts, and item editing (708b179)
- test: complete all Playwright e2e tests (120 tests, 16 suites) (250c6ef)
- test: add comprehensive API and edge case e2e tests (223c127)
- test: add Playwright e2e tests covering functional test cases (d43f1f0)

**Full Changelog**: https://github.com/sw-carlos-cristobal/sharetab/compare/92b5f884079ffdf8ecf776d36364cce52e434216...v0.2.0

The entries for v0.6.2 and earlier came from the semver release process, which used [Semantic Versioning](https://semver.org/) and [Conventional Commits](https://www.conventionalcommits.org/) and was retired after v0.8.0. The v0.7.0 and v0.8.0 entries were reconstructed from git history.
