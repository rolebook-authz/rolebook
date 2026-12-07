/**
 * PostgreSQL mirror of the SQLite ROLEBOOK-98 review fixture: a flat project `p1`, a flat
 * document `d1` under it, a bound group graph with teams `ops` and `core` (the owner belongs to
 * `core`), and one governance attachment per resource type on one binding, in a schema of its own.
 * Governance reads the database clock (`clock_timestamp()`), so a test that needs an expiry to pass
 * waits for it.
 */
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource, type RolebookPolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type GovernedSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import type { PostgresEligibilityFence } from "../src/eligibility.js";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import { postgresGroupGraphProfile, postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresGovernanceSharingConfig,
	type PostgresResourceDescriptor,
} from "../src/index.js";

type Ref = { readonly type: string; readonly id: string };

export const owner = { type: "user", id: "owner" } as const;
/** Manager of the parent project p1 only. */
export const carol = { type: "user", id: "carol" } as const;
/** Second manager of p1. */
export const nora = { type: "user", id: "nora" } as const;
/** Manager of the document d1 only. */
export const dora = { type: "user", id: "dora" } as const;
/** Eligible tenant member with no membership anywhere: the requester. */
export const viewer = { type: "user", id: "viewer" } as const;
export const docuser = { type: "user", id: "docuser" } as const;
export const heir = { type: "user", id: "heir" } as const;
/** Eligible tenant member with no authority anywhere. */
export const eve = { type: "user", id: "eve" } as const;
export const lapsed = { type: "user", id: "lapsed" } as const;
/** A team the owner is not in. */
export const ops = { type: "team", id: "ops" } as const;
/** A team the owner belongs to. */
export const core = { type: "team", id: "core" } as const;
const people = [owner, carol, nora, dora, viewer, docuser, heir, eve, lapsed, ops, core];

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

export const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
		document: {
			parent: "project",
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		// Carries the document rules too: an inheriting document would honour them, a flat one never.
		project_manager: { scope: "project", rules: [...projectAllows, ...documentAllows] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		// Deny-carrying: on a team it reaches every member, so it belongs to the owner.
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		document_owner: { scope: "document", rules: documentAllows },
		document_manager: { scope: "document", rules: documentAllows },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

const projectSharing = {
	memberRoles: { manager: "project_manager", viewer: "project_viewer", blocked: "project_blocked" },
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

const projectDescriptor = (schema: string): PostgresResourceDescriptor => ({
	resourceType: "project",
	table: [schema, "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
});
const documentDescriptor = (schema: string): PostgresResourceDescriptor => ({
	resourceType: "document",
	table: [schema, "document"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "project", id: String(row.project_id) }],
			{ visibility: String(row.visibility) },
		),
});

const DESCRIPTOR = `sha256:${"cd".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: DESCRIPTOR,
};

const rule = {
	policyRevision: "1",
	tenantRoleRevision: "0",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

/** A membership row with its expiry as epoch milliseconds, `null` for none. */
export interface ReviewMember {
	readonly role: string;
	readonly expires_at: number | null;
}

export interface ReviewFixture {
	readonly projects: (actor: Ref) => GovernedSharing;
	readonly documents: (actor: Ref) => GovernedSharing;
	readonly incarnation: (type: "project" | "document", id: string) => Promise<string>;
	readonly ownershipRevision: (type: "project" | "document", id: string) => Promise<string>;
	readonly member: (
		type: "project" | "document",
		id: string,
		subject: Ref,
	) => Promise<ReviewMember | undefined>;
	readonly insertMember: (
		type: "project" | "document",
		id: string,
		subject: Ref,
		role: string,
		expiresAt: number | null,
	) => Promise<void>;
	readonly seedUninitializedProject: (id: string) => Promise<void>;
	readonly seedManyMembers: (
		type: "project" | "document",
		id: string,
		count: number,
	) => Promise<void>;
	readonly ownerOf: (type: "project" | "document", id: string) => Promise<string | undefined>;
	readonly requestRow: (requestId: string) => Promise<readonly unknown[]>;
	readonly decisions: (requestId: string) => Promise<readonly unknown[]>;
	readonly outcomes: (requestId: string) => Promise<readonly unknown[]>;
	readonly queries: string[];
	readonly close: () => Promise<void>;
}

export async function reviewFixture(
	url: string,
	options: { readonly policy?: RolebookPolicy } = {},
): Promise<ReviewFixture> {
	const activePolicy = options.policy ?? policy;
	const schema = `s${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const pool = new Pool({
		connectionString: url,
		max: 2,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const rawExecutor = createPgExecutor(pool);
	const queries: string[] = [];
	const executor: typeof rawExecutor = {
		query: (sql, values) => {
			queries.push(sql);
			return rawExecutor.query(sql, values);
		},
		transaction: (txOptions, operation) =>
			rawExecutor.transaction(txOptions, (tx) =>
				operation({
					...tx,
					query: (sql, values) => {
						queries.push(sql);
						return tx.query(sql, values);
					},
				}),
			),
	};
	const table = (name: string) => quoteIdentifier([schema, name]);
	const close = async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
		} finally {
			await pool.end();
		}
	};
	const at = new Date();
	try {
		const project = projectDescriptor(schema);
		const document = documentDescriptor(schema);
		await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
		await executor.query(
			`CREATE TABLE ${table("member")} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
		);
		await executor.query(
			`CREATE TABLE ${table("project")} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))`,
		);
		await executor.query(
			`CREATE TABLE ${table("document")} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, project_id text NOT NULL, PRIMARY KEY (workspace_id, id))`,
		);
		await executor.query(
			`CREATE TABLE ${table("gov_direct_group")} (tenant_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, group_type text NOT NULL, group_id text NOT NULL)`,
		);
		for (const migration of createResourceSharingMigrations(project))
			await executor.query(migration.sql);
		for (const migration of createResourceSharingMigrations(document))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await withSerializableRetry(executor, async (tx) => {
			await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
		});
		const profile = { schema, prefix: "ggraph" };
		for (const migration of createHierarchyControlMigrations(profile))
			await executor.query(migration.sql);
		for (const person of people)
			await executor.query(
				`INSERT INTO ${table("member")} (organization_id, user_id) VALUES ($1, $2)`,
				["w", person.id],
			);
		await executor.query(
			`INSERT INTO ${table("project")} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
			["w", "p1", "v1", "private"],
		);
		await executor.query(
			`INSERT INTO ${table("document")} (workspace_id, id, version, visibility, project_id) VALUES ($1, $2, $3, $4, $5)`,
			["w", "d1", "v1", "private", "p1"],
		);
		await executor.query(
			`INSERT INTO ${table("gov_direct_group")} (tenant_id, subject_type, subject_id, group_type, group_id) VALUES ($1, $2, $3, $4, $5)`,
			["w", "user", owner.id, "team", core.id],
		);

		const store = createPostgresPolicyStore({ executor, schema });
		const documentJson = JSON.stringify(activePolicy);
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
		if (activated.status !== "activated") throw new Error("policy was not activated");

		const tables = hierarchyControlTables(profile);
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await postgresHierarchySession(tx, tables).ensureBarrier("w", "exclusive");
			const graphProfile = postgresGroupGraphProfile(tables, "w", "team", "registry_incarnation");
			if (!graphProfile) throw new Error("graph profile unavailable");
			const graphStore = postgresGroupGraphStore(tx, tables, graphProfile);
			const registry = {
				async readEndpoint(group: { type: string; id: string }) {
					return group.type === "team" && ["ops", "core", "root"].includes(group.id)
						? { present: true as const, incarnation: "1" }
						: { present: false as const };
				},
			};
			const held = (action: "activate" | "link", barrier: "shared" | "exclusive" = "shared") =>
				Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
			const graphActivated = await applyGroupGraphActivation(
				{ store: graphStore, profile: graphProfile, held: held("activate", "exclusive") },
				{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
			);
			if (graphActivated.status !== "applied") throw new Error(JSON.stringify(graphActivated));
			for (const child of ["ops", "core"]) {
				const linked = await applyGroupGraphLink(
					{ store: graphStore, profile: graphProfile, held: held("link"), registry },
					{ type: "team", id: child },
					{ type: "team", id: "root" },
				);
				if (linked.status !== "applied") throw new Error(JSON.stringify(linked));
			}
		});

		const eligibility: PostgresEligibilityFence = async (input) => {
			for (const subject of input.subjects) {
				const result = await input.executor.query(
					`SELECT user_id FROM ${table("member")} WHERE organization_id = $1 AND user_id = $2`,
					[input.tenantId, subject.id],
				);
				if (result.rows.length !== 1) return false;
			}
			return true;
		};
		const policyFence = createPostgresPolicyFence({ schema });
		const binding = { executor, policyFence, identity };
		const tokens = createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		);

		const seedProject = createPostgresSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const seedDocument = createPostgresSharingAdapter({
			executor,
			resource: document,
			lockEligibleSubjects: eligibility,
		});
		const seeded = createSharing({
			definition: defineSharing({
				policy: activePolicy,
				resources: {
					project: { ...projectSharing, adapter: seedProject },
					document: { ...documentSharing, adapter: seedDocument },
				},
			}),
			identity,
			invitationTokens: tokens,
		}).forTenant({ tenantId: "w", actor: owner });
		for (const [adapter, id] of [
			[seedProject, "p1"],
			[seedDocument, "d1"],
		] as const)
			if (
				(await adapter.initializeResource({
					tenantId: "w",
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: at,
				})) !== "applied"
			)
				throw new Error(`could not initialize ${id}`);
		for (const [type, subject, role] of [
			["project", carol, "manager"],
			["project", nora, "manager"],
			["document", dora, "manager"],
		] as const) {
			const seededGrant = await seeded.execute({
				kind: "grantRole",
				resource: { type, id: type === "project" ? "p1" : "d1" },
				subject,
				role,
				idempotencyKey: `seed-${type}-${subject.id}`,
			});
			if (!seededGrant.ok) throw new Error(`seed ${subject.id}: ${JSON.stringify(seededGrant)}`);
		}

		const groupGraph = {
			tables,
			teamType: "team",
			identityStability: "registry_incarnation" as const,
			directTable: "gov_direct_group",
		};
		const attach = (sharing: PostgresGovernanceSharingConfig) =>
			createPostgresGovernanceAttachment({
				executor,
				schema,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => rule,
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy: activePolicy,
				sharing,
				groupGraph,
				evidenceSources: { identity: "none" },
			});
		const projectGate = attach({
			resourceType: "project",
			memberRoles: projectSharing.memberRoles,
			ownershipRole: "project_owner",
			management: {
				members: projectSharing.management.members,
				ownership: projectSharing.management.ownership,
			},
		});
		// Flat: no `inheritingTypes`, so the parent project's memberships never reach d1.
		const documentGate = attach({
			resourceType: "document",
			memberRoles: documentSharing.memberRoles,
			ownershipRole: "document_owner",
			management: {
				members: documentSharing.management.members,
				ownership: documentSharing.management.ownership,
			},
		});
		const projects = createSharing({
			definition: defineSharing({
				policy: activePolicy,
				resources: {
					project: {
						...projectSharing,
						adapter: createPostgresSharingAdapter({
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
				policy: activePolicy,
				resources: {
					document: {
						...documentSharing,
						adapter: createPostgresSharingAdapter({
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
		const governed = (instance: typeof projects) => (actor: Ref) => {
			const governance = instance.forTenant({ tenantId: "w", actor }).governance;
			if (!governance) throw new Error("governance was not attached");
			return governance;
		};
		const first = async (sql: string, values: readonly (string | number | null)[]) =>
			(await executor.query(sql, [...values])).rows[0] as
				| Readonly<Record<string, unknown>>
				| undefined;
		const executionKey = async (requestId: string) =>
			(
				await first(
					`SELECT execution_key FROM ${table("gov_governance_request")} WHERE tenant_id = $1 AND request_id = $2`,
					["w", requestId],
				)
			)?.execution_key;
		const millis = (value: unknown): number | null =>
			value === null || value === undefined
				? null
				: value instanceof Date
					? value.getTime()
					: Date.parse(String(value));
		return {
			projects: governed(projects),
			documents: governed(documents),
			async incarnation(type, id) {
				const row = await first(
					`SELECT incarnation_id FROM ${table(`${type}_rolebook_owner`)} WHERE tenant_id = $1 AND resource_id = $2`,
					["w", id],
				);
				return String(row?.incarnation_id);
			},
			async ownershipRevision(type, id) {
				const row = await first(
					`SELECT rolebook_sharing_revision::text AS revision FROM ${table(type)} WHERE workspace_id = $1 AND id = $2`,
					["w", id],
				);
				return String(row?.revision);
			},
			async member(type, id, subject) {
				const row = await first(
					`SELECT role, expires_at FROM ${table(`${type}_rolebook_member`)} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
					["w", id, subject.type, subject.id],
				);
				return row === undefined
					? undefined
					: { role: String(row.role), expires_at: millis(row.expires_at) };
			},
			async insertMember(type, id, subject, role, expiresAt) {
				await executor.query(
					`INSERT INTO ${table(`${type}_rolebook_member`)} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6, $7, $8::timestamptz)`,
					[
						"w",
						id,
						subject.type,
						subject.id,
						role,
						"user",
						owner.id,
						expiresAt === null ? null : new Date(expiresAt).toISOString(),
					],
				);
			},
			async seedUninitializedProject(id) {
				await executor.query(
					`INSERT INTO ${table("project")} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
					["w", id, "v1", "private"],
				);
			},
			async seedManyMembers(type, id, count) {
				await executor.query(
					`INSERT INTO ${table(`${type}_rolebook_member`)} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT $1, $2, 'user', 'bulk-' || g::text, 'viewer', clock_timestamp(), 'user', $3, NULL
FROM generate_series(0, $4 - 1) AS g`,
					["w", id, owner.id, count],
				);
			},
			async ownerOf(type, id) {
				const row = await first(
					`SELECT subject_id FROM ${table(`${type}_rolebook_owner`)} WHERE tenant_id = $1 AND resource_id = $2`,
					["w", id],
				);
				return row === undefined ? undefined : String(row.subject_id);
			},
			async requestRow(requestId) {
				return (
					await executor.query(
						`SELECT status, refusal_code FROM ${table("gov_governance_request")} WHERE tenant_id = $1 AND request_id = $2`,
						["w", requestId],
					)
				).rows;
			},
			async decisions(requestId) {
				return (
					await executor.query(
						`SELECT approver_id FROM ${table("gov_governance_approval")} WHERE tenant_id = $1 AND request_id = $2`,
						["w", requestId],
					)
				).rows;
			},
			async outcomes(requestId) {
				const key = await executionKey(requestId);
				if (typeof key !== "string") return [];
				return (
					await executor.query(
						`SELECT kind FROM ${table("gov_governance_outcome")} WHERE tenant_id = $1 AND execution_key = $2`,
						["w", key],
					)
				).rows;
			},
			queries,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
