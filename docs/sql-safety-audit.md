# Аудит SQL — TASK-BILLOK-029 (#78)

База аудита: main `ee6f13355550d5c4499f616403b7a45449683252`, версия 2.4.1.
Статический анализ и адресные тесты, не доказательство отсутствия всех возможных уязвимостей.
На production запросы с тестовыми данными не выполнялись.

## 1. Прикладные пути

Prisma ORM передаёт значения через драйвер. Проверены raw API, прямые клиенты,
параметры, шаблоны, композиция SQL и обёртки. В исходной версии 28 вызовов
queryRawUnsafe получали значения отдельно от статической строки SQL; подтверждённой
инъекции в этих вызовах не обнаружено. Они заменены на параметризованные теги без
изменения условий, порядка блокировок и транзакций.

| Файл (относительно src/) | Исходных unsafe | Происхождение параметров |
| --- | ---: | --- |
| server/trpc/routers/admin.ts | 7 | Идентификаторы пользователей и действия администратора |
| server/lib/owner-passkey-action-approval.ts | 4 | Идентификаторы владельца и сохранённых запросов |
| server/lib/passkey-email-recovery.ts | 3 | Нормализованный email, идентификаторы из БД |
| server/lib/passkey-login.ts | 3 | Идентификаторы пользователя и сессии |
| server/lib/owner-passkey-management.ts | 2 | Владелец и учётные данные |
| server/lib/owner-user-admin.ts | 2 | Идентификаторы управляемого пользователя |
| app/api/admin/impersonate/route.ts | 2 | Идентификаторы проверенной сессии и пользователя |
| app/api/admin/export/route.ts | 1 | Идентификатор владельца |
| app/api/guest/[token]/events/route.ts | 1 | Проверенный гостевой контекст, идентификатор |
| server/lib/owner-passkey-add.ts | 1 | Идентификатор владельца |
| server/lib/passkey-account-limit.ts | 1 | Идентификатор пользователя |
| server/lib/revoke-account-auth.ts | 1 | Идентификатор пользователя |

Остальные raw-пути: app/api/health/route.ts; server/lib/account-session-binding.ts,
browser-enrollment.ts, browser-request-proof.ts, browser-session-maintenance.ts,
email-change.ts, group-balances.ts, group-delete.ts, group-receipt-participation.ts,
impersonation-session.ts, live-guest-presence.ts, owner-bootstrap.ts,
placeholder-merge.ts, receipt-cleanup.ts, upstream-session-binding.ts,
upstream-storage.ts, user-email.ts, verified-account-request.ts,
verified-guest-request.ts; server/trpc/routers/expenses.ts и receipts.ts.
Все используют статические SQL-теги либо параметризованную композицию.
В receipt-cleanup.ts список идентификаторов передаётся через Prisma.join(ids);
unusedReceipts(cutoff) возвращает Prisma.sql с фиксированной структурой и
параметром даты; сортировка статическая, лимит параметризован. В owner-bootstrap.ts
вызов advisory lock использует константу. Прямых драйверов SQL в рабочем src нет,
кроме штатного PrismaPg-адаптера. Prisma.raw в рабочем коде не используется.

Происхождение значений: HTTP/tRPC, URL и гостевые ссылки, формы и JSON, заголовки,
проверенные сессии, сохранённые в БД идентификаторы, email, даты, списки и лимиты.
Валидация и проверка прав не заменяют параметризацию; сохранённое значение
остаётся недоверенным и при повторном использовании. Структура SQL не выводится
из этих аргументов. Переменные окружения задают соединение, не текст запросов.
Проверенные условия доступа и финансовые расчёты не изменены.

## 2. Служебные и тестовые исключения

| Путь | Классификация и граница доверия |
| --- | --- |
| scripts/ops/session-security-cutover.ts | Имена таблиц и фильтры из фиксированных списков; quoted проверяет формат имён; DDL из утверждённого файла, проверяемого хешем, значения маркера параметризованы. Закреплённый файл. |
| scripts/ops/billok-db-privileges.py | Закрытые фазы prod/test, фиксированные роли; динамический DDL для каталожных идентификаторов через format %I, для литералов через %L. Административный переход, не HTTP. |
| scripts/ops/upstream_release_migration.py, upstream_implementation_migration.py | Проверка идентификаторов БД/ролей, утверждённые имена объектов, точные хеши миграций, транзакции. Не изменены. |
| scripts/ops/upstream_implementation_pg_ci.py | Изолированная QA-БД, снимки таблиц из закрытого списка. Закреплённый файл. |
| scripts/qa-db-privileges.py | SQL доверенного модуля ролей и фиксированных фаз, имена таблиц получены через quote_ident из каталога изолированной БД. |
| scripts/qa-group-receipt-migration.mjs | Параметры pg, статический SQL для проверки каскада вместо склейки имён из фиксированного списка. |
| scripts/qa-upstream-flow.test.ts | Закреплённый QA-файл: DDL из фиксированной миграции upstream_review_implementation.sql и статические CREATE/DROP тестовых триггеров/функций на одноразовой БД. Исполнение DDL через unsafe API не допускает HTTP-значений, не переносить в приложение. |
| scripts/qa-guest-browser-session.ts, qa-guest-person-secret-roundtrip.ts, qa-user-uuidv4-postgres.ts | Raw-вызовы заменены на теги (включая статические SAVEPOINT); тестовые значения параметризованы. |
| scripts/qa-email-change-postgres.ts, qa-fresh-session-security.ts, qa-browser-view-run.mts, qa-private-proxy-smoke.mts, qa-session-security-cutover.mts, qa-implementation-migration.mjs, qa-upstream-release-migration.mjs | Изолированные тестовые БД, фиксированный DDL/миграции, значение отдельно от текста запросов или доверенная тестовая конфигурация. |
| scripts/ops/upstream_release_patch.py, upstream_release_pg_qa.sh, upstream_release_migration_test.py | Утверждённые источники миграций и тестовые обёртки; не пользовательский SQL. |
| scripts/ops/billok-data-backup.py, scripts/docker-smoke.sh, scripts/test_billok_container_isolation.py, ops/ci-runner/billok-qa-resources.py | Фиксированные служебные запросы и аргументы команд; SQL для проверки метаданных или тестового состояния. Восстановление обрабатывает доверенный архив, не пользовательский ввод. |
| prisma/migrations, prisma/after-push, SQL-фикстуры | Исторические и статические DDL/DML, триггеры EXECUTE FUNCTION; не изменены. |
| Docker, CI workflow | Штатные миграционные/QA-команды; закреплённые файлы и исторические переходы не изменены. |

При появлении динамического идентификатора его источник должен быть ограничен
закрытым отображением на константы либо безопасным API идентификаторов.
Исключения выше не являются разрешением на новый raw SQL: при изменении источника
DDL, набора идентификаторов, прав или доверенной границы обязателен повторный аудит
и отдельное согласование закреплённых файлов.

## 3. Установленные компоненты (read-only)

CI-runner: установленные `/usr/local/sbin/ci-runner-cleanup`,
`billok-qa-resources.py`, `billok-retention.py`, `billok-buildkit.py`
совпали с соответствующими файлами ops/ci-runner по SHA-256.
SQL из них обнаружен только в billok-qa-resources.py: фиксированная проверка
pg_stat_activity для собственного QA-контейнера.

Production: `/usr/local/sbin/billokctl` прочитан, его SQL — фиксированные
проверки структуры и маркера безопасности; pg_dump/pg_restore получают фиксированные
аргументы, содержимое резервных копий не читалось. SHA-256:
`01dd9319da24af5177c8f5bba7d3c49611f277c6a43c17f0a6a937679e671a5e`;
точный утверждённый исходник этого варианта не найден в main, совпадение не заявляется.
`/var/lib/billok-deploy/upstream_implementation_migration.py` совпал с исходником:
`46cbb6bacb7cf82e99f8661909e6e0ff1becf8eaaa2be32b55e2a3361335ed9a`.
`billok-deploy.py` и `upstream_release_migration.py` в /var/lib/billok-deploy
недоступны Unix-пользователю агента; их установленные версии не проверены.
Другие root-компоненты вне доступных путей не проверены. Права не менялись,
секреты не запрашивались, соседние проекты не затронуты. Для расширения аудита
нужен утверждённый read-only доступ либо предоставленный владельцем проверяемый
отчёт о соответствующих файлах и хешах; обход защиты не допускается.

## 4. Регрессионный контроль

scripts/check-sql-safety.ts анализирует TypeScript AST рабочего src; включён в
штатный npm run lint. Проверяются raw-методы, псевдонимы, литеральные вычисляемые
имена, заимствование методов, Prisma.raw, небезопасные вызовы вместо тегов и
прямые SQL-клиенты. Отдельные положительные и отрицательные тесты проверяют
работу анализатора. Он консервативный, не заменяет проверку потоков данных,
не анализирует произвольный runtime-код и отделяет тесты от приложения.
Проверка реального PostgreSQL использует одноразовый локальный кластер,
синтетические значения и отдельную роль приложения; проверяет сохранённые
нестандартные идентификаторы/email, блокировку и отзыв состояния входа без
изменения чужого пользователя. Полный CI и эксплуатационная приёмка фиксируются в PR.
