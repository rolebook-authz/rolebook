import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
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
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import { governanceRequestIds } from "./governance-request-fixture.js";
import { APPLICATION_SCHEMA, resource } from "./support.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const one = { type: "user", id: "one" } as const;
const two = { type: "user", id: "two" } as const;
const racer = { type: "user", id: "racer" } as const;
const plain = { type: "user", id: "plain" } as const;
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
	memberRoles: {
		manager: "project_manager",
		editor: "project_viewer",
		viewer: "project_viewer",
	},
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
const ORDER = ["R", "G", "E", "I", "request", "approval", "consent", "outcome"] as const;
type LockRank = (typeof ORDER)[number];
type SqlRole = "discovery" | "lock" | "witness";
type SqlEvent = { readonly rank: LockRank; readonly role: SqlRole };

function relationOf(sql: string): string | undefined {
	const text = sql.replace(/\s+/g, " ").trim().toLowerCase();
	const match =
		/\bfrom\s+((?:(?:"[^"]+"|[a-z_][a-z0-9_]*)\s*\.\s*)*(?:"[^"]+"|[a-z_][a-z0-9_]*))/.exec(text);
	const raw = match?.[1];
	if (!raw) return undefined;
	const parts = raw.split(".").map((part) => part.replaceAll('"', "").trim());
	return parts[parts.length - 1];
}
function classifyRelation(sql: string): LockRank | undefined {
	const text = sql.replace(/\s+/g, " ").trim().toLowerCase();
	if (!text.startsWith("select")) return undefined;
	const relation = relationOf(text);
	if (!relation) return undefined;
	if (relation === "project" && (text.includes("limit 1") || text.includes("select 1 as locked")))
		return "R";
	if (relation.endsWith("rolebook_owner")) return "G";
	if (relation.endsWith("rolebook_member")) return "E";
	if (relation.endsWith("identity_assignment")) return "I";
	if (relation.endsWith("governance_outcome")) return "outcome";
	if (relation.endsWith("governance_owner_consent")) return "consent";
	if (relation.endsWith("governance_approval")) return "approval";
	if (relation.endsWith("governance_request")) return "request";
	return undefined;
}
function assignRoles(statements: readonly string[], postgres: boolean): SqlEvent[] {
	const events: SqlEvent[] = [];
	const locked = new Set<LockRank>();
	let resourceReads = 0;
	for (const sql of statements) {
		const rank = classifyRelation(sql);
		if (!rank) continue;
		const text = sql.replace(/\s+/g, " ").toLowerCase();
		let role: SqlRole;
		if (rank === "R") {
			const explicit =
				text.includes("select 1 as locked") || (postgres && text.includes("for update"));
			if (explicit) role = locked.has("R") ? "witness" : "lock";
			else if (!locked.has("R")) {
				resourceReads += 1;
				role = postgres || resourceReads === 1 ? "discovery" : "lock";
			} else role = "witness";
		} else if (rank === "G" || rank === "E") {
			const tenant = text.includes("order by resource_id");
			const explicit = !postgres || text.includes("for update");
			if (tenant && explicit) role = locked.has(rank) ? "witness" : "lock";
			else role = locked.has(rank) ? "witness" : "discovery";
		} else if (postgres) {
			if (!text.includes("for update")) role = "discovery";
			else role = locked.has(rank) ? "witness" : "lock";
		} else if (!locked.has("E")) role = "discovery";
		else role = locked.has(rank) ? "witness" : "lock";
		if (role === "lock") locked.add(rank);
		events.push({ rank, role });
	}
	return events;
}
function assertAcquisitionOrder(statements: readonly string[], postgres = false): void {
	const events = assignRoles(statements, postgres);
	const acquired: LockRank[] = [];
	for (const event of events) {
		if (event.role === "discovery") {
			expect(acquired.includes(event.rank)).toBe(false);
			continue;
		}
		if (event.role === "witness") {
			expect(acquired.includes(event.rank)).toBe(true);
			continue;
		}
		expect(acquired.includes(event.rank)).toBe(false);
		const index = ORDER.indexOf(event.rank);
		const highest = acquired.reduce((max, rank) => Math.max(max, ORDER.indexOf(rank)), -1);
		expect(index).toBeGreaterThan(highest);
		acquired.push(event.rank);
	}
	const missing = (["R", "G", "E", "request", "approval", "consent", "outcome"] as const).filter(
		(rank) => !acquired.includes(rank),
	);
	const executed = statements.map(
		(sql) => classifyRelation(sql) ?? relationOf(sql) ?? "unclassified",
	);
	expect({ missing, acquired, executed }).toEqual({ missing: [], acquired, executed });
	expect(events.some((event) => event.role === "discovery")).toBe(true);
	expect(events.some((event) => event.role === "witness")).toBe(true);
	expect(events.filter((event) => event.role === "lock").length).toBe(acquired.length);
}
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
async function harness(executor: ParameterizedSqliteExecutor) {
	await applyPolicyStoreMigrations(executor);
	await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
	const store = createSqlitePolicyStore({ executor });
	const document = JSON.stringify(policy);
	const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
	await store.saveVersion({
		version: { digest, document, createdAt: at, createdBy: owner },
		audit: { id: "save-lock-1", action: "policy.version_saved", actor: owner, occurredAt: at },
	});
	const pointer = await store.readActivePointer();
	const activated = await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: owner,
		audit: { id: "activate-lock-1", action: "policy.activated", actor: owner, occurredAt: at },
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
	for (const resourceId of ["p1", "p2"]) {
		expect(
			await seed.initializeResource({
				tenantId: "w",
				resourceId,
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await seeded.execute({
				kind: "grantRole",
				resource: { type: "project", id: resourceId },
				subject: carol,
				role: "manager",
				idempotencyKey: `seed-${resourceId}`,
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	}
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
	const incarnation = async (resourceId: string) => {
		const row = (
			await executor.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
				["w", resourceId],
			)
		).rows[0]?.incarnation_id;
		if (!row) throw new Error("missing incarnation");
		return row;
	};
	return {
		ownerTenant,
		ownerGovernance: ownerTenant.governance,
		carolGovernance: carolTenant.governance,
		incarnation,
		ids: governanceRequestIds("w", owner),
		executor,
	};
}
function openDatabase(): { path: string; database: Database; dispose(): void } {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-lock-"));
	const path = join(directory, "db.sqlite");
	const database = new Database(path);
	database.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	for (const statement of APPLICATION_SCHEMA) database.run(statement);
	for (const migration of createResourceSharingMigrations(resource)) database.run(migration.sql);
	for (const id of [owner.id, carol.id, one.id, two.id, racer.id, plain.id])
		database.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", ["w", id]);
	for (const id of ["p1", "p2"])
		database.run(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			["w", id, "v1", "private"],
		);
	return {
		path,
		database,
		dispose() {
			try {
				database.close();
			} catch {
				// already closed before the worker executor opened the file
			}
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
test("sqlite governed apply acquires R then G then E then request then outcome", async () => {
	const opened = openDatabase();
	const statements: string[] = [];
	const seen = new WeakSet<object>();
	const nativePrepare = opened.database.prepare.bind(opened.database);
	const nativeQuery = opened.database.query.bind(opened.database);
	function noteExecution<ReturnType, ParamsType extends SQLQueryBindings[]>(
		statement: Statement<ReturnType, ParamsType>,
		sql: string,
	): Statement<ReturnType, ParamsType> {
		if (seen.has(statement)) return statement;
		seen.add(statement);
		const all = statement.all;
		const get = statement.get;
		const run = statement.run;
		const values = statement.values;
		statement.all = function (...params: ParamsType) {
			statements.push(sql);
			return all.apply(this, params);
		};
		statement.get = function (...params: ParamsType) {
			statements.push(sql);
			return get.apply(this, params);
		};
		statement.run = function (...params: ParamsType) {
			statements.push(sql);
			return run.apply(this, params);
		};
		statement.values = function (...params: ParamsType) {
			statements.push(sql);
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
	opened.database.prepare = prepare;
	opened.database.query = query;
	const executor = createBunSqliteExecutor(
		// Fault injection: the test keeps the handle (see retained-handle.mjs).
		() => retainedHandleForFaultInjection(opened.database),
	);
	try {
		const { ownerGovernance, carolGovernance, incarnation, ids } = await harness(executor);
		const requestId = ids("order");
		expect(
			await ownerGovernance.request({
				requestId,
				resource: { type: "project", id: "p1", incarnation: await incarnation("p1") },
				target: one,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(await carolGovernance.approve(requestId)).toEqual({ status: "PENDING" });
		statements.length = 0;
		expect(await ownerGovernance.apply(requestId)).toEqual({ status: "APPLIED" });
		assertAcquisitionOrder(statements);
		const outcomes = await executor.query(
			"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND request_id = ?",
			["w", requestId],
		);
		expect(outcomes.rows).toEqual([{ kind: "receipt" }]);
	} finally {
		opened.dispose();
	}
});
test("sqlite opposite resources and a direct mutation finish without a partial outcome", async () => {
	const opened = openDatabase();
	opened.database.close();
	const executor = createBunSqliteQueryExecutor({ filename: opened.path, maxConnections: 2 });
	try {
		const { ownerTenant, ownerGovernance, carolGovernance, incarnation, ids } =
			await harness(executor);
		const left = ids("left");
		const right = ids("right");
		const raced = ids("raced");
		const resourceFor = async (resourceId: string) => ({
			type: "project" as const,
			id: resourceId,
			incarnation: await incarnation(resourceId),
		});
		expect(
			await ownerGovernance.request({
				requestId: left,
				resource: await resourceFor("p1"),
				target: one,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(
			await ownerGovernance.request({
				requestId: right,
				resource: await resourceFor("p2"),
				target: two,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(
			await ownerGovernance.request({
				requestId: raced,
				resource: await resourceFor("p1"),
				target: racer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(await carolGovernance.approve(left)).toEqual({ status: "PENDING" });
		expect(await carolGovernance.approve(right)).toEqual({ status: "PENDING" });
		expect(await carolGovernance.approve(raced)).toEqual({ status: "PENDING" });
		const [leftResult, rightResult] = await within(
			Promise.all([ownerGovernance.apply(left), ownerGovernance.apply(right)]),
		);
		expect(leftResult).toEqual({ status: "APPLIED" });
		expect(rightResult).toEqual({ status: "APPLIED" });
		const [direct, applied] = await within(
			Promise.all([
				ownerTenant.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: plain,
					role: "viewer",
					idempotencyKey: "direct-race",
				}),
				ownerGovernance.apply(raced),
			]),
		);
		expect(direct).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
		expect(applied).toEqual({ status: "APPLIED" });
		const members = await executor.query(
			"SELECT resource_id, subject_id FROM project_rolebook_member WHERE tenant_id = ? AND subject_id IN (?, ?, ?, ?) ORDER BY resource_id, subject_id",
			["w", one.id, two.id, racer.id, plain.id],
		);
		expect(members.rows).toEqual([
			{ resource_id: "p1", subject_id: one.id },
			{ resource_id: "p1", subject_id: racer.id },
			{ resource_id: "p2", subject_id: two.id },
		]);
		const outcomes = await executor.query<{ request_id: string; kind: string }>(
			"SELECT request_id, kind FROM gov_governance_outcome WHERE tenant_id = ? AND request_id IN (?, ?, ?)",
			["w", left, right, raced],
		);
		expect(
			[...outcomes.rows].sort((leftRow, rightRow) =>
				leftRow.request_id.localeCompare(rightRow.request_id),
			),
		).toEqual(
			[
				{ request_id: left, kind: "receipt" },
				{ request_id: right, kind: "receipt" },
				{ request_id: raced, kind: "receipt" },
			].sort((leftRow, rightRow) => leftRow.request_id.localeCompare(rightRow.request_id)),
		);
	} finally {
		await executor.close();
		opened.dispose();
	}
});
