/**
 * Gate for the suites that need a real PostgreSQL server.
 *
 * Skipping when `ROLEBOOK_POSTGRES_TEST_URL` is absent keeps `bun test` usable without a database,
 * but a silent skip is indistinguishable from a pass - and these are the suites that prove the
 * SERIALIZABLE and row-lock behaviour the security model rests on. So a local run says loudly what
 * it did not check, and CI sets `ROLEBOOK_REQUIRE_POSTGRES=1` to turn the skip into a failure.
 *
 * When Bun runs test files across parallel worker processes (`BUN_TEST_WORKER_ID`), each worker
 * MUST receive its own isolated PostgreSQL server cluster via `ROLEBOOK_POSTGRES_TEST_URLS`
 * (comma-separated URLs with distinct host:port endpoints). Cluster-level isolation is required
 * because PostgreSQL transaction horizons (`pg_snapshot_xmin`), `pg_locks`, and `pg_stat_activity`
 * are cluster-wide across databases. Sharing one server across parallel workers fails closed.
 */
const WORKER_ID_PATTERN = /^[1-9]\d*$/;

function parseUrlList(name: string, raw: string): readonly string[] {
	const urls = raw
		.split(/[,\n]/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (urls.length === 0) {
		throw new Error(`${name} must list at least one PostgreSQL URL.`);
	}
	return urls;
}

function parseEndpoint(
	name: string,
	rawUrl: string,
): {
	readonly endpoint: string;
	readonly database: string;
	readonly username: string;
} {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`${name} contains an invalid URL.`);
	}
	if (!parsed.hostname) {
		throw new Error(`${name} URL must include a host.`);
	}
	const port = parsed.port || "5432";
	const database = parsed.pathname.replace(/^\/+/, "");
	if (!database) {
		throw new Error(`${name} URL must include a database name.`);
	}
	return {
		endpoint: `${parsed.hostname.toLowerCase()}:${port}`,
		database,
		username: parsed.username,
	};
}

export function resolvePostgresWorkerUrls(env: Readonly<Record<string, string | undefined>>): {
	readonly testUrl: string | undefined;
	readonly legacyRoleUrl: string | undefined;
	readonly required: boolean;
} {
	const required = /^(1|true|yes|on)$/i.test(env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
	const workerId = env.BUN_TEST_WORKER_ID?.trim();
	const rawUrl = env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
	const rawLegacyUrl = env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URL?.trim() || undefined;
	const rawUrls = env.ROLEBOOK_POSTGRES_TEST_URLS?.trim() || undefined;
	const rawLegacyUrls = env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS?.trim() || undefined;

	let testUrl: string | undefined;
	let legacyRoleUrl: string | undefined;

	if (workerId) {
		if (!WORKER_ID_PATTERN.test(workerId)) {
			throw new Error(`Invalid BUN_TEST_WORKER_ID "${workerId}": expected a positive integer.`);
		}
		if (rawUrls) {
			const urls = parseUrlList("ROLEBOOK_POSTGRES_TEST_URLS", rawUrls);
			const parsedPrimary = urls.map((entry) =>
				parseEndpoint("ROLEBOOK_POSTGRES_TEST_URLS", entry),
			);
			const seenEndpoints = new Set<string>();
			for (const entry of parsedPrimary) {
				if (seenEndpoints.has(entry.endpoint)) {
					throw new Error(
						`ROLEBOOK_POSTGRES_TEST_URLS must assign each parallel worker a distinct PostgreSQL server endpoint (duplicate ${entry.endpoint}).`,
					);
				}
				seenEndpoints.add(entry.endpoint);
			}
			const workerIndex = Number(workerId) - 1;
			if (workerIndex >= urls.length) {
				throw new Error(
					`BUN_TEST_WORKER_ID=${workerId} exceeds ROLEBOOK_POSTGRES_TEST_URLS count (${urls.length}).`,
				);
			}
			testUrl = urls[workerIndex];
			if (rawLegacyUrls) {
				const legacyUrls = parseUrlList("ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS", rawLegacyUrls);
				if (legacyUrls.length !== urls.length) {
					throw new Error(
						`ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS count (${legacyUrls.length}) must match ROLEBOOK_POSTGRES_TEST_URLS count (${urls.length}).`,
					);
				}
				for (let index = 0; index < legacyUrls.length; index += 1) {
					const primary = parsedPrimary[index];
					const legacyUrl = legacyUrls[index];
					if (!primary || !legacyUrl) continue;
					const legacy = parseEndpoint("ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS", legacyUrl);
					if (legacy.endpoint !== primary.endpoint || legacy.database !== primary.database) {
						throw new Error(
							`ROLEBOOK_POSTGRES_LEGACY_ROLE_URLS[${index + 1}] must target the same server endpoint and database as ROLEBOOK_POSTGRES_TEST_URLS[${index + 1}].`,
						);
					}
				}
				legacyRoleUrl = legacyUrls[workerIndex];
			}
		} else if (rawUrl) {
			throw new Error(
				"Parallel PostgreSQL tests require ROLEBOOK_POSTGRES_TEST_URLS with a distinct " +
					"PostgreSQL server per worker; refusing to share ROLEBOOK_POSTGRES_TEST_URL across " +
					"parallel workers.",
			);
		}
	} else {
		testUrl = rawUrl;
		legacyRoleUrl = rawLegacyUrl;
	}

	if (!testUrl && required) {
		throw new Error(
			"ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty, so the real " +
				"PostgreSQL concurrency and role-fence suites cannot run. Provide the URL, or unset " +
				"ROLEBOOK_REQUIRE_POSTGRES to skip them.",
		);
	}

	return { testUrl, legacyRoleUrl, required };
}

const resolved = resolvePostgresWorkerUrls(process.env);

if (!resolved.testUrl && !resolved.required) {
	console.warn(
		"\n! SKIPPING the real PostgreSQL suites: ROLEBOOK_POSTGRES_TEST_URL is not set.\n" +
			"  Serializable-concurrency and role-fence coverage did NOT run in this invocation.\n" +
			"  Set ROLEBOOK_POSTGRES_TEST_URL to run them, or ROLEBOOK_REQUIRE_POSTGRES=1 to fail\n" +
			"  instead of skipping.\n",
	);
}

/** The configured server URL, or `undefined` when these suites must be skipped. */
export const postgresTestUrl = resolved.testUrl;

/**
 * R6 §6 old-credential drain evidence needs a second, separately provisioned LOGIN role with CONNECT
 * only (no CREATE, no memberships), e.g. `rolebook_legacy_writer`. The old-role suite itself fails
 * (never skips) when PostgreSQL is required and this URL is missing.
 */
export const postgresLegacyRoleUrl = resolved.legacyRoleUrl;
export const postgresRequired = resolved.required;
