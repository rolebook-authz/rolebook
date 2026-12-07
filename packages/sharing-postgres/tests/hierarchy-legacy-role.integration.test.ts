/**
 * R6 §6 old-credential drain on real PostgreSQL with a second, separately provisioned LOGIN role
 * (`ROLEBOOK_POSTGRES_LEGACY_ROLE_URL`, CONNECT only, no CREATE, no memberships). The schema owner
 * grants the old role the write access a previous release had, the old role's SQL demonstrably
 * bypasses the new protocol (it writes a membership into an ENROLLED tenant, which no new writer can),
 * then the owner revokes it and every protected table family refuses every write with SQLSTATE 42501,
 * for same ids across tenants too. A protocol number checked only by new code could not stop this.
 *
 * CI must provision the disposable role (see progress artifact); this suite fails, never skips, when
 * PostgreSQL is required and the URL is missing.
 */
import { expect, test } from "bun:test";
import { enrollHierarchyTenant } from "@rolebook/sharing/internal/transaction-runtime";
import { postgresHierarchySession } from "../src/hierarchy-store.js";
import { withSerializableRetry } from "../src/index.js";
import {
	type BunSql,
	createHierarchyFixture,
	enrollment,
	executorFor,
	fixtureTables,
	graph,
	qualifiedIdentifier,
	sqlIdentifier,
	sqlState,
} from "./hierarchy-pg-harness.js";
import { testDoubleEnrollmentPolicy } from "./policy-identity-test-double.js";
import { postgresLegacyRoleUrl, postgresRequired, postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const tables = fixtureTables;
const LEGACY_ROLE = "rolebook_legacy_writer";

postgresTest("legacy role URL is provisioned whenever PostgreSQL is required", () => {
	if (postgresRequired) expect(postgresLegacyRoleUrl).toBeDefined();
});

async function attempt(
	sql: BunSql,
	statement: string,
	values: readonly (string | number | null)[] = [],
) {
	try {
		await sql.unsafe(statement, values);
		return "ok";
	} catch (error) {
		return sqlState(error) ?? String(error);
	}
}

postgresTest(
	"revoked old credentials cannot write any protected table family",
	async () => {
		if (!postgresLegacyRoleUrl) {
			throw new Error(
				"ROLEBOOK_POSTGRES_LEGACY_ROLE_URL is required for the R6 old-role drain suite",
			);
		}
		const fixture = await createHierarchyFixture(1);
		const legacy = new Bun.SQL({ url: postgresLegacyRoleUrl, max: 1 }) as unknown as BunSql;
		const [owner] = fixture.connections;
		if (!owner) throw new Error("connection");
		const schema = sqlIdentifier(fixture.schema);
		const prefix = fixture.resource.sharingTablePrefix;
		const families: Record<
			string,
			{ table: string; insert: string; values: (tenant: string) => (string | number | null)[] }
		> = {
			owner: {
				table: `${prefix}_rolebook_owner`,
				insert:
					"(tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES ($1, 'p1', 'user', 'mallory', now(), 'user', 'mallory', 'x')",
				values: (tenant) => [tenant],
			},
			member: {
				table: `${prefix}_rolebook_member`,
				insert:
					"(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id) VALUES ($1, 'p1', 'user', 'mallory', 'editor', now(), 'user', 'mallory')",
				values: (tenant) => [tenant],
			},
			invitation: {
				table: `${prefix}_rolebook_invitation`,
				insert:
					"(tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id) VALUES ($1, 'p1', 'i-old', 'user', 'mallory', 'editor', 'd', now() + interval '1 day', now(), 'user', 'mallory')",
				values: (tenant) => [tenant],
			},
			barrier: {
				table: tables.barrier,
				insert: "(tenant_id, revision) VALUES ($1, 0)",
				values: (tenant) => [`${tenant}-new`],
			},
			admission: {
				table: tables.admission,
				insert:
					"(tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation, policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id, bootstrap_incarnation) VALUES ($1, 'active', 99, 'forged', 1, 'c', 1, 0, '[]', 'tenant_admin', 'a', '1')",
				values: (tenant) => [tenant],
			},
			hierarchyTenant: {
				table: tables.hierarchyTenant,
				insert: "(tenant_id, revision) VALUES ($1, 0)",
				values: (tenant) => [tenant],
			},
			link: {
				table: tables.link,
				insert:
					"(tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) VALUES ($1, 'folder', 'forged', NULL, NULL, 0, 1)",
				values: (tenant) => [tenant],
			},
			principalGeneration: {
				table: tables.principalGeneration,
				insert:
					"(tenant_id, subject_type, subject_id, generation) VALUES ($1, 'user', 'mallory', 0)",
				values: (tenant) => [tenant],
			},
		};
		try {
			// Qualifier: the old role is a separate, non-owning, non-member CONNECT-only login.
			const ownerRole = String((await owner.unsafe("SELECT current_user AS name"))[0]?.name ?? "");
			expect(ownerRole).not.toBe("");
			expect(ownerRole).not.toBe(LEGACY_ROLE);
			const role = await legacy.unsafe(
				`SELECT current_user AS name,
  (SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS elevated,
  has_schema_privilege(current_user, ${`'${fixture.schema}'`}, 'CREATE') AS can_create,
  pg_has_role(current_user, $1, 'MEMBER') AS member_of_contract`,
				[ownerRole],
			);
			expect([...role]).toEqual([
				{ name: LEGACY_ROLE, elevated: false, can_create: false, member_of_contract: false },
			]);
			await owner.unsafe(
				"INSERT INTO project (workspace_id, id, version) VALUES ('w1', 'p1', 'v1'), ('w2', 'p1', 'v1')",
			);
			await withSerializableRetry(executorFor(owner), (tx) =>
				enrollHierarchyTenant(
					postgresHierarchySession(tx, tables),
					graph,
					enrollment("w1"),
					testDoubleEnrollmentPolicy(tables.profileId, "0", "0", { tx, tables }),
				),
			);
			// The previous release's access: usage plus DML on the protected families.
			await owner.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${LEGACY_ROLE}`);
			const all = Object.values(families).map((family) => qualifiedIdentifier(family.table));
			await owner.unsafe(
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ${all.join(", ")} TO ${LEGACY_ROLE}`,
			);
			await legacy.unsafe(`SET search_path TO ${schema}, pg_catalog`);
			// Before drain: old SQL writes a membership into the ENROLLED tenant, bypassing B/A entirely.
			const member = families.member;
			if (!member) throw new Error("member family");
			expect(
				await attempt(legacy, `INSERT INTO ${qualifiedIdentifier(member.table)} ${member.insert}`, [
					"w1",
				]),
			).toBe("ok");
			expect([
				...(await owner.unsafe(
					`SELECT tenant_id, subject_id FROM ${qualifiedIdentifier(member.table)}`,
				)),
			]).toEqual([{ tenant_id: "w1", subject_id: "mallory" }]);
			// Drain and revoke the old credential's write access (USAGE kept to isolate table privileges).
			await owner.unsafe(`REVOKE ALL ON ${all.join(", ")} FROM ${LEGACY_ROLE}`);
			for (const [name, family] of Object.entries(families)) {
				const table = qualifiedIdentifier(family.table);
				for (const tenant of ["w1", "w2"]) {
					const outcomes = {
						family: name,
						tenant,
						insert: await attempt(
							legacy,
							`INSERT INTO ${table} ${family.insert}`,
							family.values(tenant),
						),
						update: await attempt(
							legacy,
							`UPDATE ${table} SET tenant_id = tenant_id WHERE tenant_id = $1`,
							[tenant],
						),
						delete: await attempt(legacy, `DELETE FROM ${table} WHERE tenant_id = $1`, [tenant]),
						select: await attempt(legacy, `SELECT 1 FROM ${table} LIMIT 1`),
					};
					expect(outcomes).toEqual({
						family: name,
						tenant,
						insert: "42501",
						update: "42501",
						delete: "42501",
						select: "42501",
					});
				}
			}
			// The current role still operates; the enrolled tenant's admission is untouched by old SQL.
			const admitted = await owner.unsafe(
				`SELECT state, authority_epoch FROM ${qualifiedIdentifier(tables.admission)}`,
			);
			expect([...admitted]).toEqual([{ state: "building", authority_epoch: "epoch-1" }]);
		} finally {
			await legacy.close();
			// Remove the schema grant before the schema goes, so no privilege outlives the fixture.
			await owner
				.unsafe(`REVOKE ALL ON SCHEMA ${schema} FROM ${LEGACY_ROLE}`)
				.catch(() => undefined);
			await fixture.close();
		}
	},
	60_000,
);
