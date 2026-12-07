import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresGovernanceAttachment,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { type PgPoolSource } from "../src/pg-executor.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const one = { type: "user", id: "one" } as const;
const two = { type: "user", id: "two" } as const;
const racer = { type: "user", id: "racer" } as const;
const plain = { type: "user", id: "plain" } as const;
const late = { type: "user", id: "late" } as const;
const nora = { type: "user", id: "nora" } as const;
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
type SqlEvent = { readonly rank: LockRank; readonly role: SqlRole; readonly sql: string };
type SqlCall = { readonly sql: string; readonly values: readonly unknown[] };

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
	if (relation.endsWith("governance_consent")) return "consent";
	if (relation.endsWith("governance_approval")) return "approval";
	if (relation.endsWith("governance_request")) return "request";
	return undefined;
}
function parameter(sql: string, values: readonly unknown[], column: string): string | undefined {
	const text = sql.replace(/\s+/g, " ").toLowerCase();
	const match = new RegExp(`(?:^|[^a-z0-9_])"?${column}"?\\s*=\\s*\\$(\\d+)`).exec(text);
	const index = match?.[1];
	if (!index) return undefined;
	const value = values[Number(index) - 1];
	if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint")
		return undefined;
	return String(value);
}
function canonicalKey(rank: LockRank, sql: string, values: readonly unknown[]): string {
	const tenant =
		parameter(sql, values, "tenant_id") ?? parameter(sql, values, "workspace_id") ?? "";
	if (rank === "outcome")
		return `outcome\0${tenant}\0${parameter(sql, values, "execution_key") ?? ""}`;
	if (rank === "request" || rank === "approval" || rank === "consent")
		return `${rank}\0${tenant}\0${parameter(sql, values, "request_id") ?? ""}`;
	if (rank === "R")
		return `R\0${tenant}\0${parameter(sql, values, "resource_id") ?? parameter(sql, values, "id") ?? ""}`;
	if (rank === "G" || rank === "E") {
		const resourceId = parameter(sql, values, "resource_id");
		return resourceId === undefined ? `${rank}\0${tenant}` : `${rank}\0${tenant}\0${resourceId}`;
	}
	return `${rank}\0${tenant}`;
}
function assignRoles(statements: readonly SqlCall[], postgres: boolean): SqlEvent[] {
	const events: SqlEvent[] = [];
	const locked = new Set<LockRank>();
	const held = new Set<string>();
	let resourceReads = 0;
	for (const call of statements) {
		const sql = call.sql;
		const values = call.values;
		const rank = classifyRelation(sql);
		if (!rank) continue;
		const text = sql.replace(/\s+/g, " ").toLowerCase();
		const key = canonicalKey(rank, sql, values);
		let role: SqlRole;
		if (rank === "R") {
			const explicit =
				text.includes("select 1 as locked") || (postgres && text.includes("for update"));
			if (explicit) role = held.has(key) ? "witness" : "lock";
			else if (!held.has(key)) {
				resourceReads += 1;
				role = postgres || resourceReads === 1 ? "discovery" : "lock";
			} else role = "witness";
		} else if (rank === "G" || rank === "E") {
			const tenant = text.includes("order by resource_id");
			const explicit = !postgres || text.includes("for update");
			if (tenant && explicit) role = held.has(key) ? "witness" : "lock";
			else role = held.has(key) || locked.has(rank) ? "witness" : "discovery";
		} else if (postgres) {
			if (text.includes("for update")) role = held.has(key) ? "witness" : "lock";
			else if (held.has(key)) role = "witness";
			else role = "discovery";
		} else if (!locked.has("E")) role = "discovery";
		else role = held.has(key) ? "witness" : "lock";
		if (role === "lock") {
			locked.add(rank);
			held.add(key);
		}
		events.push({ rank, role, sql });
	}
	return events;
}
function explicitLock(sql: string): boolean {
	const text = sql.replace(/\s+/g, " ").toLowerCase();
	return text.includes("for update") || text.includes("select 1 as locked");
}
function statementHead(sql: string): string {
	return sql.replace(/\s+/g, " ").trim().toLowerCase().replace(/;$/, "");
}
function checkEvents(
	statements: readonly SqlCall[],
	postgres: boolean,
): { readonly events: readonly SqlEvent[]; readonly acquired: LockRank[] } {
	const events = assignRoles(statements, postgres);
	const acquired: LockRank[] = [];
	for (const event of events) {
		if (event.role === "discovery") {
			const index = ORDER.indexOf(event.rank);
			const highest = acquired.reduce((max, rank) => Math.max(max, ORDER.indexOf(rank)), -1);
			expect({
				rank: event.rank,
				role: event.role,
				alreadyHeld: acquired.includes(event.rank),
				inverted: highest > index,
			}).toEqual({
				rank: event.rank,
				role: event.role,
				alreadyHeld: false,
				inverted: false,
			});
			continue;
		}
		if (event.role === "witness") {
			expect({
				rank: event.rank,
				role: event.role,
				alreadyHeld: acquired.includes(event.rank),
			}).toEqual({
				rank: event.rank,
				role: event.role,
				alreadyHeld: true,
			});
			continue;
		}
		expect({
			rank: event.rank,
			role: event.role,
			alreadyHeld: acquired.includes(event.rank),
		}).toEqual({
			rank: event.rank,
			role: event.role,
			alreadyHeld: false,
		});
		const index = ORDER.indexOf(event.rank);
		const highest = acquired.reduce((max, rank) => Math.max(max, ORDER.indexOf(rank)), -1);
		expect({ rank: event.rank, index, highest, ordered: index > highest }).toEqual({
			rank: event.rank,
			index,
			highest,
			ordered: true,
		});
		acquired.push(event.rank);
	}
	return { events, acquired };
}
function assertAcquisitionOrder(statements: readonly SqlCall[], postgres = false): void {
	const { events, acquired } = checkEvents(statements, postgres);
	// PostgreSQL's first sharing projection acquisition must be the tenant-wide
	// ordered scan.  Treating a resource-local FOR UPDATE as "discovery" masked
	// the old opposite-primary deadlock: one transaction could hold project E
	// while another held document G before either reached the canonical scan.
	if (postgres) {
		expect(
			events
				.filter((event) => event.role === "lock" && (event.rank === "G" || event.rank === "E"))
				.every((event) => event.sql.toLowerCase().includes("order by resource_id")),
		).toBe(true);
	}
	const missing = (["R", "G", "E", "request", "outcome"] as const).filter(
		(rank) => !acquired.includes(rank),
	);
	const executed = statements.map(
		(call) => classifyRelation(call.sql) ?? relationOf(call.sql) ?? "unclassified",
	);
	expect({ missing, acquired, executed }).toEqual({ missing: [], acquired, executed });
	const discoveries = events.filter((event) => event.role === "discovery");
	if (discoveries.length > 0) {
		expect(events.some((event) => event.role === "discovery")).toBe(true);
		expect(discoveries.every((event) => classifyRelation(event.sql) === event.rank)).toBe(true);
	} else {
		// The saved set is locked before this attempt reads, so its first acquisition is explicit.
		const locks = events.filter((event) => event.role === "lock");
		expect(events[0]?.role).toBe("lock");
		expect(locks.every((event) => explicitLock(event.sql))).toBe(true);
	}
	expect(events.some((event) => event.role === "witness")).toBe(true);
	expect(events.filter((event) => event.role === "lock").length).toBe(acquired.length);
}

type Noted = {
	readonly connection: number;
	readonly sql: string;
	readonly values: readonly unknown[];
};

function recordingPool(pool: Pool, noted: Noted[]): PgPoolSource {
	let next = 0;
	return {
		async connect() {
			const connection = next;
			next += 1;
			const client = await pool.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					noted.push({ connection, sql, values: values ?? [] });
					const result = await client.query(sql, values);
					return {
						rows: result.rows,
						rowCount: result.rowCount,
						command: result.command,
					};
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
}
function transactionAttempts(sqls: readonly SqlCall[]): SqlCall[][] {
	const attempts: SqlCall[][] = [];
	let current: SqlCall[] | undefined;
	let sawBegin = false;
	for (const call of sqls) {
		const head = statementHead(call.sql);
		if (head === "begin" || head.startsWith("begin ") || head.startsWith("start transaction")) {
			sawBegin = true;
			current = [];
			attempts.push(current);
			continue;
		}
		if (!sawBegin || !current) continue;
		if (
			head === "commit" ||
			head.startsWith("commit ") ||
			head === "rollback" ||
			head.startsWith("rollback ") ||
			head === "end" ||
			head.startsWith("end ")
		) {
			current = undefined;
			continue;
		}
		current.push(call);
	}
	if (!sawBegin) return [sqls.slice()];
	const nonempty = attempts.filter((attempt) => attempt.length > 0);
	return nonempty.length > 0 ? nonempty : [sqls.slice()];
}
function locksOutcome(events: readonly SqlEvent[]): boolean {
	return events.some((event) => event.role === "lock" && event.rank === "outcome");
}
function assertNoted(noted: readonly Noted[], minimum: number): void {
	const grouped = new Map<number, SqlCall[]>();
	for (const item of noted) {
		const list = grouped.get(item.connection) ?? [];
		list.push({ sql: item.sql, values: item.values });
		grouped.set(item.connection, list);
	}
	let checked = 0;
	for (const sqls of grouped.values()) {
		for (const attempt of transactionAttempts(sqls)) {
			const preview = assignRoles(attempt, true);
			const governance = attempt.some((call) =>
				call.sql.toLowerCase().includes("select 1 as locked"),
			);
			if (!locksOutcome(preview)) {
				if (!governance) continue;
				const { events } = checkEvents(attempt, true);
				if (events.some((event) => event.role === "discovery")) {
					expect(events.some((event) => event.role === "discovery")).toBe(true);
					expect(
						events
							.filter((event) => event.role === "discovery")
							.every((event) => classifyRelation(event.sql) === event.rank),
					).toBe(true);
				} else {
					expect(events[0]?.role).toBe("lock");
					expect(
						events
							.filter((event) => event.role === "lock")
							.every((event) => explicitLock(event.sql)),
					).toBe(true);
				}
				continue;
			}
			assertAcquisitionOrder(attempt, true);
			checked += 1;
		}
	}
	expect(checked).toBeGreaterThanOrEqual(minimum);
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

suite("postgres governance lock order", () => {
	test("opposite resources, direct competition, and a rolled-back apply leave one receipt", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `g${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const noted: Noted[] = [];
		const pool = new Pool({
			connectionString: url,
			max: 4,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(recordingPool(pool, noted));
		const member = quoteIdentifier([schema, "member"]);
		const project = quoteIdentifier([schema, "project"]);
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				`CREATE TABLE ${member} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
			);
			await executor.query(
				`CREATE TABLE ${project} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))`,
			);
			const resource: PostgresResourceDescriptor = {
				resourceType: "project",
				table: [schema, "project"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				resourceFromRow: (row) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {
						visibility: String(row.visibility),
					}),
			};
			for (const migration of createResourceSharingMigrations(resource))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "govj" }),
			);
			for (const id of [owner.id, carol.id, one.id, two.id, racer.id, plain.id, late.id, nora.id])
				await executor.query(`INSERT INTO ${member} (organization_id, user_id) VALUES ($1, $2)`, [
					"w",
					id,
				]);
			for (const id of ["p1", "p2"])
				await executor.query(
					`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
					["w", id, "v1", "private"],
				);
			const store = createPostgresPolicyStore({ executor, schema });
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
			const eligibility = createPostgresMembershipEligibilityFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const policyFence = createPostgresPolicyFence({ schema });
			const binding = { executor, policyFence, identity };
			const seed = createPostgresSharingAdapter({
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
			const governed = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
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
				sharing: {
					resourceType: "project",
					memberRoles: sharingShape.memberRoles,
					ownershipRole: sharingShape.ownershipRole,
					management: {
						members: sharingShape.management.members,
						ownership: sharingShape.management.ownership,
					},
				},
				outbox: { tablePrefix: "govj", environmentId: "gov-env" },
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							...sharingShape,
							adapter: createPostgresSharingAdapter({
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
			const ownerGovernance = ownerTenant.governance;
			const carolGovernance = carolTenant.governance;
			const ids = governanceRequestIds("w", owner);
			const incarnation = async (resourceId: string) => {
				const row = (
					await executor.query<{ incarnation_id: string }>(
						"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
						["w", resourceId],
					)
				).rows[0]?.incarnation_id;
				if (!row) throw new Error("missing incarnation");
				return row;
			};
			const executionKey = async (requestId: string) =>
				governanceExecutionKey(
					(
						await executor.query<{ execution_key: unknown }>(
							"SELECT execution_key FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
							["w", requestId],
						)
					).rows,
					requestId,
				);
			const requestGrant = async (
				requestId: string,
				resourceId: string,
				subject: { readonly type: "user"; readonly id: string },
			) => {
				expect(
					await ownerGovernance.request({
						requestId,
						resource: {
							type: "project",
							id: resourceId,
							incarnation: await incarnation(resourceId),
						},
						target: subject,
						kind: "grantRole",
						role: "viewer",
						expiresAt: null,
						prior: { kind: "absent" },
					}),
				).toEqual({ status: "PENDING" });
				expect(await carolGovernance.approve(requestId)).toEqual({ status: "PENDING" });
			};
			const expectCommitted = async (requestId: string, resourceId: string, subjectId: string) => {
				const key = await executionKey(requestId);
				expect(
					(
						await executor.query(
							"SELECT kind FROM gov_governance_outcome WHERE tenant_id = $1 AND request_id = $2",
							["w", requestId],
						)
					).rows,
				).toEqual([{ kind: "receipt" }]);
				expect(
					(
						await executor.query(
							"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
							[key],
						)
					).rows,
				).toEqual([{ action: "member.granted" }]);
				expect(
					(
						await executor.query(
							"SELECT event_id, kind, receipt_id FROM govj_outbox_v1 WHERE event_id = $1",
							[key],
						)
					).rows,
				).toEqual([{ event_id: key, kind: "governance.grantRole", receipt_id: key }]);
				expect(
					(
						await executor.query(
							"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
							["w", resourceId, subjectId],
						)
					).rows,
				).toEqual([{ role: "viewer" }]);
			};

			const orderId = ids("order");
			await requestGrant(orderId, "p1", one);
			noted.length = 0;
			expect(await ownerGovernance.apply(orderId)).toEqual({ status: "APPLIED" });
			assertNoted(noted, 1);
			await expectCommitted(orderId, "p1", one.id);

			const right = ids("right");
			const raced = ids("raced");
			await requestGrant(right, "p2", two);
			await requestGrant(raced, "p1", racer);
			noted.length = 0;
			const [rightResult, racedResult] = await within(
				Promise.all([ownerGovernance.apply(right), ownerGovernance.apply(raced)]),
			);
			expect(rightResult).toEqual({ status: "APPLIED" });
			expect(racedResult).toEqual({ status: "APPLIED" });
			assertNoted(noted, 2);
			await expectCommitted(right, "p2", two.id);
			await expectCommitted(raced, "p1", racer.id);

			const lateId = ids("late");
			await requestGrant(lateId, "p1", late);
			noted.length = 0;
			const [direct, applied] = await within(
				Promise.all([
					ownerTenant.execute({
						kind: "grantRole",
						resource: { type: "project", id: "p1" },
						subject: plain,
						role: "viewer",
						idempotencyKey: "direct-race",
					}),
					ownerGovernance.apply(lateId),
				]),
			);
			expect(direct).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(applied).toEqual({ status: "APPLIED" });
			assertNoted(noted, 1);
			await expectCommitted(lateId, "p1", late.id);
			expect(
				(
					await executor.query(
						"SELECT subject_id FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", plain.id],
					)
				).rows,
			).toEqual([]);

			const rolled = ids("rolled");
			await requestGrant(rolled, "p2", nora);
			const rolledKey = await executionKey(rolled);
			await executor.query(
				"DROP TABLE IF EXISTS govj_actions_v1, govj_dead_v1, govj_outbox_v1 CASCADE",
			);
			noted.length = 0;
			expect(await ownerGovernance.apply(rolled)).toEqual({ status: "UNAVAILABLE" });
			expect(
				(
					await executor.query(
						"SELECT subject_id FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p2", nora.id],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query(
						"SELECT kind FROM gov_governance_outcome WHERE tenant_id = $1 AND request_id = $2",
						["w", rolled],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
						[rolledKey],
					)
				).rows,
			).toEqual([]);
			expect(
				(await executor.query("SELECT to_regclass($1) AS relation", ["govj_outbox_v1"])).rows[0]
					?.relation ?? null,
			).toBeNull();
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "govj" }),
			);
			noted.length = 0;
			expect(await ownerGovernance.apply(rolled)).toEqual({ status: "APPLIED" });
			assertNoted(noted, 1);
			await expectCommitted(rolled, "p2", nora.id);
		} finally {
			try {
				await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	});
});
