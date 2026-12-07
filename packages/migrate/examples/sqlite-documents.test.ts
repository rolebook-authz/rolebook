import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { definePolicy, diffPolicies, trustedResource } from "@rolebook/core";
import { createShadowComparison, assessCutover } from "@rolebook/migrate";
import { createDocumentApplication } from "./sqlite-documents.js";

const resources = { document: { actions: ["read", "write"] } };
const viewer = {
	scope: "document",
	rules: [{ effect: "allow", permission: "document:read" }],
} as const;
const policy = definePolicy({
	resources,
	roles: {
		editor: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:write" },
			],
		},
		viewer,
		embargo: {
			scope: "document",
			rules: [
				{ effect: "deny", permission: "document:read" },
				{ effect: "deny", permission: "document:write" },
			],
		},
	},
});

const oldPolicy = definePolicy({ resources, roles: { viewer } });

// Expected outcomes reviewed independently of the SQL evaluator and the new Core policy.
const coverage = [
	["alice", "budget", "read", "allow"],
	["alice", "budget", "write", "allow"],
	["bob", "budget", "read", "allow"],
	["bob", "budget", "write", "deny"],
	["cam", "budget", "read", "deny"],
	["cam", "budget", "write", "deny"],
	["alice", "payroll", "read", "deny"],
	["unknown", "budget", "write", "deny"],
] as const;

test("adopt legacy roles, enforce on route, worker and write, then roll back import-owned access", async () => {
	using db = new Database(":memory:");
	const tenant = "publishing";
	const app = createDocumentApplication(db, tenant, oldPolicy);
	const insert = db.query("INSERT INTO roles VALUES (?,?,?,?)");
	for (const [user, role] of [
		["alice", "editor"],
		["bob", "viewer"],
		["cam", "editor"],
		["cam", "embargo"],
		["dara", "unmapped"],
	] as const)
		insert.run(tenant, user, "budget", role);
	insert.run("other", "alice", "payroll", "editor");
	db.exec(
		"INSERT INTO documents VALUES ('publishing','budget','draft',0),('other','budget','private',0)",
	);
	expect(app.plan(policy)).toMatchObject({ ok: false, issues: [{ code: "ROW_REJECTED" }] });
	// The operator resolves the unrecognized row in the source before planning again.
	db.query("DELETE FROM roles WHERE tenant=? AND role='unmapped'").run(tenant);

	const review = db.transaction(() => {
		const result = app.plan(policy);
		if (!result.ok) throw new Error("Invalid role table");
		const plan = result.plan;
		const head = app.store.inspect();
		const diff = diffPolicies(JSON.parse(head.policy_json), plan.policy);
		expect(diff.roles).toEqual({
			added: ["editor", "embargo"],
			changed: [],
			removed: [],
		});
		expect(diff.resources).toEqual({ added: [], changed: [], removed: [] });
		const shadow = createShadowComparison({
			policy: plan.policy,
			runId: "document-cutover",
			maxSamples: coverage.length,
		});
		for (const [user, id, action, expected] of coverage) {
			const legacyRoles = db
				.query<{ role: string }, [string, string, string]>(
					"SELECT role FROM roles WHERE tenant=? AND user_id=? AND document_id=?",
				)
				.all(tenant, user, id)
				.map((row) => row.role);
			const allowed =
				!legacyRoles.includes("embargo") &&
				(legacyRoles.includes("editor") || (action === "read" && legacyRoles.includes("viewer")));
			const legacy = allowed ? "allow" : "deny";
			expect(legacy).toBe(expected);
			shadow.compare({
				legacy,
				request: {
					subject: { type: "user", id: user },
					assignments: plan.assignments
						.map((record) => record.assignment)
						.filter((a) => a.subject.type === "user" && a.subject.id === user),
					resource: trustedResource({ type: "document", id }),
					permission: `document:${action}`,
				},
				comparability: {
					kind: "attested",
					rolebookSnapshot: "review",
					legacySnapshot: "review",
					rolebookTime: "review",
					legacyTime: "review",
				},
			});
		}
		const report = shadow.report();
		expect(report.counts).toMatchObject({ match_allow: 3, match_deny: 5 });
		expect(
			assessCutover({ report, falseDenyBudget: 0, explainedFalseAllows: [], dispositions: {} }),
		).toEqual({ ready: true, blockers: [] });
		return { plan, revision: head.revision };
	})();
	insert.run(tenant, "eve", "budget", "editor");
	expect(() => app.commit(review.plan, review.revision)).toThrow("SOURCE_CHANGED");
	db.query("DELETE FROM roles WHERE tenant=? AND user_id='eve'").run(tenant);
	expect(app.commit(review.plan, review.revision)).toEqual({ status: "applied", revision: 1 });

	const route = (user: string, sessionTenant = tenant) =>
		app.routes(() => ({ user, tenant: sessionTenant })).request("/documents/budget");
	expect(await (await route("bob")).text()).toBe("draft");
	expect((await route("cam")).status).toBe(404);
	expect((await route("alice", "other")).status).toBe(403);
	expect((await app.routes(() => undefined).request("/documents/budget")).status).toBe(403);
	const longId = "x".repeat(129);
	expect(
		(await app.routes(() => ({ user: "alice", tenant })).request(`/documents/${longId}`)).status,
	).toBe(404);
	expect(app.updateDocument("alice", longId, "missing", 0, 0)).toBe(false);
	const job = { tenant, id: "export-1", document: "budget", requester: "alice" };
	expect(app.runExport({ ...job, tenant: "other" })).toBe(false);
	expect(app.runExport(job)).toBe(true);
	expect(app.runExport({ ...job, id: "hidden", requester: "cam" })).toBe(false);
	expect(app.updateDocument("alice", "budget", "published", 1, 0)).toBe(true);
	expect(app.updateDocument("bob", "budget", "denied", 1, 1)).toBe(false);
	expect(app.updateDocument("bob", "budget", "denied", 0, 0)).toBe(false);
	expect(() => app.updateDocument("alice", "budget", "old authority", 0, 1)).toThrow("STALE");
	expect(() => app.updateDocument("alice", "budget", "old document", 1, 0)).toThrow("STALE");

	// An independent writer adds a manual grant and participates in the tenant revision protocol.
	db.transaction(() => {
		const manual = {
			subject: { type: "user", id: "archivist" },
			role: "viewer",
			scope: { resource: { type: "document", id: "budget" }, appliesTo: "self" },
		};
		db.query("INSERT INTO migration_assignment VALUES (?, 'manual', NULL, ?)").run(
			tenant,
			JSON.stringify(manual),
		);
		db.query("UPDATE migration_policy SET revision=revision+1 WHERE tenant_id=?").run(tenant);
	}).immediate();
	expect(() => app.store.rollbackAssignments(1)).toThrow("STALE");
	expect(app.store.rollbackAssignments(2)).toEqual({ status: "removed", revision: 3 });
	expect(app.store.inspect().assignments.map((row) => row.record_id)).toEqual(["manual"]);
	expect((await route("alice")).status).toBe(404);
	expect(await (await route("archivist")).text()).toBe("published");
	expect(app.runExport({ ...job, id: "queued-before-rollback" })).toBe(false);
	expect(app.updateDocument("alice", "budget", "revoked", 3, 1)).toBe(false);
	expect(db.query("SELECT tenant,body,version FROM documents ORDER BY tenant").all()).toEqual([
		{ tenant: "other", body: "private", version: 0 },
		{ tenant, body: "published", version: 1 },
	]);
	expect(db.query("SELECT body FROM exports").all()).toEqual([{ body: "draft" }]);
});

test("an out-of-band edit to an import-owned row blocks the protected write at the reviewed revision", () => {
	using db = new Database(":memory:");
	const app = createDocumentApplication(db, "publishing", policy);
	db.exec(
		"INSERT INTO roles VALUES ('publishing','alice','budget','viewer'); INSERT INTO documents VALUES ('publishing','budget','draft',0)",
	);
	const review = app.plan(policy);
	if (!review.ok) throw new Error("Invalid role table");
	app.commit(review.plan, 0);
	db.query(
		"UPDATE migration_assignment SET body=json_set(body,'$.role','editor') WHERE tenant_id=?",
	).run("publishing");
	expect(() => app.updateDocument("alice", "budget", "unauthorized", 1, 0)).toThrow("CONFLICT");
	expect(db.query("SELECT body,version FROM documents").get()).toEqual({
		body: "draft",
		version: 0,
	});
});
