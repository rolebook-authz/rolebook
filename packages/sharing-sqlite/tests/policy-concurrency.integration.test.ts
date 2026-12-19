import { describe, expect, test } from "bun:test";
import { isPolicyStoreRowError, PolicyUnavailableError } from "@rolebook/sharing";
import { sharingAdapterContractSubjects } from "@rolebook/sharing-testkit";
import {
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../src/index.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import {
	openFilePolicyDatabase,
	policyDatabaseFor,
	policyVersionsSqliteFactory,
} from "./policy-sqlite-harness.js";
import { sqlGet, sqlRun } from "./support.js";

const { owner, editor } = sharingAdapterContractSubjects;
const actor = { type: owner.type, id: owner.id };
const now = new Date("2025-01-01T00:00:00.000Z");
const digest = (byte: string) => `sha256:${byte.repeat(32)}`;
const busyRetry = Object.freeze({ attempts: 80, backoffMs: () => 15 });

function deferred(): { promise: Promise<void>; resolve(): void } {
	let resolvePromise: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise() };
}

function eligibilityHold(): {
	held: { promise: Promise<void> };
	release: { resolve(): void };
	arm(): void;
	lock(): Promise<boolean>;
} {
	const held = deferred();
	const release = deferred();
	let armed = false;
	return {
		held,
		release,
		arm() {
			armed = true;
		},
		async lock() {
			if (!armed) return true;
			held.resolve();
			await release.promise;
			return true;
		},
	};
}

function roleWrite(name: "custom:racer", revision: string, generation: string, auditId: string) {
	return {
		role: {
			tenantId: "tenant_a",
			resourceType: "project",
			name,
			template: "viewer",
			rules: "[]",
			createdAt: now,
			createdBy: actor,
			updatedAt: now,
			updatedBy: actor,
		},
		expectedRevision: revision,
		expectedGeneration: generation,
		audit: {
			id: auditId,
			action: "custom_role.defined" as const,
			tenantId: "tenant_a",
			actor,
			occurredAt: now,
		},
	};
}

/** Pause inside the role upsert, while its BEGIN IMMEDIATE still holds the file lock. */
function holdOnRoleUpsert(executor: ParameterizedSqliteExecutor): {
	readonly executor: ParameterizedSqliteExecutor;
	arm(): void;
	readonly held: Promise<void>;
	release(): void;
} {
	const held = deferred();
	const gate = deferred();
	let armed = false;
	return {
		held: held.promise,
		arm() {
			armed = true;
		},
		release: () => gate.resolve(),
		executor: {
			query: (sql, values) => executor.query(sql, values),
			transaction: (options, operation) =>
				executor.transaction(options, async (transaction) =>
					operation({
						query: (async (sql, values) => {
							const result = await transaction.query(sql, values);
							if (armed && sql.includes("excluded.template")) {
								armed = false;
								held.resolve();
								await gate.promise;
							}
							return result;
						}) as ParameterizedSqliteExecutor["query"],
						transaction: transaction.transaction.bind(transaction),
					}),
				),
		},
	};
}

describe("SQLite policy concurrency", () => {
	test("pointer refresh reads the committed snapshot while another connection holds the writer lock", async () => {
		const file = await openFilePolicyDatabase();
		try {
			const store = createSqlitePolicyStore({
				executor: file.secondary.executor,
				busyRetry: { attempts: 1 },
			});
			const baseline = await store.readActivePointer();
			await file.primary.executor.transaction({ behavior: "immediate" }, async () => {
				expect(await store.readActivePointer()).toEqual(baseline);
			});
		} finally {
			await file.dispose();
		}
	});
	test("an activation during an open mutation transaction waits for it", async () => {
		const file = await openFilePolicyDatabase();
		const gate = eligibilityHold();
		try {
			const store = createSqlitePolicyStore({ executor: file.primary.executor, busyRetry });
			await store.saveVersion({
				version: { digest: digest("aa"), document: "{}", createdAt: now, createdBy: actor },
				audit: { id: "save-aa", action: "policy.version_saved", actor, occurredAt: now },
			});
			await store.saveVersion({
				version: { digest: digest("bb"), document: "{}", createdAt: now, createdBy: actor },
				audit: { id: "save-bb", action: "policy.version_saved", actor, occurredAt: now },
			});
			expect(
				(
					await store.activate({
						digest: digest("aa"),
						expectedGeneration: "0",
						activatedAt: now,
						activatedBy: actor,
						audit: { id: "act-aa", action: "policy.activated", actor, occurredAt: now },
					})
				).status,
			).toBe("activated");
			await file.primary.executor.query(
				`INSERT INTO ${file.primary.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
			);
			const adapter = createSqliteSharingAdapter({
				executor: file.primary.executor,
				resource: file.primary.resource,
				clock: { now: () => now },
				busyRetry,
				fencePolicy: createSqlitePolicyFence(),
				lockEligibleSubjects: () => gate.lock(),
			});
			expect(
				await adapter.initializeResource({
					tenantId: "tenant_a",
					resourceId: "project_1",
					owner,
					actor: owner,
					occurredAt: now,
				}),
			).toBe("applied");
			gate.arm();
			const applying = adapter.applyMutation({
				tenantId: "tenant_a",
				resourceId: "project_1",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
				actor: owner,
				requiredEligibleSubjects: [owner, editor],
				idempotencyKey: "grant-held",
				idempotencyFingerprint: "grant-held",
				mutation: { kind: "grantRole", subject: editor, role: "viewer" },
				audit: {
					id: "grant-held",
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: owner,
					action: "member.granted",
					occurredAt: now,
					idempotencyKey: "grant-held",
				},
			});
			await gate.held.promise;
			const other = createSqlitePolicyStore({ executor: file.secondary.executor, busyRetry });
			let activated = false;
			const activating = other
				.activate({
					digest: digest("bb"),
					expectedGeneration: "1",
					activatedAt: now,
					activatedBy: actor,
					audit: { id: "act-wait", action: "policy.activated", actor, occurredAt: now },
				})
				.finally(() => {
					activated = true;
				});
			const raced = await Promise.race([
				activating.then(() => "activated" as const),
				new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 250)),
			]);
			expect(raced).toBe("waiting");
			expect(activated).toBe(false);
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await activating).toEqual({ status: "activated", generation: "2" });
		} finally {
			gate.release.resolve();
			await file.dispose();
		}
	});

	test("a mutation started after activation sees the new generation", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		try {
			await fixture.seed();
			const saved = await fixture.sharing.policies.saveDraft({
				policy: (await import("@rolebook/sharing-testkit")).policyContractPolicies.v2,
				actor,
			});
			expect(saved.ok).toBe(true);
			if (!saved.ok) return;
			const published = await fixture.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			});
			expect(published).toMatchObject({ ok: true, generation: "2" });
			fixture.setNow(new Date(fixture.now().getTime() + 1_000));
			const granted = await fixture.sharing
				.forTenant({ tenantId: "tenant_a", actor: owner })
				.execute({
					kind: "grantRole",
					resource: { type: "project", id: "project_1" },
					subject: editor,
					role: "viewer",
					idempotencyKey: "after-activation",
				});
			expect(granted.ok).toBe(true);
			if (granted.ok) expect(granted.policyVersion?.startsWith("2:")).toBe(true);
		} finally {
			await database?.dispose();
		}
	});

	test("tenant-role update and delete race", async () => {
		const file = await openFilePolicyDatabase();
		const held = holdOnRoleUpsert(file.primary.executor);
		try {
			const writer = createSqlitePolicyStore({ executor: held.executor, busyRetry });
			const deleter = createSqlitePolicyStore({ executor: file.secondary.executor, busyRetry });
			expect(
				(await writer.writeTenantRole(roleWrite("custom:racer", "0", "0", "role-custom:racer")))
					.status,
			).toBe("applied");
			held.arm();
			const updating = writer.writeTenantRole(
				roleWrite("custom:racer", "1", "0", "role-custom:racer-update"),
			);
			await held.held;
			const deleting = deleter.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:racer",
				expectedRevision: "1",
				deletedAt: now,
				deletedBy: actor,
				audit: {
					id: "role-custom:racer-delete",
					action: "custom_role.deleted",
					tenantId: "tenant_a",
					actor,
					occurredAt: now,
				},
			});
			const raced = await Promise.race([
				deleting.then(() => "done" as const),
				new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 250)),
			]);
			expect(raced).toBe("waiting");
			held.release();
			expect(await updating).toMatchObject({ status: "applied", revision: "2" });
			expect(await deleting).toMatchObject({ status: "conflict" });
		} finally {
			held.release();
			await file.dispose();
		}
	});

	test("writeTenantRole racing an in-flight mutation", async () => {
		const file = await openFilePolicyDatabase();
		const gate = eligibilityHold();
		try {
			const store = createSqlitePolicyStore({ executor: file.primary.executor, busyRetry });
			await store.saveVersion({
				version: { digest: digest("aa"), document: "{}", createdAt: now, createdBy: actor },
				audit: { id: "save-aa", action: "policy.version_saved", actor, occurredAt: now },
			});
			expect(
				(
					await store.activate({
						digest: digest("aa"),
						expectedGeneration: "0",
						activatedAt: now,
						activatedBy: actor,
						audit: { id: "act-aa", action: "policy.activated", actor, occurredAt: now },
					})
				).status,
			).toBe("activated");
			await file.primary.executor.query(
				`INSERT INTO ${file.primary.projectTable} (workspace_id, id, version, visibility) VALUES ('tenant_a', 'project_1', 'v1', 'private')`,
			);
			const adapter = createSqliteSharingAdapter({
				executor: file.primary.executor,
				resource: file.primary.resource,
				clock: { now: () => now },
				busyRetry,
				fencePolicy: createSqlitePolicyFence(),
				lockEligibleSubjects: () => gate.lock(),
			});
			expect(
				await adapter.initializeResource({
					tenantId: "tenant_a",
					resourceId: "project_1",
					owner,
					actor: owner,
					occurredAt: now,
				}),
			).toBe("applied");
			gate.arm();
			const applying = adapter.applyMutation({
				tenantId: "tenant_a",
				resourceId: "project_1",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
				actor: owner,
				requiredEligibleSubjects: [owner, editor],
				idempotencyKey: "grant-race",
				idempotencyFingerprint: "grant-race",
				mutation: { kind: "grantRole", subject: editor, role: "viewer" },
				audit: {
					id: "grant-race",
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: owner,
					action: "member.granted",
					occurredAt: now,
					idempotencyKey: "grant-race",
				},
			});
			await gate.held.promise;
			const other = createSqlitePolicyStore({ executor: file.secondary.executor, busyRetry });
			const writing = other.writeTenantRole(
				roleWrite("custom:racer", "0", "1", "role-custom:racer"),
			);
			const raced = await Promise.race([
				writing.then(() => "done" as const),
				new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 250)),
			]);
			expect(raced).toBe("waiting");
			gate.release.resolve();
			expect(await applying).toMatchObject({ status: "applied" });
			expect(await writing).toEqual({ status: "applied", revision: "1" });
		} finally {
			gate.release.resolve();
			await file.dispose();
		}

		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		try {
			await fixture.seed();
			const generation = (await fixture.store.readActivePointer()).generation;
			const revision = await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" });
			fixture.beforeNextApply(async () => {
				const written = await fixture.store.writeTenantRole(
					roleWrite("custom:racer", revision, generation, "role-reverse"),
				);
				expect(written.status).toBe("applied");
			});
			const granted = await fixture.sharing
				.forTenant({ tenantId: "tenant_a", actor: owner })
				.execute({
					kind: "grantRole",
					resource: { type: "project", id: "project_1" },
					subject: editor,
					role: "viewer",
					idempotencyKey: "reverse-race",
				});
			expect(granted).toMatchObject({ ok: false, code: "TENANT_ROLES_CHANGED" });
		} finally {
			await database?.dispose();
		}
	});

	test("a thrown policy fence rolls back", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("the SQLite factory registers its database");
		try {
			await fixture.seed();
			const membersBefore = (
				await sqlGet<{ count: number }>(
					database.executor,
					"SELECT count(*) AS count FROM project_rolebook_member",
				)
			)?.count;
			fixture.throwFromNextFence();
			await expect(
				fixture.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "project_1" },
					subject: editor,
					role: "viewer",
					idempotencyKey: "fence-throws",
				}),
			).rejects.toThrow("policy fence failed");
			const membersAfter = (
				await sqlGet<{ count: number }>(
					database.executor,
					"SELECT count(*) AS count FROM project_rolebook_member",
				)
			)?.count;
			expect(membersAfter).toBe(membersBefore);
			const idempotency = (
				await sqlGet<{ count: number }>(
					database.executor,
					"SELECT count(*) AS count FROM project_rolebook_idempotency",
				)
			)?.count;
			expect(idempotency).toBe(0);
		} finally {
			await database?.dispose();
		}
	});

	test("a failing policy audit insert rolls back", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("the SQLite factory registers its database");
		try {
			await sqlRun(
				database.executor,
				`CREATE TRIGGER rolebook_policy_audit_fail
BEFORE INSERT ON rolebook_policy_audit
BEGIN
  SELECT RAISE(ABORT, 'policy audit append failed');
END`,
			);
			const versionsBefore = (
				await sqlGet<{ count: number }>(
					database.executor,
					"SELECT count(*) AS count FROM rolebook_policy_version",
				)
			)?.count;
			await expect(
				fixture.store.saveVersion({
					version: { digest: digest("ee"), document: "{}", createdAt: now, createdBy: actor },
					audit: { id: "audit-fails", action: "policy.version_saved", actor, occurredAt: now },
				}),
			).rejects.toThrow(/policy audit append failed/);
			const versionsAfter = (
				await sqlGet<{ count: number }>(
					database.executor,
					"SELECT count(*) AS count FROM rolebook_policy_version",
				)
			)?.count;
			expect(versionsAfter).toBe(versionsBefore);
		} finally {
			await database?.dispose();
		}
	});

	test("counters are read as text past 2^53", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("the SQLite factory registers its database");
		try {
			await sqlRun(
				database.executor,
				"INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('tenant_a', 9007199254740993)",
			);
			expect(await fixture.store.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe(
				"9007199254740993",
			);
			await sqlRun(
				database.executor,
				"UPDATE rolebook_policy_active SET generation = 9007199254740993 WHERE singleton = 1",
			);
			expect((await fixture.store.readActivePointer()).generation).toBe("9007199254740993");
		} finally {
			await database?.dispose();
		}
	});

	test("a row-decoding error from the SQLite store is corruption, not unavailability", async () => {
		const fixture = await policyVersionsSqliteFactory().create();
		const database = policyDatabaseFor(fixture.store);
		if (!database) throw new Error("the SQLite factory registers its database");
		try {
			await sqlRun(database.executor, "PRAGMA foreign_keys = OFF");
			await sqlRun(
				database.executor,
				"UPDATE rolebook_policy_active SET digest = 'not-a-digest' WHERE singleton = 1",
			);
			await sqlRun(database.executor, "PRAGMA foreign_keys = ON");
			let corrupt = false;
			try {
				await fixture.store.readActivePointer();
			} catch (error) {
				corrupt = isPolicyStoreRowError(error);
			}
			expect(corrupt).toBe(true);
			fixture.setNow(new Date(fixture.now().getTime() + 1_000));
			const session = fixture.sharing.forTenant({ tenantId: "tenant_a", actor: owner });
			await expect(
				session.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }),
			).rejects.toBeInstanceOf(PolicyUnavailableError);
			await expect(
				session.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }),
			).rejects.toMatchObject({ code: "POLICY_UNAVAILABLE", reason: "POINTER_INVALID" });
		} finally {
			await database?.dispose();
		}
	});
});
