/**
 * PostgreSQL twin of the SQLite suite (ROLEBOOK-95): a governed approve, reject or apply reads and
 * locks (`FOR UPDATE`) only the resource's chain and the rows of the parties it relies on, never the
 * whole tenant. Unrelated rows, however many and however malformed, do not reach the seal; a party's
 * own off-chain rows still count toward the 256-entry binding bound; a scan past the projection row
 * cap is unavailable; a plan that grows after the lock restarts with the union locked first; and
 * concurrent seals whose plans overlap complete without a deadlock. Skips when
 * ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { GOVERNANCE_PROJECTION_ROW_CAP } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import type { PostgresEligibilityFence } from "../src/eligibility.js";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import type { PgPoolSource } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on p1 and p2, the approver
const viewer = { type: "user", id: "viewer" } as const; // requester
const dave = { type: "user", id: "dave" } as const; // a second manager on p1
const olive = { type: "user", id: "olive" } as const; // eligible, no role anywhere
const targets = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "plain"];
const people = [owner, carol, viewer, dave, olive, ...targets.map((id) => ({ type: "user", id }))];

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
 * Carol's own identity roles, off the chain. The direct check reads the same list. With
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

const projectDescriptor = (schema: string): PostgresResourceDescriptor => ({
	resourceType: "project",
	table: [schema, "project"],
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
});

type Noted = {
	readonly connection: number;
	readonly sql: string;
	readonly values: readonly unknown[];
	readonly rows: number;
	/** The SQLSTATE of a statement that failed. */
	readonly failed?: string;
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
					let result;
					try {
						result = await client.query(sql, values);
					} catch (error) {
						const code = (error as { code?: unknown }).code;
						noted.push({
							connection,
							sql,
							values: values ?? [],
							rows: 0,
							failed: typeof code === "string" ? code : "unknown",
						});
						throw error;
					}
					noted.push({
						connection,
						sql,
						values: values ?? [],
						rows: Array.isArray(result.rows) ? result.rows.length : 0,
					});
					return { rows: result.rows, rowCount: result.rowCount, command: result.command };
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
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

type Hook = (tx: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) => Promise<void>;

async function withFixture(
	work: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
	inheriting = false,
): Promise<void> {
	const url = postgresTestUrl;
	if (!url) throw new Error("postgres suite ran without a url");
	const schema = `n${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const pool = new Pool({
		connectionString: url,
		max: 4,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const noted: Noted[] = [];
	const executor = createPgExecutor(recordingPool(pool, noted));
	carolOffChain = 0;
	carolIdentical = false;
	try {
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
		await work(await createFixture(executor, schema, noted, inheriting));
	} finally {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
		} finally {
			await pool.end();
		}
	}
}

async function createFixture(
	executor: ReturnType<typeof createPgExecutor>,
	schema: string,
	noted: Noted[],
	inheriting: boolean,
) {
	const policy = inheriting ? inheritingPolicy : basePolicy;
	const q = (name: string) => quoteIdentifier([schema, name]);
	const memberTable = q("member");
	await executor.query(
		`CREATE TABLE ${memberTable} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
	);
	await executor.query(
		`CREATE TABLE ${q("project")} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, parent_id text, PRIMARY KEY (workspace_id, id))`,
	);
	await executor.query(`CREATE TABLE ${q("gov_identity_assignment")} (
	tenant_id text NOT NULL,
	subject_type text NOT NULL,
	subject_id text NOT NULL,
	role text NOT NULL,
	scope_type text NOT NULL,
	scope_id text NOT NULL,
	applies_to text NOT NULL
)`);
	const project = projectDescriptor(schema);
	for (const migration of createResourceSharingMigrations(project))
		await executor.query(migration.sql);
	for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
	await withSerializableRetry(executor, async (tx) => {
		await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
	});
	for (const person of people)
		await executor.query(`INSERT INTO ${memberTable} (organization_id, user_id) VALUES ($1, $2)`, [
			"w",
			person.id,
		]);
	for (const id of ["p1", "p2"])
		await executor.query(
			`INSERT INTO ${q("project")} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
			["w", id, "v1", "private"],
		);
	const store = createPostgresPolicyStore({ executor, schema });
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
	const eligibility: PostgresEligibilityFence = async (input) => {
		const first = input.subjects[0];
		if (hooks.onTarget && input.subjects.length === 1 && first?.id.startsWith("t"))
			await hooks.onTarget(input.executor as never);
		for (const subject of input.subjects) {
			const result = await input.executor.query(
				`SELECT user_id FROM ${memberTable} WHERE organization_id = $1 AND user_id = $2`,
				[input.tenantId, subject.id],
			);
			if (result.rows.length !== 1) return false;
		}
		return true;
	};
	const policyFence = createPostgresPolicyFence({ schema });
	const tokens = createHmacInvitationTokens(
		"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
	);
	const seedAdapter = createPostgresSharingAdapter({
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
	for (const resourceId of ["p1", "p2"]) {
		expect(
			await seedAdapter.initializeResource({
				tenantId: "w",
				resourceId,
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await plain.forTenant({ tenantId: "w", actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: resourceId },
				subject: carol,
				role: "manager",
				idempotencyKey: `seed-carol-${resourceId}`,
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	}
	expect(
		await plain.forTenant({ tenantId: "w", actor: owner }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "p1" },
			subject: dave,
			role: "manager",
			idempotencyKey: "seed-dave-p1",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	const gate = createPostgresGovernanceAttachment({
		evidenceSources: { groups: "none" },
		identityAssignmentTable: "gov_identity_assignment",
		executor,
		schema,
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
					adapter: createPostgresSharingAdapter({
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
	const incarnation = async (resourceId: string) =>
		String(
			(
				await executor.query(
					`SELECT incarnation_id FROM ${q("project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
					["w", resourceId],
				)
			).rows[0]?.incarnation_id,
		);
	const ask = async (target: string, resourceId = "p1") => {
		const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
		expect(
			await gov(viewer).request({
				requestId,
				resource: { type: "project", id: resourceId, incarnation: await incarnation(resourceId) },
				target: { type: "user", id: target },
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		return requestId;
	};
	const roleOf = async (subjectId: string, resourceId = "p1") =>
		(
			(
				await executor.query(
					`SELECT role FROM ${q("project_rolebook_member")} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
					["w", resourceId, subjectId],
				)
			).rows[0] as { role?: unknown } | undefined
		)?.role;
	const setCarolOffChain = async (count: number) => {
		carolOffChain = count;
		await executor.query(`DELETE FROM ${q("gov_identity_assignment")} WHERE subject_id = $1`, [
			carol.id,
		]);
		await executor.query(
			`INSERT INTO ${q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', 'user', $1, 'project_viewer', 'project', CASE WHEN $3::boolean THEN 'carol-same' ELSE 'carol-' || i END, 'self' FROM generate_series(0, $2::int - 1) AS i`,
			[carol.id, count, carolIdentical],
		);
	};
	/** `count` identity rows for a subject, scoped off p1's chain; `same` repeats one row. */
	const seedIdentity = async (
		subjectType: string,
		subjectId: string,
		count: number,
		same = false,
	) => {
		await executor.query(
			`INSERT INTO ${q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', $1, $2, 'project_viewer', 'project', CASE WHEN $4::boolean THEN 'same' ELSE $2 || '-' || i END, 'self' FROM generate_series(0, $3::int - 1) AS i`,
			[subjectType, subjectId, count, same],
		);
	};
	/** Projects `${prefix}-0` .. `${prefix}-${count - 1}`, for rows held off p1's chain. */
	const seedProjects = async (prefix: string, count: number) => {
		await executor.query(
			`INSERT INTO ${q("project")} (workspace_id, id, version, visibility)
SELECT 'w', $1 || '-' || i, 'v1', 'private' FROM generate_series(0, $2::int - 1) AS i ON CONFLICT DO NOTHING`,
			[prefix, count],
		);
	};
	/** `count` member rows for a user on other resources, off p1's chain. */
	const seedMembers = async (subjectId: string, count: number) => {
		await seedProjects(subjectId, count);
		await executor.query(
			`INSERT INTO ${q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', $1 || '-' || i, 'user', $1, 'viewer', now(), 'user', 'owner', NULL FROM generate_series(0, $2::int - 1) AS i`,
			[subjectId, count],
		);
	};
	/** Rows on other resources, held by other users, and malformed rows elsewhere. */
	const seedUnrelated = async (count: number) => {
		await executor.query(
			`INSERT INTO ${q("project")} (workspace_id, id, version, visibility)
SELECT 'w', id, 'v1', 'private' FROM (SELECT 'x' || i AS id FROM generate_series(0, 1999) AS i UNION ALL SELECT 'bad') AS ids`,
		);
		await executor.query(
			`INSERT INTO ${q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'x' || (i % 2000), 'user', 'u' || i, 'viewer', now(), 'user', 'owner', NULL FROM generate_series(0, $1::int - 1) AS i`,
			[count],
		);
		await executor.query(
			`INSERT INTO ${q("project_rolebook_owner")} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
SELECT 'w', 'x' || i, 'user', 'u' || i, now(), 'user', 'owner', 'inc-' || i FROM generate_series(0, 1999) AS i`,
		);
		await executor.query(
			`INSERT INTO ${q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', 'user', 'u' || i, 'project_viewer', 'project', 'x' || (i % 2000), 'self' FROM generate_series(0, $1::int - 1) AS i`,
			[count],
		);
		await executor.query(
			`INSERT INTO ${q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ('w', 'bad', 'user', 'stray', 'ghost', now(), 'user', 'owner', NULL)`,
		);
		await executor.query(
			`INSERT INTO ${q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
VALUES ('w', 'user', 'stray', 'project_viewer', 'project', 'bad', 'sideways')`,
		);
	};
	return {
		executor,
		q,
		noted,
		gov,
		ask,
		roleOf,
		setCarolOffChain,
		seedIdentity,
		seedProjects,
		seedMembers,
		seedUnrelated,
		hooks,
		ownerTenant: governed.forTenant({ tenantId: "w", actor: owner }),
	};
}

/** A read of a projection table, its name schema-qualified or not. */
const LOCKED =
	/\bfrom\s+(?:"[^"]+"\.)?"(project_rolebook_owner|project_rolebook_member|gov_identity_assignment)"/i;

suite("postgres governance narrowed projection", () => {
	test("reads and locks only the chain and the parties' rows; malformed rows elsewhere are ignored", async () => {
		await withFixture(async (fixture) => {
			await fixture.seedUnrelated(20_000);
			const granted = await fixture.ask("t1");
			fixture.noted.length = 0;
			expect(await fixture.gov(carol).approve(granted)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(granted)).toEqual({ status: "APPLIED" });
			expect(await fixture.roleOf("t1")).toBe("viewer");
			const locks = fixture.noted.filter(
				(item) => LOCKED.test(item.sql) && /for update/i.test(item.sql),
			);
			expect(locks.length).toBeGreaterThan(0);
			// Owner, member and identity rows are each locked by the narrowed scan.
			expect(new Set(locks.map((lock) => LOCKED.exec(lock.sql)?.[1]))).toEqual(
				new Set(["project_rolebook_owner", "project_rolebook_member", "gov_identity_assignment"]),
			);
			for (const lock of locks) {
				const text = lock.sql.replace(/\s+/g, " ");
				// Every row lock names the plan: chain scopes or the parties' subjects.
				expect({ text, narrowed: /unnest\(\$\d+::text\[\]/.test(text) }).toEqual({
					text,
					narrowed: true,
				});
				// The tenant holds 40k unrelated rows; the seal relies on a handful.
				expect({ text, rows: lock.rows }).toEqual({ text, rows: Math.min(lock.rows, 8) });
				const flat = lock.values.flat();
				expect(flat).toContain(carol.id);
				expect(flat).not.toContain("x1");
				expect(flat).not.toContain("bad");
			}

			const rejected = await fixture.ask("t2");
			expect(await fixture.gov(carol).reject(rejected)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(rejected)).toEqual({ status: "REJECTED" });

			// The approver's own off-chain rows are still read and counted against the bound.
			await fixture.setCarolOffChain(255);
			const within = await fixture.ask("t3");
			expect(await fixture.gov(carol).approve(within)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(within)).toEqual({ status: "APPLIED" });
			await fixture.setCarolOffChain(256);
			const over = await fixture.ask("t4");
			expect(await fixture.gov(carol).approve(over)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await fixture.gov(viewer).apply(over)).toEqual({ status: "PENDING" });
			expect(await fixture.gov({ type: "user", id: "u17" }).approve(over)).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			await fixture.setCarolOffChain(0);

			// A malformed row the seal relies on, one of the approver's own, is still unavailable.
			const blocked = await fixture.ask("t5");
			expect(await fixture.gov(carol).approve(blocked)).toEqual({ status: "PENDING" });
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
				["w", "user", carol.id, "project_viewer", "project", "elsewhere", "sideways"],
			);
			expect(await fixture.gov(viewer).apply(blocked)).toEqual({ status: "UNAVAILABLE" });
			await fixture.executor.query(
				`DELETE FROM ${fixture.q("gov_identity_assignment")} WHERE subject_id = $1`,
				[carol.id],
			);
			expect(await fixture.gov(viewer).apply(blocked)).toEqual({ status: "APPLIED" });
		});
	}, 120_000);

	test("a scan past the projection row cap is unavailable; under it the seal proceeds", async () => {
		await withFixture(async (fixture) => {
			const requestId = await fixture.ask("t1");
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'p1', 'user', 'crowd' || i, 'viewer', now(), 'user', 'owner', NULL FROM generate_series(1, $1::int) AS i`,
				[GOVERNANCE_PROJECTION_ROW_CAP + 50],
			);
			fixture.noted.length = 0;
			expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "UNAVAILABLE" });
			// Both readLive() and projection scans must stop at the overflow sentinel rather than
			// materializing every member on the oversized target.
			const memberReads = fixture.noted.filter(
				(item) => LOCKED.exec(item.sql)?.[1] === "project_rolebook_member",
			);
			expect(memberReads.length).toBeGreaterThan(0);
			for (const read of memberReads) {
				expect(read.rows).toBeLessThanOrEqual(GOVERNANCE_PROJECTION_ROW_CAP + 1);
			}
			await fixture.executor.query(
				`DELETE FROM ${fixture.q("project_rolebook_member")} WHERE subject_id LIKE 'crowd%'`,
			);
			expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
		});
	}, 120_000);

	test("a plan that grows after the lock restarts with the union locked first, within a bound", async () => {
		await withFixture(async (fixture) => {
			const attempts = () => fixture.noted.filter((item) => /^\s*begin/i.test(item.sql)).length;
			const once = await fixture.ask("t1");
			expect(await fixture.gov(carol).approve(once)).toEqual({ status: "PENDING" });
			let moved = 0;
			fixture.hooks.onTarget = async (tx) => {
				if (moved > 0) return;
				moved += 1;
				await tx.query(
					`UPDATE ${fixture.q("project")} SET parent_id = $1 WHERE workspace_id = $2 AND id = $3`,
					["p0", "w", "p1"],
				);
			};
			fixture.noted.length = 0;
			expect(await fixture.gov(viewer).apply(once)).toEqual({ status: "APPLIED" });
			expect(moved).toBe(1);
			expect(attempts()).toBe(2);
			const begins = fixture.noted
				.map((item, index) => ({ item, index }))
				.filter(({ item }) => /^\s*begin/i.test(item.sql));
			// The retry's first owner lock and first member lock both carry the grown chain.
			for (const table of ["project_rolebook_owner", "project_rolebook_member"]) {
				const firstLock = fixture.noted
					.slice(begins[1]?.index ?? 0)
					.find((item) => LOCKED.exec(item.sql)?.[1] === table && /for update/i.test(item.sql));
				expect({ table, chain: firstLock?.values.flat().includes("p0") }).toEqual({
					table,
					chain: true,
				});
			}
			expect(await fixture.roleOf("t1")).toBe("viewer");

			const restless = await fixture.ask("t2");
			expect(await fixture.gov(carol).approve(restless)).toEqual({ status: "PENDING" });
			let parent = 0;
			fixture.hooks.onTarget = async (tx) => {
				parent += 1;
				await tx.query(
					`UPDATE ${fixture.q("project")} SET parent_id = $1 WHERE workspace_id = $2 AND id = $3`,
					[`moving-${parent}`, "w", "p1"],
				);
			};
			fixture.noted.length = 0;
			expect(await fixture.gov(viewer).apply(restless)).toEqual({ status: "UNAVAILABLE" });
			expect(attempts()).toBe(4);
			fixture.hooks.onTarget = undefined;
			expect(await fixture.roleOf("t2")).toBeUndefined();
			expect(await fixture.gov(viewer).apply(restless)).toEqual({ status: "APPLIED" });
		});
	}, 120_000);

	test("concurrent seals whose plans overlap, and a racing direct write, finish without a deadlock", async () => {
		await withFixture(async (fixture) => {
			await fixture.seedUnrelated(2_000);
			const onP1 = await fixture.ask("t1", "p1");
			const onP2 = await fixture.ask("t2", "p2");
			const later = await fixture.ask("t3", "p1");
			expect(await fixture.gov(carol).approve(onP1)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(carol).approve(onP2)).toEqual({ status: "PENDING" });
			// Both applies lock carol's and the owner's rows on p1 and p2; a third seal approves
			// on p1 while a direct grant races them on the same resource.
			const [first, second, approved, direct] = await within(
				Promise.all([
					fixture.gov(viewer).apply(onP1),
					fixture.gov(viewer).apply(onP2),
					fixture.gov(carol).approve(later),
					fixture.ownerTenant.execute({
						kind: "grantRole",
						resource: { type: "project", id: "p1" },
						subject: { type: "user", id: "plain" },
						role: "viewer",
						idempotencyKey: "direct-race",
					}),
				]),
			);
			expect({ first, second, approved, direct }).toEqual({
				first: { status: "APPLIED" },
				second: { status: "APPLIED" },
				approved: { status: "PENDING" },
				direct: { ok: false, code: "GOVERNANCE_REQUIRED" },
			});
			expect(await within(fixture.gov(viewer).apply(later))).toEqual({ status: "APPLIED" });
			expect(await fixture.roleOf("t1", "p1")).toBe("viewer");
			expect(await fixture.roleOf("t2", "p2")).toBe("viewer");
			expect(await fixture.roleOf("t3", "p1")).toBe("viewer");
			// No statement failed on a deadlock; a serialization failure is retried, never a deadlock.
			expect(fixture.noted.filter((item) => item.failed === "40P01")).toEqual([]);
			// Inside every attempt the first owner lock comes before the first member lock: the shared
			// acquisition order. (The reader then re-takes rows the attempt already holds.)
			const byConnection = new Map<number, Noted[]>();
			for (const item of fixture.noted) {
				const list = byConnection.get(item.connection) ?? [];
				list.push(item);
				byConnection.set(item.connection, list);
			}
			let attempts = 0;
			for (const statements of byConnection.values()) {
				let first: { owner?: number; member?: number } = {};
				const close = () => {
					if (first.member === undefined) return;
					attempts += 1;
					const owner = first.owner;
					expect({
						owner,
						member: first.member,
						ordered: owner !== undefined && owner < first.member,
					}).toEqual({ owner, member: first.member, ordered: true });
				};
				statements.forEach((item, index) => {
					if (/^\s*(begin|commit|rollback)/i.test(item.sql)) {
						close();
						first = {};
						return;
					}
					if (!/for update/i.test(item.sql)) return;
					const table = LOCKED.exec(item.sql)?.[1];
					if (table === "project_rolebook_owner") first.owner ??= index;
					if (table === "project_rolebook_member") first.member ??= index;
				});
				close();
			}
			expect(attempts).toBeGreaterThanOrEqual(4);
		});
	}, 120_000);
	test("identical identity rows each count, in a party's own read and in the group probe", async () => {
		await withFixture(async (fixture) => {
			carolIdentical = true;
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

			// 257 copies of one team row elsewhere fill the group probe under `groups: "none"`.
			await fixture.seedIdentity("team", "crowd", 257, true);
			const unseen = await fixture.ask("t3");
			expect(await fixture.gov(carol).approve(unseen)).toEqual({ status: "UNKNOWN_REQUEST" });
			await fixture.executor.query(
				`DELETE FROM ${fixture.q("gov_identity_assignment")} WHERE subject_type = 'team'`,
			);
			await fixture.seedIdentity("team", "crowd", 255, true);
			expect(await fixture.gov(carol).approve(unseen)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(unseen)).toEqual({ status: "APPLIED" });
			// Distinct team rows past the probe saturate it the same way.
			await fixture.seedIdentity("team", "many", 400);
			const saturated = await fixture.ask("t4");
			expect(await fixture.gov(carol).approve(saturated)).toEqual({ status: "UNKNOWN_REQUEST" });
		});
	}, 120_000);

	test("many off-chain rows are bounded per principal: refused, never unavailable", async () => {
		await withFixture(async (fixture) => {
			const many = GOVERNANCE_PROJECTION_ROW_CAP + 1000;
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

			// The recorded approver grows past the cap too: over the binding bound she no longer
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

			// The resource owner owns thousands of other resources: one owner row per table says
			// which types it owns, so its seals proceed and lock only that row.
			await fixture.seedProjects("owned", many);
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("project_rolebook_owner")} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
SELECT 'w', 'owned-' || i, 'user', $1, now(), 'user', 'owner', 'inc-owned-' || i FROM generate_series(0, $2::int - 1) AS i`,
				[owner.id, many],
			);
			fixture.noted.length = 0;
			expect(await fixture.gov(dave).approve(fresh)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(fresh)).toEqual({ status: "APPLIED" });
			expect(await fixture.roleOf("t2")).toBe("viewer");
			for (const lock of fixture.noted.filter(
				(item) =>
					LOCKED.exec(item.sql)?.[1] === "project_rolebook_owner" && /for update/i.test(item.sql),
			))
				expect(lock.rows).toBeLessThanOrEqual(8);
		});
	}, 180_000);
	test("a live team membership off the plan leaves an inheriting resource's parties unconfirmed", async () => {
		for (const inheriting of [false, true])
			await withFixture(async (fixture) => {
				// A team holds a role on a resource the seal never reads: off p1's chain, held by nobody
				// in the plan. An inheriting proof reads a party's rows anywhere, and under
				// `groups: "none"` that team may be any party's.
				await fixture.seedProjects("elsewhere", 1);
				const teamRow = (expiresAt: Date | null) =>
					fixture.executor.query(
						`INSERT INTO ${fixture.q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ('w', 'elsewhere-0', 'team', 'crew', 'viewer', now(), 'user', 'owner', $1)`,
						[expiresAt],
					);
				await teamRow(null);
				const requestId = await fixture.ask("t1");
				const answer = await fixture.gov(carol).approve(requestId);
				expect({ inheriting, answer }).toEqual({
					inheriting,
					answer: { status: inheriting ? "UNKNOWN_REQUEST" : "PENDING" },
				});
				if (!inheriting) return;
				// An expired membership is no membership: she is confirmed again.
				await fixture.executor.query(
					`DELETE FROM ${fixture.q("project_rolebook_member")} WHERE subject_type = 'team'`,
				);
				await teamRow(new Date(at.getTime() - 60_000));
				expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
				expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
			}, inheriting);
	}, 120_000);

	test("expired off-chain memberships cannot crowd live rows out of the 257-row per-principal cap", async () => {
		await withFixture(async (fixture) => {
			const expiredCount = 260;
			const liveCount = 260;
			await fixture.seedProjects("aaa-exp", expiredCount);
			await fixture.seedProjects("zzz-live", liveCount);
			const expiredAt = new Date(at.getTime() - 60_000);
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'aaa-exp-' || i, 'user', $1, 'viewer', now(), 'user', 'owner', $2 FROM generate_series(0, $3::int - 1) AS i`,
				[carol.id, expiredAt, expiredCount],
			);
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("project_rolebook_member")} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT 'w', 'zzz-live-' || i, 'user', $1, 'viewer', now(), 'user', 'owner', NULL FROM generate_series(0, $2::int - 1) AS i`,
				[carol.id, liveCount],
			);
			const requestId = await fixture.ask("t1");
			expect(await fixture.gov(carol).approve(requestId)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await fixture.gov(dave).approve(requestId)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(requestId)).toEqual({ status: "APPLIED" });
			expect(await fixture.roleOf("t1")).toBe("viewer");
		}, true);
	}, 120_000);

	test("a partitioned identity table spanning two partitions does not collide on ctid", async () => {
		await withFixture(async (fixture) => {
			await fixture.executor.query(`DROP TABLE ${fixture.q("gov_identity_assignment")}`);
			await fixture.executor.query(`CREATE TABLE ${fixture.q("gov_identity_assignment")} (
	tenant_id text NOT NULL,
	subject_type text NOT NULL,
	subject_id text NOT NULL,
	role text NOT NULL,
	scope_type text NOT NULL,
	scope_id text NOT NULL,
	applies_to text NOT NULL
) PARTITION BY LIST (scope_type)`);
			await fixture.executor.query(
				`CREATE TABLE ${fixture.q("gov_identity_assignment_project")} PARTITION OF ${fixture.q("gov_identity_assignment")} FOR VALUES IN ('project')`,
			);
			await fixture.executor.query(
				`CREATE TABLE ${fixture.q("gov_identity_assignment_org")} PARTITION OF ${fixture.q("gov_identity_assignment")} FOR VALUES IN ('org')`,
			);
			// Carol holds 1 off-chain row in the 'project' partition (ctid (0,1)); an unrelated team
			// holds 254 rows in the 'org' partition starting at ctid (0,1). Total possible count for
			// carol is 1 (manager on p1) + 1 (project partition) + 254 (org partition) = 256, within
			// bound ONLY if (tableoid, ctid) keeps partition B's (0,1) from leaking into the main scan
			// and being double-counted by the group probe.
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES ('w', 'user', $1, 'project_viewer', 'project', 'elsewhere', 'self')`,
				[carol.id],
			);
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to)
SELECT 'w', 'team', 'part-team', 'project_viewer', 'org', 'org-' || i, 'self' FROM generate_series(1, 254) AS i`,
			);
			const within = await fixture.ask("t1");
			expect(await fixture.gov(carol).approve(within)).toEqual({ status: "PENDING" });
			expect(await fixture.gov(viewer).apply(within)).toEqual({ status: "APPLIED" });

			// One more team row in the 'org' partition brings the possible count to 257 -> unconfirmed.
			await fixture.executor.query(
				`INSERT INTO ${fixture.q("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES ('w', 'team', 'part-team', 'project_viewer', 'org', 'org-255', 'self')`,
			);
			const over = await fixture.ask("t2");
			expect(await fixture.gov(carol).approve(over)).toEqual({ status: "UNKNOWN_REQUEST" });
		});
	}, 120_000);
});
