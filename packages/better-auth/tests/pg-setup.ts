/**
 * Fixture-setup credentials for the ORM PostgreSQL suites (`drizzle-postgres.test.ts`,
 * `prisma-postgres.test.ts`). A few of their tests need a second database or a throwaway role,
 * which the restricted test role may not create: CI connects as `rolebook_contract`, provisioned
 * NOCREATEDB NOCREATEROLE. `ROLEBOOK_POSTGRES_SETUP_URL` names a separate role on the same server
 * and database that may (CI provisions `rolebook_fixture_setup`: CREATEDB and CREATEROLE, not a
 * superuser). Only fixture setup and teardown run on it: creating and dropping the scratch
 * database or role, and granting the test role what it needs there. Everything a test asserts
 * runs on `ROLEBOOK_POSTGRES_TEST_URL` as the test role. No other suite reads this variable.
 *
 * Without `ROLEBOOK_POSTGRES_SETUP_URL`, setup runs on the test URL, which is enough when that role
 * is a superuser. A missing capability skips the tests that need it, and with
 * `ROLEBOOK_REQUIRE_POSTGRES` set it fails the suite instead (`requireSetupCapabilities()`).
 */
import pg from "pg";
import { POSTGRES_URL } from "./pg.js";

const REQUIRED = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");

/** The URL fixture setup connects with: the setup URL when set, else the test URL. */
export const SETUP_URL = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim() || POSTGRES_URL;

export interface SetupCapabilities {
	/** The setup role may create (and drop) a scratch database. */
	readonly createdb: boolean;
	/** The setup role may create (and drop) a scratch role and grant it to the test role. */
	readonly createrole: boolean;
	/** The citext extension is available on the server (the test role creates it in its schema). */
	readonly citext: boolean;
}

interface ServerIdentity {
	readonly database: string;
	readonly port: string;
	/** Postmaster start as epoch seconds: independent of each role's TimeZone setting. */
	readonly started: string;
	readonly role: string;
}

async function identify(url: string): Promise<ServerIdentity & SetupCapabilities> {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		const { rows } = await client.query(
			`SELECT current_database()::text AS database, coalesce(inet_server_port()::text, '') AS port,
  extract(epoch FROM pg_postmaster_start_time())::text AS started, current_user::text AS role,
  r.rolsuper OR r.rolcreatedb AS createdb, r.rolsuper OR r.rolcreaterole AS createrole,
  EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'citext') AS citext
FROM pg_roles r WHERE r.rolname = current_user`,
		);
		const row = rows[0];
		return {
			database: String(row?.database),
			port: String(row?.port),
			started: String(row?.started),
			role: String(row?.role),
			createdb: row?.createdb === true,
			createrole: row?.createrole === true,
			citext: row?.citext === true,
		};
	} finally {
		await client.end();
	}
}

const probed = await (async () => {
	if (POSTGRES_URL === undefined || SETUP_URL === undefined) return undefined;
	const test = await identify(POSTGRES_URL);
	const setup = SETUP_URL === POSTGRES_URL ? test : await identify(SETUP_URL);
	if (
		setup.database !== test.database ||
		setup.port !== test.port ||
		setup.started !== test.started
	)
		throw new Error(
			"ROLEBOOK_POSTGRES_SETUP_URL must reach the server and database of ROLEBOOK_POSTGRES_TEST_URL",
		);
	return { testRole: test.role, setup, citext: test.citext };
})();

/** What fixture setup may do on the test server; all false without a test URL. */
export const SETUP_CAPS: SetupCapabilities = {
	createdb: probed?.setup.createdb === true,
	createrole: probed?.setup.createrole === true,
	citext: probed?.citext === true,
};

/** With `ROLEBOOK_REQUIRE_POSTGRES` set, a missing setup capability fails `suite` at load. */
export function requireSetupCapabilities(suite: string): void {
	if (!REQUIRED || POSTGRES_URL === undefined) return;
	for (const [capability, present] of Object.entries(SETUP_CAPS))
		if (!present)
			throw new Error(
				`ROLEBOOK_REQUIRE_POSTGRES is set but the test server lacks ${capability}, which the ${suite} suite needs (set ROLEBOOK_POSTGRES_SETUP_URL to a role with CREATEDB and CREATEROLE; see docs/MAINTAINING.md)`,
			);
}

function quote(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

function testRole(): string {
	if (probed === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	return probed.testRole;
}

async function onSetup<T>(database: string | undefined, run: (client: pg.Client) => Promise<T>) {
	if (SETUP_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const url = new URL(SETUP_URL);
	if (database !== undefined) url.pathname = `/${database}`;
	const client = new pg.Client({ connectionString: url.toString() });
	await client.connect();
	try {
		return await run(client);
	} finally {
		await client.end();
	}
}

/**
 * A scratch database on the test server, created by the setup role. The test role may connect to
 * it, create schemas in it and create tables in its `public` schema. `url` is the test URL with the
 * scratch database; `drop()` removes it (end every pool to it first). With `template`, it starts as a
 * copy of that database, which no session may be connected to.
 */
export async function createScratchDatabase(
	name: string,
	template?: string,
): Promise<{ readonly url: string; drop(): Promise<void> }> {
	const role = testRole();
	const source = template === undefined ? "" : ` TEMPLATE ${quote(template)}`;
	await onSetup(undefined, (client) => client.query(`CREATE DATABASE ${quote(name)}${source}`));
	// A backend still exiting may briefly refuse FORCE with 42501 or keep the database in use with
	// 55006; the drop is retried for up to five seconds before the error surfaces.
	const drop = () =>
		onSetup(undefined, async (client) => {
			const deadline = Date.now() + 5_000;
			for (;;) {
				try {
					await client.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
					return;
				} catch (error) {
					const code = (error as { readonly code?: unknown } | null)?.code;
					if ((code !== "42501" && code !== "55006") || Date.now() >= deadline) throw error;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		});
	try {
		await onSetup(name, async (client) => {
			await client.query(`GRANT CONNECT, CREATE ON DATABASE ${quote(name)} TO ${quote(role)}`);
			await client.query(`GRANT CREATE ON SCHEMA public TO ${quote(role)}`);
		});
	} catch (error) {
		await drop().catch(() => {});
		throw error;
	}
	const url = new URL(POSTGRES_URL as string);
	url.pathname = `/${name}`;
	return { url: url.toString(), drop };
}

const templates = new Map<string, ReturnType<typeof buildTemplate>>();

async function buildTemplate(build: (url: string) => Promise<void>) {
	const name = `rbtemplate_${crypto.randomUUID().replaceAll("-", "")}`;
	const { url, drop } = await createScratchDatabase(name);
	try {
		await build(url);
	} catch (error) {
		await drop().catch(() => {});
		throw error;
	}
	return { name, drop };
}

/**
 * A scratch database holding what `build` creates. `build` runs once per `key` and must end every
 * session it opens; later calls copy its database, relation OIDs included. A failed build is not
 * kept, so the next call builds again. A file that calls this registers
 * `afterAll(dropScratchTemplates, 60_000)`.
 */
export async function createScratchCopy(
	name: string,
	key: string,
	build: (url: string) => Promise<void>,
): ReturnType<typeof createScratchDatabase> {
	const template = templates.get(key) ?? buildTemplate(build);
	templates.set(key, template);
	let source: string;
	try {
		source = (await template).name;
	} catch (error) {
		// A late waiter must not evict a newer build.
		if (templates.get(key) === template) templates.delete(key);
		throw error;
	}
	return createScratchDatabase(name, source);
}

/** Drops every template, then throws the first error if a drop failed. */
export async function dropScratchTemplates(): Promise<void> {
	const built = await Promise.allSettled(templates.values());
	templates.clear();
	const errors: unknown[] = [];
	for (const template of built) {
		if (template.status === "rejected") continue;
		try {
			await template.value.drop();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw errors[0];
}

/**
 * A scratch NOLOGIN role, created by the setup role and granted to the test role (so a test
 * connection may `SET ROLE` to it). The test role grants it privileges on its own schema.
 * `drop(owner)` revokes those privileges through `owner` (a connection as the test role) and
 * then drops the role.
 */
export async function createScratchRole(
	name: string,
	schema: string,
): Promise<{ readonly name: string; drop(owner: pg.Pool): Promise<void> }> {
	const role = testRole();
	await onSetup(undefined, async (client) => {
		await client.query(`CREATE ROLE ${quote(name)} NOLOGIN`);
		try {
			await client.query(`GRANT ${quote(name)} TO ${quote(role)}`);
		} catch (error) {
			await client.query(`DROP ROLE ${quote(name)}`).catch(() => {});
			throw error;
		}
	});
	return {
		name,
		drop: async (owner) => {
			try {
				await owner.query(
					`REVOKE ALL ON ALL TABLES IN SCHEMA ${quote(schema)} FROM ${quote(name)}; REVOKE ALL ON SCHEMA ${quote(schema)} FROM ${quote(name)}`,
				);
			} finally {
				await onSetup(undefined, (client) => client.query(`DROP ROLE ${quote(name)}`));
			}
		},
	};
}
