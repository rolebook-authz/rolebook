#!/bin/sh
# Provisions the contract, query reader, legacy writer and fixture setup roles on one or more
# disposable PostgreSQL containers listening on 127.0.0.1:<port>. rolebook_fixture_setup may create
# databases and roles but is not a superuser. Three consumers connect as it, through
# ROLEBOOK_POSTGRES_SETUP_URL: the fixture setup of the Better Auth ORM suites, whose assertions still
# run as rolebook_contract, and the ROLEBOOK-206 and ROLEBOOK-230 experiments, which create the
# alternative role of their session-role tests. Each parallel worker gets its own container so cluster-wide state
# (pg_snapshot_xmin, pg_locks, pg_stat_activity, max_connections) is isolated.
set -eu

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <port> [<port> ...]" >&2
  exit 1
fi

export PGPASSWORD="rolebook-bootstrap"

for port in "$@"; do
  psql "postgresql://rolebook_bootstrap@127.0.0.1:${port}/rolebook" --set ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE rolebook_contract LOGIN PASSWORD 'rolebook-contract' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE rolebook_query_reader LOGIN PASSWORD 'rolebook-query-reader' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE rolebook_legacy_writer LOGIN PASSWORD 'rolebook-legacy-contract' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE rolebook_fixture_setup LOGIN PASSWORD 'rolebook-fixture-setup' NOSUPERUSER CREATEDB CREATEROLE NOINHERIT;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
REVOKE ALL ON DATABASE template0 FROM PUBLIC;
REVOKE ALL ON DATABASE template1 FROM PUBLIC;
REVOKE ALL ON DATABASE rolebook FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE rolebook TO rolebook_contract;
GRANT CONNECT ON DATABASE rolebook TO rolebook_legacy_writer, rolebook_query_reader;
GRANT CONNECT ON DATABASE rolebook TO rolebook_fixture_setup;
REVOKE TEMPORARY ON DATABASE rolebook FROM rolebook_contract;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM rolebook_contract;
-- Only bootstrap can create templates. Test that copying builtin functions does
-- not confer builtin trust, without giving either test role elevated privileges.
CREATE SCHEMA rolebook_query_fixture;
CREATE TEXT SEARCH TEMPLATE rolebook_query_fixture.copy_template
  (INIT=pg_catalog.dsimple_init, LEXIZE=pg_catalog.dsimple_lexize);
GRANT USAGE ON SCHEMA rolebook_query_fixture TO rolebook_contract;
SQL
done
