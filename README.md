# rewrite-factory

Приклад роботи: таск-менеджер на Next.js, переписаний на Laravel і Angular. Починайте з [homework/README.md](homework/README.md).

Фабрика переписування проєкту на інший стек. Оракул = працюючий оригінал (знімок до роботи), вердикт виносить код.
Дизайн: [docs/design.md](docs/design.md). Донор ядра: [docs/donor.md](docs/donor.md).

```
nvm use 22      # Node >= 22.13, запускає .ts без збірки
npm test        # юніт-тести ядра, хук, G9/G10, самоперевірка з Chrome (~1 хв)
npm run typecheck
npm run factory -- selfcheck
```

Chrome: `CHROME_PATH` або `/Applications/Google Chrome.app/...`.

Ворота за вартістю: G0 цілісність, G1 провенанс, G2 збірка, G3 тести оригіналу, G4 контракт бека, G5 піксель (видимі розміри), G6 стани з діями, G7 геометрія і блоковий DoD, GA активи, G8 holdout, GS суцільний прохід по ширині, G9 рев'юер, G10 дозвіл на SHA.

Структура: `src/core` (чисте ядро), `src/gates` (G0-G10), `src/ports`, `src/adapters` (браузер, claude-cli, png-diff, процеси), `src/shell` (evaluate, control, selfcheck, cli, guard-hook), `fixtures` (синтетичний оригінал і ціль іншої технології).
Новий стек = новий `TargetProfile` (див. `FIXTURE_PROFILE` у `src/shell/selfcheck.ts`).

## Результати (Store) і переглядач

Контролер пише лише JSON у Store:
```
store/index.json                       список кандидатів (запуск, SHA, вердикт, на яких воротах зупинка)
store/<sha>/<runId>/report.json        вердикт і всі ворота кандидата
store/<sha>/<runId>/G*.json            звіт кожних воріт (gate, status, sha, evidence)
store/events.jsonl                     журнал подій без секретів
store/selfcheck.json                   результат постійного набору самоперевірки
```
```
npm run factory -- viewer <storeDir> [port]    # http://127.0.0.1:4173, лише читання
```
Один статичний `viewer/index.html` без збірки: вкладка «Кандидати» (клік по рядку розгортає ланцюжок воріт, клік по воротах показує докази) і «Самоперевірка». Сервер віддає тільки Store; holdout-розміри в звітах приховані.
Той самий SHA може мати кілька запусків (наприклад, з вимкненими воротами), тому ключ звіту `<sha>/<runId>`.
