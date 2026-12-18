import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { nativeLockTrace } from "../../sharing/tests/governance-native-lock-trace.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { governanceRequestIds } from "./governance-request-fixture.js";
import { APPLICATION_SCHEMA, hierarchyFamily, resource } from "./support.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const one = { type: "user", id: "one" } as const;
const ALTERED = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const CANONICAL = [
	"project",
	"dossier_rolebook_owner",
	"project_rolebook_owner",
	"dossier_rolebook_member",
	"project_rolebook_member",
	"gov_governance_request",
	"gov_governance_approval",
	"gov_governance_owner_consent",
] as const;
function expectedAttempt(outcome: "commit" | "rollback") {
	return {
		outcome,
		resource: CANONICAL[0],
		projection: CANONICAL.slice(1, 5),
		governance: CANONICAL.slice(5),
	};
}
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};
const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});
const sharingShape = {
	memberRoles: { manager: "project_manager", editor: "project_viewer", viewer: "project_viewer" },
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

const PHYSICAL_TABLES = [
	"document_rolebook_owner",
	"project_rolebook_owner",
	"document_rolebook_member",
	"project_rolebook_member",
] as const;
async function within<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("governance lock wait exceeded")), 20_000);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
function instrument(
	database: Database,
	noted: string[],
	mode: "once" | "always",
): { shifts: number; seen: number; corrupt: boolean } {
	const state = { shifts: 0, seen: 0, corrupt: true };
	const wrapped = new WeakSet<object>();
	const nativePrepare = database.prepare.bind(database);
	const nativeQuery = database.query.bind(database);
	function rewrite(sql: string, rows: unknown): unknown {
		noted.push(sql);
		if (!Array.isArray(rows) || rows.length === 0) return rows;
		if (!state.corrupt) return rows;
		const text = sql.replace(/\s+/g, " ").trim().toLowerCase();
		if (
			!text.startsWith("select") ||
			!text.includes("governance_approval") ||
			!text.includes("principal_digest")
		)
			return rows;
		const index = state.seen;
		state.seen += 1;
		if (mode === "once" ? index !== 0 : index % 3 !== 0) return rows;
		state.shifts += 1;
		return rows.map((row) => {
			if (row === null || typeof row !== "object") return row;
			const digest = (row as { principal_digest?: unknown }).principal_digest;
			return {
				...(row as Record<string, unknown>),
				principal_digest: digest === ALTERED ? OTHER : ALTERED,
			};
		});
	}
	function noteExecution<ReturnType, ParamsType extends SQLQueryBindings[]>(
		statement: Statement<ReturnType, ParamsType>,
		sql: string,
	): Statement<ReturnType, ParamsType> {
		if (wrapped.has(statement)) return statement;
		wrapped.add(statement);
		const all = statement.all;
		const get = statement.get;
		const run = statement.run;
		const values = statement.values;
		statement.all = function (...params: ParamsType) {
			return rewrite(sql, all.apply(this, params)) as ReturnType[];
		};
		statement.get = function (...params: ParamsType) {
			noted.push(sql);
			return get.apply(this, params);
		};
		statement.run = function (...params: ParamsType) {
			noted.push(sql);
			return run.apply(this, params);
		};
		statement.values = function (...params: ParamsType) {
			noted.push(sql);
			return values.apply(this, params);
		};
		return statement;
	}
	const prepare: Database["prepare"] = function <
		ReturnType,
		ParamsType extends SQLQueryBindings | SQLQueryBindings[],
	>(
		sql: string,
		params?: ParamsType,
	): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
		return noteExecution(nativePrepare<ReturnType, ParamsType>(sql, params), sql);
	};
	const query: Database["query"] = function <
		ReturnType,
		ParamsType extends SQLQueryBindings | SQLQueryBindings[],
	>(sql: string): Statement<ReturnType, ParamsType extends any[] ? ParamsType : [ParamsType]> {
		return noteExecution(nativeQuery<ReturnType, ParamsType>(sql), sql);
	};
	database.prepare = prepare;
	database.query = query;
	return state;
}

async function run(mode: "once" | "always") {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-retry-"));
	const path = join(directory, "db.sqlite");
	const database = new Database(path);
	const noted: string[] = [];
	const dossier = hierarchyFamily("dossier");
	database.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) database.run(statement);
	database.run(dossier.schema);
	const shifts = instrument(database, noted, mode);
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(database),
	);
	try {
		for (const migration of createResourceSharingMigrations(resource))
			await executor.query(migration.sql);
		for (const migration of createResourceSharingMigrations(dossier.descriptor))
			await executor.query(migration.sql);
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		for (const id of [owner.id, carol.id, one.id])
			database.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", ["w", id]);
		database.run(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			["w", "p1", "v1", "private"],
		);
		const store = createSqlitePolicyStore({ executor });
		const document = JSON.stringify(policy);
		const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document, createdAt: at, createdBy: owner },
			audit: { id: "save-retry-1", action: "policy.version_saved", actor: owner, occurredAt: at },
		});
		const pointer = await store.readActivePointer();
		const activated = await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: { id: "activate-retry-1", action: "policy.activated", actor: owner, occurredAt: at },
		});
		if (activated.status !== "activated") throw new Error("policy was not activated");
		const eligibility = createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		const policyFence = createSqlitePolicyFence();
		const binding = { executor, policyFence, identity };
		const seed = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: eligibility,
		});
		const seeded = createSharing({
			definition: defineSharing({
				policy,
				resources: { project: { ...sharingShape, adapter: seed } },
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
		}).forTenant({ tenantId: "w", actor: owner });
		expect(
			await seed.initializeResource({
				tenantId: "w",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await seeded.execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: carol,
				role: "manager",
				idempotencyKey: "seed-p1",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		const profile = createSqliteGovernanceAttachment({
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => ({
				policyRevision: "1",
				tenantRoleRevision: "0",
				governanceRuleId: "rule-1",
				governanceRuleRevision: "rev-1",
				threshold: 1,
			}),
			binding,
			eligibility,
			policyFence,
			policyStore: store,
			policy,
			evidenceSources: { identity: "none", groups: "none" },
			sharing: {
				resourceType: "dossier",
				memberRoles: sharingShape.memberRoles,
				ownershipRole: sharingShape.ownershipRole,
				management: {
					members: sharingShape.management.members,
					ownership: sharingShape.management.ownership,
				},
			},
		});
		createSqliteSharingAdapter({
			executor,
			resource: dossier.descriptor,
			...profile.adapterOptions,
		});
		const governed = createSqliteGovernanceAttachment({
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => ({
				policyRevision: "1",
				tenantRoleRevision: "0",
				governanceRuleId: "rule-1",
				governanceRuleRevision: "rev-1",
				threshold: 1,
			}),
			binding,
			eligibility,
			policyFence,
			policyStore: store,
			policy,
			evidenceSources: { identity: "none", groups: "none" },
			sharing: {
				resourceType: "project",
				memberRoles: sharingShape.memberRoles,
				ownershipRole: sharingShape.ownershipRole,
				management: {
					members: sharingShape.management.members,
					ownership: sharingShape.management.ownership,
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						...sharingShape,
						adapter: createSqliteSharingAdapter({
							executor,
							resource,
							...governed.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
			governance: governed.attachment,
		});
		const ownerTenant = sharing.forTenant({ tenantId: "w", actor: owner });
		const carolTenant = sharing.forTenant({ tenantId: "w", actor: carol });
		if (!ownerTenant.governance || !carolTenant.governance)
			throw new Error("governance was not attached");
		const requestId = governanceRequestIds("w", owner)("retry");
		const incarnation = (
			await executor.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
				["w", "p1"],
			)
		).rows[0]?.incarnation_id;
		if (!incarnation) throw new Error("missing incarnation");
		expect(
			await ownerTenant.governance.request({
				requestId,
				resource: { type: "project", id: "p1", incarnation },
				target: one,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(await carolTenant.governance.approve(requestId)).toEqual({ status: "PENDING" });
		noted.length = 0;
		const status = await ownerTenant.governance.apply(requestId);
		const viewers = (
			await executor.query(
				"SELECT subject_id FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND role = ? ORDER BY subject_id",
				["w", "p1", "viewer"],
			)
		).rows;
		const outcomes = (
			await executor.query(
				"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND request_id = ? ORDER BY attempt",
				["w", requestId],
			)
		).rows;
		return {
			status,
			traces: nativeLockTrace(noted, "sqlite"),
			shifts: shifts.shifts,
			viewers,
			outcomes,
		};
	} finally {
		try {
			database.close();
		} catch {
			// The executor may already have closed this file.
		}
		rmSync(directory, { recursive: true, force: true });
	}
}

test("one approval witness mismatch retries planned locks in canonical order and commits one receipt", async () => {
	const result = await run("once");
	expect(result.shifts).toBe(1);
	expect(result.status).toEqual({ status: "APPLIED" });
	expect(result.traces).toEqual([expectedAttempt("rollback"), expectedAttempt("commit")]);
	expect(result.viewers).toEqual([{ subject_id: "one" }]);
	expect(result.outcomes).toEqual([{ kind: "receipt" }]);
});

test("a permanently mismatched approval witness rolls back with no effect", async () => {
	const result = await run("always");
	expect(result.shifts).toBe(4);
	expect(result.status).toEqual({ status: "UNAVAILABLE" });
	expect(result.traces).toEqual(Array.from({ length: 4 }, () => expectedAttempt("rollback")));
	expect(result.viewers).toEqual([]);
	expect(result.outcomes).toEqual([]);
});

test("both resource types keep physical owner then member order across a witness retry and a concurrent apply", async () => {
	const result = await runPhysical();
	const physical = [...PHYSICAL_TABLES];
	for (const side of [result.project, result.document]) {
		expect(side.shifts).toBe(1);
		expect(side.status).toEqual({ status: "APPLIED" });
		expect(side.outcomes).toEqual([{ kind: "receipt" }]);
		expect(side.before).toEqual([physical]);
		expect(side.after).toEqual([physical]);
		expect(side.before.concat(side.after)).toEqual(
			Array.from({ length: side.before.length + side.after.length }, () => physical),
		);
	}
	expect(result.project.before[0]).toEqual(result.document.before[0]);
	expect(result.project.after[0]).toEqual(result.document.after[0]);
	expect(result.project.before[0]).toEqual(result.project.after[0]);
	expect(result.project.viewers).toEqual([{ subject_id: "viewer" }]);
	expect(result.document.viewers).toEqual([{ subject_id: "docuser" }]);
	expect(result.concurrent.projectStatus).toEqual({ status: "APPLIED" });
	expect(result.concurrent.documentStatus).toEqual({ status: "APPLIED" });
	expect(result.concurrent.passes.length).toBeGreaterThanOrEqual(2);
	expect(result.concurrent.passes).toEqual(result.concurrent.passes.map(() => physical));
	expect(result.concurrent.projectViewers).toEqual([
		{ subject_id: "ada" },
		{ subject_id: "viewer" },
	]);
	expect(result.concurrent.documentViewers).toEqual([
		{ subject_id: "bea" },
		{ subject_id: "docuser" },
	]);
	expect(result.concurrent.projectOutcomes).toEqual([{ kind: "receipt" }]);
	expect(result.concurrent.documentOutcomes).toEqual([{ kind: "receipt" }]);
});

async function runPhysical() {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-physical-"));
	const path = join(directory, "db.sqlite");
	const database = new Database(path);
	const noted: string[] = [];
	database.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	database.exec(
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	database.exec(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	database.exec(
		"CREATE TABLE document (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	const state = instrument(database, noted, "once");
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(database),
	);
	const projectAllows = [
		{ effect: "allow" as const, permission: "project:read" },
		{ effect: "allow" as const, permission: "project:manage_members" },
		{ effect: "allow" as const, permission: "project:manage_invitations" },
		{ effect: "allow" as const, permission: "project:transfer_ownership" },
	] as const;
	const documentAllows = [
		{ effect: "allow" as const, permission: "document:read" },
		{ effect: "allow" as const, permission: "document:manage_members" },
		{ effect: "allow" as const, permission: "document:manage_invitations" },
		{ effect: "allow" as const, permission: "document:transfer_ownership" },
	] as const;
	const paired = definePolicy({
		resources: {
			project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
			document: {
				actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
			},
		},
		roles: {
			project_owner: { scope: "project", rules: projectAllows },
			project_manager: { scope: "project", rules: projectAllows },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			document_owner: { scope: "document", rules: documentAllows },
			document_manager: { scope: "document", rules: documentAllows },
			document_viewer: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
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
	const documentSharing = {
		memberRoles: { manager: "document_manager", viewer: "document_viewer" },
		ownershipRole: "document_owner",
		actions: {
			read: "document:read",
			manage_members: "document:manage_members",
			manage_invitations: "document:manage_invitations",
			transfer_ownership: "document:transfer_ownership",
		},
		management: {
			members: "document:manage_members",
			invitations: "document:manage_invitations",
			ownership: "document:transfer_ownership",
		},
	} as const;
	const viewer = { type: "user", id: "viewer" } as const;
	const docuser = { type: "user", id: "docuser" } as const;
	const ada = { type: "user", id: "ada" } as const;
	const bea = { type: "user", id: "bea" } as const;
	const describeResource = (type: "project" | "document") => ({
		resourceType: type,
		table: type,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type, id: String(row.id) }, [], { visibility: String(row.visibility) }),
	});
	const project = describeResource("project");
	const document = describeResource("document");
	try {
		for (const migration of createResourceSharingMigrations(project))
			await executor.query(migration.sql);
		for (const migration of createResourceSharingMigrations(document))
			await executor.query(migration.sql);
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		for (const id of [owner.id, carol.id, viewer.id, docuser.id, ada.id, bea.id])
			await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
				"w",
				id,
			]);
		await executor.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			["w", "p1", "v1", "private"],
		);
		await executor.query(
			"INSERT INTO document (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			["w", "p1", "v1", "private"],
		);
		const store = createSqlitePolicyStore({ executor });
		const documentJson = JSON.stringify(paired);
		const digest = `sha256:${createHash("sha256").update(documentJson).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document: documentJson, createdAt: at, createdBy: owner },
			audit: {
				id: "save-physical-1",
				action: "policy.version_saved",
				actor: owner,
				occurredAt: at,
			},
		});
		const pointer = await store.readActivePointer();
		const activated = await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: {
				id: "activate-physical-1",
				action: "policy.activated",
				actor: owner,
				occurredAt: at,
			},
		});
		if (activated.status !== "activated") throw new Error("policy was not activated");
		const eligibility = createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		const policyFence = createSqlitePolicyFence();
		const binding = { executor, policyFence, identity };
		const tokens = createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		);
		const seedProject = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const seedDocument = createSqliteSharingAdapter({
			executor,
			resource: document,
			lockEligibleSubjects: eligibility,
		});
		const seeded = createSharing({
			definition: defineSharing({
				policy: paired,
				resources: {
					project: { ...projectSharing, adapter: seedProject },
					document: { ...documentSharing, adapter: seedDocument },
				},
			}),
			identity,
			invitationTokens: tokens,
		}).forTenant({ tenantId: "w", actor: owner });
		expect(
			await seedProject.initializeResource({
				tenantId: "w",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await seedDocument.initializeResource({
				tenantId: "w",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await seeded.execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: carol,
				role: "manager",
				idempotencyKey: "seed-physical-project",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await seeded.execute({
				kind: "grantRole",
				resource: { type: "document", id: "p1" },
				subject: carol,
				role: "manager",
				idempotencyKey: "seed-physical-document",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		const governed = {
			evidenceSources: { identity: "none" as const, groups: "none" as const },
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => ({
				policyRevision: "1",
				tenantRoleRevision: "0",
				governanceRuleId: "rule-1",
				governanceRuleRevision: "rev-1",
				threshold: 1,
			}),
			binding,
			eligibility,
			policyFence,
			policyStore: store,
			policy: paired,
		};
		// Register project before document. Physical names still put document tables first.
		const projectGate = createSqliteGovernanceAttachment({
			...governed,
			sharing: {
				resourceType: "project",
				memberRoles: projectSharing.memberRoles,
				ownershipRole: projectSharing.ownershipRole,
				management: {
					members: projectSharing.management.members,
					ownership: projectSharing.management.ownership,
				},
			},
		});
		const documentGate = createSqliteGovernanceAttachment({
			...governed,
			sharing: {
				resourceType: "document",
				memberRoles: documentSharing.memberRoles,
				ownershipRole: documentSharing.ownershipRole,
				management: {
					members: documentSharing.management.members,
					ownership: documentSharing.management.ownership,
				},
			},
		});
		const projects = createSharing({
			definition: defineSharing({
				policy: paired,
				resources: {
					project: {
						...projectSharing,
						adapter: createSqliteSharingAdapter({
							executor,
							resource: project,
							...projectGate.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: tokens,
			governance: projectGate.attachment,
		});
		const documents = createSharing({
			definition: defineSharing({
				policy: paired,
				resources: {
					document: {
						...documentSharing,
						adapter: createSqliteSharingAdapter({
							executor,
							resource: document,
							...documentGate.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: tokens,
			governance: documentGate.attachment,
		});
		const projectOwner = projects.forTenant({ tenantId: "w", actor: owner });
		const projectCarol = projects.forTenant({ tenantId: "w", actor: carol });
		const documentOwner = documents.forTenant({ tenantId: "w", actor: owner });
		const documentCarol = documents.forTenant({ tenantId: "w", actor: carol });
		const projectGovernance = projectOwner.governance;
		const documentGovernance = documentOwner.governance;
		const projectApprover = projectCarol.governance;
		const documentApprover = documentCarol.governance;
		if (!projectGovernance || !projectApprover || !documentGovernance || !documentApprover)
			throw new Error("governance was not attached");
		const ids = governanceRequestIds("w", owner);
		const projectIncarnation = (
			await executor.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
				["w", "p1"],
			)
		).rows[0]?.incarnation_id;
		const documentIncarnation = (
			await executor.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM document_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
				["w", "p1"],
			)
		).rows[0]?.incarnation_id;
		if (!projectIncarnation || !documentIncarnation) throw new Error("missing incarnation");
		const approveGrant = async <Type extends "project" | "document">(
			request: (input: {
				requestId: string;
				resource: { readonly type: Type; readonly id: string; readonly incarnation: string };
				target: { readonly type: "user"; readonly id: string };
				kind: "grantRole";
				role: "viewer";
				expiresAt: null;
				prior: { readonly kind: "absent" };
			}) => Promise<unknown>,
			approve: (requestId: string) => Promise<unknown>,
			requestId: string,
			resourceType: Type,
			incarnation: string,
			target: { readonly type: "user"; readonly id: string },
		) => {
			expect(
				await request({
					requestId,
					resource: { type: resourceType, id: "p1", incarnation },
					target,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await approve(requestId)).toEqual({ status: "PENDING" });
		};
		const readSide = async (memberTable: string, requestId: string) => {
			const viewers = (
				await executor.query(
					`SELECT subject_id FROM ${memberTable} WHERE tenant_id = ? AND resource_id = ? AND role = ? ORDER BY subject_id`,
					["w", "p1", "viewer"],
				)
			).rows;
			const outcomes = (
				await executor.query(
					"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND request_id = ? ORDER BY attempt",
					["w", requestId],
				)
			).rows;
			return { viewers, outcomes };
		};
		const projectRequest = ids("physical-project");
		const documentRequest = ids("physical-document");
		await approveGrant(
			(input) => projectGovernance.request(input),
			(requestId) => projectApprover.approve(requestId),
			projectRequest,
			"project",
			projectIncarnation,
			viewer,
		);
		await approveGrant(
			(input) => documentGovernance.request(input),
			(requestId) => documentApprover.approve(requestId),
			documentRequest,
			"document",
			documentIncarnation,
			docuser,
		);
		const applySide = async (
			apply: (requestId: string) => Promise<unknown>,
			requestId: string,
			memberTable: string,
		) => {
			const shiftsBefore = state.shifts;
			noted.length = 0;
			state.corrupt = true;
			state.seen = 0;
			const status = await apply(requestId);
			const sqls = noted.slice();
			const attempts = nativeLockTrace(sqls, "sqlite");
			const { viewers, outcomes } = await readSide(memberTable, requestId);
			return {
				status,
				shifts: state.shifts - shiftsBefore,
				before: attempts
					.filter((attempt) => attempt.outcome === "rollback")
					.map((attempt) => attempt.projection),
				after: attempts
					.filter((attempt) => attempt.outcome === "commit")
					.map((attempt) => attempt.projection),
				viewers,
				outcomes,
			};
		};
		const projectSide = await applySide(
			(requestId) => projectGovernance.apply(requestId),
			projectRequest,
			"project_rolebook_member",
		);
		const documentSide = await applySide(
			(requestId) => documentGovernance.apply(requestId),
			documentRequest,
			"document_rolebook_member",
		);
		const projectConcurrent = ids("physical-project-concurrent");
		const documentConcurrent = ids("physical-document-concurrent");
		await approveGrant(
			(input) => projectGovernance.request(input),
			(requestId) => projectApprover.approve(requestId),
			projectConcurrent,
			"project",
			projectIncarnation,
			ada,
		);
		await approveGrant(
			(input) => documentGovernance.request(input),
			(requestId) => documentApprover.approve(requestId),
			documentConcurrent,
			"document",
			documentIncarnation,
			bea,
		);
		state.corrupt = false;
		noted.length = 0;
		const [projectStatus, documentStatus] = await within(
			Promise.all([
				projectGovernance.apply(projectConcurrent),
				documentGovernance.apply(documentConcurrent),
			]),
		);
		const passes = nativeLockTrace(noted, "sqlite").map((attempt) => attempt.projection);
		const projectRows = await readSide("project_rolebook_member", projectConcurrent);
		const documentRows = await readSide("document_rolebook_member", documentConcurrent);
		return {
			project: projectSide,
			document: documentSide,
			concurrent: {
				projectStatus,
				documentStatus,
				passes,
				projectViewers: projectRows.viewers,
				documentViewers: documentRows.viewers,
				projectOutcomes: projectRows.outcomes,
				documentOutcomes: documentRows.outcomes,
			},
		};
	} finally {
		try {
			database.close();
		} catch {
			// The executor may already have closed this file.
		}
		rmSync(directory, { recursive: true, force: true });
	}
}
