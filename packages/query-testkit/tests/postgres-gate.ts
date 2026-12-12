/** Each worker can use its own URL. Sharing a server is safe here because schemas are private. */
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");

function workerUrl(): string | undefined {
	const worker = process.env.BUN_TEST_WORKER_ID?.trim();
	const list = process.env.ROLEBOOK_POSTGRES_TEST_URLS?.trim();
	if (!worker || !list) return undefined;
	if (!/^[1-9]\d*$/.test(worker)) throw new Error("BUN_TEST_WORKER_ID must be a positive integer.");
	const urls = list
		.split(/[,\n]/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	const url = urls[Number(worker) - 1];
	if (url === undefined)
		throw new Error("BUN_TEST_WORKER_ID exceeds the number of ROLEBOOK_POSTGRES_TEST_URLS.");
	return url;
}

const url = workerUrl() ?? (process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined);

if (url === undefined && required)
	throw new Error(
		"ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty, so the " +
			"handwritten-postgres merge case cannot run. Provide the URL, or unset " +
			"ROLEBOOK_REQUIRE_POSTGRES to skip it.",
	);

if (url === undefined)
	console.warn(
		"\n! SKIPPING handwritten-postgres: ROLEBOOK_POSTGRES_TEST_URL is not set.\n" +
			"  The real-PostgreSQL merge case did NOT run in this invocation.\n",
	);

export { url as postgresTestUrl, required as postgresRequired };
