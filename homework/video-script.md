# Сценарій відео, до 3 хв

Записувати в окремій копії репозиторію, підготовленій за розділом «Як повторити з нуля» (`README.md`). Прогін воріт триває десятки секунд: очікування вирізати. `selfcheck` у відео не входить.

| № | Час | Що показати | Команда | Що сказати |
| --- | --- | --- | --- | --- |
| 1 | 0:00–0:20 | Картка задачі | `cat homework/task-card.md` | Вимога, критерії й ліміти записані до запуску агента. |
| 2 | 0:20–0:35 | Заморозка еталона | `node homework/scenario.ts freeze` | Еталон знято з оригіналу один раз; виконавець його не бачить. |
| 3 | 0:35–1:05 | Відома помилка блокує | `node homework/scenario.ts plant fixtures/target-good homework/work/cand-menu menu-broken` і `node homework/scenario.ts evaluate homework/work/cand-menu run1-before` | REJECTED на G6: меню не відкривається. |
| 4 | 1:05–1:40 | Агент | `node homework/scenario.ts agent homework/work/cand-menu 1` і `cat homework/evidence/agent-1.diff` | Один рядок, лише дозволений файл. |
| 5 | 1:40–2:05 | Приймання за тими самими правилами | `node homework/scenario.ts evaluate homework/work/ws-1/target run2-after` | ACCEPTED, інший SHA. |
| 6 | 2:05–2:30 | Свіжий дефект у коді агента | `node homework/scenario.ts plant homework/work/ws-1/target homework/work/cand-agent-shift shift-button` і `node homework/scenario.ts evaluate homework/work/cand-agent-shift run3-planted` | REJECTED на G5: кнопка зсунута на 10 px. |
| 7 | 2:30–2:55 | Переглядач: три кандидати, еталон / кандидат / різниця | `node src/shell/cli.ts viewer homework/work/store 4173` | SHA, вердикт, ворота й докази в одному місці. Реліз — за людиною. |

Перед кадром 3 потрібен каталог `homework/work` (`mkdir -p homework/work`; після `freeze` він уже є).
