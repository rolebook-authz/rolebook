import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
/**
 * Binding verifier (internal, increment 1B.1) on real SQLite: deployment, complete family catalog,
 * exact source configuration, one active binding per eligible source, subject kind, exact
 * incarnations and generations, one statement for all facts, strict pages under `query_only`, the
 * user mapping captured once, the private limits, and on a WAL file database with two connections:
 * a reader's snapshot never combines two committed states (also in autocommit, with a commit right
 * after the statement), and a write verification runs only through the lease of the runner's own
 * `BEGIN IMMEDIATE` transaction, which holds the write lock until the runner ends it. Expected
 * source, catalog envelope and family storage texts are written out literally, independently of
 * the catalog planner, except the generated 64-family catalog, whose per-family storage is a
 * hand-written template too. The catalog option is the planner's own (`catalog`), planned once at
 * construction; the earlier `families` option and its stored texts are refused.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueryExecutor } from "../src/directory.js";
import { RolebookConfigurationError } from "../src/errors.js";
import {
	type BindingVerification,
	type BindingWriteLease,
	BindingWriteLeaseError,
	createMembershipBindingVerifier,
	type MembershipBindingVerifier,
	withSqliteBindingWrite,
} from "../src/membership-binding.js";
import { createMembershipEvidenceReader } from "../src/membership-evidence.js";
import { createMembershipSchemaInspector } from "../src/membership-inspection.js";
import { resolveTables } from "../src/tables.js";

const sqlite = { tables: resolveTables(undefined), dialect: "sqlite" as const };

const SCHEMA = `
CREATE TABLE "user" (id TEXT NOT NULL, banned INTEGER, incarnation TEXT);
CREATE TABLE workspace_member (workspace_id TEXT, user_id TEXT, tenure TEXT, status TEXT);
CREATE TABLE rb_deployment (deployment_id TEXT, status TEXT, source TEXT, catalog TEXT);
CREATE TABLE rb_family (deployment_id TEXT, family TEXT, storage TEXT, status TEXT);
CREATE TABLE rb_binding (deployment_id TEXT, tenant_id TEXT, subject_type TEXT, subject_id TEXT,
	mode TEXT, generation INTEGER, state TEXT, membership_incarnation TEXT, user_incarnation TEXT);`;

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

let callbackCalls = 0;
/** A kit descriptor's nonphysical callback: present, never called by the capture. */
const resourceFromRow = () => {
	callbackCalls++;
	throw new Error("resourceFromRow must never be invoked");
};
/** One SQLite descriptor projection: resource table `type` in main, Sharing prefix `rb_<type>`. */
const descriptor = (type: string, extra: Record<string, unknown> = {}) => ({
	resourceType: type,
	table: type,
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: `rb_${type}`,
	resourceFromRow,
	...extra,
});
/** The planner's catalog option: two families, listed out of key order. */
const FAMILY_CATALOG = {
	resourceTypes: ["project", "document"],
	descriptors: { project: descriptor("project"), document: descriptor("document") },
};
const PROJECT =
	'{"descriptorBinding":"project|project|tenant_id|id|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"main\\",\\"rolebook_control\\"]","schema":null},"idColumn":"id","resourceSchema":null,"resourceSqlType":null,"resourceTable":"project","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":null,"sharingTablePrefix":"rb_project","tenantColumn":"tenant_id","tenantSqlType":null}';
const DOCUMENT =
	'{"descriptorBinding":"document|document|tenant_id|id|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"main\\",\\"rolebook_control\\"]","schema":null},"idColumn":"id","resourceSchema":null,"resourceSqlType":null,"resourceTable":"document","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":null,"sharingTablePrefix":"rb_document","tenantColumn":"tenant_id","tenantSqlType":null}';
const EXTENSIONS =
	'{"accessChangeDelivery":null,"approvals":null,"delegation":null,"governance":null,"policyStore":null,"protectedWrites":null,"teams":null}';
const CATALOG = `{"dialect":"sqlite","extensions":${EXTENSIONS},"families":{"document":${DOCUMENT},"project":${PROJECT}},"sharingSchema":null,"version":1}`;
/** The earlier, unversioned 1B.1 texts: never accepted. */
const LEGACY_PROJECT = '{"resourceTable":"project","schema":null,"tablePrefix":"rb_project"}';
const LEGACY_DOCUMENT = '{"resourceTable":"document","schema":null,"tablePrefix":"rb_document"}';
const LEGACY_CATALOG = `{"document":${LEGACY_DOCUMENT},"project":${LEGACY_PROJECT}}`;
const LEGACY_FAMILIES = [
	{ family: "project", tablePrefix: "rb_project", resourceTable: "project" },
	{ family: "document", tablePrefix: "rb_document", resourceTable: "document" },
];
/** A valid PostgreSQL configuration, for verifiers of the other dialect. */
const PG_TABLES = resolveTables({ schema: "app" });
const PG_CATALOG = {
	resourceTypes: ["project"],
	descriptors: { project: { ...descriptor("project"), table: ["app", "project"] } },
	sharingSchema: "rolebook",
};

const MEMBERSHIP = {
	mode: "membership-table",
	membership: {
		table: "workspace_member",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure",
		eligibility: { column: "status", equals: "active" },
	},
	user: { incarnation: "incarnation", eligibility: { column: "banned", equals: false } },
};
const MEMBERSHIP_SOURCE =
	'{"dialect":"sqlite","membership":{"eligibility":{"column":"status","equals":"active"},"schema":null,"subject":"user_id","table":"workspace_member","tenant":"workspace_id","tenure":"tenure"},"mode":"membership-table","tenantId":null,"user":{"eligibility":{"column":"banned","equals":false},"id":"id","incarnation":"incarnation","schema":null,"table":"user"}}';
const SINGLE = { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } };
const SINGLE_SOURCE =
	'{"dialect":"sqlite","membership":null,"mode":"single","tenantId":"acme","user":{"eligibility":null,"id":"id","incarnation":"incarnation","schema":null,"table":"user"}}';

type Value = string | number | bigint | null;

/** A real SQLite database with the fixture tables and a recording executor. */
function open(path = ":memory:", safeIntegers = false) {
	const db = new Database(path, { safeIntegers });
	db.exec("PRAGMA busy_timeout = 0");
	const calls: string[] = [];
	const executor: QueryExecutor = {
		async query(sql, values = []) {
			calls.push(sql);
			return { rows: db.query(sql).all(...(values as never[])) } as never;
		},
	};
	return { db, executor, calls };
}

/**
 * Insert rows. Text is bound behind a one-byte prefix and cut back to its stored bytes in SQL, since
 * Bun drops a leading byte order mark from a bound string.
 */
function insert(db: Database, table: string, ...rows: Value[][]) {
	for (const row of rows) {
		const values = row.map((value) => (typeof value === "string" ? `x${value}` : value));
		const slots = row.map((value) =>
			typeof value === "string" ? "CAST(substr(CAST(? AS BLOB), 2) AS TEXT)" : "?",
		);
		db.query(`INSERT INTO ${table} VALUES (${slots.join(", ")})`).run(...values);
	}
}

/** An enrolled deployment `dep` with the given source and both families. */
function enroll(db: Database, source: string) {
	insert(db, "rb_deployment", ["dep", "enrolled", source, CATALOG]);
	insert(
		db,
		"rb_family",
		["dep", "project", PROJECT, "enrolled"],
		["dep", "document", DOCUMENT, "enrolled"],
	);
}

/** Membership mode: alice in w1 (tenure t1, account a1), active binding generation 7. */
function membershipWorld(path?: string, safeIntegers = false) {
	const world = open(path, safeIntegers);
	world.db.exec(SCHEMA);
	enroll(world.db, MEMBERSHIP_SOURCE);
	insert(world.db, '"user"', ["alice", 0, "a1"]);
	insert(world.db, "workspace_member", ["w1", "alice", "t1", "active"]);
	insert(world.db, "rb_binding", [
		"dep",
		"w1",
		"user",
		"alice",
		"membership-table",
		7,
		"active",
		"t1",
		"a1",
	]);
	return world;
}

/** Single mode (tenant acme): alice with account a1, active binding generation 3. */
function singleWorld(path?: string) {
	const world = open(path);
	world.db.exec(SCHEMA);
	enroll(world.db, SINGLE_SOURCE);
	insert(world.db, '"user"', ["alice", 0, "a1"]);
	insert(world.db, "rb_binding", [
		"dep",
		"acme",
		"user",
		"alice",
		"single",
		3,
		"active",
		null,
		"a1",
	]);
	return world;
}

function verifier(tenancy: unknown = MEMBERSHIP, extra: Record<string, unknown> = {}) {
	return createMembershipBindingVerifier(
		{ tenancy, deploymentId: "dep", ledger: LEDGER, catalog: FAMILY_CATALOG, ...extra },
		sqlite,
	);
}

const alice = { type: "user", id: "alice" };

type Subjects = readonly { type: string; id: string; expectedGeneration?: bigint }[];

function check(
	v: MembershipBindingVerifier,
	executor: QueryExecutor,
	tenantId: string,
	subjects: Subjects = [alice],
): Promise<BindingVerification> {
	return v.verify({ executor, tenantId, subjects, purpose: "read" });
}

function write(
	v: MembershipBindingVerifier,
	lease: BindingWriteLease,
	tenantId: string,
	subjects: Subjects = [alice],
): Promise<BindingVerification> {
	return v.verify({ lease, tenantId, subjects, purpose: "write" });
}

const outcome = (result: BindingVerification) => (result.verified ? "verified" : result.reason);

async function reason(
	v: MembershipBindingVerifier,
	executor: QueryExecutor,
	tenantId: string,
	subjects?: readonly { type: string; id: string; expectedGeneration?: bigint }[],
) {
	const result = await check(v, executor, tenantId, subjects);
	return result.verified ? "verified" : result.reason;
}

describe("configuration", () => {
	function refused(options: unknown, message: RegExp) {
		// Both constructors capture through the same code: the same refusal, before any database.
		for (const create of [createMembershipBindingVerifier, createMembershipSchemaInspector]) {
			let error: unknown;
			try {
				create(options, sqlite);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			expect((error as Error).message).toMatch(message);
		}
	}
	const base = {
		tenancy: MEMBERSHIP,
		deploymentId: "dep",
		ledger: LEDGER,
		catalog: FAMILY_CATALOG,
	};
	const catalog = (extra: Record<string, unknown>) => ({
		...base,
		catalog: { ...FAMILY_CATALOG, ...extra },
	});
	const descriptors = (extra: Record<string, unknown>) =>
		catalog({ descriptors: { ...FAMILY_CATALOG.descriptors, ...extra } });

	test("refuses malformed, ambiguous and incomplete options", () => {
		refused({ ...base, extra: 1 }, /binding\.extra is not a known option/);
		refused({ ...base, deploymentId: "" }, /deploymentId/);
		refused({ ...base, ledger: { ...LEDGER, bindings: "RB_DEPLOYMENT" } }, /three distinct/);
		refused({ ...base, ledger: { ...LEDGER, schema: "s" } }, /PostgreSQL only/);
		refused({ ...base, tenancy: { mode: "organization" } }, /tenancy\.mode/);
	});

	test("the earlier families option is refused, alone or beside a catalog", () => {
		const { catalog: _, ...rest } = base;
		refused({ ...rest, families: LEGACY_FAMILIES }, /binding\.families is not a known option/);
		refused({ ...base, families: LEGACY_FAMILIES }, /binding\.families is not a known option/);
	});

	test("a missing or malformed catalog is refused, and nothing precomputed is accepted", () => {
		const { catalog: _, ...rest } = base;
		refused(rest, /^INVALID_OPTIONS: catalog must be a plain object/);
		refused({ ...base, catalog: undefined }, /^INVALID_OPTIONS: catalog must be a plain object/);
		refused({ ...base, catalog: [] }, /^INVALID_OPTIONS: catalog must be a plain object/);
		// Canonical text or an earlier plan are not options.
		refused({ ...base, catalog: CATALOG }, /^INVALID_OPTIONS: catalog must be a plain object/);
		refused(
			{ ...base, catalog: { dialect: "sqlite", families: [], expectedCatalog: CATALOG } },
			/catalog\.dialect is not a known option/,
		);
		refused(
			{ ...base, catalog: { ...FAMILY_CATALOG, expectedCatalog: CATALOG } },
			/catalog\.expectedCatalog is not a known option/,
		);
		refused(
			{ ...base, catalog: { ...FAMILY_CATALOG, families: LEGACY_FAMILIES } },
			/catalog\.families is not a known option/,
		);
		refused(catalog({ resourceTypes: [] }), /non-empty array of at most 64 resource types/);
		refused(
			catalog({ resourceTypes: ["project", "project", "document"] }),
			/listed more than once/,
		);
		refused(
			catalog({ resourceTypes: ["project"] }),
			/catalog\.descriptors\.document is not a known option/,
		);
		refused(catalog({ sharingSchema: "rolebook" }), /catalog\.sharingSchema is PostgreSQL only/);
		refused(
			descriptors({ document: descriptor("document", { sharingTablePrefix: "a-b" }) }),
			/sharingTablePrefix must use only lowercase letters/,
		);
		refused(
			descriptors({ document: descriptor("document", { tenantSqlType: "text" }) }),
			/tenantSqlType is PostgreSQL only/,
		);
		refused(
			descriptors({ document: descriptor("document", { table: "main.document" }) }),
			/one unqualified SQLite table name/,
		);
		refused(
			descriptors({ document: descriptor("project") }),
			/resourceType must be exactly its key "document"/,
		);
	});

	test("a resource table overlapping a source, ledger or Sharing table is refused", () => {
		refused(
			descriptors({ document: descriptor("document", { table: "workspace_member" }) }),
			/collides with the source_membership table/,
		);
		refused(
			descriptors({ document: descriptor("document", { table: "RB_FAMILY" }) }),
			/collides with the ledger_families table/,
		);
		refused(
			descriptors({ document: descriptor("document", { table: "rb_project_rolebook_owner" }) }),
			/collides with the resource table of document/,
		);
		refused(
			descriptors({ document: descriptor("document", { sharingTablePrefix: "rb_project" }) }),
			/sharing_owner table of project "main"\."rb_project_rolebook_owner" collides with the sharing_owner table of document/,
		);
	});

	test("Proxy wrappers are refused before any trap runs; no callback is invoked", () => {
		let traps = 0;
		const wrap = <T extends object>(value: T): T =>
			new Proxy(value, {
				ownKeys(target) {
					traps++;
					return Reflect.ownKeys(target);
				},
				getOwnPropertyDescriptor(target, key) {
					traps++;
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
				getPrototypeOf(target) {
					traps++;
					return Reflect.getPrototypeOf(target);
				},
				get(target, key, receiver) {
					traps++;
					return Reflect.get(target, key, receiver);
				},
			});
		refused(wrap({ ...base }), /^INVALID_OPTIONS: binding must be a plain object/);
		refused(
			{ ...base, tenancy: wrap({ ...MEMBERSHIP }) },
			/^INVALID_OPTIONS: tenancy must be a plain object/,
		);
		refused(
			{ ...base, ledger: wrap({ ...LEDGER }) },
			/^INVALID_OPTIONS: binding\.ledger must be a plain object/,
		);
		refused(
			{ ...base, catalog: wrap({ ...FAMILY_CATALOG }) },
			/^INVALID_OPTIONS: catalog must be a plain object/,
		);
		for (const create of [createMembershipBindingVerifier, createMembershipSchemaInspector])
			expect(() => create(base, wrap({ ...sqlite }))).toThrow(
				/^INVALID_OPTIONS: binding context must be a plain object/,
			);
		expect(traps).toBe(0);
		const calls = callbackCalls;
		createMembershipBindingVerifier(base, sqlite);
		createMembershipSchemaInspector(base, sqlite);
		expect(callbackCalls).toBe(calls);
		expect(callbackCalls).toBe(0);
	});

	test("captures options once: later changes to them change nothing", async () => {
		const world = membershipWorld();
		const resourceTypes = [...FAMILY_CATALOG.resourceTypes];
		const project = descriptor("project");
		const options = {
			...base,
			catalog: { resourceTypes, descriptors: { ...FAMILY_CATALOG.descriptors, project } },
			ledger: { ...LEDGER },
		};
		const v = createMembershipBindingVerifier(options, sqlite);
		project.sharingTablePrefix = "other";
		project.table = "projects";
		resourceTypes.pop();
		options.catalog.descriptors.project = descriptor("other");
		options.ledger.bindings = "missing";
		expect(await reason(v, world.executor, "w1")).toBe("verified");
		expect(
			await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1")),
		).toMatchObject({ verified: true });
	});

	test("property, resource type and descriptor order do not change the meaning", async () => {
		const world = membershipWorld();
		const { project, document } = FAMILY_CATALOG.descriptors;
		const reordered = createMembershipBindingVerifier(
			{
				catalog: {
					descriptors: {
						document: {
							sharingTablePrefix: "rb_document",
							resourceVersionColumn: "version",
							idColumn: "id",
							tenantColumn: "tenant_id",
							table: "document",
							resourceType: "document",
						},
						project: { ...project },
					},
					resourceTypes: ["document", "project"],
				},
				ledger: { bindings: "rb_binding", families: "rb_family", deployment: "rb_deployment" },
				deploymentId: "dep",
				tenancy: {
					user: { eligibility: { equals: false, column: "banned" }, incarnation: "incarnation" },
					membership: {
						tenure: "tenure",
						eligibility: { equals: "active", column: "status" },
						subject: "user_id",
						tenant: "workspace_id",
						table: "workspace_member",
					},
					mode: "membership-table",
				},
			},
			sqlite,
		);
		expect(await reason(reordered, world.executor, "w1")).toBe("verified");
		// Explicit defaults spell the same catalog.
		const explicit = verifier(MEMBERSHIP, {
			catalog: {
				...FAMILY_CATALOG,
				descriptors: {
					project,
					document: {
						...document,
						sharingRevisionColumn: "rolebook_sharing_revision",
						hierarchyControl: { prefix: "rolebook_control" },
						resourceColumns: ["id"],
						resourceVersion: () => 1,
					},
				},
			},
		});
		expect(await reason(explicit, world.executor, "w1")).toBe("verified");
	});
});

describe("verified evidence", () => {
	test("membership mode: immutable evidence from exactly one statement that writes nothing", async () => {
		const world = membershipWorld();
		const before = world.db.query("SELECT total_changes() AS n").get() as { n: number };
		const result = await check(verifier(), world.executor, "w1");
		expect(result).toEqual({
			verified: true,
			evidence: {
				deploymentId: "dep",
				mode: "membership-table",
				tenantId: "w1",
				subjects: [
					{
						type: "user",
						id: "alice",
						generation: 7n,
						membershipIncarnation: "t1",
						userIncarnation: "a1",
					},
				],
			},
		});
		expect(Object.isFrozen(result)).toBe(true);
		if (!result.verified) throw new Error("unreachable");
		expect(Object.isFrozen(result.evidence)).toBe(true);
		expect(Object.isFrozen(result.evidence.subjects)).toBe(true);
		expect(Object.isFrozen(result.evidence.subjects[0])).toBe(true);
		expect(world.calls).toHaveLength(1);
		expect(world.calls[0]).toStartWith("SELECT ");
		expect(world.calls[0]).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE)\b/);
		const after = world.db.query("SELECT total_changes() AS n").get() as { n: number };
		expect(after.n).toBe(before.n);
	});

	test("single mode: a pinned tenant, a user incarnation and no membership incarnation", async () => {
		const world = singleWorld();
		expect(await check(verifier(SINGLE), world.executor, "acme")).toEqual({
			verified: true,
			evidence: {
				deploymentId: "dep",
				mode: "single",
				tenantId: "acme",
				subjects: [{ type: "user", id: "alice", generation: 3n, userIncarnation: "a1" }],
			},
		});
	});

	test("a strict page reads under query_only", async () => {
		const world = membershipWorld();
		world.db.exec("PRAGMA query_only = ON");
		expect(await reason(verifier(), world.executor, "w1")).toBe("verified");
	});

	test("several subjects in one statement; any refusal refuses all", async () => {
		const world = membershipWorld();
		insert(world.db, '"user"', ["bob", 0, "b1"]);
		insert(world.db, "workspace_member", ["w1", "bob", "t9", "active"]);
		insert(world.db, "rb_binding", [
			"dep",
			"w1",
			"user",
			"bob",
			"membership-table",
			2,
			"active",
			"t9",
			"b1",
		]);
		const v = verifier();
		const result = await check(v, world.executor, "w1", [
			alice,
			{ type: "user", id: "bob" },
			alice,
		]);
		expect(result.verified && result.evidence.subjects.map((s) => [s.id, s.generation])).toEqual([
			["alice", 7n],
			["bob", 2n],
			["alice", 7n],
		]);
		expect(world.calls).toHaveLength(1);
		world.db.exec("UPDATE workspace_member SET status = 'suspended' WHERE user_id = 'bob'");
		expect(await reason(v, world.executor, "w1", [alice, { type: "user", id: "bob" }])).toBe(
			"source_missing",
		);
	});
});

describe("tenant and subject", () => {
	test("single mode refuses a foreign tenant before any read, even with no subjects", async () => {
		const world = singleWorld();
		const v = verifier(SINGLE);
		expect(await reason(v, world.executor, "other", [])).toBe("foreign_tenant");
		expect(await reason(v, world.executor, "ACME")).toBe("foreign_tenant");
		expect(world.calls).toHaveLength(0);
		// The pinned tenant with no subjects still checks the deployment and catalog.
		expect(await reason(v, world.executor, "acme", [])).toBe("verified");
		world.db.exec("UPDATE rb_deployment SET status = 'pending'");
		expect(await reason(v, world.executor, "acme", [])).toBe("deployment_pending");
	});

	test("only user subjects; kind, tenant and identifier stay separate", async () => {
		const world = membershipWorld();
		const v = verifier();
		expect(await reason(v, world.executor, "w1", [{ type: "team", id: "alice" }])).toBe(
			"subject_kind",
		);
		expect(world.calls).toHaveLength(0);
		// A binding row of another kind for the same identifier is not this subject's binding.
		world.db.exec("UPDATE rb_binding SET subject_type = 'User'");
		expect(await reason(v, world.executor, "w1")).toBe("binding_missing");
	});

	test("one user in two tenants: each tenant's binding is its own", async () => {
		const world = membershipWorld();
		insert(world.db, "workspace_member", ["w2", "alice", "t5", "active"]);
		const v = verifier();
		expect(await reason(v, world.executor, "w2")).toBe("binding_missing");
		insert(world.db, "rb_binding", [
			"dep",
			"w2",
			"user",
			"alice",
			"membership-table",
			1,
			"active",
			"t5",
			"a1",
		]);
		const w2 = await check(v, world.executor, "w2");
		expect(w2.verified && w2.evidence.subjects[0]?.generation).toBe(1n);
		// Retiring the w2 binding leaves w1 untouched.
		world.db.exec("UPDATE rb_binding SET state = 'retired' WHERE tenant_id = 'w2'");
		expect(await reason(v, world.executor, "w2")).toBe("binding_inactive");
		expect(await reason(v, world.executor, "w1")).toBe("verified");
		// A binding of another deployment is not this deployment's.
		world.db.exec("UPDATE rb_binding SET deployment_id = 'dep2' WHERE tenant_id = 'w1'");
		expect(await reason(v, world.executor, "w1")).toBe("binding_missing");
	});
});

describe("deployment and catalog", () => {
	test("deployment: missing, duplicate, pending or another source", async () => {
		const v = verifier();
		let world = membershipWorld();
		world.db.exec("DELETE FROM rb_deployment");
		expect(await reason(v, world.executor, "w1")).toBe("deployment_missing");
		world = membershipWorld();
		insert(world.db, "rb_deployment", ["dep", "pending", MEMBERSHIP_SOURCE, CATALOG]);
		expect(await reason(v, world.executor, "w1")).toBe("deployment_ambiguous");
		world = membershipWorld();
		world.db.exec("UPDATE rb_deployment SET status = 'Enrolled'");
		expect(await reason(v, world.executor, "w1")).toBe("deployment_pending");
		world = membershipWorld();
		world.db.exec("UPDATE rb_deployment SET source = source || ' '");
		expect(await reason(v, world.executor, "w1")).toBe("deployment_mismatch");
	});

	test("a collation-equal deployment identifier is a duplicate, never a match", async () => {
		const world = open();
		world.db.exec(
			SCHEMA.replace("deployment_id TEXT, status", "deployment_id TEXT COLLATE NOCASE, status"),
		);
		enroll(world.db, MEMBERSHIP_SOURCE);
		const v = verifier();
		expect(await reason(v, world.executor, "w1", [])).toBe("verified");
		insert(world.db, "rb_deployment", ["DEP", "enrolled", MEMBERSHIP_SOURCE, CATALOG]);
		expect(await reason(v, world.executor, "w1", [])).toBe("deployment_ambiguous");
		world.db.exec("DELETE FROM rb_deployment WHERE deployment_id = 'dep' COLLATE BINARY");
		expect(await reason(v, world.executor, "w1", [])).toBe("deployment_mismatch");
	});

	test("each single change of the source configuration refuses", async () => {
		const world = membershipWorld();
		const m = MEMBERSHIP.membership;
		const variants: unknown[] = [
			{ ...MEMBERSHIP, membership: { ...m, eligibility: { column: "status", equals: "Active" } } },
			{ ...MEMBERSHIP, membership: { ...m, eligibility: undefined } },
			{
				...MEMBERSHIP,
				membership: { ...m, tenure: "status", eligibility: { column: "tenure", equals: "active" } },
			},
			{ ...MEMBERSHIP, membership: { ...m, table: "workspace_members" } },
			{
				...MEMBERSHIP,
				user: { ...MEMBERSHIP.user, eligibility: { column: "banned", equals: "false" } },
			},
			{ ...MEMBERSHIP, user: { eligibility: MEMBERSHIP.user.eligibility } },
			{ ...MEMBERSHIP, user: { incarnation: "incarnation" } },
		];
		for (const tenancy of variants)
			expect(await reason(verifier(tenancy), world.executor, "w1", [])).toBe("deployment_mismatch");
		expect(await reason(verifier(), world.executor, "w1", [])).toBe("verified");
	});

	test("single mode: the fixed tenant and its field boundaries are part of the source", async () => {
		const world = singleWorld();
		// Same characters, different boundaries: tenant `acme","user` is not tenant `acme`.
		world.db.exec("UPDATE rb_binding SET tenant_id = 'acme\",\"user'");
		const shifted = verifier({ ...SINGLE, tenantId: 'acme","user' });
		expect(await reason(shifted, world.executor, 'acme","user', [])).toBe("deployment_mismatch");
		expect(
			await reason(verifier({ ...SINGLE, tenantId: "acme2" }), world.executor, "acme2", []),
		).toBe("deployment_mismatch");
		expect(await reason(verifier(SINGLE), world.executor, "acme", [])).toBe("verified");
	});

	test("the family set must be exactly the catalog: counts and partial lists prove nothing", async () => {
		const v = verifier();
		const cases: [string, string][] = [
			// Same count, one family replaced by an unexpected one.
			["UPDATE rb_family SET family = 'invoice' WHERE family = 'document'", "catalog_mismatch"],
			// Same count, one family repeated.
			[
				`UPDATE rb_family SET family = 'project', storage = '${PROJECT}' WHERE family = 'document'`,
				"catalog_mismatch",
			],
			// One family not yet enrolled.
			["UPDATE rb_family SET status = 'pending' WHERE family = 'document'", "catalog_pending"],
			// Only the physical mapping changed.
			[
				`UPDATE rb_family SET storage = replace(storage, 'rb_document', 'rb_documents')`,
				"catalog_mismatch",
			],
			// A partial enrollment.
			["DELETE FROM rb_family WHERE family = 'document'", "catalog_mismatch"],
			// An extra row.
			[`INSERT INTO rb_family VALUES ('dep', 'invoice', '{}', 'enrolled')`, "catalog_mismatch"],
			// A row of another deployment does not count.
			["UPDATE rb_family SET deployment_id = 'dep2' WHERE family = 'document'", "catalog_mismatch"],
		];
		for (const [change, expected] of cases) {
			const world = membershipWorld();
			world.db.exec(change);
			expect(await reason(v, world.executor, "w1")).toBe(expected);
		}
		// A configuration that omits a family, over an enrollment that omits it too, still fails
		// against the recorded complete catalog.
		const world = membershipWorld();
		world.db.exec("DELETE FROM rb_family WHERE family = 'document'");
		const partial = verifier(MEMBERSHIP, {
			catalog: {
				...FAMILY_CATALOG,
				resourceTypes: ["project"],
				descriptors: { project: descriptor("project") },
			},
		});
		expect(await reason(partial, world.executor, "w1")).toBe("deployment_mismatch");
		// The same partial configuration over a partial recorded catalog verifies: the recorded
		// envelope, not the row count, is what a partial configuration fails against.
		world.db
			.query("UPDATE rb_deployment SET catalog = ?")
			.run(CATALOG.replace(`"document":${DOCUMENT},`, ""));
		expect(await reason(partial, world.executor, "w1")).toBe("verified");
		expect(await reason(verifier(), world.executor, "w1")).toBe("deployment_mismatch");
	});

	test("the recorded catalog must be exactly the version 1 envelope", async () => {
		const v = verifier();
		const extension = (slot: string) => CATALOG.replace(`"${slot}":null`, `"${slot}":{}`);
		const variants = [
			// The earlier unversioned family map, whatever its storage.
			LEGACY_CATALOG,
			`{"document":${DOCUMENT},"project":${PROJECT}}`,
			// Envelope drift.
			CATALOG.replace('"version":1', '"version":2'),
			CATALOG.replace('"version":1', '"version":"1"'),
			CATALOG.replace('"dialect":"sqlite"', '"dialect":"postgres"'),
			CATALOG.replace('"sharingSchema":null,"version"', '"sharingSchema":"main","version"'),
			CATALOG.replace(',"version":1', ""),
			CATALOG.replace(`"extensions":${EXTENSIONS},`, ""),
			extension("teams"),
			extension("accessChangeDelivery"),
			// Text drift of equal JSON: whitespace, key order, escapes.
			`${CATALOG} `,
			CATALOG.replace('{"dialect":"sqlite",', '{ "dialect":"sqlite",'),
			CATALOG.replace(
				`"families":{"document":${DOCUMENT},"project":${PROJECT}}`,
				`"families":{"project":${PROJECT},"document":${DOCUMENT}}`,
			),
			CATALOG.replace('"dialect":"sqlite"', '"dialect":"sqli\\u0074e"'),
			// One family's storage drifted inside the envelope.
			CATALOG.replace('"sharingTablePrefix":"rb_document"', '"sharingTablePrefix":"rb_documents"'),
			CATALOG.replace(`"document":${DOCUMENT},`, `"document":${LEGACY_DOCUMENT},`),
		];
		for (const text of variants) {
			const world = membershipWorld();
			world.db.query("UPDATE rb_deployment SET catalog = ?").run(text);
			expect({ text, reason: await reason(v, world.executor, "w1") }).toEqual({
				text,
				reason: "deployment_mismatch",
			});
			const written = await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1"));
			expect(outcome(written)).toBe("deployment_mismatch");
		}
		// Legacy texts throughout: the envelope refuses first.
		const world = membershipWorld();
		world.db.query("UPDATE rb_deployment SET catalog = ?").run(LEGACY_CATALOG);
		world.db.query("UPDATE rb_family SET storage = ? WHERE family = 'project'").run(LEGACY_PROJECT);
		world.db
			.query("UPDATE rb_family SET storage = ? WHERE family = 'document'")
			.run(LEGACY_DOCUMENT);
		expect(await reason(v, world.executor, "w1")).toBe("deployment_mismatch");
		// A changed physical mapping configured against the recorded catalog refuses too.
		const moved = verifier(MEMBERSHIP, {
			catalog: {
				...FAMILY_CATALOG,
				descriptors: {
					...FAMILY_CATALOG.descriptors,
					document: descriptor("document", { table: "documents" }),
				},
			},
		});
		expect(await reason(moved, membershipWorld().executor, "w1")).toBe("deployment_mismatch");
	});

	test("under the exact envelope, each family's storage must be exactly its canonical text", async () => {
		const v = verifier();
		const variants = [
			LEGACY_DOCUMENT,
			`${DOCUMENT} `,
			DOCUMENT.replace('"resourceTable":"document"', '"resourceTable":"documents"'),
			DOCUMENT.replace('"tenantColumn":"tenant_id"', '"tenantColumn":"tenant"'),
			DOCUMENT.replace('"idColumn":"id"', '"idColumn":"ID"'),
			DOCUMENT.replace('"resourceVersionColumn":"version"', '"resourceVersionColumn":"v"'),
			DOCUMENT.replace(
				'"sharingRevisionColumn":"rolebook_sharing_revision"',
				'"sharingRevisionColumn":"revision"',
			),
			DOCUMENT.replace('"sharingTablePrefix":"rb_document"', '"sharingTablePrefix":"rb_project"'),
			DOCUMENT.replace('"resourceSchema":null', '"resourceSchema":"main"'),
			DOCUMENT.replace('"resourceSqlType":null', '"resourceSqlType":"text"'),
			DOCUMENT.replace('"tenantSqlType":null', '"tenantSqlType":"text"'),
			DOCUMENT.replace('"sharingSchema":null', '"sharingSchema":"main"'),
			DOCUMENT.replace('"prefix":"rolebook_control"', '"prefix":"hc"'),
			DOCUMENT.replace('"schema":null}', '"schema":"main"}'),
			DOCUMENT.replace("document|document|", "document|documents|"),
			// The other family's storage under this family's key.
			PROJECT,
		];
		for (const text of variants) {
			const world = membershipWorld();
			world.db.query("UPDATE rb_family SET storage = ? WHERE family = 'document'").run(text);
			expect({ text, reason: await reason(v, world.executor, "w1") }).toEqual({
				text,
				reason: "catalog_mismatch",
			});
			const written = await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1"));
			expect(outcome(written)).toBe("catalog_mismatch");
		}
		// Pending under exact storage; pending never hides a mismatch.
		const world = membershipWorld();
		world.db.exec("UPDATE rb_family SET status = 'pending' WHERE family = 'document'");
		expect(await reason(v, world.executor, "w1")).toBe("catalog_pending");
		world.db.query("UPDATE rb_family SET storage = ? WHERE family = 'project'").run(LEGACY_PROJECT);
		expect(await reason(v, world.executor, "w1")).toBe("catalog_mismatch");
		// An empty recorded deployment is still missing, whatever the catalog.
		world.db.exec("DELETE FROM rb_deployment");
		expect(await reason(v, world.executor, "w1")).toBe("deployment_missing");
	});
});

describe("binding", () => {
	test("generations are exact 64-bit integers, never JavaScript numbers", async () => {
		const world = membershipWorld();
		const v = verifier();
		for (const stored of [9_007_199_254_740_993n, 9_223_372_036_854_775_807n]) {
			world.db.query("UPDATE rb_binding SET generation = ?").run(stored);
			const result = await check(v, world.executor, "w1");
			expect(result.verified && result.evidence.subjects[0]?.generation).toBe(stored);
			expect(
				await reason(v, world.executor, "w1", [{ ...alice, expectedGeneration: stored - 1n }]),
			).toBe("generation_mismatch");
			expect(
				await reason(v, world.executor, "w1", [{ ...alice, expectedGeneration: stored }]),
			).toBe("verified");
		}
		for (const stored of ["'7x'", "7.5", "0", "-7", "NULL", "x'07'"]) {
			world.db.exec(`UPDATE rb_binding SET generation = ${stored}`);
			expect(await reason(v, world.executor, "w1")).toBe("binding_malformed");
		}
		// Without INTEGER affinity, the text '7' stays text: no generation.
		const untyped = open();
		untyped.db.exec(SCHEMA.replace("generation INTEGER", "generation"));
		enroll(untyped.db, MEMBERSHIP_SOURCE);
		insert(untyped.db, '"user"', ["alice", 0, "a1"]);
		insert(untyped.db, "workspace_member", ["w1", "alice", "t1", "active"]);
		insert(untyped.db, "rb_binding", [
			"dep",
			"w1",
			"user",
			"alice",
			"membership-table",
			"7",
			"active",
			"t1",
			"a1",
		]);
		expect(await reason(v, untyped.executor, "w1")).toBe("binding_malformed");
		untyped.db.exec("UPDATE rb_binding SET generation = 7");
		expect(await reason(v, untyped.executor, "w1")).toBe("verified");
	});

	test("refuses a missing, duplicate, inactive or malformed binding", async () => {
		const v = verifier();
		const cases: [string, string][] = [
			["DELETE FROM rb_binding", "binding_missing"],
			["UPDATE rb_binding SET state = 'reconciling'", "binding_inactive"],
			["UPDATE rb_binding SET state = 'retired'", "binding_inactive"],
			["UPDATE rb_binding SET state = NULL", "binding_malformed"],
			["UPDATE rb_binding SET mode = 'single'", "binding_malformed"],
			["UPDATE rb_binding SET state = CAST('active' AS BLOB)", "binding_malformed"],
			// A matching active row plus a retired duplicate.
			[
				"INSERT INTO rb_binding SELECT deployment_id, tenant_id, subject_type, subject_id, mode, 6, 'retired', 't0', user_incarnation FROM rb_binding",
				"binding_ambiguous",
			],
		];
		for (const [change, expected] of cases) {
			const world = membershipWorld();
			world.db.exec(change);
			expect(await reason(v, world.executor, "w1")).toBe(expected);
		}
	});

	test("a collation-equal binding key is a duplicate, and alone is no binding", async () => {
		const world = open();
		world.db.exec(SCHEMA.replace("subject_id TEXT,", "subject_id TEXT COLLATE NOCASE,"));
		enroll(world.db, MEMBERSHIP_SOURCE);
		insert(world.db, '"user"', ["alice", 0, "a1"]);
		insert(world.db, "workspace_member", ["w1", "alice", "t1", "active"]);
		insert(world.db, "rb_binding", [
			"dep",
			"w1",
			"user",
			"ALICE",
			"membership-table",
			1,
			"active",
			"t1",
			"a1",
		]);
		const v = verifier();
		expect(await reason(v, world.executor, "w1")).toBe("binding_malformed");
		insert(world.db, "rb_binding", [
			"dep",
			"w1",
			"user",
			"alice",
			"membership-table",
			1,
			"active",
			"t1",
			"a1",
		]);
		expect(await reason(v, world.executor, "w1")).toBe("binding_ambiguous");
	});

	test("incarnations: present exactly when configured, and exactly equal", async () => {
		const v = verifier();
		const cases: string[] = [
			"UPDATE rb_binding SET user_incarnation = NULL",
			"UPDATE rb_binding SET membership_incarnation = NULL",
			"UPDATE rb_binding SET membership_incarnation = ''",
			"UPDATE rb_binding SET membership_incarnation = 'T1'",
			"UPDATE rb_binding SET membership_incarnation = 'a1', user_incarnation = 't1'",
			// A changed tenure (a rejoin) and a reused user ID with a new account incarnation.
			"UPDATE workspace_member SET tenure = 't2'",
			`UPDATE "user" SET incarnation = 'a2'`,
		];
		for (const change of cases) {
			const world = membershipWorld();
			world.db.exec(change);
			expect(await reason(v, world.executor, "w1")).toBe("incarnation_mismatch");
		}
		// Without a configured user incarnation, a stored one is unexpected.
		const world = membershipWorld();
		const plain = createMembershipBindingVerifier(
			{
				tenancy: { mode: "membership-table", membership: MEMBERSHIP.membership },
				deploymentId: "dep",
				ledger: LEDGER,
				catalog: FAMILY_CATALOG,
			},
			sqlite,
		);
		world.db
			.query("UPDATE rb_deployment SET source = ?")
			.run(
				MEMBERSHIP_SOURCE.replace(
					'"user":{"eligibility":{"column":"banned","equals":false},"id":"id","incarnation":"incarnation"',
					'"user":{"eligibility":null,"id":"id","incarnation":null',
				),
			);
		expect(await reason(plain, world.executor, "w1")).toBe("incarnation_mismatch");
		world.db.exec("UPDATE rb_binding SET user_incarnation = NULL");
		expect(await reason(plain, world.executor, "w1")).toBe("verified");
	});

	test("single mode: a membership incarnation cannot stand in, and the account incarnation is required", async () => {
		const v = verifier(SINGLE);
		const cases: string[] = [
			"UPDATE rb_binding SET membership_incarnation = 'a1'",
			"UPDATE rb_binding SET user_incarnation = NULL",
			"UPDATE rb_binding SET membership_incarnation = 'a1', user_incarnation = NULL",
			`UPDATE "user" SET incarnation = 'a2'`,
		];
		for (const change of cases) {
			const world = singleWorld();
			world.db.exec(change);
			expect(await reason(v, world.executor, "acme")).toBe("incarnation_mismatch");
		}
		const world = singleWorld();
		world.db.exec(`UPDATE "user" SET incarnation = NULL`);
		expect(await reason(v, world.executor, "acme")).toBe("source_missing");
	});

	test("suspension keeps the generation; a new tenure cannot resume it", async () => {
		const world = membershipWorld();
		const v = verifier();
		world.db.exec("UPDATE workspace_member SET status = 'suspended'");
		expect(await reason(v, world.executor, "w1")).toBe("source_missing");
		world.db.exec("UPDATE workspace_member SET status = 'active'");
		const resumed = await check(v, world.executor, "w1", [{ ...alice, expectedGeneration: 7n }]);
		expect(resumed.verified && resumed.evidence.subjects[0]?.generation).toBe(7n);
		world.db.exec("UPDATE workspace_member SET tenure = 't2'");
		expect(await reason(v, world.executor, "w1")).toBe("incarnation_mismatch");
		// Nothing was created, retired or advanced.
		expect(world.db.query("SELECT state, generation FROM rb_binding").all()).toEqual([
			{ state: "active", generation: 7 },
		]);
	});

	test("the 1A source checks still apply: a matching row with an ineligible duplicate refuses", async () => {
		const world = membershipWorld();
		insert(world.db, "workspace_member", ["w1", "alice", "t0", "removed"]);
		expect(await reason(verifier(), world.executor, "w1")).toBe("source_missing");
	});

	test("exact Unicode identifiers and incarnations", async () => {
		const world = membershipWorld();
		const nfc = "café";
		const nfd = "café";
		for (const id of [nfc, "﻿bom", "nul\u0000x"]) {
			insert(world.db, '"user"', [id, 0, `${id}-a`]);
			insert(world.db, "workspace_member", ["w1", id, `${id}-t`, "active"]);
			insert(world.db, "rb_binding", [
				"dep",
				"w1",
				"user",
				id,
				"membership-table",
				1,
				"active",
				`${id}-t`,
				`${id}-a`,
			]);
		}
		const v = verifier();
		for (const id of [nfc, "﻿bom", "nul\u0000x"]) {
			const result = await check(v, world.executor, "w1", [{ type: "user", id }]);
			expect(result.verified && result.evidence.subjects[0]).toEqual({
				type: "user",
				id,
				generation: 1n,
				membershipIncarnation: `${id}-t`,
				userIncarnation: `${id}-a`,
			});
		}
		expect(await reason(v, world.executor, "w1", [{ type: "user", id: nfd }])).toBe(
			"source_missing",
		);
		expect(await reason(v, world.executor, "w1", [{ type: "user", id: "nul" }])).toBe(
			"source_missing",
		);
	});
});

describe("input and failures", () => {
	test("malformed input is a TypeError, never a refusal", async () => {
		const world = membershipWorld();
		const v = verifier();
		const bad: unknown[] = [
			null,
			{ executor: {}, tenantId: "w1", subjects: [], purpose: "read" },
			{ executor: world.executor, tenantId: "", subjects: [], purpose: "read" },
			{ executor: world.executor, tenantId: "w1", subjects: "alice", purpose: "read" },
			{ executor: world.executor, tenantId: "w1", subjects: [alice], purpose: "lock" },
			{
				executor: world.executor,
				tenantId: "w1",
				subjects: [{ type: "user", id: "" }],
				purpose: "read",
			},
			{
				executor: world.executor,
				tenantId: "w1",
				subjects: [{ ...alice, expectedGeneration: 7 }],
				purpose: "read",
			},
			{
				executor: world.executor,
				tenantId: "w1",
				subjects: Array.from({ length: 65 }, () => alice),
				purpose: "read",
			},
			// A write never takes an executor, and only a runner's lease is a lease.
			{ executor: world.executor, tenantId: "w1", subjects: [alice], purpose: "write" },
			{ tenantId: "w1", subjects: [alice], purpose: "write" },
			{ lease: Object.freeze(Object.create(null)), tenantId: "w1", subjects: [], purpose: "write" },
			{ lease: world.executor, tenantId: "w1", subjects: [], purpose: "write" },
		];
		for (const input of bad)
			await expect(v.verify(input as never)).rejects.toBeInstanceOf(TypeError);
		expect(world.calls).toHaveLength(0);
	});

	test("a database error surfaces and creates nothing", async () => {
		const world = membershipWorld();
		world.db.exec("DROP TABLE rb_family");
		await expect(check(verifier(), world.executor, "w1")).rejects.toThrow(/no such table/);
		expect(world.db.query("SELECT count(*) AS n FROM rb_binding").get()).toEqual({ n: 1 });
	});

	test("a malformed driver answer is a dependency failure, not missing data", async () => {
		const v = verifier();
		for (const rows of [[], [{}, {}], [{ rb_deployment: "[", rb_families: "[]" }]]) {
			const executor: QueryExecutor = { query: async () => ({ rows }) as never };
			await expect(check(v, executor, "w1", [])).rejects.toMatchObject({
				reason: "dependency_unavailable",
			});
		}
	});
});

describe("write runner and lease", () => {
	test("both modes verify through the lease of an owned IMMEDIATE transaction", async () => {
		const membership = membershipWorld();
		const result = await withSqliteBindingWrite(membership.db, verifier(), (lease) =>
			write(verifier(), lease, "w1"),
		);
		expect(result.verified && result.evidence.subjects[0]?.generation).toBe(7n);
		expect(membership.calls).toHaveLength(0);
		const single = singleWorld();
		const bound = await withSqliteBindingWrite(single.db, verifier(SINGLE), (lease) =>
			write(verifier(SINGLE), lease, "acme"),
		);
		expect(bound.verified && bound.evidence.subjects[0]?.generation).toBe(3n);
		expect(single.db.inTransaction).toBe(false);
	});

	test("refuses a connection already in a transaction, query_only, or read-only", async () => {
		const world = membershipWorld();
		let ran = false;
		const operation = async () => {
			ran = true;
		};
		world.db.exec("BEGIN");
		await expect(withSqliteBindingWrite(world.db, verifier(), operation)).rejects.toMatchObject({
			reason: "unsupported_isolation",
		});
		// The caller's own transaction is left exactly as it was.
		expect(world.db.inTransaction).toBe(true);
		world.db.exec("ROLLBACK");
		world.db.exec("PRAGMA query_only = ON");
		// SQLite itself refuses BEGIN IMMEDIATE here; the runner's own check stands behind it.
		await expect(withSqliteBindingWrite(world.db, verifier(), operation)).rejects.toThrow(
			/readonly|unsupported_isolation/,
		);
		expect(world.db.inTransaction).toBe(false);
		world.db.exec("PRAGMA query_only = OFF");
		const directory = mkdtempSync(join(tmpdir(), "rb-binding-ro-"));
		try {
			// An enrolled database whose bindings ledger exists: only the connection is read-only.
			const path = join(directory, "db.sqlite");
			membershipWorld(path).db.close();
			const readonly = new Database(path, { readonly: true });
			try {
				await expect(withSqliteBindingWrite(readonly, verifier(), operation)).rejects.toThrow(
					/readonly/i,
				);
				expect(readonly.inTransaction).toBe(false);
			} finally {
				readonly.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		expect(ran).toBe(false);
	});

	test("the write probe's table is the verifier's own ordinary bindings table in main", async () => {
		let ran = false;
		const operation = async () => {
			ran = true;
		};
		// Not a verifier, or a PostgreSQL one: refused before anything runs.
		const world = membershipWorld();
		const postgres = createMembershipBindingVerifier(
			{ tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER, catalog: PG_CATALOG },
			{ tables: PG_TABLES, dialect: "postgres" },
		);
		for (const owner of [postgres, { ...verifier() }, undefined])
			await expect(
				withSqliteBindingWrite(world.db, owner as MembershipBindingVerifier, operation),
			).rejects.toBeInstanceOf(TypeError);
		// A view (even one whose INSTEAD OF trigger would accept the delete), or a bindings table
		// only in temp: refused, rolled back, nothing written.
		world.db.exec(`ALTER TABLE rb_binding RENAME TO rb_binding_rows;
CREATE VIEW rb_binding AS SELECT * FROM rb_binding_rows;
CREATE TRIGGER rb_binding_delete INSTEAD OF DELETE ON rb_binding BEGIN SELECT 1; END;`);
		await expect(withSqliteBindingWrite(world.db, verifier(), operation)).rejects.toMatchObject({
			reason: "dependency_unavailable",
		});
		world.db.exec(`DROP VIEW rb_binding;
CREATE TEMP TABLE rb_binding AS SELECT * FROM rb_binding_rows;`);
		await expect(withSqliteBindingWrite(world.db, verifier(), operation)).rejects.toMatchObject({
			reason: "dependency_unavailable",
		});
		expect(world.db.inTransaction).toBe(false);
		expect(ran).toBe(false);
	});

	test("an unrelated table named pragma_table_list in main, temp or an attached database changes nothing", async () => {
		for (const where of ["main", "temp", "aux"]) {
			const world = membershipWorld();
			if (where === "aux") world.db.exec("ATTACH DATABASE ':memory:' AS aux");
			world.db.exec(`CREATE TABLE ${where}.pragma_table_list (schema TEXT, type TEXT)`);
			world.db.exec(`INSERT INTO ${where}.pragma_table_list VALUES ('main', 'table')`);
			const v = verifier();
			const result = await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1"));
			expect([where, outcome(result)]).toEqual([where, "verified"]);
			expect(world.db.inTransaction).toBe(false);
			// The bindings ledger missing from main is still refused, before the operation runs.
			world.db.exec("DROP TABLE main.rb_binding");
			let ran = false;
			await expect(
				withSqliteBindingWrite(world.db, v, async () => {
					ran = true;
				}),
			).rejects.toMatchObject({ reason: "dependency_unavailable" });
			expect([where, ran, world.db.inTransaction]).toEqual([where, false, false]);
			world.db.close();
		}
	});

	test("the module's only lease authority is a write verification", async () => {
		const binding: Record<string, unknown> = await import("../src/membership-binding.js");
		// Every binding module there is (the former split write module exported the lease's query
		// primitive; it must not load), and the 1A evidence module they build on.
		const modules: Record<string, unknown>[] = [binding];
		for (const name of ["membership-binding-write", "membership-evidence"])
			try {
				modules.push(await import(`../src/${name}.js`));
			} catch {
				// Absent.
			}
		const world = membershipWorld();
		const v = verifier();
		// The connection the runner owns, recorded: every statement in its transaction.
		const statements: string[] = [];
		const recorded = {
			query(sql: string) {
				statements.push(sql);
				return world.db.query(sql);
			},
			get inTransaction() {
				return world.db.inTransaction;
			},
			close: (throwOnError?: boolean) => world.db.close(throwOnError),
		};
		const result = await withSqliteBindingWrite(recorded, v, async (lease) => {
			// No export turns the lease into anything that queries, whatever it is called with.
			for (const [name, exported] of modules.flatMap((module) => Object.entries(module))) {
				if (typeof exported !== "function" || name.endsWith("Error")) continue;
				for (const dialect of ["sqlite", "postgres"]) {
					let answer: unknown;
					try {
						answer = await (exported as (...values: unknown[]) => unknown)(lease, dialect);
					} catch {
						answer = undefined;
					}
					const query =
						typeof answer === "object" && answer !== null
							? (answer as { query?: unknown }).query
							: undefined;
					expect(typeof query).not.toBe("function");
				}
			}
			// A lease is never an executor, and a read never takes one.
			await expect(
				v.verify({ executor: lease as never, tenantId: "w1", subjects: [alice], purpose: "read" }),
			).rejects.toBeInstanceOf(TypeError);
			await expect(
				v.verify({ lease, tenantId: "w1", subjects: [alice], purpose: "read" } as never),
			).rejects.toBeInstanceOf(TypeError);
			return write(v, lease, "w1");
		});
		expect(outcome(result)).toBe("verified");
		expect(Object.keys(binding).sort()).toEqual([
			"BindingWriteLeaseError",
			"MAX_BINDING_FAMILIES",
			"MAX_BINDING_SUBJECTS",
			"createMembershipBindingVerifier",
			"withPostgresBindingWrite",
			"withSqliteBindingWrite",
		]);
		await expect(import(`../src/${"membership-binding-write"}.js`)).rejects.toThrow();
		// Only the runner's own statements and the one fixed verification statement ran.
		expect(statements).toHaveLength(6);
		expect(statements.slice(0, 4)).toEqual([
			"BEGIN IMMEDIATE",
			"PRAGMA query_only",
			"PRAGMA main.table_list('rb_binding')",
			'DELETE FROM main."rb_binding" WHERE 0',
		]);
		expect(statements[4]).toStartWith("SELECT ");
		expect(statements[5]).toBe("COMMIT");
		expect(statements.join("\n")).not.toMatch(/SAVEPOINT|RELEASE|ROLLBACK|user_version/i);
	});

	test("an expired, foreign-dialect, busy or unawaited lease never yields evidence", async () => {
		const world = membershipWorld();
		const v = verifier();
		// Expired: used after its operation returned.
		let kept: BindingWriteLease | undefined;
		await withSqliteBindingWrite(world.db, v, async (lease) => {
			kept = lease;
		});
		await expect(write(v, kept as BindingWriteLease, "w1")).rejects.toMatchObject({
			code: "LEASE_EXPIRED",
		});
		// Another dialect's verifier refuses it; the lease itself exposes nothing.
		const postgres = createMembershipBindingVerifier(
			{ tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER, catalog: PG_CATALOG },
			{ tables: PG_TABLES, dialect: "postgres" },
		);
		await withSqliteBindingWrite(world.db, v, async (lease) => {
			await expect(write(postgres, lease, "w1")).rejects.toBeInstanceOf(TypeError);
			expect(Object.getPrototypeOf(lease)).toBeNull();
			expect(Reflect.ownKeys(lease)).toEqual([]);
			expect(Object.isFrozen(lease)).toBe(true);
		});
		// Two verifications at once: the second is refused, which fails the first too, and the
		// attempt rolls back.
		let settled: PromiseSettledResult<BindingVerification>[] = [];
		await expect(
			withSqliteBindingWrite(world.db, v, async (lease) => {
				settled = await Promise.allSettled([write(v, lease, "w1"), write(v, lease, "w1")]);
			}),
		).rejects.toMatchObject({ code: "LEASE_BUSY" });
		expect(settled.map((result) => result.status)).toEqual(["rejected", "rejected"]);
		expect(world.db.inTransaction).toBe(false);
		// Left running when the operation returned: no evidence, and no commit.
		let late: Promise<unknown> | undefined;
		await expect(
			withSqliteBindingWrite(world.db, v, async (lease) => {
				late = write(v, lease, "w1").catch((error: unknown) => error);
			}),
		).rejects.toMatchObject({ code: "LEASE_UNAWAITED" });
		const lateError = await late;
		expect(lateError).toBeInstanceOf(BindingWriteLeaseError);
		expect(lateError).toMatchObject({ code: "LEASE_EXPIRED" });
		expect(world.db.inTransaction).toBe(false);
	});

	test("an operation's failure rolls back and is the error reported, even when it was caught", async () => {
		const world = membershipWorld();
		const v = verifier();
		const thrown = new Error("operation failed");
		await expect(
			withSqliteBindingWrite(world.db, v, async (lease) => {
				expect(outcome(await write(v, lease, "w1"))).toBe("verified");
				throw thrown;
			}),
		).rejects.toBe(thrown);
		expect(world.db.inTransaction).toBe(false);
		// A database error swallowed by the operation still fails the attempt with that error.
		world.db.exec("ALTER TABLE rb_family RENAME TO rb_family_gone");
		let caught: unknown;
		const failed = await withSqliteBindingWrite(world.db, v, async (lease) => {
			caught = await write(v, lease, "w1").catch((error: unknown) => error);
			return "committed";
		}).catch((error: unknown) => error);
		expect(caught).toBeInstanceOf(Error);
		expect(failed).toBe(caught);
		expect((failed as Error).message).toMatch(/no such table/);
		expect(world.db.inTransaction).toBe(false);
	});
});

describe("write runner on safeIntegers connections", () => {
	test("query_only reads 0n: verification succeeds; query_only and read-only connections refuse", async () => {
		const world = membershipWorld(undefined, true);
		// The regression: Bun reports the pragma as a bigint on such a connection.
		expect(world.db.query("PRAGMA query_only").get()).toEqual({ query_only: 0n });
		const v = verifier();
		const result = await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1"));
		expect(result.verified && result.evidence.subjects[0]?.generation).toBe(7n);
		expect(world.db.inTransaction).toBe(false);
		let ran = false;
		const operation = async () => {
			ran = true;
		};
		world.db.exec("PRAGMA query_only = ON");
		await expect(withSqliteBindingWrite(world.db, v, operation)).rejects.toThrow(
			/readonly|unsupported_isolation/,
		);
		expect(world.db.inTransaction).toBe(false);
		world.db.exec("PRAGMA query_only = OFF");
		const directory = mkdtempSync(join(tmpdir(), "rb-binding-safe-"));
		try {
			const path = join(directory, "db.sqlite");
			membershipWorld(path).db.close();
			const readonly = new Database(path, { readonly: true, safeIntegers: true });
			try {
				await expect(withSqliteBindingWrite(readonly, v, operation)).rejects.toThrow(/readonly/i);
				expect(readonly.inTransaction).toBe(false);
			} finally {
				readonly.close();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		expect(ran).toBe(false);
	});
});

describe("an uncertain SQLite transaction discards its connection (WAL file, two connections)", () => {
	const directory = mkdtempSync(join(tmpdir(), "rb-binding-discard-"));
	let files = 0;
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	/** The runner's connection and a second writer on one fresh WAL database. */
	async function owned(
		body: (owner: ReturnType<typeof open>, other: ReturnType<typeof open>) => Promise<void>,
	) {
		const path = join(directory, `db${files++}.sqlite`);
		const owner = membershipWorld(path);
		owner.db.exec("PRAGMA journal_mode = WAL");
		const other = open(path);
		try {
			await body(owner, other);
		} finally {
			other.db.close(true);
			owner.db.close(true);
		}
	}

	/** Make `ROLLBACK` fail on `db`, as a lost or corrupt connection would. */
	function failRollback(db: Database) {
		const query = db.query.bind(db);
		db.query = ((sql: string) => {
			if (sql === "ROLLBACK") throw new Error("injected rollback failure");
			return query(sql);
		}) as typeof db.query;
	}

	/** The second writer takes the write lock at once (no busy wait) and sees only committed data. */
	function committedOnly(other: ReturnType<typeof open>) {
		other.db.exec("BEGIN IMMEDIATE");
		try {
			expect(other.db.query("SELECT tenure FROM workspace_member").all()).toEqual([
				{ tenure: "t1" },
			]);
		} finally {
			other.db.exec("ROLLBACK");
		}
	}

	async function refusedForReuse(owner: ReturnType<typeof open>) {
		let ran = false;
		await expect(
			withSqliteBindingWrite(owner.db, verifier(), async () => {
				ran = true;
			}),
		).rejects.toMatchObject({ reason: "dependency_unavailable" });
		expect(ran).toBe(false);
	}

	test("a failed rollback: the original error, the lock released at once, nothing uncommitted kept, reuse refused", async () => {
		await owned(async (owner, other) => {
			const v = verifier();
			failRollback(owner.db);
			const thrown = new Error("operation failed");
			let statement: ReturnType<Database["prepare"]> | undefined;
			await expect(
				withSqliteBindingWrite(owner.db, v, async (lease) => {
					expect(outcome(await write(v, lease, "w1"))).toBe("verified");
					// The fixture, not the runner, changes data on the owned connection and leaves a
					// prepared statement stepping: close(false) would keep both the connection and its
					// write lock alive until that statement is finalized.
					owner.db.run("UPDATE workspace_member SET tenure = 't9'");
					statement = owner.db.prepare(
						"SELECT * FROM rb_binding UNION ALL SELECT * FROM rb_binding",
					);
					statement.iterate().next();
					throw thrown;
				}),
			).rejects.toBe(thrown);
			committedOnly(other);
			expect(() => statement?.all()).toThrow();
			await refusedForReuse(owner);
		});
	});

	test("a cleanup that throws never masks the original error", async () => {
		await owned(async (owner, other) => {
			const v = verifier();
			failRollback(owner.db);
			const close = owner.db.close.bind(owner.db);
			owner.db.close = () => {
				throw new Error("injected close failure");
			};
			const thrown = new Error("operation failed");
			try {
				await expect(
					withSqliteBindingWrite(owner.db, v, async (lease) => {
						expect(outcome(await write(v, lease, "w1"))).toBe("verified");
						owner.db.run("UPDATE workspace_member SET tenure = 't9'");
						throw thrown;
					}),
				).rejects.toBe(thrown);
				await refusedForReuse(owner);
			} finally {
				owner.db.close = close;
				close(true);
			}
			committedOnly(other);
		});
	});

	test("a transaction ended behind the runner: discarded, never committed, reuse refused", async () => {
		await owned(async (owner, other) => {
			const v = verifier();
			await expect(
				withSqliteBindingWrite(owner.db, v, async (lease) => {
					expect(outcome(await write(v, lease, "w1"))).toBe("verified");
					owner.db.exec("ROLLBACK");
					return "done";
				}),
			).rejects.toMatchObject({ reason: "dependency_unavailable" });
			committedOnly(other);
			await refusedForReuse(owner);
		});
	});
});

describe("a write attempt persists nothing (file databases, a separate observer)", () => {
	/** The file's bytes, the WAL's bytes (if any), whether a rollback journal exists. */
	function files(path: string) {
		const bytes = (file: string) =>
			existsSync(file)
				? new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex")
				: null;
		return {
			database: bytes(path),
			wal: bytes(`${path}-wal`),
			journal: existsSync(`${path}-journal`),
		};
	}

	for (const mode of ["WAL", "DELETE"] as const)
		test(`${mode} journal: accepted, refused and rolled back attempts change no byte and no data_version`, async () => {
			const directory = mkdtempSync(join(tmpdir(), "rb-binding-quiet-"));
			const path = join(directory, `quiet-${mode}.sqlite`);
			const world = membershipWorld(path);
			world.db.exec(`PRAGMA journal_mode = ${mode}; PRAGMA user_version = 41;`);
			if (mode === "WAL") world.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			// A persistent observer on its own connection: its data_version changes exactly when
			// another connection commits a change to the file.
			const observer = new Database(path);
			const blocker = new Database(path);
			const readonly = new Database(path, { readonly: true });
			const state = () => ({
				version: (observer.query("PRAGMA data_version").get() as { data_version: number })
					.data_version,
				...files(path),
			});
			try {
				const v = verifier();
				const before = state();
				expect(before.journal).toBe(false);
				const quiet = (step: string) => expect({ step, ...state() }).toEqual({ step, ...before });

				const accepted = await withSqliteBindingWrite(world.db, v, (lease) =>
					write(v, lease, "w1"),
				);
				expect(accepted.verified && accepted.evidence.subjects[0]?.generation).toBe(7n);
				quiet("accepted");

				const stale = [{ ...alice, expectedGeneration: 8n }];
				const refused = await withSqliteBindingWrite(world.db, v, (lease) =>
					write(v, lease, "w1", stale),
				);
				expect(outcome(refused)).toBe("generation_mismatch");
				quiet("refused verification");

				const thrown = new Error("roll back");
				await expect(
					withSqliteBindingWrite(world.db, v, async (lease) => {
						expect(outcome(await write(v, lease, "w1"))).toBe("verified");
						throw thrown;
					}),
				).rejects.toBe(thrown);
				quiet("rolled back");

				let ran = false;
				const operation = async () => {
					ran = true;
				};
				await expect(withSqliteBindingWrite(readonly, v, operation)).rejects.toThrow(/readonly/i);
				quiet("read-only connection");

				world.db.exec("PRAGMA query_only = ON");
				await expect(withSqliteBindingWrite(world.db, v, operation)).rejects.toThrow();
				world.db.exec("PRAGMA query_only = OFF");
				quiet("query_only");

				world.db.exec("BEGIN");
				await expect(withSqliteBindingWrite(world.db, v, operation)).rejects.toMatchObject({
					reason: "unsupported_isolation",
				});
				world.db.exec("ROLLBACK");
				quiet("caller's transaction");

				blocker.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
				await expect(withSqliteBindingWrite(world.db, v, operation)).rejects.toThrow(
					/locked|busy/i,
				);
				blocker.exec("ROLLBACK");
				quiet("busy");
				expect(ran).toBe(false);
				expect(world.db.query("PRAGMA user_version").get()).toEqual({ user_version: 41 });

				// The instruments see a real commit by the same connection.
				world.db.exec("UPDATE rb_binding SET generation = 8");
				const after = state();
				expect(after.version).not.toBe(before.version);
				expect(mode === "WAL" ? after.wal : after.database).not.toBe(
					mode === "WAL" ? before.wal : before.database,
				);
			} finally {
				for (const db of [readonly, blocker, observer, world.db]) db.close();
				rmSync(directory, { recursive: true, force: true });
			}
		});
});

describe("durable relations in main (temporary and attached relations of the same name)", () => {
	/**
	 * Per relation: the change that refuses in each mode, applied to one copy, with the reason. The
	 * user change is the account incarnation, so it refuses in both modes.
	 */
	const CHANGES = [
		["rb_deployment", "UPDATE {} SET status = 'pending'", "deployment_pending"],
		["rb_family", "UPDATE {} SET status = 'pending' WHERE family = 'document'", "catalog_pending"],
		["workspace_member", "UPDATE {} SET status = 'suspended'", "source_missing"],
		['"user"', "UPDATE {} SET incarnation = 'a9'", "incarnation_mismatch"],
		["rb_binding", "UPDATE {} SET state = 'retired'", "binding_inactive"],
	] as const;
	const MODES = [
		{ name: "membership", tenancy: MEMBERSHIP, tenantId: "w1", world: membershipWorld },
		{ name: "single", tenancy: SINGLE, tenantId: "acme", world: singleWorld },
	] as const;
	/** The relations of a mode's world: single mode has no membership table. */
	const relationsOf = (mode: (typeof MODES)[number]) =>
		CHANGES.filter(([relation]) => mode.name === "membership" || relation !== "workspace_member");

	/** A copy of every relation of `db` in `schema` (`temp` or an attached one), same declarations. */
	function copy(db: Database, schema: string) {
		for (const statement of SCHEMA.split(";").filter((text) => text.trim() !== "")) {
			const relation = /CREATE TABLE ("user"|\w+)/.exec(statement)?.[1] as string;
			db.exec(statement.replace(`CREATE TABLE ${relation}`, `CREATE TABLE ${schema}.${relation}`));
			db.exec(`INSERT INTO ${schema}.${relation} SELECT * FROM main.${relation}`);
		}
	}

	/** Every row of every relation in each schema, as stored (type and value). */
	function contents(db: Database, schemas: readonly string[]) {
		return schemas.flatMap((schema) =>
			CHANGES.map(([relation]) => [
				schema,
				relation,
				db.query(`SELECT * FROM ${schema}.${relation} ORDER BY rowid`).values(),
			]),
		);
	}

	/** The outcome on a strict page and through the write runner, with the data left unchanged. */
	async function both(
		db: Database,
		executor: QueryExecutor,
		tenancy: unknown,
		tenantId: string,
		schemas: readonly string[],
	) {
		const v = verifier(tenancy);
		const before = contents(db, schemas);
		const read = await reason(v, executor, tenantId);
		const written = outcome(
			await withSqliteBindingWrite(db, v, (lease) => write(v, lease, tenantId)),
		);
		expect(db.inTransaction).toBe(false);
		expect(contents(db, schemas)).toEqual(before);
		return [read, written];
	}

	test("each durable fact is read from main, never from a temporary copy, in both modes", async () => {
		for (const mode of MODES)
			for (const [relation, change, refusal] of relationsOf(mode)) {
				// The durable relation refuses; its temporary copy, read first when unqualified, would verify.
				const durable = mode.world();
				copy(durable.db, "temp");
				durable.db.exec(change.replace("{}", `main.${relation}`));
				expect(
					await both(durable.db, durable.executor, mode.tenancy, mode.tenantId, ["main", "temp"]),
				).toEqual([refusal, refusal]);
				// The durable relation verifies; its temporary copy would refuse.
				const temporary = mode.world();
				copy(temporary.db, "temp");
				temporary.db.exec(change.replace("{}", `temp.${relation}`));
				expect(
					await both(temporary.db, temporary.executor, mode.tenancy, mode.tenantId, [
						"main",
						"temp",
					]),
				).toEqual(["verified", "verified"]);
			}
	});

	test("every temporary copy refusing at once still verifies from main", async () => {
		for (const mode of MODES) {
			const world = mode.world();
			copy(world.db, "temp");
			for (const [relation, change] of relationsOf(mode))
				world.db.exec(change.replace("{}", `temp.${relation}`));
			expect(
				await both(world.db, world.executor, mode.tenancy, mode.tenantId, ["main", "temp"]),
			).toEqual(["verified", "verified"]);
		}
	});

	test("one statement naming every relation in main, the same durable source the 1A reader reads", async () => {
		const world = membershipWorld();
		copy(world.db, "temp");
		world.db.exec(`UPDATE temp."user" SET incarnation = 'a9'`);
		expect(await reason(verifier(), world.executor, "w1")).toBe("verified");
		expect(world.calls).toHaveLength(1);
		const [statement] = world.calls as [string];
		for (const relation of [
			'"rb_deployment"',
			'"rb_family"',
			'"workspace_member"',
			'"user"',
			'"rb_binding"',
		])
			expect(statement).toContain(`main.${relation} AS`);
		// Every relation read is in main: the only other FROM is the aggregation over a subquery.
		expect(statement.match(/\b(?:FROM|JOIN) (?!main\.|\()/g)).toBeNull();
		// The standalone 1A reader selects the same durable rows, never the temporary copy.
		const reader = createMembershipEvidenceReader(MEMBERSHIP, sqlite);
		const calls = world.calls.length;
		expect(
			await reader.readEvidence({
				executor: world.executor,
				tenantId: "w1",
				userId: "alice",
				purpose: "read",
			}),
		).toMatchObject({ userIncarnation: "a1" });
		expect(world.calls[calls]).toContain('main."user" AS u');
	});

	test("a relation missing from main is a database error, even when temp or an attached database has it", async () => {
		for (const mode of MODES)
			for (const [relation] of relationsOf(mode))
				for (const elsewhere of ["temp", "aux"]) {
					const world = mode.world();
					if (elsewhere === "aux") world.db.exec("ATTACH DATABASE ':memory:' AS aux");
					copy(world.db, elsewhere);
					world.db.exec(`DROP TABLE main.${relation}`);
					const v = verifier(mode.tenancy);
					const missing = new RegExp(`no such table: main\\.${relation.replaceAll('"', "")}`);
					await expect(check(v, world.executor, mode.tenantId)).rejects.toThrow(missing);
					let ran = false;
					const attempt = withSqliteBindingWrite(world.db, v, (lease) => {
						ran = true;
						return write(v, lease, mode.tenantId);
					});
					if (relation === "rb_binding") {
						// The write probe's own refusal, before the operation runs.
						await expect(attempt).rejects.toMatchObject({ reason: "dependency_unavailable" });
						expect(ran).toBe(false);
					} else {
						await expect(attempt).rejects.toThrow(missing);
						expect(ran).toBe(true);
					}
					expect(world.db.inTransaction).toBe(false);
				}
	});
});

describe("captured user mapping", () => {
	/**
	 * After construction the caller's mutable copy of the resolved tables is pointed at another user
	 * table that holds an eligible alice. The original table, as captured, has no eligible alice.
	 */
	test("a later change to the resolved tables changes nothing, for the 1A reader and the verifier", async () => {
		// Single mode configures no user eligibility, so only a missing user applies there.
		for (const [tenancy, tenantId, world, originals] of [
			[MEMBERSHIP, "w1", membershipWorld, ['DELETE FROM "user"', 'UPDATE "user" SET banned = 1']],
			[SINGLE, "acme", singleWorld, ['DELETE FROM "user"']],
		] as const)
			for (const original of originals) {
				const { db, executor } = world();
				db.exec("CREATE TABLE user_alt (id TEXT NOT NULL, banned INTEGER, incarnation TEXT)");
				insert(db, "user_alt", ["alice", 0, "a1"]);
				db.exec(original);
				const tables = { ...resolveTables(undefined) };
				const context = { tables, dialect: "sqlite" as "sqlite" | "postgres" };
				const reader = createMembershipEvidenceReader(tenancy, context);
				const v = createMembershipBindingVerifier(
					{ tenancy, deploymentId: "dep", ledger: LEDGER, catalog: FAMILY_CATALOG },
					context,
				);
				(tables as { user: string }).user = "user_alt";
				context.dialect = "postgres";
				const input = { executor, tenantId, userId: "alice", purpose: "read" } as const;
				expect(await reader.readEvidence(input)).toBeUndefined();
				expect(await reason(v, executor, tenantId)).toBe("source_missing");
				const written = await withSqliteBindingWrite(db, v, (lease) => write(v, lease, tenantId));
				expect(outcome(written)).toBe("source_missing");
				// A reader built over the other table does admit alice: the fixture is real.
				const alternate = createMembershipEvidenceReader(tenancy, {
					tables: { ...resolveTables(undefined), user: "user_alt" },
					dialect: "sqlite",
				});
				expect(await alternate.readEvidence(input)).toMatchObject({ userId: "alice" });
			}
	});

	test("an accessor-backed mapping or dialect is refused at construction", () => {
		const tables = resolveTables(undefined);
		const accessor = Object.defineProperty({ ...tables }, "user", { get: () => "user" });
		for (const context of [
			{ tables: accessor, dialect: "sqlite" },
			Object.defineProperty({ tables }, "dialect", { get: () => "sqlite" }),
		])
			expect(() =>
				createMembershipBindingVerifier(
					{ tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER, catalog: FAMILY_CATALOG },
					context as never,
				),
			).toThrow(RolebookConfigurationError);
	});
});

describe("private limits", () => {
	test("64 subjects, repeated or distinct, verify; a 65th is refused; a stale last generation refuses", async () => {
		const world = membershipWorld();
		const ids = Array.from({ length: 64 }, (_, index) => `u${String(index).padStart(2, "0")}`);
		for (const [index, id] of ids.entries()) {
			insert(world.db, '"user"', [id, 0, `a-${id}`]);
			insert(world.db, "workspace_member", ["w1", id, `t-${id}`, "active"]);
			insert(world.db, "rb_binding", [
				"dep",
				"w1",
				"user",
				id,
				"membership-table",
				index + 1,
				"active",
				`t-${id}`,
				`a-${id}`,
			]);
		}
		const v = verifier();
		const subjects = ids.map((id, index) => ({
			type: "user",
			id,
			expectedGeneration: BigInt(index + 1),
		}));
		const all = await check(v, world.executor, "w1", subjects);
		expect(all.verified && all.evidence.subjects.map((subject) => subject.generation)).toEqual(
			subjects.map((subject) => subject.expectedGeneration),
		);
		const repeated = Array.from({ length: 64 }, (_, index) =>
			index % 2 === 0 ? alice : (subjects[0] as Subjects[number]),
		);
		const twice = await check(v, world.executor, "w1", repeated);
		expect(twice.verified && twice.evidence.subjects.map((subject) => subject.id)).toEqual(
			repeated.map((subject) => subject.id),
		);
		const stale = subjects.map((subject, index) =>
			index === 63 ? { ...subject, expectedGeneration: 63n } : subject,
		);
		expect(await reason(v, world.executor, "w1", stale)).toBe("generation_mismatch");
		const written = await withSqliteBindingWrite(world.db, v, (lease) =>
			write(v, lease, "w1", stale),
		);
		expect(outcome(written)).toBe("generation_mismatch");
		await expect(
			check(v, world.executor, "w1", [...subjects, { type: "user", id: "u64" }]),
		).rejects.toBeInstanceOf(TypeError);
		expect(world.calls).toHaveLength(3);
	});

	test("64 configured and enrolled families verify; a 65th is refused at construction", async () => {
		const names = Array.from({ length: 65 }, (_, index) => `f${String(index).padStart(2, "0")}`);
		const descriptors = Object.fromEntries(
			names.map((family) => [family, descriptor(family, { sharingTablePrefix: `p_${family}` })]),
		);
		// Written by hand, like PROJECT and DOCUMENT, for each generated family.
		const storage = (family: string) =>
			`{"descriptorBinding":"${family}|${family}|tenant_id|id|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"main\\",\\"rolebook_control\\"]","schema":null},"idColumn":"id","resourceSchema":null,"resourceSqlType":null,"resourceTable":"${family}","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":null,"sharingTablePrefix":"p_${family}","tenantColumn":"tenant_id","tenantSqlType":null}`;
		const catalog = `{"dialect":"sqlite","extensions":${EXTENSIONS},"families":{${names
			.slice(0, 64)
			.map((family) => `"${family}":${storage(family)}`)
			.join(",")}},"sharingSchema":null,"version":1}`;
		const world = open();
		world.db.exec(SCHEMA);
		insert(world.db, "rb_deployment", ["dep", "enrolled", MEMBERSHIP_SOURCE, catalog]);
		for (const family of names.slice(0, 64))
			insert(world.db, "rb_family", ["dep", family, storage(family), "enrolled"]);
		const options = { tenancy: MEMBERSHIP, deploymentId: "dep", ledger: LEDGER };
		const v = createMembershipBindingVerifier(
			{
				...options,
				catalog: {
					resourceTypes: names.slice(0, 64),
					descriptors: Object.fromEntries(
						names.slice(0, 64).map((family) => [family, descriptors[family]]),
					),
				},
			},
			sqlite,
		);
		expect(await reason(v, world.executor, "w1", [])).toBe("verified");
		expect(
			outcome(await withSqliteBindingWrite(world.db, v, (lease) => write(v, lease, "w1", []))),
		).toBe("verified");
		world.db.exec("UPDATE rb_family SET status = 'pending' WHERE family = 'f63'");
		expect(await reason(v, world.executor, "w1", [])).toBe("catalog_pending");
		expect(() =>
			createMembershipBindingVerifier(
				{ ...options, catalog: { resourceTypes: names, descriptors } },
				sqlite,
			),
		).toThrow(/at most 64 resource types/);
	});
});

describe("snapshots and write transactions (WAL file, two connections)", () => {
	const directory = mkdtempSync(join(tmpdir(), "rb-binding-"));
	let files = 0;
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	/** Two connections to one fresh WAL database, closed by `body`'s end. */
	async function pair(
		make: (path: string) => ReturnType<typeof open>,
		body: (reader: ReturnType<typeof open>, writer: ReturnType<typeof open>) => Promise<void>,
	) {
		const path = join(directory, `db${files++}.sqlite`);
		const reader = make(path);
		reader.db.exec("PRAGMA journal_mode = WAL");
		const writer = open(path);
		try {
			await body(reader, writer);
		} finally {
			for (const { db } of [reader, writer]) {
				if (db.inTransaction) db.exec("ROLLBACK");
				db.close();
			}
		}
	}

	/** State A: source tenure t1, binding tenure t2. State B: source t2, binding t1. Neither qualifies. */
	const SWAP_TO_B = `BEGIN IMMEDIATE;
UPDATE workspace_member SET tenure = 't2';
UPDATE rb_binding SET membership_incarnation = 't1';
COMMIT;`;

	test("a pinned snapshot never combines two committed states that each refuse", async () => {
		await pair(membershipWorld, async (reader, writer) => {
			const v = verifier();
			reader.db.exec("UPDATE rb_binding SET membership_incarnation = 't2'");
			reader.calls.length = 0;
			// Pin the reader's snapshot in state A, as a page transaction does.
			reader.db.exec("BEGIN");
			reader.db.query("SELECT count(*) FROM rb_deployment").get();
			expect(await reason(v, reader.executor, "w1")).toBe("incarnation_mismatch");
			writer.db.exec(SWAP_TO_B);
			// Still state A in full: the source is not read from B while the binding is from A.
			expect(await reason(v, reader.executor, "w1")).toBe("incarnation_mismatch");
			reader.db.exec("COMMIT");
			expect(await reason(v, reader.executor, "w1")).toBe("incarnation_mismatch");
			expect(reader.calls).toHaveLength(3);
		});
	});

	test("single mode: the same swap of the account incarnation", async () => {
		await pair(singleWorld, async (reader, writer) => {
			const v = verifier(SINGLE);
			reader.db.exec("UPDATE rb_binding SET user_incarnation = 'a2'");
			reader.db.exec("BEGIN");
			reader.db.query("SELECT count(*) FROM rb_deployment").get();
			writer.db.exec(
				`BEGIN IMMEDIATE; UPDATE "user" SET incarnation = 'a2'; UPDATE rb_binding SET user_incarnation = 'a1'; COMMIT;`,
			);
			expect(await reason(v, reader.executor, "acme")).toBe("incarnation_mismatch");
			reader.db.exec("COMMIT");
			expect(await reason(v, reader.executor, "acme")).toBe("incarnation_mismatch");
		});
	});

	test("valid states: the old page keeps the old pair, a fresh page sees the new one", async () => {
		await pair(membershipWorld, async (reader, writer) => {
			const v = verifier();
			reader.db.exec("BEGIN");
			reader.db.query("SELECT count(*) FROM rb_deployment").get();
			// The rebind a later increment will perform: new tenure, new generation.
			writer.db.exec(`BEGIN IMMEDIATE;
UPDATE workspace_member SET tenure = 't2';
UPDATE rb_binding SET membership_incarnation = 't2', generation = 8;
COMMIT;`);
			const old = await check(v, reader.executor, "w1");
			expect(old.verified && old.evidence.subjects[0]).toMatchObject({
				generation: 7n,
				membershipIncarnation: "t1",
			});
			reader.db.exec("COMMIT");
			const fresh = await check(v, reader.executor, "w1");
			expect(fresh.verified && fresh.evidence.subjects[0]).toMatchObject({
				generation: 8n,
				membershipIncarnation: "t2",
			});
			// The old generation, with the same stable identifiers, no longer compares equal.
			expect(await reason(v, reader.executor, "w1", [{ ...alice, expectedGeneration: 7n }])).toBe(
				"generation_mismatch",
			);
		});
	});

	test("a write verification holds the write lock until its runner ends the transaction", async () => {
		await pair(membershipWorld, async (reader, writer) => {
			const v = verifier();
			const value = await withSqliteBindingWrite(reader.db, v, async (lease) => {
				expect(reader.db.inTransaction).toBe(true);
				const result = await write(v, lease, "w1");
				expect(result.verified).toBe(true);
				// The competing switch cannot start while the owned transaction is open.
				expect(() => writer.db.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
				return "done";
			});
			expect(value).toBe("done");
			expect(reader.db.inTransaction).toBe(false);
			// Committed and released: the change proceeds, and a new attempt sees it.
			writer.db.exec("BEGIN IMMEDIATE; UPDATE workspace_member SET tenure = 't2'; COMMIT;");
			const retried = await withSqliteBindingWrite(reader.db, v, (lease) => write(v, lease, "w1"));
			expect(outcome(retried)).toBe("incarnation_mismatch");
		});
	});

	test("a write attempt never starts while another connection writes: SQLITE_BUSY to the caller", async () => {
		await pair(membershipWorld, async (reader, writer) => {
			writer.db.exec("BEGIN IMMEDIATE");
			let ran = false;
			await expect(
				withSqliteBindingWrite(reader.db, verifier(), async () => {
					ran = true;
				}),
			).rejects.toThrow(/locked|busy/i);
			expect(ran).toBe(false);
			expect(reader.db.inTransaction).toBe(false);
			writer.db.exec("ROLLBACK");
		});
	});

	/**
	 * Autocommit reads with no pinned snapshot: the executor commits a swap on the other connection
	 * as soon as the first statement returns. A verifier that read the source and the binding in two
	 * statements would pair the old source with the new binding, which matches in each direction.
	 */
	async function swapAfterFirstStatement(
		world: (path?: string) => ReturnType<typeof open>,
		v: MembershipBindingVerifier,
		tenantId: string,
		before: string,
		swap: string,
	): Promise<{ readonly during: BindingVerification; readonly statements: number }> {
		let during: BindingVerification | undefined;
		let statements = 0;
		await pair(world, async (reader, writer) => {
			reader.db.exec(before);
			const executor: QueryExecutor = {
				async query(sql, values) {
					const answer = await reader.executor.query(sql, values);
					statements++;
					if (statements === 1) writer.db.exec(`BEGIN IMMEDIATE; ${swap}; COMMIT;`);
					return answer as never;
				},
			};
			expect(reader.db.inTransaction).toBe(false);
			during = await check(v, executor, tenantId);
		});
		return { during: during as BindingVerification, statements };
	}

	test("autocommit: a commit right after the statement is never combined with it, in both modes", async () => {
		for (const [source, binding] of [
			["t1", "t2"],
			["t2", "t1"],
		] as const) {
			const { during, statements } = await swapAfterFirstStatement(
				membershipWorld,
				verifier(),
				"w1",
				`UPDATE workspace_member SET tenure = '${source}'; UPDATE rb_binding SET membership_incarnation = '${binding}'`,
				`UPDATE workspace_member SET tenure = '${binding}'; UPDATE rb_binding SET membership_incarnation = '${source}'`,
			);
			expect(statements).toBe(1);
			expect(during).toEqual({ verified: false, reason: "incarnation_mismatch" });
		}
		for (const [user, binding] of [
			["a1", "a2"],
			["a2", "a1"],
		] as const) {
			const { during, statements } = await swapAfterFirstStatement(
				singleWorld,
				verifier(SINGLE),
				"acme",
				`UPDATE "user" SET incarnation = '${user}'; UPDATE rb_binding SET user_incarnation = '${binding}'`,
				`UPDATE "user" SET incarnation = '${binding}'; UPDATE rb_binding SET user_incarnation = '${user}'`,
			);
			expect(statements).toBe(1);
			expect(during).toEqual({ verified: false, reason: "incarnation_mismatch" });
		}
	});

	test("autocommit, valid states: the statement keeps the old pair in both modes", async () => {
		const membership = await swapAfterFirstStatement(
			membershipWorld,
			verifier(),
			"w1",
			"SELECT 1",
			"UPDATE workspace_member SET tenure = 't2'; UPDATE rb_binding SET membership_incarnation = 't2', generation = 8",
		);
		expect(membership.during.verified && membership.during.evidence.subjects[0]).toMatchObject({
			generation: 7n,
			membershipIncarnation: "t1",
		});
		const single = await swapAfterFirstStatement(
			singleWorld,
			verifier(SINGLE),
			"acme",
			"SELECT 1",
			`UPDATE "user" SET incarnation = 'a2'; UPDATE rb_binding SET user_incarnation = 'a2', generation = 4`,
		);
		expect(single.during.verified && single.during.evidence.subjects[0]).toMatchObject({
			generation: 3n,
			userIncarnation: "a1",
		});
	});

	test("a rolled back change is never seen", async () => {
		await pair(membershipWorld, async (reader, writer) => {
			const v = verifier();
			writer.db.exec("BEGIN IMMEDIATE; UPDATE rb_binding SET state = 'reconciling';");
			expect(await reason(v, reader.executor, "w1")).toBe("verified");
			writer.db.exec("ROLLBACK");
			expect(await reason(v, reader.executor, "w1")).toBe("verified");
		});
	});
});
