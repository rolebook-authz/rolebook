import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	createPgExecutor,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "@rolebook/sharing-postgres";
import { type SharingTeamsContractFactory, sharingTeamsContract } from "@rolebook/sharing-testkit";
import { Client, Pool } from "pg";
import {
	createPostgresTeamLineageDirectory,
	createSqlTeamDirectory,
	DEFAULT_SQL_TEAM_TABLES,
} from "../src/sql.js";
import {
	expectCanonicalIdentities,
	expectMemberIdBoundaries,
	expectMembersConsistentWithTeamsOf,
	seedMembersWorld,
	traverseMembers,
} from "./members-of-world.js";
import {
	addTeamMemberSql,
	createTeamSchema,
	deleteTeamSql,
	removeTeamMemberSql,
	removeTeamMemberStatement,
	seedProjectSql,
	type TeamStore,
	teamsStackOver,
	tenantA,
} from "./support.js";

/*
 * Real-PostgreSQL contract for teams, gated like the sharing-postgres suites: it runs only when
 * ROLEBOOK_POSTGRES_TEST_URL is set, and ROLEBOOK_REQUIRE_POSTGRES=1 turns the skip into a failure.
 * The LATIN1 test uses ROLEBOOK_POSTGRES_SETUP_URL for its own database. Other fixtures
 * each use their own schema.
 */
const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim();
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (!url && required)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");
if (!url)
	console.warn(
		"\n! SKIPPING the real PostgreSQL teams contract: ROLEBOOK_POSTGRES_TEST_URL is not set.\n",
	);
const postgresDescribe = url ? describe : describe.skip;

const schemas: string[] = [];
const pools: Pool[] = [];

function freshSchema(): string {
	const schema = `rb_teams_${randomBytes(8).toString("hex")}`;
	schemas.push(schema);
	return schema;
}

async function connect(schema: string): Promise<Client> {
	const client = new Client({
		connectionString: url,
		application_name: `rolebook-teams:${schema}`,
		lock_timeout: 20_000,
		idle_in_transaction_session_timeout: 20_000,
		statement_timeout: 30_000,
		query_timeout: 45_000,
		connectionTimeoutMillis: 10_000,
	});
	client.on("error", () => undefined);
	await client.connect();
	await client.query(`SET search_path TO "${schema}", pg_catalog`);
	return client;
}

function sqlResult<TRow extends SqlRow>(result: {
	readonly rows: readonly TRow[];
	readonly rowCount: number | null;
}): SqlResult<TRow> {
	return { rows: result.rows, rowCount: result.rowCount ?? 0 };
}

/**
 * A pooled executor whose connections all use the fixture schema. Each transaction holds its own
 * pooled connection, so transactions still run concurrently in separate sessions.
 */
function executorFor(schema: string): ParameterizedSqlExecutor {
	const pool = new Pool({
		connectionString: url,
		max: 8,
		application_name: `rolebook-teams:${schema}`,
		lock_timeout: 20_000,
		idle_in_transaction_session_timeout: 20_000,
		statement_timeout: 30_000,
		query_timeout: 45_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path="${schema}",pg_catalog`,
	});
	// afterEach terminates every fixture session; an idle pooled client reports that on the pool.
	pool.on("error", () => undefined);
	pools.push(pool);
	return {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			return sqlResult(await pool.query<TRow>(sql, [...values]));
		},
		async transaction<T>(
			_options: { readonly isolationLevel: "serializable" },
			operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
		): Promise<T> {
			const client = await pool.connect();
			let started = false;
			try {
				await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				started = true;
				const transaction = {
					query: async <TRow extends SqlRow = SqlRow>(
						sql: string,
						values: readonly SqlValue[] = [],
					) => sqlResult(await client.query<TRow>(sql, [...values])),
					transaction: async () => {
						throw new Error("Nested transactions are not supported");
					},
				} as unknown as SerializablePostgresTransaction;
				const result = await operation(transaction);
				await client.query("COMMIT");
				return result;
			} catch (error) {
				if (started) await client.query("ROLLBACK").catch(() => undefined);
				throw error;
			} finally {
				client.release();
			}
		},
	};
}

const admin = url ? new Client({ connectionString: url }) : undefined;
const adminReady = admin?.connect();

afterEach(async () => {
	if (!url) return;
	const admin = new Client({
		connectionString: url,
		application_name: "rolebook-teams-cleanup",
		connectionTimeoutMillis: 10_000,
	});
	admin.on("error", () => undefined);
	await admin.connect();
	try {
		await admin.query(
			`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
WHERE application_name LIKE 'rolebook-teams:%' AND pid <> pg_backend_pid()`,
		);
	} finally {
		await admin.end();
	}
});

afterAll(async () => {
	await Promise.all(pools.splice(0).map((pool) => pool.end()));
	if (!admin) return;
	await adminReady;
	try {
		// One fixture schema per statement: each DROP ... CASCADE commits on its own and releases its
		// dependent-object locks before the next, instead of one transaction holding every fixture's
		// locks at once (which exceeds the server's normal lock table). A failed drop still fails.
		for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	} finally {
		await admin.end();
	}
}, 120_000);

/** Application, team, and sharing tables live together in one fresh schema per fixture. */
async function prepare(store: TeamStore) {
	await adminReady;
	const schema = freshSchema();
	const setup = await connect(schema);
	try {
		await createTeamSchema(setup, store, schema);
	} finally {
		await setup.end();
	}
	return { schema, executor: executorFor(schema) };
}

function factory(store: TeamStore): SharingTeamsContractFactory {
	return {
		async create() {
			const { schema, executor } = await prepare(store);
			const stack = teamsStackOver(executor, store, schema);
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			return {
				// TEST-ONLY unfenced listing: see `legacyListingSharing`; strict refusal asserted below.
				sharing: stack.legacyListingSharing,
				adapter: stack.adapter,
				seed: (id, memberships) => seedProjectSql(runner, stack.adapter, id, memberships, schema),
				addTeamMember: (team, user, tenantId) =>
					addTeamMemberSql(runner, store, team, user, tenantId, schema),
				removeTeamMember: (team, user) => removeTeamMemberSql(runner, store, team, user, schema),
				deleteTeam: (team) => deleteTeamSql(runner, store, team, schema),
			};
		},
	};
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

// Only the setup role creates and drops the scratch database. Assertions use the
// normal contract role and a single session for the temporary tables.
async function withLatin1Database(run: (pool: Pool) => Promise<void>): Promise<void> {
	if (!url || !setupUrl) throw new Error("The LATIN1 contract needs ROLEBOOK_POSTGRES_SETUP_URL");
	const name = `rb_teams_latin1_${randomBytes(8).toString("hex")}`;
	const target = new URL(url);
	target.pathname = `/${name}`;
	const owner = new Client({ connectionString: setupUrl });
	await owner.connect();
	try {
		await owner.query(
			`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'LATIN1' LOCALE 'C' LOCALE_PROVIDER libc`,
		);
		try {
			const pool = new Pool({
				connectionString: target.toString(),
				max: 1,
				options: "-c client_encoding=UTF8",
			});
			try {
				await run(pool);
			} finally {
				await pool.end();
			}
		} finally {
			await owner.query(`DROP DATABASE ${name}`);
		}
	} finally {
		await owner.end();
	}
}

postgresDescribe("teams on a non-UTF-8 server database", () => {
	test.skipIf(!setupUrl && !required)(
		"membersOf pages LATIN1 IDs and checks the whole team",
		async () => {
			await withLatin1Database(async (pool) => {
				// A Unicode literal outside LATIN1 would fail even for valid, representable IDs.
				expect((await pool.query("SHOW server_encoding")).rows[0].server_encoding).toBe("LATIN1");
				await pool.query(`
					CREATE TEMP TABLE team (tenant_id text, id text);
					CREATE TEMP TABLE team_member (tenant_id text, team_id text, user_id text);
					INSERT INTO team VALUES ('tenant', 'design');
					INSERT INTO team_member VALUES ('tenant', 'design', 'alice'),
						('tenant', 'design', repeat('é', 128))`);
				const directory = createSqlTeamDirectory({ executor: createPgExecutor(pool) });
				const group = { type: "team", id: "design" };
				expect((await traverseMembers(directory, "tenant", group, 1)).ids).toEqual([
					"alice",
					"é".repeat(128),
				]);
				await pool.query("INSERT INTO team_member VALUES ('tenant', 'design', repeat('é', 129))");
				await expect(
					directory.membersOf({ tenantId: "tenant", group, limit: 1 }),
				).rejects.toMatchObject({
					code: "TEAM_RECORD_INVALID",
				});
			});
		},
		60_000,
	);
});

for (const store of ["sql", "better-auth"] as const) {
	postgresDescribe(`teams contract: real PostgreSQL with the ${store} directory`, () => {
		for (const contract of sharingTeamsContract(factory(store))) {
			test(contract.name, contract.run, 180_000);
		}

		// This suite's executor is not the checked `createPgExecutor` pool, so the first refusal is the
		// capability; with one, a `withTeams` identity over a SQL directory (teams read outside the
		// snapshot) and team fences without strict-page evidence would refuse as well.
		test("the production wiring here refuses strict listing (capability_missing), never a weaker page", async () => {
			const { schema, executor } = await prepare(store);
			const tenant = teamsStackOver(executor, store, schema).sharing.forTenant({
				tenantId: tenantA,
				actor: { type: "user", id: "alice" },
			});
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 10 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			])
				await expect(call()).rejects.toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "capability_missing",
				});
		}, 60_000);

		test("on the checked pool, withTeams and the team fences give no strict evidence: identity_evidence_missing", async () => {
			// The supported executor removes capability_missing. The documented Teams wiring still
			// cannot list strictly: withTeams() offers no page identity (no complete transaction-local
			// projection, no bracket) and the team fences carry no eligibility evidence reader.
			const { schema } = await prepare(store);
			const pool = new Pool({
				connectionString: url,
				max: 4,
				application_name: `rolebook-teams:${schema}`,
				options: `-c search_path=${schema}`,
			});
			pool.on("error", () => undefined);
			pools.push(pool);
			const checked = createPgExecutor(pool);
			const stack = teamsStackOver(checked, store, schema);
			const runner = {
				query: (sql: string, values?: unknown[]) => checked.query(sql, values as SqlValue[]),
			};
			await seedProjectSql(
				runner,
				stack.adapter,
				"p1",
				[{ subject: { type: "user", id: "alice" }, role: "viewer" }],
				schema,
			);
			const tenant = stack.sharing.forTenant({
				tenantId: tenantA,
				actor: { type: "user", id: "alice" },
			});
			// Ordinary authorization over the same wiring is unaffected.
			expect(
				(await tenant.authorize({ resource: { type: "project", id: "p1" }, action: "read" }))
					.allowed,
			).toBe(true);
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 10 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			])
				await expect(call()).rejects.toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "identity_evidence_missing",
				});
		}, 60_000);

		test("membersOf pages each team's direct members exactly as teamsOf reports them", async () => {
			const { schema, executor } = await prepare(store);
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await seedMembersWorld(runner, store, schema);
			await expectMembersConsistentWithTeamsOf(teamsStackOver(executor, store, schema).directory);
		}, 180_000);

		test("membersOf checks UTF-16 boundaries across first and continuation pages", async () => {
			const { schema, executor } = await prepare(store);
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await expectMemberIdBoundaries(
				runner,
				teamsStackOver(executor, store, schema).directory,
				store,
				schema,
			);
		}, 60_000);

		test("membersOf checks UTF-16 boundaries with standard_conforming_strings off", async () => {
			const { schema, executor } = await prepare(store);
			const client = await connect(schema);
			try {
				await client.query("SET standard_conforming_strings = off");
				const session: ParameterizedSqlExecutor = {
					...executor,
					async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
						return sqlResult(await client.query<TRow>(sql, [...values]));
					},
				};
				await expectMemberIdBoundaries(
					client,
					teamsStackOver(session, store, schema).directory,
					store,
					schema,
				);
			} finally {
				await client.end();
			}
		}, 60_000);

		test("membersOf lists one canonical text identity for integer, uuid and text IDs", async () => {
			if (store !== "sql") return;
			const { schema, executor } = await prepare(store);
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await expectCanonicalIdentities(
				runner,
				(tables) => createSqlTeamDirectory({ executor, tables }),
				schema,
			);
		}, 180_000);

		test("a team-membership removal waits for the mutation that team membership authorized", async () => {
			const alice = { type: "user", id: "alice" } as const;
			const carol = { type: "user", id: "carol" } as const;
			const design = { type: "team", id: "design" } as const;
			const brandAssets = { type: "project", id: "brand_assets" } as const;
			const { schema, executor } = await prepare(store);
			const locked = deferred();
			const release = deferred();
			let armed = false;
			const stack = teamsStackOver(executor, store, schema, (fences) => ({
				...fences,
				revalidateAuthorizationFacts: async (input) => {
					const current = await fences.revalidateAuthorizationFacts(input);
					if (armed && current === true) {
						locked.resolve();
						await release.promise;
					}
					return current;
				},
			}));
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await seedProjectSql(runner, stack.adapter, brandAssets.id, [], schema);
			await addTeamMemberSql(runner, store, design, alice, tenantA, schema);
			await executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'team', 'design', 'manager', now(), 'user', 'team_owner')`,
				[tenantA, brandAssets.id],
			);

			armed = true;
			const granting = stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "alice-grants-carol",
			});
			await locked.promise;
			const remover = await connect(schema);
			let removed = false;
			const removing = remover
				.query(removeTeamMemberStatement(store, schema), [design.id, alice.id])
				.then((result) => {
					removed = true;
					return result;
				});
			try {
				// The removal blocks on the FOR SHARE lock the fact fence holds.
				for (let attempt = 0; attempt < 100; attempt += 1) {
					const waiting = await executor.query<{ readonly blocked: boolean }>(
						"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE query LIKE 'DELETE FROM %' AND wait_event_type = 'Lock') AS blocked",
					);
					if (waiting.rows[0]?.blocked) break;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				expect(removed).toBe(false);
				release.resolve();
				expect(await granting).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await removing).toMatchObject({ rowCount: 1 });
			} finally {
				release.resolve();
				await removing.catch(() => undefined);
				await remover.end();
			}
			armed = false;
			// After the removal commits, Alice's team authority is gone.
			expect(
				await stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "revokeMember",
					resource: brandAssets,
					subject: carol,
					idempotencyKey: "alice-revokes-carol",
				}),
			).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		}, 180_000);

		test("a team-membership UPDATE moving the row to another user waits for the authorized mutation", async () => {
			const alice = { type: "user", id: "alice" } as const;
			const carol = { type: "user", id: "carol" } as const;
			const design = { type: "team", id: "design" } as const;
			const brandAssets = { type: "project", id: "brand_assets" } as const;
			const { schema, executor } = await prepare(store);
			const locked = deferred();
			const release = deferred();
			let armed = false;
			const stack = teamsStackOver(executor, store, schema, (fences) => ({
				...fences,
				revalidateAuthorizationFacts: async (input) => {
					const current = await fences.revalidateAuthorizationFacts(input);
					if (armed && current === true) {
						locked.resolve();
						await release.promise;
					}
					return current;
				},
			}));
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await seedProjectSql(runner, stack.adapter, brandAssets.id, [], schema);
			await addTeamMemberSql(runner, store, design, alice, tenantA, schema);
			await executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'team', 'design', 'manager', now(), 'user', 'team_owner')`,
				[tenantA, brandAssets.id],
			);
			// Better Auth's teamMember is keyed by id, so userId is not a key column there.
			const reassign =
				store === "sql"
					? `UPDATE "${schema}".team_member SET user_id = $1 WHERE team_id = $2 AND user_id = $3`
					: `UPDATE "${schema}"."teamMember" SET "userId" = $1 WHERE "teamId" = $2 AND "userId" = $3`;

			armed = true;
			const granting = stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "alice-grants-carol",
			});
			await locked.promise;
			const updater = await connect(schema);
			let updated = false;
			const updating = updater.query(reassign, ["bob", design.id, alice.id]).then((result) => {
				updated = true;
				return result;
			});
			try {
				for (let attempt = 0; attempt < 100; attempt += 1) {
					const waiting = await executor.query<{ readonly blocked: boolean }>(
						"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE query LIKE 'UPDATE %' AND wait_event_type = 'Lock') AS blocked",
					);
					if (waiting.rows[0]?.blocked) break;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				expect(updated).toBe(false);
				release.resolve();
				expect(await granting).toMatchObject({ ok: true, code: "APPLIED" });
				expect(await updating).toMatchObject({ rowCount: 1 });
			} finally {
				release.resolve();
				await updating.catch(() => undefined);
				await updater.end();
			}
		}, 180_000);

		test("a permission change racing a team-authorized mutation serializes on the resource row", async () => {
			const alice = { type: "user", id: "alice" } as const;
			const carol = { type: "user", id: "carol" } as const;
			const bob = { type: "user", id: "bob" } as const;
			const owner = { type: "user", id: "team_owner" } as const;
			const design = { type: "team", id: "design" } as const;
			const brandAssets = { type: "project", id: "brand_assets" } as const;
			const { schema, executor } = await prepare(store);
			const locked = deferred();
			const release = deferred();
			let armed = false;
			const stack = teamsStackOver(executor, store, schema, (fences) => ({
				...fences,
				revalidateAuthorizationFacts: async (input) => {
					const current = await fences.revalidateAuthorizationFacts(input);
					if (armed && current === true) {
						armed = false;
						locked.resolve();
						await release.promise;
					}
					return current;
				},
			}));
			const runner = {
				query: (sql: string, values?: unknown[]) => executor.query(sql, values as SqlValue[]),
			};
			await seedProjectSql(runner, stack.adapter, brandAssets.id, [], schema);
			await addTeamMemberSql(runner, store, design, alice, tenantA, schema);
			await executor.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'team', 'design', 'manager', now(), 'user', 'team_owner')`,
				[tenantA, brandAssets.id],
			);

			armed = true;
			// Alice's grant holds the resource row lock while its team fact is being rechecked.
			const granting = stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
				kind: "grantRole",
				resource: brandAssets,
				subject: carol,
				role: "viewer",
				idempotencyKey: "alice-grants-carol",
			});
			await locked.promise;
			const demoting = stack.sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "changeRole",
				resource: brandAssets,
				subject: design,
				role: "viewer",
				idempotencyKey: "demote-design",
			});
			try {
				for (let attempt = 0; attempt < 100; attempt += 1) {
					const waiting = await executor.query<{ readonly blocked: boolean }>(
						"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE query LIKE '%FOR UPDATE%' AND wait_event_type = 'Lock') AS blocked",
					);
					if (waiting.rows[0]?.blocked) break;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				release.resolve();
				expect(await granting).toMatchObject({ ok: true, code: "APPLIED" });
				// The demotion re-reads after the grant commits and then applies.
				expect(await demoting).toMatchObject({ ok: true, code: "APPLIED" });
			} finally {
				release.resolve();
				await Promise.allSettled([granting, demoting]);
			}
			expect(
				await stack.sharing.forTenant({ tenantId: tenantA, actor: carol }).authorize({
					resource: brandAssets,
					action: "read",
				}),
			).toMatchObject({ allowed: true });
			// Once the demotion has committed, the team no longer authorizes management.
			expect(
				await stack.sharing.forTenant({ tenantId: tenantA, actor: alice }).execute({
					kind: "grantRole",
					resource: brandAssets,
					subject: bob,
					role: "viewer",
					idempotencyKey: "alice-grants-bob",
				}),
			).toMatchObject({ ok: false, code: "FORBIDDEN" });
		}, 180_000);
	});
}

postgresDescribe("postgres team lineage directory locks", () => {
	test("share-locks membership for a row and for an empty set", async () => {
		const schema = freshSchema();
		const holder = await connect(schema);
		const writer = await connect(schema);
		await holder.query(`CREATE SCHEMA "${schema}"`);
		await holder.query(`
			CREATE TABLE "${schema}".team (
				tenant_id text NOT NULL,
				id text NOT NULL,
				incarnation text NOT NULL,
				PRIMARY KEY (tenant_id, id)
			);
			CREATE TABLE "${schema}".team_member (
				tenant_id text NOT NULL,
				team_id text NOT NULL,
				user_id text NOT NULL
			);
		`);
		const directory = createPostgresTeamLineageDirectory(DEFAULT_SQL_TEAM_TABLES, {
			identityStability: "ids_never_reused",
		});
		const query = async (client: Client, sql: string, values?: readonly unknown[]) => {
			const result = await client.query(sql, values ? [...values] : undefined);
			return { rows: result.rows, rowCount: result.rowCount };
		};
		const executor = (client: Client) =>
			({
				query: (sql: string, values?: readonly unknown[]) => query(client, sql, values),
			}) as unknown as ParameterizedSqlExecutor;
		await holder.query("BEGIN");
		await directory.readDirectTeams({
			executor: executor(holder),
			tenantId: "tenant-a",
			subject: { type: "user", id: "ada" },
			lock: "share",
		});
		await writer.query("SET lock_timeout = '200ms'");
		await expect(
			writer.query(
				`INSERT INTO "${schema}".team_member (tenant_id, team_id, user_id) VALUES ('tenant-a', 'child', 'ada')`,
			),
		).rejects.toMatchObject({ code: "55P03" });
		await holder.query("COMMIT");
		await holder.query(
			`INSERT INTO "${schema}".team (tenant_id, id, incarnation) VALUES ('tenant-a', 'child', '1')`,
		);
		await holder.query("BEGIN");
		expect(
			await directory.readEndpoint({
				executor: executor(holder),
				tenantId: "tenant-a",
				group: { type: "team", id: "child" },
				lock: "share",
			}),
		).toEqual({ present: true, incarnation: null });
		await expect(
			writer.query(`UPDATE "${schema}".team SET incarnation = '2' WHERE id = 'child'`),
		).rejects.toMatchObject({ code: "55P03" });
		await holder.query("COMMIT");
		await holder.end();
		await writer.end();
	});
});
