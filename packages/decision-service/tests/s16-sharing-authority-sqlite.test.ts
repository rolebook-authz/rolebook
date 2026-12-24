// Qualifies the SQLite Sharing authority provider against real Sharing tables (bun:sqlite, built by
// the real `@rolebook/sharing-sqlite` migrations). See tests/fixtures/sharing-authority-contract.ts.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AuthorityProvider } from "../src/index.js";
import { createSqliteSharingAuthorityProvider } from "../src/sharing-sqlite.js";
import {
	decode,
	LIVE_GENERATION,
	loadInput,
	POLICY_DIGEST,
	POLICY_TEXT,
} from "./fixtures/sharing-authority-contract.js";
import {
	bunSqliteExecutor,
	openSqlite,
	sqliteOptions,
} from "./fixtures/sharing-authority-engines.js";
import { realSharingSchema } from "./fixtures/sharing-authority-migrations.js";
import { sharingAuthorityQualification } from "./fixtures/sharing-authority-suite.js";

sharingAuthorityQualification("SQLite", openSqlite);

// Application-owned key columns with a case-insensitive collation: the database returns a row for
// any case spelling of the key, and only the provider's exact comparison of the stored keys keeps
// one identity from being served as another.
describe("SQLite keys under COLLATE NOCASE", () => {
	let database: Database;
	let provider: AuthorityProvider;
	beforeAll(() => {
		database = new Database(":memory:");
		database.exec(`CREATE TABLE project (
  tenant_id TEXT NOT NULL COLLATE NOCASE,
  id TEXT NOT NULL COLLATE NOCASE,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  archived INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id)
)`);
		database.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL COLLATE NOCASE,
  subject_type TEXT NOT NULL COLLATE NOCASE,
  id TEXT NOT NULL COLLATE NOCASE,
  eligible INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  assignments TEXT NOT NULL,
  groups TEXT NOT NULL,
  attributes TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (tenant_id, subject_type, id)
)`);
		for (const sql of realSharingSchema("sqlite").migrations) database.exec(sql);
		const run = (sql: string, ...values: unknown[]) =>
			database.query(sql).run(...(values as never[]));
		run(
			"INSERT INTO project (tenant_id, id, version, title, archived, priority) VALUES (?, ?, '1', ?, 0, 1)",
			"tenant-acme",
			"P1",
			"Upper",
		);
		const owner =
			"INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES (?, ?, 'user', ?, 0, 'user', 'seed')";
		run(owner, "tenant-acme", "P1", "Alice");
		// An owner row under the lower-case spelling, which a NOCASE resource lookup would pair
		// with the "P1" row.
		run(owner, "tenant-acme", "p1", "alice");
		run(
			"INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at) VALUES ('tenant-acme', 'user', 'Alice', 1, 1, '[]', '[]', ?, NULL)",
			JSON.stringify({ clearance: "top" }),
		);
		run(
			"INSERT INTO rolebook_policy_version (digest, document, label, created_at, created_by_type, created_by_id) VALUES (?, ?, NULL, 0, 'user', 'seed')",
			`sha256:${POLICY_DIGEST}`,
			POLICY_TEXT,
		);
		run(
			"UPDATE rolebook_policy_active SET generation = ?, digest = ?, activated_at = 0 WHERE singleton = 1",
			Number(LIVE_GENERATION),
			`sha256:${POLICY_DIGEST}`,
		);
		provider = createSqliteSharingAuthorityProvider({
			...sqliteOptions(bunSqliteExecutor(database)),
			scopeBindings: new Map([
				["acme", { tenantId: "tenant-acme", authorityProfileId: "profile/v1" }],
				["acme-upper", { tenantId: "TENANT-ACME", authorityProfileId: "profile/v1" }],
			]),
		});
	});
	afterAll(() => database.close());

	const load = (scopeId: string, userId: string, projectId: string) =>
		provider.load(
			loadInput(scopeId, { type: "user", id: userId }, { type: "project", id: projectId }),
		);

	test("the exact spelling is served", async () => {
		const document = decode(await load("acme", "Alice", "P1"));
		expect(document?.binding.subject["attributes"]).toEqual({ clearance: "top" });
		expect(document?.binding.assignments).toEqual([
			{
				subject: { type: "user", id: "Alice" },
				role: "project_owner",
				scope: { resource: { type: "project", id: "P1" }, appliesTo: "self" },
			},
		]);
	});

	test("a case-variant subject never receives another subject's projection", async () => {
		expect(await load("acme", "alice", "P1")).toEqual({ kind: "unavailable" });
	});

	test("a case-variant resource id never reads another resource's row", async () => {
		expect(await load("acme", "Alice", "p1")).toEqual({ kind: "unavailable" });
	});

	test("a case-variant tenant binding never reads another tenant's rows", async () => {
		expect(await load("acme-upper", "Alice", "P1")).toEqual({ kind: "unavailable" });
	});
});
