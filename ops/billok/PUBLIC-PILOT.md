# TASK-BILLOK-020 — согласуемая подготовка публичного пилота

Статус: **REVIEW ONLY**. Не включать PUBLIC, не применять root-патч и не менять
рабочие vhost без отдельного согласования владельца. Основание: Issue #57.
main 2.0.1, SHA b5b0af07a339637da193a846be77cf479e6a3559, CI #47360015067 5/5.
Плановый выпуск 2.1.0 MINOR.

## Изменяемые компоненты

- `/etc/nginx/conf.d/billok-pilot-common.conf` — только уникальные map и формат
  журнала BillOK; поля time/status/duration/bytes, никаких URI, cookies, IP,
  Referer или пользовательских заголовков.
- `/etc/nginx/sites-available/billok-private.conf` — прежние WG IPv4 80/443,
  тот же TLS, upstream 127.0.0.1:3000, таймаут SSE 180 с.
- `/etc/nginx/sites-available/billok-acme.conf` — PRIVATE, внешний HTTP только
  ACME, остальное 404. `billok-https.conf` — PUBLIC, внешний IPv4 80/443,
  HTTP 308 с ACME-исключением, TLS 1.2/1.3, действующий сертификат, upstream
  127.0.0.1:3000, realtime без буферизации и proxy cache.
- В обоих HTTPS: канонический Host, очищенные CF-Connecting-IP/Forwarded и
  переопределённые X-Real-IP/X-Forwarded-*, доверие realip только unix socket,
  ограничение тела 2 МиБ, no-referrer, HSTS, nosniff, DENY, без X-Powered-By.
  Ошибки Nginx по запросам не пишутся с секретами (error_log /dev/null emerg);
  обезличенные статусы/длительность и штатный аудит приложения сохраняются.
  Это осознанное изменение диагностического журнала, требуется согласие.
- `/etc/nginx/sites-enabled/billok-private.conf` остаётся постоянным symlink.
  Единственный переключаемый symlink `billok-acme.conf` указывает на
  одноимённый PRIVATE vhost либо `billok-https.conf`. Второй public symlink
  запрещён. Никаких изменений чужих vhost, mta-sts, DNS, firewall, Docker,
  схемы, CI, зависимостей или доступа SentinelX.
- `/var/lib/billok-deploy/access-mode` — root:root 0600, ровно PRIVATE или
  PUBLIC с LF. Неизвестный/отсутствующий режим, изменённые шаблоны, несовпадающий
  symlink и pending блокируют обычное развёртывание. Режим не вычисляется
  по HTTP и не меняется новым релизом.
- `/var/lib/billok-deploy/billok-deploy.py` — точечный root-патч
  `deployer-public-mode.patch`, без изменений CI 5/5, backup, SHA, schema,
  metadata, upstream refresh и обычной совместимости.
- Предлагаемый отдельный root-owned Certbot deploy hook:
  `/etc/letsencrypt/renewal-hooks/deploy/50-billok-reload-nginx`.
  Кандидат `ops/billok/certbot-billok-deploy-hook.py` реагирует только на
  точный RENEWED_LINEAGE billok.ru и единственный SAN billok.ru, проверяет
  общий release lock/pending, nginx -t и лишь затем reload. Не вызывает
  certbot, не меняет чужие сертификаты и не перезапускает Nginx. Перед
  установкой проверить существующие общие hooks без вывода секретов;
  специализированный hook текущим root preflight не обнаружен, но это
  не доказательство отсутствия универсального hook для всех сертификатов.
- Переключение root-only под существующим .release.lock, без остановки
  выполняющегося deployment или миграции. PUBLIC требует точный согласованный
  SHA, успешный CI main 5/5, фактически установленную 2.1.0 или более позднюю согласованную 2.x и подтверждённую
  выкладку в PRIVATE. Сначала временно остановить timer, убедиться, что
  deployment не работает, записать durable pending, атомарно заменить
  BillOK symlink и mode, nginx -t, reload, проверки обоих интерфейсов, удалить
  pending, вернуть timer. При сбое возврат только PRIVATE, проверка 404 и WG.
  Если возврат не подтверждён — pending и остановленный timer, отдельное
  восстановление PRIVATE администратором; не останавливать весь nginx,
  не перезапускать другие службы. SIGKILL/обрыв питания требует root-recovery,
  это не гарантированный автоматический rollback.
- В PRIVATE probes: WG /login и health 200, public /login, /api/health, /ru
  404, HTTP /login 404. PUBLIC: обе HTTPS health/login 200 с проверкой
  сертификата, точный health JSON без метаданных, внешний /admin 307 на вход,
  HTTP /login 308 на HTTPS. -k допустим только для PRIVATE denial probe.

## Точные контрольные суммы кандидатов

Исходный root deployer: `e5744205c9a84c70275c5e618c89b11d8f046668a9eb92ddc1abc73297b63385`.
Кандидат: `9bf6c3a54838c8d23cc6756375a35ad93db30c960d433e463d0732b91ad5cc96`.
Патч сохранён только для review, не исполняется CI/приложением.
Кандидат Certbot hook: `173b8e73463e1094542688bf0b222480c62d8e6bf613fe03ae27fb44b798f69d`.

- `billok-acme.conf`: `21fdd6003d7fa3e6b4755a281950371aee2062e30356d1dd447b43c219e68384`
- `billok-https.conf`: `bb1740e72690a84be503af65fe0622ce9a7682beec48e55ac480d9a9c2a4dc4b`
- `billok-pilot-common.conf`: `df50c4c7141d900c3e5556633fe99b062e0631a5e42ac8d43a0f33f2ce046e98`
- `billok-private.conf`: `186887a84ecbf22f17752605574a0a00a2d8f714e63becfb90b03b82f2c3096c`

## До установки и включения

1. Root-инвентаризация только BillOK: проверить фактический состав nginx -T
   без выгрузки других vhost/секретов, совпадение текущих хешей и symlink,
   отсутствие конфликтов, параметры renewal billok.ru (webroot, timer,
   необходимые hooks) без чтения закрытого ключа. Проверить глобальные
   include/realip и внешние порты. Не запрашивать новый сертификат.
2. Устранить/согласовать ограничения восстановления. Текущий billokctl
   не имеет команды restore, одноразовый мигратор TASK-021 с маркером V2
   возвращает ALREADY_CURRENT, не перевыпускает ссылки повторно. Нельзя
   восстанавливать старый post-cutover dump в доступную пользователям среду:
   восстановление исторических архивов отменено владельцем 05.12.2026
   (#64 not planned). Аварийное восстановление — только отдельное решение
   root-оператора с проверкой безопасности до допуска пользователей.
   Не использовать произвольный SQL на production, не удалять cutover marker.
   Избыточные права роли PostgreSQL — отдельно согласовать минимизацию;
   не менять роль в рамках подготовительного PR.
3. После согласования точного плана — адресные изолированные runtime-тесты
   Nginx и production standalone HTTPS/Chromium, включая поддельные
   заголовки, таймауты, границы тела, логи, редиректы, auth и SSE. Существующий
   CI 5/5 и восьмиширинные критерии не ослабляются. Проверка синтаксиса и
   моделирование switch не являются реальными runtime/production tests.
4. После адресной QA — один основной коммит максимального согласованного
   объёма с 2.1.0, точным PR и Closes #57. Исправляющий коммит в том же PR
   при реальной ошибке допускается, история не переписывается. Full CI;
   затем отдельное согласование merge. Перед merge подготовить точный
   root-установщик: проверенные хеши, backup только BillOK-компонентов, lock,
   сохранение PRIVATE при любой ошибке; новый публичный шаблон не включать.
5. PRIVATE deploy 2.1.0 через штатный механизм и main CI 5/5. Затем отдельное
   разрешение владельца на PUBLIC. Независимый клиент без VPN, DNS, TLS,
   HTTP redirect, гостевой и Passkey пилот; возврат PRIVATE при нарушении
   безопасности. Не объявлять общий релиз, пока #6 не принят.

## Проверки подготовки (05.12.2026)

- Фактический WG HTTPS 200, внешний HTTP/HTTPS 404, внешние TCP 3000/5432
  недоступны, приложение loopback-only, две БД healthy/isolated.
- A 89.169.2.31, AAAA отсутствует по внешнему DNS; TLS Let's Encrypt SAN
  billok.ru, срок до 17.02.2027, certbot timer active/enabled.
- npm audit --omit=dev: 0 известных уязвимостей, Next 16.4.6.
- Наблюдаемые текущие риски: клиентский CF-Connecting-IP имеет высший
  приоритет в getClientIp, отсутствует его очистка в действующем vhost.
  Обычные access/error log способны содержать URI с токенами. Не читать
  реальные журналы с такими значениями и не утверждать факт утечки.
- Nginx 1.24.0: обе временные конфигурации с синтетическим TLS, loopback и
  временными путями прошли nginx -t. Рабочий Nginx не reload/restart.
- Моделирование PRIVATE/PUBLIC, ошибочного SHA, ошибки reload/rollback,
  отказа неавторизованной admin 200 и health с лишними метаданными PASS.
- Docker Hub вернул HTTP 429 на получение изолированного nginx:1.24.0-alpine;
  ниже приведены заменившие этот способ runtime QA. Root preflight выполнен
  владельцем; разрешения агента не расширялись. Полный CI ещё не запущен.

## Дополнительная фактическая проверка

Root-аудит владельца: NGINX_ACTIVE_LAYOUT=PASS, RENEWAL_WEBROOT=PASS,
PRIVATE_PREFLIGHT=PASS. Специализированный renewal hook не обнаружен;
общий hook не проверен. Роль billok_prod: SUPERUSER/CREATEDB/CREATEROLE/
REPLICATION=t|t|t|t. Это подтверждённое нарушение принципа минимальных
полномочий, а не доказанная удалённая эксплуатация. Не выполнять
ALTER ROLE в production без проверки отдельной административной роли,
владения объектами и прав backup/start/migrations; если billok_prod
единственный суперпользователь, слепое понижение недопустимо.

Nginx 1.24.0 runtime QA на временных loopback-адресах, синтетическом
сертификате и синтетическом upstream (реальные рабочие сайты не использовались):
PRIVATE/PUBLIC, ACME webroot, 404/308/200, проверка TLS hostname, поддельные
CF-Connecting-IP/Forwarded/X-Real-IP/X-Forwarded-*, no-referrer, HSTS,
no-store upstream, скрытие X-Powered-By, 2 МиБ/2 МиБ+1, первая SSE порция
до завершения stream, отсутствие синтетических секретов в access log —
PASS. Временный процесс завершён. Это подтверждает работу шаблонов, но
не заменяет проверку с реальным BillOK/Passkey и глобальной конфигурацией.
Проблема Docker Hub 429 больше не блокирует runtime QA этих шаблонов.
Не утверждать отсутствие любой утечки в общих parser/error logs иных vhost.

Certbot hook — шесть адресных проверок с mock (точная принадлежность
сертификату, чужой домен, неожиданный SAN, успешный порядок nginx -t/reload,
pending, отказ nginx -t) PASS. На production не установлен.

Остаточный риск восстановления старой БД: действующий root controller
не предоставляет restore, но ручной pg_restore старого post-cutover архива
может восстановить отозванные предъявительские секреты. Не разрешать такую
процедуру в доступной среде. Предлагается отдельная задача: maintenance
с закрытыми обоими входами, изолированное восстановление, транзакционная
ротация всех восстановленных персональных ссылок и отзыв эфемерных сессий,
контроль финансовых инвариантов/marker и проверка старых ссылок до допуска
пользователей. Отдельно согласовать сокращение полномочий DB role после
инвентаризации администраторской роли; не включать это в текущий коммит
без отдельного решения. Владелец 05.12.2026 отменил #64, сохранив запрет исторического
восстановления и отдельное согласование аварийной процедуры. Публичный
режим блокируется до принятия #65, согласования точного перехода и QA.

После отмены #64 PUBLIC дополнительно блокируется до завершения #65 (state closed, state_reason completed); это контроль согласованного процесса, а не криптографическое доказательство устранения риска. Точная SHA, действующий CI main 5/5, подтверждённая PRIVATE-выкладка и отдельное решение владельца обязательны. Допускается проверенная версия 2.1.0 или более поздняя 2.x, чтобы выпуски исправлений не заблокировали корректную приёмку. Исторический patch выше сохранён. Дополнительный точный diff после отмены #64 и подтверждение root-установки: [Issue #57](https://github.com/kurt525/billok/issues/57#issuecomment-7432808630), [приёмка](https://github.com/kurt525/billok/issues/57#issuecomment-7432834947). Установленный SHA256 deployer dbeec5e8775fb1f5ef18e512dd46ac51256503c4568e589e8800b7b69079a71d.

## Воспроизводимая адресная QA

На выделенном ci-runner, только с проверенной локальной копией прежнего
root deployer и штатным пакетом Nginx Ubuntu (не устанавливать его на
production):

    python3 scripts/qa-public-mode-deployer.py --base PATH_TO_REVIEWED_PR63_DEPLOYER
    BILLOK_TASK_ID=TASK-BILLOK-XXX BILLOK_QA_FIXTURES=1 BILLOK_QA_NGINX_BIN=PATH_TO_EXTRACTED_NGINX bash scripts/qa-private-proxy-smoke.sh

Первая проверка воспроизводит точный патч и 11 mock-сценариев, не вызывает
реальный systemctl, nginx reload или Docker production. Вторая использует
изолированный network-none контейнер, standalone-сборку, тестовый PG и
виртуальный Passkey, действующие шаблоны Nginx на loopback. Curl проверяет
синтетический сертификат по его CA, Chromium — по точному SPKI; только
APIRequestContext отрицательных гостевых probes использует явное QA
исключение для синтетического сертификата. Обычные E2E не меняют TLS policy.

Отдельные принятые владельцем задачи: [#64](https://github.com/kurt525/billok/issues/64)
TASK-BILLOK-022 (восстановление, отменена not planned), [#65](https://github.com/kurt525/billok/issues/65)
TASK-BILLOK-023 (права PostgreSQL). В #57 их реализация не включена;
публичный режим до завершения #65 и отдельного согласования запрещён.

### Итог адресной QA выпуска 2.1.0

job_7c17a1e63974, exit 0: standalone build, изолированная PostgreSQL,
оба режима Nginx, канонический HTTPS-вход и защита origin, реальный
виртуальный Passkey, панель владельца на восьми ширинах при шрифте 125%,
серверный отзыв и выход из двух вкладок, повторный вход, создание двух
чеков, гостевое присоединение, SSE и межчековая изоляция, гостевой
интерфейс на восьми ширинах при 125% — PASS. Итоговый маркер
ISSUE57_NGINX_PRODUCTION_PROXY_SMOKE=PASS. Прежняя попытка остановилась
до гостевого сценария на синтетическом TLS в APIRequestContext;
исправлено только тестовое окружение. Использована синтетическая БД
embedded PostgreSQL, не production PG16. Это адресная приёмка, не
полный CI, не подтверждение реальных устройств или публичного доступа.
