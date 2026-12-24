/**
 * Enrolled PostgreSQL lifecycle for nested teams (v4 §§4–7). Schema comes from the current
 * migrations. The hierarchy resource is created while the admission protocol floor is still 1.
 * Graph activation then raises that floor to 2. The grant, the team invitation, and its
 * acceptance all go through `sharing.forTenant().execute` after that floor. Audits are the
 * stored rows, read once for issuance and once for consumption.
 *
 * Skips unless ROLEBOOK_POSTGRES_TEST_URL is set. The native runner injects that URL.
 */
import { expect, test } from "bun:test";
import {
	canonicalPolicyJson,
	definePolicy,
	trustedResource,
	type ResourceRef,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	HierarchyUnavailableError,
	policyDigest,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createPostgresHierarchyControl,
	postgresHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	createPolicyStoreMigrations,
	createPostgresAuthorizedQueries,
	createPostgresGroupGraphControl,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	sharingTables,
	type AuthorizedQueries,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { commitWhileWorkWaits } from "./membership-lock-race.js";
import { postgresTestUrl } from "./postgres-gate.js";

const native = postgresTestUrl ? test : test.skip;
const TENANT = "enrolled";
const ACTOR: ResourceRef = { type: "user", id: "ada" };
const BEA: ResourceRef = { type: "user", id: "bea" };
const ADMIN: ResourceRef = { type: "tenant_admin", id: "admin" };
const INVITED: ResourceRef = { type: "team", id: "invited" };
const PROJECT = { type: "project", id: "project-1" } as const;

const CONTROL_ACTIONS = [
	"root_create",
	"root_place",
	"enroll",
	"activate",
	"release",
	"repair",
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

const policy = definePolicy({
	resources: {
		tenant_admin: { actions: [...CONTROL_ACTIONS] },
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: CONTROL_ACTIONS.map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_member: {
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny" as const, permission: "project:read" }],
		},
		project_lead: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_sealed: {
			scope: "project",
			rules: [
				{ effect: "deny" as const, permission: "project:read" },
				{ effect: "deny" as const, permission: "project:manage" },
			],
		},
	},
});

const hierarchyCommands = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: { project: { delete: "project:delete", move: "project:move" } },
} as const;

const graphActions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

function schemaName(): string {
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const name = `rb_gg_${suffix}`;
	if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("unsafe schema");
	return name;
}

function decimalRevision(value: string): boolean {
	return /^[1-9][0-9]*$/.test(value);
}

interface Signal {
	readonly promise: Promise<void>;
	resolve(): void;
	reject(error: unknown): void;
}

function deferred(): Signal {
	let resolve: () => void = () => undefined;
	let reject: (error: unknown) => void = () => undefined;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Attach the rejection handler in the same turn the promise is created. */
function settle<T>(
	operation: Promise<T>,
): Promise<{ ok: true; result: T } | { ok: false; error: unknown }> {
	return operation.then(
		(result) => ({ ok: true as const, result }),
		(error: unknown) => ({ ok: false as const, error }),
	);
}

native(
	"an enrolled tenant creates the resource before graph activation, grants after protocol floor 2, and persists one nested team invitation",
	async () => {
		if (!postgresTestUrl) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
		const schema = schemaName();
		const quotedSchema = quoteIdentifier(schema);
		const profile = { schema, prefix: "rolebook_control" } as const;
		const policyStoreConfig = { schema, tablePrefix: "rolebook" } as const;
		const tables = hierarchyControlTables(profile);
		const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 });
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 2,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog`,
		});
		const run = (statement: string, parameters?: readonly unknown[]) =>
			parameters === undefined
				? admin.unsafe(statement)
				: admin.unsafe(statement, parameters as never[]);
		let queries: AuthorizedQueries | undefined;
		const identityTable = quoteIdentifier([schema, "identity_projection"]);
		const teamTable = quoteIdentifier([schema, "team"]);
		const memberTable = quoteIdentifier([schema, "team_member"]);
		const descriptor = {
			resourceType: "tenant_admin",
			schema,
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		} as const;
		try {
			await run(`CREATE SCHEMA ${quotedSchema}`);
			await run(`SET search_path TO ${quotedSchema}, pg_catalog`);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "project"])} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			const resource = {
				resourceType: "project",
				table: "project",
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				hierarchyControl: profile,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {}),
			} as const;
			const sharingNames = sharingTables(resource);
			for (const migration of createResourceSharingMigrations(resource)) await run(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await run(migration.sql);
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore: policyStoreConfig,
				profiles: [profile],
			}))
				await run(migration.sql);
			await run(`CREATE TABLE ${quoteIdentifier([schema, "tenant_admin"])} (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
			await run(
				`INSERT INTO ${quoteIdentifier([schema, "tenant_admin"])} (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', '1')`,
				[TENANT],
			);
			await run(`CREATE TABLE ${teamTable} (
  tenant_id text NOT NULL, id text NOT NULL, incarnation text NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
			await run(`CREATE TABLE ${memberTable} (
  tenant_id text NOT NULL, team_id text NOT NULL, user_id text NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
			await run(`CREATE TABLE ${identityTable} (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
			await run(
				`INSERT INTO ${identityTable}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'ada', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL),
       ($1, 'user', 'bea', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[
					TENANT,
					JSON.stringify([
						{
							subject: ACTOR,
							role: "control",
							scope: { resource: ADMIN, appliesTo: "self" },
						},
					]),
				],
			);
			const executor = createPgExecutor(pool);
			const store = createPostgresPolicyStore({ executor, ...policyStoreConfig });
			const digest = policyDigest(policy);
			const at = new Date("2026-01-01T00:00:00.000Z");
			await store.saveVersion({
				version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: ACTOR },
				audit: {
					id: "00000000-0000-4000-8000-000000000021",
					action: "policy.version_saved",
					digest,
					actor: ACTOR,
					occurredAt: at,
				},
			});
			const pointer = await store.readActivePointer();
			expect(
				await store.activate({
					digest,
					expectedGeneration: pointer.generation,
					activatedAt: at,
					activatedBy: ACTOR,
					audit: {
						id: "00000000-0000-4000-8000-000000000022",
						action: "policy.activated",
						digest,
						actor: ACTOR,
						occurredAt: at,
					},
				}),
			).toMatchObject({ status: "activated" });
			const integrity = createPostgresBootstrapIntegrity({
				profile,
				policyStore: policyStoreConfig,
				descriptor,
			});
			const projection = createPostgresLocalIdentityProjection({
				table: [schema, "identity_projection"],
			});
			let retryGate: Promise<void> = Promise.resolve();
			let pauseBeforeIdentity:
				| { readonly held: Signal; readonly release: Promise<void> }
				| undefined;
			let pauseDirect: { readonly held: Signal; readonly release: Promise<void> } | undefined;
			// Off while a test commits a team change between the snapshot and the directory read.
			let lockTeams = false;
			const directory = {
				async lockMembership(input: { readonly executor: typeof executor }) {
					if (lockTeams) await input.executor.query(`LOCK TABLE ${memberTable} IN SHARE MODE`);
				},
				async readDirectTeams(input: {
					readonly executor: typeof executor;
					readonly tenantId: string;
					readonly subject: ResourceRef;
					readonly lock?: "share" | "none";
				}) {
					const pause = pauseDirect;
					if (pause) {
						pauseDirect = undefined;
						pause.held.resolve();
						await pause.release;
					}
					const share = input.lock === "none" ? "" : " FOR SHARE";
					const result = await input.executor.query<{ team_id: string }>(
						`SELECT team_id FROM ${memberTable} WHERE tenant_id = $1 AND user_id = $2 ORDER BY team_id${share}`,
						[input.tenantId, input.subject.id],
					);
					return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
				},
				async readEndpoint(input: {
					readonly executor: typeof executor;
					readonly tenantId: string;
					readonly group: ResourceRef;
					readonly lock?: "share" | "none";
				}) {
					if (input.group.type !== "team") return { present: false as const };
					const share = input.lock === "none" ? "" : " FOR SHARE";
					const result = await input.executor.query<{ incarnation: string }>(
						`SELECT incarnation FROM ${teamTable} WHERE tenant_id = $1 AND id = $2${share}`,
						[input.tenantId, input.group.id],
					);
					const incarnation = result.rows[0]?.incarnation;
					return typeof incarnation === "string" && incarnation.length > 0
						? { present: true as const, incarnation }
						: { present: false as const };
				},
			};
			const adapter = createPostgresSharingAdapter({
				executor,
				resource,
				serializableRetry: {
					attempts: 3,
					backoffMs: () => 1,
					wait: () => retryGate,
				},
				lockEligibleSubjects: async (input) => {
					const pause = pauseBeforeIdentity;
					if (pause) {
						pauseBeforeIdentity = undefined;
						pause.held.resolve();
						await pause.release;
					}
					return projection.lockEligibleSubjects(input);
				},
				// The wrapper above is a new function, so it does not carry the projection fence's
				// synchronous eligibility reader. The page still needs that same projection.
				readEligibleSubjects: projection.readEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				fencePolicy: createPostgresPolicyFence(policyStoreConfig),
				groupGraph: {
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity,
					directory,
				},
			});
			const bound = bindHierarchyCommandConfiguration(
				policy,
				{ project: { management: { members: "project:manage" } } },
				hierarchyCommands,
			);
			const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
			configurePostgresAdapterHierarchyReads(adapter, {
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: integrity,
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter,
							ownershipRole: "project_owner",
							memberRoles: {
								member: "project_member",
								lead: "project_lead",
								sealed: "project_sealed",
							},
							actions: { read: "project:read", delete: "project:delete", move: "project:move" },
							management: {
								members: "project:manage",
								invitations: "project:manage",
								ownership: "project:manage",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						throw new Error("External identity forbidden");
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
				seed: "require-active",
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			const control = createPostgresHierarchyControl({
				sharing,
				policy,
				commands: hierarchyCommands,
				bootstrap: integrity,
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
			});
			const operations = postgresHierarchyControlOperations(control);
			if (!operations) throw new Error("missing hierarchy operations");
			const actorControl = control.forTenant({ tenantId: TENANT, actor: ACTOR });
			expect(await actorControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
				status: "enrolled",
			});
			expect(await operations.runInventoryBatch(TENANT)).toEqual({ status: "complete" });
			expect(await actorControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
				status: "activated",
			});
			const floorBefore = await executor.query<{ protocol_floor: number }>(
				`SELECT protocol_floor FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(Number(floorBefore.rows[0]?.protocol_floor)).toBe(1);
			expect(
				await actorControl.structure.create({
					resource: PROJECT,
					parent: null,
					occurredAt: at,
					createResource: async (tx) => {
						await tx.query(
							`INSERT INTO ${quoteIdentifier([schema, "project"])} (workspace_id, id, version) VALUES ($1, 'project-1', 'v1')`,
							[TENANT],
						);
						return "applied";
					},
				}),
			).toMatchObject({ status: "applied" });
			const graph = createPostgresGroupGraphControl({
				executor,
				teamType: "team",
				identityStability: "registry_incarnation",
				actor: ACTOR,
				policy,
				bootstrapType: "tenant_admin",
				actions: graphActions,
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				profile,
				policyStore: store,
				sharing,
				identity: projection,
				bootstrap: { policyStore: policyStoreConfig, descriptor },
				registry(tx, tenantId) {
					return {
						async readEndpoint(group) {
							if (group.type !== "team") return { present: false as const };
							const result = await tx.query<{ incarnation: string }>(
								`SELECT incarnation FROM ${teamTable} WHERE tenant_id = $1 AND id = $2 FOR SHARE`,
								[tenantId, group.id],
							);
							const incarnation = result.rows[0]?.incarnation;
							return typeof incarnation === "string" && incarnation.length > 0
								? { present: true as const, incarnation }
								: { present: false as const };
						},
					};
				},
			});
			expect(graph.integrity.descriptorDigest).toBe(integrity.descriptorDigest);
			expect(await graph.facade.activate(TENANT)).toMatchObject({
				status: "applied",
				effect: "activated",
			});
			const floorAfter = await executor.query<{ protocol_floor: number }>(
				`SELECT protocol_floor FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(Number(floorAfter.rows[0]?.protocol_floor)).toBe(2);
			const admission = await executor.query<{ state: string }>(
				`SELECT state FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(admission.rows[0]?.state).toBe("active");
			const granted = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "grantRole",
				resource: PROJECT,
				subject: BEA,
				role: "member",
				idempotencyKey: "grant-after-floor-2",
			});
			expect(granted).toMatchObject({ ok: true });
			for (const id of ["left", "right", "unrelated", "invited"]) {
				await run(`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, $2, '1')`, [
					TENANT,
					id,
				]);
				await run(
					`INSERT INTO ${identityTable}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'team', $2, true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
					[TENANT, id],
				);
			}
			for (const teamId of ["left", "right", "unrelated"]) {
				await run(
					`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, $2, 'bea')`,
					[TENANT, teamId],
				);
			}
			expect(await graph.facade.link(TENANT, { type: "team", id: "left" }, INVITED)).toMatchObject({
				status: "applied",
				effect: "change",
			});
			expect(await graph.facade.link(TENANT, { type: "team", id: "right" }, INVITED)).toMatchObject(
				{
					status: "applied",
					effect: "change",
				},
			);
			const issued = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "issueInvitation",
				resource: PROJECT,
				recipient: { type: "subject", subject: INVITED },
				role: "member",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "invite-team",
			});
			expect(issued).toMatchObject({ ok: true });
			if (!issued.ok || !issued.invitation) throw new Error("invitation was not issued");
			const accepted = await sharing.forTenant({ tenantId: TENANT, actor: BEA }).execute({
				kind: "acceptInvitation",
				resource: PROJECT,
				token: issued.invitation.token,
				idempotencyKey: "accept-team",
			});
			expect(accepted).toMatchObject({ ok: true, code: "APPLIED" });
			const replayed = await sharing.forTenant({ tenantId: TENANT, actor: BEA }).execute({
				kind: "acceptInvitation",
				resource: PROJECT,
				token: issued.invitation.token,
				idempotencyKey: "accept-team",
			});
			expect(replayed).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: BEA }).execute({
					kind: "acceptInvitation",
					resource: PROJECT,
					token: issued.invitation.token,
					idempotencyKey: "accept-team-again",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			const members = await executor.query<{ subject_type: string; subject_id: string }>(
				`SELECT subject_type, subject_id FROM ${quoteIdentifier([schema, sharingNames.member])}
WHERE tenant_id = $1 AND resource_id = 'project-1' ORDER BY subject_type, subject_id`,
				[TENANT],
			);
			expect(members.rows).toEqual([
				{ subject_type: "team", subject_id: "invited" },
				{ subject_type: "user", subject_id: "bea" },
			]);
			const auditTable = quoteIdentifier([schema, sharingNames.audit]);
			const issuedRows = await executor.query<{
				actor_type: string;
				actor_id: string;
				subject_type: string | null;
				subject_id: string | null;
				lineage_direct: string | null;
				lineage_witness: string | null;
				invitation_id: string | null;
			}>(
				`SELECT actor_type, actor_id, subject_type, subject_id, lineage_direct, lineage_witness, invitation_id
FROM ${auditTable} WHERE tenant_id = $1 AND resource_id = 'project-1' AND action = 'invitation.issued'`,
				[TENANT],
			);
			const consumedRows = await executor.query<{
				actor_type: string;
				actor_id: string;
				subject_type: string | null;
				subject_id: string | null;
				lineage_direct: string | null;
				lineage_witness: string | null;
				invitation_id: string | null;
			}>(
				`SELECT actor_type, actor_id, subject_type, subject_id, lineage_direct, lineage_witness, invitation_id
FROM ${auditTable} WHERE tenant_id = $1 AND resource_id = 'project-1' AND action = 'invitation.consumed'`,
				[TENANT],
			);
			expect(issuedRows.rows).toHaveLength(1);
			expect(consumedRows.rows).toHaveLength(1);
			const issuedAudit = issuedRows.rows[0];
			const consumedAudit = consumedRows.rows[0];
			if (!issuedAudit || !consumedAudit) throw new Error("invitation audits were not stored");
			expect(issuedAudit).toMatchObject({
				actor_type: "user",
				actor_id: "ada",
				subject_type: null,
				subject_id: null,
				lineage_direct: null,
				lineage_witness: "[]",
			});
			expect(consumedAudit).toMatchObject({
				actor_type: "user",
				actor_id: "bea",
				subject_type: "team",
				subject_id: "invited",
				lineage_direct: JSON.stringify(["left", "right"]),
			});
			expect(consumedAudit.invitation_id).toBe(issuedAudit.invitation_id);
			const witness = JSON.parse(consumedAudit.lineage_witness ?? "null") as [
				string,
				string | null,
			][];
			expect(witness).toEqual([
				["invited", expect.any(String)],
				["left", expect.any(String)],
				["right", expect.any(String)],
				["unrelated", null],
			]);
			for (const entry of witness) {
				const revision = entry[1];
				if (revision !== null) expect(decimalRevision(revision)).toBe(true);
			}
			const invitation = await executor.query<{
				recipient_subject_type: string | null;
				recipient_subject_id: string | null;
				created_by_type: string;
				created_by_id: string;
				consumed_by_type: string | null;
				consumed_by_id: string | null;
			}>(
				`SELECT recipient_subject_type, recipient_subject_id, created_by_type, created_by_id, consumed_by_type, consumed_by_id
FROM ${quoteIdentifier([schema, sharingNames.invitation])}
WHERE tenant_id = $1 AND resource_id = 'project-1'`,
				[TENANT],
			);
			// consumed_by is the effect subject (the invited team), never the accepting individual.
			// The accepting individual is the consumed audit's actor.
			expect(invitation.rows).toEqual([
				{
					recipient_subject_type: "team",
					recipient_subject_id: "invited",
					created_by_type: "user",
					created_by_id: "ada",
					consumed_by_type: "team",
					consumed_by_id: "invited",
				},
			]);
			const listed = await adapter.listAuditEvents({
				tenantId: TENANT,
				resourceId: "project-1",
				limit: 20,
			});
			if (!listed) throw new Error("audit page was not listed");
			const listedIssued = listed.events.find((event) => event.action === "invitation.issued");
			const listedConsumed = listed.events.find((event) => event.action === "invitation.consumed");
			expect(listedIssued).toMatchObject({
				actor: ACTOR,
				lineageWitness: "[]",
			});
			expect(listedIssued?.lineageDirect).toBeUndefined();
			expect(listedConsumed).toMatchObject({
				actor: BEA,
				subject: INVITED,
				lineageDirect: JSON.stringify(["left", "right"]),
				lineageWitness: consumedAudit.lineage_witness,
			});
			const insertUser = async (
				id: string,
				assignments: readonly unknown[] = [],
				groups: readonly ResourceRef[] = [],
			) => {
				await run(
					`INSERT INTO ${identityTable}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, true, 1, $3::text::jsonb, $4::text::jsonb, '{}'::jsonb, NULL)`,
					[TENANT, id, JSON.stringify(assignments), JSON.stringify(groups)],
				);
			};
			const projectScope = {
				resource: PROJECT,
				appliesTo: "self" as const,
			};
			await run(
				`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, 'blocker', '1'), ($1, 'leaf', '1')`,
				[TENANT],
			);
			expect(
				await graph.facade.link(
					TENANT,
					{ type: "team", id: "leaf" },
					{ type: "team", id: "blocker" },
				),
			).toMatchObject({ status: "applied", effect: "change" });
			await insertUser("cy");
			await insertUser(
				"pat",
				[
					{
						subject: { type: "workspace", id: "ws" },
						role: "project_blocked",
						scope: projectScope,
					},
				],
				[{ type: "workspace", id: "ws" }],
			);
			await insertUser("ned", [
				{
					subject: { type: "team", id: "blocker" },
					role: "project_blocked",
					scope: projectScope,
				},
			]);
			await insertUser("outsider");
			await run(
				`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES
  ($1, 'left', 'cy'), ($1, 'left', 'pat'), ($1, 'leaf', 'ned')`,
				[TENANT],
			);
			const grantedNed = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: "ned" },
				role: "member",
				idempotencyKey: "grant-ned",
			});
			expect(grantedNed).toMatchObject({ ok: true });
			const adaRead = await sharing
				.forTenant({ tenantId: TENANT, actor: ACTOR })
				.authorize({ resource: PROJECT, action: "read" });
			const beaRead = await sharing
				.forTenant({ tenantId: TENANT, actor: BEA })
				.authorize({ resource: PROJECT, action: "read" });
			const cyRead = await sharing
				.forTenant({ tenantId: TENANT, actor: { type: "user", id: "cy" } })
				.authorize({ resource: PROJECT, action: "read" });
			const patRead = await sharing
				.forTenant({ tenantId: TENANT, actor: { type: "user", id: "pat" } })
				.authorize({ resource: PROJECT, action: "read" });
			const nedRead = await sharing
				.forTenant({ tenantId: TENANT, actor: { type: "user", id: "ned" } })
				.authorize({ resource: PROJECT, action: "read" });
			const outsiderRead = await sharing
				.forTenant({ tenantId: TENANT, actor: { type: "user", id: "outsider" } })
				.authorize({ resource: PROJECT, action: "read" });
			expect(adaRead).toMatchObject({ allowed: true });
			expect(beaRead).toMatchObject({ allowed: true });
			expect(cyRead).toMatchObject({ allowed: true });
			expect(patRead).toMatchObject({ allowed: false });
			expect(nedRead).toMatchObject({ allowed: false });
			expect(outsiderRead).toMatchObject({ allowed: false });
			const beaPermissions = await sharing
				.forTenant({ tenantId: TENANT, actor: BEA })
				.permissions({ resource: PROJECT });
			expect(beaPermissions).toMatchObject({
				ok: true,
				code: "EVALUATED",
				permissions: { allowed: { read: true, delete: false, move: false } },
			});
			const listedProjects = await sharing
				.forTenant({ tenantId: TENANT, actor: { type: "user", id: "cy" } })
				.listAccessible({ type: "project", action: "read", limit: 10 });
			expect(listedProjects.resources.map((item) => item.resource)).toEqual([PROJECT]);
			const capTeams = Array.from(
				{ length: 65 },
				(_, index) => `k${String(index).padStart(2, "0")}`,
			);
			for (const id of capTeams) {
				await run(`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, $2, '1')`, [
					TENANT,
					id,
				]);
			}
			await insertUser("cap");
			for (const id of capTeams) {
				await run(
					`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, $2, 'cap')`,
					[TENANT, id],
				);
			}
			let capError: unknown;
			try {
				await sharing
					.forTenant({ tenantId: TENANT, actor: { type: "user", id: "cap" } })
					.authorize({ resource: PROJECT, action: "read" });
			} catch (error) {
				capError = error;
			}
			if (capError === undefined) throw new Error("65-group authorize was not refused");
			expect(capError).toBeInstanceOf(HierarchyUnavailableError);
			expect(capError).toMatchObject({ reason: "principal_cap" });
			queries = createPostgresAuthorizedQueries({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "enrolled",
				listingCursorKey: generateListingCursorKey(),
				queries: [
					{
						name: "projects",
						version: "v1",
						resourceType: "project",
						action: "read",
						schemaVersion: "s1",
						table: "project",
						tenantColumn: "workspace_id",
						idColumn: "id",
						filters: {},
						sort: {
							column: "id",
							type: "string",
							direction: "asc",
							nulls: "last",
							disclosable: true,
						},
					},
				],
			});
			const namedIds = async (actor: ResourceRef) => {
				const result = await queries
					?.forTenant({
						tenantId: TENANT,
						actor,
						sessionBinding: "enrolled-session",
					})
					.query({ name: "projects", limit: 10 });
				if (!result?.ok) throw new Error(`named query failed: ${result?.code ?? "missing"}`);
				return result.page.items.map((item) => item.id);
			};
			expect(await namedIds(ACTOR)).toEqual(["project-1"]);
			expect(await namedIds(BEA)).toEqual(["project-1"]);
			expect(await namedIds({ type: "user", id: "cy" })).toEqual(["project-1"]);
			expect(await namedIds({ type: "user", id: "pat" })).toEqual([]);
			expect(await namedIds({ type: "user", id: "ned" })).toEqual([]);
			expect(await namedIds({ type: "user", id: "outsider" })).toEqual([]);
			const revoked = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "revokeInvitation",
				resource: PROJECT,
				invitationId: issued.invitation.id,
				idempotencyKey: "revoke-team",
			});
			expect(revoked).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			const afterRevoke = await executor.query<{ subject_id: string }>(
				`SELECT subject_id FROM ${quoteIdentifier([schema, sharingNames.member])}
WHERE tenant_id = $1 AND resource_id = 'project-1' AND subject_type = 'team'`,
				[TENANT],
			);
			expect(afterRevoke.rows.map((row) => row.subject_id)).toEqual(["invited"]);

			const waitForSignal = async (signal: Promise<void>, label: string) => {
				const deadline = Date.now() + 8_000;
				for (;;) {
					const ready = await Promise.race([
						signal.then(() => true as const),
						Bun.sleep(20).then(() => false as const),
					]);
					if (ready) return;
					if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
				}
			};
			// A graph link's Gg X waits here only while another writer already holds Gg S.
			// `finished` returns when that link committed without waiting, so this poll cannot
			// park the suite on a lock a checked read never takes.
			const waitForSchemaLock = async (finished: () => boolean) => {
				const deadline = Date.now() + 8_000;
				for (;;) {
					if (finished()) return;
					const rows = await admin.unsafe(
						`SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query LIKE $1`,
						[`%${schema}%`],
					);
					if (Array.isArray(rows) && rows.length > 0) return;
					if (Date.now() >= deadline)
						throw new Error("timed out waiting for the concurrent graph writer to block");
					await Bun.sleep(15);
				}
			};
			const duringIdentityFence = async <T>(
				body: () => Promise<T>,
				change: () => Promise<unknown>,
				link: () => Promise<unknown>,
			): Promise<T> => {
				const held = deferred();
				const release = deferred();
				const linked = deferred();
				// Enrolled writes fence eligibility on the issuer projection, so the adapter
				// wrapper never runs. The directory read is inside the writer after Gg S and
				// before the membership FOR SHARE: a membership write can commit, and the
				// public link's Gg X waits on this writer.
				pauseDirect = { held, release: release.promise };
				retryGate = linked.promise;
				const pending = settle(body());
				try {
					await waitForSignal(held.promise, "the enrolled writer to reach its directory read");
					await change();
					let linkFinished = false;
					const linking = settle(
						link().then(
							(result) => {
								linkFinished = true;
								linked.resolve();
								return result;
							},
							(error: unknown) => {
								linkFinished = true;
								linked.resolve();
								throw error;
							},
						),
					);
					await waitForSchemaLock(() => linkFinished);
					release.resolve();
					const outcome = await pending;
					const linkedOutcome = await linking;
					if (!linkedOutcome.ok) throw linkedOutcome.error;
					expect(linkedOutcome.result).toMatchObject({ status: "applied", effect: "change" });
					if (!outcome.ok) throw outcome.error;
					return outcome.result;
				} finally {
					release.resolve();
					linked.resolve();
					pauseDirect = undefined;
					retryGate = Promise.resolve();
					await pending;
				}
			};
			const parentEdges = async (child: string) => {
				const result = await executor.query<{ parent_id: string }>(
					`SELECT parent_id FROM ${quoteIdentifier(tables.groupEdge)}
WHERE tenant_id = $1 AND child_type = 'team' AND child_id = $2 ORDER BY parent_id`,
					[TENANT, child],
				);
				return result.rows.map((row) => row.parent_id);
			};
			const sharingMemberCount = async (subjectId: string) => {
				const result = await executor.query<{ n: string }>(
					`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, sharingNames.member])}
WHERE tenant_id = $1 AND resource_id = 'project-1' AND subject_id = $2`,
					[TENANT, subjectId],
				);
				return Number(result.rows[0]?.n ?? 0);
			};
			const storedKeys = async (table: string, key: string) => {
				const result = await executor.query<{ n: string }>(
					`SELECT count(*)::text AS n FROM ${quoteIdentifier([schema, table])}
WHERE tenant_id = $1 AND resource_id = 'project-1' AND idempotency_key = $2`,
					[TENANT, key],
				);
				return Number(result.rows[0]?.n ?? 0);
			};

			// span has no parent yet, so pio cannot read. The authorize below pauses after
			// its snapshot, including the lock-free Gg read. The public link then commits
			// on that open snapshot. The in-flight decision keeps the earlier point; the
			// following read sees the edge.
			await run(`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, 'span', '1')`, [
				TENANT,
			]);
			await run(
				`INSERT INTO ${identityTable}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'team', 'span', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[TENANT],
			);
			await insertUser("pio");
			await run(
				`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, 'span', 'pio')`,
				[TENANT],
			);
			const pio = { type: "user" as const, id: "pio" };
			expect(await parentEdges("span")).toEqual([]);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: pio }).authorize({
					resource: PROJECT,
					action: "read",
				}),
			).toMatchObject({ allowed: false });
			const readHeld = deferred();
			const readRelease = deferred();
			pauseDirect = { held: readHeld, release: readRelease.promise };
			const reading = settle(
				sharing.forTenant({ tenantId: TENANT, actor: pio }).authorize({
					resource: PROJECT,
					action: "read",
				}),
			);
			try {
				await waitForSignal(readHeld.promise, "the checked read to reach its directory snapshot");
				let linkFinished = false;
				const linking = settle(
					graph.facade.link(TENANT, { type: "team", id: "span" }, INVITED).then(
						(result) => {
							linkFinished = true;
							return result;
						},
						(error: unknown) => {
							linkFinished = true;
							throw error;
						},
					),
				);
				const deadline = Date.now() + 8_000;
				while (!linkFinished && Date.now() < deadline) await Bun.sleep(15);
				const committedWhileOpen = linkFinished;
				readRelease.resolve();
				const readOutcome = await reading;
				const linkOutcome = await linking;
				expect(committedWhileOpen).toBe(true);
				if (!linkOutcome.ok) throw linkOutcome.error;
				expect(linkOutcome.result).toMatchObject({ status: "applied", effect: "change" });
				if (!readOutcome.ok) throw readOutcome.error;
				expect(readOutcome.result).toMatchObject({ allowed: false });
			} finally {
				readRelease.resolve();
				pauseDirect = undefined;
				await reading;
			}
			expect(await parentEdges("span")).toEqual(["invited"]);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: pio }).authorize({
					resource: PROJECT,
					action: "read",
				}),
			).toMatchObject({ allowed: true });

			for (const id of ["open", "fresh"]) {
				await run(`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, $2, '1')`, [
					TENANT,
					id,
				]);
			}
			for (const id of ["open", "fresh", "blocker"]) {
				await run(
					`INSERT INTO ${identityTable}
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'team', $2, true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
					[TENANT, id],
				);
			}
			await run(
				`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, 'open', 'cy'), ($1, 'fresh', 'cy')`,
				[TENANT],
			);
			expect(await parentEdges("open")).toEqual([]);
			expect(await parentEdges("fresh")).toEqual([]);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "team", id: "open" },
					role: "lead",
					idempotencyKey: "grant-open-lead",
				}),
			).toMatchObject({ ok: true });
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "team", id: "blocker" },
					role: "sealed",
					idempotencyKey: "grant-blocker-sealed",
				}),
			).toMatchObject({ ok: true });
			await insertUser("gio");
			await insertUser("iva");
			const cy = { type: "user" as const, id: "cy" };
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: "gio" },
					role: "member",
					idempotencyKey: "grant-gio",
				}),
			).toMatchObject({ ok: true });
			lockTeams = true;
			for (const [change, undo] of [
				[
					`DELETE FROM ${memberTable} WHERE team_id = 'open' AND user_id = 'cy'`,
					`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ('${TENANT}', 'open', 'cy')`,
				],
				[
					`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ('${TENANT}', 'blocker', 'cy')`,
					`DELETE FROM ${memberTable} WHERE team_id = 'blocker' AND user_id = 'cy'`,
				],
			] as const) {
				const waited = await commitWhileWorkWaits(memberTable, change, () =>
					sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
						kind: "grantRole",
						resource: PROJECT,
						subject: { type: "user", id: "iva" },
						role: "member",
						idempotencyKey: "grant-iva-waited",
					}),
				);
				if (waited.status === "rejected") throw waited.reason;
				expect(waited.value).toMatchObject({ ok: false });
				if (!waited.value.ok)
					expect(["FORBIDDEN", "NOT_FOUND_OR_DENIED"]).toContain(waited.value.code);
				expect(await sharingMemberCount("iva")).toBe(0);
				await run(undo);
			}
			lockTeams = false;
			const racedGrant = await duringIdentityFence(
				() =>
					sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
						kind: "grantRole",
						resource: PROJECT,
						subject: { type: "user", id: "iva" },
						role: "member",
						idempotencyKey: "grant-iva",
					}),
				() =>
					run(
						`DELETE FROM ${memberTable} WHERE tenant_id = $1 AND team_id = 'left' AND user_id = 'cy'`,
						[TENANT],
					),
				() =>
					graph.facade.link(TENANT, { type: "team", id: "open" }, { type: "team", id: "blocker" }),
			);
			expect(racedGrant).toMatchObject({ ok: false });
			if (racedGrant.ok) throw new Error("raced grant applied");
			expect(["FORBIDDEN", "NOT_FOUND_OR_DENIED"]).toContain(racedGrant.code);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: "iva" },
					role: "member",
					idempotencyKey: "grant-iva",
				}),
			).toMatchObject({ ok: false });
			expect(await sharingMemberCount("gio")).toBe(1);
			expect(await sharingMemberCount("iva")).toBe(0);
			expect(await storedKeys(sharingNames.idempotency, "grant-iva")).toBe(0);
			expect(await storedKeys(sharingNames.audit, "grant-iva")).toBe(0);
			expect(await parentEdges("open")).toEqual(["blocker"]);
			const leftMembership = await executor.query<{ n: string }>(
				`SELECT count(*)::text AS n FROM ${memberTable} WHERE tenant_id = $1 AND team_id = 'left' AND user_id = 'cy'`,
				[TENANT],
			);
			expect(Number(leftMembership.rows[0]?.n ?? 0)).toBe(0);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).authorize({
					resource: PROJECT,
					action: "read",
				}),
			).toMatchObject({ allowed: false });

			const issuedFresh = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "issueInvitation",
				resource: PROJECT,
				recipient: { type: "subject", subject: { type: "team", id: "fresh" } },
				role: "member",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "invite-fresh",
			});
			expect(issuedFresh).toMatchObject({ ok: true });
			if (!issuedFresh.ok || !issuedFresh.invitation) throw new Error("fresh invitation missing");
			const freshInvitation = issuedFresh.invitation;
			const racedAccept = await duringIdentityFence(
				() =>
					sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
						kind: "acceptInvitation",
						resource: PROJECT,
						token: freshInvitation.token,
						idempotencyKey: "accept-fresh",
					}),
				async () => {
					// The writer already holds cy's identity FOR SHARE, so an update of that row
					// would wait until the writer ends. Rewrite a membership row the later
					// FOR SHARE must lock: the first attempt aborts, the link commits, and the
					// retry records the new parent. The membership itself is unchanged.
					await run(
						`DELETE FROM ${memberTable} WHERE tenant_id = $1 AND team_id = 'open' AND user_id = 'cy'`,
						[TENANT],
					);
					await run(
						`INSERT INTO ${memberTable} (tenant_id, team_id, user_id) VALUES ($1, 'open', 'cy')`,
						[TENANT],
					);
				},
				() =>
					graph.facade.link(TENANT, { type: "team", id: "fresh" }, { type: "team", id: "blocker" }),
			);
			expect(racedAccept).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await parentEdges("fresh")).toEqual(["blocker"]);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "acceptInvitation",
					resource: PROJECT,
					token: issuedFresh.invitation.token,
					idempotencyKey: "accept-fresh",
				}),
			).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "acceptInvitation",
					resource: PROJECT,
					token: issuedFresh.invitation.token,
					idempotencyKey: "accept-fresh-again",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			expect(await storedKeys(sharingNames.audit, "accept-fresh-again")).toBe(0);
			expect(await storedKeys(sharingNames.idempotency, "accept-fresh-again")).toBe(0);
			const freshAudits = await executor.query<{
				action: string;
				lineage_witness: string | null;
			}>(
				`SELECT action, lineage_witness FROM ${quoteIdentifier([schema, sharingNames.audit])}
WHERE tenant_id = $1 AND resource_id = 'project-1' AND idempotency_key IN ('invite-fresh', 'accept-fresh')
ORDER BY action`,
				[TENANT],
			);
			expect(freshAudits.rows.map((row) => row.action)).toEqual([
				"invitation.consumed",
				"invitation.issued",
			]);
			expect(freshAudits.rows[1]?.lineage_witness).toBe("[]");
			const freshWitness = JSON.parse(freshAudits.rows[0]?.lineage_witness ?? "null") as [
				string,
				string | null,
			][];
			expect(freshWitness).toContainEqual(["fresh", expect.any(String)]);
			expect(freshWitness).toContainEqual(["blocker", expect.any(String)]);
			const consumedFresh = await executor.query<{
				consumed_by_type: string;
				consumed_by_id: string;
			}>(
				`SELECT consumed_by_type, consumed_by_id FROM ${quoteIdentifier([schema, sharingNames.invitation])}
WHERE tenant_id = $1 AND invitation_id = $2`,
				[TENANT, issuedFresh.invitation.id],
			);
			expect(consumedFresh.rows).toEqual([{ consumed_by_type: "team", consumed_by_id: "fresh" }]);
			const issuedStale = await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
				kind: "issueInvitation",
				resource: PROJECT,
				recipient: { type: "subject", subject: { type: "team", id: "fresh" } },
				role: "member",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "invite-stale",
			});
			expect(issuedStale).toMatchObject({ ok: true });
			if (!issuedStale.ok || !issuedStale.invitation) throw new Error("stale invitation missing");
			await run(
				`UPDATE ${identityTable} SET eligible = false WHERE tenant_id = $1 AND subject_type = 'user' AND id = 'ada'`,
				[TENANT],
			);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "acceptInvitation",
					resource: PROJECT,
					token: issuedStale.invitation.token,
					idempotencyKey: "accept-stale",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: cy }).execute({
					kind: "acceptInvitation",
					resource: PROJECT,
					token: issuedStale.invitation.token,
					idempotencyKey: "accept-stale",
				}),
			).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
			const staleInvite = await executor.query<{ consumed_by_id: string | null }>(
				`SELECT consumed_by_id FROM ${quoteIdentifier([schema, sharingNames.invitation])}
WHERE tenant_id = $1 AND invitation_id = $2`,
				[TENANT, issuedStale.invitation.id],
			);
			expect(staleInvite.rows).toEqual([{ consumed_by_id: null }]);
			expect(await storedKeys(sharingNames.audit, "accept-stale")).toBe(0);
			await run(
				`UPDATE ${identityTable} SET eligible = true WHERE tenant_id = $1 AND subject_type = 'user' AND id = 'ada'`,
				[TENANT],
			);

			const flatAdapter = createPostgresSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				fencePolicy: createPostgresPolicyFence(policyStoreConfig),
			});
			configurePostgresAdapterHierarchyReads(flatAdapter, {
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: integrity,
			});
			const flatSharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter: flatAdapter,
							ownershipRole: "project_owner",
							memberRoles: {
								member: "project_member",
								lead: "project_lead",
								sealed: "project_sealed",
							},
							actions: { read: "project:read", delete: "project:delete", move: "project:move" },
							management: {
								members: "project:manage",
								invitations: "project:manage",
								ownership: "project:manage",
							},
						},
					},
				}),
				policyStore: store,
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						throw new Error("External identity forbidden");
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
				seed: "require-active",
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
			await insertUser("vex");
			let flatGrant: unknown;
			try {
				flatGrant = await flatSharing.forTenant({ tenantId: TENANT, actor: ACTOR }).execute({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: "vex" },
					role: "member",
					idempotencyKey: "flat-skip",
				});
			} catch (error) {
				flatGrant = error;
			}
			expect(flatGrant).toMatchObject({ reason: "profile_mismatch" });
			expect(await sharingMemberCount("vex")).toBe(0);
			let flatRead: unknown;
			try {
				flatRead = await flatSharing
					.forTenant({ tenantId: TENANT, actor: { type: "user", id: "ned" } })
					.authorize({ resource: PROJECT, action: "read" });
			} catch (error) {
				flatRead = error;
			}
			expect(flatRead).toMatchObject({ reason: "profile_mismatch" });

			await run(`DELETE FROM ${teamTable} WHERE tenant_id = $1 AND id = 'blocker'`, [TENANT]);
			await run(
				`INSERT INTO ${teamTable} (tenant_id, id, incarnation) VALUES ($1, 'blocker', '2'), ('other-tenant', 'blocker', '1')`,
				[TENANT],
			);
			let registryError: unknown;
			try {
				await sharing
					.forTenant({ tenantId: TENANT, actor: { type: "user", id: "ned" } })
					.authorize({ resource: PROJECT, action: "read" });
			} catch (error) {
				registryError = error;
			}
			expect(registryError).toBeInstanceOf(HierarchyUnavailableError);
			expect(registryError).toMatchObject({ reason: "registry_unavailable" });
			const graphState = await executor.query<{ state: string }>(
				`SELECT state FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(graphState.rows).toEqual([{ state: "active" }]);
			expect(
				await sharing.forTenant({ tenantId: TENANT, actor: ACTOR }).authorize({
					resource: PROJECT,
					action: "read",
				}),
			).toMatchObject({ allowed: true });
			const isolated = await executor.query<{ incarnation: string }>(
				`SELECT incarnation FROM ${teamTable} WHERE tenant_id = 'other-tenant' AND id = 'blocker'`,
			);
			expect(isolated.rows).toEqual([{ incarnation: "1" }]);
		} finally {
			await queries?.close();
			await pool.end();
			await run(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
			await admin.close();
		}
	},
	120_000,
);
