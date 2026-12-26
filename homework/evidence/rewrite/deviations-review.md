# Відхилення від оригіналу: рішення людини

Виконавці спростили поведінку оригіналу і заявили це запитом `deviation`. Реліз (RELEASE_REVIEW → EXPORT) можливий, коли кожне відхилення має запис у `control/approvals.json` → `deviations`.
Фабрика цей файл лише читає. Додайте об'єкт у масив `deviations` (якщо масиву немає, створіть його поряд із `release`): `decision: "accepted"` приймає спрощення, `decision: "rejected"` повертає його виконавцю в наступну хвилю як запит на відновлення поведінки.

## route:tasks-id:1

- сторінка: route:tasks-id
- файл оригіналу: app/app/tasks/[id]/page.js
- що спрощено: Для неіснуючої задачі оригінал віддає типову 404 Next із `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту, а не сторінка. Розмітка й стилі 404 перенесені дослівно з next/dist/client/components/http-access-fallback/error-fallback.js.

Прийняти:

```json
{
  "requestId": "route:tasks-id:1",
  "decision": "accepted",
  "originalBehavior": "Для неіснуючої задачі оригінал віддає типову 404 Next із `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту, а не сторінка. Розмітка й стилі 404 перенесені дослівно з next/dist/client/components/http-access-fallback/error-fallback.js.",
  "who": "<ім'я того, хто підписує>",
  "when": "<дата ISO, наприклад 2026-12-23T12:00:00Z>",
  "reason": "<чому цю поведінку не переносимо>"
}
```

Відхилити:

```json
{
  "requestId": "route:tasks-id:1",
  "decision": "rejected",
  "originalBehavior": "Для неіснуючої задачі оригінал віддає типову 404 Next із `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту, а не сторінка. Розмітка й стилі 404 перенесені дослівно з next/dist/client/components/http-access-fallback/error-fallback.js.",
  "who": "<ім'я того, хто підписує>",
  "when": "<дата ISO, наприклад 2026-12-23T12:00:00Z>",
  "reason": "<чому спрощення неприйнятне>"
}
```

## route:tasks-id-edit:2

- сторінка: route:tasks-id-edit
- файл оригіналу: app/app/tasks/[id]/edit/page.js
- що спрощено: Для неіснуючої задачі оригінал віддає `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту.

Прийняти:

```json
{
  "requestId": "route:tasks-id-edit:2",
  "decision": "accepted",
  "originalBehavior": "Для неіснуючої задачі оригінал віддає `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту.",
  "who": "<ім'я того, хто підписує>",
  "when": "<дата ISO, наприклад 2026-12-23T12:00:00Z>",
  "reason": "<чому цю поведінку не переносимо>"
}
```

Відхилити:

```json
{
  "requestId": "route:tasks-id-edit:2",
  "decision": "rejected",
  "originalBehavior": "Для неіснуючої задачі оригінал віддає `<title>404: This page could not be found.</title>`; вкладка Angular лишає заголовок «Taskboard», бо заголовком документа володіє провайдер метаданих фундаменту.",
  "who": "<ім'я того, хто підписує>",
  "when": "<дата ISO, наприклад 2026-12-23T12:00:00Z>",
  "reason": "<чому спрощення неприйнятне>"
}
```
