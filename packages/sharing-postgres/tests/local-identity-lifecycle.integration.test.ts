import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import {
	createPostgresLocalIdentityLifecycle,
	createPostgresLocalIdentityProjection,
	type SerializablePostgresTransaction,
	withSerializableTransaction,
} from "../src/index.js";
import { ref, setup, user } from "./hierarchy-control-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const tenantId = "acme";
const scope = { resource: ref("tenant", tenantId), appliesTo: "descendants" } as const;
const initial = {
	eligible: true,
	revision: "1",
	assignments: [],
	groups: [],
	attributes: {},
	expiry: null,
};

suite("PostgreSQL local identity lifecycle", () => {
	let lab: Awaited<ReturnType<typeof setup>>;
	let lifecycle: ReturnType<typeof createPostgresLocalIdentityLifecycle>;
	let projection: ReturnType<typeof createPostgresLocalIdentityProjection>;

	beforeAll(async () => {
		lab = await setup();
		const table = [lab.schema, "identity_projection"];
		lifecycle = createPostgresLocalIdentityLifecycle({ table, tenantId });
		projection = createPostgresLocalIdentityProjection({ table });
	}, 30_000);
	afterAll(async () => {
		await lab?.close();
	});

	const run = <T>(work: (tx: SerializablePostgresTransaction) => Promise<T>) =>
		withSerializableTransaction(lab.executor, work);
	async function row(subject: ResourceRef, tenant = tenantId) {
		const result = await lab.executor.query(
			`SELECT eligible, revision::text, assignments, groups, attributes,
  to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expiry
FROM identity_projection WHERE tenant_id = $1 AND subject_type = $2 AND id = $3`,
			[tenant, subject.type, subject.id],
		);
		return result.rows[0];
	}

	async function capture(subject: ResourceRef) {
		const { principal } = await run((executor) =>
			projection.identity.resolvePrincipalInTransaction({ executor, tenantId, subject }),
		);
		const facts = principal.authorizationFacts ?? [];
		expect(facts).toHaveLength(1);
		const revalidate = () =>
			run((executor) => projection.revalidateAuthorizationFacts({ executor, tenantId, facts }));
		expect(await revalidate()).toBe(true);
		return { principal, revalidate };
	}

	test("provision and grant replay preserve evidence, while changes and deletion invalidate it", async () => {
		const subject = user("new");
		const provision = () => run((tx) => lifecycle.provisionInTransaction(tx, subject));
		const grant = () =>
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, "admin", true));
		const ban = () => run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, false));
		const remove = () => run((tx) => lifecycle.removeInTransaction(tx, subject));

		expect(await provision()).toBe(true);
		expect(await row(subject)).toEqual(initial);
		const empty = await capture(subject);
		expect(await grant()).toBe(true);
		expect(await empty.revalidate()).toBe("conflict");
		const admin = await capture(subject);
		const assignments = [{ subject, role: "admin", scope }];
		expect(admin.principal.assignments).toEqual(assignments);
		expect(await grant()).toBe(false);
		expect(await admin.revalidate()).toBe(true);
		expect(await row(subject)).toEqual({ ...initial, assignments, revision: "2" });

		expect(await ban()).toBe(true);
		expect(await admin.revalidate()).toBe("conflict");
		const banned = await capture(subject);
		expect(banned.principal.eligible).toBe(false);
		expect(await provision()).toBe(false);
		expect(await ban()).toBe(false);
		expect(await banned.revalidate()).toBe(true);
		expect(await row(subject)).toEqual({ ...initial, assignments, eligible: false, revision: "3" });

		expect(await remove()).toBe(true);
		expect(await row(subject)).toBeUndefined();
		expect(await banned.revalidate()).toBe("conflict");
		expect(await remove()).toBe(false);
	});

	test("revocation removes every matching grant and preserves unrelated authority and expiry", async () => {
		const subject = user("existing");
		const grant = { subject, role: "admin", scope };
		const unrelated = [
			{ ...grant, role: "Admin" },
			{ ...grant, subject: ref("team", subject.id) },
			{ ...grant, subject: user("other") },
			{ ...grant, scope: { ...scope, appliesTo: "self" } },
			{ ...grant, scope: { ...scope, resource: ref("tenant", "elsewhere") } },
			{ ...grant, scope: { ...scope, resource: ref("workspace", tenantId) } },
		];
		const groups = [ref("team", "design")];
		const attributes = { department: "design" };
		const expiry = "2099-01-02T03:04:05.123456Z";
		const assignments = [grant, ...unrelated, { ...grant, metadata: { source: "import" } }];
		await lab.executor.query(
			`INSERT INTO identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, false, 7, $4, $5, $6, $7)`,
			[
				tenantId,
				subject.type,
				subject.id,
				JSON.stringify(assignments),
				JSON.stringify(groups),
				JSON.stringify(attributes),
				expiry,
			],
		);
		const setRole = (granted: boolean) =>
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, "admin", granted));
		expect(await setRole(false)).toBe(true);
		expect(await setRole(false)).toBe(false);
		const preserved = { eligible: false, assignments: unrelated, groups, attributes, expiry };
		expect(await row(subject)).toEqual({ ...preserved, revision: "8" });
		expect(await setRole(true)).toBe(true);
		const restored = await row(subject);
		expect(restored).toEqual({
			...preserved,
			revision: "9",
			assignments: expect.arrayContaining([...unrelated, grant]),
		});
		expect(restored?.assignments).toHaveLength(unrelated.length + 1);
		expect(await run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, true))).toBe(true);
		expect(await row(subject)).toEqual({ ...restored, eligible: true, revision: "10" });
	});

	test("concurrent grants retain both roles and advance the revision twice", async () => {
		const subject = user("concurrent");
		await run((tx) => lifecycle.provisionInTransaction(tx, subject));
		const grant = (role: string) =>
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, role, true));
		expect(await Promise.all([grant("editor"), grant("viewer")])).toEqual([true, true]);
		const { principal } = await capture(subject);
		expect(principal.assignments.map(({ role }) => role).sort()).toEqual(["editor", "viewer"]);
		expect((await row(subject))?.revision).toBe("3");
	});

	test("setters require an exact tenant, subject type and id, and removal leaves neighbours intact", async () => {
		const subject = user("shared");
		const team = ref("team", subject.id);
		const other = user("neighbour");
		const peer = createPostgresLocalIdentityLifecycle({
			table: [lab.schema, "identity_projection"],
			tenantId: "peer",
		});
		await run(async (tx) => {
			await peer.provisionInTransaction(tx, subject);
			await lifecycle.provisionInTransaction(tx, team);
			await lifecycle.provisionInTransaction(tx, other);
		});
		await expect(
			run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, false)),
		).rejects.toThrow();
		await expect(
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, "admin", true)),
		).rejects.toThrow();
		await run(async (tx) => {
			expect(await lifecycle.provisionInTransaction(tx, subject)).toBe(true);
			expect(await lifecycle.setEligibilityInTransaction(tx, subject, false)).toBe(true);
			expect(await lifecycle.setTenantRoleInTransaction(tx, subject, "admin", true)).toBe(true);
			expect(await lifecycle.removeInTransaction(tx, subject)).toBe(true);
		});
		expect(await row(subject)).toBeUndefined();
		expect(await row(subject, "peer")).toEqual(initial);
		expect(await row(team)).toEqual(initial);
		expect(await row(other)).toEqual(initial);
	});

	test("the caller rolls back an application write and identity changes together", async () => {
		const subject = user("rollback");
		await expect(
			run(async (tx) => {
				await tx.query("INSERT INTO workspace (workspace_id, id, version) VALUES ($1, 'w1', '1')", [
					tenantId,
				]);
				expect(await lifecycle.provisionInTransaction(tx, subject)).toBe(true);
				expect(await lifecycle.setTenantRoleInTransaction(tx, subject, "admin", true)).toBe(true);
				throw new Error("application aborted");
			}),
		).rejects.toThrow("application aborted");
		expect(await row(subject)).toBeUndefined();
		expect(
			(await lab.executor.query("SELECT id FROM workspace WHERE workspace_id = $1", [tenantId]))
				.rows,
		).toEqual([]);
	});

	test("catching a helper error cannot commit an application-only change", async () => {
		const subject = user("absent");
		await expect(
			run(async (tx) => {
				await tx.query("INSERT INTO workspace (workspace_id, id, version) VALUES ($1, 'w2', '1')", [
					tenantId,
				]);
				await lifecycle.setEligibilityInTransaction(tx, subject, false).catch(() => false);
			}),
		).rejects.toThrow("Missing or invalid local identity projection");
		expect((await lab.executor.query("SELECT id FROM workspace WHERE id = 'w2'")).rowCount).toBe(0);
	});

	test("revision arithmetic stays exact through the last bigint and rejects overflow", async () => {
		const subject = user("counter");
		await run((tx) => lifecycle.provisionInTransaction(tx, subject));
		await lab.executor.query(
			"UPDATE identity_projection SET revision = 9223372036854775806 WHERE tenant_id = $1 AND subject_type = $2 AND id = $3",
			[tenantId, subject.type, subject.id],
		);
		expect(await run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, false))).toBe(true);
		expect(await run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, false))).toBe(
			false,
		);
		await expect(
			run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, true)),
		).rejects.toThrow("revision exhausted");
		expect(await row(subject)).toEqual({
			...initial,
			eligible: false,
			revision: "9223372036854775807",
		});
	});

	test("invalid configuration, subjects, roles and flags fail closed", async () => {
		const table = [lab.schema, "identity_projection"];
		expect(() => createPostgresLocalIdentityLifecycle({ table, tenantId: "" })).toThrow();
		expect(() => createPostgresLocalIdentityLifecycle({ table: "bad;table", tenantId })).toThrow();
		const subject = user("invalid");
		await run((tx) => lifecycle.provisionInTransaction(tx, subject));
		const spoofed = { ...subject, tenantId: "peer" };
		const flag = "false" as unknown as boolean;
		await expect(run((tx) => lifecycle.provisionInTransaction(tx, user("")))).rejects.toThrow();
		await expect(run((tx) => lifecycle.removeInTransaction(tx, spoofed))).rejects.toThrow();
		await expect(
			run((tx) => lifecycle.setEligibilityInTransaction(tx, subject, flag)),
		).rejects.toThrow();
		await expect(
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, "", true)),
		).rejects.toThrow();
		await expect(
			run((tx) => lifecycle.setTenantRoleInTransaction(tx, subject, "admin", flag)),
		).rejects.toThrow();
		expect(await row(subject)).toEqual(initial);
	});
});
