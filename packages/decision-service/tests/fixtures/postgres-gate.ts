/**
 * Gate for the suites that need a real PostgreSQL server: they run only when
 * ROLEBOOK_POSTGRES_TEST_URL is set, and ROLEBOOK_REQUIRE_POSTGRES=1 turns the skip into a failure.
 * Every fixture works in its own schema, so runs against a shared server do not collide.
 */
const url = process.env["ROLEBOOK_POSTGRES_TEST_URL"]?.trim() || undefined;
const required = /^(1|true|yes|on)$/i.test(process.env["ROLEBOOK_REQUIRE_POSTGRES"]?.trim() ?? "");

if (url === undefined && required)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");
if (url === undefined)
	console.warn(
		"\n! SKIPPING the real PostgreSQL Sharing authority suites: ROLEBOOK_POSTGRES_TEST_URL is not set.\n",
	);

export { url as postgresTestUrl };
