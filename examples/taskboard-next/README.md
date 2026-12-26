# Taskboard

Невеликий синтетичний таск-менеджер: Next.js 15 (App Router, JavaScript) + Postgres.

## Запуск з нуля

Потрібні Node 22.9+ і Docker.

```sh
docker run -d --name tb-ref-pg -e POSTGRES_USER=tb -e POSTGRES_PASSWORD=tb \
  -e POSTGRES_DB=taskboard -p 55433:5432 postgres:16-alpine
cp .env.local.example .env.local
npm ci
npm run db:migrate
npm run db:seed
npm run build
npm start            # http://localhost:5410, інший порт: PORT=... npm start
```

Якщо контейнер уже існує: `docker start tb-ref-pg`.

## Тести

Тести йдуть проти **запущеного** сервера: у першому терміналі `npm start`, у другому `npm test`
(інша адреса: `BASE_URL=http://... npm test`). База має бути засіяна; створені тестами задачі прибираються.

`npm run db:seed` очищає таблиці й повертає початковий стан (ті самі id і дати).

## Акаунт

`admin@example.test` / `secret`

## Сторінки

| Шлях | Що там |
|------|--------|
| `/` | redirect на `/app` |
| `/login` | вхід |
| `/app` | список задач |
| `/app/tasks/new` | створення |
| `/app/tasks/[id]` | перегляд |
| `/app/tasks/[id]/edit` | редагування (зокрема статус) |

Усі сторінки під `/app` без сесії перенаправляють на `/login`.

## API (JSON)

| Метод і шлях | Успіх | Тіло відповіді |
|--------------|-------|----------------|
| `POST /api/auth/login` `{email, password}` | 200 + cookie `tb_session` | `{user}` |
| `POST /api/auth/logout` | 200 | `{ok}` |
| `GET /api/me` | 200 | `{user}` |
| `GET /api/tasks` | 200 | `{tasks}` (за зростанням id) |
| `POST /api/tasks` | 201 | `{task}` |
| `GET /api/tasks/[id]` | 200 | `{task}` |
| `PATCH /api/tasks/[id]` (лише передані поля) | 200 | `{task}` |

Поля задачі: `title` (обовʼязкове, до 200), `description`, `status` `open|done`,
`priority` `low|normal|high`, `due_date` `YYYY-MM-DD|null`.

Помилки: 401 без сесії або з невірним паролем (`{error}`), 404 (`{error}`), 422 (`{errors: {поле: текст}}`).
