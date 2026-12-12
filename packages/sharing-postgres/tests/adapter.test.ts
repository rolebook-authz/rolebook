import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	InvalidCursorError,
	MAX_ACCESS_BATCH_SIZE,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
} from "@rolebook/sharing";
import type {
	ParameterizedSqlExecutor,
	PostgresResourceDescriptor,
	SerializablePostgresTransaction,
	SqlResult,
	SqlRow,
	SqlValue,
} from "../src/index.js";
import {
	asSerializablePostgresTransaction,
	createPostgresEmailInvitationRecipientFence,
	createPostgresMembershipEligibilityFence,
	createPostgresProtectedWriteOutbox,
	createPostgresSharingAdapter,
	createPostgresWorkspaceRoleAuthorizationFactFence,
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	InvalidPostgresCursorError,
	isRetryableSerializationError,
	normalizePostgresResourceSqlTypes,
	sharingTables,
	withSerializableRetry,
} from "../src/index.js";
import { descriptorBinding } from "../src/schema.js";

interface RecordedQuery {
	readonly sql: string;
	readonly values: readonly SqlValue[] | undefined;
}

class RecordingExecutor implements ParameterizedSqlExecutor {
	/** Every statement except the adapter's isolation check, which `statements` also records. */
	readonly queries: RecordedQuery[] = [];
	/** Every statement in order, the isolation check included. */
	readonly statements: string[] = [];
	/** Each writer-barrier/admission statement as `<keyword> <B|A>`, in order. */
	readonly barrier: string[] = [];
	/** Parameters of every profile-binding validation, in order. */
	readonly profileChecks: (readonly SqlValue[])[] = [];
	readonly transactions: Array<{ readonly isolationLevel: "serializable" }> = [];
	/** What `SHOW transaction_isolation` reports; a wrapper that drops the option reports another. */
	isolation: string | undefined = "serializable";
	/** Codec header reads (one per profile-binding check). */
	codecHeaderReads = 0;
	private readonly responses: SqlResult<SqlRow>[];

	constructor(responses: readonly SqlResult<SqlRow>[] = []) {
		this.responses = [...responses];
	}

	async query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values?: readonly SqlValue[],
	): Promise<SqlResult<TRow>> {
		if (sql.includes("to_regclass($1) AS relation")) {
			return { rows: [{ relation: null }], rowCount: 1 } as unknown as SqlResult<TRow>;
		}
		const codecHeader = /"([^"]+)"\."rolebook_control_tenant_key_codec"/.exec(sql);
		if (codecHeader) {
			// Codec v3: the profile's permanent header read with the binding check, answered `unbound`
			// (a flat profile). Kept out of every recorded sequence like the rest of the R6 prefix.
			this.codecHeaderReads += 1;
			return {
				rows: [
					{
						profile_id: JSON.stringify([codecHeader[1], "rolebook_control"]),
						state: "unbound",
						codec: null,
						version: 1,
					},
				],
				rowCount: 1,
			} as unknown as SqlResult<TRow>;
		}
		if (
			sql.includes('"rolebook_control_tenant_writer_barrier"') ||
			sql.includes('"rolebook_control_hierarchy_admission"') ||
			sql.includes('"rolebook_control_descriptor_profile"')
		) {
			// R6 flat-profile prefix, answered as an unenrolled tenant and recorded in `barrier`
			// (kept out of `queries`/`statements` so the sharing statement sequences stay comparable).
			if (sql.includes("AS matches")) {
				// The immutable profile-binding validation; its parameters are asserted below.
				this.barrier.push("PROFILE");
				this.profileChecks.push(values ?? []);
				return {
					rows: [{ registered: true, matches: true }],
					rowCount: 1,
				} as unknown as SqlResult<TRow>;
			}
			if (sql.includes("AS enrolled")) {
				// The flat decision-read probe: an unenrolled tenant.
				this.barrier.push("READ probe");
				return { rows: [{ enrolled: false }], rowCount: 1 } as unknown as SqlResult<TRow>;
			}
			this.barrier.push(
				`${sql.trimStart().split(/\s+/, 1)[0]} ${sql.includes("hierarchy_admission") ? "A" : "B"}`,
			);
			if (sql.includes("hierarchy_admission")) return { rows: [], rowCount: 0 } as SqlResult<TRow>;
			if (sql.trimStart().startsWith("INSERT")) return { rows: [], rowCount: 1 } as SqlResult<TRow>;
			return {
				rows: [{ revision: "0", enrollment_lifecycle: null }],
				rowCount: 1,
			} as unknown as SqlResult<TRow>;
		}
		if (
			sql.includes("rolebook_control_group_graph") ||
			sql.includes("rolebook_control_group_node") ||
			sql.includes("rolebook_control_group_edge") ||
			sql.includes("rolebook_control_group_repair")
		) {
			// Nested-team absence probe. Flat tests have no graph row; keep it out of statement sequences.
			return { rows: [], rowCount: 0 } as SqlResult<TRow>;
		}
		this.statements.push(sql);
		if (sql === "SHOW transaction_isolation") {
			const rows = this.isolation === undefined ? [] : [{ transaction_isolation: this.isolation }];
			return { rows, rowCount: rows.length } as unknown as SqlResult<TRow>;
		}
		this.queries.push({ sql, values });
		return (this.responses.shift() ?? { rows: [], rowCount: 1 }) as SqlResult<TRow>;
	}

	async transaction<T>(
		options: { readonly isolationLevel: "serializable" },
		operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	): Promise<T> {
		this.transactions.push(options);
		return operation(asSerializablePostgresTransaction(this));
	}
}

/** Counts transactions whose operation threw, which a real driver rolls back. */
class RollbackRecordingExecutor extends RecordingExecutor {
	rolledBack = 0;

	override async transaction<T>(
		options: { readonly isolationLevel: "serializable" },
		operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	): Promise<T> {
		try {
			return await super.transaction(options, operation);
		} catch (error) {
			this.rolledBack += 1;
			throw error;
		}
	}
}

const descriptor = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: () => {
		throw new Error("not used in these SQL-only tests");
	},
} as const;

function result(rows: readonly SqlRow[] = [], rowCount = rows.length): SqlResult<SqlRow> {
	return { rows, rowCount };
}

function grantRequest(): ApplyMutationRequest {
	return {
		tenantId: "workspace-a",
		resourceId: "project-a",
		expectedResourceVersion: "v1",
		expectedSharingRevision: "4",
		actor: { type: "user", id: "admin" },
		requiredEligibleSubjects: [
			{ type: "user", id: "admin" },
			{ type: "user", id: "member" },
		],
		mutation: { kind: "grantRole", subject: { type: "user", id: "member" }, role: "viewer" },
		audit: {
			id: "event-a",
			tenantId: "workspace-a",
			resourceType: "project",
			resourceId: "project-a",
			actor: { type: "user", id: "admin" },
			action: "member.granted",
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			idempotencyKey: "mutation-a",
		},
		idempotencyKey: "mutation-a",
		idempotencyFingerprint: "fingerprint-a",
	};
}

function initializationInput(
	overrides: Partial<{
		owner: { type: string; id: string };
		actor: { type: string; id: string };
	}> = {},
) {
	return {
		tenantId: "workspace-a",
		resourceId: "project-a",
		owner: overrides.owner ?? { type: "user", id: "owner" },
		actor: overrides.actor ?? { type: "user", id: "actor" },
		occurredAt: new Date("2026-01-01T00:00:00.000Z"),
	} as const;
}

function emailAcceptanceRequest(): ApplyMutationRequest {
	return {
		...grantRequest(),
		mutation: {
			kind: "consumeInvitation",
			invitationId: "invitation-a",
			tokenDigest: "digest-a",
			recipient: { type: "email", email: "member@example.test" },
			subject: { type: "user", id: "member" },
			consumedAt: new Date("2026-01-01T00:00:00.000Z"),
		},
	};
}

describe("PostgreSQL sharing migrations", () => {
	test("uses per-resource tables with composite concrete foreign keys", () => {
		// The per-resource family; the shared tenant-wide hierarchy control (R6) stores typed
		// hierarchy links by design and is checked by the hierarchy suites.
		const sql = createResourceSharingMigrations(descriptor)
			.filter((migration) => !migration.name.startsWith("hierarchy-control:"))
			.map((migration) => migration.sql)
			.join("\n");
		expect(sql).toContain(
			'REFERENCES "app"."project" ("workspace_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT',
		);
		expect(sql).not.toContain("ON UPDATE CASCADE");
		expect(sql).toContain('CREATE TABLE IF NOT EXISTS "project_rolebook_member"');
		expect(sql).toContain("PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id)");
		expect(sql).toContain('"project_rolebook_owner_subject_idx"');
		expect(sql).not.toContain("resource_type text");
		expect(sql).toContain(
			"(recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)",
		);
		expect(sql).toContain(
			"(recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)",
		);
		expect(sql).toContain("tenant_id text NOT NULL");
		expect(sql).toContain("resource_id text NOT NULL");
	});

	test("validates legacy lifecycle columns before any DDL and adds the expected revision after the fingerprint", () => {
		const migrations = createResourceSharingMigrations(descriptor);
		const names = migrations.map((migration) => migration.name);
		const position = (step: string) => names.indexOf(`project_rolebook_owner:${step}`);
		// Both legacy-column checks precede the first statement that changes anything.
		expect(position("existing-lifecycle-expected-revision-validation")).toBeGreaterThan(
			position("existing-lifecycle-fingerprint-validation"),
		);
		expect(position("existing-lifecycle-expected-revision-validation")).toBeLessThan(
			position("revision"),
		);
		expect(position("lifecycle-expected-sharing-revision")).toBe(
			position("lifecycle-idempotency-fingerprint") + 1,
		);
		expect(position("lifecycle-schema-validation")).toBe(
			position("lifecycle-expected-sharing-revision") + 1,
		);
		const sql = migrations.map((migration) => migration.sql).join("\n");
		expect(sql).toContain("  expected_sharing_revision bigint,\n");
		expect(sql).toContain(
			'ALTER TABLE "project_rolebook_lifecycle" ADD COLUMN IF NOT EXISTS "expected_sharing_revision" bigint;',
		);
	});

	test("allows the explicit UUID SQL types", () => {
		const sql = createResourceSharingMigrations({
			...descriptor,
			tenantSqlType: "uuid",
			resourceSqlType: "uuid",
		})
			.map((migration) => migration.sql)
			.join("\n");
		expect(sql).toContain("tenant_id uuid NOT NULL");
		expect(sql).toContain("resource_id uuid NOT NULL");
	});

	test("rejects malformed SQL types before generating migration SQL", () => {
		const malformedDescriptors: readonly PostgresResourceDescriptor[] = [
			{ ...descriptor, tenantSqlType: "uuid; DROP TABLE app.project" },
			{ ...descriptor, resourceSqlType: "text[]" },
			{ ...descriptor, tenantSqlType: "TEXT" },
			{ ...descriptor, resourceSqlType: null },
		] as unknown as readonly PostgresResourceDescriptor[];

		for (const malformedDescriptor of malformedDescriptors) {
			expect(() => createResourceSharingMigrations(malformedDescriptor)).toThrow(
				'PostgreSQL resource SQL types must be exactly "text" or "uuid"',
			);
		}
	});

	test("generates ordered rollback steps without dropping application-owned migration seams", () => {
		const rollback = createResourceSharingRollbackMigrations(descriptor);
		expect(rollback.map((step) => step.name)).toEqual([
			"project_rolebook_owner:rollback-binding",
			"project_rolebook_revision_floor:drop",
			"project_rolebook_lifecycle:drop",
			"project_rolebook_idempotency:drop",
			"project_rolebook_invitation:drop",
			"project_rolebook_member:drop",
			"project_rolebook_owner:drop",
			"project_rolebook_import_receipt:drop",
		]);
		expect(rollback[1]?.dataLoss).toContain("repeat that resource's sharing revisions");
		expect(rollback[2]?.dataLoss).toContain("replay protection");
		expect(rollback[3]?.dataLoss).toContain("replay protection");
		expect(rollback.map((step) => step.sql).join("\n")).not.toContain(
			'DROP COLUMN "rolebook_sharing_revision"',
		);
		expect(rollback.map((step) => step.sql).join("\n")).not.toContain(
			'DROP INDEX "project_rolebook_owner_resource_key"',
		);
		expect(
			createResourceSharingRollbackMigrations(descriptor, { dropAudit: true }).at(-1),
		).toMatchObject({
			name: "project_rolebook_audit:drop",
			dataLoss: expect.stringContaining("Audit history"),
		});
	});

	test("requires an explicit unique sharing table prefix for distinct concrete descriptors", () => {
		const invoice = {
			...descriptor,
			table: ["app", "invoice"],
			sharingTablePrefix: "invoice_project",
		};
		expect(sharingTables(descriptor).owner).not.toBe(sharingTables(invoice).owner);
	});

	test("rejects hostile SQL type fragments and overlong generated identifiers", () => {
		expect(() =>
			normalizePostgresResourceSqlTypes({ resourceSqlType: "uuid; SELECT 1" } as never),
		).toThrow('PostgreSQL resource SQL types must be exactly "text" or "uuid"');
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, sharingTablePrefix: "x".repeat(48) }),
		).toThrow("at most 63 ASCII bytes");
		expect(() => createResourceSharingMigrations({ ...descriptor, table: "a".repeat(64) })).toThrow(
			"at most 63 ASCII bytes",
		);
	});

	test("rejects explicit null SQL types before migration generation or adapter SQL", () => {
		for (const invalidResource of [
			{ ...descriptor, tenantSqlType: null },
			{ ...descriptor, resourceSqlType: null },
		] as const) {
			const executor = new RecordingExecutor();
			expect(() => createResourceSharingMigrations(invalidResource as never)).toThrow(
				'PostgreSQL resource SQL types must be exactly "text" or "uuid"',
			);
			expect(() =>
				createPostgresSharingAdapter({
					executor,
					resource: invalidResource as never,
					lockEligibleSubjects: async () => true,
				}),
			).toThrow('PostgreSQL resource SQL types must be exactly "text" or "uuid"');
			expect(executor.queries).toEqual([]);
		}
	});

	test("rejects a resource type that could escape the dollar-quoted binding checks", () => {
		for (const resourceType of [
			"project$$; DROP TABLE app.project; DO $$ BEGIN",
			"project'",
			"project|app.invoice",
			"project board",
			"project-board",
			"app.project",
			"Project",
			"1project",
			"",
			"p".repeat(129),
			42,
		]) {
			const hostile = { ...descriptor, resourceType } as unknown as PostgresResourceDescriptor;
			expect(() => createResourceSharingMigrations(hostile)).toThrow(
				"resourceType must be a sharing resource type",
			);
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"resourceType must be a sharing resource type",
			);
		}
	});

	test("binds sharing resource types longer than a PostgreSQL identifier", () => {
		const resourceType = `project_${"x".repeat(120)}`;
		const sql = [
			...createResourceSharingMigrations({ ...descriptor, resourceType }),
			...createResourceSharingRollbackMigrations({ ...descriptor, resourceType }),
		]
			.map((migration) => migration.sql)
			.join("\n");
		expect(sql).toContain(`'${resourceType}|app.project|workspace_id|id|text|text|`);
	});

	test("rejects non-string identifiers that could answer validation and interpolation differently", () => {
		const shifting = (safe: string, hostile: string) => {
			let calls = 0;
			return {
				toString: () => (calls++ === 0 ? safe : hostile),
				[Symbol.toPrimitive]: () => (calls++ === 0 ? safe : hostile),
			};
		};
		const injected = `id") ; DO LANGUAGE plpgsql 'BEGIN RAISE EXCEPTION ''injected''; END'; --`;
		for (const hostile of [
			{ ...descriptor, tenantColumn: shifting("workspace_id", injected) },
			{ ...descriptor, idColumn: shifting("id", injected) },
			{ ...descriptor, resourceVersionColumn: shifting("version", injected) },
			{ ...descriptor, sharingRevisionColumn: shifting("rolebook_sharing_revision", injected) },
			{ ...descriptor, table: ["app", shifting("project", injected)] },
			{ ...descriptor, sharingTablePrefix: shifting("project", injected) },
		] as unknown as PostgresResourceDescriptor[]) {
			expect(() => createResourceSharingMigrations(hostile)).toThrow("at most 63 ASCII bytes");
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"at most 63 ASCII bytes",
			);
		}
	});

	test("refuses a non-string value at a generated SQL literal", () => {
		let reads = 0;
		const hostile = {
			...descriptor,
			get sharingTablePrefix() {
				reads += 1;
				// The first read builds the validated table names; a later read reaches a literal.
				return reads === 1
					? "project"
					: { includes: () => false, replaceAll: () => "x'; DROP TABLE app.project; --" };
			},
		} as unknown as PostgresResourceDescriptor;
		expect(() => createResourceSharingMigrations(hostile)).toThrow(
			"Generated SQL literals must be strings",
		);
	});

	test("validates every descriptor column embedded in the binding, including for rollback", () => {
		for (const hostile of [
			{ ...descriptor, resourceVersionColumn: "version$$; DROP TABLE app.project; --" },
			{ ...descriptor, sharingRevisionColumn: "revision'" },
			{ ...descriptor, tenantColumn: "workspace_id|x" },
			{ ...descriptor, idColumn: "id$" },
			{ ...descriptor, table: "app.project$$" },
		]) {
			expect(() => createResourceSharingMigrations(hostile)).toThrow("at most 63 ASCII bytes");
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"at most 63 ASCII bytes",
			);
		}
	});
});

describe("PostgreSQL sharing adapter", () => {
	test("uses an explicit serializable transaction assertion for caller-owned transactions", () => {
		const executor = new RecordingExecutor();
		expect(asSerializablePostgresTransaction(executor)).toBe(
			executor as unknown as SerializablePostgresTransaction,
		);
	});

	test("initialization locks and requires eligibility for both actor and intended owner", async () => {
		const executor = new RecordingExecutor([result([], 1), result(), result([], 1)]);
		const fenceCalls: ResourceRef[][] = [];
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async ({ subjects }) => {
				fenceCalls.push([...subjects]);
				return true;
			},
		});
		await expect(adapter.initializeResource(initializationInput())).resolves.toBe("applied");
		expect(fenceCalls).toEqual([
			[
				{ type: "user", id: "actor" },
				{ type: "user", id: "owner" },
			],
		]);
		expect(executor.transactions).toEqual([{ isolationLevel: "serializable" }]);
		// R6: ensureB (insert, FOR SHARE) and the A-absent probe precede the first sharing statement.
		expect(executor.barrier).toEqual(["PROFILE", "INSERT B", "SELECT B", "SELECT A"]);
		// The descriptor's explicit profile (schema-qualified table → app / rolebook_control) and
		// identity are validated before B; nothing is resolved through search_path.
		expect(executor.profileChecks).toEqual([
			[
				"project",
				'"app"."project"',
				'"project_rolebook_owner"',
				JSON.stringify(["app", "rolebook_control"]),
				"project",
				descriptorBinding(descriptor),
				// Every other Sharing relation the adapter names must resolve into the registered schema.
				JSON.stringify([
					'"project_rolebook_member"',
					'"project_rolebook_invitation"',
					'"project_rolebook_idempotency"',
					'"project_rolebook_audit"',
					'"project_rolebook_lifecycle"',
					'"project_rolebook_revision_floor"',
					'"rolebook_sharing_descriptor_binding"',
				]),
			],
		]);
		expect(executor.queries[0]?.sql).toContain(
			'WHERE "workspace_id" = $1 AND "id" = $2 FOR UPDATE',
		);
		expect(executor.queries[1]?.sql).toContain(
			'FROM "project_rolebook_owner" WHERE tenant_id = $1 AND resource_id = $2 FOR UPDATE',
		);
		const audit = executor.queries.find((query) =>
			query.sql.includes('INSERT INTO "project_rolebook_audit"'),
		);
		expect(audit).toBeDefined();
		if (!audit?.values) throw new Error("expected audit insert values");
		expect(audit.values[0]).toMatch(/^resource\.initialized:[0-9a-f-]{36}$/);
		expect(audit.values.slice(1)).toEqual([
			"workspace-a",
			"project-a",
			"user",
			"actor",
			"resource.initialized",
			"user",
			"owner",
			null,
			null,
			null,
			new Date("2026-01-01T00:00:00.000Z"),
			"resource.initialized",
			null,
			null,
		]);
	});

	test.each([
		["actor", initializationInput({ actor: { type: "user", id: "ineligible" } })],
		["owner", initializationInput({ owner: { type: "user", id: "ineligible" } })],
	])("initialization rejects an ineligible $0", async (_kind, input) => {
		const executor = new RecordingExecutor([result([], 1)]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async ({ subjects }) =>
				!subjects.some((subject) => subject.id === "ineligible"),
		});
		await expect(adapter.initializeResource(input)).resolves.toBe("identity_ineligible");
		expect(
			executor.queries.some((query) => query.sql.includes('INSERT INTO "project_rolebook_owner"')),
		).toBe(false);
		expect(
			executor.queries.some((query) => query.sql.includes('INSERT INTO "project_rolebook_audit"')),
		).toBe(false);
	});

	test("initialization is idempotent only for the exact existing owner", async () => {
		const exactRetry = new RecordingExecutor([
			result([], 1),
			result([{ subject_type: "user", subject_id: "owner" }]),
		]);
		const exactAdapter = createPostgresSharingAdapter({
			executor: exactRetry,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(exactAdapter.initializeResource(initializationInput())).resolves.toBe(
			"already_initialized",
		);

		const differentOwner = new RecordingExecutor([
			result([], 1),
			result([{ subject_type: "user", subject_id: "someone-else" }]),
		]);
		const mismatchAdapter = createPostgresSharingAdapter({
			executor: differentOwner,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(mismatchAdapter.initializeResource(initializationInput())).resolves.toBe(
			"owner_mismatch",
		);
		expect(
			differentOwner.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_owner"'),
			),
		).toBe(false);
		expect(
			exactRetry.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_audit"'),
			),
		).toBe(false);
		expect(
			differentOwner.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_audit"'),
			),
		).toBe(false);
	});

	test("rejects a resource move that does not declare a new resource version", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		let moved = false;
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-a",
					resourceId: "project-a",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v1",
					actor: { type: "user", id: "owner" },
					requiredEligibleSubjects: [{ type: "user", id: "owner" }],
					idempotencyKey: "same-version-move",
					idempotencyFingerprint: "same-version-move",
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
					moveResource: async () => {
						moved = true;
						return "applied";
					},
				}),
			),
		).rejects.toMatchObject({
			name: "RangeError",
			message: "Resource move must write a new authoritative resource version",
		});
		expect(moved).toBe(false);
		expect(executor.queries).toEqual([]);
	});

	test("lifecycle methods reject a transaction that withLifecycleTransaction did not open", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		// The unchecked assertion brands the type only; it cannot register rollback-only state.
		const unregistered = asSerializablePostgresTransaction(executor);
		const lifecycle = {
			resourceId: "project-a",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: { type: "user", id: "owner" },
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			idempotencyKey: "unregistered-lifecycle",
			idempotencyFingerprint: "unregistered-lifecycle",
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		} as const;
		let applied = false;
		await expect(
			adapter.resourceDeletedInTransaction(unregistered, {
				...lifecycle,
				tenantId: "workspace-a",
				deleteResource: async () => {
					applied = true;
					return "applied";
				},
			}),
		).rejects.toThrow("Lifecycle mutations require withLifecycleTransaction");
		await expect(
			adapter.resourceMovedInTransaction(unregistered, {
				...lifecycle,
				fromTenantId: "workspace-a",
				toTenantId: "workspace-a",
				resultingResourceVersion: "v2",
				moveResource: async () => {
					applied = true;
					return "applied";
				},
			}),
		).rejects.toThrow("Lifecycle mutations require withLifecycleTransaction");
		expect(applied).toBe(false);
		expect(executor.queries).toEqual([]);
	});

	test("uses a serializable transaction, idempotency record, tenant-scoped lock, and revision CAS", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result(),
			result([], 1),
			result([{ sharing_revision: "5" }]),
			result([], 1),
			result([], 1),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		const applied = await adapter.applyMutation(grantRequest());
		expect(applied).toEqual({ status: "applied", sharingRevision: "5" });
		expect(executor.transactions).toEqual([{ isolationLevel: "serializable" }]);
		expect(executor.queries[1]?.sql).toContain(
			'WHERE "workspace_id" = $1 AND "id" = $2 FOR UPDATE',
		);
		expect(executor.queries[1]?.sql).toContain('SELECT * FROM "app"."project"');
		expect(executor.queries[4]?.sql).toContain('AND "rolebook_sharing_revision" = $3');
		expect(executor.queries[0]?.sql).toContain("idempotency_fingerprint");
		for (const query of executor.queries) {
			expect(query.sql).not.toContain("resource_id = 'project-a'");
		}
	});

	test("rolls back a mutation stopped after a write instead of committing it", async () => {
		const wrote = (statement: string) => (executor: RecordingExecutor) =>
			executor.queries.some((query) => query.sql.includes(statement));
		// Two rows removed for one membership: the handler stops after its write.
		const revoke = new RollbackRecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result(),
			result([], 2),
		]);
		await expect(
			createPostgresSharingAdapter({
				executor: revoke,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation({
				...grantRequest(),
				mutation: { kind: "revokeMember", subject: { type: "user", id: "member" } },
			}),
		).resolves.toEqual({ status: "not_found" });
		expect(revoke.rolledBack).toBe(1);
		expect(wrote('UPDATE "app"."project" SET "rolebook_sharing_revision"')(revoke)).toBe(false);

		// The closing compare-and-swap reads the revision back as text and rejects a malformed one.
		const malformed = new RollbackRecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result(),
			result([], 1),
			result([{ sharing_revision: "05" }]),
		]);
		await expect(
			createPostgresSharingAdapter({
				executor: malformed,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation(grantRequest()),
		).resolves.toEqual({ status: "conflict" });
		expect(malformed.rolledBack).toBe(1);
		expect(malformed.queries[4]?.sql).toContain(
			"SELECT sharing_revision::text AS sharing_revision FROM revised",
		);
		expect(wrote('INSERT INTO "project_rolebook_idempotency"')(malformed)).toBe(false);
		expect(wrote('INSERT INTO "project_rolebook_audit"')(malformed)).toBe(false);

		// Other failures still propagate as errors rather than as a mapped result.
		const failing = new RollbackRecordingExecutor();
		failing.query = async () => {
			throw new Error("connection lost");
		};
		await expect(
			createPostgresSharingAdapter({
				executor: failing,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation(grantRequest()),
		).rejects.toThrow("connection lost");
	});

	test("readMutationIdempotency reports missing, matching, and conflicting keys", async () => {
		const request = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			idempotencyKey: "mutation-a",
			idempotencyFingerprint: "fingerprint-a",
		} as const;
		const missing = new RecordingExecutor([result()]);
		const missingAdapter = createPostgresSharingAdapter({
			executor: missing,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(missingAdapter.readMutationIdempotency(request)).resolves.toEqual({
			status: "missing",
		});

		const matching = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "fingerprint-a" }]),
		]);
		const matchingAdapter = createPostgresSharingAdapter({
			executor: matching,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(matchingAdapter.readMutationIdempotency(request)).resolves.toEqual({
			status: "already_applied",
			sharingRevision: "5",
		});

		const mismatch = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "different" }]),
		]);
		const mismatchAdapter = createPostgresSharingAdapter({
			executor: mismatch,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(mismatchAdapter.readMutationIdempotency(request)).resolves.toEqual({
			status: "conflict",
		});

		for (const malformedRevision of ["01", "-1", "not-a-revision", null]) {
			const malformed = new RecordingExecutor([
				result([
					{
						resulting_sharing_revision: malformedRevision,
						idempotency_fingerprint: "fingerprint-a",
					},
				]),
			]);
			const malformedAdapter = createPostgresSharingAdapter({
				executor: malformed,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(malformedAdapter.readMutationIdempotency(request)).resolves.toEqual({
				status: "conflict",
			});
		}
	});

	test("rejects a reused idempotency key with a different logical-command fingerprint", async () => {
		const executor = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "different" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(adapter.applyMutation(grantRequest())).resolves.toEqual({ status: "conflict" });
		expect(executor.transactions).toEqual([{ isolationLevel: "serializable" }]);
	});

	test("treats a transfer to the current owner as already applied", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result([{ subject_type: "user", subject_id: "owner" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.applyMutation({
				...grantRequest(),
				requiredEligibleSubjects: [
					{ type: "user", id: "admin" },
					{ type: "user", id: "owner" },
				],
				mutation: { kind: "transferOwnership", to: { type: "user", id: "owner" } },
			}),
		).resolves.toEqual({ status: "already_applied", sharingRevision: "4" });
		const record = executor.queries.find((query) =>
			query.sql.includes('INSERT INTO "project_rolebook_idempotency"'),
		);
		expect(record?.values?.[6]).toBe(
			"sha256:dbf24891d167e7436de6bfbdf884362084742b74920360de748962bd5781e0d8",
		);
		expect(
			executor.queries.some((query) =>
				query.sql.includes('UPDATE "app"."project" SET "rolebook_sharing_revision"'),
			),
		).toBe(false);
		expect(
			executor.queries.some((query) => query.sql.includes('INSERT INTO "project_rolebook_audit"')),
		).toBe(false);
	});

	test("stores only a non-empty, bounded policy version with the idempotency record", async () => {
		for (const [policyVersion, stored] of [
			["policy-v7", "policy-v7"],
			["", null],
			["p".repeat(513), null],
			[undefined, null],
		] as const) {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", rolebook_sharing_revision: "4" }]),
				result([{ subject_type: "user", subject_id: "owner" }]),
			]);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.applyMutation({
					...grantRequest(),
					requiredEligibleSubjects: [
						{ type: "user", id: "admin" },
						{ type: "user", id: "owner" },
					],
					mutation: { kind: "transferOwnership", to: { type: "user", id: "owner" } },
					...(policyVersion === undefined ? {} : { policyVersion }),
				}),
			).resolves.toEqual({ status: "already_applied", sharingRevision: "4" });
			const insert = executor.queries.find((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_idempotency"'),
			);
			expect(insert?.values?.[5]).toBe(stored);
		}
	});

	test("distinguishes duplicate member grants from grants to the owner before revision or audit writes", async () => {
		const ownerExecutor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result([{}]),
		]);
		const ownerAdapter = createPostgresSharingAdapter({
			executor: ownerExecutor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			ownerAdapter.applyMutation({
				...grantRequest(),
				mutation: { kind: "grantRole", subject: { type: "user", id: "owner" }, role: "viewer" },
			}),
		).resolves.toEqual({ status: "invalid", reason: "last_owner" });
		expect(ownerExecutor.queries).toHaveLength(3);
		expect(
			ownerExecutor.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_member"'),
			),
		).toBe(false);

		const memberExecutor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result(),
			result(),
		]);
		const memberAdapter = createPostgresSharingAdapter({
			executor: memberExecutor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(memberAdapter.applyMutation(grantRequest())).resolves.toEqual({
			status: "invalid",
			reason: "member_exists",
		});
		expect(memberExecutor.queries).toHaveLength(4);
		expect(
			memberExecutor.queries.some((query) =>
				query.sql.includes('UPDATE "app"."project" SET "rolebook_sharing_revision"'),
			),
		).toBe(false);
		expect(
			memberExecutor.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_audit"'),
			),
		).toBe(false);
		expect(
			memberExecutor.queries.some((query) =>
				query.sql.includes('INSERT INTO "project_rolebook_idempotency"'),
			),
		).toBe(false);
	});

	test("candidate scans are tenant-scoped and use the member index path", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "p2" }, { resource_id: "p3" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		const page = await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: false,
			resourceIds: [],
			limit: 2,
		});
		expect(page).toEqual({
			candidates: [
				{ resourceId: "p1", cursor: "p1" },
				{ resourceId: "p2", cursor: "p2" },
			],
			nextCursor: "p2",
			exhausted: false,
		});
		expect(executor.queries[0]?.sql).toContain(
			'FROM "project_rolebook_owner" AS ownership WHERE tenant_id = $1 AND (ownership.subject_type, ownership.subject_id) IN',
		);
		expect(executor.queries[0]?.sql).toContain(
			'FROM "project_rolebook_member" AS membership WHERE tenant_id = $1 AND (membership.subject_type, membership.subject_id) IN',
		);
		expect(executor.queries[0]?.sql).toContain(
			"FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id))",
		);
		expect(executor.queries[0]?.values).toEqual([
			"workspace-a",
			null,
			["user"],
			["member"],
			[],
			3,
			null,
		]);
		expect(executor.queries[0]?.sql).toContain(
			"AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))",
		);
		expect(executor.queries[0]?.sql).not.toContain("membership.expires_at");
	});

	test("passes memberRoles as one text array", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "p2" }, { resource_id: "p3" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: false,
			resourceIds: [],
			memberRoles: ["editor", "editor", "manager"],
			limit: 2,
		});
		expect(executor.queries[0]?.values?.[6]).toEqual(["editor", "manager"]);
	});

	test("keeps only owned tenant rows on the tenant-wide path", async () => {
		const executor = new RecordingExecutor([result([{ resource_id: "p1" }])]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: true,
			resourceIds: [],
			limit: 2,
		});
		expect(executor.queries[0]?.sql).toContain(
			'AND EXISTS (SELECT 1 FROM "project_rolebook_owner" AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = candidate."id")',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", null, 3]);
	});

	test("rejects malformed memberRoles before any query", async () => {
		const malformed = ["editor", [""], [42], Array<string>(257).fill("x")];
		for (const memberRoles of malformed) {
			const executor = new RecordingExecutor([]);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources: false,
					resourceIds: [],
					memberRoles: memberRoles as never,
					limit: 2,
				}),
			).rejects.toThrow(RangeError);
			expect(executor.queries).toEqual([]);
		}
	});

	test("rejects a missing, empty, oversized or malformed requesting-principal set before any query", async () => {
		const user = (index: number) => ({ type: "user", id: `u${index}` });
		// Sparse: index 1 is a hole, not a reference.
		const sparse: unknown[] = [user(0)];
		sparse[2] = user(2);
		const malformed = [
			undefined,
			[],
			"user:member",
			[{ type: "user" }],
			[{ type: "user", id: "" }],
			[user(0), null],
			sparse,
			Array.from({ length: 2 + MAX_GROUP_PRINCIPALS }, (_, index) => user(index)),
		];
		for (const principals of malformed) {
			const executor = new RecordingExecutor([]);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.listCandidates({
					tenantId: "workspace-a",
					principals: principals as never,
					includeAllTenantResources: false,
					resourceIds: [],
					limit: 2,
				}),
			).rejects.toThrow(
				`principals must contain 1 to ${1 + MAX_GROUP_PRINCIPALS} well-formed references`,
			);
			expect(executor.queries).toEqual([]);
		}
		// The largest legal set (the actor plus every group) passes the preflight and is queried.
		const executor = new RecordingExecutor([result([])]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: Array.from({ length: 1 + MAX_GROUP_PRINCIPALS }, (_, index) => user(index)),
			includeAllTenantResources: false,
			resourceIds: [],
			limit: 2,
		});
		expect(executor.queries).toHaveLength(1);
	});

	test("rejects malformed executor candidate IDs instead of issuing unusable cursors", async () => {
		for (const includeAllTenantResources of [true, false]) {
			for (const resourceId of ["", "x".repeat(MAX_OPAQUE_ID_LENGTH + 1), "😀".repeat(65), 42]) {
				const executor = new RecordingExecutor([result([{ resource_id: resourceId }])]);
				const adapter = createPostgresSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				});
				await expect(
					adapter.listCandidates({
						tenantId: "workspace-a",
						principals: [{ type: "user", id: "member" }],
						includeAllTenantResources,
						resourceIds: [],
						limit: 1,
					}),
				).rejects.toThrow("PostgreSQL candidate resource ID cannot be issued as a cursor");
				expect(executor.queries).toHaveLength(1);
			}
		}
	});

	test("rejects an invalid executor lookahead instead of claiming a valid page continues", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "x".repeat(MAX_OPAQUE_ID_LENGTH + 1) }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: true,
				resourceIds: [],
				limit: 1,
			}),
		).rejects.toThrow("PostgreSQL candidate resource ID cannot be issued as a cursor");
		expect(executor.queries).toHaveLength(1);
	});

	test("rejects malformed executor UUID candidate IDs instead of issuing unusable cursors", async () => {
		for (const includeAllTenantResources of [true, false]) {
			const executor = new RecordingExecutor([result([{ resource_id: "not-a-uuid" }])]);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: { ...descriptor, resourceSqlType: "uuid" },
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources,
					resourceIds: [],
					limit: 1,
				}),
			).rejects.toThrow("PostgreSQL candidate resource ID cannot be issued as a cursor");
			expect(executor.queries).toHaveLength(1);
		}
	});

	test("hydrates a candidate batch in one transaction instead of one read per resource", async () => {
		const executor = new RecordingExecutor([
			result([
				{ id: "p1", version: "v1", rolebook_sharing_revision: "1" },
				{ id: "p2", version: "v2", rolebook_sharing_revision: "2" },
			]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "owner",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
				{
					resource_id: "p2",
					subject_type: "user",
					subject_id: "owner",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "member",
					role: "viewer",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: {
				...descriptor,
				resourceFromRow: (row) =>
					trustedResource({ type: "project", id: String(row.id) }, [], { visibility: "private" }),
			},
			lockEligibleSubjects: async () => true,
		});
		const snapshots = await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p1", "p2"],
			requiredEligibleSubjects: [{ type: "user", id: "member" }],
		});
		expect(snapshots.map(({ resourceId }) => resourceId)).toEqual(["p1", "p2"]);
		expect(snapshots[0]?.memberships.map(({ subject }) => subject.id)).toEqual(["member"]);
		expect(executor.transactions).toEqual([{ isolationLevel: "serializable" }]);
		expect(executor.queries).toHaveLength(3);
		expect(executor.queries[0]?.sql).toContain('"id" = ANY(CAST($2 AS text[]))');
		expect(executor.queries[1]?.sql).toContain('"project_rolebook_owner"');
		expect(executor.queries[2]?.sql).toContain('"project_rolebook_member"');
	});

	test("projects a batch membership query by exact subject type and ID", async () => {
		const executor = new RecordingExecutor([
			result([{ id: "p1", version: "v1", rolebook_sharing_revision: "1" }]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "owner",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "member",
					role: "viewer",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: {
				...descriptor,
				resourceFromRow: (row) =>
					trustedResource({ type: "project", id: String(row.id) }, [], { visibility: "private" }),
			},
			lockEligibleSubjects: async () => true,
		});
		const snapshots = await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p1"],
			requiredEligibleSubjects: [{ type: "user", id: "member" }],
			requestingPrincipals: [{ type: "user", id: "member" }],
		});
		expect(snapshots[0]?.memberships.map(({ subject }) => subject.id)).toEqual(["member"]);
		expect(executor.queries[2]?.sql).toContain(
			"(membership.subject_type, membership.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[]))",
		);
		// The trailing `null` is the expiry clock: without a `clock` option the database's own.
		expect(executor.queries[2]?.values).toEqual([
			"workspace-a",
			["p1"],
			["user"],
			["member"],
			null,
		]);
		expect(executor.queries[2]?.sql).toContain(
			"(membership.expires_at IS NULL OR membership.expires_at > COALESCE($5::timestamptz, clock_timestamp()))",
		);
	});

	test("projects a scalar membership query with bound subject parameters", async () => {
		const executor = new RecordingExecutor([
			result([
				{
					workspace_id: "workspace-a",
					id: "project-a",
					version: "v1",
					rolebook_sharing_revision: "1",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "owner",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "member",
					role: "viewer",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: {
				...descriptor,
				resourceFromRow: () =>
					trustedResource({ type: "project", id: "project-a" }, [], { visibility: "private" }),
			},
			lockEligibleSubjects: async () => true,
		});
		const snapshot = await adapter.readAccess({
			tenantId: "workspace-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [{ type: "user", id: "member" }],
			requestingPrincipals: [{ type: "user", id: "member" }],
		});
		expect(snapshot?.memberships.map(({ subject }) => subject.id)).toEqual(["member"]);
		expect(executor.queries[2]?.sql).toContain(
			"(membership.subject_type, membership.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[]))",
		);
		expect(executor.queries[2]?.values).toEqual([
			"workspace-a",
			"project-a",
			["user"],
			["member"],
			null,
		]);
	});

	test("rejects invalid membership projections before opening a transaction", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [],
				requestingPrincipals: [{ type: "", id: "member" }],
			}),
		).resolves.toBeUndefined();
		await expect(
			adapter.readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["project-a"],
				requiredEligibleSubjects: [],
				requestingPrincipals: [{ type: "user", id: "x".repeat(129) }],
			}),
		).resolves.toEqual([]);
		expect(executor.transactions).toEqual([]);
		expect(executor.queries).toEqual([]);
	});

	test("rejects an oversized batch before opening a transaction", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: Array.from({ length: MAX_ACCESS_BATCH_SIZE + 1 }, (_, index) => `p${index}`),
				requiredEligibleSubjects: [{ type: "user", id: "member" }],
			}),
		).rejects.toThrow(RangeError);
		expect(executor.transactions).toEqual([]);
		expect(executor.queries).toEqual([]);
	});

	test("rejects oversized resource-scoped candidate hints before querying", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: false,
				resourceIds: Array.from({ length: MAX_CANDIDATE_HINT_SIZE + 1 }, (_, index) => `p${index}`),
				limit: 2,
			}),
		).rejects.toThrow(RangeError);
		expect(executor.queries).toEqual([]);
	});

	test("uses a nullable cursor for the first UUID resource page", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "0fdc8707-bd5b-4e5e-b738-51e2a7cc9d6d" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: { ...descriptor, resourceSqlType: "uuid" },
			lockEligibleSubjects: async () => true,
		});
		await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: true,
			resourceIds: [],
			limit: 2,
		});
		expect(executor.queries[0]?.sql).toContain(
			'(CAST($2 AS uuid) IS NULL OR "id" > CAST($2 AS uuid))',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", null, 3]);
	});

	test("rejects malformed UUID cursors before issuing a query", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: { ...descriptor, resourceSqlType: "uuid" },
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: true,
				resourceIds: [],
				cursor: "not-a-uuid",
				limit: 2,
			}),
		).rejects.toMatchObject({
			name: "InvalidPostgresCursorError",
			code: "INVALID_CURSOR",
		});
		expect(executor.queries).toEqual([]);
	});

	test("reports malformed cursors as the core InvalidCursorError", () => {
		for (const [resourceSqlType, message] of [
			["uuid", "cursor must be a PostgreSQL UUID"],
			["text", "cursor must be a non-empty opaque ID of at most 128 characters"],
		] as const) {
			const error = new InvalidPostgresCursorError(resourceSqlType);
			expect(error).toBeInstanceOf(InvalidCursorError);
			expect(error).toBeInstanceOf(RangeError);
			expect(error).toMatchObject({ name: "InvalidPostgresCursorError", code: "INVALID_CURSOR" });
			expect(error.message).toBe(message);
		}
	});

	test("accepts PostgreSQL UUID cursor input forms without changing pagination", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "0fdc8707-bd5b-4e5e-b738-51e2a7cc9d6d" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: { ...descriptor, resourceSqlType: "uuid" },
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: true,
				resourceIds: [],
				cursor: "{0FDC8707BD5B4E5EB73851E2A7CC9D6D}",
				limit: 2,
			}),
		).resolves.toEqual({
			candidates: [
				{
					resourceId: "0fdc8707-bd5b-4e5e-b738-51e2a7cc9d6d",
					cursor: "0fdc8707-bd5b-4e5e-b738-51e2a7cc9d6d",
				},
			],
			exhausted: true,
		});
		expect(executor.queries[0]?.values).toEqual([
			"workspace-a",
			"{0FDC8707BD5B4E5EB73851E2A7CC9D6D}",
			3,
		]);
	});

	test("rejects malformed text cursors before issuing a query", async () => {
		const executor = new RecordingExecutor();
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.listCandidates({
				tenantId: "workspace-a",
				principals: [{ type: "user", id: "member" }],
				includeAllTenantResources: false,
				resourceIds: [],
				cursor: "a".repeat(129),
				limit: 2,
			}),
		).rejects.toBeInstanceOf(InvalidPostgresCursorError);
		expect(executor.queries).toEqual([]);
	});

	test("rejects malformed SQL types before adapter construction executes SQL", () => {
		for (const resource of [
			{ ...descriptor, tenantSqlType: "uuid -- injected" },
			{ ...descriptor, resourceSqlType: "uuid; SELECT pg_sleep(10)" },
			{ ...descriptor, resourceSqlType: "uuid " },
			{ ...descriptor, tenantSqlType: null },
		] as unknown as readonly PostgresResourceDescriptor[]) {
			const executor = new RecordingExecutor();
			expect(() =>
				createPostgresSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: async () => true,
				}),
			).toThrow('PostgreSQL resource SQL types must be exactly "text" or "uuid"');
			expect(executor.queries).toHaveLength(0);
		}
	});
	test("locks authoritative membership rows inside the mutation transaction", async () => {
		const membership = (subject_id: string) => ({ tenant_id: "workspace-a", subject_id });
		const executor = new RecordingExecutor([
			result([membership("admin")]),
			result([membership("member")]),
		]);
		const fence = createPostgresMembershipEligibilityFence({
			table: ["auth", "member"],
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		await expect(
			fence({
				executor,
				tenantId: "workspace-a",
				subjects: [
					{ type: "user", id: "admin" },
					{ type: "user", id: "member" },
				],
			}),
		).resolves.toBe(true);
		expect(executor.queries).toHaveLength(2);
		expect(executor.queries[0]?.sql).toContain(
			'SELECT "organization_id"::text AS tenant_id, "user_id"::text AS subject_id FROM "auth"."member"',
		);
		expect(executor.queries[0]?.sql).toContain(
			'WHERE "organization_id" = $1 AND "user_id" = $2 FOR SHARE',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "admin"]);
		// A removed row, another spelling the column's type or collation matched (citext, a
		// nondeterministic collation), another tenant, a duplicate row, a row count without a row,
		// and a non-string value each fail closed.
		for (const response of [
			result([]),
			result([membership("Admin")]),
			result([{ tenant_id: "Workspace-A", subject_id: "admin" }]),
			result([membership("admin"), membership("admin")]),
			result([membership("admin")], 2),
			result([], 1),
			result([{ tenant_id: "workspace-a", subject_id: 7 }]),
		]) {
			await expect(
				fence({
					executor: new RecordingExecutor([response]),
					tenantId: "workspace-a",
					subjects: [{ type: "user", id: "admin" }],
				}),
			).resolves.toBe(false);
		}
	});

	test("locks current email and verification rows for database-local recipient checks", async () => {
		const recipientRow = {
			tenant_id: "workspace-a",
			subject_id: "member",
			identity_id: "member",
			email: "member@example.test",
			expected_email: "member@example.test",
		};
		const executor = new RecordingExecutor([result([recipientRow])]);
		const descriptorFields = {
			membershipTable: ["auth", "member"],
			membershipTenantColumn: "organization_id",
			membershipSubjectIdColumn: "user_id",
			userTable: ["auth", "user"],
			userIdColumn: "id",
			userEmailColumn: "email",
			userEmailVerifiedColumn: "email_verified",
		} as const;
		const fence = createPostgresEmailInvitationRecipientFence(descriptorFields);
		const verification = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			invitationId: "invitation-a",
			tokenDigest: "digest-a",
			recipient: { type: "email", email: "member@example.test" },
			subject: { type: "user", id: "member" },
		} as const;
		await expect(fence({ executor, verification })).resolves.toBe(true);
		expect(executor.queries[0]?.sql).toContain('JOIN "auth"."user" AS identity');
		expect(executor.queries[0]?.sql).toContain("email_verified");
		expect(executor.queries[0]?.sql).toContain("FOR SHARE");
		// Both addresses are normalized by the server and read back for the comparison here.
		expect(executor.queries[0]?.sql).toContain(
			'(LOWER(BTRIM(identity."email")))::text AS email, (LOWER(BTRIM($3::text)))::text AS expected_email',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "member", "member@example.test"]);
		// The membership, the joined user row, and the normalized address must each be exactly the
		// requested one, as strings; a row the server matched under another spelling is refused.
		for (const row of [
			{ ...recipientRow, subject_id: "Member" },
			{ ...recipientRow, tenant_id: "Workspace-A" },
			{ ...recipientRow, identity_id: "MEMBER" },
			{ ...recipientRow, email: "Member@example.test" },
			{ ...recipientRow, expected_email: null },
			{ ...recipientRow, email: 7, expected_email: 7 },
		]) {
			await expect(
				fence({ executor: new RecordingExecutor([result([row])]), verification }),
			).resolves.toBe(false);
		}
		await expect(
			fence({ executor: new RecordingExecutor([result([recipientRow], 2)]), verification }),
		).resolves.toBe(false);
		// Under `exact` the stored address is compared with the requested one as given, so a row a
		// citext column matched under another spelling is refused and the exact spelling accepted.
		const exact = createPostgresEmailInvitationRecipientFence({
			...descriptorFields,
			emailNormalization: "exact",
		});
		for (const [email, accepted] of [
			["Member@example.test", false],
			["member@example.test", true],
		] as const) {
			const executor = new RecordingExecutor([result([{ ...recipientRow, email }])]);
			await expect(exact({ executor, verification })).resolves.toBe(accepted);
			expect(executor.queries[0]?.sql).toContain(
				'(identity."email")::text AS email, ($3::text)::text AS expected_email',
			);
		}
		// An unknown normalization is refused at construction, as on SQLite, never compared as
		// `lower_trim` in its place.
		for (const emailNormalization of ["casefold", "", "LOWER_TRIM"]) {
			expect(() =>
				createPostgresEmailInvitationRecipientFence({
					...descriptorFields,
					emailNormalization: emailNormalization as never,
				}),
			).toThrow('emailNormalization must be "lower_trim" or "exact"');
		}
	});

	test("answers subject recipients and foreign subject types without querying", async () => {
		const executor = new RecordingExecutor();
		const fence = createPostgresEmailInvitationRecipientFence({
			membershipTable: ["auth", "member"],
			membershipTenantColumn: "organization_id",
			membershipSubjectIdColumn: "user_id",
			userTable: ["auth", "user"],
			userIdColumn: "id",
			userEmailColumn: "email",
			userEmailVerifiedColumn: "email_verified",
		});
		const verification = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			invitationId: "invitation-a",
			tokenDigest: "digest-a",
			subject: { type: "user", id: "member" },
		} as const;
		await expect(
			fence({
				executor,
				verification: {
					...verification,
					recipient: { type: "subject", subject: { type: "user", id: "member" } },
				},
			}),
		).resolves.toBe(true);
		await expect(
			fence({
				executor,
				verification: {
					...verification,
					recipient: { type: "subject", subject: { type: "user", id: "other" } },
				},
			}),
		).resolves.toBe(false);
		await expect(
			fence({
				executor,
				verification: {
					...verification,
					recipient: { type: "email", email: "member@example.test" },
					subject: { type: "service", id: "member" },
				},
			}),
		).resolves.toBe(false);
		expect(executor.queries).toEqual([]);
	});

	test("revalidates workspace-role facts against a FOR SHARE lock on the member row", async () => {
		const fence = createPostgresWorkspaceRoleAuthorizationFactFence({
			table: ["auth", "member"],
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
			memberIdColumn: "id",
			roleColumn: "role",
			factType: "workspace-role",
		});
		const fact = {
			type: "workspace-role",
			tenantId: "workspace-a",
			subject: { type: "user", id: "admin" },
			values: { memberId: "member-admin", role: "admin" },
		} as const;
		const membership = {
			tenant_id: "workspace-a",
			subject_id: "admin",
			member_id: "member-admin",
			member_role: "admin",
		};
		const current = new RecordingExecutor([result([membership])]);
		await expect(
			fence({ executor: current, tenantId: "workspace-a", facts: [fact] }),
		).resolves.toBe(true);
		expect(current.queries).toHaveLength(1);
		expect(current.queries[0]?.sql).toContain(
			'SELECT "organization_id"::text AS tenant_id, "user_id"::text AS subject_id, "id"::text AS member_id, "role"::text AS member_role FROM "auth"."member"',
		);
		// FOR SHARE, not FOR UPDATE: it still conflicts with a demotion or deletion, but not with
		// the eligibility fence's FOR SHARE of the same row in a concurrent mutation (no upgrade).
		expect(current.queries[0]?.sql).toEndWith(
			'WHERE "organization_id" = $1 AND "user_id" = $2 FOR SHARE',
		);
		expect(current.queries[0]?.values).toEqual(["workspace-a", "admin"]);

		// A demotion, a re-created membership row, duplicate rows, null columns, a removal, the row
		// of another subject or tenant the column's type or collation matched, or a non-string
		// value each invalidates the fact.
		for (const response of [
			result([{ ...membership, member_role: "member" }]),
			result([{ ...membership, member_id: "member-recreated" }]),
			result([membership, membership]),
			result([membership], 2),
			result([{ ...membership, member_id: null }]),
			result([{ ...membership, member_role: null }]),
			result([]),
			result([{ ...membership, subject_id: "Admin" }]),
			result([{ ...membership, tenant_id: "Workspace-A" }]),
			result([{ ...membership, member_id: 7 }]),
		]) {
			await expect(
				fence({
					executor: new RecordingExecutor([response]),
					tenantId: "workspace-a",
					facts: [fact],
				}),
			).resolves.toBe(false);
		}
	});

	test("rejects workspace-role facts for another provider, tenant, subject type, or a group before querying", async () => {
		const executor = new RecordingExecutor();
		const fence = createPostgresWorkspaceRoleAuthorizationFactFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
			memberIdColumn: "id",
			roleColumn: "role",
			factType: "workspace-role",
		});
		const fact = {
			type: "workspace-role",
			tenantId: "workspace-a",
			subject: { type: "user", id: "admin" },
			values: { memberId: "member-admin", role: "admin" },
		} as const;
		for (const candidate of [
			{ ...fact, type: "other-provider-role" },
			{ ...fact, tenantId: "workspace-b" },
			{ ...fact, subject: { type: "service", id: "admin" } },
			{ ...fact, values: { role: "admin" } },
			{ ...fact, values: { memberId: "member-admin" } },
			// A workspace-role fact is about the subject; one tagged with a group is malformed.
			{ ...fact, group: { type: "team", id: "design" } },
		]) {
			await expect(fence({ executor, tenantId: "workspace-a", facts: [candidate] })).resolves.toBe(
				false,
			);
		}
		expect(executor.queries).toEqual([]);
	});

	test("rejects mutations when the transactional identity fence is stale", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => false,
		});
		await expect(adapter.applyMutation(grantRequest())).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
		expect(
			executor.queries.some((query) => query.sql.includes('INSERT INTO "project_rolebook_member"')),
		).toBe(false);
	});

	test("names a missing fact fence once while still rejecting the mutation", async () => {
		const warnings: unknown[] = [];
		const original = console.warn;
		console.warn = (message: unknown) => warnings.push(message);
		try {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", rolebook_sharing_revision: "4" }]),
				result(),
				result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			]);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			const request = {
				...grantRequest(),
				requiredAuthorizationFacts: [
					{
						type: "rolebook.teams.team-member.v1",
						tenantId: grantRequest().tenantId,
						subject: grantRequest().actor,
						values: {},
					},
				],
			};
			for (let attempt = 0; attempt < 2; attempt += 1)
				await expect(adapter.applyMutation(request)).resolves.toEqual({
					status: "invalid",
					reason: "identity_ineligible",
				});
		} finally {
			console.warn = original;
		}
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0])).toContain("PostgreSQL sharing adapter");
		expect(String(warnings[0])).toContain("createPostgresTeamFences");
	});

	test("rejects email acceptance when recipient state changes after preflight", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
			lockInvitationRecipient: async () => false,
		});
		await expect(adapter.applyMutation(emailAcceptanceRequest())).resolves.toEqual({
			status: "invalid",
			reason: "invitation_recipient_mismatch",
		});
		expect(
			executor.queries.some((query) => query.sql.includes('UPDATE "project_rolebook_invitation"')),
		).toBe(false);
	});

	test("reads resource, owner, and members from one serializable snapshot", async () => {
		const executor = new RecordingExecutor([
			result([
				{
					workspace_id: "workspace-a",
					id: "project-a",
					version: "v1",
					rolebook_sharing_revision: "9007199254740993",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "owner",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "member-a",
					role: "viewer",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
				{
					subject_type: "service",
					subject_id: "member-a",
					role: "viewer",
					created_at: new Date("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: {
				...descriptor,
				resourceFromRow: () =>
					trustedResource({ type: "project", id: "project-a" }, [], { private: true }),
			},
			lockEligibleSubjects: async () => true,
		});
		const snapshot = await adapter.readAccess({
			tenantId: "workspace-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
		});
		expect(snapshot?.sharingRevision).toBe("9007199254740993");
		expect(snapshot?.memberships).toHaveLength(2);
		expect(executor.transactions).toEqual([{ isolationLevel: "serializable" }]);
		expect(executor.queries).toHaveLength(3);
		expect(executor.queries[0]?.sql).toContain('SELECT * FROM "app"."project"');
		expect(executor.queries[2]?.sql).not.toContain("subject_type = $3");
		expect(executor.queries[2]?.values).toEqual(["workspace-a", "project-a", null]);
		expect(executor.queries[2]?.sql).toContain(
			"(membership.expires_at IS NULL OR membership.expires_at > COALESCE($3::timestamptz, clock_timestamp()))",
		);
	});

	test("fails closed for corrupt or duplicate owner and membership rows in readAccess and readAccessBatch", async () => {
		const instant = new Date("2026-01-01T00:00:00.000Z");
		const validOwner = (resourceId: string) => ({
			resource_id: resourceId,
			subject_type: "user",
			subject_id: "owner",
			created_at: instant,
			created_by_type: "user",
			created_by_id: "owner",
		});
		const validMember = (resourceId: string) => ({
			resource_id: resourceId,
			subject_type: "user",
			subject_id: "member",
			role: "viewer",
			created_at: instant,
			created_by_type: "user",
			created_by_id: "owner",
		});
		const makeAdapter = (executor: RecordingExecutor) =>
			createPostgresSharingAdapter({
				executor,
				resource: {
					...descriptor,
					resourceFromRow: (row) =>
						trustedResource({ type: "project", id: String(row.id) }, [], { visibility: "private" }),
				},
				lockEligibleSubjects: async () => true,
			});

		// Scalar readAccess rejects duplicate owner rows even if the first row is valid.
		const duplicateScalar = new RecordingExecutor([
			result([
				{
					workspace_id: "workspace-a",
					id: "p1",
					version: "v1",
					rolebook_sharing_revision: "1",
				},
			]),
			result([validOwner("p1"), validOwner("p1")]),
			result([]),
		]);
		await expect(
			makeAdapter(duplicateScalar).readAccess({
				tenantId: "workspace-a",
				resourceId: "p1",
				requiredEligibleSubjects: [],
			}),
		).resolves.toBeUndefined();

		// Batch read excludes resources with corrupt or duplicate owner rows (even if a valid row follows) or corrupt membership rows.
		const batchCorruptPerResource = new RecordingExecutor([
			result([
				{ id: "p1", version: "v1", rolebook_sharing_revision: "1" },
				{ id: "p2", version: "v1", rolebook_sharing_revision: "1" },
				{ id: "p3", version: "v1", rolebook_sharing_revision: "1" },
				{ id: "p4", version: "v1", rolebook_sharing_revision: "1" },
			]),
			result([
				{ ...validOwner("p1"), created_at: "bad-date" },
				validOwner("p1"),
				validOwner("p2"),
				validOwner("p2"),
				validOwner("p3"),
				validOwner("p4"),
			]),
			result([{ ...validMember("p3"), role: null }, validMember("p3"), validMember("p4")]),
		]);
		const partialSnapshots = await makeAdapter(batchCorruptPerResource).readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p1", "p2", "p3", "p4"],
			requiredEligibleSubjects: [],
		});
		expect(partialSnapshots.map((snapshot) => snapshot.resourceId)).toEqual(["p4"]);

		// Batch read fails closed for the entire batch if an owner or membership row is missing resource_id.
		const missingOwnerResourceId = new RecordingExecutor([
			result([{ id: "p1", version: "v1", rolebook_sharing_revision: "1" }]),
			result([{ ...validOwner("p1"), resource_id: null }]),
			result([]),
		]);
		await expect(
			makeAdapter(missingOwnerResourceId).readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["p1"],
				requiredEligibleSubjects: [],
			}),
		).resolves.toEqual([]);

		const missingMemberResourceId = new RecordingExecutor([
			result([{ id: "p1", version: "v1", rolebook_sharing_revision: "1" }]),
			result([validOwner("p1")]),
			result([{ ...validMember("p1"), resource_id: null }]),
		]);
		await expect(
			makeAdapter(missingMemberResourceId).readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["p1"],
				requiredEligibleSubjects: [],
			}),
		).resolves.toEqual([]);
	});
});

test("serializable helper retries only PostgreSQL serialization failures", async () => {
	let calls = 0;
	const executor = new RecordingExecutor();
	const value = await withSerializableRetry(
		executor,
		async () => {
			calls += 1;
			if (calls === 1) throw { code: "40001" };
			return "done";
		},
		{ attempts: 2 },
	);
	expect(value).toBe("done");
	expect(calls).toBe(2);
});

describe("serializable isolation is checked inside every transaction", () => {
	test("the check is the first statement of each attempt, before the unit of work", async () => {
		const executor = new RecordingExecutor();
		let calls = 0;
		await withSerializableRetry(
			executor,
			async (transaction) => {
				calls += 1;
				await transaction.query("SELECT 1");
				if (calls === 1) throw { code: "40001" };
				return "done";
			},
			{ attempts: 2, backoffMs: () => 0 },
		);
		expect(executor.statements).toEqual([
			"SHOW transaction_isolation",
			"SELECT 1",
			"SHOW transaction_isolation",
			"SELECT 1",
		]);
	});

	for (const [label, isolation] of [
		["READ COMMITTED", "read committed"],
		["REPEATABLE READ", "repeatable read"],
		["no answer", undefined],
	] as const) {
		test(`a wrapper that runs at ${label} fails closed without running or retrying the work`, async () => {
			const executor = new RollbackRecordingExecutor();
			executor.isolation = isolation;
			const operation = mock(async () => "done");
			const failure = await withSerializableRetry(executor, operation, { attempts: 3 }).catch(
				(error: unknown) => error,
			);
			expect(failure).toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
				reason: "unsupported_isolation",
			});
			expect(operation).not.toHaveBeenCalled();
			expect(executor.transactions).toHaveLength(1);
			expect(executor.rolledBack).toBe(1);
		});
	}

	test("a sharing mutation through a READ COMMITTED wrapper writes nothing", async () => {
		const executor = new RollbackRecordingExecutor();
		executor.isolation = "read committed";
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(adapter.applyMutation(grantRequest())).rejects.toMatchObject({
			reason: "unsupported_isolation",
		});
		expect(executor.queries).toEqual([]);
		expect(executor.rolledBack).toBe(1);
	});

	test("outbox operator transactions check isolation before claiming", async () => {
		const executor = new RollbackRecordingExecutor();
		executor.isolation = "read committed";
		const outbox = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "app_authorization",
			environmentId: "production",
		});
		await expect(
			outbox.claimForInspection({ eventId: "event-a", leaseMs: 1_000 }),
		).rejects.toMatchObject({ reason: "unsupported_isolation" });
		expect(executor.queries).toEqual([]);
	});
});

test("serializable helper retries a serialization failure an ORM wrapped as the error's cause", async () => {
	let calls = 0;
	const executor = new RecordingExecutor();
	const value = await withSerializableRetry(
		executor,
		async () => {
			calls += 1;
			if (calls === 1) {
				// The shape of a DrizzleQueryError: the pg DatabaseError sits one cause link down.
				throw new Error("Failed query: UPDATE ...", {
					cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }),
				});
			}
			return "done";
		},
		{ attempts: 2 },
	);
	expect(value).toBe("done");
	expect(calls).toBe(2);
});

describe("serialization error recognition", () => {
	/** A driver error wrapped `depth` times, each wrapper carrying the next as its cause. */
	function wrapped(depth: number, driverError: unknown = { code: "40001" }): unknown {
		let error: unknown = driverError;
		for (let level = 0; level < depth; level += 1) {
			error = new Error(`wrapper ${level}`, { cause: error });
		}
		return error;
	}
	const cyclic = new Error("cyclic");
	cyclic.cause = cyclic;
	const mutual = new Error("mutual");
	mutual.cause = new Error("partner", { cause: mutual });

	test.each([
		["a serialization failure", { code: "40001" }],
		["a deadlock", { code: "40P01" }],
		["a serialization failure wrapped once by an ORM", wrapped(1)],
		["a deadlock wrapped by an ORM over a driver wrapper", wrapped(2, { code: "40P01" })],
		["a serialization failure eight causes deep", wrapped(8)],
	])("recognizes %s", (_label, error) => {
		expect(isRetryableSerializationError(error)).toBe(true);
	});

	test.each([
		["a unique violation", { code: "23505" }],
		["a wrapped unique violation", wrapped(1, { code: "23505" })],
		["a serialization failure nine causes deep", wrapped(9)],
		["a wrapped primitive cause", new Error("wrapper", { cause: "40001" })],
		["an error that is its own cause", cyclic],
		["two errors causing each other", mutual],
		["a primitive", "40001"],
		["nothing", null],
	])("rejects %s", (_label, error) => {
		expect(isRetryableSerializationError(error)).toBe(false);
	});
});

describe("serializable retry backoff", () => {
	afterEach(() => {
		// Undo any Math.random stub, including after a failed assertion.
		mock.restore();
	});

	/** Fails serialization `failures` times, recording each attempt and pause on one timeline. */
	function contended(failures: number) {
		const timeline: string[] = [];
		let remaining = failures;
		const executor = new RecordingExecutor();
		const run = (options: Parameters<typeof withSerializableRetry>[2] = {}) =>
			withSerializableRetry(
				executor,
				async () => {
					timeline.push("attempt");
					if (remaining > 0) {
						remaining -= 1;
						throw { code: "40001" };
					}
					return "done";
				},
				{
					wait: async (milliseconds) => {
						timeline.push(`wait ${milliseconds}`);
					},
					...options,
				},
			);
		return { timeline, run };
	}

	function waits(timeline: readonly string[]): number[] {
		return timeline
			.filter((entry) => entry.startsWith("wait "))
			.map((entry) => Number(entry.slice("wait ".length)));
	}

	test("pauses before every retry and never before the first attempt or after the last", async () => {
		const retries: number[] = [];
		const { timeline, run } = contended(Number.POSITIVE_INFINITY);
		await expect(
			run({
				attempts: 3,
				backoffMs: (retry) => {
					retries.push(retry);
					return retry * 10;
				},
			}),
		).rejects.toEqual({ code: "40001" });
		expect(retries).toEqual([1, 2]);
		expect(timeline).toEqual(["attempt", "wait 10", "attempt", "wait 20", "attempt"]);
	});

	test("stops pausing once a retry commits and never pauses for other errors", async () => {
		const recovered = contended(1);
		await expect(recovered.run({ backoffMs: () => 7 })).resolves.toBe("done");
		expect(recovered.timeline).toEqual(["attempt", "wait 7", "attempt"]);

		let consulted = 0;
		const executor = new RecordingExecutor();
		await expect(
			withSerializableRetry(
				executor,
				async () => {
					throw new Error("not a serialization failure");
				},
				{
					backoffMs: () => {
						consulted += 1;
						return 5;
					},
				},
			),
		).rejects.toThrow("not a serialization failure");
		expect(consulted).toBe(0);
		expect(executor.transactions).toHaveLength(1);
	});

	test("retries immediately when the backoff returns zero", async () => {
		const { timeline, run } = contended(Number.POSITIVE_INFINITY);
		await expect(run({ backoffMs: () => 0 })).rejects.toEqual({ code: "40001" });
		expect(timeline).toEqual(["attempt", "attempt", "attempt"]);
	});

	test("defaults to exponential backoff capped at 50 ms", async () => {
		spyOn(Math, "random").mockReturnValue(0.999_999);
		const { timeline, run } = contended(Number.POSITIVE_INFINITY);
		await expect(run({ attempts: 10 })).rejects.toEqual({ code: "40001" });
		// The largest draw reaches each retry's ceiling: 5 ms doubling per retry, capped at 50 ms.
		expect(waits(timeline)).toEqual([5, 10, 20, 40, 50, 50, 50, 50, 50]);
	});

	test("draws each default pause uniformly from zero up to that retry's ceiling", async () => {
		const random = spyOn(Math, "random").mockReturnValue(0.5);
		const midpoint = contended(Number.POSITIVE_INFINITY);
		await expect(midpoint.run({ attempts: 6 })).rejects.toEqual({ code: "40001" });
		expect(waits(midpoint.timeline)).toEqual([3, 5, 10, 20, 25]);

		random.mockReturnValue(0);
		const lowest = contended(Number.POSITIVE_INFINITY);
		await expect(lowest.run()).rejects.toEqual({ code: "40001" });
		expect(lowest.timeline).toEqual(["attempt", "attempt", "attempt"]);
	});

	test("keeps real default pauses within their ceilings and varies them", async () => {
		const ceilings = [5, 10, 20, 40, 50, 50, 50, 50, 50];
		const observed = new Set<number>();
		for (let run = 0; run < 20; run += 1) {
			const contention = contended(Number.POSITIVE_INFINITY);
			await expect(contention.run({ attempts: 10 })).rejects.toEqual({ code: "40001" });
			let attempts = 0;
			for (const entry of contention.timeline) {
				if (entry === "attempt") {
					attempts += 1;
					continue;
				}
				// A pause after the nth attempt precedes retry n.
				const delay = Number(entry.slice("wait ".length));
				expect(Number.isInteger(delay)).toBe(true);
				expect(delay).toBeGreaterThan(0);
				expect(delay).toBeLessThanOrEqual(ceilings[attempts - 1] ?? 0);
				observed.add(delay);
			}
			expect(attempts).toBe(10);
		}
		// 180 independent draws landing on one value would mean the pauses are not jittered.
		expect(observed.size).toBeGreaterThan(1);
	});

	test("waits on a real timer when no wait hook is supplied", async () => {
		let attempts = 0;
		const started = performance.now();
		await expect(
			withSerializableRetry(
				new RecordingExecutor(),
				async () => {
					attempts += 1;
					if (attempts === 1) throw { code: "40P01" };
					return "done";
				},
				{ backoffMs: () => 25 },
			),
		).resolves.toBe("done");
		expect(performance.now() - started).toBeGreaterThanOrEqual(20);
	});

	test.each([
		["negative", -1],
		["above the bound", 1_001],
		["not a number", Number.NaN],
		["infinite", Number.POSITIVE_INFINITY],
		["a numeric string", "5" as unknown as number],
	])("rejects a backoff delay that is %s without pausing", async (_label, delay) => {
		const { timeline, run } = contended(Number.POSITIVE_INFINITY);
		const retried = run({ backoffMs: () => delay });
		await expect(retried).rejects.toBeInstanceOf(RangeError);
		await expect(retried).rejects.toThrow(
			"Serializable retry backoffMs must return between 0 and 1000 milliseconds",
		);
		// The serialization failure that triggered the retry is kept for diagnosis.
		await expect(retried).rejects.toMatchObject({ cause: { code: expect.any(String) } });
		expect(timeline).toEqual(["attempt"]);
	});

	test("rejects non-function retry hooks before opening a transaction", async () => {
		const executor = new RecordingExecutor();
		const operation = async () => "done";
		const badBackoff = withSerializableRetry(executor, operation, { backoffMs: 5 as never });
		await expect(badBackoff).rejects.toBeInstanceOf(TypeError);
		await expect(badBackoff).rejects.toThrow("Serializable retry backoffMs must be a function");
		const badWait = withSerializableRetry(executor, operation, { wait: "soon" as never });
		await expect(badWait).rejects.toBeInstanceOf(TypeError);
		await expect(badWait).rejects.toThrow("Serializable retry wait must be a function");
		expect(executor.transactions).toEqual([]);
	});
});

describe("application-table column projection", () => {
	const projected = {
		...descriptor,
		// A duplicate of a column the adapter already selects, and one listed twice, collapse.
		resourceColumns: ["title", "id", "visibility", "title"],
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {
				visibility: String(row.visibility),
			}),
	} satisfies PostgresResourceDescriptor;
	const selectList =
		'"workspace_id", "id", "version", "rolebook_sharing_revision", "title", "visibility"';
	const ownerRow = {
		resource_id: "project-a",
		subject_type: "user",
		subject_id: "owner",
		created_at: new Date("2026-01-01T00:00:00.000Z"),
		created_by_type: "user",
		created_by_id: "owner",
	};
	const resourceRow = {
		workspace_id: "workspace-a",
		id: "project-a",
		version: "v1",
		rolebook_sharing_revision: "0",
		title: "Roadmap",
		visibility: "private",
	};

	/** Every read of the application table this executor saw, which must all use the projection. */
	function applicationReads(executor: RecordingExecutor): string[] {
		return executor.queries
			.map((query) => query.sql)
			.filter((sql) => sql.startsWith("SELECT") && sql.includes('FROM "app"."project"'));
	}

	function projectedAdapter(executor: RecordingExecutor) {
		return createPostgresSharingAdapter({
			executor,
			resource: projected,
			lockEligibleSubjects: async () => true,
		});
	}

	test("selects only the listed columns plus the adapter's own for snapshot reads", async () => {
		const scalar = new RecordingExecutor([result([resourceRow]), result([ownerRow]), result()]);
		await expect(
			projectedAdapter(scalar).readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [],
			}),
		).resolves.toMatchObject({ resource: { attributes: { visibility: "private" } } });
		const batch = new RecordingExecutor([result([resourceRow]), result([ownerRow]), result()]);
		await expect(
			projectedAdapter(batch).readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["project-a"],
				requiredEligibleSubjects: [],
			}),
		).resolves.toHaveLength(1);
		expect(applicationReads(scalar)).toEqual([
			`SELECT ${selectList} FROM "app"."project" WHERE "workspace_id" = $1 AND "id" = $2 LIMIT 1`,
		]);
		expect(applicationReads(batch)).toEqual([
			`SELECT ${selectList} FROM "app"."project" WHERE "workspace_id" = $1 AND "id" = ANY(CAST($2 AS text[]))`,
		]);
	});

	test("selects only the listed columns when locking a resource for a mutation", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([resourceRow]),
			result(),
			result([], 1),
			result([{ sharing_revision: "1" }]),
		]);
		await expect(
			projectedAdapter(executor).applyMutation({ ...grantRequest(), expectedSharingRevision: "0" }),
		).resolves.toEqual({ status: "applied", sharingRevision: "1" });
		const reads = applicationReads(executor);
		expect(reads).toHaveLength(1);
		expect(reads[0]).toStartWith(`SELECT ${selectList} FROM "app"."project"\nWHERE`);
		expect(reads[0]).toEndWith("FOR UPDATE");
	});

	test("selects only the listed columns for lifecycle locks, existence checks, and destinations", async () => {
		const lifecycle = {
			actor: { type: "user", id: "owner" },
			requiredEligibleSubjects: [],
			idempotencyFingerprint: "lifecycle",
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
		} as const;
		const deletion = new RecordingExecutor([result(), result([resourceRow]), result()]);
		const deleter = projectedAdapter(deletion);
		await expect(
			deleter.withLifecycleTransaction((transaction) =>
				deleter.resourceDeletedInTransaction(transaction, {
					...lifecycle,
					tenantId: "workspace-a",
					resourceId: "project-a",
					idempotencyKey: "delete",
					deleteResource: async () => "applied",
				}),
			),
		).resolves.toBe("applied");
		const move = new RecordingExecutor([
			result(),
			result([resourceRow]),
			result([ownerRow]),
			result([{ ...resourceRow, version: "v2" }]),
			result([ownerRow]),
			result([{ sharing_revision: "1" }]),
		]);
		const mover = projectedAdapter(move);
		await expect(
			mover.withLifecycleTransaction((transaction) =>
				mover.resourceMovedInTransaction(transaction, {
					...lifecycle,
					fromTenantId: "workspace-a",
					toTenantId: "workspace-a",
					resourceId: "project-a",
					resultingResourceVersion: "v2",
					idempotencyKey: "move",
					moveResource: async () => "applied",
				}),
			),
		).resolves.toBe("applied");
		for (const reads of [applicationReads(deletion), applicationReads(move)]) {
			expect(reads).toHaveLength(2);
			for (const sql of reads) expect(sql).toStartWith(`SELECT ${selectList} FROM "app"."project"`);
		}
	});

	test("keeps reading the whole row when no columns are listed", async () => {
		const executor = new RecordingExecutor([result([resourceRow]), result([ownerRow]), result()]);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: { ...descriptor, resourceFromRow: projected.resourceFromRow },
			lockEligibleSubjects: async () => true,
		});
		await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["project-a"],
			requiredEligibleSubjects: [],
		});
		expect(applicationReads(executor)).toEqual([
			'SELECT * FROM "app"."project" WHERE "workspace_id" = $1 AND "id" = ANY(CAST($2 AS text[]))',
		]);
	});

	test.each([
		["an injected fragment", ["title, pg_sleep(10)"]],
		["a qualified name", ["project.title"]],
		["an empty name", [""]],
		["an overlong name", ["x".repeat(64)]],
		["a quoted name", ['"title"']],
	])("rejects %s before adapter construction executes SQL", (_label, resourceColumns) => {
		const executor = new RecordingExecutor();
		expect(() =>
			createPostgresSharingAdapter({
				executor,
				resource: { ...projected, resourceColumns },
				lockEligibleSubjects: async () => true,
			}),
		).toThrow("SQL identifiers must be non-empty PostgreSQL identifiers of at most 63 ASCII bytes");
		expect(executor.queries).toEqual([]);
	});

	test.each([
		["a bare string", "title"],
		["a non-string entry", [42]],
		["a string-like object", [{ toString: () => "title" }]],
		["a sparse entry", Array.from({ length: 1 })],
	])(
		"rejects resourceColumns given as %s before adapter construction executes SQL",
		(_label, resourceColumns) => {
			const executor = new RecordingExecutor();
			const construct = () =>
				createPostgresSharingAdapter({
					executor,
					resource: { ...projected, resourceColumns: resourceColumns as never },
					lockEligibleSubjects: async () => true,
				});
			expect(construct).toThrow(TypeError);
			expect(construct).toThrow("resourceColumns must be an array of column names");
			expect(executor.queries).toEqual([]);
		},
	);
});

test("serializable helper rejects an attempt budget outside 1-10 before opening a transaction", async () => {
	const executor = new RecordingExecutor();
	for (const attempts of [0, 11, 1.5, Number.NaN]) {
		await expect(withSerializableRetry(executor, async () => "done", { attempts })).rejects.toThrow(
			"Serializable retry attempts must be an integer between 1 and 10",
		);
	}
	expect(executor.transactions).toEqual([]);
});

test("serializable helper backs off between retries with the caller's or the default wait", async () => {
	const failOnce = () => {
		let calls = 0;
		return async () => {
			calls += 1;
			if (calls === 1) throw { code: "40P01" };
			return calls;
		};
	};
	const waits: number[] = [];
	await expect(
		withSerializableRetry(new RecordingExecutor(), failOnce(), {
			attempts: 2,
			backoffMs: (retry) => retry * 25,
			wait: async (milliseconds) => {
				waits.push(milliseconds);
			},
		}),
	).resolves.toBe(2);
	expect(waits).toEqual([25]);

	// Without a caller-supplied wait the helper sleeps on a timer; one millisecond keeps it fast.
	await expect(
		withSerializableRetry(new RecordingExecutor(), failOnce(), {
			attempts: 2,
			backoffMs: () => 1,
		}),
	).resolves.toBe(2);
});

test("non-boolean truthy fence results fail closed across reads, mutations, and lifecycle", async () => {
	const ineligibleAdapter = createPostgresSharingAdapter({
		executor: new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			result([{}]),
		]),
		resource: descriptor,
		lockEligibleSubjects: async () => "false" as unknown as boolean,
	});
	await expect(
		ineligibleAdapter.readAccess({
			tenantId: "workspace-a",
			resourceId: "p1",
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
		}),
	).resolves.toBeUndefined();
	await expect(
		ineligibleAdapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p1"],
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
		}),
	).resolves.toEqual([]);
	await expect(ineligibleAdapter.applyMutation(grantRequest())).resolves.toEqual({
		status: "invalid",
		reason: "identity_ineligible",
	});
	await expect(
		ineligibleAdapter.initializeResource({
			tenantId: "workspace-a",
			resourceId: "p1",
			owner: { type: "user", id: "owner" },
			actor: { type: "user", id: "owner" },
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		}),
	).resolves.toBe("identity_ineligible");

	const invalidFactAdapter = createPostgresSharingAdapter({
		executor: new RecordingExecutor([
			result(),
			result([{ version: "v1", rolebook_sharing_revision: "4" }]),
		]),
		resource: descriptor,
		lockEligibleSubjects: async () => true,
		revalidateAuthorizationFacts: async () => "false" as unknown as boolean,
	});
	await expect(
		invalidFactAdapter.applyMutation({
			...grantRequest(),
			requiredAuthorizationFacts: [
				{
					type: "better-auth.organization-member-role",
					tenantId: "workspace-a",
					subject: { type: "user", id: "admin" },
					values: { memberId: "m1", role: "admin" },
				},
			],
		}),
	).resolves.toEqual({
		status: "invalid",
		reason: "identity_ineligible",
	});

	// The delete and move lifecycle sites apply the same rule, and the application callback
	// must never run once the fence has failed.
	for (const operation of ["delete", "move"] as const) {
		const lifecycleAdapter = createPostgresSharingAdapter({
			executor: new RecordingExecutor([
				result(),
				result([{ version: "v1", rolebook_sharing_revision: "4" }]),
			]),
			resource: descriptor,
			lockEligibleSubjects: async () => "false" as unknown as boolean,
		});
		let applied = false;
		const lifecycle = {
			resourceId: "p1",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "4",
			actor: { type: "user", id: "owner" },
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			idempotencyKey: `truthy-${operation}`,
			idempotencyFingerprint: `truthy-${operation}`,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		} as const;
		await expect(
			lifecycleAdapter.withLifecycleTransaction((transaction) =>
				operation === "delete"
					? lifecycleAdapter.resourceDeletedInTransaction(transaction, {
							...lifecycle,
							tenantId: "workspace-a",
							deleteResource: async () => {
								applied = true;
								return "applied";
							},
						})
					: lifecycleAdapter.resourceMovedInTransaction(transaction, {
							...lifecycle,
							fromTenantId: "workspace-a",
							toTenantId: "workspace-b",
							resultingResourceVersion: "v2",
							moveResource: async () => {
								applied = true;
								return "applied";
							},
						}),
			),
		).resolves.toBe("identity_ineligible");
		expect(applied).toBe(false);
	}
});

test("beforeMutationSnapshot runs on the mutation transaction before any snapshot-taking statement", async () => {
	// Responses: 1) beforeMutationSnapshot query, 2) readIdempotency (miss), 3) lockExpectedResource (not_found).
	const executor = new RecordingExecutor([
		{ rows: [], rowCount: 0 },
		{ rows: [], rowCount: 0 },
		{ rows: [], rowCount: 0 },
	]);
	let barrierLengthAtHook = -1;
	const adapter = createPostgresSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: async () => true,
		beforeMutationSnapshot: async ({ executor: tx, tenantId }) => {
			barrierLengthAtHook = executor.barrier.length;
			await tx.query("LOCK TABLE app.member IN SHARE MODE", [tenantId]);
		},
	});
	const result = await adapter.applyMutation({
		tenantId: "t1",
		resourceId: "p1",
		expectedResourceVersion: "v1",
		expectedSharingRevision: "1",
		actor: { type: "user", id: "u1" },
		requiredEligibleSubjects: [{ type: "user", id: "u1" }],
		idempotencyKey: "k-before-snapshot",
		idempotencyFingerprint: "fp-before-snapshot",
		mutation: { kind: "revokeMember", subject: { type: "user", id: "u2" } },
		audit: {
			id: "aud-1",
			tenantId: "t1",
			resourceType: "project",
			resourceId: "p1",
			actor: { type: "user", id: "u1" },
			action: "member.revoked",
			idempotencyKey: "k-before-snapshot",
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		},
	});
	expect(result).toEqual({ status: "not_found" });
	expect(barrierLengthAtHook).toBe(0);
	expect(executor.queries[0]?.sql).toBe("LOCK TABLE app.member IN SHARE MODE");
	expect(executor.queries[0]?.values).toEqual(["t1"]);
});
