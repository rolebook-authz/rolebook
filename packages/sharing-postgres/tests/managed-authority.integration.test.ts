import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { descriptorFromDrizzleTable, nextResourceVersion } from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { managedWriteDecisionFixtures, managedWritePolicy } from "@rolebook/sharing-testkit";
import { pgSchema, text, boolean, bigint } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteReceipts,
	createPostgresProtectedWriteOutbox,
	createPostgresSharingAdapter,
	createPolicyStoreMigrations,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	sharingTables,
	type ManagedUpdateIntent,
} from "../src/index.js";
import type { ParameterizedSqlExecutor } from "../src/sql.js";
import { postgresTestUrl } from "./postgres-gate.js";

function present<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing validated batch component");
	return value;
}

const suite = postgresTestUrl ? describe : describe.skip;

suite("managed protected PostgreSQL updates", () => {
	const schema = `managed_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema} -c statement_timeout=5000`,
	});
	let loseCommitAcknowledgement = false;
	let fidelityDecode: { column: string; id?: string; version?: string } | undefined;
	const executor = createPgExecutor({
		async connect() {
			const client = await pool.connect();
			let journalWritten = false;
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				async query(sql, values) {
					if (sql.startsWith("INSERT INTO") && sql.includes("_receipt_v1")) journalWritten = true;
					const result = await client.query(sql, values);
					if (
						fidelityDecode &&
						sql.startsWith("SELECT ") &&
						sql.includes(`FROM ONLY "${schema}"."document"`) &&
						!sql.includes("encode(convert_to(")
					) {
						for (const row of result.rows)
							if (
								(!fidelityDecode.id || row.id === fidelityDecode.id) &&
								(!fidelityDecode.version || row.version === fidelityDecode.version) &&
								typeof row[fidelityDecode.column] === "string"
							)
								row[fidelityDecode.column] = String(row[fidelityDecode.column]).split("|")[0];
					}

					// F1 phase-aware: only the protected WRITE COMMIT (the one that recorded the receipt
					// journal) loses its acknowledgement, never the read-only preliminary route read.
					if (sql === "COMMIT" || sql === "ROLLBACK") {
						const write = journalWritten;
						journalWritten = false;
						if (sql === "COMMIT" && loseCommitAcknowledgement && write) {
							loseCommitAcknowledgement = false;
							throw new Error("Lost batch COMMIT acknowledgement");
						}
					}
					return result;
				},
				release(error) {
					client.release(error);
				},
			};
		},
	});
	const actor = { type: "user", id: "actor" } as const;
	const owner = { type: "user", id: "owner" } as const;
	const scope = { tenantId: "tenant", actor } as const;
	const descriptor = {
		resourceType: "document",
		table: [schema, "document"] as const,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {
				title: row.title,
				visibility: row.visibility,
				flag: row.flag,
				rank: row.rank,
			}),
	};
	const managed = {
		target: {
			schema,
			table: "document",
			userColumns: [
				"tenant_id",
				"id",
				"version",
				"title",
				"visibility",
				"flag",
				"rank",
				"rolebook_sharing_revision",
			],
		},
		fields: [
			{ field: "title", column: "title", codec: "text" as const },
			{ field: "visibility", column: "visibility", codec: "text" as const },
			{ field: "flag", column: "flag", codec: "boolean" as const, nullable: true },
			{ field: "rank", column: "rank", codec: "safe-integer" as const, nullable: true },
		],
	};
	const tables = sharingTables(descriptor);
	const store = createPostgresPolicyStore({ executor, schema });
	const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
	let deletionSealHook: ((tx: ParameterizedSqlExecutor) => Promise<void>) | undefined;
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createPostgresPolicyFence({ schema }),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		async revalidateAuthorizationFacts(input) {
			await deletionSealHook?.(input.executor);
			return projection.revalidateAuthorizationFacts(input);
		},
	});
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createPostgresProtectedWriteAdapter>;

	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(`CREATE TABLE ${schema}.document (
tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL,
title text NOT NULL, visibility text NOT NULL, flag boolean, rank bigint,
PRIMARY KEY (tenant_id, id))`);
		await executor.query(`CREATE TABLE ${schema}.identity_projection (
tenant_id text NOT NULL, id text NOT NULL, eligible boolean NOT NULL, revision bigint NOT NULL,
assignments jsonb NOT NULL, expires_at timestamptz, subject_type text NOT NULL DEFAULT 'user',
groups jsonb NOT NULL DEFAULT '[]', attributes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id,id))`);
		await executor.query(
			"INSERT INTO identity_projection (tenant_id,id,eligible,revision,assignments) VALUES ('tenant','owner',true,1,'[]'),('tenant','actor',true,1,'[]')",
		);
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "managed" }),
		);
		sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					...managedWritePolicy,
					roles: {
						...managedWritePolicy.roles,
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: {
							editor: "editor",
							blocked: "blocked",
							title_editor: "title_editor",
							title_blocked: "title_blocked",
							private_editor: "private_editor",
						},
						actions: { update: "document:update", delete: "document:update" },
						management: {
							members: "document:update",
							invitations: "document:update",
							ownership: "document:update",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("external identity must not run");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		authority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed,
		});
	}, 120_000);
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 120_000);

	async function fixture(
		roles: readonly string[],
		before = { title: "before", visibility: "private" },
	) {
		const id = crypto.randomUUID();
		await executor.query(
			`INSERT INTO ${schema}.document (tenant_id,id,version,title,visibility,flag,rank) VALUES ('tenant',$1,'1',$2,$3,false,1)`,
			[id, before.title, before.visibility],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const incarnationId = String(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id='tenant' AND resource_id=$1`,
					[id],
				)
			).rows[0]?.incarnation_id,
		);
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments=$1::jsonb, groups='[]', attributes='{}', expires_at=NULL WHERE id='actor'",
			[
				JSON.stringify(
					roles.map((role) => ({
						subject: actor,
						role,
						scope: { resource: { type: "document", id }, appliesTo: "self" },
					})),
				),
			],
		);
		return {
			resource: { type: "document" as const, id },
			action: "update",
			incarnationId,
			idempotencyKey: crypto.randomUUID(),
			expectedVersion: "1",
			postVersion: "2",
		};
	}
	async function row(id: string) {
		return (
			await executor.query(
				`SELECT version,title,visibility,flag,rank FROM ${schema}.document WHERE id=$1`,
				[id],
			)
		).rows[0];
	}
	async function waitForLock(input: {
		readonly pid?: number;
		readonly granted: boolean;
		readonly mode?: string;
	}) {
		const until = Date.now() + 2_000;
		while (Date.now() < until) {
			const result = await executor.query(
				`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation = $1::regclass
				 ${input.pid === undefined ? "" : "AND pid = $2"}${input.mode === undefined ? "" : ` AND mode = $${input.pid === undefined ? 2 : 3}`} AND granted = ${input.granted ? "true" : "false"}) AS seen`,
				input.pid === undefined
					? [`${schema}.document`, ...(input.mode === undefined ? [] : [input.mode])]
					: [`${schema}.document`, input.pid, ...(input.mode === undefined ? [] : [input.mode])],
			);
			if (result.rows[0]?.seen === true) return;
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
		throw new Error("Timed out waiting for the expected PostgreSQL relation lock state");
	}

	test("explicit Drizzle mapping keeps an added column out of snapshots and managed patches", async () => {
		await executor.query("ALTER TABLE document ADD COLUMN private_info text");
		try {
			const table = pgSchema(schema).table("document", {
				tenant: text("tenant_id"),
				id: text(),
				version: text(),
				title: text(),
				visibility: text(),
				flag: boolean(),
				rank: bigint({ mode: "bigint" }),
				revision: bigint("rolebook_sharing_revision", { mode: "bigint" }),
				secret: text("private_info"),
			});
			const mapped = descriptorFromDrizzleTable(table, {
				dialect: "postgres",
				resourceType: "document",
				sharingTablePrefix: "document",
				tenantColumn: "tenant",
				idColumn: "id",
				resourceVersionColumn: "version",
				attributes: { title: "title" },
				fields: [{ field: "title", column: "title", codec: "text" }],
			});
			const scoped = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "managed-test",
				authorityEpoch: "managed-epoch",
				journalPrefix: "managed",
				managed: present(mapped.managed),
			}).forScope(scope);
			const intent = {
				...(await fixture(["editor"])),
				expectedVersion: "1",
				postVersion: nextResourceVersion(),
				patch: { title: "after" },
			};
			const row = (await executor.query("SELECT * FROM document WHERE id=$1", [intent.resource.id]))
				.rows[0];
			expect(mapped.resourceFromRow(present(row)).attributes).toEqual({ title: "before" });
			expect(() =>
				scoped.withManagedUpdate({ ...intent, patch: { private_info: "leak" } }),
			).toThrow("Unknown managed field");
			expect((await scoped.withManagedUpdate(intent)).status).toBe("committed");
			await executor.query(
				"CREATE TRIGGER orm_drift BEFORE UPDATE ON document FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()",
			);
			await expect(
				scoped.withManagedUpdate({
					...intent,
					idempotencyKey: crypto.randomUUID(),
					expectedVersion: intent.postVersion,
					postVersion: nextResourceVersion(),
					patch: { title: "refused" },
				}),
			).rejects.toThrow("Managed target schema is unsupported");
			expect(
				(
					await executor.query("SELECT title,version FROM document WHERE id=$1", [
						intent.resource.id,
					])
				).rows[0],
			).toEqual({ title: "after", version: intent.postVersion });
		} finally {
			await executor.query("DROP TRIGGER IF EXISTS orm_drift ON document");
			await executor.query("ALTER TABLE document DROP COLUMN private_info");
		}
	});
	for (const sample of managedWriteDecisionFixtures)
		test(`66 ${sample.id}: canonical managed decision`, async () => {
			const intent = {
				...(await fixture(sample.roles, sample.before)),
				patch: sample.patch,
			} satisfies ManagedUpdateIntent;
			const work = authority.forScope(scope).withManagedUpdate(intent);
			if (sample.allowed) {
				const result = await work;
				expect(result.status).toBe("committed");
				expect(
					(
						await executor.query("SELECT * FROM managed_outbox_v1 WHERE receipt_id=$1", [
							result.receipt.receiptId,
						])
					).rows,
				).toHaveLength(1);
			} else await expect(work).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		});

	test("no-op advances version once, stale version rejects, and raw ignores forged managed arguments", async () => {
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "before" },
		} satisfies ManagedUpdateIntent;
		const scoped = authority.forScope(scope);
		const committed = await scoped.withManagedUpdate(intent);
		expect(await row(intent.resource.id)).toMatchObject({ version: "2", title: "before" });
		expect(await scoped.withManagedUpdate(intent)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		await expect(
			scoped.withManagedUpdate({
				...intent,
				idempotencyKey: crypto.randomUUID(),
				expectedVersion: "1",
				postVersion: "3",
				patch: { title: "later" },
			}),
		).rejects.toThrow();
		let callbackRan = false;
		const rawIntent = {
			...intent,
			idempotencyKey: crypto.randomUUID(),
			postVersion: "3",
			payload: { mode: "raw", title: "raw" },
		};
		const raw = await (scoped.withAuthorizedTransaction as any)(
			rawIntent,
			async (guard: {
				executor: { query(sql: string, values: readonly unknown[]): Promise<{ rowCount: number }> };
			}) => {
				callbackRan = true;
				const result = await guard.executor.query(
					`UPDATE ${schema}.document SET title='raw', version='3' WHERE tenant_id='tenant' AND id=$1 AND version='2'`,
					[rawIntent.resource.id],
				);
				expect(result.rowCount).toBe(1);
				return { version: "3" };
			},
			{ fields: [], expectedVersion: "forged", payload: { mode: "managed.update.v1" } },
		);
		expect(raw.status).toBe("committed");
		expect(callbackRan).toBe(true);
		expect(await row(intent.resource.id)).toMatchObject({ version: "3", title: "raw" });
	});

	test("binds the mode and mapping digest in receipts, while a committed replay survives schema drift", async () => {
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		const scoped = authority.forScope(scope);
		const committed = await scoped.withManagedUpdate(intent);
		expect(await scoped.lookupManagedReceipt(intent)).toEqual(committed.receipt);
		expect(
			await scoped.lookupManagedReceipt({ ...intent, idempotencyKey: crypto.randomUUID() }),
		).toBeUndefined();
		// Same receipt namespace, but raw and managed are distinct operations and must never share a key.
		await expect(
			scoped.withAuthorizedTransaction(
				{ ...intent, payload: { mode: "managed.update.v1", title: "after" } },
				async () => ({ impossible: true }),
			),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await executor.query(`ALTER TABLE ${schema}.document ADD COLUMN drift_marker text`);
		expect(await scoped.withManagedUpdate(intent)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		await executor.query(`ALTER TABLE ${schema}.document DROP COLUMN drift_marker`);
		const changedMappingAuthority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: {
				...managed,
				fields: managed.fields.map((field) =>
					field.field === "title" ? { ...field, nullable: true } : field,
				),
			},
		});
		await expect(
			changedMappingAuthority.forScope(scope).withManagedUpdate(intent),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});

	test("valid boolean/null/safe-integer patches round-trip exactly", async () => {
		const first = {
			...(await fixture(["editor"])),
			patch: { flag: true, rank: 42 },
		} satisfies ManagedUpdateIntent;
		await authority.forScope(scope).withManagedUpdate(first);
		expect(await row(first.resource.id)).toMatchObject({ version: "2", flag: true, rank: "42" });
		await authority.forScope(scope).withManagedUpdate({
			...first,
			idempotencyKey: crypto.randomUUID(),
			expectedVersion: "2",
			postVersion: "3",
			patch: { flag: null, rank: null },
		});
		expect(await row(first.resource.id)).toMatchObject({ version: "3", flag: null, rank: null });
	});

	test("a nullable mapping cannot target a NOT NULL column even for a non-null patch", async () => {
		const nullableTitleAuthority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: {
				...managed,
				fields: managed.fields.map((field) =>
					field.field === "title" ? { ...field, nullable: true } : field,
				),
			},
		});
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "non-null" },
		} satisfies ManagedUpdateIntent;
		await expect(nullableTitleAuthority.forScope(scope).withManagedUpdate(intent)).rejects.toThrow(
			"Managed codec does not match schema",
		);
		expect(await row(intent.resource.id)).toMatchObject({ version: "1", title: "before" });
	});

	test("captures valid Unicode, rejects lone surrogates, and refuses unsafe stored bigint facts", async () => {
		const unicode = {
			...(await fixture(["editor"])),
			patch: { title: "Grüße 東京" },
		} satisfies ManagedUpdateIntent;
		await authority.forScope(scope).withManagedUpdate(unicode);
		expect(await row(unicode.resource.id)).toMatchObject({ title: "Grüße 東京" });
		const loneSurrogate = {
			...(await fixture(["editor"])),
			patch: { title: "\ud800" },
		} as ManagedUpdateIntent;
		expect(() => authority.forScope(scope).withManagedUpdate(loneSurrogate)).toThrow();
		const unsafe = await fixture(["editor"]);
		await executor.query(`UPDATE ${schema}.document SET rank=9007199254740992 WHERE id=$1`, [
			unsafe.resource.id,
		]);
		await expect(
			authority.forScope(scope).withManagedUpdate({ ...unsafe, patch: { title: "after" } }),
		).rejects.toThrow();
	});

	test("an already-expired SQL-microsecond membership cannot authorize a managed update", async () => {
		const intent = {
			...(await fixture([])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at)
VALUES ('tenant',$1,'user','actor','editor',clock_timestamp(),'user','owner',clock_timestamp() + interval '1 microsecond')`,
			[intent.resource.id],
		);
		await expect(authority.forScope(scope).withManagedUpdate(intent)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		expect(await row(intent.resource.id)).toMatchObject({ version: "1", title: "before" });
	});

	test("DDL committed before managed obtains its table lock is rejected before DML", async () => {
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		const ddl = await pool.connect();
		try {
			await ddl.query("BEGIN");
			await ddl.query(
				`CREATE FUNCTION ${schema}.ddl_before() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
			);
			await ddl.query(
				`CREATE TRIGGER ddl_before BEFORE UPDATE ON ${schema}.document FOR EACH ROW EXECUTE FUNCTION ${schema}.ddl_before()`,
			);
			const managedWork = authority.forScope(scope).withManagedUpdate(intent);
			await waitForLock({ granted: false, mode: "RowExclusiveLock" });
			await ddl.query("COMMIT");
			await expect(managedWork).rejects.toThrow("Managed target schema is unsupported");
			expect(await row(intent.resource.id)).toMatchObject({ version: "1", title: "before" });
		} finally {
			await ddl.query("ROLLBACK").catch(() => {});
			await executor.query(`DROP TRIGGER IF EXISTS ddl_before ON ${schema}.document`);
			await executor.query(`DROP FUNCTION IF EXISTS ${schema}.ddl_before()`);
			ddl.release();
		}
	});

	test("DDL after the managed table lock waits, then future managed work rejects", async () => {
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		let entered!: () => void;
		let release!: () => void;
		const enteredGate = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const releaseGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const heldAuthority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed,
			identity: {
				async resolvePrincipalInTransaction(input) {
					const resolved = await projection.identity.resolvePrincipalInTransaction(input);
					entered();
					await releaseGate;
					return resolved;
				},
			},
		});
		const work = heldAuthority.forScope(scope).withManagedUpdate(intent);
		await enteredGate;
		const ddl = await pool.connect();
		let released = false;
		try {
			const ddlPid = Number((await ddl.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid);
			const ddlWork = ddl
				.query(
					`CREATE FUNCTION ${schema}.ddl_after() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
				)
				.then(() =>
					ddl.query(
						`CREATE TRIGGER ddl_after BEFORE UPDATE ON ${schema}.document FOR EACH ROW EXECUTE FUNCTION ${schema}.ddl_after()`,
					),
				);
			await waitForLock({ pid: ddlPid, granted: false });
			release();
			released = true;
			await work;
			await ddlWork;
			await expect(
				authority.forScope(scope).withManagedUpdate({
					...intent,
					idempotencyKey: crypto.randomUUID(),
					expectedVersion: "2",
					postVersion: "3",
					patch: { title: "later" },
				}),
			).rejects.toThrow("Managed target schema is unsupported");
		} finally {
			if (!released) release();
			await executor.query(`DROP TRIGGER IF EXISTS ddl_after ON ${schema}.document`);
			await executor.query(`DROP FUNCTION IF EXISTS ${schema}.ddl_after()`);
			ddl.release();
		}
	});

	test("a managed write preserves more than 100 unchanged projected columns", async () => {
		const extraColumns = Array.from({ length: 104 }, (_, index) => `wide_${index + 1}`);
		await executor.query(
			`ALTER TABLE ${schema}.document ${extraColumns.map((column) => `ADD COLUMN ${column} text NOT NULL DEFAULT 'keep'`).join(", ")}`,
		);
		const wideAuthority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: {
				...managed,
				target: {
					...managed.target,
					userColumns: [...managed.target.userColumns, ...extraColumns],
				},
			},
		});
		const intent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		try {
			await wideAuthority.forScope(scope).withManagedUpdate(intent);
			const preserved = await executor.query(
				`SELECT ${extraColumns.map((column) => `"${column}"`).join(", ")} FROM ${schema}.document WHERE id=$1`,
				[intent.resource.id],
			);
			expect(Object.values(preserved.rows[0] ?? {})).toEqual(extraColumns.map(() => "keep"));
		} finally {
			await executor.query(
				`ALTER TABLE ${schema}.document ${extraColumns.map((column) => `DROP COLUMN ${column}`).join(", ")}`,
			);
		}
	});

	test("invalid scalars, unmapped schema effects, and post-state denial leave no receipt", async () => {
		const intent = await fixture(["private_editor"]);
		await expect(
			authority.forScope(scope).withManagedUpdate({ ...intent, patch: { visibility: "public" } }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		const bad = {
			...(await fixture(["editor"])),
			patch: { rank: Number.MAX_SAFE_INTEGER + 1 },
		} as ManagedUpdateIntent;
		expect(() => authority.forScope(scope).withManagedUpdate(bad)).toThrow(
			"Invalid managed scalar",
		);
		await executor.query(
			`CREATE FUNCTION ${schema}.touch_title() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.title := 'triggered'; RETURN NEW; END $$`,
		);
		await executor.query(
			`CREATE TRIGGER managed_user_trigger BEFORE UPDATE ON ${schema}.document FOR EACH ROW EXECUTE FUNCTION ${schema}.touch_title()`,
		);
		const triggerIntent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		await expect(authority.forScope(scope).withManagedUpdate(triggerIntent)).rejects.toThrow(
			"Managed target schema is unsupported",
		);
		await executor.query(`DROP TRIGGER managed_user_trigger ON ${schema}.document`);
		await executor.query(`DROP FUNCTION ${schema}.touch_title()`);
		await executor.query(`CREATE TABLE ${schema}.rule_probe (resource_id text NOT NULL)`);
		await executor.query(
			`CREATE RULE managed_update_rule AS ON UPDATE TO ${schema}.document DO ALSO INSERT INTO ${schema}.rule_probe VALUES (NEW.id)`,
		);
		const ruleIntent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		try {
			await expect(authority.forScope(scope).withManagedUpdate(ruleIntent)).rejects.toThrow(
				"Managed target schema is unsupported",
			);
			expect((await executor.query(`SELECT * FROM ${schema}.rule_probe`)).rows).toHaveLength(0);
			expect(await row(ruleIntent.resource.id)).toMatchObject({ version: "1", title: "before" });
		} finally {
			await executor.query(`DROP RULE IF EXISTS managed_update_rule ON ${schema}.document`);
		}
		await executor.query(`CREATE TABLE ${schema}.document_parent (
tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, title text NOT NULL,
visibility text NOT NULL, flag boolean, rank bigint, rolebook_sharing_revision bigint NOT NULL DEFAULT 0)`);
		await executor.query(`ALTER TABLE ${schema}.document INHERIT ${schema}.document_parent`);
		const inheritedIntent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		try {
			await expect(authority.forScope(scope).withManagedUpdate(inheritedIntent)).rejects.toThrow(
				"Managed target schema is unsupported",
			);
			expect(await row(inheritedIntent.resource.id)).toMatchObject({
				version: "1",
				title: "before",
			});
		} finally {
			await executor.query(`ALTER TABLE ${schema}.document NO INHERIT ${schema}.document_parent`);
			await executor.query(`DROP TABLE ${schema}.document_parent`);
		}
		await executor.query(
			`ALTER TABLE ${schema}.document ADD COLUMN generated_title text GENERATED ALWAYS AS (title) STORED`,
		);
		const generatedIntent = {
			...(await fixture(["editor"])),
			patch: { title: "after" },
		} satisfies ManagedUpdateIntent;
		await expect(authority.forScope(scope).withManagedUpdate(generatedIntent)).rejects.toThrow(
			"Managed target schema is unsupported",
		);
		await executor.query(`ALTER TABLE ${schema}.document DROP COLUMN generated_title`);
	});
	async function batchFixture() {
		const first = await fixture(["editor"]),
			second = await fixture(["editor"]);
		return {
			idempotencyKey: crypto.randomUUID(),
			updates: [first, second]
				.map((item) => ({
					resource: item.resource,
					action: item.action,
					incarnationId: item.incarnationId,
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: "batch" },
				}))
				.sort((a, b) => (a.resource.id < b.resource.id ? -1 : 1)),
		};
	}
	const batchScope = { tenantId: "tenant", actor: owner };
	async function batchRows(input: Awaited<ReturnType<typeof batchFixture>>) {
		return Promise.all(
			input.updates.map(
				async (item) =>
					(
						await executor.query(`SELECT version,title FROM ${schema}.document WHERE id=$1`, [
							item.resource.id,
						])
					).rows[0],
			),
		);
	}
	test("managed batch final seal rejects an earlier resource membership expiring during a later item", async () => {
		const input = await batchFixture();
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments='[]' WHERE id='actor'",
		);
		const first = present(input.updates[0]).resource.id;
		for (const { resource } of input.updates)
			await executor.query(
				`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at)
VALUES ('tenant',$1,'user','actor','editor',now(),'user','owner',CASE WHEN $1 = $2 THEN clock_timestamp() + interval '2 seconds' END)`,
				[resource.id, first],
			);
		let resolves = 0;
		const delayed = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					resolves++;
					if (resolves === 2) {
						// Require a live grant on entry and cross its actual database expiry here.
						const waited = await value.executor.query(
							`SELECT pg_sleep_until(expires_at + interval '1 millisecond') FROM ${tables.member}
WHERE tenant_id='tenant' AND resource_id=$1 AND subject_type='user' AND subject_id='actor'
AND expires_at > clock_timestamp()`,
							[first],
						);
						expect(waited.rows).toHaveLength(1);
					}
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: managed,
		});
		await expect(delayed.forScope(scope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await delayed.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("managed batch rechecks earlier physical post-state after later work", async () => {
		const input = await batchFixture();
		let resolves = 0;
		const interfered = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					// A deliberately faulty trusted dependency changes an already processed row.
					if (++resolves === 2)
						await value.executor.query(
							`UPDATE ${schema}.document SET title='interfered' WHERE id=$1`,
							[present(input.updates[0]).resource.id],
						);
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: managed,
		});
		await expect(interfered.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(
			await interfered.forScope(batchScope).lookupManagedUpdatesReceipt(input),
		).toBeUndefined();
	});

	test("managed batch has one lifetime budget rather than one budget per item", async () => {
		const input = await batchFixture();
		// Each delay fits on its own. Leave room for the first item's SQL before the second starts.
		const maxLifetimeMs = 3_000;
		let resolves = 0;
		const bounded = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: {
				async resolvePrincipalInTransaction(value) {
					resolves++;
					await new Promise((resolve) => setTimeout(resolve, maxLifetimeMs * 0.6));
					return projection.identity.resolvePrincipalInTransaction(value);
				},
			},
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "managed",
			managed: managed,
			maxLifetimeMs,
		});
		await expect(bounded.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_TIMEOUT",
		});
		expect(resolves).toBe(2);
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await bounded.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("batch receipt/operator interoperability preserves replay and fences retried delivery", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "managed", environmentId };
		const batchAuthority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "interop-epoch",
			journalPrefix: "managed",
			managed: managed,
		});
		const outcomes = createPostgresProtectedWriteReceipts({
			receiptRoute: batchAuthority.receiptRoute(),
		});
		const worker = createPostgresProtectedWriteOutbox(configured);
		const input = await batchFixture();
		expect(await outcomes.forScope(batchScope).lookup(input)).toBeUndefined();
		const committed = await batchAuthority.forScope(batchScope).withManagedUpdates(input);
		expect(await outcomes.forScope(batchScope).lookup(input)).toEqual(committed.receipt);
		expect(await outcomes.forScope(scope).lookup(input)).toBeUndefined();
		expect(
			await outcomes.forScope({ ...batchScope, tenantId: "foreign" }).lookup(input),
		).toBeUndefined();
		expect(
			await createPostgresProtectedWriteReceipts({
				receiptRoute: createPostgresProtectedWriteAdapter({
					adapter,
					sharing,
					identity: projection.identity,
					environmentId: "foreign",
					authorityEpoch: "interop-epoch",
					journalPrefix: "managed",
					managed,
				}).receiptRoute(),
			})
				.forScope(batchScope)
				.lookup(input),
		).toBeUndefined();
		expect(
			await batchAuthority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [...input.updates].reverse() }),
		).toEqual({ status: "replayed", receipt: committed.receipt });
		await expect(
			batchAuthority
				.forScope(batchScope)
				.withManagedUpdate({ ...present(input.updates[0]), idempotencyKey: input.idempotencyKey }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await expect(
			batchAuthority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [present(input.updates[0])] }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		expect(await worker.inspectPending({ limit: 10 })).toEqual([
			{
				eventId: committed.receipt.receiptId,
				kind: "protected.update.batch.committed",
				generation: "0",
				state: "ready",
			},
		]);
		const first = present((await worker.claim({ limit: 10, leaseMs: 10000 }))[0]);
		expect(first.eventId).toBe(committed.receipt.receiptId);
		expect(first.payload).toMatchObject({
			actor: batchScope.actor,
			updates: input.updates.map((item) => ({
				resource: item.resource,
				version: item.postVersion,
			})),
		});
		expect((await worker.inspectPending({ limit: 10 }))[0]?.state).toBe("leased");
		expect(
			await createPostgresProtectedWriteOutbox({ ...configured, environmentId: "foreign" }).retry(
				first.deliveryToken,
				{ delayMs: 0 },
			),
		).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(true);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		const second = present((await worker.claim({ limit: 10, leaseMs: 10000 }))[0]);
		expect(second.eventId).toBe(first.eventId);
		expect(second.payload).toEqual(first.payload);
		expect(BigInt(second.deliveryToken.generation)).toBeGreaterThan(
			BigInt(first.deliveryToken.generation),
		);
		expect(await worker.acknowledge(second.deliveryToken)).toBe(true);
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await outcomes.forScope(batchScope).lookup(input)).toEqual(committed.receipt);
		expect((await batchAuthority.forScope(batchScope).withManagedUpdates(input)).status).toBe(
			"replayed",
		);
		expect(await worker.claim({ limit: 10, leaseMs: 10000 })).toEqual([]);
		const rejected = await batchFixture();
		present(rejected.updates[1]).expectedVersion = "stale";
		await expect(
			batchAuthority.forScope(batchScope).withManagedUpdates(rejected),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		expect(await outcomes.forScope(batchScope).lookup(rejected)).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
	});

	test("managed batch commits one atomic receipt with all sharing revision domains and replays reordered input", async () => {
		const input = await batchFixture();
		const first = await authority.forScope(batchScope).withManagedUpdates(input);
		expect(first.status).toBe("committed");
		expect(first.receipt.metadata.revisions.filter((r) => r.domain === "sharing")).toHaveLength(2);
		expect(first.receipt.metadata.consistency.mode).toBe("consistentLocalSnapshot");
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
		expect(
			await authority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [...input.updates].reverse() }),
		).toEqual({ status: "replayed", receipt: first.receipt });
		expect(await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toEqual(
			first.receipt,
		);
		expect(await authority.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
		await expect(
			authority
				.forScope(batchScope)
				.withManagedUpdates({ ...input, updates: [present(input.updates[0])] }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		await expect(
			authority
				.forScope(batchScope)
				.withManagedUpdate({ ...present(input.updates[0]), idempotencyKey: input.idempotencyKey }),
		).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
	});
	test("managed batch rolls back earlier DML when the last version is stale", async () => {
		const input = await batchFixture();
		present(input.updates[1]).expectedVersion = "stale";
		await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_POSTCONDITION_FAILED",
		});
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});
	test("managed batch validates bounded distinct resources and captures all input before await", async () => {
		const input = await batchFixture();
		for (const updates of [
			[],
			[present(input.updates[0]), present(input.updates[0])],
			Array(33).fill(input.updates[0]),
		])
			expect(() =>
				authority.forScope(batchScope).withManagedUpdates({ ...input, updates }),
			).toThrow();
		const pending = authority.forScope(batchScope).withManagedUpdates(input);
		present(input.updates[0]).patch.title = "late mutation";
		expect((await pending).status).toBe("committed");
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
	});
	test("managed batch denial on a later resource rolls back the earlier authorized write", async () => {
		const input = await batchFixture();
		const assignments = input.updates.map((item, i) => ({
			subject: actor,
			role: i === 0 ? "editor" : "blocked",
			scope: { resource: item.resource, appliesTo: "self" },
		}));
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, assignments=$1::jsonb WHERE id='actor'",
			[JSON.stringify(assignments)],
		);
		await expect(authority.forScope(scope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "PROTECTED_WRITE_DENIED",
		});
		expect(await batchRows(input)).toEqual([
			{ version: "1", title: "before" },
			{ version: "1", title: "before" },
		]);
		expect(await authority.forScope(scope).lookupManagedUpdatesReceipt(input)).toBeUndefined();
	});

	test("overlapping managed batches lock in canonical order and never partially commit", async () => {
		const input = await batchFixture();
		const competing = {
			...input,
			idempotencyKey: crypto.randomUUID(),
			updates: [...input.updates]
				.reverse()
				.map((item) => ({ ...item, patch: { title: "competitor" } })),
		};
		const outcomes = await Promise.allSettled([
			authority.forScope(batchScope).withManagedUpdates(input),
			authority.forScope(batchScope).withManagedUpdates(competing),
		]);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		const rows = await batchRows(input);
		expect(rows[0]?.version).toBe("2");
		expect(rows[1]).toEqual(rows[0]);
		const receipts = await Promise.all(
			[input, competing].map((value) =>
				authority.forScope(batchScope).lookupManagedUpdatesReceipt(value),
			),
		);
		expect(receipts.filter(Boolean)).toHaveLength(1);
	});
	test("PostgreSQL managed batch recovers an unknown commit outcome atomically", async () => {
		const input = await batchFixture();
		loseCommitAcknowledgement = true;
		await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toMatchObject({
			code: "COMMIT_OUTCOME_UNKNOWN",
		});
		const receipt = await authority.forScope(batchScope).lookupManagedUpdatesReceipt(input);
		expect(receipt).toBeDefined();
		if (!receipt) throw new Error("Missing batch receipt");
		expect(await authority.forScope(batchScope).withManagedUpdates(input)).toEqual({
			status: "replayed",
			receipt,
		});
		expect(await batchRows(input)).toEqual([
			{ version: "2", title: "batch" },
			{ version: "2", title: "batch" },
		]);
	});
	async function deletionFixture(roles: readonly string[] = ["editor"]) {
		const original = await fixture(roles);
		return {
			resource: original.resource,
			action: "delete",
			incarnationId: original.incarnationId,
			idempotencyKey: original.idempotencyKey,
			expectedVersion: "1",
		};
	}
	async function deletionRow(id: string) {
		return (
			await executor.query(`SELECT * FROM ${schema}.document WHERE tenant_id='tenant' AND id=$1`, [
				id,
			])
		).rows[0];
	}

	test("cross-lane managed delete retains receipt and payload through quarantine recovery and replay", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "managed", environmentId };
		const authority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "delete-interop-epoch",
			journalPrefix: "managed",
			managed: managed,
		});
		const scoped = authority.forScope(scope);
		const receipts = createPostgresProtectedWriteReceipts({
			receiptRoute: authority.receiptRoute(),
		}).forScope(scope);
		const worker = createPostgresProtectedWriteOutbox(configured);
		const input = await deletionFixture();
		const committed = await scoped.withManagedDelete(input);
		expect(committed.status).toBe("committed");
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		expect(await scoped.lookupManagedDeleteReceipt(input)).toEqual(committed.receipt);
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toEqual(
			committed.receipt,
		);
		const storedReceipts = (
			await executor.query(`SELECT * FROM managed_receipt_v1 WHERE environment_id=$1`, [
				environmentId,
			])
		).rows;
		const storedPayloads = (
			await executor.query(
				`SELECT event_id, kind, payload FROM managed_outbox_v1 WHERE environment_id=$1`,
				[environmentId],
			)
		).rows;
		expect(storedReceipts).toHaveLength(1);
		expect(storedPayloads).toHaveLength(1);
		expect(await worker.inspectPending({ limit: 10 })).toEqual([
			{
				eventId: committed.receipt.receiptId,
				kind: "protected.delete.committed",
				generation: "0",
				state: "ready",
			},
		]);
		const claims = await worker.claim({ limit: 10, leaseMs: 30000 });
		expect(claims).toHaveLength(1);
		const first = present(claims[0]);
		expect(first.eventId).toBe(committed.receipt.receiptId);
		expect(first.kind).toBe("protected.delete.committed");
		const dead = present(
			await worker.quarantine(first.deliveryToken, { reason: "acceptance sink rejected delete" }),
		);
		const letters = await worker.inspectDeadLetters({ limit: 10 });
		expect(letters).toHaveLength(1);
		expect(present(letters[0])).toMatchObject({
			eventId: first.eventId,
			kind: first.kind,
			quarantineToken: dead,
			reason: "acceptance sink rejected delete",
		});
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await worker.requeue(dead)).toBe(true);
		expect(await worker.requeue(dead)).toBe(false);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		const recovered = await worker.claim({ limit: 10, leaseMs: 30000 });
		expect(recovered).toHaveLength(1);
		const second = present(recovered[0]);
		expect(second.eventId).toBe(first.eventId);
		expect(second.kind).toBe(first.kind);
		expect(second.payload).toEqual(first.payload);
		expect(BigInt(second.deliveryToken.generation)).toBeGreaterThan(
			BigInt(first.deliveryToken.generation),
		);
		expect(await worker.acknowledge(first.deliveryToken)).toBe(false);
		expect(await worker.retry(first.deliveryToken, { delayMs: 0 })).toBe(false);
		expect(await worker.acknowledge(second.deliveryToken)).toBe(true);
		expect(await scoped.lookupManagedDeleteReceipt(input)).toEqual(committed.receipt);
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toEqual(
			committed.receipt,
		);
		expect(await scoped.withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: committed.receipt,
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM managed_receipt_v1 WHERE environment_id=$1`, [
					environmentId,
				])
			).rows,
		).toEqual(storedReceipts);
		expect(
			(
				await executor.query(
					`SELECT event_id, kind, payload FROM managed_outbox_v1 WHERE environment_id=$1`,
					[environmentId],
				)
			).rows,
		).toEqual(storedPayloads);
	});

	test("cross-lane managed delete rollback leaves no receipt or deliverable event", async () => {
		const environmentId = crypto.randomUUID();
		const configured = { executor, tablePrefix: "managed", environmentId };
		const authority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId,
			authorityEpoch: "delete-interop-epoch",
			journalPrefix: "managed",
			managed: managed,
		});
		const scoped = authority.forScope(scope);
		const receipts = createPostgresProtectedWriteReceipts({
			receiptRoute: authority.receiptRoute(),
		}).forScope(scope);
		const worker = createPostgresProtectedWriteOutbox(configured);
		const input = await deletionFixture();
		const before = await deletionRow(input.resource.id);
		let observedDeleted = false;
		deletionSealHook = async (tx) => {
			if (
				(await tx.query(`SELECT 1 FROM ${schema}.document WHERE id=$1`, [input.resource.id])).rows
					.length === 0
			) {
				observedDeleted = true;
				await tx.query(`UPDATE identity_projection SET revision=revision+1 WHERE id='actor'`);
			}
		};
		try {
			await expect(scoped.withManagedDelete(input)).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
			});
		} finally {
			deletionSealHook = undefined;
		}
		expect(observedDeleted).toBe(true);
		expect(await deletionRow(input.resource.id)).toEqual(before);
		expect(await scoped.lookupManagedDeleteReceipt(input)).toBeUndefined();
		expect(await receipts.lookup({ idempotencyKey: input.idempotencyKey })).toBeUndefined();
		expect(await worker.inspectPending({ limit: 10 })).toEqual([]);
		expect(await worker.inspectDeadLetters({ limit: 10 })).toEqual([]);
		expect(await worker.claim({ limit: 10, leaseMs: 30000 })).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM managed_receipt_v1 WHERE environment_id=$1`, [
					environmentId,
				])
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query(`SELECT * FROM managed_outbox_v1 WHERE environment_id=$1`, [
					environmentId,
				])
			).rows,
		).toEqual([]);
	});

	test("managed deletion commits cleanup and retained evidence, replays across recreation", async () => {
		const unrelated = await deletionFixture();
		const input = await deletionFixture();
		await executor.query(
			`INSERT INTO ${schema}.document(tenant_id,id,version,title,visibility) VALUES ('other-namespace',$1,'1','other namespace','private')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.member} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'user','actor','editor',clock_timestamp(),'user','owner')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.invitation} (tenant_id,resource_id,invitation_id,recipient_subject_type,recipient_subject_id,role,token_digest,expires_at,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'invite','user','actor','editor','digest',clock_timestamp()+interval '1 day',clock_timestamp(),'user','owner')`,
			[input.resource.id],
		);
		await executor.query(
			`INSERT INTO ${tables.idempotency} (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision,created_at) VALUES ('tenant',$1,'prior','prior',1,clock_timestamp())`,
			[input.resource.id],
		);
		const revision = String((await deletionRow(input.resource.id))?.rolebook_sharing_revision);
		const result = await authority.forScope(scope).withManagedDelete(input);
		expect(result.status).toBe("committed");
		expect(await deletionRow(unrelated.resource.id)).toBeDefined();
		expect(
			(
				await executor.query(
					`SELECT title FROM ${schema}.document WHERE tenant_id='other-namespace' AND id=$1`,
					[input.resource.id],
				)
			).rows,
		).toEqual([{ title: "other namespace" }]);

		expect(result.receipt.result).toEqual({
			deleted: true,
			resource: input.resource,
			incarnationId: input.incarnationId,
			version: "1",
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
		for (const table of [tables.owner, tables.member, tables.invitation, tables.idempotency])
			expect(
				(
					await executor.query(
						`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=$1`,
						[input.resource.id],
					)
				).rows,
			).toHaveLength(0);
		for (const table of [tables.lifecycle, tables.revisionFloor])
			expect(
				(
					await executor.query(
						`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=$1`,
						[input.resource.id],
					)
				).rows,
			).toHaveLength(1);
		expect(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${tables.audit} WHERE resource_id=$1 AND action='resource.deleted'`,
					[input.resource.id],
				)
			).rows,
		).toEqual([{ incarnation_id: input.incarnationId }]);
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: result.receipt,
		});
		await executor.query(
			`INSERT INTO ${schema}.document(tenant_id,id,version,title,visibility) VALUES ('tenant',$1,'1','replacement','private')`,
			[input.resource.id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: input.resource.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		expect(
			BigInt(String((await deletionRow(input.resource.id))?.rolebook_sharing_revision)),
		).toBeGreaterThan(BigInt(revision));
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt: result.receipt,
		});
		expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toEqual(
			result.receipt,
		);
		for (const mode of ["descriptor", "epoch"]) {
			const changed = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "managed-test",
				authorityEpoch: mode === "epoch" ? "changed" : "managed-epoch",
				journalPrefix: "managed",
				managed:
					mode === "descriptor" ? { ...managed, fields: managed.fields.slice(0, 1) } : managed,
			});
			await expect(changed.forScope(scope).lookupManagedDeleteReceipt(input)).rejects.toMatchObject(
				{ code: "IDEMPOTENCY_CONFLICT" },
			);
		}
		await expect(
			authority
				.forScope(scope)
				.withManagedDelete({ ...input, idempotencyKey: crypto.randomUUID() }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect((await deletionRow(input.resource.id))?.title).toBe("replacement");
		for (const change of [
			{ expectedVersion: "2" },
			{ action: "update" },
			{ incarnationId: "changed" },
		])
			await expect(
				authority.forScope(scope).withManagedDelete({ ...input, ...change }),
			).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
		expect(
			(
				await executor.query(`SELECT 1 FROM managed_receipt_v1 WHERE idempotency_key=$1`, [
					input.idempotencyKey,
				])
			).rows,
		).toHaveLength(1);
		expect(
			(
				await executor.query(`SELECT 1 FROM managed_outbox_v1 WHERE event_id=$1`, [
					result.receipt.receiptId,
				])
			).rows,
		).toHaveLength(1);
	});
	test("managed deletion rejects denied, stale and malformed requests without evidence", async () => {
		for (const roles of [[], ["title_editor"], ["editor", "blocked"]]) {
			const input = await deletionFixture(roles);
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
				code: "PROTECTED_WRITE_DENIED",
			});
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		}
		const input = await deletionFixture();
		await expect(
			authority.forScope(scope).withManagedDelete({ ...input, expectedVersion: "wrong" }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_POSTCONDITION_FAILED" });
		await expect(
			authority.forScope(scope).withManagedDelete({ ...input, incarnationId: "wrong" }),
		).rejects.toMatchObject({ code: "PROTECTED_WRITE_DENIED" });
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, patch: { title: "bad" } } as never),
		).toThrow();
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, expectedVersion: "" }),
		).toThrow();
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, idempotencyKey: "\ud800" }),
		).toThrow("Unicode");
		let getterCalls = 0;
		expect(() =>
			authority.forScope(scope).withManagedDelete({
				...input,
				get expectedVersion() {
					getterCalls++;
					return "1";
				},
			}),
		).toThrow("data properties");
		expect(getterCalls).toBe(0);
		expect(() =>
			authority.forScope(scope).withManagedDelete({ ...input, resource: new Date() } as never),
		).toThrow("plain data");
		expect(await deletionRow(input.resource.id)).toBeDefined();
	});
	test("managed deletion rolls back business row and lifecycle evidence after final identity rejection", async () => {
		const input = await deletionFixture();
		let observedDeleted = false;
		deletionSealHook = async (tx) => {
			if (
				(await tx.query(`SELECT 1 FROM ${schema}.document WHERE id=$1`, [input.resource.id])).rows
					.length === 0
			) {
				observedDeleted = true;
				await tx.query(`UPDATE identity_projection SET revision=revision+1 WHERE id='actor'`);
			}
		};
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
			});
		} finally {
			deletionSealHook = undefined;
		}
		expect(observedDeleted).toBe(true);
		expect(await deletionRow(input.resource.id)).toBeDefined();
		expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=$1`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(0);
		expect(
			(
				await executor.query(`SELECT 1 FROM ${tables.owner} WHERE resource_id=$1`, [
					input.resource.id,
				])
			).rows,
		).toHaveLength(1);
	});
	test("managed deletion retains original expiry dependencies after deleting their granting rows", async () => {
		for (const kind of ["identity", "membership"]) {
			const input = await deletionFixture(kind === "membership" ? [] : ["editor"]);
			const expiry = new Date(Date.now() + 300);
			if (kind === "identity")
				await executor.query(`UPDATE identity_projection SET expires_at=$1 WHERE id='actor'`, [
					expiry.toISOString(),
				]);
			else
				await executor.query(
					`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES ('tenant',$1,'user','actor','editor',clock_timestamp(),'user','owner',$2)`,
					[input.resource.id, expiry.toISOString()],
				);
			let observedDeleted = false;
			deletionSealHook = async (tx) => {
				if (
					(await tx.query(`SELECT 1 FROM ${schema}.document WHERE id=$1`, [input.resource.id])).rows
						.length === 0
				) {
					observedDeleted = true;
					await new Promise((resolve) =>
						setTimeout(resolve, Math.max(1, expiry.getTime() - Date.now() + 30)),
					);
				}
			};
			try {
				await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toMatchObject({
					code: "CONSISTENCY_UNAVAILABLE",
				});
			} finally {
				deletionSealHook = undefined;
			}
			expect(observedDeleted).toBe(true);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		}
	});
	test("managed deletion rejects extra foreign-key cascade targets before DML", async () => {
		const input = await deletionFixture();
		await executor.query(
			`CREATE TABLE delete_child(tenant_id TEXT,id TEXT, FOREIGN KEY(tenant_id,id) REFERENCES ${schema}.document(tenant_id,id) ON DELETE CASCADE)`,
		);
		try {
			await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toThrow("cascade");
		} finally {
			await executor.query("DROP TABLE delete_child");
		}
		expect(await deletionRow(input.resource.id)).toBeDefined();
	});
	test("managed deletion recovers a lost COMMIT acknowledgement", async () => {
		const input = await deletionFixture();
		loseCommitAcknowledgement = true;
		await expect(authority.forScope(scope).withManagedDelete(input)).rejects.toBeDefined();
		const receipt = present(await authority.forScope(scope).lookupManagedDeleteReceipt(input));
		expect(receipt).toBeDefined();
		expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
			status: "replayed",
			receipt,
		});
		expect(await deletionRow(input.resource.id)).toBeUndefined();
	});

	test("managed deletion rejects triggers on every mutated table and replays across schema drift", async () => {
		const input = await deletionFixture();
		const completed = await authority.forScope(scope).withManagedDelete(input);
		await executor.query(
			`CREATE FUNCTION ${schema}.delete_side_effect() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN OLD; END'`,
		);
		try {
			for (const table of [
				`${schema}.document`,
				tables.member,
				tables.owner,
				tables.invitation,
				tables.idempotency,
				tables.audit,
				tables.lifecycle,
				tables.revisionFloor,
			]) {
				const fresh = await deletionFixture();
				await executor.query(
					`CREATE TRIGGER unsupported_delete_effect BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${schema}.delete_side_effect()`,
				);
				try {
					await expect(authority.forScope(scope).withManagedDelete(fresh)).rejects.toThrow();
					expect(await deletionRow(fresh.resource.id)).toBeDefined();
					expect(await authority.forScope(scope).withManagedDelete(input)).toEqual({
						status: "replayed",
						receipt: completed.receipt,
					});
				} finally {
					await executor.query(`DROP TRIGGER unsupported_delete_effect ON ${table}`);
				}
			}
		} finally {
			await executor.query(`DROP FUNCTION ${schema}.delete_side_effect()`);
		}
	});
	test("managed deletion retains schema locks against concurrent trigger installation", async () => {
		const input = await deletionFixture();
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const ready = new Promise<void>((resolve) => {
			reached = resolve;
		});
		deletionSealHook = async () => {
			reached();
			await hold;
		};
		const pending = authority.forScope(scope).withManagedDelete(input);
		await ready;
		const ddl = await pool.connect();
		let installed = false;
		const attempt = ddl
			.query(
				`CREATE TRIGGER concurrent_delete_trigger BEFORE DELETE ON ${tables.member} FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
			)
			.then(() => {
				installed = true;
			});
		try {
			let waiting = false;
			for (let i = 0; i < 100; i++) {
				const result = await executor.query(
					`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation=$1::regclass AND NOT granted) AS waiting`,
					[tables.member],
				);
				if (result.rows[0]?.waiting === true) {
					waiting = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(waiting).toBe(true);
			expect(installed).toBe(false);
			release();
			expect((await pending).status).toBe("committed");
			await attempt;
			expect(installed).toBe(true);
		} finally {
			release();
			deletionSealHook = undefined;
			await Promise.allSettled([pending, attempt]);
			await ddl.query(`DROP TRIGGER IF EXISTS concurrent_delete_trigger ON ${tables.member}`);
			ddl.release();
		}
	});
	test("managed deletion races a committed identity revocation without deleting stale authority", async () => {
		const input = await deletionFixture();
		const blocker = await pool.connect();
		await blocker.query("BEGIN");
		await blocker.query(
			"UPDATE identity_projection SET eligible=false, revision=revision+1 WHERE id='actor'",
		);
		const pending = authority.forScope(scope).withManagedDelete(input);
		const outcome = pending.then(
			() => ({ committed: true, error: undefined }),
			(error) => ({ committed: false, error }),
		);
		try {
			await waitForLock({ granted: true, mode: "RowExclusiveLock" });
			// The write is blocked on the identity row held by this transaction.
			let waiting = false;
			for (let i = 0; i < 100; i++) {
				const result = await executor.query(
					"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%identity_projection%') AS waiting",
				);
				if (result.rows[0]?.waiting === true) {
					waiting = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(waiting).toBe(true);
			await blocker.query("COMMIT");
			expect((await outcome).committed).toBe(false);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		} finally {
			await blocker.query("ROLLBACK");
			blocker.release();
			await outcome;
			await executor.query(
				"UPDATE identity_projection SET eligible=true,revision=revision+1 WHERE id='actor'",
			);
		}
	});
	test("managed deletion rejects a partitioned journal before its leaf trigger can mutate unrelated resources", async () => {
		const unrelated = await deletionFixture();
		const input = await deletionFixture();
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "partition_delete" }),
		);
		await executor.query(
			"ALTER TABLE partition_delete_outbox_v1 RENAME TO partition_delete_original",
		);
		await executor.query(
			"CREATE TABLE partition_delete_outbox_v1 (LIKE partition_delete_original INCLUDING ALL) PARTITION BY LIST (environment_id)",
		);
		await executor.query(
			"CREATE TABLE partition_delete_leaf PARTITION OF partition_delete_outbox_v1 DEFAULT",
		);
		await executor.query(
			`CREATE FUNCTION ${schema}.partition_delete_effect() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM ${schema}.document WHERE id='${unrelated.resource.id}'; RETURN NEW; END $$`,
		);
		await executor.query(
			`CREATE TRIGGER partition_delete_effect AFTER INSERT ON partition_delete_leaf FOR EACH ROW EXECUTE FUNCTION ${schema}.partition_delete_effect()`,
		);
		const partitioned = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "managed-test",
			authorityEpoch: "managed-epoch",
			journalPrefix: "partition_delete",
			managed,
		});
		try {
			const failure = await partitioned
				.forScope(scope)
				.withManagedDelete(input)
				.then(
					() => undefined,
					(error) => error,
				);
			expect(await deletionRow(unrelated.resource.id)).toBeDefined();
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(failure).toBeInstanceOf(TypeError);
			expect(String(failure)).toContain("ordinary permanent");
			expect((await executor.query("SELECT 1 FROM partition_delete_receipt_v1")).rows).toHaveLength(
				0,
			);
			expect((await executor.query("SELECT 1 FROM partition_delete_outbox_v1")).rows).toHaveLength(
				0,
			);
		} finally {
			await executor.query("DROP TABLE partition_delete_outbox_v1 CASCADE");
			await executor.query(
				"ALTER TABLE partition_delete_original RENAME TO partition_delete_outbox_v1",
			);
			await executor.query(`DROP FUNCTION ${schema}.partition_delete_effect()`);
		}
	});
	test("managed deletion rejects RLS hiding retained membership rows", async () => {
		const input = await deletionFixture([]);
		await executor.query(
			`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'user','actor','editor',clock_timestamp(),'user','owner')`,
			[input.resource.id],
		);
		const fk = present(
			(
				await executor.query(
					"SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=$1::regclass AND contype='f'",
					[tables.member],
				)
			).rows[0],
		);
		await executor.query(`ALTER TABLE ${tables.member} DROP CONSTRAINT "${fk.conname}"`);
		await executor.query(`ALTER TABLE ${tables.member} ENABLE ROW LEVEL SECURITY`);
		await executor.query(`ALTER TABLE ${tables.member} FORCE ROW LEVEL SECURITY`);
		await executor.query(
			`CREATE POLICY delete_visible_member ON ${tables.member} USING (EXISTS(SELECT 1 FROM ${schema}.document d WHERE d.tenant_id=tenant_id AND d.id=resource_id))`,
		);
		try {
			const failure = await authority
				.forScope(scope)
				.withManagedDelete(input)
				.then(
					() => undefined,
					(error) => error,
				);
			expect(await deletionRow(input.resource.id)).toBeDefined();
			expect(failure).toBeInstanceOf(TypeError);
			expect(String(failure)).toContain("RLS");
			expect(await authority.forScope(scope).lookupManagedDeleteReceipt(input)).toBeUndefined();
		} finally {
			await executor.query(`ALTER TABLE ${tables.member} DISABLE ROW LEVEL SECURITY`);
			await executor.query(`ALTER TABLE ${tables.member} NO FORCE ROW LEVEL SECURITY`);
			await executor.query(`DROP POLICY delete_visible_member ON ${tables.member}`);
			await executor.query(
				`DELETE FROM ${tables.member} m WHERE NOT EXISTS(SELECT 1 FROM ${schema}.document d WHERE d.tenant_id=m.tenant_id AND d.id=m.resource_id)`,
			);
			await executor.query(
				`ALTER TABLE ${tables.member} ADD CONSTRAINT "${fk.conname}" ${fk.definition}`,
			);
		}
	});
	test("managed deletion blocks concurrent inheritance attachment until its transaction releases", async () => {
		const input = await deletionFixture();
		await executor.query(
			`CREATE TABLE ${schema}.delete_inherit_child (LIKE ${schema}.document INCLUDING ALL)`,
		);
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const ready = new Promise<void>((resolve) => {
			reached = resolve;
		});
		deletionSealHook = async () => {
			reached();
			await held;
		};
		const pending = authority.forScope(scope).withManagedDelete(input);
		await ready;
		const ddl = await pool.connect();
		let attached = false;
		const attempt = ddl
			.query(`ALTER TABLE ${schema}.delete_inherit_child INHERIT ${schema}.document`)
			.then(() => {
				attached = true;
			});
		try {
			let waiting = false;
			for (let i = 0; i < 100; i++) {
				const result = await executor.query(
					`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND relation=$1::regclass AND mode='ShareUpdateExclusiveLock' AND NOT granted) AS waiting`,
					[`${schema}.document`],
				);
				if (result.rows[0]?.waiting === true) {
					waiting = true;
					break;
				}
				if (attached) break;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			expect(waiting).toBe(true);
			expect(attached).toBe(false);
			release();
			expect((await pending).status).toBe("committed");
			await attempt;
			expect(attached).toBe(true);
		} finally {
			release();
			deletionSealHook = undefined;
			await Promise.allSettled([pending, attempt]);
			ddl.release();
			await executor.query(`DROP TABLE ${schema}.delete_inherit_child`);
		}
	});
	async function fidelityState() {
		const result: unknown[] = [];
		for (const table of [
			`"${schema}"."document"`,
			...Object.values(tables),
			`"${schema}"."managed_receipt_v1"`,
			`"${schema}"."managed_outbox_v1"`,
		])
			result.push(
				(
					await executor.query(
						`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb)::text AS snapshot FROM ${table} t`,
					)
				).rows,
			);
		return result;
	}
	test("fidelity rejects lossy driver text in update and deletion without persisted effects", async () => {
		for (const mode of ["update", "delete"] as const)
			for (const column of ["title", "version", "visibility"]) {
				const input = await fixture(["editor"]);
				await executor.query(
					`UPDATE ${schema}.document SET ${column}=${column}||'|suffix' WHERE id=$1`,
					[input.resource.id],
				);
				const before = await fidelityState();
				fidelityDecode = { column };
				try {
					await expect(
						mode === "update"
							? authority
									.forScope(scope)
									.withManagedUpdate({ ...input, expectedVersion: "1", patch: { title: "after" } })
							: authority.forScope(scope).withManagedDelete({
									resource: input.resource,
									action: "delete",
									incarnationId: input.incarnationId,
									idempotencyKey: input.idempotencyKey,
									expectedVersion: "1",
								}),
					).rejects.toBeDefined();
				} finally {
					fidelityDecode = undefined;
				}
				expect(await fidelityState()).toEqual(before);
			}
	});
	test("fidelity rejects lossy post-update text and rolls back generated effects", async () => {
		const input = await fixture(["editor"]);
		const before = await fidelityState();
		fidelityDecode = { column: "title", version: "2" };
		try {
			await expect(
				authority
					.forScope(scope)
					.withManagedUpdate({ ...input, expectedVersion: "1", patch: { title: "after|suffix" } }),
			).rejects.toBeDefined();
		} finally {
			fidelityDecode = undefined;
		}
		expect(await fidelityState()).toEqual(before);
	});
	test("fidelity batch rejection rolls back earlier entries and all evidence", async () => {
		const input = await batchFixture();
		const second = present(input.updates[1]);
		await executor.query(`UPDATE ${schema}.document SET title='before|suffix' WHERE id=$1`, [
			second.resource.id,
		]);
		const before = await fidelityState();
		fidelityDecode = { column: "title", id: second.resource.id };
		try {
			await expect(authority.forScope(batchScope).withManagedUpdates(input)).rejects.toBeDefined();
		} finally {
			fidelityDecode = undefined;
		}
		expect(await fidelityState()).toEqual(before);
	});
	test("fidelity retains Unicode and replay bypasses changed decoding", async () => {
		const input = await fixture(["editor"]);
		const intent = { ...input, expectedVersion: "1", patch: { title: "東京 🦉|suffix" } };
		const first = await authority.forScope(scope).withManagedUpdate(intent);
		expect(first.status).toBe("committed");
		const before = await fidelityState();
		fidelityDecode = { column: "title" };
		try {
			expect(await authority.forScope(scope).withManagedUpdate(intent)).toEqual({
				status: "replayed",
				receipt: first.receipt,
			});
		} finally {
			fidelityDecode = undefined;
		}
		expect(await fidelityState()).toEqual(before);
	});
	test("fidelity preserves unmapped padded characters and JSON scalar strings", async () => {
		await executor.query(
			`ALTER TABLE ${schema}.document ADD COLUMN padded CHAR(4),ADD COLUMN json_text JSONB`,
		);
		try {
			const input = await fixture(["editor"]);
			await executor.query(
				`UPDATE ${schema}.document SET padded='a',json_text='"東京"'::jsonb WHERE id=$1`,
				[input.resource.id],
			);
			const configured = createPostgresProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "test",
				journalPrefix: "managed",
				managed: {
					...managed,
					target: {
						...managed.target,
						userColumns: [...managed.target.userColumns, "padded", "json_text"],
					},
				},
			});
			expect(
				(
					await configured
						.forScope(scope)
						.withManagedUpdate({ ...input, expectedVersion: "1", patch: { title: "after" } })
				).status,
			).toBe("committed");
			expect(
				(
					await executor.query(`SELECT padded,json_text FROM ${schema}.document WHERE id=$1`, [
						input.resource.id,
					])
				).rows[0],
			).toEqual({ padded: "a   ", json_text: "東京" });
		} finally {
			await executor.query(
				`ALTER TABLE ${schema}.document DROP COLUMN padded,DROP COLUMN json_text`,
			);
		}
	});
});
