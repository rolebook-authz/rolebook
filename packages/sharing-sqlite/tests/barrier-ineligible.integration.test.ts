/**
 * A mutation is routed before the actor's tenant eligibility is known. The routing transaction
 * must not leave a writer-barrier row behind for a mutation that is then refused: barrier rows
 * cannot be deleted (ROLEBOOK-96).
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { bunExecutor, contractTenant, temporaryDirectory } from "./support.js";

const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const grant = (idempotencyKey: string) => ({
	kind: "grantRole" as const,
	resource: { type: "project", id: "project_1" },
	subject: viewer,
	role: "viewer" as const,
	idempotencyKey,
});

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const step of cleanup.splice(0).reverse()) step();
});

test("a refused mutation in an unseen tenant leaves no writer-barrier row", async () => {
	const directory = temporaryDirectory();
	cleanup.push(() => directory.dispose());
	const writer = new Database(join(directory.path, "sharing.sqlite"));
	cleanup.push(() => writer.close());
	writer.exec("PRAGMA journal_mode = WAL");
	const executor = bunExecutor(writer);
	const fixture = await sqliteAdapterContractFactory(async () => executor).create();
	await fixture.seed();
	const barrierRows = async (tenantId: string) =>
		(
			await executor.query(
				"SELECT tenant_id FROM rolebook_control_tenant_writer_barrier WHERE tenant_id = ?",
				[tenantId],
			)
		).rows.length;

	for (let index = 0; index < 5; index += 1) {
		const tenantId = `tenant_unseen_${index}`;
		const refused = await fixture.sharing
			.forTenant({ tenantId, actor: owner })
			.execute(grant(`unseen-${index}`));
		expect(refused).toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect(await barrierRows(tenantId)).toBe(0);
	}

	// A member's mutation in a real tenant still applies. Its tenant already had a barrier row from
	// the seed, so this shows the writer path still works after the routing rollback, not that it
	// recreated the row.
	const applied = await fixture.sharing
		.forTenant({ tenantId: contractTenant, actor: owner })
		.execute(grant("member-grant"));
	expect(applied).toMatchObject({ ok: true, code: "APPLIED" });
	expect(await barrierRows(contractTenant)).toBe(1);
});

test("an executor that wraps a callback error still routes a flat mutation", async () => {
	const directory = temporaryDirectory();
	cleanup.push(() => directory.dispose());
	const writer = new Database(join(directory.path, "sharing.sqlite"));
	cleanup.push(() => writer.close());
	writer.exec("PRAGMA journal_mode = WAL");
	const inner = bunExecutor(writer);
	// Rolls back as required, but rethrows its own error with the original as the cause.
	const wrapping: typeof inner = {
		...inner,
		query: inner.query.bind(inner),
		transaction: (options, operation) =>
			inner.transaction(options, operation).catch((error: unknown) => {
				throw new Error("transaction failed", { cause: error });
			}),
	};
	const fixture = await sqliteAdapterContractFactory(async () => wrapping).create();
	await fixture.seed();
	const applied = await fixture.sharing
		.forTenant({ tenantId: contractTenant, actor: owner })
		.execute(grant("wrapped-grant"));
	expect(applied).toMatchObject({ ok: true, code: "APPLIED" });
});
