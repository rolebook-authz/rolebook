import { Database } from "bun:sqlite";
/**
 * `lookupMutationIdempotency` on SQLite: a pure read that works on a read-only connection, and an
 * enrolled tenant refused without a write.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import {
	ContractClock,
	contractSharing,
	contractTenant,
	resource,
	temporaryDirectory,
} from "./support.js";

const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const invitee = { type: "user", id: "invitee" } as const;
const project = { type: "project", id: "project_1" } as const;
const grant = {
	kind: "grantRole" as const,
	resource: project,
	subject: viewer,
	role: "viewer" as const,
	idempotencyKey: "lookup-sqlite",
};

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const step of cleanup.splice(0).reverse()) step();
});

async function committedOnFile() {
	const directory = temporaryDirectory();
	cleanup.push(() => directory.dispose());
	const path = join(directory.path, "sharing.sqlite");
	const executor = createBunSqliteExecutor(path);
	cleanup.push(() => executor.close());
	const fixture = await sqliteAdapterContractFactory(async () => executor).create();
	await fixture.seed();
	const applied = await fixture.sharing
		.forTenant({ tenantId: contractTenant, actor: owner })
		.execute(grant);
	expect(applied.ok).toBe(true);
	return { path, executor, fixture };
}

describe("SQLite execution lookup", () => {
	test("reads on a read-only connection, where the replay read cannot run", async () => {
		const { path } = await committedOnFile();
		// A read-only connection is setup the path form does not cover: the factory opens it.
		const reader = createBunSqliteExecutor(() => new Database(path, { readonly: true }));
		cleanup.push(() => reader.close());
		const adapter = createSqliteSharingAdapter({
			executor: reader,
			resource,
			clock: new ContractClock(),
			lockEligibleSubjects: async () => true,
		});
		const probe = {
			tenantId: contractTenant,
			resourceId: project.id,
			idempotencyKey: grant.idempotencyKey,
			idempotencyFingerprint: "not-the-fingerprint",
		};
		expect(await adapter.lookupMutationIdempotency?.(probe)).toEqual({ status: "conflict" });
		expect(
			await adapter.lookupMutationIdempotency?.({ ...probe, tenantId: "tenant_fresh" }),
		).toEqual({ status: "missing" });
		// The replay read takes the write lock and asserts a writable connection.
		await expect(adapter.readMutationIdempotency(probe)).rejects.toThrow();
	});

	test("answers an actor without access the same for a recorded and an unused key on a read-only connection", async () => {
		const { path } = await committedOnFile();
		// A read-only connection is setup the path form does not cover: the factory opens it.
		const reader = createBunSqliteExecutor(() => new Database(path, { readonly: true }));
		cleanup.push(() => reader.close());
		const adapter = createSqliteSharingAdapter({
			executor: reader,
			resource,
			clock: new ContractClock(),
			lockEligibleSubjects: createSqliteMembershipEligibilityFence({
				table: "member",
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		});
		const sharing = contractSharing(adapter, new ContractClock());
		const lookup = sharing.forTenant({ tenantId: contractTenant, actor: invitee }).lookupExecution;
		if (!lookup) throw new Error("createSharing tenants offer lookupExecution");
		expect(await lookup(grant)).toEqual({ status: "not_found" });
		expect(await lookup({ ...grant, idempotencyKey: "never-used" })).toEqual({
			status: "not_found",
		});
	});

	test("refuses a tenant whose hierarchy enrollment has started, writing nothing", async () => {
		const { executor, fixture } = await committedOnFile();
		await executor.query(
			"UPDATE rolebook_control_tenant_writer_barrier SET enrollment_lifecycle = 1 WHERE tenant_id = ?",
			[contractTenant],
		);
		const before = await fixture.storeSnapshot?.();
		const probe = {
			tenantId: contractTenant,
			resourceId: project.id,
			idempotencyKey: grant.idempotencyKey,
			idempotencyFingerprint: "not-the-fingerprint",
		};
		const refused = await fixture.adapter.lookupMutationIdempotency?.(probe).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(refused).toBeInstanceOf(HierarchyUnavailableError);
		expect((refused as HierarchyUnavailableError).reason).toBe("enrolled");
		const lookup = fixture.sharing.forTenant({
			tenantId: contractTenant,
			actor: owner,
		}).lookupExecution;
		expect(await lookup?.(grant)).toEqual({ status: "refused", code: "HIERARCHY_UNAVAILABLE" });
		expect(await fixture.storeSnapshot?.()).toBe(before);
	});
});
