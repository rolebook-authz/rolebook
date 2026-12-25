// Fail-closed behaviour of the Sharing authority providers on rows a real Sharing database cannot
// normally produce (scripted executor), option validation, and the strict P1 encoder.

import { describe, expect, test } from "bun:test";
import { parseP1 } from "@rolebook/scalars-p1";
import { DOCUMENT_LIMITS } from "../src/constants.js";
import type { AuthorityLoadInput, AuthorityProvider } from "../src/index.js";
import { encodeP1 } from "../src/p1-encode.js";
import {
	createPostgresSharingAuthorityProvider,
	type PostgresSharingAuthorityOptions,
} from "../src/sharing-postgres.js";
import {
	createSqliteSharingAuthorityProvider,
	type SqliteSharingAuthorityOptions,
} from "../src/sharing-sqlite.js";
import {
	decode,
	loadInput,
	POLICY_DIGEST,
	POLICY_DOC,
	POLICY_TEXT,
} from "./fixtures/sharing-authority-contract.js";

type Row = Record<string, unknown>;

interface Script {
	policy: Row[];
	enrollment: Row[];
	resource: Row[];
	projection: Row[];
	owner: Row[];
	members: Row[];
	/** Replaces one result's `rows` (by statement kind) with a non-array. */
	broken?: string;
	/** Runs before the statement of this kind answers. */
	hook?: { readonly kind: string; readonly run: () => void };
}

type Engine = "postgres" | "sqlite";

const NOW_INSTANT = "2026-12-02T10:00:00.123456Z";

function baseScript(engine: Engine): Script {
	const bool = (value: boolean) => (engine === "postgres" ? value : value ? 1 : 0);
	return {
		policy: [
			{
				now_ms: 1_000,
				now_instant: NOW_INSTANT,
				generation: "1",
				digest: `sha256:${POLICY_DIGEST}`,
				document: POLICY_TEXT,
			},
		],
		enrollment: [{ enrolled: bool(false) }],
		resource: [{ key_tenant: "tenant-acme", key_id: "p1", a0: "Roadmap" }],
		projection: [
			{
				key_tenant: "tenant-acme",
				key_type: "user",
				key_id: "alice",
				eligible: bool(true),
				expired: bool(false),
				revision: "1",
				assignments: "[]",
				groups: "[]",
				attributes: "{}",
			},
		],
		owner: [
			{ key_tenant: "tenant-acme", key_resource: "p1", subject_type: "user", subject_id: "alice" },
		],
		members: [],
	};
}

/** A member row of acme's p1. */
function member(
	engine: Engine,
	subjectType: unknown,
	subjectId: unknown,
	role: unknown,
	expired = false,
	expiresKey: unknown = null,
): Row {
	return {
		key_tenant: "tenant-acme",
		key_resource: "p1",
		subject_type: subjectType,
		subject_id: subjectId,
		role,
		expired: engine === "postgres" ? expired : expired ? 1 : 0,
		expires_key: expiresKey,
	};
}

function kindOf(sql: string): string {
	if (sql.startsWith("SET TRANSACTION")) return "set";
	if (sql.includes("AS now_ms")) return "policy";
	if (sql.includes("AS enrolled")) return "enrollment";
	if (sql.includes("eligible")) return "projection";
	if (sql.includes("m.role")) return "members";
	if (sql.includes("o.subject_type")) return "owner";
	return "resource";
}

interface Recorded {
	readonly statements: { readonly sql: string; readonly values: readonly unknown[] }[];
	readonly transactions: unknown[];
}

function scripted(script: Script, recorded: Recorded) {
	const query = async (sql: string, values: readonly unknown[] = []) => {
		recorded.statements.push({ sql, values });
		const kind = kindOf(sql);
		if (script.hook?.kind === kind) script.hook.run();
		const rows = kind === "set" ? [] : script[kind as "policy"];
		return { rows: (script.broken === kind ? "not rows" : rows) as never };
	};
	const executor = {
		query,
		async transaction<T>(options: unknown, operation: (transaction: never) => Promise<T>) {
			recorded.transactions.push(options);
			return operation(executor as never);
		},
	};
	return executor;
}

const RESOURCES = {
	project: {
		// `main.project` is valid in both dialects: SQLite's main schema, a PostgreSQL schema `main`.
		table: "main.project",
		tenantColumn: "tenant_id",
		idColumn: "id",
		sharingTablePrefix: "project",
		ownershipRole: "project_owner",
		memberRoles: { editor: "project_editor", blocked: "project_blocked" },
		attributeColumns: { title: "title" },
	},
};

function options(
	executor: unknown,
): PostgresSharingAuthorityOptions & SqliteSharingAuthorityOptions {
	return {
		executor: executor as never,
		scopeBindings: new Map([
			["acme", { tenantId: "tenant-acme", authorityProfileId: "profile/v1" }],
		]),
		resources: RESOURCES,
		identityProjection: { table: "identity_projection" },
	};
}

function provider(engine: Engine, executor: unknown): AuthorityProvider {
	return engine === "postgres"
		? createPostgresSharingAuthorityProvider(options(executor))
		: createSqliteSharingAuthorityProvider(options(executor));
}

const ALICE = { type: "user", id: "alice" };
const P1 = { type: "project", id: "p1" };

async function run(
	engine: Engine,
	edit: (script: Script) => void = () => undefined,
	input: AuthorityLoadInput = loadInput("acme", ALICE, P1),
) {
	const script = baseScript(engine);
	edit(script);
	const recorded: Recorded = { statements: [], transactions: [] };
	const result = await provider(engine, scripted(script, recorded)).load(input);
	return { result, recorded, document: decode(result) };
}

const projection = (script: Script): Row => script.projection[0] as Row;

for (const engine of ["postgres", "sqlite"] as const)
	describe(`${engine} provider on scripted rows`, () => {
		test("one snapshot transaction, clock and policy first, values only as parameters", async () => {
			const { result, recorded, document } = await run(engine);
			expect(result.kind).toBe("complete");
			expect(recorded.transactions).toEqual([
				engine === "postgres" ? { isolationLevel: "serializable" } : { behavior: "deferred" },
			]);
			const kinds = recorded.statements.map((statement) => kindOf(statement.sql));
			expect(kinds).toEqual(
				engine === "postgres"
					? ["set", "policy", "enrollment", "resource", "projection", "owner", "members"]
					: ["policy", "enrollment", "resource", "projection", "owner", "members"],
			);
			if (engine === "postgres")
				expect(recorded.statements[0]?.sql).toBe("SET TRANSACTION READ ONLY");
			for (const statement of recorded.statements) {
				expect(statement.sql).not.toContain("tenant-acme");
				expect(statement.sql).not.toContain("alice");
			}
			const values = (kind: string) =>
				recorded.statements.find((statement) => kindOf(statement.sql) === kind)?.values;
			expect(values("policy")).toEqual([]);
			expect(values("enrollment")).toEqual(Array(6).fill("tenant-acme"));
			expect(values("resource")).toEqual(["tenant-acme", "p1"]);
			expect(values("projection")).toEqual([NOW_INSTANT, "tenant-acme", "user", "alice"]);
			expect(values("owner")).toEqual(["tenant-acme", "p1"]);
			expect(values("members")).toEqual([
				NOW_INSTANT,
				"tenant-acme",
				"p1",
				JSON.stringify([["user", "alice"]]),
			]);
			// Every statement numbers its placeholders in order of appearance.
			for (const statement of recorded.statements)
				if (engine === "postgres") {
					const numbers = [...statement.sql.matchAll(/\$([0-9]+)/g)].map((match) => match[1]);
					expect(numbers).toEqual(statement.values.map((_, index) => String(index + 1)));
				} else expect(statement.sql.split("?").length - 1).toBe(statement.values.length);
			expect(document?.["observedAtMs"]).toBe(1_000);
			expect(String(document?.["sourceRevision"])).toMatch(
				engine === "postgres" ? /^pg-[0-9a-f]{64}$/ : /^sqlite-[0-9a-f]{64}$/,
			);
			expect(document?.binding.assignments).toEqual([
				{
					subject: ALICE,
					role: "project_owner",
					scope: { resource: P1, appliesTo: "self" },
				},
			]);
			expect(Object.hasOwn(document?.binding ?? {}, "principals")).toBe(false);
		});

		test("groups, mapped memberships, expired rows, bigint and unexpired projection", async () => {
			const { result, document } = await run(engine, (script) => {
				Object.assign(script.resource[0] as Row, { a0: 5n });
				Object.assign(script.owner[0] as Row, { subject_id: "bob" });
				Object.assign(projection(script), {
					groups: JSON.stringify([
						{ type: "team", id: "ops" },
						{ type: "team", id: "design" },
					]),
					attributes: JSON.stringify({ level: 3, active: true, manager: null }),
				});
				script.members = [
					member(engine, "team", "ops", "blocked"),
					member(engine, "user", "alice", "editor", false, "5000"),
					// Expired at the database clock: omitted, even with an unmapped custom role.
					member(engine, "team", "design", "custom:x", true, "1000"),
				];
			});
			expect(result.kind).toBe("complete");
			expect(document?.binding["principals"]).toEqual([
				{ type: "team", id: "design" },
				{ type: "team", id: "ops" },
			]);
			expect(document?.binding.assignments).toEqual([
				{
					subject: { type: "team", id: "ops" },
					role: "project_blocked",
					scope: { resource: P1, appliesTo: "self" },
				},
				{ subject: ALICE, role: "project_editor", scope: { resource: P1, appliesTo: "self" } },
			]);
			expect(document?.binding.subject["attributes"]).toEqual({
				active: true,
				level: 3,
				manager: null,
			});
			expect(document?.resource["attributes"]).toEqual({ title: 5 });
		});

		const unavailable: [string, (script: Script) => void][] = [
			[
				"no policy pointer row",
				(script) => {
					script.policy = [];
				},
			],
			[
				"a non-numeric clock",
				(script) => Object.assign(script.policy[0] as Row, { now_ms: "now" }),
			],
			["a negative clock", (script) => Object.assign(script.policy[0] as Row, { now_ms: -1 })],
			[
				"no active generation",
				(script) => Object.assign(script.policy[0] as Row, { generation: null }),
			],
			[
				"generation zero",
				(script) => Object.assign(script.policy[0] as Row, { generation: "0", digest: null }),
			],
			[
				"another generation",
				(script) => Object.assign(script.policy[0] as Row, { generation: "2" }),
			],
			[
				"another digest",
				(script) => Object.assign(script.policy[0] as Row, { digest: `sha256:${"f".repeat(64)}` }),
			],
			["two resource rows", (script) => script.resource.push({ ...(script.resource[0] as Row) })],
			["a fractional attribute", (script) => Object.assign(script.resource[0] as Row, { a0: 1.5 })],
			[
				"an unsafe bigint attribute",
				(script) => Object.assign(script.resource[0] as Row, { a0: 2n ** 60n }),
			],
			[
				"an object attribute",
				(script) => Object.assign(script.resource[0] as Row, { a0: { a: 1 } }),
			],
			[
				"a lone surrogate attribute",
				(script) => Object.assign(script.resource[0] as Row, { a0: "\uD800" }),
			],
			[
				"an oversized attribute",
				(script) => Object.assign(script.resource[0] as Row, { a0: "x".repeat(20_000) }),
			],
			["two projection rows", (script) => script.projection.push({ ...projection(script) })],
			[
				"a non-boolean eligible",
				(script) => {
					projection(script)["eligible"] = "yes";
				},
			],
			[
				"a non-counter revision",
				(script) => {
					projection(script)["revision"] = "01";
				},
			],
			[
				"a numeric revision",
				(script) => {
					projection(script)["revision"] = 1;
				},
			],
			[
				"an expired projection",
				(script) => {
					projection(script)["expired"] = engine === "postgres" ? true : 1;
				},
			],
			[
				"an expired ineligible projection (freshness before eligibility)",
				(script) => {
					projection(script)["expired"] = engine === "postgres" ? true : 1;
					projection(script)["eligible"] = engine === "postgres" ? false : 0;
				},
			],
			[
				"an invalid projection expiry",
				(script) => {
					projection(script)["expired"] = "invalid";
				},
			],
			[
				"a NULL projection expiry verdict",
				(script) => {
					projection(script)["expired"] = null;
				},
			],
			[
				"a missing projection row",
				(script) => {
					script.projection = [];
				},
			],
			[
				"assignments not JSON",
				(script) => {
					projection(script)["assignments"] = "{";
				},
			],
			[
				"assignments not text",
				(script) => {
					projection(script)["assignments"] = null;
				},
			],
			[
				"assignments not an array",
				(script) => {
					projection(script)["assignments"] = "{}";
				},
			],
			[
				"an assignment with an extra key",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{
							subject: ALICE,
							role: "project_editor",
							scope: { resource: P1, appliesTo: "self" },
							x: 1,
						},
					]);
				},
			],
			[
				"a custom role assignment",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{ subject: ALICE, role: "custom:auditor", scope: { resource: P1, appliesTo: "self" } },
					]);
				},
			],
			[
				"an empty role",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{ subject: ALICE, role: "", scope: { resource: P1, appliesTo: "self" } },
					]);
				},
			],
			[
				"an unknown appliesTo",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{ subject: ALICE, role: "project_editor", scope: { resource: P1, appliesTo: "all" } },
					]);
				},
			],
			[
				"a scope with an extra key",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{
							subject: ALICE,
							role: "project_editor",
							scope: { resource: P1, appliesTo: "self", x: 1 },
						},
					]);
				},
			],
			[
				"a malformed assignment subject",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{
							subject: { type: "1user", id: "alice" },
							role: "r",
							scope: { resource: P1, appliesTo: "self" },
						},
					]);
				},
			],
			[
				"groups not an array",
				(script) => {
					projection(script)["groups"] = "{}";
				},
			],
			[
				"a group of a non-group type",
				(script) => {
					projection(script)["groups"] = JSON.stringify([{ type: "user", id: "bob" }]);
				},
			],
			[
				"a repeated group",
				(script) => {
					projection(script)["groups"] = JSON.stringify([
						{ type: "team", id: "ops" },
						{ type: "team", id: "ops" },
					]);
				},
			],
			[
				"attributes not an object",
				(script) => {
					projection(script)["attributes"] = "[]";
				},
			],
			[
				"an attribute name outside the grammar",
				(script) => {
					projection(script)["attributes"] = '{"bad name":1}';
				},
			],
			[
				"a nested subject attribute",
				(script) => {
					projection(script)["attributes"] = '{"a":{"b":1}}';
				},
			],
			[
				"a negative-zero subject attribute",
				(script) => {
					projection(script)["attributes"] = '{"a":-0}';
				},
			],
			[
				"no owner row",
				(script) => {
					script.owner = [];
				},
			],
			[
				"a malformed owner row",
				(script) => Object.assign(script.owner[0] as Row, { subject_type: null }),
			],
			[
				"an unmapped live member role",
				(script) => {
					script.members = [member(engine, "user", "alice", "unmapped")];
				},
			],
			[
				"a live custom member label",
				(script) => {
					script.members = [member(engine, "user", "alice", "custom:editor")];
				},
			],
			[
				"a malformed member row",
				(script) => {
					script.members = [member(engine, 1, "alice", "editor")];
				},
			],
			[
				"a member row of another subject",
				(script) => {
					script.members = [member(engine, "user", "bob", "editor")];
				},
			],
			[
				"a member expiry that is not an instant",
				(script) => {
					script.members = [{ ...member(engine, "user", "alice", "editor"), expired: "invalid" }];
				},
			],
			[
				"a member expiry key that is not text",
				(script) => {
					script.members = [member(engine, "user", "alice", "editor", false, 5)];
				},
			],
			[
				"rows that are not an array",
				(script) => {
					script.broken = "owner";
				},
			],
			// Hierarchy enrollment and the pinned policy's flat shape.
			[
				"an enrolled tenant",
				(script) => {
					script.enrollment = [{ enrolled: engine === "postgres" ? true : 1 }];
				},
			],
			[
				"an enrollment verdict that is not a boolean",
				(script) => {
					script.enrollment = [{ enrolled: null }];
				},
			],
			[
				"no enrollment verdict row",
				(script) => {
					script.enrollment = [];
				},
			],
			[
				"enrollment rows that are not an array",
				(script) => {
					script.broken = "enrollment";
				},
			],
			[
				"missing hierarchy control tables",
				(script) => {
					script.hook = {
						kind: "enrollment",
						run: () => {
							throw new Error('relation "rolebook_control_hierarchy_admission" does not exist');
						},
					};
				},
			],
			[
				"no stored policy document",
				(script) => Object.assign(script.policy[0] as Row, { document: null }),
			],
			[
				"a policy document that is not P1",
				(script) => Object.assign(script.policy[0] as Row, { document: "{" }),
			],
			[
				"a policy document with a duplicate key",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: `{"resources":{},${POLICY_TEXT.slice(1)}`,
					}),
			],
			[
				"a policy document that is not an object",
				(script) => Object.assign(script.policy[0] as Row, { document: "[]" }),
			],
			[
				"a policy without resources",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: JSON.stringify({ ...POLICY_DOC, resources: undefined }),
					}),
			],
			[
				"a policy without the requested resource type",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: JSON.stringify({ ...POLICY_DOC, resources: { folder: { actions: [] } } }),
					}),
			],
			[
				"a policy whose resource type is not an object",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: JSON.stringify({ ...POLICY_DOC, resources: { project: [] } }),
					}),
			],
			[
				"a policy that puts the resource type under a parent",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: JSON.stringify({
							...POLICY_DOC,
							resources: {
								folder: { actions: ["read"] },
								project: { actions: ["read"], parent: "folder" },
							},
						}),
					}),
			],
			[
				"a policy that nests the resource type under itself",
				(script) =>
					Object.assign(script.policy[0] as Row, {
						document: JSON.stringify({
							...POLICY_DOC,
							resources: { project: { actions: ["read"], recursive: true } },
						}),
					}),
			],
			[
				"a clock instant that is not text",
				(script) => Object.assign(script.policy[0] as Row, { now_instant: 1_000 }),
			],
			[
				"an empty clock instant",
				(script) => Object.assign(script.policy[0] as Row, { now_instant: "" }),
			],
			// Exact key equality: a row a case-insensitive or casting comparison returned for
			// another spelling is never used as the requested identity.
			[
				"a resource row of a case-variant tenant",
				(script) => Object.assign(script.resource[0] as Row, { key_tenant: "Tenant-Acme" }),
			],
			[
				"a resource row of a case-variant id",
				(script) => Object.assign(script.resource[0] as Row, { key_id: "P1" }),
			],
			[
				"a resource row without key columns",
				(script) => {
					script.resource = [{ a0: "Roadmap" }];
				},
			],
			[
				"a projection row of a case-variant subject id",
				(script) => Object.assign(projection(script), { key_id: "Alice" }),
			],
			[
				"a projection row of a case-variant subject type",
				(script) => Object.assign(projection(script), { key_type: "User" }),
			],
			[
				"a projection row of a case-variant tenant",
				(script) => Object.assign(projection(script), { key_tenant: "TENANT-ACME" }),
			],
			[
				"an owner row of a case-variant tenant",
				(script) => Object.assign(script.owner[0] as Row, { key_tenant: "Tenant-acme" }),
			],
			[
				"an owner row of a case-variant resource",
				(script) => Object.assign(script.owner[0] as Row, { key_resource: "P1" }),
			],
			[
				"a member row of a case-variant tenant",
				(script) => {
					script.members = [
						{ ...member(engine, "user", "alice", "editor"), key_tenant: "TENANT-acme" },
					];
				},
			],
			[
				"a member row of a case-variant resource",
				(script) => {
					script.members = [{ ...member(engine, "user", "alice", "editor"), key_resource: "P1" }];
				},
			],
			[
				"a member row of a case-variant subject",
				(script) => {
					script.members = [member(engine, "user", "Alice", "editor")];
				},
			],
			// Projection JSON is admitted only as P1.
			[
				"a duplicate key in an assignment",
				(script) => {
					projection(script)["assignments"] =
						`[{"subject":{"type":"user","id":"alice"},"role":"project_editor","role":"project_owner","scope":{"resource":{"type":"project","id":"p1"},"appliesTo":"self"}}]`;
				},
			],
			[
				"a duplicate key in a group",
				(script) => {
					projection(script)["groups"] = `[{"type":"team","id":"ops","id":"design"}]`;
				},
			],
			[
				"a duplicate subject attribute",
				(script) => {
					projection(script)["attributes"] = `{"level":1,"level":7}`;
				},
			],
			[
				"an integer subject attribute beyond the safe range",
				(script) => {
					projection(script)["attributes"] = `{"id":9007199254740993}`;
				},
			],
			[
				"a fractional subject attribute",
				(script) => {
					projection(script)["attributes"] = `{"level":1.5}`;
				},
			],
			[
				"an overflowing subject attribute",
				(script) => {
					projection(script)["attributes"] = `{"level":1e400}`;
				},
			],
			[
				"a rolebook.custom projected assignment",
				(script) => {
					projection(script)["assignments"] = JSON.stringify([
						{
							subject: ALICE,
							role: "rolebook.custom.auditor",
							scope: { resource: P1, appliesTo: "self" },
						},
					]);
				},
			],
		];
		for (const [name, edit] of unavailable)
			test(`${name} is unavailable`, async () => {
				expect((await run(engine, edit)).result).toEqual({ kind: "unavailable" });
			});

		const notFound: [string, (script: Script) => void][] = [
			[
				"a missing resource row",
				(script) => {
					script.resource = [];
				},
			],
			[
				"a fresh ineligible subject",
				(script) => {
					projection(script)["eligible"] = engine === "postgres" ? false : 0;
				},
			],
		];
		for (const [name, edit] of notFound)
			test(`${name} is not_found`, async () => {
				expect((await run(engine, edit)).result).toEqual({ kind: "not_found" });
			});

		test("a boolean of the other dialect is unavailable", async () => {
			const value = engine === "postgres" ? 1 : true;
			expect(
				(
					await run(engine, (script) => {
						projection(script)["eligible"] = value;
					})
				).result,
			).toEqual({
				kind: "unavailable",
			});
		});

		test("configuration gaps: unknown scope unavailable, unconfigured types not_found", async () => {
			const unknownScope = await run(engine, undefined, loadInput("initech", ALICE, P1));
			expect(unknownScope.result).toEqual({ kind: "unavailable" });
			expect(unknownScope.recorded.statements).toEqual([]);
			const folder = await run(
				engine,
				undefined,
				loadInput("acme", ALICE, { type: "folder", id: "f" }),
			);
			expect(folder.result).toEqual({ kind: "not_found" });
			const team = await run(engine, undefined, loadInput("acme", { type: "team", id: "ops" }, P1));
			expect(team.result).toEqual({ kind: "not_found" });
			expect(team.recorded.statements).toEqual([]);
		});

		test("an aborted signal is unavailable, before, during and after the snapshot", async () => {
			const before = new AbortController();
			before.abort();
			const early = await run(
				engine,
				undefined,
				loadInput("acme", ALICE, P1, { signal: before.signal }),
			);
			expect(early.result).toEqual({ kind: "unavailable" });
			expect(early.recorded.statements).toEqual([]);
			for (const kind of ["policy", "members"]) {
				const controller = new AbortController();
				const aborted = await run(
					engine,
					(script) => {
						script.hook = { kind, run: () => controller.abort() };
					},
					loadInput("acme", ALICE, P1, { signal: controller.signal }),
				);
				expect(aborted.result).toEqual({ kind: "unavailable" });
			}
		});

		test("a throwing executor is unavailable", async () => {
			const executor = {
				query: async () => ({ rows: [] }),
				transaction: async () => {
					throw new Error("connection refused");
				},
			};
			expect(await provider(engine, executor).load(loadInput("acme", ALICE, P1))).toEqual({
				kind: "unavailable",
			});
		});
	});

describe("hierarchy enrollment probe and database-judged expiry", () => {
	const enrollmentValues = async (engine: Engine, tenantId: string) => {
		const script = baseScript(engine);
		const recorded: Recorded = { statements: [], transactions: [] };
		const built = createPostgresSharingAuthorityProvider({
			...options(scripted(script, recorded)),
			scopeBindings: new Map([["acme", { tenantId, authorityProfileId: "profile/v1" }]]),
		});
		const result = await built.load(loadInput("acme", ALICE, P1));
		const statement = recorded.statements.find((entry) => kindOf(entry.sql) === "enrollment");
		return { result, sql: statement?.sql, values: statement?.values };
	};

	test("the probe matches the tenant case-insensitively and by its canonical UUID spelling", async () => {
		const plain = await enrollmentValues("postgres", "Tenant-Acme");
		expect(plain.sql).toContain("lower((tenant_id)::text) IN (lower(($1)::text), $2)");
		expect(plain.sql).toContain("enrollment_lifecycle IS NOT NULL");
		expect(plain.sql).toContain(
			'FROM "main"."rolebook_control_group_graph" WHERE lower((tenant_id)::text) IN (lower(($5)::text), $6)',
		);
		expect(plain.values).toEqual(Array(6).fill("Tenant-Acme"));
		// The key check then refuses the case-variant binding against the stored row.
		expect(plain.result).toEqual({ kind: "unavailable" });
		const canonical = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
		for (const alias of [
			"{0A1B2C3D-4E5F-6A7B-8C9D-0E1F2A3B4C5D}",
			"0A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D",
			canonical,
		])
			expect((await enrollmentValues("postgres", alias)).values).toEqual([
				alias,
				canonical,
				alias,
				canonical,
				alias,
				canonical,
			]);
		// Dash-heavy text that only looks UUID-shaped is probed as itself.
		const dashes = "-".repeat(32);
		expect((await enrollmentValues("postgres", dashes)).values).toEqual(Array(6).fill(dashes));
	});

	test("PostgreSQL captures one clock instant at microsecond precision and judges expiry in SQL", async () => {
		const { recorded, document } = await run("postgres", (script) => {
			// A deny membership expiring 500 microseconds after the captured instant, inside the
			// same millisecond: PostgreSQL reports it live, and it must be served.
			script.members = [
				member("postgres", "user", "alice", "blocked", false, "2026-12-02T10:00:00.123956Z"),
			];
		});
		const sql = (kind: string) =>
			recorded.statements.find((statement) => kindOf(statement.sql) === kind);
		const policy = sql("policy")?.sql as string;
		expect(policy.split("clock_timestamp()").length - 1).toBe(1);
		expect(policy).toContain(
			`to_char(clock.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now_instant`,
		);
		for (const kind of ["projection", "members"]) {
			const statement = sql(kind);
			expect(statement?.sql).toContain("(SELECT $1::text::timestamptz AS ts) AS clock");
			expect(statement?.values[0]).toBe(NOW_INSTANT);
		}
		expect(sql("members")?.sql).toContain(
			"(m.expires_at IS NOT NULL AND m.expires_at <= clock.ts) AS expired",
		);
		expect(sql("projection")?.sql).toContain(
			"(s.expires_at IS NOT NULL AND s.expires_at <= clock.ts) AS expired",
		);
		expect(document?.binding.assignments).toContainEqual({
			subject: ALICE,
			role: "project_blocked",
			scope: { resource: P1, appliesTo: "self" },
		});
		// Only observedAtMs is in milliseconds.
		expect(document?.["observedAtMs"]).toBe(1_000);
	});

	test("SQLite judges its millisecond instants in SQL too", async () => {
		const { recorded } = await run("sqlite");
		const members = recorded.statements.find((statement) => kindOf(statement.sql) === "members");
		expect(members?.sql).toContain("(SELECT CAST(? AS INTEGER) AS ts) AS clock");
		expect(members?.sql).toContain(
			"CASE typeof(m.expires_at) WHEN 'integer' THEN m.expires_at <= clock.ts WHEN 'null' THEN 0 ELSE 'invalid' END AS expired",
		);
	});
});

describe("options are validated, copied and frozen", () => {
	const executor = { query: async () => ({ rows: [] }), transaction: async () => undefined };
	const valid = (): Record<string, unknown> => ({
		executor,
		scopeBindings: new Map([
			["acme", { tenantId: "tenant-acme", authorityProfileId: "profile/v1" }],
		]),
		resources: { project: { ...RESOURCES.project } },
		identityProjection: { table: "identity_projection" },
	});
	const resource = (patch: Record<string, unknown>) => (options: Record<string, unknown>) => {
		options["resources"] = { project: { ...RESOURCES.project, ...patch } };
	};
	const invalid: [string, (options: Record<string, unknown>) => void][] = [
		["a missing executor", (options) => delete options["executor"]],
		[
			"an executor without transaction()",
			(options) => {
				options["executor"] = { query: () => undefined };
			},
		],
		[
			"a null executor",
			(options) => {
				options["executor"] = null;
			},
		],
		[
			"scope bindings that are not a Map",
			(options) => {
				options["scopeBindings"] = { acme: {} };
			},
		],
		[
			"empty scope bindings",
			(options) => {
				options["scopeBindings"] = new Map();
			},
		],
		[
			"a scope id outside the grammar",
			(options) => {
				options["scopeBindings"] = new Map([["bad scope", {}]]);
			},
		],
		[
			"a non-string scope id",
			(options) => {
				options["scopeBindings"] = new Map([[1, {}]]);
			},
		],
		[
			"a binding that is not an object",
			(options) => {
				options["scopeBindings"] = new Map([["acme", null]]);
			},
		],
		[
			"an empty tenant id",
			(options) => {
				options["scopeBindings"] = new Map([["acme", { tenantId: "", authorityProfileId: "p" }]]);
			},
		],
		[
			"a non-printable authority profile",
			(options) => {
				options["scopeBindings"] = new Map([
					["acme", { tenantId: "t", authorityProfileId: "a\nb" }],
				]);
			},
		],
		[
			"resources that are not an object",
			(options) => {
				options["resources"] = [];
			},
		],
		[
			"no resources",
			(options) => {
				options["resources"] = {};
			},
		],
		[
			"a resource type outside the grammar",
			(options) => {
				options["resources"] = { Project: RESOURCES.project };
			},
		],
		[
			"a resource that is not an object",
			(options) => {
				options["resources"] = { project: null };
			},
		],
		["a prefix outside the identifier grammar", resource({ sharingTablePrefix: "bad-prefix" })],
		["a prefix too long for its tables", resource({ sharingTablePrefix: "p".repeat(55) })],
		["an ownership role outside the grammar", resource({ ownershipRole: "1owner" })],
		["member roles that are not an object", resource({ memberRoles: "editor" })],
		["a custom policy role", resource({ memberRoles: { editor: "custom:editor" } })],
		["a custom stored label", resource({ memberRoles: { "custom:auditor": "project_viewer" } })],
		[
			"a rolebook.custom policy role",
			resource({ memberRoles: { editor: "rolebook.custom.editor" } }),
		],
		["a rolebook.custom ownership role", resource({ ownershipRole: "rolebook.custom.owner" })],
		["a hierarchy control that is not an object", resource({ hierarchyControl: "control" })],
		[
			"a hierarchy control prefix outside the grammar",
			resource({ hierarchyControl: { prefix: "bad-prefix" } }),
		],
		[
			"a hierarchy control prefix too long for its tables",
			resource({ hierarchyControl: { prefix: "c".repeat(45) } }),
		],
		[
			"a hierarchy control schema outside the grammar",
			resource({ hierarchyControl: { schema: "bad schema" } }),
		],
		["an empty stored role", resource({ memberRoles: { "": "project_editor" } })],
		[
			"an attribute name outside the grammar",
			resource({ attributeColumns: { "bad name": "title" } }),
		],
		[
			"an attribute column outside the grammar",
			resource({ attributeColumns: { title: "ti tle" } }),
		],
		["an empty table", resource({ table: [] })],
		["a table of the wrong type", resource({ table: 7 })],
		["a table with too many parts", resource({ table: "a.b.c.d" })],
		["a tenant column that is not a string", resource({ tenantColumn: 5 })],
		["a column longer than 63 characters", resource({ idColumn: "c".repeat(64) })],
		["a missing identity projection", (options) => delete options["identityProjection"]],
		[
			"no group subject types",
			(options) => {
				options["identityProjection"] = { table: "p", groupSubjectTypes: [] };
			},
		],
		[
			"repeated group subject types",
			(options) => {
				options["identityProjection"] = { table: "p", groupSubjectTypes: ["team", "team"] };
			},
		],
		[
			"subject types that are not an array",
			(options) => {
				options["subjectTypes"] = "user";
			},
		],
		[
			"a policy prefix too long for its tables",
			(options) => {
				options["policyStoreTablePrefix"] = "x".repeat(50);
			},
		],
	];
	for (const [name, edit] of invalid)
		test(`${name} is refused`, () => {
			const candidate = valid();
			edit(candidate);
			expect(() => createPostgresSharingAuthorityProvider(candidate as never)).toThrow(TypeError);
			expect(() => createSqliteSharingAuthorityProvider(candidate as never)).toThrow(TypeError);
		});

	test("non-object options are refused", () => {
		expect(() => createPostgresSharingAuthorityProvider(null as never)).toThrow(TypeError);
		expect(() => createSqliteSharingAuthorityProvider(undefined as never)).toThrow(TypeError);
	});

	test("the hierarchy control schema: PostgreSQL defaults it from the table, SQLite reads main", async () => {
		const sqlOf = async (engine: Engine, patch: Record<string, unknown>) => {
			const recorded: Recorded = { statements: [], transactions: [] };
			const candidate = valid();
			resource(patch)(candidate);
			candidate["executor"] = scripted(baseScript(engine), recorded);
			const built =
				engine === "postgres"
					? createPostgresSharingAuthorityProvider(candidate as never)
					: createSqliteSharingAuthorityProvider(candidate as never);
			expect((await built.load(loadInput("acme", ALICE, P1))).kind).toBe("complete");
			return recorded.statements.find((statement) => kindOf(statement.sql) === "enrollment")?.sql;
		};
		expect(await sqlOf("postgres", { table: "app.project" })).toContain(
			'"app"."rolebook_control_hierarchy_admission"',
		);
		expect(await sqlOf("postgres", { table: "db.app.project" })).toContain(
			'"app"."rolebook_control_tenant_writer_barrier"',
		);
		const explicit = await sqlOf("postgres", {
			table: "project",
			hierarchyControl: { schema: "control", prefix: "acme_control" },
		});
		expect(explicit).toContain('"control"."acme_control_tenant_writer_barrier"');
		expect(explicit).toContain('"control"."acme_control_hierarchy_admission"');
		expect(explicit).toContain('"control"."acme_control_group_graph"');
		expect(await sqlOf("sqlite", { table: "project" })).toContain(
			'"main"."rolebook_control_hierarchy_admission"',
		);
		expect(
			await sqlOf("sqlite", {
				table: "project",
				hierarchyControl: { schema: "main", prefix: "ctl" },
			}),
		).toMatch(/"main"\."ctl_tenant_writer_barrier".*"main"\."ctl_group_graph"/);
		const build = (engine: Engine, patch: Record<string, unknown>) => () => {
			const candidate = valid();
			resource(patch)(candidate);
			return engine === "postgres"
				? createPostgresSharingAuthorityProvider(candidate as never)
				: createSqliteSharingAuthorityProvider(candidate as never);
		};
		// PostgreSQL never consults the search_path for the control tables.
		expect(build("postgres", { table: "project" })).toThrow(TypeError);
		expect(build("postgres", { table: ["project"] })).toThrow(TypeError);
		expect(build("sqlite", { table: "project", hierarchyControl: { schema: "aux" } })).toThrow(
			TypeError,
		);
		expect(build("sqlite", { table: "project", hierarchyControl: { prefix: "Control" } })).toThrow(
			TypeError,
		);
	});

	test("SQLite reads only the main schema and lowercase Sharing prefixes", () => {
		const build = (patch: Record<string, unknown>) => () => {
			const candidate = valid();
			resource(patch)(candidate);
			return createSqliteSharingAuthorityProvider(candidate as never);
		};
		expect(build({ table: "aux.project" })).toThrow(TypeError);
		expect(build({ table: "main.aux.project" })).toThrow(TypeError);
		expect(build({ sharingTablePrefix: "Project" })).toThrow(TypeError);
		expect(build({ table: ["main", "project"] })).not.toThrow();
		expect(() =>
			createPostgresSharingAuthorityProvider(
				Object.assign(valid(), {
					resources: {
						project: {
							...RESOURCES.project,
							table: "db.app.project",
							sharingTablePrefix: "Project",
						},
					},
				}) as never,
			),
		).not.toThrow();
	});

	test("the provider and its configuration are copies, frozen at construction", async () => {
		for (const engine of ["postgres", "sqlite"] as const) {
			const script = baseScript(engine);
			const recorded: Recorded = { statements: [], transactions: [] };
			const bindings = new Map([
				["acme", { tenantId: "tenant-acme", authorityProfileId: "profile/v1" }],
			]);
			const memberRoles: Record<string, string> = { editor: "project_editor" };
			const config = {
				executor: scripted(script, recorded),
				scopeBindings: bindings,
				resources: { project: { ...RESOURCES.project, memberRoles } },
				identityProjection: { table: "identity_projection" },
			};
			const built =
				engine === "postgres"
					? createPostgresSharingAuthorityProvider(config as never)
					: createSqliteSharingAuthorityProvider(config as never);
			expect(Object.isFrozen(built)).toBe(true);
			bindings.delete("acme");
			bindings.set("initech", { tenantId: "tenant-initech", authorityProfileId: "p" });
			(bindings.get("initech") as { tenantId: string }).tenantId = "changed";
			memberRoles["viewer"] = "project_viewer";
			script.members = [member(engine, "user", "alice", "viewer")];
			expect((await built.load(loadInput("acme", ALICE, P1))).kind).toBe("unavailable");
			script.members = [];
			const document = decode(await built.load(loadInput("acme", ALICE, P1)));
			expect(document?.["authorityProfileId"]).toBe("profile/v1");
			expect(recorded.statements.at(-1)?.values[1]).toBe("tenant-acme");
			expect((await built.load(loadInput("initech", ALICE, P1))).kind).toBe("unavailable");
		}
	});
});

describe("strict P1 encoder", () => {
	test("encodes the P1 subset exactly", () => {
		const shared = { a: 1 };
		const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, { k: "v" });
		const value = {
			s: 'quote " \u0001 \u{1F600}',
			t: true,
			f: false,
			n: null,
			i: -9007199254740991,
			list: [shared, shared, []],
			nullPrototype,
		};
		const bytes = encodeP1(value);
		const parsed = parseP1(bytes, DOCUMENT_LIMITS);
		expect(parsed.ok).toBe(true);
		expect(new TextDecoder().decode(bytes)).toBe(JSON.stringify(value));
	});

	const cyclic: Record<string, unknown> = {};
	cyclic["self"] = cyclic;
	class Sub extends Array {}
	const accessorEntry: unknown[] = [];
	Object.defineProperty(accessorEntry, 0, { get: () => 1, enumerable: true });
	const accessorMember = {};
	Object.defineProperty(accessorMember, "a", { get: () => 1, enumerable: true });
	const refused: [string, unknown][] = [
		["undefined", undefined],
		["a function", () => 1],
		["a fraction", 1.5],
		["an unsafe integer", 2 ** 53],
		["negative zero", -0],
		["NaN", Number.NaN],
		["a bigint", 1n],
		["a symbol", Symbol("s")],
		["a lone high surrogate", "\uD800x"],
		["a lone low surrogate", "x\uDC00"],
		["a lone surrogate key", { "\uDC00": 1 }],
		["a cycle", cyclic],
		["a symbol key", { [Symbol("k")]: 1 }],
		["an array subclass", Sub.from([1])],
		["a sparse array", new Array<number>(2)],
		["an accessor entry", accessorEntry],
		["a date", new Date(0)],
		["an accessor member", accessorMember],
		["a nested refusal", { a: [{ b: 0.5 }] }],
	];
	for (const [name, value] of refused)
		test(`refuses ${name}`, () => {
			expect(() => encodeP1(value)).toThrow(TypeError);
		});
});
