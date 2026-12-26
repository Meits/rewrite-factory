#!/usr/bin/env bash
# Піднімає оригінал (Next.js) і переписану версію (Laravel + Angular) поруч і порівнює їх однаковими запитами й однаковим шляхом у браузері.
# Потрібні Docker, Node 22, PHP 8.3+ з pdo_pgsql, Composer, Google Chrome. Без моделей. Робоча тека: homework/work/compare.
# bash homework/compare/run.sh [keep]   keep = лишити обидва застосунки працювати до Enter
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$ROOT/homework/work/compare/$(date +%H%M%S)
PHP=${PHP:-php}
DB=rf-compare-$$
DB_PORT=${DB_PORT:-55435} OLD_PORT=${OLD_PORT:-5420} API_PORT=${API_PORT:-8000} NEW_PORT=${NEW_PORT:-4300}
export OLD_URL=http://localhost:$OLD_PORT NEW_URL=http://localhost:$NEW_PORT
for p in "$OLD_PORT" "$API_PORT" "$NEW_PORT"; do
  if curl -s -o /dev/null "http://localhost:$p"; then echo "порт $p зайнятий"; exit 2; fi
done
pids=()
stop() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; docker stop "$DB" >/dev/null 2>&1; }
trap stop EXIT
mkdir -p "$WORK"
cp -R "$ROOT/examples/taskboard-next" "$WORK/old"; cp -R "$ROOT/examples/taskboard-laravel-angular" "$WORK/new"

echo "== база"
docker run -d --rm --name "$DB" -e POSTGRES_USER=tb -e POSTGRES_PASSWORD=tb -e POSTGRES_DB=old -p "127.0.0.1:$DB_PORT:5432" postgres:16-alpine >/dev/null
until docker exec "$DB" psql -h 127.0.0.1 -U tb -d old -c 'select 1' >/dev/null 2>&1; do sleep 1; done
docker exec "$DB" createdb -U tb new

echo "== збірка (лог: $WORK)"
printf 'DATABASE_URL=postgres://tb:tb@127.0.0.1:%s/old\nSESSION_SECRET=compare-only\n' "$DB_PORT" > "$WORK/old/.env.local"
(cd "$WORK/old" && npm ci --no-audit --no-fund && npm run db:migrate && npm run db:seed && npm run build) > "$WORK/old.log" 2>&1 & a=$!
(cd "$WORK/new/api" && "$PHP" "$(command -v composer)" install --no-interaction --prefer-dist) > "$WORK/api.log" 2>&1 & b=$!
(cd "$WORK/new/web" && npm ci --no-audit --no-fund) > "$WORK/web.log" 2>&1 & c=$!
fail=0; wait $a || fail=1; wait $b || fail=1; wait $c || fail=1
[ $fail -eq 0 ] || { echo "збірка не вдалась, дивіться логи"; exit 2; }
docker exec "$DB" sh -c 'pg_dump -U tb old | psql -q -U tb new' >/dev/null

echo "== запуск"
(cd "$WORK/old" && exec env NODE_ENV=production node node_modules/next/dist/bin/next start -p "$OLD_PORT") >> "$WORK/old.log" 2>&1 & pids+=($!)
export APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr DB_CONNECTION=pgsql DB_HOST=127.0.0.1 DB_PORT DB_DATABASE=new DB_USERNAME=tb DB_PASSWORD=tb
APP_KEY="base64:$(openssl rand -base64 32)"; export APP_KEY
(cd "$WORK/new/api" && exec "$PHP" -S "127.0.0.1:$API_PORT" -t public public/index.php) >> "$WORK/api.log" 2>&1 & pids+=($!)
sed "s/localhost:8000/127.0.0.1:$API_PORT/" "$WORK/new/web/proxy.conf.json" > "$WORK/proxy.json"
(cd "$WORK/new/web" && exec node node_modules/@angular/cli/bin/ng.js serve --port "$NEW_PORT" --proxy-config "$WORK/proxy.json") >> "$WORK/web.log" 2>&1 & pids+=($!)
for u in "$OLD_URL/login" "http://127.0.0.1:$API_PORT/api/me" "$NEW_URL/login"; do
  for _ in $(seq 90); do curl -s -o /dev/null "$u" && break; sleep 1; done
done
echo "оригінал $OLD_URL, переписана версія $NEW_URL (admin@example.test / secret)"

code=0
echo "== шлях користувача в браузері"; node "$ROOT/homework/compare/browser-walk.mjs" "$WORK/shots" || code=1
echo "== API, 60 запитів"; node "$ROOT/homework/compare/api-parity.mjs" > "$WORK/api-parity.log" || code=1
grep -A2 '^DIFF' "$WORK/api-parity.log" || true; tail -1 "$WORK/api-parity.log"
[ "${1:-}" = keep ] && read -r -p "Enter, щоб зупинити: " _
exit $code
