# TASK-BILLOK-023 — разделение ролей PostgreSQL

Issue #65, PR #68, PATCH 2.1.0 → 2.1.1.

## Границы

Этот документ и генератор SQL не дают разрешения на изменение работающей
БД. Ни приложение, ни обычный deployer, ни CI не запускают этот SQL.
Установка root-кандидата, merge и PUBLIC согласуются отдельно. #64
отменена владельцем: не восстанавливать исторические архивы. Обычный
серверный backup, маркер TASK-021 и запрет отката на 1.7.0 сохраняются.

Оба кластера PG16.14 изолированы. На 05.12.2026 исходная роль каждого
кластера — единственный bootstrap superuser с владением БД, объектами и
расширением plpgsql; явных прикладных ACL и RLS нет. Production — 49
таблиц, test — 26. Не обновлять тестовую схему в этой задаче.

## Целевая модель

| Среда      | Владелец и администратор | Прикладной LOGIN |
| ---------- | ------------------------ | ---------------- |
| Production | billok_prod_admin        | billok_prod      |
| Test       | billok_test_admin        | billok_test      |

Администратор сохраняет исходный bootstrap OID 10, SUPERUSER и владение
всеми объектами, в том числе системными. Переименование выполняется из
отдельной временной локальной роли, а не через REASSIGN OWNED.
Администратор не имеет пароля, не допускается по TCP, в том числе
loopback и replication; Unix socket — peer, только OS postgres внутри
конкретного DB container. Не предоставлять доступ к этому контейнеру
приложению или другим сервисам. Root оператора может выполнить
docker exec -u postgres. Временная роль удаляется после приёмки.

Прикладной LOGIN сохраняет имя и действующий SCRAM-verifier (копируется
внутри транзакции). Прежний root-secret и DATABASE_URL не меняются.
NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS,
NOINHERIT, без членств. TCP — SCRAM только к своей БД; локальный
socket приложения сохраняет действующий trust для штатного root
controller backup/start guard. CONNECT только к своей БД, без TEMP и
CREATE; USAGE public, SELECT/INSERT/UPDATE/DELETE прикладных таблиц,
EXECUTE существующих обычных функций и USAGE enum; без grant option,
TRUNCATE, REFERENCES, TRIGGER и DDL. SessionSecurityCutover — SELECT only.
Не вводится RLS и не утверждается, что ограниченная DB-роль заменяет
проверку прав пользователей приложения. Компрометация прикладной роли
по-прежнему опасна для всех доступных ей прикладных строк.

Будущие изменения схемы выполняются отдельно через администратора.
Новые таблицы/типы/функции получают явно согласованные ACL, не
автоматический grant на неизвестные объекты. Старые переходные DDL и
мигратор TASK-021 повторно не запускаются. Обычный billokctl backup
остаётся под прикладной ролью, с существующим исключением временных
таблиц. Схема, триггеры, constraints, данные и ключи приложения не
изменяются. DB schema dump --no-owner --no-acl остаётся эквивалентным.

## Точный SQL и конфигурация для review

scripts/ops/billok-db-privileges.py — чистый генератор, без сетевого или
Docker доступа и без передачи пароля в аргументах. Допустимы только
prod/test; численность таблиц, OID, исходные ACL и структура проверяются
на сервере. SQL использует локальную транзакцию, ограниченные тайм-ауты,
не печатает verifier. Доступ администратора проверяется заново после
каждой смены этапа. Не отправлять сырой SQL-лог с данными в чат.

Команды генерации (не выполняют изменений):

    python3 scripts/ops/billok-db-privileges.py test prepare
    python3 scripts/ops/billok-db-privileges.py test quiesce
    python3 scripts/ops/billok-db-privileges.py test split
    python3 scripts/ops/billok-db-privileges.py test verify
    python3 scripts/ops/billok-db-privileges.py test resume
    python3 scripts/ops/billok-db-privileges.py test revert
    python3 scripts/ops/billok-db-privileges.py test cleanup
    python3 scripts/ops/billok-db-privileges.py test cleanup-reverted
    python3 scripts/ops/billok-db-privileges.py test hba
    python3 scripts/ops/billok-db-privileges.py test ident

Для production используется prod. Root-кандидат должен встраивать
точные проверенные байты генератора; не исполнять загруженный из
изменяемой ветки скрипт автоматически. HBA: prepend результата hba
к исходному pg_hba.conf; ident: append результата ident к исходному
pg_ident.conf. Не менять глобальные настройки, прочие контейнеры, Docker
сети, секреты, образ или том. Проверить реальные SHOW hba_file/ident_file
и отсутствие неизвестных include/ACL; при несовпадении остановиться.

## Порядок root-операции (требуется отдельное разрешение)

1. Сверить точный установленный SHA и CI main 5/5, версию 2.1.0 до
   выпуска, PRIVATE (WG 200, внешний 404), health обеих баз, неизменные
   хеши billokctl и deployer после отмены #64. Проверить нет pending
   миграции/смены доступа. Захватить существующий .release.lock, остановить
   только BillOK timer, убедиться, что deployment не работает. Сохранить
   root-only журнал/receipt с фазой, исходными хешами, backup и исходным
   состоянием таймера. После interruption не повторять процедуру вслепую.
2. Начать с test, затем prod. Test не должен иметь других клиентов.
   Для prod создать свежую штатную резервную копию (контрольная сумма
   и TOC); остановить только BillOK через существующий controller.
   Захватить .task021-controller.lock после завершения controller stop,
   не вызывать controller повторно, удерживая его lock. Подтвердить
   отсутствие клиентов, принадлежность сети/тома и остановку приложения.
   Сохранить копии HBA/ident и read-only метаданных ролей, ownership,
   schema/data fingerprint без вывода секретов. Если другой клиент
   обнаружен, не продолжать и не завершать неизвестные подключения.
3. Только из root-кандидата: атомарно установить добавления HBA/ident
   в собственном DB container, прежние файлы сохранить, reload.
   Проверить parsed HBA/ident без ошибок. Проверить SCRAM прежним
   root-secret через защищённый stdin (не CLI/env образа, не журнал);
   неправильный пароль должен отклоняться. Выполнить prepare под
   исходной ролью через socket. Проверить временный peer login от OS
   postgres и отказ TCP/неподходящему OS user.
4. Выполнить quiesce под billok_role_transition: отдельный COMMIT
   NOLOGIN исходной роли. Проверить отсутствие старых backend и отказ
   нового входа. Затем split под временной ролью; одна транзакция
   сохраняет OID владельца, создаёт новый LOGIN и выдаёт строго
   перечисленные права. Не разрешать старому superuser backend
   пережить переименование. Ошибка до COMMIT не оставляет частичный
   split. После неизвестного ответа COMMIT выяснить состояние по OID
   и ролям, не повторять автоматически.
5. Verify под новым admin peer, проверить реальный TCP SCRAM и
   отрицательные права, сохранение schema/data hashes, marker, PG
   health и проверяемый pg_dump. Пока приёмка не завершена, сохранять
   временную локальную роль для отката, включая проверку запуска
   приложения на следующем шаге. Удалить её cleanup только после
   подтверждения окончательного состояния. В случае ошибки до split
   использовать resume и cleanup-reverted; после split при остановленном
   приложении и отсутствии app/admin backend — revert под временной
   ролью, затем cleanup-reverted под исходной. Восстановить исходные
   HBA/ident из сохранённых байтов, reload, проверить старый login.
   Откат SQL возвращает исходные эффективные ACL, не обязательно
   представление NULL для default ACL; перед повтором нужен новый
   аудит. Данные не восстанавливаются из архивов и не откатываются.
6. Освободить controller lock перед штатным start/health/backup.
   Подтвердить PRIVATE, точный running SHA, обе изолированные БД,
   работу Passkey и контрольные суммы данных. Затем выполнить cleanup
   под новым admin peer и повторно verify: ровно две постоянные роли,
   административная и прикладная. Возобновить только BillOK timer после
   безопасного результата. Если start неуспешен, снова остановить
   приложение, захватить controller lock и проверить отсутствие
   клиентов перед обратным SQL. Если состояние
   неопределённое или откат не подтверждён, оставить таймер остановленным,
   не открывать PUBLIC, передать root-оператору фазу и путь receipt.
   При reboot в незавершённой фазе требуется проверка состояния перед
   ручным start; существующий deployer не является recovery manager.
   Точный root-исполнитель и его hash предъявляются отдельно.
7. Полный CI 5/5, согласованный merge, подтверждённая PRIVATE-выкладка
   2.1.1, проверка фактических ролей и следующий штатный tick. Только
   после приёмки #65 closed/completed; PUBLIC — отдельное решение.

## Воспроизводимая изолированная QA

На выделенном ci-runner, Node.js 22.23.4, локальный образ postgres:16-alpine,
проверенный исторический commit 04b6fed91f2ea0e5dee481482425041bb936633c.
Никаких production данных/секретов. Синтетическая схема из Prisma и
действующих SQL guards, отдельно 49 и 26 таблиц. Историческая модель
приближает test shape, а не доказывает побайтовое равенство живой test БД.

    BILLOK_QA_FIXTURES=1 bash scripts/qa-db-privileges.sh

Уникальные временные контейнеры без сети/портов и без production volumes,
синтетические пароли. Проверяются точный SQL, peer и SCRAM, NOLOGIN
и pre-split resume, ошибка в split/rollback, запрещённые полномочия,
DML, owner/guest guards, Passkey-строка, финансовые значения и SHA
прикладных строк, schema dump, backup/restore в отдельный контейнер,
обратный SQL и cleanup. Прикладные проверки не заменяют реальный
WebAuthn: для этого отдельный вариант на standalone-сборке.

    BILLOK_QA_FIXTURES=1 bash scripts/qa-db-privileges.sh --browser PATH_TO_EXTRACTED_NGINX

Требуется свежая standalone-сборка и Chromium/Playwright image
v1.64.1-noble. Вариант запускает отдельный синтетический PG16
billokqa, тот же SQL с QA-именем роли, затем browser container
в его network-none namespace. Проверка существующей fixture identity
billokqa не ослабляется, вход использует настоящий виртуальный Passkey,
гостевые сценарии — HTTPS, два чека, SSE и мобильные ширины. Маркер
заранее создаёт администратор; ограниченная роль его не меняет.
