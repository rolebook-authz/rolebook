/**
 * ROLEBOOK-95: a governed approve, reject or apply reads and locks only the resource's chain and
 * the rows of the parties it relies on, never the whole tenant. Unrelated rows, however many and
 * however malformed, do not reach the seal; a party's own off-chain rows still count toward the
 * 256-entry binding bound; a scan past the projection row cap is unavailable; and a plan that grows
 * after the lock restarts the attempt with the union locked first.
 */
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { GOVERNANCE_PROJECTION_ROW_CAP } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteEligibilityFence,
} from "../src/index.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on p1, the approver
const viewer = { type: "user", id: "viewer" } as const; // requester
const dave = { type: "user", id: "dave" } as const; // a second manager on p1
const olive = { type: "user", id: "olive" } as const; // eligible, no role anywhere
const people = [
	owner,
	carol,
	viewer,
	dave,
	olive,
	...["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"].map((id) => ({ type: "user", id })),
];

const projectAllows = [
	{ effect: "allow" as const, permission: "project:read" },
	{ effect: "allow" as const, permission: "project:manage_members" },
	{ effect: "allow" as const, permission: "project:manage_invitations" },
	{ effect: "allow" as const, permission: "project:transfer_ownership" },
] as const;
const basePolicy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: { scope: "project", rules: projectAllows },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
/** The same roles where a document under a project inherits: the proof then reads the tenant. */
const inheritingPolicy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: { scope: "project", rules: projectAllows },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const projectSharing = {
	memberRoles: { manager: "project_manager", viewer: "project_viewer" },
	ownershipRole: "project_owner",
	actions: {
		read: "project:read",
		manage_members: "project:manage_members",
		manage_invitations: "project:manage_invitations",
		transfer_ownership: "project:transfer_ownership",
	},
	management: {
		members: "project:manage_members",
		invitations: "project:manage_invitations",
		ownership: "project:transfer_ownership",
	},
} as const;
const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

/**
 * Carol's own identity roles, off p1's chain. The direct check reads the same list. With
 * `carolIdentical` every row is the same assignment, stored once per row.
 */
let carolOffChain = 0;
let carolIdentical = false;
const offChain = (count: number): RoleAssignment[] =>
	Array.from({ length: count }, (_, index) => ({
		subject: { type: carol.type, id: carol.id },
		role: "project_viewer",
		scope: {
			resource: { type: "project", id: carolIdentical ? "carol-same" : `carol-${index}` },
			appliesTo: "self" as const,
		},
	}));
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: input.subject.id === carol.id ? offChain(carolOffChain) : [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const project = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			typeof row.parent_id === "string" && row.parent_id.length > 0
				? [{ type: "project", id: row.parent_id }]
				: [],
			{ visibility: String(row.visibility) },
		),
} as const;

function createDatabase(directory: string, collation = ""): string {
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	admin.exec(
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	admin.exec(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, parent_id TEXT, PRIMARY KEY (workspace_id, id))",
	);
	// `collation` is the application's own choice for its identity table (for example NOCASE).
	admin.exec(`CREATE TABLE gov_identity_assignment (
  tenant_id TEXT NOT NULL ${collation},
  subject_type TEXT NOT NULL ${collation},
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  applies_to TEXT NOT NULL
)`);
	for (const migration of createResourceSharingMigrations(project)) admin.run(migration.sql);
	for (const person of people)
		admin.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", ["w", person.id]);
	admin.run("INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)", [
		"w",
		"p1",
		"v1",
		"private",
	]);
	admin.close();
	return path;
}

/** Rows on other resources, held by other users: nothing a seal on p1 relies on. */
function seedUnrelated(path: string, count: number): void {
	const admin = new Database(path);
	admin.exec("PRAGMA busy_timeout=5000");
	admin.transaction(() => {
		admin.run(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'x' || (i % 5000), 'user', 'u' || i, 'viewer', 0, 'user', 'owner', NULL FROM n`,
			[count],
		);
		admin.run(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < 5000)
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
SELECT 'w', 'x' || i, 'user', 'u' || i, 0, 'user', 'owner', 'inc-' || i FROM n`,
		);
		admin.run(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', 'user', 'u' || i, 'project_viewer', 'project', 'x' || (i % 5000), 'self' FROM n`,
			[count],
		);
		// Malformed rows elsewhere: an unmapped role, an unreadable expiry, an empty owner and an
		// identity row with no valid applicability. A tenant-wide read refused on any of them.
		admin.run(
			`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ('w', 'bad', 'user', 'stray', 'ghost', 0, 'user', 'owner', NULL),
       ('w', 'bad', 'user', 'late', 'viewer', 0, 'user', 'owner', -5)`,
		);
		admin.run(
			`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ('w', 'bad', 'user', '', 0, 'user', 'owner', 'inc-bad')`,
		);
		admin.run(
			`INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
VALUES ('w', 'user', 'stray', 'project_viewer', 'project', 'bad', 'sideways')`,
		);
	})();
	admin.close();
}

type Hook = (executor: ParameterizedSqliteExecutor) => Promise<void>;

async function governedFixture(executor: ParameterizedSqliteExecutor, inheriting = false) {
	const policy = inheriting ? inheritingPolicy : basePolicy;
	await applyPolicyStoreMigrations(executor);
	await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
	const store = createSqlitePolicyStore({ executor });
	const documentJson = JSON.stringify(policy);
	const digest = `sha256:${createHash("sha256").update(documentJson).digest("hex")}`;
	await store.saveVersion({
		version: { digest, document: documentJson, createdAt: at, createdBy: owner },
		audit: { id: "save-1", action: "policy.version_saved", actor: owner, occurredAt: at },
	});
	const pointer = await store.readActivePointer();
	const activated = await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: owner,
		audit: { id: "activate-1", action: "policy.activated", actor: owner, occurredAt: at },
	});
	if (activated.status !== "activated") throw new Error("not activated");
	// Called with the target alone inside the seal facts, after the projection lock: a hook there
	// changes what the seal relies on, as a concurrent writer would have before the lock.
	const hooks: { onTarget: Hook | undefined } = { onTarget: undefined };
	const eligibility: SqliteEligibilityFence = async (input) => {
		const first = input.subjects[0];
		if (hooks.onTarget && input.subjects.length === 1 && first?.id.startsWith("t"))
			await hooks.onTarget(input.executor);
		for (const subject of input.subjects) {
			const result = await input.executor.query(
				"SELECT user_id FROM member WHERE organization_id = ? AND user_id = ?",
				[input.tenantId, subject.id],
			);
			if (result.rows.length !== 1) return false;
		}
		return true;
	};
	const policyFence = createSqlitePolicyFence();
	const tokens = createHmacInvitationTokens(
		"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
	);
	const seedAdapter = createSqliteSharingAdapter({
		executor,
		resource: project,
		lockEligibleSubjects: eligibility,
	});
	const plain = createSharing({
		definition: defineSharing({
			policy,
			resources: { project: { ...projectSharing, adapter: seedAdapter } },
		}),
		identity,
		invitationTokens: tokens,
	});
	expect(
		await seedAdapter.initializeResource({
			tenantId: "w",
			resourceId: "p1",
			owner,
			actor: owner,
			occurredAt: at,
		}),
	).toBe("applied");
	expect(
		await plain.forTenant({ tenantId: "w", actor: owner }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "p1" },
			subject: carol,
			role: "manager",
			idempotencyKey: "seed-carol",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	expect(
		await plain.forTenant({ tenantId: "w", actor: owner }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "p1" },
			subject: dave,
			role: "manager",
			idempotencyKey: "seed-dave",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	const gate = createSqliteGovernanceAttachment({
		evidenceSources: { groups: "none" },
		identityAssignmentTable: "gov_identity_assignment",
		executor,
		tablePrefix: "gov",
		requestTtlMs: 3_600_000,
		restoreEpoch: "epoch-1",
		governingRule: () => rule,
		binding: { executor, policyFence, identity },
		eligibility,
		policyFence,
		policyStore: store,
		policy,
		sharing: {
			resourceType: "project",
			memberRoles: projectSharing.memberRoles,
			ownershipRole: "project_owner",
			...(inheriting ? { inheritingTypes: ["document"] } : {}),
			management: {
				members: projectSharing.management.members,
				ownership: projectSharing.management.ownership,
			},
		},
	});
	const governed = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					...projectSharing,
					adapter: createSqliteSharingAdapter({
						executor,
						resource: project,
						...gate.adapterOptions,
					}),
				},
			},
		}),
		identity,
		invitationTokens: tokens,
		governance: gate.attachment,
	});
	const gov = (actor: { type: string; id: string }) => {
		const g = governed.forTenant({ tenantId: "w", actor }).governance;
		if (!g) throw new Error("no governance");
		return g;
	};
	const incarnation = String(
		(
			await executor.query(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
				["w", "p1"],
			)
		).rows[0]?.incarnation_id,
	);
	const ask = async (target: string) => {
		const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
		expect(
			await gov(viewer).request({
				requestId,
				resource: { type: "project", id: "p1", incarnation },
				target: { type: "user", id: target },
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		return requestId;
	};
	const roleOf = async (subjectId: string) =>
		(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", subjectId],
				)
			).rows[0] as { role?: unknown } | undefined
		)?.role;
	const setCarolOffChain = async (count: number) => {
		carolOffChain = count;
		await executor.query("DELETE FROM gov_identity_assignment WHERE subject_id = ?", [carol.id]);
		const rows = offChain(count);
		for (let start = 0; start < rows.length; start += 100) {
			const batch = rows.slice(start, start + 100);
			await executor.query(
				`INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES ${batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
				batch.flatMap((assignment) => [
					"w",
					assignment.subject.type,
					assignment.subject.id,
					assignment.role,
					assignment.scope.resource.type,
					assignment.scope.resource.id,
					assignment.scope.appliesTo,
				]),
			);
		}
	};
	/** `count` identity rows for `subjectId`, scoped off p1's chain; `same` repeats one row. */
	const seedIdentity = async (
		subjectType: string,
		subjectId: string,
		count: number,
		same = false,
	) => {
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', ?, ?, 'project_viewer', 'project', CASE WHEN ? THEN 'same' ELSE ? || '-' || i END, 'self' FROM n`,
			[count, subjectType, subjectId, same ? 1 : 0, subjectId],
		);
	};
	/** Projects `${prefix}-0` .. `${prefix}-${count - 1}`, for rows held off p1's chain. */
	const seedProjects = async (prefix: string, count: number) => {
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT OR IGNORE INTO project (workspace_id, id, version, visibility) SELECT 'w', ? || '-' || i, 'v1', 'private' FROM n`,
			[count, prefix],
		);
	};
	/** `count` member rows for `subjectId` on other resources, off p1's chain. */
	const seedMembers = async (subjectId: string, count: number) => {
		await seedProjects(subjectId, count);
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', ? || '-' || i, 'user', ?, 'viewer', 0, 'user', 'owner', NULL FROM n`,
			[count, subjectId, subjectId],
		);
	};
	return {
		executor,
		gov,
		ask,
		roleOf,
		setCarolOffChain,
		seedIdentity,
		seedProjects,
		seedMembers,
		hooks,
		plain,
	};
}

test("100k unrelated rows stay out of a governed seal, under the worker IPC cap", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const fixture = await governedFixture(executor);
		seedUnrelated(path, 100_000);
		// The tenant-wide read the seal used to take returns every one of these rows, which is past
		// the 2 MiB worker IPC cap: the governed write stalled on it.
		expect(
			(
				await executor.query(
					"SELECT COUNT(*) AS n, SUM(LENGTH(resource_id) + LENGTH(subject_id) + LENGTH(role)) AS bytes FROM project_rolebook_member WHERE tenant_id = ?",
					["w"],
				)
			).rows[0],
		).toEqual({ n: 100_004, bytes: expect.any(Number) });

		// Approve and apply read only p1's rows and the parties' own: unrelated malformed rows
		// elsewhere in the tenant no longer block the seal.
		const granted = await fixture.ask("t1");
		expect(await fixture.gov(carol).approve(granted)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(granted)).toEqual({ status: "APPLIED" });
		expect(await fixture.roleOf("t1")).toBe("viewer");

		// A rejection is read the same way and still holds the request.
		const rejected = await fixture.ask("t2");
		expect(await fixture.gov(carol).reject(rejected)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(rejected)).toEqual({ status: "REJECTED" });
		expect(await fixture.roleOf("t2")).toBeUndefined();

		// The approver's own rows off p1's chain are still read and counted: her manager row plus
		// 255 identity roles elsewhere is the 256-entry bound, one more is past it.
		await fixture.setCarolOffChain(255);
		const within = await fixture.ask("t3");
		expect(await fixture.gov(carol).approve(within)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(within)).toEqual({ status: "APPLIED" });
		await fixture.setCarolOffChain(256);
		const over = await fixture.ask("t4");
		// A proven excess is a party without standing, never a retryable unavailable.
		expect(await fixture.gov(carol).approve(over)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fixture.gov(viewer).apply(over)).toEqual({ status: "PENDING" });
		expect(await fixture.roleOf("t4")).toBeUndefined();
		// An outsider stays unable to tell the request exists.
		expect(await fixture.gov({ type: "user", id: "u17" }).approve(over)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

type Noted = { readonly sql: string; readonly params: readonly unknown[]; readonly rows: number };

/** Record each statement's text, parameters and returned row count on one in-process database. */
function instrument(database: Database, noted: Noted[]): void {
	const wrapped = new WeakSet<object>();
	const nativePrepare = database.prepare.bind(database);
	const nativeQuery = database.query.bind(database);
	function note<R, P extends SQLQueryBindings[]>(statement: Statement<R, P>, sql: string) {
		if (wrapped.has(statement)) return statement;
		wrapped.add(statement);
		const all = statement.all;
		const run = statement.run;
		statement.all = function (...params: P) {
			const rows = all.apply(this, params);
			noted.push({ sql, params, rows: rows.length });
			return rows;
		};
		statement.run = function (...params: P) {
			noted.push({ sql, params, rows: 0 });
			return run.apply(this, params);
		};
		return statement;
	}
	database.prepare = function <R, P extends SQLQueryBindings | SQLQueryBindings[]>(
		sql: string,
		params?: P,
	) {
		return note(nativePrepare<R, P>(sql, params), sql);
	} as Database["prepare"];
	database.query = function <R, P extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) {
		return note(nativeQuery<R, P>(sql), sql);
	} as Database["query"];
}

/** Every bound value, with the JSON arrays a narrowed read passes its scopes and principals in. */
function bound(params: readonly unknown[]): unknown[] {
	const flat = (value: unknown): unknown[] =>
		Array.isArray(value) ? value.flatMap(flat) : [value];
	return params.flatMap((value) =>
		typeof value === "string" && value.startsWith("[") ? flat(JSON.parse(value)) : [value],
	);
}

const PROJECTION =
	/\bfrom\s+(?:"main"\.)?"?(project_rolebook_owner|project_rolebook_member|gov_identity_assignment)"?/i;

test("every projection read and lock names the plan, and malformed rows elsewhere are ignored", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const database = new Database(path);
	database.exec("PRAGMA busy_timeout=0");
	const noted: Noted[] = [];
	instrument(database, noted);
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(database),
	);
	try {
		const fixture = await governedFixture(executor);
		seedUnrelated(path, 5_000);
		const requestId = await fixture.ask("t1");
		noted.length = 0;
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
		const scans = noted.filter((item) => PROJECTION.test(item.sql) && /^\s*select/i.test(item.sql));
		expect(scans.length).toBeGreaterThan(0);
		// No read of these tables is tenant-wide: each is resource-local, a party's, or the plan.
		for (const scan of scans) {
			const text = scan.sql.replace(/\s+/g, " ");
			// Resource-local, or narrowed by the plan's scopes and principals passed as JSON arrays.
			const narrowed = /resource_id = \?/.test(text) || /json_each\(\?\)/.test(text);
			expect({ sql: text, narrowed }).toEqual({ sql: text, narrowed: true });
			// The tenant holds 10k unrelated rows; the seal relies on a handful.
			expect({ sql: text, rows: scan.rows }).toEqual({ sql: text, rows: Math.min(scan.rows, 8) });
			// A fixed handful of bound values, whatever the plan's size.
			expect({ sql: text, values: scan.params.length }).toEqual({
				sql: text,
				values: Math.min(scan.params.length, 7),
			});
		}
		// The ordered lock scans carry p1 and the parties, never another resource.
		const ordered = scans.filter((scan) => scan.sql.includes("ORDER BY resource_id, subject_type"));
		expect(ordered.length).toBeGreaterThan(0);
		const carried = ordered.flatMap((scan) => bound(scan.params));
		expect(carried).toContain("p1");
		expect(carried).toContain(carol.id);
		expect(carried).not.toContain("x1");
		expect(carried).not.toContain("bad");

		// A malformed row the seal relies on still answers unavailable: here one of the approver's
		// own identity rows, off p1's chain.
		const blocked = await fixture.ask("t2");
		expect(await fixture.gov(carol).approve(blocked)).toEqual({ status: "PENDING" });
		await executor.query(
			"INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
			["w", "user", carol.id, "project_viewer", "project", "elsewhere", "sideways"],
		);
		expect(await fixture.gov(viewer).apply(blocked)).toEqual({ status: "UNAVAILABLE" });
		await executor.query(
			"DELETE FROM gov_identity_assignment WHERE applies_to = ? AND subject_id = ?",
			["sideways", carol.id],
		);
		expect(await fixture.gov(viewer).apply(blocked)).toEqual({ status: "APPLIED" });
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("a scan past the projection row cap is unavailable; under it the seal proceeds", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const fixture = await governedFixture(executor);
		const requestId = await fixture.ask("t1");
		// p1 itself holds more rows than one narrowed scan may read.
		const admin = new Database(path);
		admin.exec("PRAGMA busy_timeout=5000");
		admin.run(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'p1', 'user', 'crowd' || i, 'viewer', 0, 'user', 'owner', NULL FROM n`,
			[GOVERNANCE_PROJECTION_ROW_CAP],
		);
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "UNAVAILABLE" });
		admin.run("DELETE FROM project_rolebook_member WHERE subject_id LIKE 'crowd%'");
		admin.close();
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("a plan that grows after the lock restarts with the union locked first, within a bound", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const database = new Database(path);
	database.exec("PRAGMA busy_timeout=0");
	const noted: Noted[] = [];
	instrument(database, noted);
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(database),
	);
	try {
		const fixture = await governedFixture(executor);
		const attempts = () => noted.filter((item) => /^\s*begin/i.test(item.sql)).length;

		// A parent link appears between the lock and the seal facts, once: the recheck restarts the
		// attempt, and the next one locks the grown plan before anything else.
		const once = await fixture.ask("t1");
		expect(await fixture.gov(carol).approve(once)).toEqual({ status: "PENDING" });
		let moved = 0;
		fixture.hooks.onTarget = async (tx) => {
			if (moved > 0) return;
			moved += 1;
			await tx.query("UPDATE project SET parent_id = ? WHERE workspace_id = ? AND id = ?", [
				"p0",
				"w",
				"p1",
			]);
		};
		noted.length = 0;
		expect(await fixture.gov(viewer).apply(once)).toEqual({ status: "APPLIED" });
		expect(moved).toBe(1);
		expect(attempts()).toBe(2);
		const second = noted.findIndex((item) => /^\s*begin/i.test(item.sql) && item !== noted[0]);
		// The retry's first owner and first member reads both carry the grown chain.
		for (const table of ["project_rolebook_owner", "project_rolebook_member"]) {
			const firstScan = noted
				.slice(second)
				.find(
					(item) =>
						PROJECTION.exec(item.sql)?.[1] === table &&
						item.sql.includes("ORDER BY resource_id, subject_type"),
				);
			expect({ table, chain: bound(firstScan?.params ?? []).includes("p0") }).toEqual({
				table,
				chain: true,
			});
		}
		expect(await fixture.roleOf("t1")).toBe("viewer");

		// A plan that never stabilizes stops at the restart bound and answers unavailable.
		const restless = await fixture.ask("t2");
		expect(await fixture.gov(carol).approve(restless)).toEqual({ status: "PENDING" });
		let parent = 0;
		fixture.hooks.onTarget = async (tx) => {
			parent += 1;
			await tx.query("UPDATE project SET parent_id = ? WHERE workspace_id = ? AND id = ?", [
				`moving-${parent}`,
				"w",
				"p1",
			]);
		};
		noted.length = 0;
		expect(await fixture.gov(viewer).apply(restless)).toEqual({ status: "UNAVAILABLE" });
		expect(attempts()).toBe(4);
		fixture.hooks.onTarget = undefined;
		expect(await fixture.roleOf("t2")).toBeUndefined();
		expect(await fixture.gov(viewer).apply(restless)).toEqual({ status: "APPLIED" });
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("identical identity rows each count, in a party's own read and in the group probe", async () => {
	carolOffChain = 0;
	carolIdentical = true;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const fixture = await governedFixture(executor);
		// Her manager row plus 255 copies of one identity row is the 256-entry bound.
		await fixture.setCarolOffChain(255);
		const within = await fixture.ask("t1");
		expect(await fixture.gov(carol).approve(within)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(within)).toEqual({ status: "APPLIED" });
		// One more copy is 257 assignments: each stored row is one, however alike.
		await fixture.setCarolOffChain(256);
		const over = await fixture.ask("t2");
		expect(await fixture.gov(carol).approve(over)).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await fixture.gov(viewer).apply(over)).toEqual({ status: "PENDING" });
		expect(await fixture.roleOf("t2")).toBeUndefined();
		await fixture.setCarolOffChain(0);

		// Group-held rows elsewhere may be any party's under `groups: "none"`. 257 copies of one team
		// row fill the probe: carol's count could pass the bound, so she cannot be confirmed.
		await fixture.seedIdentity("team", "crowd", 257, true);
		const unseen = await fixture.ask("t3");
		expect(await fixture.gov(carol).approve(unseen)).toEqual({ status: "UNKNOWN_REQUEST" });
		// 255 copies keep her within it (1 + 255), and she counts again.
		await fixture.executor.query(
			"DELETE FROM gov_identity_assignment WHERE subject_type = ? AND subject_id = ?",
			["team", "crowd"],
		);
		await fixture.seedIdentity("team", "crowd", 255, true);
		expect(await fixture.gov(carol).approve(unseen)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(unseen)).toEqual({ status: "APPLIED" });
		// Distinct team rows past the probe saturate it the same way.
		await fixture.seedIdentity("team", "many", 400);
		const saturated = await fixture.ask("t4");
		expect(await fixture.gov(carol).approve(saturated)).toEqual({ status: "UNKNOWN_REQUEST" });
	} finally {
		carolIdentical = false;
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("many off-chain rows are bounded per principal: refused, never unavailable", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	const many = GOVERNANCE_PROJECTION_ROW_CAP + 1000;
	try {
		const fixture = await governedFixture(executor);
		const first = await fixture.ask("t1");
		expect(await fixture.gov(carol).approve(first)).toEqual({ status: "PENDING" });

		// An outsider with far more rows than the chain-row cap, all off p1's chain, still cannot
		// tell a real request from an unknown one.
		await fixture.seedIdentity("user", olive.id, many);
		await fixture.seedMembers(olive.id, many);
		const absent = createGovernanceRequestId({ tenantId: "w", actor: viewer });
		for (const verb of ["approve", "reject"] as const) {
			expect(await fixture.gov(olive)[verb](absent)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await fixture.gov(olive)[verb](first)).toEqual({ status: "UNKNOWN_REQUEST" });
		}

		// The recorded approver grows past the cap too: she is over the binding bound and no longer
		// counts, which leaves the request pending rather than unavailable.
		await fixture.setCarolOffChain(many);
		await fixture.seedMembers(carol.id, many);
		expect(await fixture.gov(viewer).apply(first)).toEqual({ status: "PENDING" });
		const fresh = await fixture.ask("t2");
		expect(await fixture.gov(carol).approve(fresh)).toEqual({ status: "UNKNOWN_REQUEST" });
		// A second qualified approver still seals it.
		expect(await fixture.gov(dave).approve(first)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(first)).toEqual({ status: "APPLIED" });
		expect(await fixture.roleOf("t1")).toBe("viewer");

		// The resource owner owns thousands of other resources: one owner row per table is enough to
		// say which types it owns, so its seals proceed.
		await fixture.seedProjects("owned", many);
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
SELECT 'w', 'owned-' || i, 'user', ?, 0, 'user', 'owner', 'inc-owned-' || i FROM n`,
			[many, owner.id],
		);
		expect(await fixture.gov(dave).approve(fresh)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(fresh)).toEqual({ status: "APPLIED" });
		expect(await fixture.roleOf("t2")).toBe("viewer");
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("a case-insensitive identity table cannot crowd real team rows out of the probe", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory, "COLLATE NOCASE");
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const fixture = await governedFixture(executor);
		// 257 rows held by `TEAM` sort ahead of 256 held by the genuine group type `team`. Only the
		// genuine rows are group-held, and they alone carry carol's possible count past the bound.
		await fixture.seedIdentity("TEAM", "a-crowd", 257);
		await fixture.seedIdentity("team", "z-crowd", 256);
		const requestId = await fixture.ask("t1");
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "UNKNOWN_REQUEST" });
		// Rows of another tenant spelled `W` are not this tenant's.
		await fixture.executor.query(
			"UPDATE gov_identity_assignment SET tenant_id = 'W' WHERE subject_id = 'z-crowd'",
		);
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);

test("a live team membership off the plan leaves an inheriting resource's parties unconfirmed", async () => {
	carolOffChain = 0;
	for (const inheriting of [false, true]) {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
		const path = createDatabase(directory);
		const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
		try {
			const fixture = await governedFixture(executor, inheriting);
			// A team holds a role on a resource the seal never reads: off p1's chain, held by nobody in
			// the plan. An inheriting proof reads a party's rows anywhere, and under `groups: "none"`
			// that team may be any party's.
			await fixture.seedProjects("elsewhere", 1);
			const teamRow = (expiresAt: number | null) =>
				executor.query(
					"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('w', 'elsewhere-0', 'team', 'crew', 'viewer', 0, 'user', 'owner', ?)",
					[expiresAt],
				);
			await teamRow(null);
			const requestId = await fixture.ask("t1");
			const answer = await fixture.gov(carol).approve(requestId);
			expect({ inheriting, answer }).toEqual({
				inheriting,
				answer: { status: inheriting ? "UNKNOWN_REQUEST" : "PENDING" },
			});
			if (!inheriting) continue;
			// An expired membership is no membership: she is confirmed again.
			await executor.query("DELETE FROM project_rolebook_member WHERE subject_type = 'team'");
			await teamRow(1);
			expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
		} finally {
			await executor.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}
}, 120_000);

test("expired off-chain memberships cannot crowd live rows out of the 257-row per-principal cap", async () => {
	carolOffChain = 0;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-"));
	const path = createDatabase(directory);
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		const fixture = await governedFixture(executor, true);
		const expiredCount = 260;
		const liveCount = 260;
		await fixture.seedProjects("aaa-exp", expiredCount);
		await fixture.seedProjects("zzz-live", liveCount);
		// Expired rows have lexicographically earlier resource IDs (`aaa-exp-*`) than live rows
		// (`zzz-live-*`), so sorting by resource_id alone would drop all live rows past row 257.
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'aaa-exp-' || i, 'user', ?, 'viewer', 0, 'user', 'owner', 1 FROM n`,
			[expiredCount, carol.id],
		);
		await executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?)
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'zzz-live-' || i, 'user', ?, 'viewer', 0, 'user', 'owner', NULL FROM n`,
			[liveCount, carol.id],
		);
		const requestId = await fixture.ask("t1");
		// Carol has 260 live off-chain memberships (+ her manager row = 261 > 255), so she must be
		// refused despite the 260 expired rows sorting earlier by resource_id.
		expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "UNKNOWN_REQUEST" });
		// A second qualified approver still seals the request.
		expect(await fixture.gov(dave).approve(requestId)).toEqual({ status: "PENDING" });
		expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
		expect(await fixture.roleOf("t1")).toBe("viewer");
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
