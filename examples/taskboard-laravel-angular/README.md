# taskboard

таск-менеджер: Next.js -> Laravel 13 + Angular 19

Проєкт згенеровано фабрикою переписування. Цей файл створено експортом; запуск нижче відтворює те, що фабрика робила для перевірки.

## Вимоги

- PHP ^8.3 і Composer (api/)
- Node.js і npm (web/)
- PostgreSQL

## Налаштування

- `cp api/.env.example api/.env` і заповнити значення (порожні ключі додано експортом, див. EXPORT-REPORT.md).
- Файл `.env` у git не потрапляє; секрети задає той, хто розгортає.

## База даних

Схема лежить у `api/database/sql/*.sql` (SQL-міграції оригіналу). Застосувати до порожньої бази PostgreSQL, потім `php artisan migrate` для міграцій Laravel.

## Збірка і запуск

### api (`api/`)

```sh
cd api
composer install --no-interaction --prefer-dist
php -S 127.0.0.1:8000 -t public public/index.php
```

### web (`web/`)

```sh
cd web
npm ci --no-audit --no-fund
npx ng build --configuration production
node static-server.mjs 8001
```

## Перевірки

- `cd api && php vendor/bin/phpstan analyse --no-progress --error-format=raw --memory-limit=1G`
- `cd api && php vendor/bin/pint --test`
- `cd api && php vendor/bin/deptrac analyse --no-progress`
- `cd web && npx tsc --noEmit -p tsconfig.app.json`
- `cd web && npx eslint --max-warnings=0 src`
- тести api: `cd api && php artisan test`

## Походження

Еталон (оригінал): http://127.0.0.1:5310, коміт `38375c0cbbf96565af23995be797e035bdf25105`.
Відомі розбіжності з оригіналом: `docs/KNOWN-GAPS.md`. Звіт експорту: `EXPORT-REPORT.md`.
