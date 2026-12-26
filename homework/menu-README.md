# Додатковий сценарій: малий, відтворюваний без Docker


Головний сценарій ДЗ описано в `README.md` поруч. Цей зроблено раніше, на вбудованій фікстурі.
## Що це за фабрика

Фабрика переписування проєкту на інший стек. Оракул — працюючий оригінал: до роботи агента контролер знімає з нього еталон (сторінки на кількох ширинах, стани з діями, відповіді бекенду, тести) у каталог Control, якого виконавець не змінює. Вердикт виносить код, а не модель і не агент (`README.md`, `docs/design.md`).

Ворота виконуються за порядком вартості й зупиняються на першій відмові: G0 цілісність, G1 провенанс, G2 збірка, GQ якість, G3 тести оригіналу, G4 контракт бека, G5 піксель, G6 стани з діями, G7 геометрія, GA активи, G8 holdout, GS суцільний прохід по ширині (порядок — `GATE_ORDER` у `src/gates/gates.ts`). Відсутній доказ не стає успіхом: ворота без результату дають `NEVER_RAN` або `NOT_EARNED`.

Проєкт сценарію — синтетичний «Каталог замовлень»: оригінал `fixtures/reference/` (HTML+CSS+JS), ціль іншої технології `fixtures/target-good/` (Node ESM). Задача агента: у цілі не відкривається мобільне меню (`menu-task-card.md`).

## Як повторити з нуля

Потрібно: Node ≥ 22.13, Google Chrome (`CHROME_PATH`, якщо не в `/Applications`), для кроку з агентом — залогінений `claude` CLI. Усі команди з кореня репозиторію.

Зафіксовані докази лежать у `evidence/`, і повторний запуск перезаписав би їх, тому повторюйте в окремій копії репозиторію. У копії спершу відсуньте докази (`mv homework/evidence homework/evidence-submitted && mkdir homework/evidence`); каталогу `homework/work` у чистій копії немає.

```
nvm use 22
npm ci && npm run typecheck && npm test          # # fail 0 (у нас: 951 тест)
node src/shell/cli.ts selfcheck                  # 21 рядок OK, ~4-5 хв
node homework/scenario.ts freeze                 # Control заморожено: <хеш>

mkdir -p homework/work && cp -R fixtures/target-good homework/work/cand-good
node homework/scenario.ts evaluate homework/work/cand-good probe-good          # ACCEPTED, код 0
node homework/scenario.ts plant fixtures/target-good homework/work/cand-menu menu-broken
node homework/scenario.ts evaluate homework/work/cand-menu probe-menu          # REJECTED, G6, код 1
node homework/scenario.ts evaluate homework/work/cand-menu run1-before         # REJECTED, G6

node homework/scenario.ts agent homework/work/cand-menu 1                      # claude-sonnet-5-5, витрачає модель
node homework/scenario.ts evaluate homework/work/ws-1/target run2-after        # ACCEPTED

node homework/scenario.ts plant homework/work/ws-1/target homework/work/cand-agent-shift shift-button
node homework/scenario.ts evaluate homework/work/cand-agent-shift run3-planted # REJECTED, G5

node src/shell/cli.ts viewer homework/work/store 4173                          # http://127.0.0.1:4173
```

Без агента крок `run2-after` можна повторити на `fixtures/target-good`: у нашому прогоні SHA результату агента збігся з SHA цієї цілі.

Друга спроба агента (лише якщо `run2-after` не `ACCEPTED`): `node homework/scenario.ts agent homework/work/ws-1/target 2 "вердикт REJECTED, ворота Gx"`. Зупинка: файл `homework/work/agent-run/STOP`. Коди `evaluate`: 0 `ACCEPTED`, 1 `REJECTED`, 2 `NOT_EARNED`/збій, 3 «Control змінено».

## Обмеження прав агента

Обраний варіант — адаптер фабрики `ClaudeCliAgent` (`src/adapters/claude-cli.ts`), а не прямий виклик CLI: він уже дає workspace, модель, таймаут із kill групи процесів, PreToolUse-хук і пісочницю ОС. Прапори перевірено `claude --help` (версія 2.1.357). Код `src/` не змінювався.

- Workspace — тимчасовий каталог **поза репозиторієм** лише з `target/` (кандидат) і `original/` (копія оригіналу). Поряд немає `control/`, Store, еталонної цілі та чужих файлів інструкцій.
- Інструменти: `Read, Edit, Write, Glob, Grep, Bash`; `WebFetch`, `WebSearch` заборонені; без особистих налаштувань, MCP і скілів (`--strict-mcp-config --setting-sources= --disable-slash-commands --tools …`). Адаптер не має поля для зайвих прапорів, тому `scenario.ts` передає їх хвостом `--disallowedTools`.
- Хук: запис інструментами `Edit/Write` лише в `target/src/client.js`, читання `control/` закрите (`src/core/write-guard.ts`).
- Пісочниця ОС: запис лише у workspace, читання `control/` і чутливих шляхів закрите, список дозволених доменів порожній.
- Після агента контролер порівнює дерева: змінено щось крім `src/client.js` → кандидат не приймається; `original/` звіряється хешем.
- `dist/` (вихід збірки, яку агент мав запустити) не копіюється в кандидата, як ігнорований git каталог; інакше G1 відхилив би зібраний артефакт у вихідниках.
- Журнал агента перед збереженням знеособлено: машинні шляхи, ідентифікатори сесії, телеметрію акаунта прибрано, з `init` лишено перелік прав.

## Чесні межі

- **Bash не обмежений списком `Bash(node:*)`.** Агент виконав `ls`/`grep`; межу для Bash тримають правила дозволів CLI і пісочниця, а не цей список (`evidence/agent-1.jsonl`, `agent-1-guard-audit.jsonl`).
- **Пісочницю ОС контрольною атакою не перевірено** в цьому сценарії: ні читання поза workspace, ні вихід у мережу агент не пробував. Читання Bash-ом поза workspace пісочниця дозволяє, крім переліку закритих шляхів.
- **Хибна відмова хука** у спробі 1: CLI назвав workspace через `/private/var/…`, а хук знав його як `/var/…`, і перший `Edit` відхилено «поза workspace». Агент повторив правку і пройшов. Після прогону в `scenario.ts` додано `realpath` (сам прогін ішов без нього).
- **G9 (рев'юер-модель) у сценарії не запускається:** його немає в `GATE_ORDER`.
- **G4** порівнював із записом, зробленим під час `freeze`, а не з живим оригіналом (сервер еталона щоразу на новому порту; про це прямо сказано в доказі воріт).
- Покриття вибіркове: ширини 375 і 1440 px, прихований розмір і 13 ширин проходу — не доказ для будь-якої ширини.
- Картка задачі зафіксована хешем (`evidence/task-card.sha256`), але `scenario.ts` її не перевіряє.
- Переглядач у нашому прогоні стояв на порту 4179 (4173 був зайнятий).
