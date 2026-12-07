import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAuthorizer,
	definePolicy,
	type RoleAssignment,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import { planRoleTableImport } from "@rolebook/migrate";
import {
	createMigrationApplication,
	MigrationConflict,
	type MigrationSource,
} from "./sqlite-application.js";

const targetPolicy = definePolicy({
	version: "target-1",
	resources: { document: { actions: ["read", "write"] } },
	roles: {
		reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		writer: { scope: "document", rules: [{ effect: "allow", permission: "document:write" }] },
	},
});

const source: MigrationSource = {
	policy: targetPolicy,
	importId: "library-migration",
	rows: [
		{
			subject: { type: "user", id: "alice" },
			role: "reader",
			resource: { type: "document", id: "1" },
		},
		{
			subject: { type: "user", id: "alice" },
			role: "writer",
			resource: { type: "document", id: "2" },
		},
	],
};

function plan(input = source) {
	const result = planRoleTableImport(input);
	if (!result.ok) throw new Error("Fixture must plan");
	return result.plan;
}

const oldPolicy = definePolicy({
	resources: { document: { actions: ["read", "write"] } },
	roles: {
		legacy: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const run of cleanup.splice(0).reverse()) run();
});

function fixture(initial: RolebookPolicy = oldPolicy) {
	const path = mkdtempSync(join(tmpdir(), "rolebook-migration-"));
	cleanup.push(() => rmSync(path, { recursive: true, force: true }));
	const db = new Database(join(path, "application.sqlite"));
	db.exec("PRAGMA journal_mode = WAL");
	cleanup.push(() => db.close());
	const application = createMigrationApplication(db, "tenant-a", initial);
	return { db, path, application };
}

test("policy, assignments and receipt commit together; repeated source is idempotent", () => {
	const { application } = fixture();
	const next = plan();
	expect(application.apply(source, next, 0)).toEqual({ status: "applied", revision: 1 });
	const committed = application.inspect();
	expect(JSON.parse(committed.policy_json)).toEqual(next.policy);
	expect(committed.assignments.map((row) => row.record_id)).toEqual(
		next.assignments.map((row) => row.recordId),
	);
	expect(application.apply(source, next, 1)).toEqual({ status: "already_applied", revision: 1 });
	expect(application.inspect()).toEqual(committed);
});

test("an actual SQLite failure after the policy and first assignment leaves no partial state", () => {
	const { db, application } = fixture();
	const next = plan();
	const second = next.assignments[1]?.recordId;
	if (!second || !/^[a-f0-9]{64}$/.test(second)) throw new Error("Expected hash fixture");
	db.exec(
		`CREATE TRIGGER fail_second BEFORE INSERT ON migration_assignment WHEN NEW.record_id = '${second}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
	);
	const before = application.inspect();
	expect(() => application.apply(source, next, 0)).toThrow("injected failure");
	expect(application.inspect()).toEqual(before);
});

test("rollback removes only this tenant's import records and retains the imported policy", () => {
	const next = plan();
	const { db, application } = fixture(next.policy);
	const body = JSON.stringify(next.assignments[0]?.assignment);
	db.query("INSERT INTO migration_assignment VALUES (?, ?, ?, ?)").run(
		"tenant-a",
		"manual",
		null,
		body,
	);
	db.query("INSERT INTO migration_assignment VALUES (?, ?, ?, ?)").run(
		"tenant-a",
		"other-import",
		"other",
		body,
	);
	const foreign = createMigrationApplication(db, "tenant-b", oldPolicy);
	foreign.apply(source, next, 0);
	const foreignBefore = foreign.inspect();
	application.apply(source, next, 0);
	expect(application.rollbackAssignments(1)).toEqual({ status: "removed", revision: 2 });
	const after = application.inspect();
	expect(after.assignments.map((row) => row.record_id)).toEqual(["manual", "other-import"]);
	expect(JSON.parse(after.policy_json)).toEqual(next.policy);
	expect(after.receipt).toBeUndefined();
	expect(foreign.inspect()).toEqual(foreignBefore);
	expect(application.rollbackAssignments(2)).toEqual({ status: "nothing_to_remove", revision: 2 });
});

test("a stale second connection cannot overwrite a committed migration", () => {
	const { path, application } = fixture();
	const second = new Database(join(path, "application.sqlite"));
	cleanup.push(() => second.close());
	const other = createMigrationApplication(second, "tenant-a", oldPolicy);
	const seen = other.inspect().revision;
	application.apply(source, plan(), 0);
	expect(() => other.apply(source, plan(), seen)).toThrow("STALE");
	expect(() => other.rollbackAssignments(seen)).toThrow("STALE");
	expect(other.inspect()).toEqual(application.inspect());
});

test("a changed or tampered reviewed source cannot be applied", () => {
	const { application } = fixture();
	const before = application.inspect();
	expect(() =>
		application.apply(
			{
				...source,
				rows: [
					...source.rows,
					{
						subject: { type: "user", id: "bob" },
						role: "reader",
						resource: { type: "document", id: "1" },
					},
				],
			},
			plan(),
			0,
		),
	).toThrow("SOURCE_CHANGED");
	expect(() => application.apply(source, { ...plan(), policyDigest: "0".repeat(64) }, 0)).toThrow(
		"SOURCE_CHANGED",
	);
	expect(application.inspect()).toEqual(before);
});

test("ownership collisions and a second active import refuse without writes", () => {
	const next = plan();
	const { db, application } = fixture(next.policy);
	const first = next.assignments[0];
	if (!first) throw new Error("Expected assignment fixture");
	db.query("INSERT INTO migration_assignment VALUES (?, ?, NULL, ?)").run(
		"tenant-a",
		first.recordId,
		JSON.stringify(first.assignment),
	);
	const before = application.inspect();
	expect(() => application.apply(source, next, 0)).toThrow(MigrationConflict);
	expect(application.inspect()).toEqual(before);
	db.query("DELETE FROM migration_assignment WHERE tenant_id = ?").run("tenant-a");
	application.apply(source, next, 0);
	const otherSource = { ...source, importId: "second-import" };
	expect(() => application.apply(otherSource, plan(otherSource), 1)).toThrow("CONFLICT");
	expect(application.inspect().revision).toBe(1);
});

test("policy replacement cannot invalidate unrelated application assignments", () => {
	const { db, application } = fixture();
	db.query("INSERT INTO migration_assignment VALUES (?, ?, NULL, ?)").run(
		"tenant-a",
		"legacy",
		JSON.stringify({
			subject: { type: "user", id: "bob" },
			role: "legacy",
			scope: { resource: { type: "document", id: "1" }, appliesTo: "self" },
		}),
	);
	const before = application.inspect();
	expect(() => application.apply(source, plan(), 0)).toThrow("SHARED_POLICY");
	expect(application.inspect()).toEqual(before);
});

test("changed source removes obsolete import rows and detects out-of-band receipt drift", () => {
	const { db, application } = fixture();
	application.apply(source, plan(), 0);
	const changed: MigrationSource = {
		...source,
		rows: source.rows.map((row) => ({ ...row, subject: { type: "user", id: "bob" } })),
	};
	application.apply(changed, plan(changed), 1);
	expect(application.inspect().assignments.map((row) => row.record_id)).toEqual(
		plan(changed).assignments.map((row) => row.recordId),
	);
	const first = plan(changed).assignments[0];
	if (!first) throw new Error("Expected assignment fixture");
	db.query("DELETE FROM migration_assignment WHERE tenant_id = ? AND record_id = ?").run(
		"tenant-a",
		first.recordId,
	);
	const damaged = application.inspect();
	expect(() => application.rollbackAssignments(2)).toThrow("CONFLICT");
	expect(application.inspect()).toEqual(damaged);
});

test("Core decides from committed policy and rows without widening object-specific actions", () => {
	const { application } = fixture();
	application.apply(source, plan(), 0);
	const committed = application.inspect();
	const authorizer = createAuthorizer(JSON.parse(committed.policy_json));
	const subject = { type: "user", id: "alice" };
	const assignments = committed.assignments
		.map((row) => JSON.parse(row.body) as RoleAssignment)
		.filter((row) => row.subject.id === subject.id);
	const bound = authorizer.bind({ subject, assignments });
	for (const [id, action, code] of [
		["1", "read", "ALLOWED"],
		["1", "write", "NOT_GRANTED"],
		["2", "read", "NOT_GRANTED"],
		["2", "write", "ALLOWED"],
		["unknown", "read", "NOT_GRANTED"],
	] as const) {
		expect(
			bound.check({
				permission: `document:${action}`,
				resource: trustedResource({ type: "document", id }),
			}).code,
		).toBe(code);
	}
});

test("import plus unrelated records must fit the combined per-subject bound", () => {
	const next = plan();
	const { db, application } = fixture(next.policy);
	const record = next.assignments.find((row) => row.assignment.subject.id === "alice");
	if (!record) throw new Error("Expected Alice fixture");
	for (let i = 0; i < 255; i++) {
		const assignment = {
			...record.assignment,
			scope: { ...record.assignment.scope, resource: { type: "document", id: `manual-${i}` } },
		};
		db.query("INSERT INTO migration_assignment VALUES (?, ?, NULL, ?)").run(
			"tenant-a",
			`manual-${i}`,
			JSON.stringify(assignment),
		);
	}
	const before = application.inspect();
	expect(() => application.apply(source, next, 0)).toThrow("CONFLICT");
	expect(application.inspect()).toEqual(before);
	db.query("DELETE FROM migration_assignment WHERE tenant_id = ? AND record_id = ?").run(
		"tenant-a",
		"manual-254",
	);
	expect(application.apply(source, next, 0)).toEqual({ status: "applied", revision: 1 });
	expect(
		application.inspect().assignments.filter((row) => JSON.parse(row.body).subject.id === "alice"),
	).toHaveLength(256);
});

test("rollback failure after a deletion restores all rows and the receipt", () => {
	const { db, application } = fixture();
	const next = plan();
	application.apply(source, next, 0);
	const second = next.assignments[1]?.recordId;
	if (!second || !/^[a-f0-9]{64}$/.test(second)) throw new Error("Expected hash fixture");
	db.exec(
		`CREATE TRIGGER fail_rollback BEFORE DELETE ON migration_assignment WHEN OLD.record_id = '${second}' BEGIN SELECT RAISE(ABORT, 'rollback failure'); END`,
	);
	const before = application.inspect();
	expect(() => application.rollbackAssignments(1)).toThrow("rollback failure");
	expect(application.inspect()).toEqual(before);
});

test("a receipt whose ownership column disagrees with its plan refuses apply and rollback", () => {
	const { db, application } = fixture();
	const next = plan();
	application.apply(source, next, 0);
	db.query("UPDATE migration_receipt SET import_id = ? WHERE tenant_id = ?").run(
		"corrupt",
		"tenant-a",
	);
	expect(() => application.apply(source, next, 1)).toThrow("CONFLICT");
	expect(() => application.rollbackAssignments(1)).toThrow("CONFLICT");
	expect(
		db.query<{ revision: number }, []>("SELECT revision FROM migration_policy").get()?.revision,
	).toBe(1);
	expect(
		db.query<{ count: number }, []>("SELECT count(*) AS count FROM migration_assignment").get()
			?.count,
	).toBe(next.assignments.length);
});
