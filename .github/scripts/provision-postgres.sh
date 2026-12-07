#!/bin/sh
# Provisions the restricted contract and legacy roles on one or more disposable PostgreSQL
# containers listening on 127.0.0.1:<port>. Each parallel worker gets its own container so
# cluster-wide state (pg_snapshot_xmin, pg_locks, pg_stat_activity, max_connections) is isolated.
set -eu

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <port> [<port> ...]" >&2
  exit 1
fi

export PGPASSWORD="rolebook-bootstrap"

for port in "$@"; do
  psql "postgresql://rolebook_bootstrap@127.0.0.1:${port}/rolebook" --set ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE rolebook_contract LOGIN PASSWORD 'rolebook-contract' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE rolebook_legacy_writer LOGIN PASSWORD 'rolebook-legacy-contract' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template0 FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE rolebook FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE rolebook TO rolebook_contract;
GRANT CONNECT ON DATABASE rolebook TO rolebook_legacy_writer;
REVOKE TEMPORARY ON DATABASE rolebook FROM rolebook_contract;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM rolebook_contract;
SQL
done
