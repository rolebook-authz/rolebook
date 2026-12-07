# Delegated check contention, December 2026

This report measures the public `checkDelegated()` call through commit in a PostgreSQL
`SERIALIZABLE` or SQLite `BEGIN IMMEDIATE` transaction while grants change.
The measurements describe one local workload. The harness asserts authorization outcomes
and records timing separately. The benchmark loop excludes `listGrants()`, a self-service
inspection operation that should stay off hot authorization paths.

## Fixture and method

- **Authority:** one tenant, one document and an independently issued root grant per wave.
  The represented subject holds the reader role and the agent has no allow of its own.
  The production service and store perform discovery, locks, admission, clock reads and
  policy evaluation. Eligibility, anchor incarnation and party bindings use fixed in-process
  fixtures. External identity latency, child chains and application SQL are outside this run.
- **Grid:** 1, 4 and 12 concurrent check workers, each with its own connection. A separate writer
  races on the same grant every fourth wave, alternating revocation and narrowing the onward-hop
  budget from one to zero. A narrowed root still permits this check. Each wave starts together
  and ends when every operation commits. Ten warm-up waves precede 100 measured waves per cell.
  All issuance and worker startup happen outside the measured interval.
- **Assertions:** checks allow unless a revocation races with them. A completed revoke must
  refuse a subsequent check and a completed narrowing must allow it. Unexpected decisions,
  failed writers, unrecognized retry errors and exhausted attempts fail the run.
- **Latency and throughput:** nearest-rank p50/p95/p99 per check in milliseconds, including
  transaction setup, all retries and commit. Checks/s counts completed checks divided by elapsed
  time for the measured waves, including worker coordination and writer completion.
- **Retries:** failed attempts divided by total attempts for that operation class. The harness
  counts the actual driver error code at the transaction boundary. The backoff after retry
  number `n` is `min(16, 2*n)` ms. Ceilings of 10 PostgreSQL and 100 SQLite attempts expose
  the queue tail in this fixture. Production defaults, including the first attempt, are 3 for PostgreSQL and
  10 for SQLite.
- **Waiting:** PostgreSQL samples the age of the oldest ungranted lock for the benchmark
  connections through `pg_locks.waitstart`, sleeping 2 ms between queries. Short waits can
  escape sampling. SQLite admission time runs from the first attempt until the final successful
  transaction callback starts. It includes retries and scheduling before admission.

## Environment

- **Machine:** MacBookPro18,2, Apple M1 Max (10 logical CPUs), 32 GiB RAM. Both databases ran on local APFS.
- **Software:** Darwin 27.2.0 arm64, Bun 1.4.3, Homebrew PostgreSQL 18.7, Bun SQLite 3.54.0.
- **PostgreSQL:** ephemeral UTF-8 cluster, C locale, loopback TCP, restricted login with schema creation,
  128 MiB shared buffers, 100 maximum connections, fsync and synchronous commits enabled.
- **SQLite:** temporary WAL file, foreign keys on, busy timeout zero, one connection per Bun worker.
- **Host load:** other workloads shared the machine. The raw files include start and end load averages.

Reproduce from the repository root with a local PostgreSQL test database. The login needs permission
to create a schema. The harness creates a uniquely named schema and drops it on exit. SQLite creates
and removes its own temporary directory.

```sh
bun ci
bun run build:packages
bench=docs/measurements/delegated-check-contention-2026-12
# Set ROLEBOOK_POSTGRES_TEST_URL to the local test database URL.
bun "$bench/run.mjs" postgres
bun "$bench/run.mjs" sqlite
```

For a disposable Homebrew cluster, run the following in a subshell from the repository root
after building the packages. Local bootstrap uses a private Unix socket directory and TCP
connections authenticate with SCRAM. The exit trap stops the cluster and deletes its files.

```sh
(
  set -eu
  export PATH="$(brew --prefix postgresql@18)/bin:$PATH"
  cluster=$(mktemp -d /tmp/rolebook-grants.XXXXXXXX)
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  trap 'pg_ctl -D "$cluster/data" -m fast stop >/dev/null 2>&1 || :; rm -rf "$cluster"' EXIT
  initdb -D "$cluster/data" --no-locale -E UTF8 --auth-local=trust --auth-host=scram-sha-256
  pg_ctl -D "$cluster/data" -l "$cluster/server.log" -o "-k $cluster -p $port -h 127.0.0.1" start
  createdb -h "$cluster" -p "$port" rolebook
  password=$(openssl rand -hex 18)
  psql -h "$cluster" -p "$port" -d rolebook -v ON_ERROR_STOP=1 <<SQL
CREATE ROLE rolebook_contract LOGIN PASSWORD '$password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
REVOKE ALL ON DATABASE rolebook FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE rolebook TO rolebook_contract;
SQL
  export ROLEBOOK_POSTGRES_TEST_URL="postgresql://rolebook_contract:$password@127.0.0.1:$port/rolebook"
  bun docs/measurements/delegated-check-contention-2026-12/run.mjs postgres
)
```

[Harness and raw JSON results](./delegated-check-contention-2026-12/)

## Results

All 3,400 measured checks and 150 measured writes completed. Each cell has 25 writers
(13 revocations and 12 narrowings), so nearest-rank writer p99 is the sample maximum. A refusal during a revocation wave is a successful decision.

| Backend | Check workers | p50 ms | p95 ms | p99 ms | Checks/s | Check retries / attempts | Writer retries / attempts | Writer p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL | 1 | 1.86 | 2.68 | 6.98 | 429 | 2/102 (1.96%) | 0/25 | 3.52 |
| PostgreSQL | 4 | 2.21 | 3.51 | 7.30 | 1,409 | 4/404 (0.99%) | 0/25 | 4.54 |
| PostgreSQL | 12 | 4.32 | 8.77 | 10.61 | 1,920 | 52/1,252 (4.15%) | 0/25 | 7.63 |
| SQLite | 1 | 0.37 | 0.62 | 1.39 | 923 | 1/101 (0.99%) | 24/49 (48.98%) | 3.21 |
| SQLite | 4 | 3.28 | 14.60 | 23.49 | 244 | 611/1,011 (60.44%) | 81/106 (76.42%) | 35.40 |
| SQLite | 12 | 33.24 | 111.86 | 130.39 | 119 | 5,582/6,782 (82.31%) | 174/199 (87.44%) | 132.85 |

| Check workers | PostgreSQL samples with a lock waiter / samples | Oldest observed lock wait ms | SQLite check admission p95 ms |
| ---: | ---: | ---: | ---: |
| 1 | 1/89 | 0.41 | 0.06 |
| 4 | 5/105 | 0.78 | 13.84 |
| 12 | 8/189 | 0.87 | 111.10 |

## Stop and tuning criteria

Before relying on either transaction shape for another operation, repeat the target concurrency
with production-sized chains, realistic application fact reads and the intended pool and retry
policy. Require zero exhausted retries and zero incorrect post-commit decisions.

- **PostgreSQL:** hold rollout if either checks or writers experience more than 5% `40001`
  attempts or p99 exceeds 50 ms. The 18.7 run stayed below both gates. An earlier run on Homebrew PostgreSQL 17.12
  reached 5.36% retries and 15.08 ms p99 at twelve readers under different host load
  ([raw run](./delegated-check-contention-2026-12/postgres-17.json)). That run crossed the
  retry gate. Reduce concurrent work on the same grant or time holding chain locks and repeat
  before increasing concurrency.
- **SQLite:** start with one admission queue per database for delegated checks and grant writers,
  and `busy_timeout=0` for synchronous Bun connections sharing an event loop. Stop increasing
  concurrency if either class exceeds 10% busy attempts, check admission p95 exceeds 20 ms, or
  either class exceeds 50 ms p99. Even one check lane racing an independent writer exceeded
  the writer retry gate. At twelve check lanes the admission wait dominated p95. Measure the
  queued configuration, including caller wait and writer fairness, before adopting it.
