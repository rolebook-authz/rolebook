import { expect } from "bun:test";
import { check, definePolicy, type RolebookPolicy, trustedResource } from "@rolebook/core";
import postgres from "postgres";
import {
	createPostgresLocalIdentityAdapter,
	createPostgresLocalIdentityLifecycle,
	withSerializableTransaction,
} from "../src/index.js";
import { createPostgresJsExecutor } from "../src/postgres-js.js";
import { postgresTest, setup, user } from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

postgresTest(
	"a concurrent admin grant survives a ban retry without reactivating the account",
	async () => {
		if (!postgresTestUrl) throw new Error("Missing test database");
		const lab = await setup();
		const client = postgres(postgresTestUrl);
		try {
			const { executor, schema } = lab;
			const other = createPostgresJsExecutor(client);
			const tenantId = "t1";
			const subject = user("bob");
			const config = { tenantId, table: [schema, "identity_projection"] as const };
			const people = createPostgresLocalIdentityLifecycle(config);
			const { source } = createPostgresLocalIdentityAdapter({ executor, ...config });
			const resolve = () => source.resolvePrincipal({ tenantId, subject });
			let attempts = 0;
			await withSerializableTransaction(executor, async (tx) => {
				// Fix the pg snapshot before postgres.js commits the competing grant.
				await tx.query("SELECT revision FROM identity_projection WHERE id = $1", [subject.id]);
				if (++attempts === 1) {
					await withSerializableTransaction(other, (writer) =>
						people.setTenantRoleInTransaction(writer, subject, "admin", true),
					);
				}
				await people.setEligibilityInTransaction(tx, subject, false);
			});
			expect(attempts).toBe(2);
			const banned = await resolve();
			expect(banned.eligible).toBe(false);
			expect(banned.authorizationFacts?.[0]?.values.revision).toBe("3");

			const policy: RolebookPolicy = definePolicy({
				version: "1",
				resources: {
					tenant: { actions: ["manage"] },
					space: { parent: "tenant", actions: ["read"] },
				},
				roles: {
					admin: { scope: "tenant", rules: [{ effect: "allow", permission: "space:read" }] },
				},
			});
			const canRead = async (id: string) => {
				const principal = await resolve();
				return (
					principal.eligible &&
					check(policy, {
						subject: principal.subject,
						assignments: principal.assignments,
						permission: "space:read",
						resource: trustedResource({ type: "space", id: "s" }, [{ type: "tenant", id }], {}),
					}).allowed
				);
			};
			await withSerializableTransaction(other, (tx) =>
				people.setEligibilityInTransaction(tx, subject, true),
			);
			expect(await canRead(tenantId)).toBe(true);
			expect(await canRead("other")).toBe(false);
			await withSerializableTransaction(executor, (tx) =>
				people.setTenantRoleInTransaction(tx, subject, "admin", false),
			);
			expect(await canRead(tenantId)).toBe(false);
		} finally {
			await client.end();
			await lab.close();
		}
	},
);
