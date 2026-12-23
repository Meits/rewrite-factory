# Етап 0: рішення по донору (test-factory)

Джерело: власна попередня фабрика автора (`test-factory`, не публікується). Перевірено `wc -l` і читанням 2026-12-19.

| Файл донора | Рішення | Чому |
|---|---|---|
| core/verdict.ts (decide, GateResult) | беремо як є | стек-нейтральне, SHA-прив'язка |
| core/gate-result.ts (parseGateResult) | беремо як є | схема результату воріт (спосіб 3 і 6) |
| core/budget.ts | беремо як є | спроби/час/STOP |
| core/hash.ts | беремо як є | canonicalJson, hashFiles |
| core/secrets.ts | беремо як є | маскування в журналі (6.1) |
| core/write-guard.ts | беремо, адаптуємо шляхи | хук запису/читання (4.2, 5.4) |
| core/stream-json.ts | беремо як є | облік токенів із claude -p |
| core/glob.ts | беремо як є | |
| adapters/jsonl-log.ts, ports/event-log.ts, ports/code-agent.ts | беремо як є | |
| core/run-machine.ts | **переписуємо** | інші стани Run (каталог, holdout, release) |
| core/card.ts, mutants.ts, prompt.ts, profile.ts | не беремо | специфіка тестової фабрики |
| ports test-runner, mutator, db-guard, fix-reverter, syntax-checker | не беремо | специфіка PHP/тестів |

Рішення за розробником: підтверджено командою «ок, починай з етапу 0 і до кінця» (2026-12-19), зміни можна відкотити.
