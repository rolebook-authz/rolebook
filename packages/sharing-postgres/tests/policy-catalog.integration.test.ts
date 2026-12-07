import { expect, test } from "bun:test";
/**
 * Qualified policy identity and HW-8 catalog (design v3 §7) on real PostgreSQL:
 * flat zero-entry publication, legacy-shaped construction routed through HW-8, shadow/foreign
 * families, header/catalog permanence and trusted-role boundary, rollback guard, the 256 cap,
 * post-admission registration refusal, and the registration races with publication and enrollment
 * (both orders, T0 lock mode, READ COMMITTED fresh post-G probe, G real row version).
 */
import { createHash } from "node:crypto";
import { definePolicy } from "@rolebook/core";
import { type PolicyStore } from "@rolebook/sharing";
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import { createPostgresHierarchyStore } from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPolicyCatalogRegistrationMigrations } from "../src/policy-catalog.js";
import {
	getPostgresPolicyAuthority,
	postgresPolicyFenceIssuer,
	samePostgresPolicyFence,
} from "../src/policy-store.js";
import { withSerializableRetry } from "../src/sql.js";
import {
	type BunSql,
	bunShimExecutor,
	createHierarchyFixture,
	deferred,
	executorFor,
	type HierarchyFixture,
	qualifiedIdentifier,
	sqlIdentifier,
	sqlState,
	waitForLockWait,
} from "./hierarchy-pg-harness.js";
import { postgresLegacyRoleUrl, postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const actor = { type: "user", id: "admin" };
const at = new Date("2026-11-13T00:00:00.000Z");
const mismatch = { code: "HIERARCHY_UNAVAILABLE", reason: "policy_profile_mismatch" };

const resources = {
	tenant_admin: { actions: ["enroll"] },
	workspace: { actions: ["read"] },
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
	note: { actions: ["read"] },
} as const;
const role = <S extends "folder" | "document">(scope: S) => ({
	scope,
	rules: [{ effect: "allow" as const, permission: `${scope}:read` as `${S}:read` }],
});
const compatible = definePolicy({
	version: "2",
	resources,
	roles: { folder_viewer: role("folder"), document_viewer: role("document") },
});
/** Folders now require a workspace parent: every stored root folder becomes illegal (HW-8). */
const rootsIllegal = definePolicy({
	version: "3",
	resources: { ...resources, folder: { parent: "workspace", actions: ["read"], recursive: true } },
	roles: { folder_viewer: role("folder"), document_viewer: role("document") },
});
const graph = hierarchyTypeGraph(compatible.resources);

let ids = 0;
async function publish(store: PolicyStore, policy: ReturnType<typeof definePolicy>) {
	return publishDocument(store, JSON.stringify(policy));
}

/** Saves `document` verbatim (the store does not interpret it) and activates it. */
async function publishDocument(store: PolicyStore, document: string) {
	const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
	await store.saveVersion({
		version: { digest, document, createdAt: at, createdBy: actor },
		audit: { id: `save-${++ids}`, action: "policy.version_saved", digest, actor, occurredAt: at },
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: `activate-${++ids}`, action: "policy.activated", digest, actor, occurredAt: at },
	});
}

const enrollmentInput = (tenantId: string, policyGeneration = "0") => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration,
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
});

function hierarchy(fixture: HierarchyFixture, sql: BunSql, executor = executorFor(sql)) {
	return createPostgresHierarchyStore({
		executor,
		profile: fixture.profile,
		policyStore: fixture.policyStore,
	});
}

/** A second control profile B in the fixture schema with one `note` family (not yet cataloged). */
async function profileB(fixture: HierarchyFixture, sql: BunSql) {
	await sql.unsafe(`CREATE TABLE note (
  workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`);
	const descriptor = {
		resourceType: "note",
		table: [fixture.schema, "note"] as const,
		sharingTablePrefix: `rbn_${fixture.schema.slice(-12)}`,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		hierarchyControl: { schema: fixture.schema, prefix: "rolebook_ctl_b" },
		resourceFromRow: () => {
			throw new Error("unused");
		},
	};
	for (const migration of createResourceSharingMigrations(descriptor))
		await sql.unsafe(migration.sql);
	return { schema: fixture.schema, prefix: "rolebook_ctl_b" };
}

function registration(
	fixture: HierarchyFixture,
	profiles: readonly { schema: string; prefix: string }[],
) {
	const [step] = createPolicyCatalogRegistrationMigrations({
		policyStore: fixture.policyStore,
		profiles,
	});
	if (!step) throw new Error("no step");
	return step.sql;
}

async function run(sql: BunSql, statement: string) {
	try {
		await sql.unsafe(statement);
		return "ok";
	} catch (error) {
		return `${sqlState(error) ?? "?"}:${String((error as Error).message)}`;
	}
}

/** Pauses a serializable transaction right after the first query matching `pattern` returns. */
function pausingExecutor(base: ParameterizedSqlExecutor, pattern: RegExp) {
	const reached = deferred();
	const release = deferred();
	let armed = true;
	let queries = 0;
	const executor: ParameterizedSqlExecutor = {
		query: base.query.bind(base),
		transaction: (options, operation) =>
			base.transaction(options, (tx) =>
				operation(
					asSerializablePostgresTransaction({
						async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
							queries += 1;
							const result = await tx.query<TRow>(sql, values);
							if (armed && pattern.test(sql)) {
								armed = false;
								reached.resolve();
								await release.promise;
							}
							return result;
						},
						transaction: tx.transaction.bind(tx),
					}),
				),
			),
	};
	return {
		executor,
		reached: reached.promise,
		release: () => release.resolve(),
		queries: () => queries,
	};
}

postgresTest(
	"1: a verified zero-entry store publishes flat; a missing header or catalog refuses before any outcome",
	async () => {
		const fixture = await createHierarchyFixture(1, { withoutPolicyCatalog: true });
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			const store = createPostgresPolicyStore({ executor: executorFor(sql) });
			expect(await publish(store, compatible)).toMatchObject({
				status: "activated",
				generation: "1",
			});
			// Header/catalog are permanent: TRUNCATE and DELETE refuse (statement- and row-level).
			for (const statement of [
				"TRUNCATE rolebook_policy_header",
				"TRUNCATE rolebook_policy_catalog",
				"DELETE FROM rolebook_policy_header",
				"UPDATE rolebook_policy_header SET protocol_version = 2",
				`UPDATE rolebook_policy_header SET policy_store_id = '["other","rolebook"]'`,
				"UPDATE rolebook_policy_header SET catalog_generation = catalog_generation + 2",
			])
				expect(await run(sql, statement)).toMatch(/^(23514|23001):/);
			// An unmigrated (legacy) store: dropping the header makes every outcome unavailable.
			await sql.unsafe("DROP TABLE rolebook_policy_header");
			for (const call of [
				() => store.readActivePointer(),
				() => publish(store, rootsIllegal),
				() => store.readTenantRolesRevision({ tenantId: "t1" }),
			])
				await expect(call()).rejects.toMatchObject(mismatch);
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			expect(await store.readActivePointer()).toMatchObject({ generation: "1" });
			await sql.unsafe("DROP TABLE rolebook_policy_catalog");
			await expect(store.readActivePointer()).rejects.toMatchObject(mismatch);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"3: temp and view shadows and a mixed namespace family refuse; qualified capture ignores search_path",
	async () => {
		const fixture = await createHierarchyFixture(2);
		const [sql, other] = fixture.connections;
		if (!sql || !other) throw new Error("connection");
		const shadow = `${fixture.schema}_shadow`;
		try {
			const store = createPostgresPolicyStore({ executor: executorFor(sql) });
			expect(await store.readActivePointer()).toMatchObject({ generation: "0" });
			// The restricted contract role cannot create TEMP shadows at all (CI ACL boundary).
			expect(
				await run(
					sql,
					"CREATE TEMP TABLE rolebook_policy_active (singleton boolean, generation bigint, digest text)",
				),
			).toMatch(/^42501:/);
			// A non-permanent (UNLOGGED) shadow earlier on the search path: refused before any outcome.
			await sql.unsafe(`CREATE SCHEMA "${shadow}"`);
			await sql.unsafe(
				`CREATE UNLOGGED TABLE "${shadow}".rolebook_policy_active (singleton boolean, generation bigint, digest text)`,
			);
			await sql.unsafe(`SET search_path TO "${shadow}", "${fixture.schema}", pg_catalog`);
			await expect(
				createPostgresPolicyStore({ executor: bunShimExecutor(sql) }).readActivePointer(),
			).rejects.toMatchObject(mismatch);
			// The qualified hierarchy provider never resolves through search_path: unaffected.
			expect(await hierarchy(fixture, sql).enroll(graph, enrollmentInput("t1"))).toMatchObject({
				status: "enrolled",
			});
			await sql.unsafe(`DROP TABLE "${shadow}".rolebook_policy_active`);
			await sql.unsafe(`SET search_path TO "${fixture.schema}", pg_catalog`);
			// A view of the same name in an earlier search_path schema: mixed namespace + view, refused.
			await other.unsafe(
				`CREATE VIEW "${shadow}".rolebook_policy_active AS SELECT * FROM "${fixture.schema}".rolebook_policy_active`,
			);
			await other.unsafe(`SET search_path TO "${shadow}", "${fixture.schema}", pg_catalog`);
			await expect(
				(async () => {
					await other.unsafe("BEGIN ISOLATION LEVEL SERIALIZABLE");
					try {
						const { capturePostgresPolicyStore } = await import("../src/policy-catalog.js");
						await capturePostgresPolicyStore(
							{
								query: async <TRow extends SqlRow = SqlRow>(q: string, v?: readonly SqlValue[]) => {
									const rows = await other.unsafe(q, v);
									return { rows: [...rows] as unknown as TRow[], rowCount: rows.length };
								},
								transaction: async () => {
									throw new Error("nested");
								},
							},
							"rolebook",
						);
					} finally {
						await other.unsafe("ROLLBACK");
					}
				})(),
			).rejects.toMatchObject(mismatch);
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"2/HW-8: the legacy-shaped publisher routes through the full catalog once it is non-empty (null-safe roots)",
	async () => {
		const fixture = await createHierarchyFixture(1);
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			const policies = createPostgresPolicyStore({ executor: executorFor(sql) });
			const store = hierarchy(fixture, sql);
			// C0-3 (store-proof classification): the COMPATIBLE baseline is active before
			// enrollment and before the first structure call; enrollment binds its generation.
			expect(await publish(policies, compatible)).toMatchObject({ status: "activated" });
			const baseline = await policies.readActivePointer();
			expect(baseline).toMatchObject({ generation: "1" });
			await store.enroll(graph, enrollmentInput("t1", baseline.generation));
			await store.structure(
				graph,
				"t1",
				{ authorityEpoch: "epoch-1", states: ["building"] },
				{
					kind: "create",
					target: { type: "folder", id: "f0" },
					parent: null,
				},
			);
			// The stored ROOT folder becomes illegal when folders must have a workspace parent: refused.
			await expect(publish(policies, rootsIllegal)).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "policy_incompatible",
			});
			// Nothing published: the compatible baseline stays current.
			expect(await policies.readActivePointer()).toEqual(baseline);
			// A cataloged family whose registry row disappears is never silently skipped: an extra
			// (un-cataloged) family in a cataloged profile refuses publication too.
			await profileBInto(fixture, sql);
			await expect(publish(policies, compatible)).resolves.toMatchObject({
				status: "already_active",
			});
			const third = definePolicy({ ...compatible, version: "4" } as never);
			await expect(publish(policies, third)).rejects.toMatchObject(mismatch);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"HW-8 conversion faults: an unusable proposed document is policy_incompatible; a malformed registry identifier or cataloged profile is policy_profile_mismatch with its cause; nothing publishes",
	async () => {
		const fixture = await createHierarchyFixture(1);
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			const policies = createPostgresPolicyStore({ executor: executorFor(sql) });
			expect(await publish(policies, compatible)).toMatchObject({ status: "activated" });
			const baseline = await policies.readActivePointer();
			// The catalog is non-empty, so HW-8 must turn the stored document into a policy graph.
			// Neither text that is not JSON nor JSON that is not a valid policy ever publishes.
			for (const document of [
				"{not json",
				JSON.stringify({ version: "9", resources: { folder: { parent: "missing" } }, roles: {} }),
			]) {
				const refused = await publishDocument(policies, document).catch((error) => error);
				expect(refused).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "policy_incompatible",
				});
				expect((refused as Error).cause).toBeDefined();
				expect(await policies.readActivePointer()).toEqual(baseline);
			}
			// TEST SETUP (C1 drift, direct SQL): a registry row of this profile whose sharing prefix is
			// not a valid identifier. Registry resolution refuses it with the identifier error as cause.
			await sql.unsafe(`ALTER TABLE ${fixture.tables.descriptorProfile} DISABLE TRIGGER USER`);
			await sql.unsafe(
				`INSERT INTO ${fixture.tables.descriptorProfile} (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id)
VALUES ('Bad Prefix', 'note', 'note|x', $1, $1, $2)`,
				[fixture.schema, fixture.tables.profileId],
			);
			const v5 = definePolicy({ ...compatible, version: "5" } as never);
			const badRegistry = await publish(policies, v5).catch((error) => error);
			expect(badRegistry).toMatchObject(mismatch);
			expect((badRegistry as Error).cause).toBeInstanceOf(Error);
			expect(await policies.readActivePointer()).toEqual(baseline);
			// Control: without that row the same publication is accepted.
			await sql.unsafe(
				`DELETE FROM ${fixture.tables.descriptorProfile} WHERE sharing_table_prefix = 'Bad Prefix'`,
			);
			await sql.unsafe(`ALTER TABLE ${fixture.tables.descriptorProfile} ENABLE TRIGGER USER`);
			expect(await publish(policies, v5)).toMatchObject({ status: "activated" });
			const current = await policies.readActivePointer();
			// TEST SETUP (C1 drift, direct SQL): the catalog's profile id stays canonical
			// `[schema, prefix]` JSON (so the catalog itself validates) but names a schema that is not a
			// valid identifier: its control tables cannot be derived, refused with that cause.
			const rows = (await sql.unsafe(
				"SELECT entry_index, descriptor, control_profile_id FROM rolebook_policy_catalog ORDER BY entry_index",
			)) as { entry_index: number; descriptor: string; control_profile_id: string }[];
			expect(rows.length).toBeGreaterThan(0);
			const profileId = rows[0]?.control_profile_id ?? "";
			const profile = JSON.parse(profileId) as [string, string];
			const badProfile = JSON.stringify(["Bad Schema", profile[1]]);
			await sql.unsafe("ALTER TABLE rolebook_policy_catalog DISABLE TRIGGER USER");
			for (const row of rows) {
				if (row.control_profile_id !== profileId) continue;
				const descriptor = (JSON.parse(row.descriptor) as string[]).map((value) =>
					value === profileId ? badProfile : value,
				);
				expect(descriptor).toContain(badProfile);
				await sql.unsafe(
					"UPDATE rolebook_policy_catalog SET control_profile_id = $1, descriptor = $2 WHERE entry_index = $3",
					[badProfile, JSON.stringify(descriptor), row.entry_index],
				);
			}
			await sql.unsafe("ALTER TABLE rolebook_policy_catalog ENABLE TRIGGER USER");
			const v6 = definePolicy({ ...compatible, version: "6" } as never);
			const badProfileError = await publish(policies, v6).catch((error) => error);
			expect(badProfileError).toMatchObject(mismatch);
			expect((badProfileError as Error).cause).toBeInstanceOf(Error);
			expect(await policies.readActivePointer()).toEqual(current);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

/** Adds an un-cataloged family to the fixture's ALREADY cataloged profile, by direct SQL (C1 drift). */
async function profileBInto(fixture: HierarchyFixture, sql: BunSql) {
	await sql.unsafe(`ALTER TABLE ${fixture.tables.descriptorProfile} DISABLE TRIGGER USER`);
	await sql.unsafe(
		`INSERT INTO ${fixture.tables.descriptorProfile} (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id)
VALUES ('rbx_extra', 'note', 'note|x', $1, $1, $2)`,
		[fixture.schema, fixture.tables.profileId],
	);
	await sql.unsafe(`ALTER TABLE ${fixture.tables.descriptorProfile} ENABLE TRIGGER USER`);
}

postgresTest(
	"6/7: registration is complete-catalog, capped at 256 (refused before writing 257), and refused after any admission",
	async () => {
		const fixture = await createHierarchyFixture(1, { withoutPolicyCatalog: true });
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			// 255 foreign-but-canonical entries, appended through the trusted path's own triggers.
			await sql.unsafe(`DO $$
BEGIN
  FOR i IN 1..255 LOOP
    INSERT INTO rolebook_policy_catalog (entry_index, sharing_table_prefix, resource_type, descriptor_binding, resource_schema,
      sharing_schema, control_profile_id, descriptor, catalog_generation)
    VALUES (i, 'p' || i, 'note', 'b', 'ext', 'ext', '["ext","c"]',
      '["p' || i || '","note","b","ext","ext","[\\"ext\\",\\"c\\"]"]', 1);
  END LOOP;
  UPDATE rolebook_policy_header SET catalog_generation = 1;
END $$`);
			// The fixture profile needs 2 entries: 257 > 256, refused before any write.
			expect(await run(sql, registration(fixture, [fixture.profile]))).toContain("256 descriptors");
			expect([
				...(await sql.unsafe("SELECT count(*)::int AS n FROM rolebook_policy_catalog")),
			]).toEqual([{ n: 255 }]);
			// A direct 257th append is refused by the catalog trigger too.
			expect(
				await run(
					sql,
					`INSERT INTO rolebook_policy_catalog VALUES (257, 'z', 'note', 'b', 'ext', 'ext', '["ext","c"]', '["z","note","b","ext","ext","[\\"ext\\",\\"c\\"]"]', 2)`,
				),
			).toMatch(/^23514:/);
		} finally {
			await fixture.close();
		}
		const second = await createHierarchyFixture(1);
		const [db] = second.connections;
		if (!db) throw new Error("connection");
		try {
			// Identical rerun: idempotent, no new generation.
			expect(await run(db, registration(second, [second.profile]))).toBe("ok");
			expect([
				...(await db.unsafe("SELECT catalog_generation::text AS g FROM rolebook_policy_header")),
			]).toEqual([{ g: "1" }]);
			const b = await profileB(second, db);
			await hierarchy(second, db).enroll(graph, enrollmentInput("t1"));
			// Any admission in a registered profile refuses a new registration (rolled back whole).
			expect(await run(db, registration(second, [b]))).toContain("admitted tenants");
			expect([
				...(await db.unsafe("SELECT count(*)::int AS n FROM rolebook_policy_catalog")),
			]).toEqual([{ n: 2 }]);
			// Catalog rows are append-only; rollback refuses while the catalog is non-empty.
			for (const statement of [
				"UPDATE rolebook_policy_catalog SET resource_type = 'x'",
				"DELETE FROM rolebook_policy_catalog",
			])
				expect(await run(db, statement)).toMatch(/^23001:/);
			for (const step of createPolicyStoreRollbackMigrations())
				expect(await run(db, step.sql)).toContain("catalog is not empty");
			expect([
				...(await db.unsafe("SELECT to_regclass('rolebook_policy_version') IS NOT NULL AS kept")),
			]).toEqual([{ kept: true }]);
		} finally {
			await second.close();
		}
	},
	120_000,
);

postgresTest(
	"registration over two profiles supplied in reverse order: canonical profileId lock and registration order, both profiles cataloged",
	async () => {
		const fixture = await createHierarchyFixture(1, { withoutPolicyCatalog: true });
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			const b = await profileB(fixture, sql);
			const a = fixture.tables.profileId;
			const bTables = hierarchyControlTables(b);
			const ids = [a, bTables.profileId];
			// The canonical order is ascending profileId; the input below is its reverse.
			expect([...ids].sort()).toEqual(ids);
			const step = (profiles: readonly { schema: string; prefix: string }[]) => {
				const [only, ...rest] = createPolicyCatalogRegistrationMigrations({
					policyStore: fixture.policyStore,
					profiles,
				});
				if (!only || rest.length > 0) throw new Error("expected one registration step");
				return only;
			};
			const reversed = step([b, fixture.profile]);
			// Input order never changes the migration: identical name and SQL either way.
			expect(reversed).toEqual(step([fixture.profile, b]));
			expect(reversed.name).toEndWith(`:register:${ids.join(",")}`);
			// T0 takes every affected registry lock in canonical profile order (deadlock avoidance
			// between concurrent registrations), and each profile's registration block follows that
			// same order.
			const locks = [fixture.tables.descriptorProfile, bTables.descriptorProfile].map((table) =>
				reversed.sql.indexOf(
					`LOCK TABLE ${qualifiedIdentifier(table)} IN SHARE ROW EXCLUSIVE MODE;`,
				),
			);
			expect(locks.every((index) => index >= 0)).toBe(true);
			expect(locks[0]).toBeLessThan(locks[1] as number);
			const blocks = ids.map((id) => reversed.sql.indexOf(`  -- profile ${id}\n`));
			expect(blocks.every((index) => index >= 0)).toBe(true);
			expect(blocks[0]).toBeLessThan(blocks[1] as number);
			// Applied on the real server: both profiles' families are cataloged, A's before B's, with
			// one issuer binding each.
			expect(await run(sql, reversed.sql)).toBe("ok");
			const catalog = [
				...(await sql.unsafe(
					"SELECT entry_index, resource_type, control_profile_id FROM rolebook_policy_catalog ORDER BY entry_index",
				)),
			] as { entry_index: number; resource_type: string; control_profile_id: string }[];
			expect(catalog.map((row) => row.entry_index)).toEqual(catalog.map((_, index) => index + 1));
			const profiles = catalog.map((row) => row.control_profile_id);
			expect(new Set(profiles)).toEqual(new Set(ids));
			expect(profiles).toEqual([...profiles].sort());
			expect(catalog.filter((row) => row.control_profile_id === bTables.profileId)).toEqual([
				expect.objectContaining({ resource_type: "note" }),
			]);
			for (const tables of [fixture.tables, bTables])
				expect([
					...(await sql.unsafe(
						`SELECT control_profile_id FROM ${qualifiedIdentifier(tables.policyIssuer)}`,
					)),
				]).toEqual([{ control_profile_id: tables.profileId }]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"8: rollback drops header, catalog and the six relations atomically only while the catalog is empty",
	async () => {
		const fixture = await createHierarchyFixture(1, { withoutPolicyCatalog: true });
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			for (const step of createPolicyStoreRollbackMigrations())
				expect(await run(sql, step.sql)).toBe("ok");
			for (const name of ["policy_header", "policy_catalog", "policy_active", "policy_version"])
				expect([...(await sql.unsafe(`SELECT to_regclass('rolebook_${name}') AS r`))]).toEqual([
					{ r: null },
				]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"8 (PostgreSQL): old writer credentials with policy-table DML cannot touch header or catalog",
	async () => {
		if (!postgresLegacyRoleUrl) throw new Error("ROLEBOOK_POSTGRES_LEGACY_ROLE_URL is required");
		const fixture = await createHierarchyFixture(1);
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		const legacy = new Bun.SQL({ url: postgresLegacyRoleUrl, max: 1 }) as unknown as BunSql;
		const schema = sqlIdentifier(fixture.schema);
		try {
			await sql.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO rolebook_legacy_writer`);
			await sql.unsafe(
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.rolebook_policy_active, ${schema}.rolebook_policy_version TO rolebook_legacy_writer`,
			);
			// The old publisher's grant is real ...
			expect(
				await run(legacy, `UPDATE ${schema}.rolebook_policy_active SET generation = generation`),
			).toBe("ok");
			// ... but header/catalog DML belongs to the trusted runtime/migration role only.
			for (const statement of [
				`SELECT * FROM ${schema}.rolebook_policy_header`,
				`UPDATE ${schema}.rolebook_policy_header SET catalog_generation = catalog_generation + 1`,
				`DELETE FROM ${schema}.rolebook_policy_catalog`,
				`INSERT INTO ${schema}.rolebook_policy_catalog (entry_index) VALUES (3)`,
				`TRUNCATE ${schema}.rolebook_policy_catalog`,
			])
				expect(await run(legacy, statement)).toMatch(/^42501:/);
		} finally {
			await sql.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM rolebook_legacy_writer`);
			await sql.unsafe(`REVOKE USAGE ON SCHEMA ${schema} FROM rolebook_legacy_writer`);
			await legacy.close();
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"5a: a publisher whose snapshot precedes registration fails serialization and retries into HW-8",
	async () => {
		const fixture = await createHierarchyFixture(2, { withoutPolicyCatalog: true });
		const [sql, other] = fixture.connections;
		if (!sql || !other) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			const plain = createPostgresPolicyStore({ executor: executorFor(sql) });
			// A tenant enrolled... is not possible before registration; seed a stored root link that
			// `rootsIllegal` would invalidate once the catalog is non-empty.
			const document = JSON.stringify(rootsIllegal);
			const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
			await plain.saveVersion({
				version: { digest, document, createdAt: at, createdBy: actor },
				audit: { id: "s-race", action: "policy.version_saved", digest, actor, occurredAt: at },
			});
			// C0-3 (store-proof classification): the COMPATIBLE baseline is active (catalog
			// still empty) before the racing publisher's snapshot, enrollment and the structure call.
			expect(await publish(plain, compatible)).toMatchObject({ status: "activated" });
			const baseline = await plain.readActivePointer();
			expect(baseline).toMatchObject({ generation: "1" });
			// Pause the publisher right after its first snapshot-taking statement (the capture).
			const pause = pausingExecutor(
				executorFor(other),
				/pg_catalog\.pg_class c ON c\.oid = to_regclass/,
			);
			const racing = createPostgresPolicyStore({
				executor: pause.executor,
				serializableRetry: { attempts: 3, backoffMs: () => 0 },
			});
			const publishing = racing.activate({
				digest,
				expectedGeneration: baseline.generation,
				activatedAt: at,
				activatedBy: actor,
				audit: { id: "a-race", action: "policy.activated", digest, actor, occurredAt: at },
			});
			await pause.reached;
			// Registration commits (real G row version), then a root link is stored in an enrolled tenant.
			expect(await run(sql, registration(fixture, [fixture.profile]))).toBe("ok");
			await hierarchy(fixture, sql).enroll(graph, enrollmentInput("t1", baseline.generation));
			await hierarchy(fixture, sql).structure(
				graph,
				"t1",
				{ authorityEpoch: "epoch-1", states: ["building"] },
				{ kind: "create", target: { type: "folder", id: "f0" }, parent: null },
			);
			pause.release();
			// The stale snapshot never publishes past the registration: the retry sees the catalog
			// and HW-8 refuses the incompatible policy.
			await expect(publishing).rejects.toMatchObject({ reason: "policy_incompatible" });
			expect(pause.queries()).toBeGreaterThan(3);
			expect(await plain.readActivePointer()).toEqual(baseline);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"5b: registration waiting behind an enroller's G S sees the committed admission in its fresh post-G probe",
	async () => {
		const fixture = await createHierarchyFixture(2);
		const [sql, other] = fixture.connections;
		if (!sql || !other) throw new Error("connection");
		try {
			const b = await profileB(fixture, other);
			// Pause the enroller right after its G S (FOR SHARE on the captured active pointer).
			const pause = pausingExecutor(executorFor(sql), /policy_active" WHERE singleton FOR SHARE/);
			const enrolling = hierarchy(fixture, sql, pause.executor).enroll(
				graph,
				enrollmentInput("t1"),
			);
			await pause.reached;
			// Registration of ANOTHER profile: its T0 lock does not conflict, its G UPDATE waits.
			const pid = await backendPidOf(other);
			const registering = run(other, registration(fixture, [b]));
			await waitForLockWait(fixture.observer, pid);
			pause.release();
			expect(await enrolling).toMatchObject({ status: "enrolled" });
			expect(await registering).toContain("admitted tenants");
			expect([
				...(await other.unsafe("SELECT count(*)::int AS n FROM rolebook_policy_catalog")),
			]).toEqual([{ n: 2 }]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"5c: T0 SHARE ROW EXCLUSIVE serializes registration with an enroller of the same profile; registration first leaves enrollment valid",
	async () => {
		const fixture = await createHierarchyFixture(2, { withoutPolicyCatalog: true });
		const [sql, other] = fixture.connections;
		if (!sql || !other) throw new Error("connection");
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			// Enroller holds T0 SHARE (taken before its first snapshot) and pauses there.
			const pause = pausingExecutor(executorFor(sql), /IN SHARE MODE/);
			const enrolling = hierarchy(fixture, sql, pause.executor).enroll(
				graph,
				enrollmentInput("t1"),
			);
			await pause.reached;
			const pid = await backendPidOf(other);
			const registering = run(other, registration(fixture, [fixture.profile]));
			await waitForLockWait(fixture.observer, pid);
			const lock = [
				...(await fixture.observer.unsafe(
					`SELECT l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND l.pid = $2 AND c.relname = $1 AND NOT l.granted`,
					[fixture.tables.names.descriptorProfile, pid],
				)),
			];
			expect(lock).toEqual([{ mode: "ShareRowExclusiveLock" }]);
			pause.release();
			// The enroller ran before registration: the catalog was empty, so it refused, leaving no A.
			await expect(enrolling).rejects.toMatchObject(mismatch);
			expect(await registering).toBe("ok");
			expect((await sql.unsafe(`SELECT 1 FROM ${fixture.tables.admission}`)).length).toBe(0);
			// Registration first, then enrollment: valid.
			expect(await hierarchy(fixture, sql).enroll(graph, enrollmentInput("t1"))).toMatchObject({
				status: "enrolled",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

async function backendPidOf(sql: BunSql): Promise<number> {
	const rows = await sql.unsafe("SELECT pg_backend_pid() AS pid");
	return Number(rows[0]?.pid);
}

postgresTest(
	"fence/store issuer: every option is read once; a getter flip cannot split the SQL schema from the issuer",
	async () => {
		const fixture = await createHierarchyFixture(1);
		const [sql] = fixture.connections;
		if (!sql) throw new Error("connection");
		try {
			const flipping = (executor?: ParameterizedSqlExecutor) => {
				let reads = 0;
				const schemas = [fixture.schema, `${fixture.schema}_absent`];
				return {
					get reads() {
						return reads;
					},
					options: {
						executor: executor as ParameterizedSqlExecutor,
						get schema(): string {
							return schemas[Math.min(reads++, 1)] as string;
						},
						tablePrefix: "rolebook",
					},
				};
			};
			const expected = JSON.stringify([fixture.schema, "rolebook"]);
			const forFence = flipping();
			const fence = createPostgresPolicyFence(forFence.options);
			expect(forFence.reads).toBe(1);
			expect(postgresPolicyFenceIssuer(fence)).toBe(expected);
			// The SQL uses the same first-captured schema (the flipped one does not exist).
			const result = await withSerializableRetry(executorFor(sql), (tx) =>
				fence({
					executor: tx,
					tenantId: "t1",
					expectedPolicy: { generation: "0", tenantRolesRevision: "0" },
				}),
			);
			expect(result).toBe(true);
			// The getter object itself is passed (a spread would read the getter in the test).
			const forStore = flipping(executorFor(sql));
			const store = createPostgresPolicyStore(forStore.options);
			expect(forStore.reads).toBe(1);
			expect(getPostgresPolicyAuthority(store).policyStoreId).toBe(expected);
			expect(postgresPolicyFenceIssuer(getPostgresPolicyAuthority(store).fence)).toBe(expected);
			expect(await store.readActivePointer()).toMatchObject({ generation: "0" });
			expect(samePostgresPolicyFence(fence, getPostgresPolicyAuthority(store).fence)).toBe(true);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"5d: registration and HW-8 publication take no B/A/H/link/resource/sharing row lock or write under G (EXCLUSIVE held elsewhere)",
	async () => {
		const fixture = await createHierarchyFixture(2, { withoutPolicyCatalog: true });
		const [sql, holder] = fixture.connections;
		if (!sql || !holder) throw new Error("connection");
		const t = fixture.tables;
		const guarded = [
			t.barrier,
			t.admission,
			t.hierarchyTenant,
			t.link,
			`${fixture.schema}.project`,
			`${fixture.schema}.folder`,
			`${fixture.schema}.${fixture.resource.sharingTablePrefix}_rolebook_owner`,
			`${fixture.schema}.${fixture.resource.sharingTablePrefix}_rolebook_member`,
			`${fixture.schema}.${fixture.folderResource.sharingTablePrefix}_rolebook_owner`,
			`${fixture.schema}.${fixture.folderResource.sharingTablePrefix}_rolebook_member`,
		];
		try {
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			const plain = createPostgresPolicyStore({
				executor: executorFor(sql),
				schema: fixture.schema,
			});
			const held = deferred();
			const done = deferred();
			// EXCLUSIVE conflicts with ROW SHARE (FOR SHARE/UPDATE) and ROW EXCLUSIVE (writes) but not
			// with plain snapshot reads: any lock or write on these relations would block and time out.
			const holding = holder.begin(async (tx) => {
				for (const table of guarded)
					await tx.unsafe(`LOCK TABLE ${qualifiedIdentifier(table)} IN EXCLUSIVE MODE`);
				held.resolve();
				await done.promise;
			});
			await held.promise;
			try {
				expect(
					await run(sql, `SET lock_timeout = '2s'; ${registration(fixture, [fixture.profile])}`),
				).toBe("ok");
				expect(await publish(plain, compatible)).toMatchObject({ status: "activated" });
				// Control: the held locks do block a real B writer (same timeout).
				expect(
					await run(
						sql,
						`SET lock_timeout = '500ms'; SELECT 1 FROM ${qualifiedIdentifier(t.barrier)} FOR SHARE`,
					),
				).toMatch(/^55P03:/);
			} finally {
				done.resolve();
				await holding;
			}
			expect([
				...(await sql.unsafe("SELECT count(*)::int AS n FROM rolebook_policy_catalog")),
			]).toEqual([{ n: 2 }]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);
