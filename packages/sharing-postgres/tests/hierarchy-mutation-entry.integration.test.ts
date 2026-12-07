/**
 * W3 closure: the PostgreSQL first-party mutation sentinel classifies the
 * TENANT through B/A whatever the resource id's shape. Real PostgreSQL, uuid tenant + uuid resource
 * descriptor, a hostile generic identity that records every call.
 *
 * - valid uuid tenant + malformed resource id: enrolled ⇒ HIERARCHY_UNAVAILABLE with ZERO generic
 *   calls; proved flat ⇒ the generic route's ordinary NOT_FOUND_OR_DENIED (unchanged);
 * - a statically impossible tenant id closes before SQL with the uniform refusal and no generic call;
 * - enrollment between the sentinel's flat proof and the generic writer is refused with no effect.
 * No allow path exists in either refusal: this closes an enrolled-boundary/privacy gap only.
 */
import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	HierarchyUnavailableError,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { createPostgresHierarchyStore, HIERARCHY_CONTROL_PREFIX } from "../src/hierarchy-store.js";
import {
	createPolicyStoreMigrations,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { postgresTestUrl } from "./postgres-gate.js";

/** C0-1: a thrown typed `enrolled` refusal, code and exact reason (never a returned result). */
async function expectEnrolledRefusal(promise: Promise<unknown>): Promise<void> {
	const error = await promise.then(
		(value) => ({ resolved: value }),
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(HierarchyUnavailableError);
	expect(error).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
}

const postgresTest = postgresTestUrl ? test : test.skip;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const ENROLLED = "11111111-1111-4111-8111-111111111111";
const FLAT = "22222222-2222-4222-8222-222222222222";
const RACE = "33333333-3333-4333-8333-333333333333";
const DOC = "44444444-4444-4444-8444-444444444444";
const user = (id: string) => ({ type: "user", id });
const policy = definePolicy({
	resources: {
		tenant_admin: { actions: ["enroll"] },
		doc: { actions: ["read", "manage"] },
	},
	roles: {
		doc_owner: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "doc:manage" },
			],
		},
		doc_viewer: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
	},
});
const graph = hierarchyTypeGraph(policy.resources);

postgresTest(
	"W3: malformed resource ids still classify the tenant through B/A before any generic gate",
	async () => {
		if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
		const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
		const schema = `rb_w3_${suffix}`;
		const sql = new Bun.SQL({ url: postgresTestUrl, max: 1 });
		const q = (text: string, values: unknown[] = []) => sql.unsafe(text, values as never);
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 2,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog`,
		});
		try {
			await q(`CREATE SCHEMA "${schema}"`);
			await q(`SET search_path TO "${schema}", pg_catalog`);
			await q(`CREATE TABLE "${schema}".doc (workspace_id uuid NOT NULL, id uuid NOT NULL,
  version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
			const descriptor = {
				resourceType: "doc",
				table: [schema, "doc"] as const,
				sharingTablePrefix: `rbw_${suffix}`,
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				tenantSqlType: "uuid" as const,
				resourceSqlType: "uuid" as const,
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "doc", id: String(row.id) }, [], {}),
			};
			for (const migration of createResourceSharingMigrations(descriptor)) await q(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await q(migration.sql);
			const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
			const policyStore = { schema, tablePrefix: "rolebook" } as const;
			for (const migration of createPolicyCatalogRegistrationMigrations({
				policyStore,
				profiles: [profile],
			}))
				await q(migration.sql);
			const executor = createPgExecutor(pool);
			const adapter = createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: async () => true,
			});
			const hierarchy = createPostgresHierarchyStore({ executor, profile, policyStore });
			const enroll = (tenantId: string) =>
				hierarchy.enroll(graph, {
					tenantId,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "0",
					tenantRolesRevision: "0",
					enrolledTypes: ["doc"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				});
			for (const tenantId of [ENROLLED, FLAT, RACE]) {
				await q(`INSERT INTO "${schema}".doc (workspace_id, id, version) VALUES ($1, $2, 'v1')`, [
					tenantId,
					DOC,
				]);
				expect(
					await adapter.initializeResource({
						tenantId,
						resourceId: DOC,
						owner: user("owner"),
						actor: user("owner"),
						occurredAt: new Date(),
					}),
				).toBe("applied");
			}
			expect(await enroll(ENROLLED)).toMatchObject({ status: "enrolled" });
			const calls: string[] = [];
			let raceArmed = false;
			const identity = {
				async resolvePrincipal(input: {
					readonly tenantId: string;
					readonly subject: { readonly type: string; readonly id: string };
				}): Promise<TenantPrincipal> {
					calls.push(`${input.tenantId}:${input.subject.id}`);
					if (raceArmed && input.tenantId === RACE) {
						raceArmed = false;
						await enroll(RACE);
					}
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
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						doc: {
							adapter,
							memberRoles: { viewer: "doc_viewer" },
							ownershipRole: "doc_owner",
							actions: { read: "doc:read" },
							management: {
								members: "doc:manage",
								invitations: "doc:manage",
								ownership: "doc:manage",
							},
						},
					},
				}),
				identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
			});
			const grant = (tenantId: string, resourceId: string) =>
				sharing.forTenant({ tenantId, actor: user("owner") }).execute({
					kind: "grantRole",
					resource: { type: "doc", id: resourceId },
					subject: user("bob"),
					role: "viewer",
					idempotencyKey: `g-${tenantId}-${resourceId}`,
				});
			const accept = (tenantId: string, resourceId: string) =>
				sharing.forTenant({ tenantId, actor: user("bob") }).execute({
					kind: "acceptInvitation",
					resource: { type: "doc", id: resourceId },
					token: "not-a-token",
					idempotencyKey: `a-${tenantId}-${resourceId}`,
				} as never);
			const members = async () =>
				Number(
					(await q(`SELECT count(*)::int AS n FROM "${schema}"."rbw_${suffix}_rolebook_member"`))[0]
						?.n,
				);
			// Enrolled tenant, malformed AND valid resource ids: typed unavailable, zero generic calls.
			// C0-1 (enrolled-tenant classification): the sentinel's thrown typed `enrolled`
			// escapes execute unchanged.
			for (const resourceId of ["not-a-uuid", DOC]) {
				await expectEnrolledRefusal(grant(ENROLLED, resourceId));
				await expectEnrolledRefusal(accept(ENROLLED, resourceId));
			}
			expect(calls).toEqual([]);
			// A statically impossible tenant closes before SQL: uniform refusal, no generic call.
			expect(await grant("not-a-tenant", DOC)).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(await accept("not-a-tenant", DOC)).toMatchObject({
				ok: false,
				code: "INVITATION_UNAVAILABLE",
			});
			expect(calls).toEqual([]);
			// Proved flat + malformed resource id: the established ordinary not-found (generic route).
			expect(await grant(FLAT, "not-a-uuid")).toMatchObject({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(calls.length).toBeGreaterThan(0);
			expect(await grant(FLAT, DOC)).toMatchObject({ ok: true });
			// Enrollment after the sentinel's flat proof, before the generic writer: refused, no effect.
			const before = await members();
			raceArmed = true;
			await expectEnrolledRefusal(grant(RACE, DOC));
			expect(raceArmed).toBe(false);
			expect(await members()).toBe(before);
		} finally {
			await pool.end();
			await q(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			await sql.close();
		}
	},
	60_000,
);
