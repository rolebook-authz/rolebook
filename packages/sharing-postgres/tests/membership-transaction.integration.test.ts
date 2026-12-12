import { describe, expect, test } from "bun:test";
import {
	createSharing,
	createHmacInvitationTokens,
	defineSharing,
	createVersionedSharing,
	type MembershipIntent,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
	createPgExecutor,
	createPostgresMembershipWriter,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	type PostgresMembershipTransaction,
	type PgPoolSource,
	type SerializablePostgresTransaction,
} from "../src/index.js";
import { createPostgresJsExecutor } from "../src/postgres-js.js";
import { replayActorDigest } from "../src/statements.js";
import {
	setup,
	user,
	policy,
	sharingConfig,
	remote,
	invitationKey,
} from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

function testDatabaseUrl() {
	if (!postgresTestUrl) throw new Error("Missing test database");
	return postgresTestUrl;
}

const owner = user("alice");
const member = user("bob");
const resource = { type: "workspace", id: "w1" };
const leave = {
	context: { tenantId: "t1", actor: member },
	operation: "leave-workspace",
	payload: { workspace: resource.id },
	command: { kind: "leave", resource, idempotencyKey: "leave" },
} as const;
function intent(idempotencyKey: string) {
	return {
		context: { tenantId: "t1", actor: owner },
		operation: "accept",
		payload: { request: "r1" },
		command: { kind: "grantRole", role: "viewer", resource, subject: member, idempotencyKey },
	} satisfies MembershipIntent<SharingResourceConfigurations<string, `${string}:${string}`>>;
}
async function effect(tx: PostgresMembershipTransaction) {
	await tx.query("INSERT INTO effects VALUES ($1)", [tx.context.tenantId]);
	return tx.apply();
}

async function createFixture(
	driver: "pg" | "postgres.js",
	versioned = false,
	governed = false,
	enrolled = false,
) {
	const lab = await setup();
	const { schema, pool, descriptors } = lab;
	let fault: "before" | "after" | undefined;
	let afterCommit: (() => Promise<unknown>) | undefined;
	const source: PgPoolSource = {
		async connect() {
			const client = await pool.connect();
			return {
				release: client.release.bind(client),
				async query(sql, params) {
					if (sql === "COMMIT" && fault) {
						const mode = fault;
						fault = undefined;
						await client.query(mode === "after" ? "COMMIT" : "ROLLBACK");
						if (mode === "after") await afterCommit?.();
						throw new Error("lost acknowledgement", { cause: { code: "40001" } });
					}
					return client.query(sql, params);
				},
			};
		},
	};
	const client =
		driver === "postgres.js"
			? postgres(testDatabaseUrl(), {
					connection: { search_path: `${schema},pg_catalog` },
					onnotice: () => {},
				})
			: undefined;
	const executor = client ? createPostgresJsExecutor(client) : createPgExecutor(source);
	if (client) {
		const close = lab.close;
		lab.close = async () => {
			await client.end();
			await close();
		};
	}
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptors.workspace,
		...(governed ? { governanceGate: { beforeMutation: () => "required" as const } } : {}),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		...(versioned ? { fencePolicy: createPostgresPolicyFence({ schema }) } : {}),
	});
	const definition = defineSharing({
		policy,
		resources: {
			workspace: { ...sharingConfig("workspace", adapter), adapter, allowLeave: true },
		} as SharingResourceConfigurations<string, `${string}:${string}`>,
	});
	const options = {
		definition,
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
	};
	const sharing = versioned
		? await createVersionedSharing({
				...options,
				policyStore: createPostgresPolicyStore({ executor, schema }),
			})
		: createSharing(options);
	const writer = createPostgresMembershipWriter({ sharing, adapter, projection });
	await executor.query("CREATE TABLE effects(tenant_id text)");
	if (enrolled) await lab.activateTenant();
	else {
		await executor.query("INSERT INTO workspace (workspace_id,id,version) VALUES ('t1','w1','v1')");
		expect(
			await adapter.initializeResource({
				tenantId: "t1",
				resourceId: "w1",
				actor: owner,
				owner,
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	const count = async () => (await executor.query("SELECT * FROM effects")).rowCount;
	return {
		lab,
		adapter,
		projection,
		sharing,
		writer,
		executor,
		count,
		options,
		fail: (mode: typeof fault, onCommit?: () => Promise<unknown>) => {
			afterCommit = onCommit;
			if (!client) {
				fault = mode;
				return;
			}
			const begin = client.begin;
			// Lose the response on either side of the real driver's COMMIT. Always restore
			// the original begin for the independent reconciliation transaction.
			client.begin = (async (
				options: string,
				work: (conn: postgres.TransactionSql) => Promise<unknown>,
			) => {
				client.begin = begin;
				const lost = new Error("lost acknowledgement", { cause: { code: "40001" } });
				await begin(options, async (conn) => {
					await work(conn);
					if (mode === "before") throw lost;
				});
				await afterCommit?.();
				throw lost;
			}) as unknown as typeof begin;
		},
	};
}

const suite = postgresTestUrl ? describe : describe.skip;
suite.each(["pg", "postgres.js"] as const)("membership transactions (%s)", (driver) => {
	const fixture = (versioned = false, governed = false, enrolled = false) =>
		createFixture(driver, versioned, governed, enrolled);
	test("compiled Drizzle SQL runs on the handle without binding a driver", async () => {
		const { lab, writer, count } = await fixture();
		try {
			const table = pgTable("effects", { tenantId: text("tenant_id") });
			const db = drizzle.mock();
			expect(
				await writer.execute(intent("orm"), async (tx) => {
					expect(() => drizzle(tx as never)).toThrow();
					const statement = db.insert(table).values({ tenantId: tx.context.tenantId }).toSQL();
					if (!statement.params.every((value) => typeof value === "string"))
						throw new TypeError("Expected text parameters");
					expect((await tx.query(statement.sql, statement.params)).rowCount).toBe(1);
					await tx.apply();
				}),
			).toMatchObject({ code: "APPLIED" });
			expect(await count()).toBe(1);
		} finally {
			await lab.close();
		}
	});
	test("a missing actor migration rolls back the grant and application SQL together", async () => {
		const { lab, writer, executor, count } = await fixture();
		try {
			const prefix = lab.descriptors.workspace.sharingTablePrefix;
			await executor.query(`ALTER TABLE "${prefix}_rolebook_idempotency" DROP COLUMN actor_digest`);
			await expect(writer.execute(intent("unmigrated"), effect)).rejects.toThrow("actor_digest");
			expect(await count()).toBe(0);
			expect(
				(
					await executor.query(`SELECT 1 FROM "${prefix}_rolebook_member"
				WHERE tenant_id = 't1' AND resource_id = 'w1' AND subject_type = 'user' AND subject_id = 'bob'`)
				).rowCount,
			).toBe(0);
		} finally {
			await lab.close();
		}
	});
	test("grant, change and revoke share a receipt with SQL on a checked connection", async () => {
		const { lab, writer, adapter, projection, sharing, executor, count } = await fixture();
		try {
			expect(() =>
				createPostgresMembershipWriter({ sharing, adapter, projection: { ...projection } }),
			).toThrow();
			const request = intent("grant");
			const payload = { request: "r1" };
			let handle: PostgresMembershipTransaction | undefined;
			const pending = writer.execute({ ...request, payload }, async (tx) => {
				handle = tx;
				expect(tx.payload).toEqual({ request: "r1" });
				expect(
					(await tx.query("SELECT current_setting('transaction_isolation') AS level")).rows[0]
						?.level,
				).toBe("serializable");
				const before = await tx.query("SELECT pg_backend_pid() AS pid");
				const result = await effect(tx);
				expect(await tx.query("SELECT pg_backend_pid() AS pid")).toEqual(before);
				return result;
			});
			payload.request = "changed";
			expect(await pending).toMatchObject({ code: "APPLIED" });
			if (!handle) throw new Error("Missing callback");
			await expect(handle.query("SELECT 1")).rejects.toThrow("ended");
			expect(await writer.execute(request, effect)).toMatchObject({ code: "ALREADY_APPLIED" });
			for (const changed of [
				{ payload },
				{ operation: "other" },
				{ command: { ...request.command, expectedSharingRevision: "1" } },
				{ context: { tenantId: "t1", actor: member } },
				{ command: { ...request.command, subject: user("nora") } },
			])
				expect(await writer.execute({ ...request, ...changed }, effect)).toMatchObject({
					code: "CONFLICT",
				});
			expect(await count()).toBe(1);
			const change = {
				...request,
				command: {
					kind: "changeRole" as const,
					resource,
					subject: member,
					role: "viewer",
					expiresAt: new Date(Date.now() + 60000),
					idempotencyKey: "change",
				},
			};
			expect(await writer.execute(change, effect)).toMatchObject({ code: "APPLIED" });
			expect(
				await writer.execute(
					{
						...request,
						command: { kind: "revokeMember", resource, subject: member, idempotencyKey: "remove" },
					},
					effect,
				),
			).toMatchObject({ code: "APPLIED" });
			expect(await count()).toBe(3);
			expect(
				(
					await executor.query(
						`SELECT * FROM "${lab.descriptors.workspace.sharingTablePrefix}_rolebook_audit" WHERE idempotency_key IN ('grant','change','remove')`,
					)
				).rowCount,
			).toBe(3);
		} finally {
			await lab.close();
		}
	});
	test("leave rolls back for the last application admin and replays after losing access", async () => {
		const { lab, writer, adapter, executor } = await fixture(true);
		try {
			const grant = await writer.execute(intent("grant"), (tx) => tx.apply());
			if (!grant.ok) throw new Error(grant.code);
			const request = {
				...leave,
				command: { ...leave.command, expectedSharingRevision: grant.sharingRevision },
			};
			await executor.query("CREATE TABLE admins (tenant_id text, workspace_id text, user_id text)");
			await executor.query("INSERT INTO admins VALUES ('t1', 'w1', 'bob')");
			const events = async () => {
				const page = await adapter.listAuditEvents({ tenantId: "t1", resourceId: "w1", limit: 10 });
				return page?.events.filter((event) => event.idempotencyKey === "leave");
			};
			let runs = 0;
			const removeAdmin = async (tx: PostgresMembershipTransaction) => {
				runs++;
				const { tenantId, actor } = tx.context;
				const { workspace } = tx.payload as { workspace: string };
				await tx.query("DELETE FROM admins WHERE tenant_id=$1 AND workspace_id=$2 AND user_id=$3", [
					tenantId,
					workspace,
					actor.id,
				]);
				expect(await tx.apply()).toMatchObject({ code: "APPLIED" });
				const remaining = await tx.query(
					"SELECT 1 FROM admins WHERE tenant_id=$1 AND workspace_id=$2",
					[tenantId, workspace],
				);
				if (!remaining.rowCount) throw new Error("Last workspace admin");
			};
			await expect(writer.execute(request, removeAdmin)).rejects.toThrow("Last workspace admin");
			expect((await executor.query("SELECT user_id FROM admins")).rows).toEqual([
				{ user_id: "bob" },
			]);
			expect(await events()).toEqual([]);
			const records = async () =>
				(
					await executor.query(
						`SELECT idempotency_key, actor_digest FROM "${lab.descriptors.workspace.sharingTablePrefix}_rolebook_idempotency"
				 WHERE tenant_id = 't1' AND resource_id = 'w1' AND idempotency_key IN ('grant', 'leave') ORDER BY idempotency_key`,
					)
				).rows;
			const grantRecord = {
				idempotency_key: "grant",
				actor_digest: replayActorDigest("t1", owner),
			};
			expect(await records()).toEqual([grantRecord]);
			await executor.query("INSERT INTO admins VALUES ('t1', 'w1', 'alice')");
			const applied = await writer.execute(request, removeAdmin);
			if (!applied.ok) throw new Error(applied.code);
			expect(applied.code).toBe("APPLIED");
			expect((await executor.query("SELECT user_id FROM admins")).rows).toEqual([
				{ user_id: "alice" },
			]);
			expect(
				await adapter.readAccess({
					tenantId: "t1",
					resourceId: "w1",
					requiredEligibleSubjects: [owner],
				}),
			).toMatchObject({ memberships: [] });
			expect(await writer.execute(request, removeAdmin)).toEqual({
				...applied,
				code: "ALREADY_APPLIED",
			});
			expect(await records()).toEqual([
				grantRecord,
				{ idempotency_key: "leave", actor_digest: replayActorDigest("t1", member) },
			]);
			expect(
				await writer.execute(
					{ ...request, context: { tenantId: "t1", actor: owner } },
					removeAdmin,
				),
			).toMatchObject({ code: "CONFLICT" });
			await executor.query(
				"UPDATE identity_projection SET eligible=false, revision=revision+1 WHERE tenant_id='t1' AND id='bob'",
			);
			expect(await writer.execute(request, removeAdmin)).toMatchObject({
				code: "NOT_TENANT_MEMBER",
			});
			expect(runs).toBe(2);
			expect(await events()).toMatchObject([
				{ action: "member.left", actor: member, subject: member },
			]);
		} finally {
			await lab.close();
		}
	});
	test("a lost leave acknowledgement cannot replay to a newly ineligible actor", async () => {
		const { lab, writer, executor, count, fail } = await fixture();
		try {
			expect(await writer.execute(intent("grant"), (tx) => tx.apply())).toMatchObject({
				code: "APPLIED",
			});
			fail("after", () =>
				executor.query("DELETE FROM identity_projection WHERE tenant_id='t1' AND id='bob'"),
			);
			await expect(writer.execute(leave, effect)).rejects.toMatchObject({
				code: "COMMIT_OUTCOME_UNKNOWN",
			});
			expect(await writer.execute(leave, effect)).toMatchObject({ code: "NOT_TENANT_MEMBER" });
			expect(await count()).toBe(1);
		} finally {
			await lab.close();
		}
	});
	test("a standalone grant cannot complete the combined intent", async () => {
		const { lab, projection, writer, executor, count, options } = await fixture();
		try {
			const ordinary = createSharing({
				...options,
				identity: {
					...remote,
					async resolvePrincipal({ tenantId, subject }) {
						return (
							await projection.identity.resolvePrincipalInTransaction({
								tenantId,
								subject,
								executor,
							})
						).principal;
					},
				},
			});
			const request = intent("same-key");
			expect(await ordinary.forTenant(request.context).execute(request.command)).toMatchObject({
				code: "APPLIED",
			});
			expect(await writer.execute(request, effect)).toMatchObject({ code: "CONFLICT" });
			expect(await count()).toBe(0);
		} finally {
			await lab.close();
		}
	});
	test("governance refuses the entire transaction", async () => {
		const { lab, writer, count } = await fixture(false, true);
		try {
			expect(await writer.execute(intent("gated"), effect)).toMatchObject({
				code: "GOVERNANCE_REQUIRED",
			});
			expect(await count()).toBe(0);
		} finally {
			await lab.close();
		}
	});
	test("enrolled tenants fail before work", async () => {
		const { lab, writer } = await fixture(false, false, true);
		try {
			let called = false;
			await expect(
				writer.execute(intent("blocked"), async () => {
					called = true;
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			expect(called).toBe(false);
		} finally {
			await lab.close();
		}
	});
	test("versioned policy, identity and command reads use earlier uncommitted writes", async () => {
		const { lab, writer, executor, count } = await fixture(true);
		try {
			await executor.query("UPDATE identity_projection SET eligible=false WHERE id='bob'");
			expect(
				await writer.execute(intent("first"), async (tx) => {
					await tx.query(
						"UPDATE identity_projection SET eligible=true,revision=revision+1 WHERE tenant_id=$1 AND id='bob'",
						[tx.context.tenantId],
					);
					return effect(tx);
				}),
			).toMatchObject({ code: "APPLIED" });
			expect(await writer.execute(intent("first"), effect)).toMatchObject({
				code: "ALREADY_APPLIED",
			});
			expect(await count()).toBe(1);
		} finally {
			await lab.close();
		}
	});
	test("refusal, throw, pending SQL, unexpected commands and misuse never partly commit", async () => {
		const { lab, writer, count, executor } = await fixture();
		try {
			const request = intent("bad");
			expect(
				await writer.execute(
					{
						...request,
						command: { ...request.command, expectedSharingRevision: "stale" },
					},
					effect,
				),
			).toMatchObject({ code: "SHARING_REVISION_CHANGED" });
			const forbidden = { ...request, context: { tenantId: "t1", actor: user("nora") } };
			expect(
				await writer.execute(forbidden, async (tx) => {
					await effect(tx);
				}),
			).toMatchObject({ ok: false });
			expect(
				await writer.execute({ ...request, context: { tenantId: "other", actor: owner } }, effect),
			).toMatchObject({ ok: false });
			expect(
				await writer.execute(
					{ ...request, command: { ...request.command, subject: owner } },
					effect,
				),
			).toMatchObject({ code: "SELF_PROMOTION" });
			expect(
				await writer.execute(
					{
						...request,
						command: { ...request.command, kind: "transferOwnership", to: member } as never,
					},
					effect,
				),
			).toMatchObject({ ok: false });
			expect(await writer.execute({ ...request, command: null as never }, effect)).toMatchObject({
				ok: false,
			});
			await expect(
				writer.execute(request, async (tx) => {
					await effect(tx);
					throw new Error("undo");
				}),
			).rejects.toThrow("undo");
			await expect(
				writer.execute(request, async (tx) => {
					await effect(tx);
					await tx.apply().catch(() => {});
				}),
			).rejects.toThrow("Only one");
			await expect(
				writer.execute(request, async (tx) => {
					await tx.query("INSERT INTO effects VALUES ('bad')");
				}),
			).rejects.toThrow("requires apply");
			await expect(
				writer.execute(request, async (tx) => {
					await effect(tx);
					await tx.query("SELECT 1; COMMIT").catch(() => {});
				}),
			).rejects.toThrow("one application");
			await expect(
				writer.execute(request, async (tx) => {
					await effect(tx);
					void tx.query("SELECT pg_sleep(0.01)");
				}),
			).rejects.toThrow("awaited");
			await expect(
				writer.execute(request, async (tx) => {
					await effect(tx);
					await tx.query("SELECT 1/0").catch(() => {});
				}),
			).rejects.toThrow();
			await expect(
				writer.execute(request, async (tx) => {
					await Promise.allSettled([tx.query("SELECT pg_sleep(0.01)"), tx.apply()]);
				}),
			).rejects.toThrow("Await each");
			expect(await count()).toBe(0);
			await expect(
				writer.execute(request, async (tx) => {
					await tx.query("INSERT INTO effects VALUES ('bad')");
					await tx.query("UPDATE identity_projection SET attributes='[]'::jsonb WHERE id='bob'");
					await tx.apply().catch(() => {});
				}),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
			expect(
				await writer.execute(
					{ ...request, command: { ...request.command, subject: user("missing") } },
					effect,
				),
			).toMatchObject({ code: "NOT_TENANT_MEMBER" });
			await executor.query("UPDATE identity_projection SET eligible=false WHERE id='bob'");
			expect(await writer.execute(request, effect)).toMatchObject({ code: "NOT_TENANT_MEMBER" });
			expect(await count()).toBe(0);
		} finally {
			await lab.close();
		}
	});
	test("a concurrent duplicate runs no second effect, known rollback retries the whole callback", async () => {
		const { lab, writer, count, executor } = await fixture();
		try {
			let runs = 0;
			const request = intent("race");
			const run = () =>
				writer.execute(request, async (tx) => {
					runs++;
					await effect(tx);
					if (runs === 1) {
						await executor.query(
							"UPDATE identity_projection SET revision=revision+1 WHERE id='erin'",
						);
						// The first attempt's snapshot predates that commit, forcing a real 40001.
						await tx.query("UPDATE identity_projection SET revision=revision+1 WHERE id='erin'");
					}
				});
			const results = await Promise.all([run(), run()]);
			expect(results.map((x) => x.code).sort()).toEqual(["ALREADY_APPLIED", "APPLIED"]);
			expect(runs).toBe(2);
			expect(await count()).toBe(1);
		} finally {
			await lab.close();
		}
	});
	test("loss of commit acknowledgement requires a matching combined record on a fresh checkout", async () => {
		const { lab, writer, count, fail } = await fixture();
		try {
			let runs = 0;
			const work = (tx: PostgresMembershipTransaction) => {
				runs++;
				return effect(tx);
			};
			fail("before");
			await expect(writer.execute(intent("lost"), work)).rejects.toMatchObject({
				code: "COMMIT_OUTCOME_UNKNOWN",
			});
			expect(await count()).toBe(0);
			fail("after");
			expect(await writer.execute(intent("confirmed"), work)).toMatchObject({
				code: "ALREADY_APPLIED",
			});
			expect(runs).toBe(2);
			expect(await count()).toBe(1);
		} finally {
			await lab.close();
		}
	});
	test("expiry after apply and a refused command roll back the application write", async () => {
		const { lab, writer, count, executor } = await fixture();
		try {
			await executor.query(
				"UPDATE identity_projection SET expires_at=clock_timestamp()+interval '1 second' WHERE id='alice'",
			);
			expect(
				await writer.execute(intent("expiry"), async (tx) => {
					expect(await effect(tx)).toMatchObject({ code: "APPLIED" });
					await tx.query("SELECT pg_sleep(1.05)");
				}),
			).toMatchObject({ code: "CONFLICT" });
			expect(await count()).toBe(0);
		} finally {
			await lab.close();
		}
	});
});

suite("postgres.js executor", () => {
	test("verifies isolation, handles text arrays and dates and refuses a nested or detached transaction", async () => {
		const client = postgres(testDatabaseUrl(), { max: 1 });
		try {
			const executor = createPostgresJsExecutor(client);
			const options = { isolationLevel: "serializable" } as const;
			await client.begin(async (connection) => {
				expect(() => createPostgresJsExecutor(connection as never)).toThrow("pool");
			});
			const date = new Date("2026-03-16T00:00:00Z");
			const names = ["text,with,commas", "a\b", "NULL", 'a"b'];
			const result = await executor.query(
				"SELECT $1::text[] AS names, $2::timestamptz AS at, $3::text[] AS empty",
				[names, date, []],
			);
			expect(result.rows).toEqual([{ names, at: date, empty: [] }]);
			let handle: SerializablePostgresTransaction | undefined;
			await expect(
				executor.transaction(options, async (tx) => {
					handle = tx;
					await tx.transaction(options, async () => {}).catch(() => {});
				}),
			).rejects.toThrow("Nested");
			if (!handle) throw new Error("Missing transaction");
			await expect(handle.query("SELECT 1")).rejects.toThrow("ended");
			await expect(handle.transaction(options, async () => {})).rejects.toThrow("ended");
			await expect(
				executor.transaction(options, async (tx) => {
					void tx.query("SELECT pg_sleep(0.02)");
				}),
			).rejects.toThrow("awaited");
			await expect(
				executor.transaction(options, async (tx) => {
					await tx.query("SELECT 1/0").catch(() => {});
					await tx.query("SELECT 1").catch(() => {});
				}),
			).rejects.toMatchObject({ code: "22012" });
			await expect(
				executor.transaction({ isolationLevel: "read committed" } as never, async () => {}),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
			const begin = client.begin;
			client.begin = ((_: string, work: (conn: postgres.TransactionSql) => Promise<void>) =>
				begin("isolation level read committed", work)) as unknown as typeof begin;
			let called = false;
			await expect(
				executor.transaction(options, async () => {
					called = true;
				}),
			).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
			expect(called).toBe(false);
		} finally {
			await client.end();
		}
	});
});
