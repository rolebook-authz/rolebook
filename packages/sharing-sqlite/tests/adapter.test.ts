import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	InvalidCursorError,
	MAX_ACCESS_BATCH_SIZE,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_OPAQUE_ID_LENGTH,
} from "@rolebook/sharing";
import {
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteExecutorRetiredError,
	SqliteForeignTransactionError,
	SqliteTransactionStateUnknownError,
	SqliteTransactionEndedError,
} from "../src/bun.js";
import type {
	ImmediateSqliteTransaction,
	ParameterizedSqliteExecutor,
	SqliteResourceDescriptor,
	SqliteTransactionOptions,
	SqlResult,
	SqlRow,
	SqlValue,
} from "../src/index.js";
import {
	asImmediateSqliteTransaction,
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	createSqliteEmailInvitationRecipientFence,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	createSqliteWorkspaceRoleAuthorizationFactFence,
	InvalidSqliteCursorError,
	isRetryableBusyError,
	SqliteForeignKeysDisabledError,
	SqliteJournalModeError,
	sharingTables,
	withImmediateRetry,
} from "../src/index.js";
import { resourceKeyGuard, resourceDeleteCleanup } from "../src/schema.js";

/** Makes the recorder answer the connection-settings read with no row at all. */
const NO_ROW = Symbol("no row");

interface ConnectionSettingsRow {
	readonly foreign_keys?: unknown;
	readonly journal_mode?: unknown;
	readonly main_file?: unknown;
}

const HEALTHY: ConnectionSettingsRow = {
	foreign_keys: 1,
	journal_mode: "wal",
	main_file: "/data/app.db",
};

interface RecordedQuery {
	readonly sql: string;
	readonly values: readonly SqlValue[] | undefined;
}

/**
 * Records every statement and answers from a queue. The connection-settings read (foreign keys,
 * journal mode, main file) is answered separately, healthy unless configured otherwise, and
 * recorded in `pragmas`, so query indexes stay aligned with the statements under test. The key
 * guard lookup is answered the same way, with the guard generated for the `project` descriptor,
 * and so is the catalog read of the application table's columns, recorded in `catalogReads`.
 */
class RecordingExecutor implements ParameterizedSqliteExecutor {
	readonly queries: RecordedQuery[] = [];
	readonly pragmas: string[] = [];
	readonly catalogReads: (readonly SqlValue[] | undefined)[] = [];
	/** Leading keyword of every writer-barrier/admission statement, in order. */
	readonly barrier: string[] = [];
	readonly profileChecks: (readonly SqlValue[] | undefined)[] = [];
	/** The columns the catalog read reports. */
	columns: readonly string[] = APPLICATION_COLUMNS;
	readonly transactions: SqliteTransactionOptions[] = [];
	private readonly responses: SqlResult<SqlRow>[];
	private readonly settings: ConnectionSettingsRow | typeof NO_ROW;

	constructor(
		responses: readonly SqlResult<SqlRow>[] = [],
		settings: Partial<ConnectionSettingsRow> | typeof NO_ROW = {},
	) {
		this.responses = [...responses];
		this.settings = settings === NO_ROW ? NO_ROW : { ...HEALTHY, ...settings };
	}

	async query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values?: readonly SqlValue[],
	): Promise<SqlResult<TRow>> {
		if (sql.includes("pragma_foreign_keys")) {
			this.pragmas.push("connection settings");
			const rows = this.settings === NO_ROW ? [] : [this.settings];
			return { rows, rowCount: rows.length } as unknown as SqlResult<TRow>;
		}
		if (sql.includes("pragma_table_xinfo")) {
			this.catalogReads.push(values);
			const rows = this.columns.map((name) => ({ name }));
			return { rows, rowCount: rows.length } as unknown as SqlResult<TRow>;
		}
		if (sql.includes("AS matches")) {
			// R6 profile binding: immutable-configuration validation before B.
			this.profileChecks.push(values);
			return {
				rows: [{ registered: 1, matches: 1, shadows: 0 }],
				rowCount: 1,
			} as unknown as SqlResult<TRow>;
		}
		if (
			sql.includes("rolebook_control_tenant_writer_barrier") ||
			sql.includes("rolebook_control_hierarchy_admission")
		) {
			// R6 flat-profile prefix: answered as an unenrolled tenant; asserted via `barrier`.
			if (sql.includes("AS enrolled")) {
				this.barrier.push("READ");
				return { rows: [{ enrolled: 0 }], rowCount: 1 } as unknown as SqlResult<TRow>;
			}
			this.barrier.push(sql.trimStart().split(/\s+/, 1)[0] ?? "");
			if (sql.includes("rolebook_control_hierarchy_admission"))
				return { rows: [], rowCount: 0 } as SqlResult<TRow>;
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
			// Nested-team absence probe. Flat tests have no graph row; keep it out of `queries`.
			return { rows: [], rowCount: 0 } as SqlResult<TRow>;
		}
		if (sql.includes("type = 'trigger'")) {
			const guard =
				values?.[0] === "project_rolebook_delete_cleanup"
					? resourceDeleteCleanup(descriptor)
					: resourceKeyGuard(descriptor);
			this.pragmas.push(guard.name);
			return {
				rows: [{ tbl_name: guard.table, sql: guard.sql }],
				rowCount: 1,
			} as unknown as SqlResult<TRow>;
		}
		this.queries.push({ sql, values });
		return (this.responses.shift() ?? { rows: [{}], rowCount: 1 }) as SqlResult<TRow>;
	}

	async transaction<T>(
		options: SqliteTransactionOptions,
		operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
	): Promise<T> {
		this.transactions.push(options);
		return operation(this);
	}
}

const descriptor = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: () => {
		throw new Error("not used in these SQL-only tests");
	},
} as const;

const IMMEDIATE = { behavior: "immediate" } as const;
const DEFERRED = { behavior: "deferred" } as const;
const REVISION = "__rolebook_sharing_revision";
/** The application table's columns as the recorder's catalog reports them, in order. */
const APPLICATION_COLUMNS = [
	"workspace_id",
	"id",
	"version",
	"visibility",
	"rolebook_sharing_revision",
];
const WHOLE_ROW = APPLICATION_COLUMNS.map((name) => `"${name}" AS "${name}"`).join(", ");
const VERSION = "__rolebook_resource_version";
const VERSION_SELECT = `CASE typeof("version") WHEN 'integer' THEN CAST("version" AS TEXT) END AS "${VERSION}"`;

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

describe("SQLite sharing migrations", () => {
	test("uses per-resource STRICT tables with composite concrete foreign keys", () => {
		// The per-resource family; the shared tenant-wide hierarchy control (R6) is asserted below.
		const sql = createResourceSharingMigrations(descriptor)
			.filter((migration) => migration.name.startsWith("project_rolebook_owner:"))
			.map((migration) => migration.sql)
			.join("\n");
		expect(sql).toContain(
			'REFERENCES "project" ("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE',
		);
		expect(sql).toContain('CREATE TABLE IF NOT EXISTS "project_rolebook_member"');
		expect(sql).toContain("PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id)");
		expect(sql).toContain('"project_rolebook_owner_subject_idx"');
		expect(sql).toContain("(tenant_id, resource_id, occurred_at DESC)");
		expect(sql).not.toContain("resource_type TEXT");
		expect(sql).toContain(
			"(recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)",
		);
		expect(sql).toContain(
			"(recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)",
		);
		expect(sql).toContain("tenant_id TEXT NOT NULL");
		expect(sql).toContain("resource_id TEXT NOT NULL");
		expect(sql).toContain(
			'ALTER TABLE "project" ADD COLUMN "rolebook_sharing_revision" INTEGER NOT NULL DEFAULT 0',
		);
		expect(sql).toContain(
			'CREATE UNIQUE INDEX "project_rolebook_owner_resource_key" ON "project" ("workspace_id", "id")',
		);
		expect(sql).toContain('CREATE TABLE IF NOT EXISTS "project_rolebook_revision_floor"');
		for (const migration of createResourceSharingMigrations(descriptor)) {
			// Every step is one statement, so any driver's single-statement prepare accepts it. The
			// key guard's and the hierarchy control's permanence-trigger bodies are the only places a
			// `;` is part of a single statement.
			const statement = migration.name.endsWith(":bind")
				? migration.sql.replace(/\nBEGIN\n {2}SELECT [^;]+;\n {2}UPDATE [^;]+;\nEND$/, "")
				: migration.name.endsWith(":key-guard")
					? migration.sql.replace(/\nBEGIN\n {2}SELECT RAISE\(ABORT, '[^';]+'\);\nEND$/, "")
					: /:(permanent|immutable|adoption|rebind)$/.test(migration.name)
						? migration.sql.replace(/\nBEGIN SELECT RAISE\(ABORT, '[^';]+'\); END$/, "")
						: migration.name.endsWith(":delete-cleanup")
							? migration.sql.replace(/FOR EACH ROW BEGIN[\s\S]+END$/, "")
							: migration.sql;
			expect(statement).not.toContain(";");
			if (migration.sql.startsWith("CREATE TABLE")) expect(migration.sql).toEndWith(") STRICT");
		}
	});

	test("names every reviewable step after the descriptor's owner table", () => {
		expect(createResourceSharingMigrations(descriptor).map((step) => step.name)).toEqual([
			"project_rolebook_owner:binding",
			"project_rolebook_owner:tenant-resource-key",
			"project_rolebook_owner:revision",
			"project_rolebook_owner:owner",
			"project_rolebook_owner:owner-index",
			"project_rolebook_owner:member",
			"project_rolebook_owner:member-index",
			"project_rolebook_owner:invitation",
			"project_rolebook_owner:audit",
			"project_rolebook_owner:audit-index",
			"project_rolebook_owner:audit-incarnation-index",
			"project_rolebook_owner:audit-delivery-index",
			"project_rolebook_owner:audit-time-index",
			"project_rolebook_owner:idempotency",
			"project_rolebook_owner:idempotency-created-index",
			"project_rolebook_owner:idempotency-tenant-index",
			"project_rolebook_owner:lifecycle",
			"project_rolebook_owner:import_receipt",
			"project_rolebook_owner:revision_floor",
			"project_rolebook_owner:key-guard",
			"project_rolebook_owner:delete-cleanup",
			// R6: the descriptor's `main`-pinned hierarchy control profile and its immutable binding.
			"hierarchy-control:rolebook_control_tenant_writer_barrier",
			"hierarchy-control:rolebook_control_tenant_writer_barrier:permanent",
			"hierarchy-control:rolebook_control_hierarchy_admission",
			"hierarchy-control:rolebook_control_hierarchy_admission:permanent",
			"hierarchy-control:rolebook_control_hierarchy_admission-issuer:immutable",
			"hierarchy-control:rolebook_control_hierarchy_authority_semantics_v1",
			"hierarchy-control:rolebook_control_hierarchy_authority_semantics_v1:guard",
			"hierarchy-control:rolebook_control_hierarchy_authority_semantics_v1:validate",
			"hierarchy-control:rolebook_control_hierarchy_authority_semantics_v1:release-guard",
			"hierarchy-control:rolebook_control_hierarchy_tenant",
			"hierarchy-control:rolebook_control_hierarchy_link",
			"hierarchy-control:rolebook_control_hierarchy_link:children",
			"hierarchy-control:rolebook_control_hierarchy_link:type",
			"hierarchy-control:rolebook_control_hierarchy_inventory",
			"hierarchy-control:rolebook_control_principal_generation",
			"hierarchy-control:rolebook_control_descriptor_profile",
			"hierarchy-control:rolebook_control_descriptor_profile:permanent",
			"hierarchy-control:rolebook_control_descriptor_profile:immutable",
			"hierarchy-control:rolebook_control_policy_issuer",
			"hierarchy-control:rolebook_control_policy_issuer:permanent",
			"hierarchy-control:rolebook_control_policy_issuer:immutable",
			"hierarchy-control:rolebook_control_admission_bootstrap",
			"hierarchy-control:rolebook_control_admission_bootstrap:permanent",
			"hierarchy-control:rolebook_control_admission_bootstrap:bind",
			"hierarchy-control:rolebook_control_admission_bootstrap:immutable",
			// C1 control-v4: control receipt J (immutable) and verifier progress.
			"hierarchy-control:rolebook_control_control_receipt",
			"hierarchy-control:rolebook_control_control_receipt:guard",
			"hierarchy-control:rolebook_control_control_receipt:validate",
			"hierarchy-control:rolebook_control_control_receipt:release-guard",
			"hierarchy-control:rolebook_control_control_receipt:immutable",
			"hierarchy-control:rolebook_control_hierarchy_verifier_progress",
			"hierarchy-control:rolebook_control_group_graph",
			"hierarchy-control:rolebook_control_group_node",
			"hierarchy-control:rolebook_control_group_edge",
			"hierarchy-control:rolebook_control_group_edge:high",
			"hierarchy-control:rolebook_control_group_repair",
			"hierarchy-control:rolebook_descriptor_hierarchy_binding",
			"hierarchy-control:rolebook_descriptor_hierarchy_binding:permanent",
			"hierarchy-control:rolebook_descriptor_hierarchy_binding:immutable",
			"hierarchy-control:rolebook_control_descriptor_profile:adoption",
			"hierarchy-control:rolebook_control_descriptor_profile:rebind",
			"project_rolebook_owner:hierarchy-control-registry",
			"project_rolebook_owner:hierarchy-control-binding",
		]);
	});

	test("guards the application key with a trigger that only moves may pass", () => {
		const guard = createResourceSharingMigrations(descriptor).find((step) =>
			step.name.endsWith(":key-guard"),
		);
		expect(guard?.sql).toStartWith(
			'CREATE TRIGGER IF NOT EXISTS "project_rolebook_key_guard" BEFORE UPDATE OF "workspace_id", "id" ON "project"',
		);
		for (const table of ["owner", "member", "invitation", "idempotency"]) {
			expect(guard?.sql).toContain(
				`EXISTS (SELECT 1 FROM "project_rolebook_${table}" WHERE tenant_id = OLD."workspace_id" AND resource_id = OLD."id")`,
			);
		}
		expect(guard?.sql).toContain("RAISE(ABORT, 'rolebook sharing:");
	});

	test("generates ordered rollback steps without dropping application-owned migration seams", () => {
		const rollback = createResourceSharingRollbackMigrations(descriptor);
		expect(rollback.map((step) => step.name)).toEqual([
			"project_rolebook_key_guard:drop",
			"project_rolebook_delete_cleanup:drop",
			"project_rolebook_revision_floor:drop",
			"project_rolebook_lifecycle:drop",
			"project_rolebook_idempotency:drop",
			"project_rolebook_invitation:drop",
			"project_rolebook_member:drop",
			"project_rolebook_owner:drop",
			"project_rolebook_import_receipt:drop",
		]);
		expect(rollback[0]).toEqual({
			name: "project_rolebook_key_guard:drop",
			sql: 'DROP TRIGGER IF EXISTS main."project_rolebook_key_guard"',
		});
		expect(rollback[2]?.dataLoss).toContain("repeat that resource's sharing revisions");
		expect(rollback[3]?.dataLoss).toContain("replay protection");
		expect(rollback[4]?.dataLoss).toContain("replay protection");
		const sql = rollback.map((step) => step.sql).join("\n");
		expect(sql).not.toContain("DROP COLUMN");
		expect(sql).not.toContain("DROP INDEX");
		expect(sql).not.toContain('"project_rolebook_audit"');
		expect(
			createResourceSharingRollbackMigrations(descriptor, { dropAudit: true }).at(-1),
		).toMatchObject({
			name: "project_rolebook_audit:drop",
			dataLoss: expect.stringContaining("Audit history"),
		});
	});

	test("requires an explicit unique sharing table prefix for distinct concrete descriptors", () => {
		const invoice = { ...descriptor, table: "invoice", sharingTablePrefix: "invoice_project" };
		expect(sharingTables(descriptor).owner).not.toBe(sharingTables(invoice).owner);
	});

	test("rejects a sharing table prefix that differs from another only by case", () => {
		for (const sharingTablePrefix of ["Project", "PROJECT", "project-x"]) {
			expect(() =>
				createResourceSharingMigrations({ ...descriptor, sharingTablePrefix }),
			).toThrow();
		}
		expect(() => sharingTables({ ...descriptor, sharingTablePrefix: "Project" })).toThrow(
			"sharingTablePrefix must use only lowercase letters, digits, and '_'",
		);
	});

	test("rejects overlong generated identifiers and SQLite's reserved names", () => {
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, sharingTablePrefix: "x".repeat(48) }),
		).toThrow("at most 63 ASCII bytes");
		expect(() => createResourceSharingMigrations({ ...descriptor, table: "a".repeat(64) })).toThrow(
			"at most 63 ASCII bytes",
		);
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, table: "sqlite_master" }),
		).toThrow("not starting with sqlite_");
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, sharingTablePrefix: "sqlite_x" }),
		).toThrow("not starting with sqlite_");
	});

	test("requires one unqualified application table, since SQLite foreign keys cannot cross schemas", () => {
		for (const table of ["main.project", "aux.project", ["main", "project"]]) {
			expect(() =>
				createResourceSharingMigrations({
					...descriptor,
					table,
				} as unknown as SqliteResourceDescriptor),
			).toThrow("The application resource table must be one unqualified SQLite identifier");
		}
	});

	test("rejects a resource type outside the sharing grammar", () => {
		for (const resourceType of [
			"project'; DROP TABLE project; --",
			"project'",
			"project|invoice",
			"project board",
			"project-board",
			"app.project",
			"Project",
			"1project",
			"",
			"p".repeat(129),
			42,
		]) {
			const hostile = { ...descriptor, resourceType } as unknown as SqliteResourceDescriptor;
			expect(() => createResourceSharingMigrations(hostile)).toThrow(
				"resourceType must be a sharing resource type",
			);
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"resourceType must be a sharing resource type",
			);
		}
	});

	test("rejects non-string identifiers that could answer validation and interpolation differently", () => {
		const shifting = (safe: string, hostile: string) => {
			let calls = 0;
			return {
				toString: () => (calls++ === 0 ? safe : hostile),
				[Symbol.toPrimitive]: () => (calls++ === 0 ? safe : hostile),
			};
		};
		const injected = `id") ; DROP TABLE project; --`;
		for (const hostile of [
			{ ...descriptor, tenantColumn: shifting("workspace_id", injected) },
			{ ...descriptor, idColumn: shifting("id", injected) },
			{ ...descriptor, resourceVersionColumn: shifting("version", injected) },
			{ ...descriptor, sharingRevisionColumn: shifting("rolebook_sharing_revision", injected) },
			{ ...descriptor, table: [shifting("project", injected)] },
			{ ...descriptor, sharingTablePrefix: shifting("project", injected) },
		] as unknown as SqliteResourceDescriptor[]) {
			expect(() => createResourceSharingMigrations(hostile)).toThrow("at most 63 ASCII bytes");
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"at most 63 ASCII bytes",
			);
		}
	});

	test("reads each descriptor field once, so the validated value is the one embedded", () => {
		const reads = new Map<string, number>();
		const counted = new Proxy(descriptor, {
			get(target, property, receiver) {
				reads.set(String(property), (reads.get(String(property)) ?? 0) + 1);
				return Reflect.get(target, property, receiver);
			},
		});
		createResourceSharingMigrations(counted);
		for (const field of [
			"resourceType",
			"table",
			"tenantColumn",
			"idColumn",
			"resourceVersionColumn",
			"sharingRevisionColumn",
			"sharingTablePrefix",
		]) {
			expect({ field, reads: reads.get(field) }).toEqual({ field, reads: 1 });
		}
	});

	test("validates every descriptor column, including for rollback", () => {
		for (const hostile of [
			{ ...descriptor, resourceVersionColumn: "version; DROP TABLE project; --" },
			{ ...descriptor, sharingRevisionColumn: "revision'" },
			{ ...descriptor, tenantColumn: "workspace_id|x" },
			{ ...descriptor, idColumn: 'id"' },
			{ ...descriptor, table: "project$" },
		]) {
			expect(() => createResourceSharingMigrations(hostile)).toThrow("at most 63 ASCII bytes");
			expect(() => createResourceSharingRollbackMigrations(hostile)).toThrow(
				"at most 63 ASCII bytes",
			);
		}
	});

	test("reserves the revision and version aliases the adapter reads back", () => {
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, sharingRevisionColumn: REVISION }),
		).toThrow(`${REVISION} is reserved`);
		expect(() =>
			createResourceSharingMigrations({ ...descriptor, resourceVersionColumn: VERSION }),
		).toThrow(`${VERSION} is reserved`);
	});
});

describe("SQLite sharing adapter", () => {
	test("uses an explicit immediate transaction assertion for caller-owned transactions", () => {
		const executor = new RecordingExecutor();
		expect(asImmediateSqliteTransaction(executor)).toBe(
			executor as unknown as ImmediateSqliteTransaction,
		);
	});

	test("initialization checks foreign keys and requires eligibility for both actor and intended owner", async () => {
		// The resource row, no owner yet, no revision floor, the floor insert, the owner insert.
		const executor = new RecordingExecutor([
			result([{}], 1),
			result(),
			result(),
			result([{}]),
			result([{}]),
		]);
		const fenceCalls: ResourceRef[][] = [];
		const adapter = createSqliteSharingAdapter({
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
		expect(executor.transactions).toEqual([IMMEDIATE]);
		expect(executor.pragmas).toEqual(["connection settings"]);
		// R6: ensureB (insert, read) then the A-absent probe, before the first sharing statement.
		expect(executor.barrier).toEqual(["INSERT", "SELECT", "SELECT"]);
		expect(executor.queries[0]?.sql).toBe(
			'SELECT 1 FROM "main"."project" WHERE "workspace_id" = ? AND "id" = ?',
		);
		expect(executor.queries[1]?.sql).toBe(
			'SELECT subject_type, subject_id, incarnation_id FROM "main"."project_rolebook_owner" WHERE tenant_id = ? AND resource_id = ?',
		);
		const audit = executor.queries.find((query) =>
			query.sql.includes('INSERT INTO "main"."project_rolebook_audit"'),
		);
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
			Date.parse("2026-01-01T00:00:00.000Z"),
			"resource.initialized",
			expect.stringMatching(/^[0-9a-f-]{36}$/),
			null,
			null,
		]);
		// The owner row and its first event carry the same new incarnation identifier.
		const owner = executor.queries.find((query) =>
			query.sql.includes('INSERT INTO "main"."project_rolebook_owner"'),
		);
		expect(owner?.values?.at(-1)).toBe(audit.values.at(-3));
	});

	test.each([
		["actor", initializationInput({ actor: { type: "user", id: "ineligible" } })],
		["owner", initializationInput({ owner: { type: "user", id: "ineligible" } })],
	])("initialization rejects an ineligible %s", async (_kind, input) => {
		const executor = new RecordingExecutor([result([{}], 1)]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async ({ subjects }) =>
				!subjects.some((subject) => subject.id === "ineligible"),
		});
		await expect(adapter.initializeResource(input)).resolves.toBe("identity_ineligible");
		expect(executor.queries.some((query) => query.sql.includes("INSERT INTO"))).toBe(false);
	});

	test("initialization is idempotent only for the exact existing owner", async () => {
		const exactRetry = new RecordingExecutor([
			result([{}], 1),
			result([{ subject_type: "user", subject_id: "owner" }]),
		]);
		const exactAdapter = createSqliteSharingAdapter({
			executor: exactRetry,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(exactAdapter.initializeResource(initializationInput())).resolves.toBe(
			"already_initialized",
		);

		const differentOwner = new RecordingExecutor([
			result([{}], 1),
			result([{ subject_type: "user", subject_id: "someone-else" }]),
		]);
		const mismatchAdapter = createSqliteSharingAdapter({
			executor: differentOwner,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(mismatchAdapter.initializeResource(initializationInput())).resolves.toBe(
			"owner_mismatch",
		);
		for (const executor of [exactRetry, differentOwner]) {
			expect(executor.queries.some((query) => query.sql.includes("INSERT INTO"))).toBe(false);
		}

		// A concurrent initializer may insert between the read and the insert of a caller-owned
		// transaction that did not take the write lock first; the conflict is then reported by owner.
		// (The resource row, no owner, no floor, the floor insert, the owner insert that lost, the
		// owner that won.)
		const raced = new RecordingExecutor([
			result([{}], 1),
			result(),
			result(),
			result([{}]),
			result([], 0),
			result([{ subject_type: "user", subject_id: "owner" }]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: raced,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).initializeResource(initializationInput()),
		).resolves.toBe("already_initialized");
	});

	test("initialization reports a missing application resource before any fence", async () => {
		const executor = new RecordingExecutor([result([], 0)]);
		let fenced = false;
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => {
				fenced = true;
				return true;
			},
		});
		await expect(adapter.initializeResource(initializationInput())).resolves.toBe("not_found");
		expect(fenced).toBe(false);
	});

	test("refuses every write when the connection does not enforce foreign keys", async () => {
		for (const disabled of [
			{ foreign_keys: 0 },
			{ foreign_keys: "0" },
			{ foreign_keys: null },
			NO_ROW,
		] as const) {
			const executor = new RecordingExecutor([], disabled);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(adapter.applyMutation(grantRequest())).rejects.toBeInstanceOf(
				SqliteForeignKeysDisabledError,
			);
			await expect(adapter.initializeResource(initializationInput())).rejects.toMatchObject({
				code: "SQLITE_FOREIGN_KEYS_DISABLED",
			});
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "workspace-a",
						resourceId: "project-a",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						actor: { type: "user", id: "owner" },
						requiredEligibleSubjects: [],
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						occurredAt: new Date("2026-01-01T00:00:00.000Z"),
						deleteResource: async () => "applied",
					}),
				),
			).rejects.toBeInstanceOf(SqliteForeignKeysDisabledError);
			expect(executor.queries).toEqual([]);
		}
		// bigint and string results from safe-integer drivers count as enabled.
		for (const enabled of [1n, "1"]) {
			const executor = new RecordingExecutor(
				[result([{}], 1), result(), result(), result([{}]), result([{}])],
				{ foreign_keys: enabled },
			);
			await expect(
				createSqliteSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				}).initializeResource(initializationInput()),
			).resolves.toBe("applied");
		}
	});

	test("refuses every write on a file database that is not in WAL mode", async () => {
		for (const settings of [
			{ journal_mode: "delete" },
			{ journal_mode: "truncate" },
			{ journal_mode: "memory", main_file: "/data/app.db" },
			{ journal_mode: null, main_file: null },
		]) {
			const executor = new RecordingExecutor([], settings);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(adapter.applyMutation(grantRequest())).rejects.toBeInstanceOf(
				SqliteJournalModeError,
			);
			await expect(adapter.initializeResource(initializationInput())).rejects.toMatchObject({
				code: "SQLITE_JOURNAL_MODE_UNSUPPORTED",
			});
			expect(executor.queries).toEqual([]);
		}
		// WAL in any case, or an in-memory or temporary database, is accepted.
		for (const settings of [
			{ journal_mode: "WAL" },
			{ journal_mode: "memory", main_file: "" },
			{ journal_mode: "delete", main_file: "" },
		]) {
			const executor = new RecordingExecutor(
				[result([{}], 1), result(), result(), result([{}]), result([{}])],
				settings,
			);
			await expect(
				createSqliteSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				}).initializeResource(initializationInput()),
			).resolves.toBe("applied");
		}
	});

	test("rejects transaction-control statements on a managed transaction", async () => {
		const executor = new RecordingExecutor();
		for (const sql of [
			"COMMIT",
			"  commit transaction",
			"END",
			"ROLLBACK",
			"-- sneaky\nCOMMIT",
			"/* sneaky */ BEGIN IMMEDIATE",
			"SAVEPOINT s",
			"release s",
			// Empty statements before the keyword are skipped too.
			"; COMMIT",
			";\n-- c\nCOMMIT",
			" ;; /* x */ ;END",
		]) {
			await expect(
				withImmediateRetry(executor, (transaction) => transaction.query(sql)),
			).rejects.toThrow(
				"Transaction-control statements cannot run inside a managed SQLite transaction",
			);
		}
		await expect(
			withImmediateRetry(executor, (transaction) =>
				transaction.query("SELECT 'COMMIT' AS ending, 1 AS committed"),
			),
		).resolves.toMatchObject({ rowCount: 1 });
		expect(executor.queries.map((query) => query.sql)).toEqual([
			"SELECT 'COMMIT' AS ending, 1 AS committed",
		]);
	});

	test("checks leading whitespace for transaction control in linear time", async () => {
		const executor = new RecordingExecutor();
		const padded = [
			`${" ".repeat(64)}SELECT 1`,
			`${"\n".repeat(64)}SELECT 1`,
			`${" \n\t".repeat(4_000)}SELECT 1`,
			`${"; ".repeat(2_000)}SELECT 1`,
		];
		const started = performance.now();
		for (const sql of padded) {
			await expect(
				withImmediateRetry(executor, (transaction) => transaction.query(sql)),
			).resolves.toBeDefined();
		}
		expect(executor.queries.map((query) => query.sql)).toEqual(padded);
		// The old pattern backtracked exponentially: about 1 s per query at 28 leading spaces.
		expect(performance.now() - started).toBeLessThan(250);
		await expect(
			withImmediateRetry(executor, (transaction) =>
				transaction.query(`${" ".repeat(10_000)}COMMIT`),
			),
		).rejects.toThrow(
			"Transaction-control statements cannot run inside a managed SQLite transaction",
		);
	}, 10_000);

	test("rejects a resource move that does not declare a new resource version", async () => {
		const executor = new RecordingExecutor();
		const adapter = createSqliteSharingAdapter({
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
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		// The unchecked assertion brands the type only; it cannot register rollback-only state.
		const unregistered = asImmediateSqliteTransaction(executor);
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

	test("uses an immediate transaction, idempotency record, tenant-scoped read, and revision CAS", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result(),
			result([{}]),
			result([{ sharing_revision: "5" }]),
			result([{}]),
			result([{}]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		const applied = await adapter.applyMutation(grantRequest());
		expect(applied).toEqual({ status: "applied", sharingRevision: "5" });
		expect(executor.transactions).toEqual([IMMEDIATE]);
		expect(executor.pragmas).toEqual(["connection settings"]);
		expect(executor.queries[0]?.sql).toContain("idempotency_fingerprint");
		expect(executor.queries[1]?.sql).toBe(
			`SELECT ${WHOLE_ROW}, ${VERSION_SELECT}, CAST("rolebook_sharing_revision" AS TEXT) AS "${REVISION}" FROM "main"."project" WHERE "workspace_id" = ? AND "id" = ? LIMIT 1`,
		);
		const floor =
			'(SELECT revision_floor.sharing_revision FROM "main"."project_rolebook_revision_floor" AS revision_floor WHERE revision_floor.tenant_id = ? AND revision_floor.resource_id = ?)';
		expect(executor.queries[4]?.sql).toBe(
			`UPDATE "main"."project" SET "rolebook_sharing_revision" = MAX("rolebook_sharing_revision" + 1, COALESCE(${floor} + 1, 0))
WHERE "workspace_id" = ? AND "id" = ? AND CAST("rolebook_sharing_revision" AS TEXT) = ?
  AND "rolebook_sharing_revision" < 9223372036854775807 AND COALESCE(${floor}, 0) < 9223372036854775807
  AND EXISTS (SELECT 1 FROM "main"."project_rolebook_owner" WHERE tenant_id = ? AND resource_id = ?)
RETURNING CAST("rolebook_sharing_revision" AS TEXT) AS sharing_revision`,
		);
		/* oxlint-disable unicorn/no-useless-spread -- one spread per line of bound values in the statement */
		expect(executor.queries[4]?.values).toEqual([
			...["workspace-a", "project-a", "workspace-a", "project-a", "4"],
			...["workspace-a", "project-a", "workspace-a", "project-a"],
		]);
		/* oxlint-enable unicorn/no-useless-spread */
		// The floor rises to the new revision before the idempotency record and audit event.
		expect(executor.queries[5]?.sql).toContain(
			'INSERT INTO "main"."project_rolebook_revision_floor"',
		);
		expect(executor.queries[5]?.values).toEqual(["workspace-a", "project-a", "5"]);
		expect(executor.queries[6]?.values).toEqual([
			"workspace-a",
			"project-a",
			"mutation-a",
			"fingerprint-a",
			"5",
			null,
			// created_at: the process clock, since this adapter has no injected clock.
			expect.any(Number),
		]);
		for (const query of executor.queries) {
			expect(query.sql).not.toContain("'project-a'");
			expect(query.sql).not.toContain("$1");
		}
	});

	test("compares an INTEGER resource version by its exact text, and any other value as before", async () => {
		// The driver rounds 2^53 + 1 to 2^53; only the alias carries the stored value.
		const integer = { version: 9007199254740992, [VERSION]: "9007199254740993", [REVISION]: "4" };
		for (const [row, expectedResourceVersion, expected] of [
			[integer, "9007199254740992", { status: "conflict" }],
			[integer, "9007199254740993", { status: "applied", sharingRevision: "5" }],
			// The alias is NULL for TEXT and REAL versions, which read from the column itself.
			[{ version: "v1", [VERSION]: null, [REVISION]: "4" }, "v1", { status: "applied" }],
			[{ version: 1.5, [VERSION]: null, [REVISION]: "4" }, "1.5", { status: "applied" }],
		] as const) {
			const executor = new RecordingExecutor([
				result(),
				result([row]),
				result(),
				result([{}]),
				result([{ sharing_revision: "5" }]),
			]);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(
				adapter.applyMutation({ ...grantRequest(), expectedResourceVersion }),
			).resolves.toMatchObject(expected);
		}
	});

	test("reports a stale resource version or revision as a conflict and a missing row as not found", async () => {
		for (const [row, expected] of [
			[{ version: "v0", [REVISION]: "4" }, { status: "conflict" }],
			[{ version: "v1", [REVISION]: "3" }, { status: "conflict" }],
			[undefined, { status: "not_found" }],
		] as const) {
			const executor = new RecordingExecutor([result(), result(row ? [row] : [])]);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			await expect(adapter.applyMutation(grantRequest())).resolves.toEqual(expected);
			expect(executor.queries).toHaveLength(2);
		}
	});

	test("reports a malformed stored revision as a conflict even when it equals the expected text", async () => {
		for (const revision of ["04", "-1", "1.0", ""]) {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", [REVISION]: revision }]),
			]);
			await expect(
				createSqliteSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				}).applyMutation({ ...grantRequest(), expectedSharingRevision: revision }),
			).resolves.toEqual({ status: "conflict" });
			expect(executor.queries).toHaveLength(2);
		}
	});

	test("reports a lost revision compare-and-increment as a conflict without idempotency or audit", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result(),
			result([{}]),
			result([]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(adapter.applyMutation(grantRequest())).resolves.toEqual({ status: "conflict" });
		expect(executor.queries).toHaveLength(5);
	});

	test("readMutationIdempotency reports missing, matching, and conflicting keys", async () => {
		const request = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			idempotencyKey: "mutation-a",
			idempotencyFingerprint: "fingerprint-a",
		} as const;
		const missing = new RecordingExecutor([result()]);
		await expect(
			createSqliteSharingAdapter({
				executor: missing,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).readMutationIdempotency(request),
		).resolves.toEqual({ status: "missing" });
		expect(missing.queries[0]?.sql).toContain(
			"CAST(resulting_sharing_revision AS TEXT) AS resulting_sharing_revision",
		);

		const matching = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "fingerprint-a" }]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: matching,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).readMutationIdempotency(request),
		).resolves.toEqual({ status: "already_applied", sharingRevision: "5" });

		const mismatch = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "different" }]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: mismatch,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).readMutationIdempotency(request),
		).resolves.toEqual({ status: "conflict" });
	});

	test("rejects a reused idempotency key with a different logical-command fingerprint", async () => {
		const executor = new RecordingExecutor([
			result([{ resulting_sharing_revision: "5", idempotency_fingerprint: "different" }]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(adapter.applyMutation(grantRequest())).resolves.toEqual({ status: "conflict" });
		expect(executor.transactions).toEqual([IMMEDIATE]);
	});

	test("treats a transfer to the current owner as already applied", async () => {
		const executor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result([{ subject_type: "user", subject_id: "owner" }]),
		]);
		const adapter = createSqliteSharingAdapter({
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
		expect(
			executor.queries.some((query) =>
				query.sql.includes('INSERT INTO "main"."project_rolebook_idempotency"'),
			),
		).toBe(true);
		expect(
			executor.queries.some((query) =>
				query.sql.includes('SET "rolebook_sharing_revision" = "rolebook_sharing_revision" + 1'),
			),
		).toBe(false);
		expect(
			executor.queries.some((query) =>
				query.sql.includes('INSERT INTO "main"."project_rolebook_audit"'),
			),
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
				result([{ version: "v1", [REVISION]: "4" }]),
				result([{ subject_type: "user", subject_id: "owner" }]),
			]);
			const adapter = createSqliteSharingAdapter({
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
				query.sql.includes('INSERT INTO "main"."project_rolebook_idempotency"'),
			);
			expect(insert?.values?.[5]).toBe(stored);
		}
	});

	test("distinguishes duplicate member grants from grants to the owner before revision or audit writes", async () => {
		const ownerExecutor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result([{}]),
		]);
		const ownerAdapter = createSqliteSharingAdapter({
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

		const memberExecutor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result(),
			result([], 0),
		]);
		const memberAdapter = createSqliteSharingAdapter({
			executor: memberExecutor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(memberAdapter.applyMutation(grantRequest())).resolves.toEqual({
			status: "invalid",
			reason: "member_exists",
		});
		expect(memberExecutor.queries).toHaveLength(4);
		// A conflict replaces only an expired row, so a live one returns no row.
		expect(memberExecutor.queries[3]?.sql).toContain(
			"WHERE membership.expires_at IS NOT NULL AND membership.expires_at <= ?",
		);
	});

	test("compares invitation expiry with the database clock unless a clock is injected", async () => {
		const consume = {
			...grantRequest(),
			mutation: {
				kind: "consumeInvitation",
				invitationId: "invitation-a",
				tokenDigest: "digest-a",
				recipient: { type: "subject", subject: { type: "user", id: "member" } },
				subject: { type: "user", id: "member" },
				consumedAt: new Date("2026-01-01T00:00:00.000Z"),
			},
		} as const satisfies ApplyMutationRequest;
		const databaseClock = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result([]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: databaseClock,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation(consume),
		).resolves.toEqual({ status: "invalid", reason: "invitation_unavailable" });
		const update = databaseClock.queries[2];
		expect(update?.sql).toContain(
			"AND expires_at > COALESCE(?, CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER))",
		);
		expect(update?.sql).toContain("RETURNING role");
		expect(update?.values?.[8]).toBeNull();

		const injected = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result([]),
		]);
		await createSqliteSharingAdapter({
			executor: injected,
			resource: descriptor,
			clock: { now: () => new Date("2030-01-01T00:00:00.000Z") },
			lockEligibleSubjects: async () => true,
		}).applyMutation(consume);
		expect(injected.queries[2]?.values?.[8]).toBe(Date.parse("2030-01-01T00:00:00.000Z"));
	});

	test("candidate scans are tenant-scoped, BINARY-ordered, and filter unrepresentable IDs", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "p2" }, { resource_id: "p3" }]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		const page = await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: false,
			resourceIds: ["p9"],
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
		const sql = executor.queries[0]?.sql ?? "";
		expect(sql).toContain(
			`FROM "main"."project_rolebook_owner" AS ownership WHERE tenant_id = ? AND (ownership.subject_type, ownership.subject_id) IN (SELECT json_extract(principal.value, '$[0]'), json_extract(principal.value, '$[1]') FROM json_each(?) AS principal)`,
		);
		expect(sql).toContain(
			`FROM "main"."project_rolebook_member" AS membership WHERE tenant_id = ? AND (membership.subject_type, membership.subject_id) IN (SELECT json_extract(principal.value, '$[0]'), json_extract(principal.value, '$[1]') FROM json_each(?) AS principal)`,
		);
		expect(sql).not.toContain("subject_type = ?");
		expect(sql).toContain('"id" IN (SELECT value FROM json_each(?))');
		expect(sql).toContain("resource_id > ? COLLATE BINARY");
		expect(sql).toContain("ORDER BY resource_id COLLATE BINARY ASC LIMIT ?");
		expect(sql).toContain("typeof(resource_id) = 'text'");
		expect(executor.queries[0]?.values).toEqual([
			"workspace-a",
			'[["user","member"]]',
			"workspace-a",
			'[["user","member"]]',
			"workspace-a",
			'["p9"]',
			"",
			3,
		]);
		expect(sql).not.toContain("membership.expires_at");
		expect(sql).not.toContain("membership.role IN");
	});

	test("scans every tenant resource from the application table when assignments may grant access", async () => {
		const executor = new RecordingExecutor([result([{ resource_id: "p1" }])]);
		const adapter = createSqliteSharingAdapter({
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
				cursor: "p0",
				limit: 2,
			}),
		).resolves.toEqual({ candidates: [{ resourceId: "p1", cursor: "p1" }], exhausted: true });
		expect(executor.queries[0]?.sql).toContain(
			'SELECT "id" AS resource_id FROM "main"."project" AS candidate WHERE "workspace_id" = ?',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "p0", 3]);
	});

	test("passes memberRoles as one JSON array", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "p2" }, { resource_id: "p3" }]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "member" }],
			includeAllTenantResources: false,
			resourceIds: ["p9"],
			memberRoles: ["editor"],
			limit: 2,
		});
		expect(executor.queries[0]?.values?.[4]).toBe('["editor"]');
		expect(executor.queries[0]?.sql).toContain(
			" AND membership.role IN (SELECT value FROM json_each(?))",
		);
	});

	test("keeps only owned tenant rows on the tenant-wide path", async () => {
		const executor = new RecordingExecutor([result([{ resource_id: "p1" }])]);
		const adapter = createSqliteSharingAdapter({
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
			'EXISTS (SELECT 1 FROM "main"."project_rolebook_owner" AS ownership WHERE ownership.tenant_id = candidate."workspace_id" AND ownership.resource_id = candidate."id")',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "", 3]);
	});

	test("rejects malformed memberRoles before any query", async () => {
		const malformed = ["editor", [""], [42], Array<string>(257).fill("x")];
		for (const memberRoles of malformed) {
			const executor = new RecordingExecutor([]);
			const adapter = createSqliteSharingAdapter({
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

	test("rejects malformed executor candidate IDs instead of issuing unusable cursors", async () => {
		for (const includeAllTenantResources of [true, false]) {
			for (const resourceId of ["", "x".repeat(MAX_OPAQUE_ID_LENGTH + 1), "😀".repeat(65), 42]) {
				const executor = new RecordingExecutor([result([{ resource_id: resourceId }])]);
				const adapter = createSqliteSharingAdapter({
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
				).rejects.toThrow("SQLite candidate resource ID cannot be issued as a cursor");
				expect(executor.queries).toHaveLength(1);
			}
		}
	});

	test("rejects an invalid executor lookahead instead of claiming a valid page continues", async () => {
		const executor = new RecordingExecutor([
			result([{ resource_id: "p1" }, { resource_id: "x".repeat(MAX_OPAQUE_ID_LENGTH + 1) }]),
		]);
		const adapter = createSqliteSharingAdapter({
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
		).rejects.toThrow("SQLite candidate resource ID cannot be issued as a cursor");
	});

	test("hydrates a candidate batch in one deferred transaction instead of one read per resource", async () => {
		const ownerRow = (resourceId: string) => ({
			resource_id: resourceId,
			subject_type: "user",
			subject_id: "owner",
			created_at: Date.parse("2026-01-01T00:00:00.000Z"),
			created_by_type: "user",
			created_by_id: "owner",
		});
		const executor = new RecordingExecutor([
			result([
				{ id: "p1", version: "v1", [REVISION]: "1" },
				{ id: "p2", version: "v2", [REVISION]: "2" },
				{ id: "p3", version: "v3", [REVISION]: "3" },
			]),
			result([ownerRow("p1"), ownerRow("p2"), ownerRow("p3")]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "member",
					role: "viewer",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
				// An undecodable membership excludes its resource rather than hiding one grant.
				{ resource_id: "p3", subject_type: "user", subject_id: "broken" },
			]),
		]);
		const adapter = createSqliteSharingAdapter({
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
			resourceIds: ["p1", "p2", "p3", "p1"],
			requiredEligibleSubjects: [{ type: "user", id: "member" }],
		});
		expect(snapshots.map(({ resourceId }) => resourceId)).toEqual(["p1", "p2"]);
		expect(snapshots[0]?.memberships.map(({ subject }) => subject.id)).toEqual(["member"]);
		expect(snapshots[0]?.ownership.createdAt).toEqual(new Date("2026-01-01T00:00:00.000Z"));
		expect(executor.transactions).toEqual([DEFERRED]);
		expect(executor.pragmas).toEqual([]);
		expect(executor.queries).toHaveLength(3);
		expect(executor.queries[0]?.sql).toContain('"id" IN (SELECT value FROM json_each(?))');
		expect(executor.queries[0]?.values).toEqual(["workspace-a", '["p1","p2","p3"]']);
		expect(executor.queries[1]?.sql).toContain('"project_rolebook_owner"');
		expect(executor.queries[2]?.sql).toContain('"project_rolebook_member"');
	});

	test("excludes a resource with duplicate owners and fails a batch closed on an unscoped row", async () => {
		const ownerRow = (resourceId: unknown, id = "owner") => ({
			resource_id: resourceId,
			subject_type: "user",
			subject_id: id,
			created_at: Date.parse("2026-01-01T00:00:00.000Z"),
			created_by_type: "user",
			created_by_id: "owner",
		});
		const resources = result([
			{ id: "p1", version: "v1", [REVISION]: "1" },
			{ id: "p2", version: "v2", [REVISION]: "2" },
		]);
		const batch = (rows: readonly SqlResult<SqlRow>[]) =>
			createSqliteSharingAdapter({
				executor: new RecordingExecutor(rows),
				resource: {
					...descriptor,
					resourceFromRow: (row) =>
						trustedResource({ type: "project", id: String(row.id) }, [], { visibility: "private" }),
				},
				lockEligibleSubjects: async () => true,
			}).readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["p1", "p2"],
				requiredEligibleSubjects: [],
			});
		const ids = async (rows: readonly SqlResult<SqlRow>[]) =>
			(await batch(rows)).map(({ resourceId }) => resourceId);
		expect(await ids([resources, result([ownerRow("p1"), ownerRow("p2")]), result()])).toEqual([
			"p1",
			"p2",
		]);
		// Two owners, or an undecodable owner, make only that resource absent.
		expect(
			await ids([
				resources,
				result([ownerRow("p1"), ownerRow("p1", "other"), ownerRow("p1"), ownerRow("p2")]),
				result(),
			]),
		).toEqual(["p2"]);
		expect(
			await ids([
				resources,
				result([{ resource_id: "p1", subject_type: "user" }, ownerRow("p1"), ownerRow("p2")]),
				result(),
			]),
		).toEqual(["p2"]);
		// A row that cannot be scoped to one resource fails the whole batch.
		expect(
			await ids([resources, result([ownerRow("p1"), ownerRow(null), ownerRow("p2")]), result()]),
		).toEqual([]);
		expect(
			await ids([
				resources,
				result([ownerRow("p1"), ownerRow("p2")]),
				result([{ ...ownerRow(Number.NaN), role: "viewer" }]),
			]),
		).toEqual([]);
	});

	test("reads a scalar snapshot, transfer, and idempotency replay only from well-formed rows", async () => {
		const ownerRow = {
			subject_type: "user",
			subject_id: "owner",
			created_at: Date.parse("2026-01-01T00:00:00.000Z"),
			created_by_type: "user",
			created_by_id: "owner",
		};
		await expect(
			createSqliteSharingAdapter({
				executor: new RecordingExecutor([
					result([
						{ workspace_id: "workspace-a", id: "project-a", version: "v1", [REVISION]: "1" },
					]),
					result([ownerRow, { ...ownerRow, subject_id: "other" }]),
					result(),
				]),
				resource: {
					...descriptor,
					resourceFromRow: () =>
						trustedResource({ type: "project", id: "project-a" }, [], { visibility: "private" }),
				},
				lockEligibleSubjects: async () => true,
			}).readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [],
			}),
		).resolves.toBeUndefined();

		const transfer = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
			result([ownerRow, { ...ownerRow, subject_id: "other" }]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: transfer,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation({
				...grantRequest(),
				mutation: { kind: "transferOwnership", to: { type: "user", id: "member" } },
			}),
		).resolves.toEqual({ status: "not_found" });
		expect(
			transfer.queries.some((query) =>
				query.sql.includes('UPDATE "main"."project_rolebook_owner"'),
			),
		).toBe(false);

		for (const revision of ["05", "-1", "", "1.5"]) {
			await expect(
				createSqliteSharingAdapter({
					executor: new RecordingExecutor([
						result([
							{ resulting_sharing_revision: revision, idempotency_fingerprint: "fingerprint-a" },
						]),
					]),
					resource: descriptor,
					lockEligibleSubjects: async () => true,
				}).readMutationIdempotency({
					tenantId: "workspace-a",
					resourceId: "project-a",
					idempotencyKey: "mutation-a",
					idempotencyFingerprint: "fingerprint-a",
				}),
			).resolves.toEqual({ status: "conflict" });
		}
	});

	test("projects a batch membership query by exact subject type and ID", async () => {
		const executor = new RecordingExecutor([
			result([{ id: "p1", version: "v1", [REVISION]: "1" }]),
			result([
				{
					resource_id: "p1",
					subject_type: "user",
					subject_id: "owner",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: {
				...descriptor,
				resourceFromRow: (row) =>
					trustedResource({ type: "project", id: String(row.id) }, [], { visibility: "private" }),
			},
			lockEligibleSubjects: async () => true,
		});
		await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["p1"],
			requiredEligibleSubjects: [{ type: "user", id: "member" }],
			requestingPrincipals: [{ type: "user", id: "member" }],
		});
		expect(executor.queries[2]?.sql).toContain(
			`AND (membership.subject_type, membership.subject_id) IN (SELECT json_extract(principal.value, '$[0]'), json_extract(principal.value, '$[1]') FROM json_each(?) AS principal)`,
		);
		expect(executor.queries[2]?.values).toEqual([
			"workspace-a",
			'["p1"]',
			expect.any(Number),
			'[["user","member"]]',
		]);
	});

	test("returns no snapshots when the batch identity fence is stale", async () => {
		const executor = new RecordingExecutor();
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => false,
		});
		await expect(
			adapter.readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: ["p1"],
				requiredEligibleSubjects: [{ type: "user", id: "member" }],
			}),
		).resolves.toEqual([]);
		await expect(
			adapter.readAccessBatch({
				tenantId: "workspace-a",
				resourceIds: [],
				requiredEligibleSubjects: [],
			}),
		).resolves.toEqual([]);
		expect(executor.queries).toEqual([]);
	});

	test("projects a scalar membership query with bound subject parameters", async () => {
		const executor = new RecordingExecutor([
			result([{ workspace_id: "workspace-a", id: "project-a", version: "v1", [REVISION]: "1" }]),
			result([
				{
					subject_type: "user",
					subject_id: "owner",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "member",
					role: "viewer",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createSqliteSharingAdapter({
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
			`AND (membership.subject_type, membership.subject_id) IN (SELECT json_extract(principal.value, '$[0]'), json_extract(principal.value, '$[1]') FROM json_each(?) AS principal)`,
		);
		expect(executor.queries[2]?.values).toEqual([
			"workspace-a",
			"project-a",
			expect.any(Number),
			'[["user","member"]]',
		]);
	});

	test("fails a scalar read closed on a stale fence, a foreign row, a bad revision, or a broken membership", async () => {
		const ownerRow = {
			subject_type: "user",
			subject_id: "owner",
			created_at: Date.parse("2026-01-01T00:00:00.000Z"),
			created_by_type: "user",
			created_by_id: "owner",
		};
		const read = async (
			rows: readonly SqlResult<SqlRow>[],
			options: { fence?: boolean; id?: string } = {},
		) =>
			createSqliteSharingAdapter({
				executor: new RecordingExecutor(rows),
				resource: {
					...descriptor,
					resourceFromRow: () =>
						trustedResource({ type: "project", id: options.id ?? "project-a" }, [], {}),
				},
				lockEligibleSubjects: async () => options.fence ?? true,
			}).readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [],
			});
		const resource = { id: "project-a", version: "v1", [REVISION]: "1" };
		await expect(read([], { fence: false })).resolves.toBeUndefined();
		await expect(read([result([resource]), result([]), result([])])).resolves.toBeUndefined();
		await expect(
			read([result([resource]), result([ownerRow]), result([])], { id: "project-b" }),
		).resolves.toBeUndefined();
		await expect(
			read([result([{ ...resource, [REVISION]: "01" }]), result([ownerRow]), result([])]),
		).resolves.toBeUndefined();
		await expect(
			read([result([resource]), result([ownerRow]), result([{ subject_type: "user" }])]),
		).resolves.toBeUndefined();
		await expect(read([result([resource]), result([ownerRow]), result([])])).resolves.toMatchObject(
			{ sharingRevision: "1", memberships: [] },
		);
	});

	test("rejects invalid membership projections before opening a transaction", async () => {
		const executor = new RecordingExecutor();
		const adapter = createSqliteSharingAdapter({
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
		const adapter = createSqliteSharingAdapter({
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
		const adapter = createSqliteSharingAdapter({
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

	test("reports malformed cursors as the core InvalidCursorError", () => {
		const error = new InvalidSqliteCursorError();
		expect(error).toBeInstanceOf(InvalidCursorError);
		expect(error).toBeInstanceOf(RangeError);
		expect(error).toMatchObject({ name: "InvalidSqliteCursorError", code: "INVALID_CURSOR" });
		expect(error.message).toBe("cursor must be a non-empty opaque ID of at most 128 characters");
	});

	test("rejects malformed text cursors before issuing a query", async () => {
		const executor = new RecordingExecutor();
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		for (const cursor of ["", "a".repeat(129), "😀".repeat(65), 42 as unknown as string]) {
			await expect(
				adapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources: false,
					resourceIds: [],
					cursor,
					limit: 2,
				}),
			).rejects.toBeInstanceOf(InvalidSqliteCursorError);
		}
		expect(executor.queries).toEqual([]);
	});

	test("rejects fence tables qualified by more than one schema", () => {
		expect(() =>
			createSqliteMembershipEligibilityFence({
				table: ["main", "auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		).toThrow("SQL identifiers must be a table optionally qualified by one schema");
	});

	test("checks authoritative membership rows inside the mutation transaction", async () => {
		const membership = (subject_id: string) => ({ tenant_id: "workspace-a", subject_id });
		const executor = new RecordingExecutor([
			result([membership("admin")]),
			result([membership("member")]),
		]);
		const fence = createSqliteMembershipEligibilityFence({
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
		expect(executor.queries[0]?.sql).toBe(
			'SELECT CAST("organization_id" AS TEXT) AS tenant_id, CAST("user_id" AS TEXT) AS subject_id FROM "auth"."member"\nWHERE "organization_id" = ? AND "user_id" = ?',
		);
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "admin"]);
		await expect(
			fence({ executor, tenantId: "workspace-a", subjects: [{ type: "service", id: "admin" }] }),
		).resolves.toBe(false);
		// A removed row, another spelling the column's collation matched (NOCASE, or an INTEGER
		// affinity), another tenant, a duplicate row, and a non-string value each fail closed.
		for (const rows of [
			[],
			[membership("Admin")],
			[{ tenant_id: "Workspace-A", subject_id: "admin" }],
			[membership("admin"), membership("admin")],
			[{ tenant_id: "workspace-a", subject_id: 7 }],
			[{}],
		]) {
			await expect(
				fence({
					executor: new RecordingExecutor([result(rows)]),
					tenantId: "workspace-a",
					subjects: [{ type: "user", id: "admin" }],
				}),
			).resolves.toBe(false);
		}
	});

	test("reads current email and verification rows for database-local recipient checks", async () => {
		const descriptorFields = {
			membershipTable: "member",
			membershipTenantColumn: "organization_id",
			membershipSubjectIdColumn: "user_id",
			userTable: "user",
			userIdColumn: "id",
			userEmailColumn: "email",
			userEmailVerifiedColumn: "email_verified",
		} as const;
		const verification = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			invitationId: "invitation-a",
			tokenDigest: "digest-a",
			recipient: { type: "email", email: "member@example.test" },
			subject: { type: "user", id: "member" },
		} as const;
		const recipientRow = {
			tenant_id: "workspace-a",
			subject_id: "member",
			identity_id: "member",
			email: "member@example.test",
			expected_email: "member@example.test",
		};
		const executor = new RecordingExecutor([result([recipientRow])]);
		await expect(
			createSqliteEmailInvitationRecipientFence(descriptorFields)({ executor, verification }),
		).resolves.toBe(true);
		expect(executor.queries[0]?.sql).toContain('JOIN "user" AS identity');
		expect(executor.queries[0]?.sql).toContain('identity."email_verified" = 1');
		// The requested address is normalized once by the database, in a CTE bound first.
		expect(executor.queries[0]?.sql).toStartWith(
			"WITH requested AS (SELECT lower(trim(?)) AS email)",
		);
		expect(executor.queries[0]?.sql).toContain('lower(trim(identity."email")) = requested.email');
		expect(executor.queries[0]?.values).toEqual(["member@example.test", "workspace-a", "member"]);
		// The membership, the joined user row, and the normalized address must each be exactly the
		// requested one, as strings; a row the database matched under another spelling is refused.
		for (const row of [
			{ ...recipientRow, subject_id: "Member" },
			{ ...recipientRow, tenant_id: "Workspace-A" },
			{ ...recipientRow, identity_id: "MEMBER" },
			{ ...recipientRow, email: "Member@example.test" },
			{ ...recipientRow, expected_email: null },
			{ ...recipientRow, email: 7, expected_email: 7 },
		]) {
			await expect(
				createSqliteEmailInvitationRecipientFence(descriptorFields)({
					executor: new RecordingExecutor([result([row])]),
					verification,
				}),
			).resolves.toBe(false);
		}

		const exact = new RecordingExecutor([result([], 0)]);
		await expect(
			createSqliteEmailInvitationRecipientFence({
				...descriptorFields,
				emailNormalization: "exact",
			})({ executor: exact, verification }),
		).resolves.toBe(false);
		expect(exact.queries[0]?.sql).toStartWith("WITH requested AS (SELECT ? AS email)");
		expect(exact.queries[0]?.sql).toContain('identity."email" = requested.email');
		// Under `exact` the stored address is compared with the requested one as given, so a row a
		// NOCASE column matched under another spelling is refused and the exact spelling accepted.
		for (const [email, accepted] of [
			["Member@example.test", false],
			["member@example.test", true],
		] as const) {
			await expect(
				createSqliteEmailInvitationRecipientFence({
					...descriptorFields,
					emailNormalization: "exact",
				})({
					executor: new RecordingExecutor([result([{ ...recipientRow, email }])]),
					verification,
				}),
			).resolves.toBe(accepted);
		}
		expect(() =>
			createSqliteEmailInvitationRecipientFence({
				...descriptorFields,
				emailNormalization: "casefold" as never,
			}),
		).toThrow('emailNormalization must be "lower_trim" or "exact"');
	});

	test("answers subject recipients and foreign subject types without querying", async () => {
		const executor = new RecordingExecutor();
		const fence = createSqliteEmailInvitationRecipientFence({
			membershipTable: "member",
			membershipTenantColumn: "organization_id",
			membershipSubjectIdColumn: "user_id",
			userTable: "user",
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

	test("revalidates workspace-role facts against the member row under the write lock", async () => {
		const fence = createSqliteWorkspaceRoleAuthorizationFactFence({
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
		expect(current.queries[0]?.sql).toBe(
			'SELECT CAST("organization_id" AS TEXT) AS tenant_id, CAST("user_id" AS TEXT) AS subject_id, CAST("id" AS TEXT) AS member_id, CAST("role" AS TEXT) AS member_role FROM "member"\nWHERE "organization_id" = ? AND "user_id" = ?',
		);
		expect(current.queries[0]?.values).toEqual(["workspace-a", "admin"]);
		// A demotion, a re-created membership row, a duplicate row, a removal, the row of another
		// subject or tenant the column's collation matched, or a non-string value each invalidates it.
		for (const rows of [
			[{ ...membership, member_role: "member" }],
			[{ ...membership, member_id: "member-recreated" }],
			[membership, membership],
			[],
			[{ ...membership, subject_id: "Admin" }],
			[{ ...membership, tenant_id: "Workspace-A" }],
			[{ ...membership, member_id: 7 }],
			[{ ...membership, member_role: null }],
		]) {
			await expect(
				fence({
					executor: new RecordingExecutor([result(rows)]),
					tenantId: "workspace-a",
					facts: [fact],
				}),
			).resolves.toBe(false);
		}
	});

	test("rejects workspace-role facts for another provider, tenant, subject type, or a group before querying", async () => {
		const executor = new RecordingExecutor();
		const fence = createSqliteWorkspaceRoleAuthorizationFactFence({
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
			result([{ version: "v1", [REVISION]: "4" }]),
		]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => false,
		});
		await expect(adapter.applyMutation(grantRequest())).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
		expect(executor.queries).toHaveLength(2);
	});

	test("rejects mutations whose mapped authorization facts are stale or unchecked", async () => {
		const request = {
			...grantRequest(),
			requiredAuthorizationFacts: [
				{
					type: "workspace-role",
					tenantId: "workspace-a",
					subject: { type: "user", id: "admin" },
					values: { memberId: "m", role: "admin" },
				},
			],
		} satisfies ApplyMutationRequest;
		for (const revalidateAuthorizationFacts of [undefined, async () => false]) {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", [REVISION]: "4" }]),
			]);
			await expect(
				createSqliteSharingAdapter({
					executor,
					resource: descriptor,
					lockEligibleSubjects: async () => true,
					...(revalidateAuthorizationFacts ? { revalidateAuthorizationFacts } : {}),
				}).applyMutation(request),
			).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
			expect(executor.queries).toHaveLength(2);
		}
	});

	test("names a missing fact fence once while still rejecting the mutation", async () => {
		const warnings: unknown[] = [];
		const original = console.warn;
		console.warn = (message: unknown) => warnings.push(message);
		try {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", [REVISION]: "4" }]),
				result(),
				result([{ version: "v1", [REVISION]: "4" }]),
			]);
			const adapter = createSqliteSharingAdapter({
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
		expect(String(warnings[0])).toContain("SQLite sharing adapter");
		expect(String(warnings[0])).toContain("rolebook.teams.team-member.v1");
		// No PostgreSQL-only remedy: @rolebook/teams ships no SQLite fence.
		expect(String(warnings[0])).not.toContain("createPostgresTeamFences");
		expect(String(warnings[0])).not.toContain("createBetterAuthTeamFences");
		expect(String(warnings[0])).not.toContain("@rolebook/teams/sql");
		expect(String(warnings[0])).toContain("no SQLite team fence");
	});

	test("rejects group owners before any query and validates groupSubjectTypes", async () => {
		for (const groupSubjectTypes of ["team", [1], [{ type: "team" }]]) {
			expect(() =>
				createSqliteSharingAdapter({
					executor: new RecordingExecutor(),
					resource: descriptor,
					lockEligibleSubjects: async () => true,
					groupSubjectTypes: groupSubjectTypes as never,
				}),
			).toThrow(TypeError);
		}
		const initExecutor = new RecordingExecutor();
		await expect(
			createSqliteSharingAdapter({
				executor: initExecutor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).initializeResource(initializationInput({ owner: { type: "team", id: "design" } })),
		).resolves.toBe("group_owner");
		expect(initExecutor.queries).toEqual([]);

		const customExecutor = new RecordingExecutor();
		await expect(
			createSqliteSharingAdapter({
				executor: customExecutor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
				groupSubjectTypes: ["squad"],
			}).initializeResource(initializationInput({ owner: { type: "squad", id: "design" } })),
		).resolves.toBe("group_owner");
		expect(customExecutor.queries).toEqual([]);

		const transferExecutor = new RecordingExecutor([
			result(),
			result([{ version: "v1", [REVISION]: "4" }]),
		]);
		await expect(
			createSqliteSharingAdapter({
				executor: transferExecutor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			}).applyMutation({
				...grantRequest(),
				mutation: { kind: "transferOwnership", to: { type: "team", id: "design" } },
			}),
		).resolves.toEqual({ status: "invalid", reason: "group_owner" });
		expect(
			transferExecutor.queries.some(
				(query) =>
					query.sql.includes('"project_rolebook_owner"') ||
					query.sql.includes('INSERT INTO "main"."project_rolebook_audit"'),
			),
		).toBe(false);
	});

	test("rejects email acceptance when recipient state changes after preflight", async () => {
		for (const lockInvitationRecipient of [undefined, async () => false]) {
			const executor = new RecordingExecutor([
				result(),
				result([{ version: "v1", [REVISION]: "4" }]),
			]);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
				...(lockInvitationRecipient ? { lockInvitationRecipient } : {}),
			});
			await expect(adapter.applyMutation(emailAcceptanceRequest())).resolves.toEqual({
				status: "invalid",
				reason: "invitation_recipient_mismatch",
			});
			expect(
				executor.queries.some((query) =>
					query.sql.includes('UPDATE "main"."project_rolebook_invitation"'),
				),
			).toBe(false);
		}
	});

	test("reads resource, owner, and members from one deferred snapshot with an exact revision", async () => {
		const executor = new RecordingExecutor([
			result([
				{
					workspace_id: "workspace-a",
					id: "project-a",
					version: "v1",
					rolebook_sharing_revision: 9007199254740992,
					[REVISION]: "9007199254740993",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "owner",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
			result([
				{
					subject_type: "user",
					subject_id: "member-a",
					role: "viewer",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
				{
					subject_type: "service",
					subject_id: "member-a",
					role: "viewer",
					created_at: Date.parse("2026-01-01T00:00:00.000Z"),
					created_by_type: "user",
					created_by_id: "owner",
				},
			]),
		]);
		const adapter = createSqliteSharingAdapter({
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
		expect(executor.transactions).toEqual([DEFERRED]);
		expect(executor.queries).toHaveLength(3);
		expect(executor.queries[2]?.sql).not.toContain("subject_type = ?");
		expect(executor.queries[2]?.sql).not.toContain("json_each(?) AS principal");
		expect(executor.queries[2]?.values).toEqual(["workspace-a", "project-a", expect.any(Number)]);
	});

	test("reads an invitation by tenant, resource, and ID", async () => {
		const executor = new RecordingExecutor([result([])]);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.readInvitation({
				tenantId: "workspace-a",
				resourceId: "project-a",
				invitationId: "invitation-a",
			}),
		).resolves.toBeUndefined();
		expect(executor.queries[0]?.values).toEqual(["workspace-a", "project-a", "invitation-a"]);
		expect(executor.transactions).toEqual([]);
	});

	test("rejects the standalone lifecycle conveniences", async () => {
		const adapter = createSqliteSharingAdapter({
			executor: new RecordingExecutor(),
			resource: descriptor,
			lockEligibleSubjects: async () => true,
		});
		await expect(
			adapter.resourceDeleted({
				tenantId: "workspace-a",
				resourceId: "project-a",
				actor: { type: "user", id: "owner" },
				idempotencyKey: "delete",
				occurredAt: new Date(),
			}),
		).resolves.toBe("unsupported");
		await expect(
			adapter.resourceMoved({
				fromTenantId: "workspace-a",
				toTenantId: "workspace-b",
				resourceId: "project-a",
				actor: { type: "user", id: "owner" },
				idempotencyKey: "move",
				occurredAt: new Date(),
			}),
		).resolves.toBe("unsupported");
	});
});

test("uncertain COMMIT wrapping SQLITE_BUSY runs the transaction only once", async () => {
	const failure = new SqliteCommitOutcomeUnknownError({ code: "SQLITE_BUSY" });
	const executor = new RecordingExecutor();
	const transaction = executor.transaction.bind(executor);
	executor.transaction = async (options, work) => {
		await transaction(options, work);
		throw failure;
	};
	await expect(withImmediateRetry(executor, async () => "done")).rejects.toBe(failure);
	expect(executor.transactions).toHaveLength(1);
});
for (const [name, make] of [
	["a transaction ended outside Rolebook", () => new SqliteTransactionEndedError()],
	["a failed cleanup", () => new SqliteCleanupFailedError({ code: "SQLITE_BUSY" })],
	["a retired executor", () => new SqliteExecutorRetiredError({ code: "SQLITE_BUSY" })],
	["a foreign transaction", () => new SqliteForeignTransactionError()],
	[
		"an unreadable transaction state",
		() =>
			new SqliteTransactionStateUnknownError(
				Object.assign(new Error("closed"), { code: "SQLITE_BUSY" }),
			),
	],
	["an unknown commit outcome", () => new SqliteCommitOutcomeUnknownError({ code: "SQLITE_BUSY" })],
] as const) {
	test(`${name} is never retried, even when it carries SQLITE_BUSY or is wrapped`, async () => {
		const failure = make();
		expect(isRetryableBusyError(failure)).toBe(false);
		// An ORM-style wrapper around it is not retried either.
		expect(isRetryableBusyError({ message: "wrapped", cause: failure })).toBe(false);
		// Nor is a wrapper that itself looks busy: the whole chain is walked before the answer.
		for (const busy of [
			{ code: "SQLITE_BUSY" },
			{ code: "ERR_SQLITE_ERROR", errcode: 5 },
			{ code: "UNKNOWN", rawCode: 261 },
		])
			expect(isRetryableBusyError({ ...busy, message: "busy wrapper", cause: failure })).toBe(
				false,
			);
		expect(
			isRetryableBusyError(
				new Error("outer", { cause: { code: "SQLITE_BUSY", cause: { cause: failure } } }),
			),
		).toBe(false);
		const executor = new RecordingExecutor();
		const transaction = executor.transaction.bind(executor);
		executor.transaction = async (options, work) => {
			await transaction(options, work);
			throw failure;
		};
		await expect(withImmediateRetry(executor, async () => "done")).rejects.toBe(failure);
		expect(executor.transactions).toHaveLength(1);
	});
}

test("busy helper retries only SQLite busy and locked failures", async () => {
	let calls = 0;
	const value = await withImmediateRetry(
		new RecordingExecutor(),
		async () => {
			calls += 1;
			if (calls === 1) throw { code: "SQLITE_BUSY" };
			return "done";
		},
		{ attempts: 2, backoffMs: () => 0 },
	);
	expect(value).toBe("done");
	expect(calls).toBe(2);
});

test("busy helper retries a busy error an ORM wrapped as the error's cause", async () => {
	let calls = 0;
	const value = await withImmediateRetry(
		new RecordingExecutor(),
		async () => {
			calls += 1;
			if (calls === 1) {
				throw new Error("Failed query", {
					cause: new Error("driver failed", { cause: { code: "SQLITE_BUSY" } }),
				});
			}
			return "done";
		},
		{ attempts: 2, backoffMs: () => 0 },
	);
	expect(value).toBe("done");
	expect(calls).toBe(2);
});

describe("busy error recognition", () => {
	/** A busy driver error wrapped `depth` times, each wrapper carrying the next as its cause. */
	function wrapped(depth: number, driverError: unknown = { code: "SQLITE_BUSY" }): unknown {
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
	/** A busy error at the top of a chain the walk cannot finish: `depth` causes below it. */
	function busyOnTop(depth: number) {
		let error: unknown = new Error("bottom");
		for (let level = 1; level < depth; level += 1)
			error = new Error(`link ${level}`, { cause: error });
		return Object.assign(new Error("busy on top", { cause: error }), { code: "SQLITE_BUSY" });
	}
	const busyCycle = Object.assign(new Error("busy cycle"), { code: "SQLITE_BUSY" });
	busyCycle.cause = new Error("partner", { cause: busyCycle });

	test.each([
		["bun:sqlite / better-sqlite3", { code: "SQLITE_BUSY" }],
		["an extended busy code", { code: "SQLITE_BUSY_SNAPSHOT" }],
		["a shared-cache lock", { code: "SQLITE_LOCKED_SHAREDCACHE" }],
		["node:sqlite", { code: "ERR_SQLITE_ERROR", errcode: 5 }],
		["node:sqlite extended", { code: "ERR_SQLITE_ERROR", errcode: 517 }],
		["libSQL raw code", { code: "UNKNOWN", rawCode: 261 }],
		["libSQL extended code", { code: "UNKNOWN", extendedCode: "SQLITE_BUSY_RECOVERY" }],
		["numeric shared-cache code", { extendedCode: 262 }],
		["a busy error wrapped once by an ORM", wrapped(1)],
		["a busy error wrapped by an ORM over a driver wrapper", wrapped(2, { errcode: 5 })],
		["a busy error eight causes deep", wrapped(8)],
		["a busy error on top of eight plain causes", busyOnTop(8)],
	])("recognizes %s", (_label, error) => {
		expect(isRetryableBusyError(error)).toBe(true);
	});

	test.each([
		["a constraint failure", { code: "SQLITE_CONSTRAINT_PRIMARYKEY" }],
		["a same-connection table lock", { code: "SQLITE_LOCKED" }],
		["a numeric same-connection lock", { errcode: 6 }],
		["a read-only database", { code: "ERR_SQLITE_ERROR", errcode: 8 }],
		["an unrelated errno", { code: "EBUSY", errno: 5 }],
		["a busy-looking message", new Error("database is locked")],
		["a non-integer code", { errcode: 5.5 }],
		["a primitive", "SQLITE_BUSY"],
		["nothing", null],
		["a wrapped unrelated error", wrapped(1, { code: "SQLITE_CONSTRAINT" })],
		["a busy error nine causes deep", wrapped(9)],
		["a wrapped primitive cause", new Error("wrapper", { cause: "SQLITE_BUSY" })],
		["an error that is its own cause", cyclic],
		["two errors causing each other", mutual],
		// The walk must reach the end of the chain: one the bound cuts short is not retried, even
		// with the busy error at its top, since a terminal error could lie past the bound.
		["a busy error on top of nine plain causes", busyOnTop(9)],
		["a busy error on top of a long chain", busyOnTop(50)],
		["a busy error in a cycle", busyCycle],
	])("rejects %s", (_label, error) => {
		expect(isRetryableBusyError(error)).toBe(false);
	});
});

describe("busy retry backoff", () => {
	afterEach(() => {
		// Undo any Math.random stub, including after a failed assertion.
		mock.restore();
	});

	/** Fails with SQLITE_BUSY `failures` times, recording each attempt and pause on one timeline. */
	function contended(failures: number) {
		const timeline: string[] = [];
		let remaining = failures;
		const executor = new RecordingExecutor();
		const run = (options: Parameters<typeof withImmediateRetry>[2] = {}) =>
			withImmediateRetry(
				executor,
				async () => {
					timeline.push("attempt");
					if (remaining > 0) {
						remaining -= 1;
						throw { code: "SQLITE_BUSY" };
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
		return { timeline, run, executor };
	}

	function waits(timeline: readonly string[]): number[] {
		return timeline
			.filter((entry) => entry.startsWith("wait "))
			.map((entry) => Number(entry.slice("wait ".length)));
	}

	test("opens a fresh immediate transaction per attempt", async () => {
		const { run, executor } = contended(2);
		await expect(run({ backoffMs: () => 0 })).resolves.toBe("done");
		expect(executor.transactions).toEqual([IMMEDIATE, IMMEDIATE, IMMEDIATE]);
	});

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
		).rejects.toEqual({ code: "SQLITE_BUSY" });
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
			withImmediateRetry(
				executor,
				async () => {
					throw { code: "SQLITE_CONSTRAINT" };
				},
				{
					backoffMs: () => {
						consulted += 1;
						return 5;
					},
				},
			),
		).rejects.toEqual({ code: "SQLITE_CONSTRAINT" });
		expect(consulted).toBe(0);
		expect(executor.transactions).toHaveLength(1);
	});

	test("defaults to ten attempts with exponential backoff capped at 100 ms", async () => {
		spyOn(Math, "random").mockReturnValue(0.999_999);
		const { timeline, run } = contended(Number.POSITIVE_INFINITY);
		await expect(run()).rejects.toEqual({ code: "SQLITE_BUSY" });
		// The largest draw reaches each retry's ceiling: 5 ms doubling per retry, capped at 100 ms.
		expect(waits(timeline)).toEqual([5, 10, 20, 40, 80, 100, 100, 100, 100]);
	});

	test("draws each default pause uniformly from zero up to that retry's ceiling", async () => {
		const random = spyOn(Math, "random").mockReturnValue(0.5);
		const midpoint = contended(Number.POSITIVE_INFINITY);
		await expect(midpoint.run({ attempts: 7 })).rejects.toEqual({ code: "SQLITE_BUSY" });
		expect(waits(midpoint.timeline)).toEqual([3, 5, 10, 20, 40, 50]);

		random.mockReturnValue(0);
		const lowest = contended(Number.POSITIVE_INFINITY);
		await expect(lowest.run({ attempts: 3 })).rejects.toEqual({ code: "SQLITE_BUSY" });
		expect(lowest.timeline).toEqual(["attempt", "attempt", "attempt"]);
	});

	test("waits on a real timer when no wait hook is supplied", async () => {
		let attempts = 0;
		const started = performance.now();
		await expect(
			withImmediateRetry(
				new RecordingExecutor(),
				async () => {
					attempts += 1;
					if (attempts === 1) throw { code: "SQLITE_BUSY" };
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
			"SQLite busy retry backoffMs must return between 0 and 1000 milliseconds",
		);
		await expect(retried).rejects.toMatchObject({ cause: { code: "SQLITE_BUSY" } });
		expect(timeline).toEqual(["attempt"]);
	});

	test("rejects non-function retry hooks and attempt budgets outside 1-100 before opening a transaction", async () => {
		const executor = new RecordingExecutor();
		const operation = async () => "done";
		const badBackoff = withImmediateRetry(executor, operation, { backoffMs: 5 as never });
		await expect(badBackoff).rejects.toThrow("SQLite busy retry backoffMs must be a function");
		const badWait = withImmediateRetry(executor, operation, { wait: "soon" as never });
		await expect(badWait).rejects.toThrow("SQLite busy retry wait must be a function");
		for (const attempts of [0, 101, 1.5, Number.NaN]) {
			await expect(withImmediateRetry(executor, operation, { attempts })).rejects.toThrow(
				"SQLite busy retry attempts must be an integer between 1 and 100",
			);
		}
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
	} satisfies SqliteResourceDescriptor;
	const selectList = `"workspace_id", "id", "version", "rolebook_sharing_revision", "title", "visibility", ${VERSION_SELECT}, CAST("rolebook_sharing_revision" AS TEXT) AS "${REVISION}"`;
	const ownerRow = {
		resource_id: "project-a",
		subject_type: "user",
		subject_id: "owner",
		created_at: Date.parse("2026-01-01T00:00:00.000Z"),
		created_by_type: "user",
		created_by_id: "owner",
	};
	const resourceRow = {
		workspace_id: "workspace-a",
		id: "project-a",
		version: "v1",
		[REVISION]: "0",
		title: "Roadmap",
		visibility: "private",
	};

	function applicationReads(executor: RecordingExecutor): string[] {
		return executor.queries
			.map((query) => query.sql)
			.filter((sql) => sql.startsWith("SELECT") && sql.includes('FROM "main"."project" WHERE'));
	}

	function projectedAdapter(executor: RecordingExecutor) {
		return createSqliteSharingAdapter({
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
			`SELECT ${selectList} FROM "main"."project" WHERE "workspace_id" = ? AND "id" = ? LIMIT 1`,
		]);
		expect(applicationReads(batch)).toEqual([
			`SELECT ${selectList} FROM "main"."project" WHERE "workspace_id" = ? AND "id" IN (SELECT value FROM json_each(?))`,
		]);
	});

	test("selects only the listed columns for lifecycle reads, existence checks, and destinations", async () => {
		const lifecycle = {
			actor: { type: "user", id: "owner" },
			requiredEligibleSubjects: [],
			idempotencyFingerprint: "lifecycle",
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
		} as const;
		// Lifecycle idempotency, the locked row, its owner and revision floor, the owner's
		// incarnation, the row after the callback, surviving sharing rows.
		const deletion = new RecordingExecutor([
			result(),
			result([resourceRow]),
			result(),
			result(),
			result(),
			result(),
			result(),
		]);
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
			result(),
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
			for (const sql of reads)
				expect(sql).toStartWith(`SELECT ${selectList} FROM "main"."project"`);
		}
	});

	test("keeps reading the whole row plus the exact version and revision when no columns are listed", async () => {
		const executor = new RecordingExecutor([result([resourceRow]), result([ownerRow]), result()]);
		const adapter = createSqliteSharingAdapter({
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
			`SELECT ${WHOLE_ROW}, ${VERSION_SELECT}, CAST("rolebook_sharing_revision" AS TEXT) AS "${REVISION}" FROM "main"."project" WHERE "workspace_id" = ? AND "id" IN (SELECT value FROM json_each(?))`,
		]);
	});

	test("builds the whole-row list from the catalog, quoting every name and leaving out reserved aliases", async () => {
		const executor = new RecordingExecutor([result([resourceRow]), result([ownerRow]), result()]);
		executor.columns = ["workspace_id", "id", 'odd "name"', "created at", REVISION, VERSION];
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: { ...descriptor, resourceFromRow: projected.resourceFromRow },
			lockEligibleSubjects: async () => true,
		});
		await adapter.readAccess({
			tenantId: "workspace-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [],
		});
		expect(executor.catalogReads).toEqual([["project"]]);
		expect(applicationReads(executor)).toEqual([
			`SELECT "workspace_id" AS "workspace_id", "id" AS "id", "odd ""name""" AS "odd ""name""", "created at" AS "created at", ${VERSION_SELECT}, CAST("rolebook_sharing_revision" AS TEXT) AS "${REVISION}" FROM "main"."project" WHERE "workspace_id" = ? AND "id" = ? LIMIT 1`,
		]);
		// No columns means no table to read: fail rather than select the aliases alone.
		executor.columns = [];
		await expect(
			adapter.readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [],
			}),
		).rejects.toThrow("cannot read the columns of application table project");
	});

	test.each([
		["an injected fragment", ["title, sqlite_version()"]],
		["a qualified name", ["project.title"]],
		["an empty name", [""]],
		["an overlong name", ["x".repeat(64)]],
		["a quoted name", ['"title"']],
	])("rejects %s before adapter construction executes SQL", (_label, resourceColumns) => {
		const executor = new RecordingExecutor();
		expect(() =>
			createSqliteSharingAdapter({
				executor,
				resource: { ...projected, resourceColumns },
				lockEligibleSubjects: async () => true,
			}),
		).toThrow("SQL identifiers must be non-empty SQLite identifiers of at most 63 ASCII bytes");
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
				createSqliteSharingAdapter({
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
