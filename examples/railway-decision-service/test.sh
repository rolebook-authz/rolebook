#!/bin/sh
set -eu
cd "$(dirname "$0")"
image=rolebook-railway-example:local
docker build -t "$image" .
for value in '' invalid; do
  if docker run --rm --network none -e ROLEBOOK_DEMO_TOKEN="$value" "$image"; then
    echo "Expected startup to fail without a valid token" >&2
    exit 1
  fi
done
ROLEBOOK_DEMO_TOKEN=$(openssl rand -hex 32)
export ROLEBOOK_DEMO_TOKEN
id=$(docker run --rm -d --read-only --network none -e PORT=9876 -e ROLEBOOK_DEMO_TOKEN "$image")
trap 'docker rm -f "$id" >/dev/null 2>&1 || true' EXIT
docker exec "$id" node -e '
(async () => {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch("http://127.0.0.1:9876/readyz")).ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error("Readiness timed out");
})();'
docker exec "$id" node smoke.mjs
