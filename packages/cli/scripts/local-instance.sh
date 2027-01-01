#!/usr/bin/env bash
# `zveltio local` from nothing: an instance of the given image with a schema, an
# extension, a function and a seed, brought up twice (the second run changes nothing) and
# once more with a changed extension, then removed.
#   packages/cli/scripts/local-instance.sh zveltio-engine:ci
set -euo pipefail
IMAGE="${1:?the engine image to run}"
CLI="$(cd "$(dirname "$0")/.." && pwd)/src/index.ts"
WORK="$(mktemp -d)"
export XDG_CONFIG_HOME="$WORK/config"
PORT="${PORT:-3056}"
zv() { bun "$CLI" "$@"; }

cp -r "$(dirname "$CLI")/test-fixtures/local" "$WORK/shop"
cd "$WORK/shop"
finish() {
  code=$?
  name=$(docker compose ls -a --format json | grep -o '"zveltio-shop-[a-z0-9]*"' | tr -d '"' | head -1)
  if [ -n "$name" ]; then
    [ "$code" = 0 ] || docker compose -p "$name" logs --tail 80 engine
    docker compose -p "$name" -f .zveltio/docker-compose.yml down --volumes >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit "$code"
}
trap finish EXIT

start=$SECONDS
zv local --image "$IMAGE" --port "$PORT"
echo "First start: $((SECONDS - start)) s"
# Under two minutes with the images already here is the promise (docs/engine/cli.md).
[ $((SECONDS - start)) -lt 120 ] || { echo "zveltio local took two minutes or more" >&2; exit 1; }

token=$(grep -o '"http://localhost:'"$PORT"'": *"[^"]*"' "$XDG_CONFIG_HOME/zveltio/credentials.json" | sed 's/.*"\([^"]*\)"$/\1/')
orders=$(curl -sf "http://localhost:$PORT/api/data/orders?expand=customer" -H "Authorization: Bearer $token")
grep -q '"name":"Ion"' <<<"$orders" || { echo "The order does not name its customer: $orders" >&2; exit 1; }
curl -sf "http://localhost:$PORT/admin" -o /dev/null

made=$(curl -sf "http://localhost:$PORT/api/data/notes_items" -H "Authorization: Bearer $token" \
  -H 'Content-Type: application/json' -d '{"title":"kept"}')
grep -q '"title":"kept"' <<<"$made" || { echo "The extension's collection took no record: $made" >&2; exit 1; }

total=$(curl -sf "http://localhost:$PORT/api/fn/order-total" -H "Authorization: Bearer $token" \
  -H 'Content-Type: application/json' -d '{"lines":[{"price":2},{"price":3}]}')
grep -q '"total":5' <<<"$total" || { echo "The function did not add: $total" >&2; exit 1; }

again=$(zv local 2>/dev/null)
grep -q 'No changes' <<<"$again"
grep -q 'customers: kept' <<<"$again"
grep -q 'extension notes: no changes' <<<"$again"

# A changed file reaches the instance, at the same version, and the records stay.
sed -i 's/"required": true }]/"required": true }, { "name": "pinned", "type": "boolean" }]/' \
  extensions/notes/schema/collections/notes_items.json
zv local 2>/dev/null | grep -q 'extension notes: updated'
notes=$(curl -sf "http://localhost:$PORT/api/data/notes_items" -H "Authorization: Bearer $token")
grep -q '"title":"kept"' <<<"$notes" && grep -q '"pinned"' <<<"$notes" ||
  { echo "The changed extension did not reach the instance: $notes" >&2; exit 1; }

# The engine refuses a version that drops a field. The old files put back are the old version again.
file=extensions/notes/schema/collections/notes_items.json
cp "$file" "$WORK/kept.json"
sed -i 's/, { "name": "pinned", "type": "boolean" }//' "$file"
! zv local >/dev/null 2>&1 || { echo "A dropped field was not refused" >&2; exit 1; }
cp "$WORK/kept.json" "$file"
zv local 2>/dev/null | grep -q 'extension notes: updated'
curl -sf "http://localhost:$PORT/api/data/notes_items" -H "Authorization: Bearer $token" -o /dev/null
zv local code | grep -Eq '^[0-9]{6} '
echo "✓ zveltio local: schema, extension, seed, administrator, and a second run that changes nothing"
