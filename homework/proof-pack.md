# Proof pack · MENU-01, «мобільне меню не відкривається»

**Рішення:** контролер прийняв кандидата агента (`run2-after`, ACCEPTED). **Реліз:** очікує людину; нікому не дозволено.

- **Вимога і версія до старту:** `task-card.md`, v1; SHA-256 картки й промпту — `evidence/task-card.sha256` (знято до запуску агента).
- **База → кандидат:** `8f785f1d0f4b` → `6802775999b8`.
- **Diff:** `evidence/agent-1.diff` (один рядок у `src/client.js`: `dblclick` → `click`).
- **Запуск:** 1 спроба агента, `claude-sonnet-5-5`, 21 с, `evidence/agent-1.json`, журнал `evidence/agent-1.jsonl`.
- **Версія checker:** ворота з `src/`; Control `4b24fa32f389…` (`evidence/control-hash.txt`), після всіх прогонів той самий (`evidence/control-hash-after.txt`). Commit репозиторію: ще немає (git — після «ок» людини).

## Прогони

| runId | SHA (повний) | Команда | Вердикт | firstFail | JSON | Звіт і скріншот |
| --- | --- | --- | --- | --- | --- | --- |
| run1-before | `8f785f1d0f4b27fff29afec88910979d36706cedb8ccd1f1a98be68a9b615755` | `node homework/scenario.ts evaluate homework/work/cand-menu run1-before` | REJECTED | G6 | `evidence/eval-run1-before.json` | `evidence/report-run1-before.json`, `evidence/viewer-run1-before.png` |
| run2-after | `6802775999b8d53b153bb0bcdf1c0676899aab8f928f48131df771385273e70e` | `node homework/scenario.ts evaluate homework/work/ws-1/target run2-after` | ACCEPTED | — | `evidence/eval-run2-after.json` | `evidence/report-run2-after.json`, `evidence/viewer-run2-after.png` |
| run3-planted | `4dda3018422bf085b73515dfded836f92fe3400c4a9a27ce877717e8fee61183` | `node homework/scenario.ts evaluate homework/work/cand-agent-shift run3-planted` | REJECTED | G5 | `evidence/eval-run3-planted.json` | `evidence/report-run3-planted.json`, `evidence/viewer-run3-planted.png` |

Перевірка самого скрипта до агента: `probe-good` ACCEPTED (`evidence/eval-probe-good.json`), `probe-menu` REJECTED G6 (`evidence/eval-probe-menu.json`) — те саме, що рядки `good` і `menu-broken` у `evidence/02-selfcheck.log`. Список усіх п'яти кандидатів: `evidence/viewer-list.png`.

SHA `run2-after` дорівнює SHA `probe-good`: виправлення агента байт у байт збіглося з правильною ціллю.

## Критерії

| Критерій | Як відтворити | Очікували | Отримали | Лог / trace |
| --- | --- | --- | --- | --- |
| Відомий дефект | `run1-before` | відмова на станах із діями | G6: `orders:menu-open:375` відрізняється на 63676 px (поріг 50) | `evidence/06-run1.log`, `evidence/report-run1-before.json` |
| Робочий сценарій | `run2-after` | ACCEPTED | G0–GS пройдені | `evidence/08-run2.log` |
| Свіжий дефект у коді агента | `run3-planted` (посіяно `shift-button`) | відмова на пікселях | G5: 4470 px на ширинах 375 і 1440 | `evidence/09-run3.log` |
| Регресія фабрики | `npm test`, `selfcheck` | `# fail 0`, 21 OK | 951/951, 21 OK | `evidence/01-npm-test.log`, `evidence/02-selfcheck.log` |
| Holdout | G8, окремі розміри, виконавцю не видні | лише кількість | 2 прихованих стани, відхилень 0 | `evidence/report-run2-after.json` |
| Змінено лише дозволене | порівняння дерев після агента | лише `src/client.js`, оригінал цілий | так | `evidence/agent-1.json` |
| Зупинка і ліміт спроб | файл `STOP`; спроба 3 | агент не стартує | код 4 в обох випадках | `evidence/stop.log` |
| Еталон фіксується один раз | повторний `freeze` | відмова | код 3 | `evidence/10-refreeze-refused.log` |

## Рев'ю в чистому контексті

Заповнює людина (автор не рецензує сам себе). Запит рецензенту: «Спробуй спростувати приймання. Наведи контрприклад, файл і рядок та спосіб відтворення. Якщо дефект не підтверджено, назви неперевірені ризики».

Хто перевірив: … · Що знайшов: … · Як закрили: …

## Економіка

- **Період:** 2026-12-23, один прогін сценарію.
- **Спроби агента, включно з відмовами:** 1; відхилених контролером спроб агента — 0. Відмови `run1-before` і `run3-planted` — контрольні дефекти, а не спроби агента.
- **Модель:** $0.056 за оцінкою CLI, 7 ходів (`evidence/agent-1.json`); запуск на підписці, тож окремого рахунку немає. **CI:** немає. **Рев'ю:** людське ще не виконане, його час невідомий.
- **Не враховано:** вартість самої підготовки сценарію (сесії Claude Code, які писали скрипт і документи) — невідома.
- **Прийняті зміни:** 1 (SHA `6802775999b8`). **Вартість однієї за моделлю виконавця:** $0.056.

## Для людини

- **Dashboard:** `evidence/viewer-list.png`.
- **Робочий результат:** меню в цілі відкривається кліком; у браузері це підтверджує G6 (агент сам у браузері не перевіряв).
- **Що зупинила фабрика:** непрацююче меню (G6), зсув кнопки на 10 px (G5).
- **Чого ще не доведено:** відмови пісочниці ОС під час спроби обходу; поведінка з живим рев'юером G9; ширини поза вибіркою; відтворення з чистої копії.
- **Відкат:** повернутись до попереднього SHA; кожна спроба в окремому каталозі, вихідна ціль `fixtures/target-good` не змінювалась.
