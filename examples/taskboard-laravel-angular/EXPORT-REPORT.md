# Звіт експорту taskboard

EXPORT: OK

- Дата: 2026-12-26T13:51:20.084Z
- Джерело: коміт `5f069a3d49a666b56fe7b00b0285478e0b0776b9`
- Файлів у експорті: 208
- Підсумок: **ЗЕЛЕНО**

## Перевірки

| Перевірка | Статус | Деталі |
|---|---|---|
| 2.3 нічого поза git | ok | git status порожній |
| 2.1 повнота | ok | 208 файлів = ls-tree 5f069a3d49a6 мінус 16 виключень |
| 2.2 цілісність | ok | blob-хеші й режими збігаються з ls-tree |
| 8.8 секрети | ok | у відстежених файлах присвоєнь непорожніх паролів, токенів, ключів немає (евристика; тести, lock-файли й *.example пропущено) |
| архів походження | ok | 16 файлів у <тека>/taskboard-export.factory-provenance.tar.gz |
| 8.3 .env.example | info | дописано ключів: 30 |
| 2.4 install/build | ok | api: збірка ок; web: збірка ок, файлів 21 |
| 2.4 ворота якості | ok | phpstan-max, pint, deptrac, tsc-strict, eslint-angular |
| 2.4 тести продукту | ok | api |
| 8.2 git status після збірки | ok | 0 нових і змінених файлів |

## Димовий тест GV

GV виконано на INTEGRATION для цього коміту (sha оцінки `7717d3ac954cba2f272d7338c63b876736dd1dae4490c6e658ce93d527d732e3`, затверджений коміт `5f069a3d49a666b56fe7b00b0285478e0b0776b9`); у експорті не повторювалось.

## Виключено з експорту

### .factory/** (16)

- .factory/mapping/context_auth.json
- .factory/mapping/context_tasks.json
- .factory/mapping/route_app.json
- .factory/mapping/route_login.json
- .factory/mapping/route_tasks-id-edit.json
- .factory/mapping/route_tasks-id.json
- .factory/mapping/route_tasks-new.json
- .factory/mapping/shared-ui.json
- .factory/requests/context_auth.md
- .factory/requests/context_tasks.md
- .factory/requests/foundation.md
- .factory/requests/route_app.md
- .factory/requests/route_tasks-id-edit.md
- .factory/requests/route_tasks-id.md
- .factory/requests/route_tasks-new.md
- .factory/requests/shared-ui.md

## Змінено експортом

- доповнено `api/.gitignore`: dist/, .angular/, coverage/, .phpstan-tmp/, .deptrac.cache
- доповнено `web/.gitignore`: vendor/, .angular/
- доповнено `api/.env.example`: AWS_ENDPOINT= (читає config/filesystems.php), AWS_URL= (читає config/filesystems.php), CACHE_STORAGE_DISK= (читає config/cache.php), DB_CACHE_CONNECTION= (читає config/cache.php), DB_CACHE_LOCK_CONNECTION= (читає config/cache.php), DB_CACHE_LOCK_TABLE= (читає config/cache.php), DB_QUEUE_CONNECTION= (читає config/queue.php), DB_URL= (читає config/database.php), DYNAMODB_ENDPOINT= (читає config/cache.php), LOG_SLACK_WEBHOOK_URL= (читає config/logging.php), LOG_STDERR_FORMATTER= (читає config/logging.php), MAIL_LOG_CHANNEL= (читає config/mail.php), MAIL_URL= (читає config/mail.php), MEMCACHED_PASSWORD= (читає config/cache.php), MEMCACHED_PERSISTENT_ID= (читає config/cache.php), MEMCACHED_USERNAME= (читає config/cache.php), MYSQL_ATTR_SSL_CA= (читає config/database.php), PAPERTRAIL_PORT= (читає config/logging.php), PAPERTRAIL_URL= (читає config/logging.php), POSTMARK_API_KEY= (читає config/services.php), POSTMARK_MESSAGE_STREAM_ID= (читає config/mail.php), REDIS_URL= (читає config/database.php), REDIS_USERNAME= (читає config/database.php), RESEND_API_KEY= (читає config/services.php), SESSION_CONNECTION= (читає config/session.php), SESSION_SECURE_COOKIE= (читає config/session.php), SESSION_STORE= (читає config/session.php), SLACK_BOT_USER_DEFAULT_CHANNEL= (читає config/services.php), SLACK_BOT_USER_OAUTH_TOKEN= (читає config/services.php), SQS_SUFFIX= (читає config/queue.php)

Згенеровані файли: `README.md`, `docs/KNOWN-GAPS.md`, `EXPORT-REPORT.md`.

## Борги

red 4, parity 2, tests 1, request 0. Перелік відкритих red і tests: `docs/KNOWN-GAPS.md`.

## Походження

- Таблиць відповідності (`.factory/mapping`): 8
- Запитів виконавців (`.factory/requests`): 8
- Архів: `<тека>/taskboard-export.factory-provenance.tar.gz` (поряд із текою експорту)

  - .factory/requests/context_auth.md
  - .factory/requests/context_tasks.md
  - .factory/requests/foundation.md
  - .factory/requests/route_app.md
  - .factory/requests/route_tasks-id-edit.md
  - .factory/requests/route_tasks-id.md
  - .factory/requests/route_tasks-new.md
  - .factory/requests/shared-ui.md
