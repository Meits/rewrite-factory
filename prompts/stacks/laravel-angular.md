# Стек цілі: Laravel 13 + Angular 19

## Структура
- `api/` Laravel 13, чисте (без внутрішніх пакетів), PHP запускай як `/opt/homebrew/opt/php/bin/php` (не alias `php85`, оболонкових alias тут немає). Composer через `/opt/homebrew/opt/php/bin/php /opt/homebrew/opt/php/bin/composer`.
- `web/` Angular 19.

## Laravel: шари і контексти
Контексти беруться із затвердженої карти контекстів прогону (`contexts.json`). Усередині контексту шари Domain / Application / Infrastructure / Http.
- Domain: багата модель там, де є інваріанти (наприклад, доступ і ролі, бізнес-правила зі станами); без `Illuminate\*` і без Infrastructure.
- Pragmatic-контексти (збір даних, звіти, переважно SQL): query-сервіси і read-моделі; напрям залежностей Http → Application → Infrastructure.
- Схема БД та сама, що в оригіналу; Eloquent-моделі лягають на наявні таблиці, міграції не міняють схему.
- Тонкі контролери: приймають Form Request, віддають API Resource, логіку делегують дії/сервісу.
- Вхід: Form Request і DTO; вихід: Resource. Без масивів довільної форми між шарами.
- Репозиторії й сервіси лише там, де є сенс; не обгортай Eloquent заради обгортки.
- Інструменти (нуль помилок): PHPStan/Larastan рівень max, Pint, Deptrac. Конфіги `api/phpstan.neon`, `api/pint.json`, `api/deptrac.yaml` і `web/eslint.config.js` контролер кладе в `target` перед кожним раундом і перезаписує під час перевірки: не редагуй їх. Запускай ті самі інструменти локально до здачі: PHP-інструменти через `/opt/homebrew/opt/php/bin/php -d error_reporting=24575 vendor/bin/<інструмент>` (без `-d` вивід залежностей на PHP 8.5 засипає помилки). Конфіг Pint вимагає `declare(strict_types=1)` у КОЖНОМУ PHP-файлі (міграції теж) і `final` класи.
- Порушення меж Deptrac виправляй кодом (інтерфейс, інший шар), а не `api/deptrac.yaml`: цей файл чужий для будь-якої одиниці.
- Тест не перевіряє життя процесу сигналом 0 (`posix_kill($pid, 0)`) без урахування зомбі: завершений, але не прибраний процес відповідає як живий. Перевіряй стан процесу або збирай його через `pcntl_waitpid`.

## Angular 19
- Standalone-компоненти, без NgModule у новому коді.
- `ChangeDetectionStrategy.OnPush` на кожному компоненті.
- Signals для стану (`signal`, `computed`, `effect`); `input()`/`output()`/`model()` замість декораторів; `viewChild()` замість `@ViewChild`.
- `inject()` замість ін'єкції через конструктор; без побічних ефектів у конструкторі.
- Вбудований control flow `@if`/`@for`/`@switch`; у `@for` завжди `track` за ідентифікатором.
- `[class.x]`/`[style.x]` замість `ngClass`/`ngStyle`. Inline-стилі оригіналу переносяться як є (дослівно), доки обчислений вигляд збігається.
- Без геттерів і викликів методів у шаблонах: стан через signals або `computed`.
- `host` метадані замість `@HostBinding`/`@HostListener`.
- Форми: типізований `new FormGroup<{...}>` з `FormControl<T>`, без `FormBuilder`; параметри запиту = одна типізована група.
- Підписки: `takeUntilDestroyed`, `async` або `toSignal`; без вкладених підписок; `subscribe` лише з одним `next`, помилки через `catchError`.
- Сервіси повертають `Observable<T>`, HttpClient з DTO-генериком на межі; інтерфейси й моделі в окремих `*.interface.ts`/`*.model.ts`, не inline.
- Guards, resolvers, interceptors як функції; lazy `loadComponent`/`loadChildren`.
- Без `any`, `as any`, `eslint-disable`. Порядок членів класу: input/output, inject, константи, змінні, signals, computed, конструктор, методи, `ngOnDestroy` останнім.
- Інструменти (нуль помилок): `tsc --noEmit` strict, ESLint (angular-eslint). Конфіг `web/eslint.config.js` не редагуй.
