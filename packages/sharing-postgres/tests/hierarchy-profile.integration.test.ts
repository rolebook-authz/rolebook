/**
 * Hierarchy control profile binding (design/hierarchy-control-profile-binding.md) on real
 * PostgreSQL: every control name is schema-qualified from the descriptor's explicit, immutable
 * profile; nothing is resolved through the session search_path.
 */
import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import { createPostgresHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
	createPolicyStoreMigrations,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import { type BunSql, graph, sqlIdentifier } from "./hierarchy-pg-harness.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;

test("the longest legal qualified profile id is the full schema and prefix", () => {
	const schema = "s".repeat(63);
	let prefix = "";
	let profileId = "";
	for (let length = 1; length <= 63; length += 1) {
		const candidate = "p".repeat(length);
		try {
			profileId = hierarchyControlTables({ schema, prefix: candidate }).profileId;
			prefix = candidate;
		} catch {
			break;
		}
	}
	expect(prefix.length).toBeGreaterThan(0);
	expect(profileId).toBe(JSON.stringify([schema, prefix]));
	expect(profileId.length).toBeLessThanOrEqual(128);
	expect(() => hierarchyControlTables({ schema, prefix: `${prefix}x` })).toThrow();
});
const actor = { type: "user", id: "admin" } as const;
const occurredAt = new Date("2026-11-13T00:00:00.000Z");

function suffix() {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 10);
}

async function schemaWithProject(admin: BunSql, schema: string) {
	await admin.unsafe(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
	await admin.unsafe(
		`CREATE TABLE ${sqlIdentifier(schema)}.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
	);
	await admin.unsafe(
		`CREATE TABLE ${sqlIdentifier(schema)}.member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
	);
	await admin.unsafe(`INSERT INTO ${sqlIdentifier(schema)}.member VALUES ('w', 'admin')`);
	await admin.unsafe(`INSERT INTO ${sqlIdentifier(schema)}.project VALUES ('w', 'p1', 'v1')`);
}

function descriptor(schema: string, overrides: Partial<PostgresResourceDescriptor> = {}) {
	return {
		resourceType: "document",
		table: [schema, "project"] as const,
		sharingTablePrefix: "doc",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {}),
		...overrides,
	} as PostgresResourceDescriptor;
}

/** A pool whose every session uses `searchPath`. */
function pool(searchPath: string) {
	return new Pool({
		connectionString: postgresTestUrl,
		max: 2,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${searchPath}`,
	});
}

async function migrate(searchPath: string, resource: PostgresResourceDescriptor) {
	const p = pool(searchPath);
	try {
		for (const migration of createResourceSharingMigrations(resource)) await p.query(migration.sql);
	} finally {
		await p.end();
	}
}

function adapterFor(p: Pool, schema: string, resource: PostgresResourceDescriptor) {
	return createPostgresSharingAdapter({
		executor: createPgExecutor(p),
		resource,
		lockEligibleSubjects: createPostgresMembershipEligibilityFence({
			table: [schema, "member"],
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		}),
	});
}

async function withSchemas<T>(work: (a: string, b: string, admin: BunSql) => Promise<T>) {
	const admin = new Bun.SQL({ url: postgresTestUrl, max: 1 }) as unknown as BunSql;
	const id = suffix();
	const [a, b] = [`rb_pa_${id}`, `rb_pb_${id}`];
	try {
		await schemaWithProject(admin, a);
		await schemaWithProject(admin, b);
		return await work(a, b, admin);
	} finally {
		await admin.unsafe(`DROP SCHEMA IF EXISTS ${sqlIdentifier(a)} CASCADE`);
		await admin.unsafe(`DROP SCHEMA IF EXISTS ${sqlIdentifier(b)} CASCADE`);
		await admin.close();
	}
}

const initialize = (adapter: ReturnType<typeof adapterFor>) =>
	adapter.initializeResource({ tenantId: "w", resourceId: "p1", owner: actor, actor, occurredAt });

postgresTest(
	"1: two schemas with the same tenant and resource ids are isolated authorities",
	async () => {
		await withSchemas(async (a, b, admin) => {
			await migrate(a, descriptor(a));
			await migrate(b, descriptor(b));
			for (const schema of [a, b]) {
				const p = pool(schema);
				try {
					expect(await initialize(adapterFor(p, schema, descriptor(schema)))).toBe("applied");
				} finally {
					await p.end();
				}
			}
			for (const schema of [a, b]) {
				const tables = hierarchyControlTables({ schema, prefix: "rolebook_control" });
				const rows = await admin.unsafe(`SELECT tenant_id FROM ${tables.barrier}`);
				expect(rows.map((row) => row.tenant_id)).toEqual(["w"]);
			}
		});
	},
	60_000,
);

postgresTest(
	"2: a wrong profile, or an unqualified table resolving to another schema, refuses with no write",
	async () => {
		await withSchemas(async (a, b, admin) => {
			await migrate(a, descriptor(a));
			await migrate(b, descriptor(b));
			// Resource bound to profile A; the adapter claims profile B for the same resource.
			const pa = pool(a);
			try {
				await expect(
					initialize(adapterFor(pa, a, descriptor(a, { hierarchyControl: { schema: b } }))),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			} finally {
				await pa.end();
			}
			// An unqualified table explicitly bound to profile A, on a connection whose search_path
			// starts with schema B: the resource resolves to B, so the binding does not match.
			await migrate(
				a,
				descriptor(a, {
					table: "project",
					hierarchyControl: { schema: a },
					sharingTablePrefix: "udoc",
				}),
			);
			const pb = pool(`${b},${a}`);
			try {
				await expect(
					initialize(
						adapterFor(
							pb,
							b,
							descriptor(a, {
								table: "project",
								hierarchyControl: { schema: a },
								sharingTablePrefix: "udoc",
							}),
						),
					),
				).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			} finally {
				await pb.end();
			}
			for (const schema of [a, b])
				expect(
					(await admin.unsafe(`SELECT 1 FROM ${sqlIdentifier(schema)}.doc_rolebook_owner`)).length,
				).toBe(0);
			// An unqualified table with no explicit profile cannot even be migrated.
			expect(() =>
				createResourceSharingMigrations(
					descriptor(a, { table: "project", sharingTablePrefix: "bare" }),
				),
			).toThrow("explicit hierarchy control schema");
		});
	},
	60_000,
);

postgresTest(
	"3: the same qualified resource and profile succeed under a different search_path",
	async () => {
		await withSchemas(async (a, b) => {
			await migrate(a, descriptor(a));
			// Schema b holds no sharing tables for this prefix, so unqualified sharing tables still
			// resolve to a; the qualified control references never depend on search_path at all.
			const p = pool(`${b},${a}`);
			try {
				expect(await initialize(adapterFor(p, a, descriptor(a)))).toBe("applied");
			} finally {
				await p.end();
			}
		});
	},
	60_000,
);

postgresTest(
	"4: enrolling a type registered under another profile refuses before any barrier lock",
	async () => {
		await withSchemas(async (a, b, admin) => {
			await migrate(a, descriptor(a));
			await migrate(b, descriptor(b, { resourceType: "folder", sharingTablePrefix: "fold" }));
			const p = pool(a);
			try {
				// The registry precondition refuses before the policy store is even consulted.
				const store = createPostgresHierarchyStore({
					executor: createPgExecutor(p),
					profile: { schema: a, prefix: "rolebook_control" },
					policyStore: { schema: a, tablePrefix: "rolebook" },
				});
				await expect(
					store.enroll(graph, {
						tenantId: "w",
						authorityEpoch: "e",
						configurationGeneration: "c",
						policyGeneration: "0",
						tenantRolesRevision: "0",
						enrolledTypes: ["document", "folder"],
						bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
					}),
				).rejects.toMatchObject({ reason: "profile_unbound" });
				const tables = hierarchyControlTables({ schema: a, prefix: "rolebook_control" });
				expect((await admin.unsafe(`SELECT 1 FROM ${tables.barrier}`)).length).toBe(0);
				expect((await admin.unsafe(`SELECT 1 FROM ${tables.admission}`)).length).toBe(0);
			} finally {
				await p.end();
			}
		});
	},
	60_000,
);

postgresTest(
	"5/6: missing control, legacy unbound binding and rebinding all fail closed",
	async () => {
		await withSchemas(async (a, b, admin) => {
			await migrate(a, descriptor(a));
			const tables = hierarchyControlTables({ schema: a, prefix: "rolebook_control" });
			// The binding is immutable once set.
			await expect(
				(async () => {
					await admin.unsafe(
						`UPDATE ${sqlIdentifier(a)}.rolebook_sharing_descriptor_binding SET hierarchy_control_profile_id = 'other'`,
					);
				})(),
			).rejects.toThrow("immutable");
			// A bound descriptor cannot be rebound to another profile by a later migration.
			await expect(migrate(a, descriptor(a, { hierarchyControl: { schema: b } }))).rejects.toThrow(
				"another hierarchy control profile",
			);
			// The registry rows are permanent.
			await expect(
				(async () => {
					await admin.unsafe(`DELETE FROM ${tables.descriptorProfile}`);
				})(),
			).rejects.toThrow("permanent");
			// A legacy (unbound) binding row: writers are unavailable, and the caller's own work rolls back.
			await admin.unsafe(
				`ALTER TABLE ${sqlIdentifier(a)}.rolebook_sharing_descriptor_binding DISABLE TRIGGER USER`,
			);
			await admin.unsafe(
				`UPDATE ${sqlIdentifier(a)}.rolebook_sharing_descriptor_binding SET hierarchy_control_schema = NULL, hierarchy_control_prefix = NULL, hierarchy_control_profile_id = NULL`,
			);
			await admin.unsafe(
				`ALTER TABLE ${sqlIdentifier(a)}.rolebook_sharing_descriptor_binding ENABLE TRIGGER USER`,
			);
			const p = pool(a);
			try {
				const adapter = adapterFor(p, a, descriptor(a));
				await expect(initialize(adapter)).rejects.toMatchObject({ reason: "profile_mismatch" });
				let swallowed: unknown;
				await expect(
					adapter.withLifecycleTransaction(async (tx) => {
						await tx.query(`UPDATE ${sqlIdentifier(a)}.project SET version = 'touched'`);
						try {
							await adapter.initializeResourceInTransaction(tx, {
								tenantId: "w",
								resourceId: "p1",
								owner: actor,
								actor,
								occurredAt,
							});
						} catch (error) {
							swallowed = error;
						}
						return "done";
					}),
				).rejects.toMatchObject({ reason: "profile_mismatch" });
				expect(swallowed).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
				expect([
					...(await admin.unsafe(`SELECT version FROM ${sqlIdentifier(a)}.project`)),
				]).toEqual([{ version: "v1" }]);
				// The explicit upgrade migration binds the reviewed profile once; writes then work.
				await migrate(a, descriptor(a));
				expect(await initialize(adapter)).toBe("applied");
				// Missing control tables are unavailable, never unfenced.
				await admin.unsafe(`DROP TABLE ${tables.descriptorProfile}`);
				await expect(
					adapter.applyMutation({
						tenantId: "w",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "1",
						actor,
						requiredEligibleSubjects: [actor],
						mutation: { kind: "grantRole", subject: { type: "user", id: "x" }, role: "viewer" },
						audit: {
							id: "a1",
							tenantId: "w",
							resourceType: "document",
							resourceId: "p1",
							actor,
							action: "member.granted",
							subject: { type: "user", id: "x" },
							occurredAt,
							idempotencyKey: "k1",
						},
						idempotencyKey: "k1",
						idempotencyFingerprint: "f1",
					}),
				).rejects.toMatchObject({ reason: "profile_unbound" });
			} finally {
				await p.end();
			}
		});
	},
	60_000,
);

postgresTest(
	"7: a new family is never adopted into a profile with an admitted tenant; a bound rerun stays idempotent",
	async () => {
		await withSchemas(async (a, _b, admin) => {
			for (const table of ["folder", "note"])
				await admin.unsafe(
					`CREATE TABLE ${sqlIdentifier(a)}.${table} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
				);
			const folder = descriptor(a, {
				resourceType: "folder",
				table: [a, "folder"],
				sharingTablePrefix: "fold",
			});
			const note = descriptor(a, {
				resourceType: "note",
				table: [a, "note"],
				sharingTablePrefix: "note",
			});
			await migrate(a, descriptor(a));
			await migrate(a, folder);
			const control = hierarchyControlTables({ schema: a, prefix: "rolebook_control" });
			const p = pool(a);
			try {
				// v3: policy header/catalog and registration of both families before enrollment.
				for (const migration of createPolicyStoreMigrations()) await p.query(migration.sql);
				for (const migration of createPolicyCatalogRegistrationMigrations({
					policyStore: { schema: a, tablePrefix: "rolebook" },
					profiles: [{ schema: a, prefix: "rolebook_control" }],
				}))
					await p.query(migration.sql);
				const store = createPostgresHierarchyStore({
					executor: createPgExecutor(p),
					profile: { schema: a, prefix: "rolebook_control" },
					policyStore: { schema: a, tablePrefix: "rolebook" },
				});
				expect(
					await store.enroll(graph, {
						tenantId: "w",
						authorityEpoch: "e",
						configurationGeneration: "c",
						policyGeneration: "0",
						tenantRolesRevision: "0",
						enrolledTypes: ["document", "folder"],
						bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
					}),
				).toEqual({ status: "enrolled", lifecycleGeneration: "1" });
				// Already-bound, exactly matching reruns remain idempotent behind the admission.
				await migrate(a, descriptor(a));
				await migrate(a, folder);
				// A genuinely new family is refused: no registration, no profile adoption.
				await expect(migrate(a, note)).rejects.toThrow("already has admitted tenants");
				expect([
					...(await admin.unsafe(
						`SELECT sharing_table_prefix AS p FROM ${control.descriptorProfile} ORDER BY 1`,
					)),
				]).toEqual([{ p: "doc" }, { p: "fold" }]);
				expect([
					...(await admin.unsafe(
						`SELECT hierarchy_control_profile_id AS id FROM ${sqlIdentifier(a)}.rolebook_sharing_descriptor_binding WHERE sharing_table_prefix = 'note'`,
					)),
				]).toEqual([{ id: null }]);
				// Its adapter stays unavailable, with no sharing write.
				await admin.unsafe(`INSERT INTO ${sqlIdentifier(a)}.note VALUES ('w', 'p1', 'v1')`);
				await expect(initialize(adapterFor(p, a, note))).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "profile_unbound",
				});
				expect(
					(await admin.unsafe(`SELECT 1 FROM ${sqlIdentifier(a)}.note_rolebook_owner`)).length,
				).toBe(0);
			} finally {
				await p.end();
			}
		});
	},
	60_000,
);

postgresTest(
	"8: adoption refuses over an unproven prior (pre-profile) hierarchy authority",
	async () => {
		await withSchemas(async (a, _b, admin) => {
			await admin.unsafe(
				`CREATE TABLE ${sqlIdentifier(a)}.rolebook_hierarchy_admission (tenant_id text PRIMARY KEY)`,
			);
			await admin.unsafe(
				`INSERT INTO ${sqlIdentifier(a)}.rolebook_hierarchy_admission VALUES ('w')`,
			);
			await expect(migrate(a, descriptor(a))).rejects.toThrow("unproven prior hierarchy authority");
			const control = hierarchyControlTables({ schema: a, prefix: "rolebook_control" });
			expect((await admin.unsafe(`SELECT 1 FROM ${control.descriptorProfile}`)).length).toBe(0);
			// An empty prior table proves no prior admission: adoption then proceeds once.
			await admin.unsafe(`DELETE FROM ${sqlIdentifier(a)}.rolebook_hierarchy_admission`);
			await migrate(a, descriptor(a));
			const p = pool(a);
			try {
				expect(await initialize(adapterFor(p, a, descriptor(a)))).toBe("applied");
			} finally {
				await p.end();
			}
		});
	},
	60_000,
);
