import { Database } from "bun:sqlite";
/**
 * The mutation-transaction port on a flat SQLite tenant: the hooks run inside the `BEGIN IMMEDIATE`
 * transaction, before any effect and after the revision is known, a hook fault rolls the whole
 * change back, a spent budget opens no transaction, and SQLite never offers proof of absence.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { sharingAdapterContractSubjects } from "@rolebook/sharing-testkit";
import {
	MutationDeadlineExceededError,
	type MutationSqlTransaction,
	type MutationTransactionHooks,
	mutationTransactionAdapter,
	mutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import { retryBusy } from "../src/sql.js";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { bunExecutor, contractTenant, temporaryDirectory } from "./support.js";

const { owner, viewer } = sharingAdapterContractSubjects;
const project = { type: "project", id: "project_1" } as const;

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const step of cleanup.splice(0).reverse()) step();
});

async function open() {
	const directory = temporaryDirectory();
	cleanup.push(() => directory.dispose());
	const database = new Database(join(directory.path, "sharing.sqlite"));
	cleanup.push(() => database.close());
	database.exec("PRAGMA journal_mode = WAL");
	const executor = bunExecutor(database);
	const fixture = await sqliteAdapterContractFactory(async () => executor).create();
	await fixture.seed();
	const port = mutationTransactionPort(
		fixture.sharing.forTenant({ tenantId: contractTenant, actor: owner }),
	);
	if (!port) throw new Error("a createSharing tenant exposes the mutation-transaction port");
	const member = async () =>
		(
			await executor.query(
				"SELECT role FROM project_rolebook_member WHERE subject_id = ? AND resource_id = ?",
				[viewer.id, project.id],
			)
		).rows.map((row) => row.role);
	return { executor, fixture, port, member };
}

const grant = (idempotencyKey: string) => ({
	kind: "grantRole" as const,
	resource: project,
	subject: viewer,
	role: "viewer" as const,
	idempotencyKey,
});

describe("SQLite flat mutations through the mutation-transaction port", () => {
	test("hooks see the writer's transaction before any effect and after the revision", async () => {
		const { executor, port, member } = await open();
		expect(port.adapter("project")?.dialect).toBe("sqlite");
		expect(await port.adapter("project")?.proof()).toBeUndefined();
		const seen: string[] = [];
		let view: MutationSqlTransaction | undefined;
		let entries = 0;
		const hooks: MutationTransactionHooks = {
			deadline: { remainingMs: () => 10_000 },
			async enter(tx) {
				view = tx;
				expect(tx.dialect).toBe("sqlite");
				expect(tx.bounded).toBe(false);
				expect(tx.executor).toBe(executor);
				// Nothing of the change is written yet (the replay below sees the committed grant).
				expect(
					await tx.query("SELECT count(*) AS n FROM project_rolebook_member WHERE subject_id = ?", [
						viewer.id,
					]),
				).toEqual({ rows: [{ n: entries++ === 0 ? 0 : 1 }] });
				expect(Number.isSafeInteger(await tx.now())).toBe(true);
				seen.push("enter");
			},
			async beforeCommit(tx, revision) {
				expect(tx).toBe(view as MutationSqlTransaction);
				expect(
					(
						await tx.query("SELECT role FROM project_rolebook_member WHERE subject_id = ?", [
							viewer.id,
						])
					).rows,
				).toEqual([{ role: "viewer" }]);
				seen.push(`beforeCommit ${revision}`);
			},
		};
		const result = await port.execute(grant("hooked-1"), hooks);
		expect(result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(seen).toEqual([
			"enter",
			`beforeCommit ${(result as { sharingRevision: string }).sharingRevision}`,
		]);
		expect(await member()).toEqual(["viewer"]);
		// A replay answers from the key: the admission hook runs, the completion hook does not.
		seen.length = 0;
		expect(await port.execute(grant("hooked-1"), hooks)).toMatchObject({ ok: true });
		expect(seen).toEqual(["enter"]);
	});

	test("the adapter clock is the hooks' clock", async () => {
		const { fixture, port } = await open();
		const at = new Date("2025-03-01T00:00:00.000Z");
		fixture.setNow(at);
		let now: number | undefined;
		await port.execute(grant("clock"), {
			deadline: { remainingMs: () => 10_000 },
			enter: async (tx) => {
				now = await tx.now();
			},
			beforeCommit: async () => {},
		});
		expect(now).toBe(at.getTime());
	});

	test("a fault in a hook rolls the whole change back", async () => {
		const { port, member } = await open();
		for (const failing of ["enter", "beforeCommit"] as const) {
			const error = await port
				.execute(grant(`fault-${failing}`), {
					deadline: { remainingMs: () => 10_000 },
					enter: async () => {
						if (failing === "enter") throw new Error("enter fault");
					},
					beforeCommit: async () => {
						if (failing === "beforeCommit") throw new Error("beforeCommit fault");
					},
				})
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			expect((error as Error).message).toBe(`${failing} fault`);
			expect(await member()).toEqual([]);
		}
	});

	test("a spent budget starts no transaction", async () => {
		const { port, member } = await open();
		await expect(
			port.execute(grant("spent"), {
				deadline: { remainingMs: () => 0 },
				enter: async () => {
					throw new Error("must not enter");
				},
				beforeCommit: async () => {},
			}),
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(await member()).toEqual([]);
		expect(mutationTransactionAdapter({})).toBeUndefined();
	});
});

describe("busy retries within a mutation budget", () => {
	const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

	test("a pause the budget cannot cover is refused, and so is an attempt after it", async () => {
		let attempts = 0;
		const waits: number[] = [];
		await expect(
			retryBusy(
				async () => {
					attempts += 1;
					throw busy();
				},
				{ attempts: 3, backoffMs: () => 50, wait: async (ms) => void waits.push(ms) },
				{ remainingMs: () => 40 },
			),
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(attempts).toBe(1);
		expect(waits).toEqual([]);
		let remaining = 1_000;
		attempts = 0;
		await expect(
			retryBusy(
				async () => {
					attempts += 1;
					throw busy();
				},
				{
					attempts: 3,
					backoffMs: () => 10,
					wait: async () => {
						remaining = 0;
					},
				},
				{ remainingMs: () => remaining },
			),
		).rejects.toBeInstanceOf(MutationDeadlineExceededError);
		expect(attempts).toBe(1);
	});

	test("a budget that covers the pause retries as before", async () => {
		let attempts = 0;
		expect(
			await retryBusy(
				async () => {
					attempts += 1;
					if (attempts < 2) throw busy();
					return "done";
				},
				{ attempts: 3, backoffMs: () => 0, wait: async () => {} },
				{ remainingMs: () => 1_000 },
			),
		).toBe("done");
	});
});
