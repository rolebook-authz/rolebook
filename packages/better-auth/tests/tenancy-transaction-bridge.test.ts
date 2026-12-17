/**
 * The bound kit's write verification inside a Sharing transaction (Freeze B), on real SQLite: the
 * binding runtime's one-use lease over a live transaction, and the kit's behavior when an
 * independent writer races it.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { captureBinding } from "../src/membership-binding-config.js";
import { BindingWriteLeaseError } from "../src/membership-binding.js";
import {
	createSharingBindingRuntime,
	type SharingTransactionOwner,
} from "../src/membership-runtime.js";
import { captureTenancyOptions } from "../src/tenancy-options.js";
import { rejection } from "./tenancy-contract.js";
import {
	SETTINGS,
	type SqliteWorld,
	sqliteOptions,
	TENANT,
	USERS,
	withSqliteWorld,
} from "./tenancy-fixture.js";

type Sharing = {
	execute(command: object): Promise<{ readonly ok?: boolean; readonly code?: string }>;
	authorize(input: object): Promise<{ readonly allowed: boolean }>;
};

/** The world's binding, planned exactly as the kit plans it. */
function bindingOf(world: SqliteWorld) {
	const captured = captureTenancyOptions(sqliteOptions(world.connection as Database, world.mode));
	if (captured.mode === "organization") throw new Error("expected a bound arm");
	return captureBinding(captured.verifier.options, captured.verifier.context);
}

/** A connection of the world's file with the kit's connection policy. */
function connection(world: SqliteWorld): Database {
	const db = new Database((world.connection as Database).filename);
	db.exec(SETTINGS);
	return db;
}

/** The statement runner of `db`'s current transaction. */
const rawOf = (db: Database) => async (sql: string, values: readonly string[]) => ({
	rows: db.query(sql).all(...values) as unknown[],
});

/** An owner reporting exactly one handle live, with a switchable health. */
function ownerOf(db: Database) {
	const handle = Object.freeze(Object.create(null)) as object;
	const state = { healthy: true, live: true };
	const live = Object.freeze({ raw: rawOf(db), healthy: () => state.healthy });
	const owner: SharingTransactionOwner = {
		live: (txHandle) => (txHandle === handle && state.live ? live : undefined),
	};
	return { handle, state, owner };
}

const target = (...ids: string[]) => ({
	tenantId: TENANT,
	subjects: ids.map((id) => ({ type: "user", id })),
});

describe.each(["single", "membership-table"] as const)("binding runtime: sqlite %s", (mode) => {
	test("a write verification inside an immediate transaction verifies eligible subjects", () =>
		withSqliteWorld({ mode }, async (world) => {
			const db = connection(world);
			try {
				const { handle, owner } = ownerOf(db);
				const runtime = createSharingBindingRuntime(bindingOf(world), owner);
				expect(Object.isFrozen(runtime)).toBe(true);
				db.exec("BEGIN IMMEDIATE");
				const answer = await runtime.verifySharingWrite(handle, target(USERS.owner, USERS.member));
				db.exec("COMMIT");
				expect(answer.verified).toBe(true);
				if (!answer.verified) return;
				expect(answer.evidence.subjects.map((subject) => subject.generation)).toEqual([1n, 1n]);
			} finally {
				db.close();
			}
		}));

	test("an ineligible subject is not verified", () =>
		withSqliteWorld({ mode }, async (world) => {
			const db = connection(world);
			try {
				const { handle, owner } = ownerOf(db);
				const runtime = createSharingBindingRuntime(bindingOf(world), owner);
				db.exec("BEGIN IMMEDIATE");
				const answer = await runtime.verifySharingWrite(handle, target(USERS.outsider));
				db.exec("ROLLBACK");
				expect(answer.verified).toBe(false);
			} finally {
				db.close();
			}
		}));

	test("a handle is used once; a dead or unhealthy transaction is LEASE_EXPIRED", () =>
		withSqliteWorld({ mode }, async (world) => {
			const db = connection(world);
			try {
				const binding = bindingOf(world);
				const once = ownerOf(db);
				const runtime = createSharingBindingRuntime(binding, once.owner);
				db.exec("BEGIN IMMEDIATE");
				await runtime.verifySharingWrite(once.handle, target(USERS.owner));
				const reused = await rejection(
					runtime.verifySharingWrite(once.handle, target(USERS.owner)),
				);
				expect(reused).toBeInstanceOf(BindingWriteLeaseError);
				expect(reused.code).toBe("LEASE_EXPIRED");

				const dead = ownerOf(db);
				dead.state.live = false;
				const unknown = createSharingBindingRuntime(binding, dead.owner);
				expect(
					(await rejection(unknown.verifySharingWrite(dead.handle, target(USERS.owner)))).code,
				).toBe("LEASE_EXPIRED");

				const sick = ownerOf(db);
				sick.state.healthy = false;
				const unhealthy = createSharingBindingRuntime(binding, sick.owner);
				expect(
					(await rejection(unhealthy.verifySharingWrite(sick.handle, target(USERS.owner)))).code,
				).toBe("LEASE_EXPIRED");
				db.exec("ROLLBACK");
			} finally {
				db.close();
			}
		}));

	test("a transaction that dies mid-verification expires the lease", () =>
		withSqliteWorld({ mode }, async (world) => {
			const db = connection(world);
			try {
				const handle = Object.freeze(Object.create(null)) as object;
				let statements = 0;
				let healthy = true;
				const raw = rawOf(db);
				const live = Object.freeze({
					raw: async (sql: string, values: readonly string[]) => {
						statements++;
						const answer = await raw(sql, values);
						// The connection reports a failure after the writer probe's first statement.
						if (statements === 1) healthy = false;
						return answer;
					},
					healthy: () => healthy,
				});
				const runtime = createSharingBindingRuntime(bindingOf(world), {
					live: (txHandle) => (txHandle === handle ? live : undefined),
				});
				db.exec("BEGIN IMMEDIATE");
				const expired = await rejection(runtime.verifySharingWrite(handle, target(USERS.owner)));
				db.exec("ROLLBACK");
				expect(expired.code).toBe("LEASE_EXPIRED");
				expect(statements).toBe(1);
			} finally {
				db.close();
			}
		}));

	test("malformed owners and handles are refused before any statement", () =>
		withSqliteWorld({ mode }, async (world) => {
			const binding = bindingOf(world);
			expect(() => createSharingBindingRuntime(binding, {} as never)).toThrow(TypeError);
			const runtime = createSharingBindingRuntime(binding, { live: () => undefined });
			expect(
				await rejection(runtime.verifySharingWrite(null as never, target(USERS.owner))),
			).toBeInstanceOf(TypeError);
		}));

	test("the writer probe refuses a bindings relation that is not a main table", () =>
		withSqliteWorld({ mode }, async (world) => {
			const db = connection(world);
			try {
				const binding = bindingOf(world);
				const bindings = binding.ledger.bindings.name;
				db.exec(`ALTER TABLE "${bindings}" RENAME TO "${bindings}_moved"`);
				db.exec(`CREATE TEMP VIEW "${bindings}" AS SELECT * FROM main."${bindings}_moved"`);
				const { handle, owner } = ownerOf(db);
				const runtime = createSharingBindingRuntime(binding, owner);
				db.exec("BEGIN IMMEDIATE");
				const refused = await rejection(runtime.verifySharingWrite(handle, target(USERS.owner)));
				db.exec("ROLLBACK");
				expect(refused.message).toContain("dependency_unavailable");
			} finally {
				db.close();
			}
		}));
});

describe.each(["single", "membership-table"] as const)("writer races: sqlite %s", (mode) => {
	const read = (resource: ResourceRef) => ({ resource, action: "read" });
	const grant = (resource: ResourceRef, key: string) => ({
		kind: "grantRole",
		resource,
		subject: { type: "user", id: USERS.member },
		role: "viewer",
		idempotencyKey: key,
	});

	test("a participant suspended after admission is refused inside the write, and nothing applies", () =>
		withSqliteWorld({ mode }, async (world) => {
			const doc = await world.createDocument("r-suspend");
			const owner = (await world.sharing(USERS.owner)) as unknown as Sharing;
			await world.writer.suspend(USERS.member);
			expect((await rejection(owner.execute(grant(doc, "g-race")))).code).toBe("EVIDENCE_MISSING");
			await world.writer.reinstate(USERS.member);
			const member = (await world.sharing(USERS.member)) as unknown as Sharing;
			expect((await member.authorize(read(doc))).allowed).toBe(false);
			expect((await owner.execute(grant(doc, "g-race"))).code).toBe("APPLIED");
			expect((await member.authorize(read(doc))).allowed).toBe(true);
		}));

	test("an independent writer holding the write lock fails the kit's write closed, then it applies", () =>
		withSqliteWorld({ mode }, async (world) => {
			const doc = await world.createDocument("r-lock");
			const owner = (await world.sharing(USERS.owner)) as unknown as Sharing;
			const writer = connection(world);
			try {
				writer.exec("BEGIN IMMEDIATE");
				const busy = await rejection(owner.execute(grant(doc, "g-lock")));
				expect(busy).toBeInstanceOf(Error);
				writer.exec("ROLLBACK");
			} finally {
				writer.close();
			}
			const member = (await world.sharing(USERS.member)) as unknown as Sharing;
			expect((await member.authorize(read(doc))).allowed).toBe(false);
			expect((await owner.execute(grant(doc, "g-lock"))).code).toBe("APPLIED");
			expect((await member.authorize(read(doc))).allowed).toBe(true);
		}));

	test("a suspension committed between two writes is seen by the second", () =>
		withSqliteWorld({ mode }, async (world) => {
			const doc = await world.createDocument("r-between");
			const owner = (await world.sharing(USERS.owner)) as unknown as Sharing;
			expect((await owner.execute(grant(doc, "g-1"))).code).toBe("APPLIED");
			await world.writer.suspend(USERS.member);
			const change = {
				kind: "changeRole",
				resource: doc,
				subject: { type: "user", id: USERS.member },
				role: "editor",
				idempotencyKey: "c-1",
			};
			expect((await rejection(owner.execute(change))).code).toBe("EVIDENCE_MISSING");
		}));
});
