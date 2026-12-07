#!/bin/sh
# Smoke-tests a built decision-service image with the test-only configuration module in this
# folder, run from the repository root:
#
#   docker build -f packages/decision-service/Dockerfile -t rolebook-decision-service:smoke .
#   sh packages/decision-service/tests/fixtures/container/container-smoke.sh rolebook-decision-service:smoke
#
# 1. Plain HTTP: the container reports healthy, /healthz and /readyz answer 200, and the shared
#    wire conformance corpus replays against the container's socket.
# 2. TLS configured only in the module: the health probe follows the module's scheme.
# 3. TLS with client certificates required, only in the module: the probe falls back to TCP.
#
# Every container runs with a read-only root filesystem, no capabilities and no new privileges, and
# is removed on exit. Requires Docker, curl and Bun.
set -eu

image=${1:?usage: container-smoke.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../../.." && pwd)
tls_dir="$root/packages/decision-service/tests/fixtures/tls"
# Containers carry this label so a caller (CI) can also remove them after an interrupted run.
label="rolebook.decision-service.smoke=${ROLEBOOK_SMOKE_ID:-$$-$(date +%s)}"

cleanup() {
	ids=$(docker ps -aq --filter "label=$label")
	if [ -n "$ids" ]; then
		# shellcheck disable=SC2086
		docker rm -f $ids >/dev/null
	fi
}
trap cleanup EXIT INT TERM

# start <listener>: runs a detached container and prints its id.
start() {
	docker run -d \
		--label "$label" \
		--read-only \
		--cap-drop ALL \
		--security-opt no-new-privileges \
		--health-interval 2s \
		--health-start-period 2s \
		--health-timeout 5s \
		--health-retries 3 \
		-e "ROLEBOOK_FIXTURE_LISTENER=$1" \
		-v "$here:/app/config:ro" \
		-v "$tls_dir:/app/tls:ro" \
		-p 127.0.0.1::8443 \
		"$image"
}

# healthy <id>: waits up to 60 s for the image's HEALTHCHECK to report healthy.
healthy() {
	i=0
	while [ "$i" -lt 60 ]; do
		status=$(docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null || echo missing)
		case "$status" in
		healthy) return 0 ;;
		unhealthy | missing)
			echo "container $1 is $status" >&2
			docker logs "$1" >&2 || true
			return 1
			;;
		esac
		i=$((i + 1))
		sleep 1
	done
	echo "container $1 did not become healthy in time" >&2
	docker logs "$1" >&2 || true
	return 1
}

port() {
	docker port "$1" 8443/tcp | sed -n 's/^127\.0\.0\.1:\([0-9][0-9]*\)$/\1/p' | head -n 1
}

echo "== plain HTTP from the configuration module"
http=$(start http)
healthy "$http"
http_port=$(port "$http")
for route in healthz readyz; do
	code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$http_port/$route")
	echo "GET /$route -> $code"
	test "$code" = 200
done
bun "$here/replay.ts" "http://127.0.0.1:$http_port"

echo "== TLS from the configuration module only"
tls=$(start tls)
healthy "$tls"
tls_port=$(port "$tls")
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --cacert "$tls_dir/ca.pem" \
	--resolve "localhost:$tls_port:127.0.0.1" "https://localhost:$tls_port/readyz")
echo "GET https /readyz -> $code"
test "$code" = 200

echo "== TLS with required client certificates from the configuration module only"
mtls=$(start mtls)
healthy "$mtls"
mtls_port=$(port "$mtls")
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 --cacert "$tls_dir/ca.pem" \
	--cert "$tls_dir/client.pem" --key "$tls_dir/client.key" \
	--resolve "localhost:$mtls_port:127.0.0.1" "https://localhost:$mtls_port/readyz")
echo "GET mTLS /readyz -> $code"
test "$code" = 200

echo "decision-service container smoke test passed"
