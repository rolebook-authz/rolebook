import { describe, expect, test } from "bun:test";
import * as rolebook from "@rolebook/core";
import { parseStrictDocument } from "../src/json-file.js";
import { MAX_MATRIX_CELLS, validateSnapshot } from "../src/matrix.js";
import {
	checkTestSuite,
	type PreparedSuite,
	prepareTestSuite,
	runSuite,
	type SuiteReport,
} from "../src/test-suite.js";
import { run } from "./harness.js";
import { project } from "./temp.js";

type Row = Record<string, unknown>;

const CELL = {
	effect: "none",
	hasConditions: false,
	hasFieldRestrictions: false,
	allowFields: [],
	denyFields: [],
};

const names = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(5, "0")}`);

/** An object with own data properties for every entry, as the strict reader builds one. */
function own(entries: readonly (readonly [string, unknown])[]): Row {
	const target: Row = {};
	for (const [key, value] of entries) {
		Object.defineProperty(target, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}
	return target;
}

function snapshot(
	roles: readonly string[],
	permissions: readonly string[],
	cells: unknown = own(
		roles.map((role) => [role, own(permissions.map((permission) => [permission, CELL]))]),
	),
): Row {
	return {
		format: "rolebook-role-matrix",
		version: 1,
		roles: roles.map((role) => ({ role, scope: "p" })),
		permissions,
		cells,
	};
}

const validate = (root: Row) => validateSnapshot(root, "1", "snapshot.json");

function refusal(root: Row): unknown {
	try {
		validate(root);
	} catch (error) {
		return error;
	}
	return "accepted";
}

const CELLS_REFUSED = expect.objectContaining({
	code: "SNAPSHOT_INVALID",
	exitCode: 2,
	message:
		"snapshot.json is not a role matrix snapshot: cells must hold one valid cell for every role and permission",
});

/** Runs `work` with every element `Array.prototype.includes` may compare counted against a budget. */
function withIncludesBudget(budget: number, work: () => void): void {
	const original = Array.prototype.includes;
	let compared = 0;
	const counted = function (this: unknown[], ...args: [unknown, number?]): boolean {
		compared += this.length;
		if (compared > budget) throw new Error(`more than ${budget} elements were scanned`);
		return original.apply(this, args);
	};
	Object.defineProperty(Array.prototype, "includes", {
		value: counted,
		writable: true,
		enumerable: false,
		configurable: true,
	});
	try {
		work();
	} finally {
		Object.defineProperty(Array.prototype, "includes", {
			value: original,
			writable: true,
			enumerable: false,
			configurable: true,
		});
	}
}

describe("matrix snapshot validation", () => {
	test("one role with 12,000 permissions is checked in linear work", async () => {
		const permissions = names("p:", 12_000);
		const text = JSON.stringify(snapshot(["r"], permissions));
		const { root, versionToken } = parseStrictDocument(new TextEncoder().encode(text));

		// Count each element read from the permission list, and each probe of the row. A scan of the
		// list for every key would read about 72 million elements, so stop at the budget.
		const budget = 8 * permissions.length;
		let reads = 0;
		const probes = { ownKeys: 0, descriptors: 0, gets: 0 };
		const list = new Proxy(root.permissions as string[], {
			get(target, key, receiver) {
				reads += 1;
				if (reads > budget) throw new Error(`more than ${budget} permission reads`);
				return Reflect.get(target, key, receiver);
			},
		});
		const row = new Proxy((root.cells as Row).r as Row, {
			ownKeys(target) {
				probes.ownKeys += 1;
				return Reflect.ownKeys(target);
			},
			getOwnPropertyDescriptor(target, key) {
				probes.descriptors += 1;
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
			get(target, key, receiver) {
				probes.gets += 1;
				return Reflect.get(target, key, receiver);
			},
		});
		validateSnapshot({ ...root, permissions: list, cells: { r: row } }, versionToken, "s.json");
		expect(reads).toBeLessThanOrEqual(budget);
		expect(probes.ownKeys).toBe(1);
		expect(probes.gets).toBe(permissions.length);
		// One to list the keys, one to check each expected name.
		expect(probes.descriptors).toBeLessThanOrEqual(2 * permissions.length);

		// The file is within every limit, so the command reads it and reports the drift.
		const dir = project({
			"snapshot.json": text,
			"policy.json": {
				version: "1",
				resources: { p: { actions: ["read"] } },
				roles: { r: { scope: "p", rules: [] } },
			},
		});
		const result = await run(
			["test", "matrix", "policy.json", "--snapshot", "snapshot.json", "--json"],
			{ cwd: dir },
		);
		expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 1, stderr: "" });
		expect(JSON.parse(result.stdout).removedPermissions).toHaveLength(12_000);
	});

	test("9,000 roles with one permission are checked in linear work", () => {
		const root = snapshot(names("r", 9_000), ["p:read"]);
		// Each role entry and each cell has a small fixed set of keys and effects.
		withIncludesBudget(50 * 9_000, () => validate(root));
	});

	test("cells and rows may list their keys in any order", () => {
		const roles = names("r", 7);
		const permissions = names("p:", 11);
		const row = own([...permissions].reverse().map((name) => [name, CELL]));
		const rotated = own(
			[...permissions.slice(4), ...permissions.slice(0, 4)].map((n) => [n, CELL]),
		);
		const cells = own(
			[...roles].reverse().map((role, index) => [role, index % 2 === 0 ? row : rotated]),
		);
		const root = snapshot(roles, permissions, cells);
		expect(validate(root)).toBe(root as never);
	});

	test("a missing name and an extra one are refused at the right number of keys", () => {
		const roles = ["a", "b"];
		const permissions = ["p:read", "p:update"];
		const row = own(permissions.map((name) => [name, CELL]));
		const swapped = own([
			["p:read", CELL],
			["p:write", CELL],
		]);
		for (const cells of [
			own([
				["a", row],
				["c", row],
			]),
			own([
				["a", row],
				["b", swapped],
			]),
			own([
				["a", row],
				["b", own([["p:read", CELL]])],
			]),
			own([
				["a", row],
				["b", own([...Object.entries(row), ["p:write", CELL]])],
			]),
			own([["a", row]]),
			own([
				["a", row],
				["b", row],
				["c", row],
			]),
		]) {
			expect(refusal(snapshot(roles, permissions, cells))).toEqual(CELLS_REFUSED);
		}
	});

	test("names must be sorted and unique before any cell is read", () => {
		const unread = () =>
			new Proxy(
				{},
				{
					ownKeys: () => {
						throw new Error("cells were read");
					},
					getOwnPropertyDescriptor: () => {
						throw new Error("cells were read");
					},
				},
			);
		for (const list of [
			["a", "a"],
			["b", "a"],
		]) {
			expect(refusal(snapshot(list, ["p:read"], unread()))).toMatchObject({
				code: "SNAPSHOT_INVALID",
				message: expect.stringContaining("sorted by role, each once"),
			});
			expect(refusal(snapshot(["a"], list, unread()))).toMatchObject({
				code: "SNAPSHOT_INVALID",
				message: expect.stringContaining("permissions must be strings, sorted, each once"),
			});
		}
	});

	test("inherited and hidden properties never stand in for a cell or a row", () => {
		const inherited = "inheritedSnapshotName";
		const good = own([["p:read", CELL]]);
		const hidden = (key: string, value: unknown, extra: unknown) =>
			Object.defineProperty(own([["extra", extra]]), key, { value, enumerable: false });
		Object.defineProperty(Object.prototype, inherited, {
			value: CELL,
			enumerable: false,
			configurable: true,
		});
		try {
			for (const name of [inherited, "constructor", "toString", "__proto__"]) {
				expect(refusal(snapshot(["a"], [name], own([["a", own([["extra", CELL]])]])))).toEqual(
					CELLS_REFUSED,
				);
				expect(refusal(snapshot([name], ["p:read"], own([["extra", good]])))).toEqual(
					CELLS_REFUSED,
				);
			}
		} finally {
			Reflect.deleteProperty(Object.prototype, inherited);
		}
		expect(
			refusal(snapshot(["a"], ["p:read"], own([["a", hidden("p:read", CELL, CELL)]]))),
		).toEqual(CELLS_REFUSED);
		expect(refusal(snapshot(["a"], ["p:read"], hidden("a", good, good)))).toEqual(CELLS_REFUSED);
	});

	test("__proto__ is only a name: accepted where it is listed, refused where it is not", () => {
		const parse = (root: Row) =>
			parseStrictDocument(new TextEncoder().encode(JSON.stringify(root))).root;
		const listed = parse(snapshot(["__proto__"], ["__proto__"]));
		expect(validate(listed)).toBe(listed as never);
		const inRow = parse(snapshot(["a"], ["p:read"], own([["a", own([["__proto__", CELL]])]])));
		expect(refusal(inRow)).toEqual(CELLS_REFUSED);
		const inCells = parse(
			snapshot(["a"], ["p:read"], own([["__proto__", own([["p:read", CELL]])]])),
		);
		expect(refusal(inCells)).toEqual(CELLS_REFUSED);
	});

	test("every cell is checked, the last one of a wide row included", () => {
		const permissions = names("p:", 500);
		for (const at of [0, 250, 499]) {
			for (const bad of [
				null,
				[],
				{ ...CELL, effect: "maybe" },
				{ ...CELL, extra: 1 },
				{ ...CELL, hasConditions: 0 },
				{ ...CELL, allowFields: ["b", "a"] },
				{ ...CELL, denyFields: ["a", "a"] },
			]) {
				const row = own(permissions.map((name, index) => [name, index === at ? bad : CELL]));
				expect(refusal(snapshot(["a"], permissions, own([["a", row]])))).toEqual(CELLS_REFUSED);
			}
		}
	});

	test("exactly 16,384 cells are accepted, and one more is refused", () => {
		const most = snapshot(["a"], names("p:", MAX_MATRIX_CELLS));
		expect(validate(most)).toBe(most as never);
		expect(refusal(snapshot(["a"], names("p:", MAX_MATRIX_CELLS + 1)))).toMatchObject({
			code: "SNAPSHOT_INVALID",
			message: expect.stringContaining("1 roles × 16385 permissions is more than 16,384 cells"),
		});
		for (const empty of [snapshot([], []), snapshot(["a"], []), snapshot([], ["p:read"])]) {
			expect(validate(empty)).toBe(empty as never);
		}
	});
});

const CANDIDATES = 256;
const ASSIGNMENTS = 128;
const POLICY = {
	version: "1",
	resources: { book: { actions: ["read"] } },
	roles: {
		reader: { scope: "book", rules: [{ effect: "allow", permission: "book:read" }] },
		blocked: { scope: "book", rules: [{ effect: "deny", permission: "book:read" }] },
	},
};
const DENY_ALL = { ...POLICY, roles: { ...POLICY.roles, reader: POLICY.roles.blocked } };

const user = (id: string) => ({ type: "user", id });
const candidateIds = names("c", CANDIDATES);

function listCase(id: string, extra: Row = {}): Row {
	return {
		id,
		policyId: "open",
		binding: {
			subject: user("alice"),
			assignments: candidateIds.slice(0, ASSIGNMENTS).map((book) => ({
				subject: user("alice"),
				role: "reader",
				scope: { resource: { type: "book", id: book }, appliesTo: "self" },
			})),
		},
		permission: "book:read",
		// Listed in reverse, so a sorted report is the suite's doing.
		candidates: [...candidateIds].reverse().map((book) => ({
			id: book,
			resource: { ref: { type: "book", id: book }, ancestors: [] },
		})),
		expect: { allowedIds: candidateIds.slice(0, ASSIGNMENTS).reverse() },
		...extra,
	};
}

function prepared(listCases: readonly Row[], cases: readonly Row[] = []): PreparedSuite {
	const root = {
		format: "rolebook-test-suite",
		version: 1,
		suiteId: "scale",
		policies: [
			{ id: "open", policy: POLICY },
			{ id: "closed", policy: DENY_ALL },
		],
		cases,
		listCases,
	};
	return prepareTestSuite(rolebook, checkTestSuite(root, "1", false), undefined);
}

type Authorizer = ReturnType<typeof rolebook.createAuthorizer>;
type Point = "create" | "bind" | "check";
interface Call {
	readonly point: Point;
	/** How many calls of this kind came before, from 1. */
	readonly count: number;
	readonly report: () => void;
}

/** The real Core with every authorizer call counted, and an optional fault injected into one. */
function instrumented(intercept: (call: Call) => unknown = () => undefined) {
	const counts = { create: 0, bind: 0, check: 0 };
	const policies: unknown[] = [];
	const bindings: unknown[] = [];
	const requests: rolebook.CheckRequest[] = [];
	const core = {
		...rolebook,
		createAuthorizer: (policy: rolebook.RolebookPolicy, options: rolebook.AuthorizerOptions) => {
			const at = (point: Point) => {
				counts[point] += 1;
				return intercept({
					point,
					count: counts[point],
					report: () => options.onInternalError?.(new Error("fault"), { permission: "book:read" }),
				});
			};
			policies.push(policy);
			at("create");
			const real = rolebook.createAuthorizer(policy, options) as Authorizer;
			return {
				bind: (input: rolebook.BindInput) => {
					bindings.push(input);
					at("bind");
					const bound = real.bind(input);
					return {
						check: (request: rolebook.CheckRequest) => {
							requests.push(request);
							return at("check") ?? bound.check(request);
						},
					};
				},
			};
		},
	} as unknown as typeof rolebook;
	return { core, counts, policies, bindings, requests };
}

function failureOf(work: () => SuiteReport): unknown {
	try {
		work();
	} catch (error) {
		return error;
	}
	return "finished";
}

describe("list case authorizers", () => {
	test("256 candidates with 128 assignments share one authorizer and one binding", () => {
		const suite = prepared([listCase("wide")]);
		const { core, counts, requests } = instrumented();
		const report = runSuite(core, suite);
		expect(counts).toEqual({ create: 1, bind: 1, check: CANDIDATES });
		// The exact report, built here independently of the runner.
		const allowedIds = candidateIds.slice(0, ASSIGNMENTS);
		expect(JSON.stringify(report)).toBe(
			JSON.stringify({
				format: "rolebook-test-report",
				version: 1,
				suiteFormat: "rolebook-test-suite",
				suiteId: "scale",
				status: "passed",
				counts: { total: 1, passed: 1, failed: 0 },
				cases: [
					{
						id: "wide",
						kind: "list",
						status: "passed",
						expected: { allowedIds },
						actual: { allowedIds },
					},
				],
			}),
		);
		expect(JSON.stringify(runSuite(rolebook, suite))).toBe(JSON.stringify(report));

		// Every candidate gets its own request, with plain own properties, in the order listed.
		expect(new Set(requests).size).toBe(CANDIDATES);
		expect(requests.map((request) => request.resource.ref.id)).toEqual([...candidateIds].reverse());
		for (const request of requests) {
			expect(Object.getOwnPropertyDescriptors(request)).toEqual({
				permission: {
					value: "book:read",
					writable: true,
					enumerable: true,
					configurable: true,
				},
				resource: {
					value: request.resource,
					writable: true,
					enumerable: true,
					configurable: true,
				},
			});
		}
	});

	test("the same resource listed twice is decided twice", () => {
		const resource = { ref: { type: "book", id: candidateIds[0] }, ancestors: [] };
		const { core, counts } = instrumented();
		const report = runSuite(
			core,
			prepared([
				listCase("twice", {
					candidates: [
						{ id: "one", resource },
						{ id: "two", resource },
					],
					expect: { allowedIds: ["one", "two"] },
				}),
			]),
		);
		expect(report.status).toBe("passed");
		expect(counts).toEqual({ create: 1, bind: 1, check: 2 });
	});

	test("each case binds its own policy and subject, even when nothing differs", () => {
		const first = listCase("first");
		const bob = {
			subject: user("bob"),
			assignments: [
				{
					subject: user("bob"),
					role: "reader",
					scope: { resource: { type: "book", id: "c00200" }, appliesTo: "self" },
				},
			],
		};
		const suite = prepared(
			[
				first,
				listCase("same"),
				listCase("closed", { policyId: "closed", expect: { allowedIds: [] } }),
				listCase("bob", { binding: bob, expect: { allowedIds: ["c00200"] } }),
			],
			[
				{
					id: "decision",
					policyId: "open",
					binding: first.binding,
					resource: { ref: { type: "book", id: "c00000" }, ancestors: [] },
					request: { permission: "book:read" },
					expect: { allowed: true },
				},
			],
		);
		const { core, counts, policies, bindings } = instrumented();
		const report = runSuite(core, suite);
		expect(report.status).toBe("passed");
		expect(counts).toEqual({ create: 5, bind: 5, check: 4 * CANDIDATES + 1 });
		expect(policies).toEqual(
			suite.cases.map((entry) => suite.policies.get(entry.policyId) as rolebook.RolebookPolicy),
		);
		suite.cases.forEach((entry, index) => expect(bindings[index]).toBe(entry.binding));
	});

	const internal = (id: string) =>
		expect.objectContaining({
			code: "CORE_INTERNAL",
			exitCode: 2,
			message: `${id}: Core reported an internal error; no result is trusted`,
		});
	const boom = () => {
		throw new Error("boom");
	};
	// The runner takes candidates as listed, from c00255 down.
	for (const [label, point, count, fault, id, checks] of [
		["a report while creating", "create", 1, "report", "faulty/c00255", 0],
		["a throw while creating", "create", 1, "throw", "faulty/c00255", 0],
		["a report while binding", "bind", 1, "report", "faulty/c00255", 0],
		["a throw while binding", "bind", 1, "throw", "faulty/c00255", 0],
		["a report on the first check", "check", 1, "report", "faulty/c00255", 1],
		["a report in the middle", "check", 101, "report", "faulty/c00155", 101],
		["a throw in the middle", "check", 101, "throw", "faulty/c00155", 101],
		["a malformed pair in the middle", "check", 101, "malformed", "faulty/c00155", 101],
		["a report on the last check", "check", 256, "report", "faulty/c00000", 256],
	] as const) {
		test(`${label} ends the run at that candidate`, () => {
			const { core, counts } = instrumented((call) => {
				if (call.point !== point || call.count !== count) return undefined;
				if (fault === "throw") return boom();
				if (fault === "malformed") return { allowed: true, code: "NOT_GRANTED" };
				call.report();
				return undefined;
			});
			const suite = prepared([listCase("faulty"), listCase("never")]);
			expect(failureOf(() => runSuite(core, suite))).toEqual(internal(id));
			expect(counts.check).toBe(checks);
			expect(counts.create).toBe(1);
		});
	}

	test("a structural answer ends the run at the candidate that got it", () => {
		const structural = (id: string, code: string) =>
			expect.objectContaining({
				code: "STRUCTURAL_ERROR",
				exitCode: 2,
				message: `${id}: Core refused the input as ${code}; fix the case, or expect that code`,
			});
		// A role the policy does not have is refused on the first candidate.
		const ghost = structuredClone(listCase("ghost")) as {
			binding: { assignments: { role: string }[] };
		};
		(ghost.binding.assignments[0] as { role: string }).role = "ghost";
		expect(failureOf(() => runSuite(rolebook, prepared([ghost as unknown as Row])))).toEqual(
			structural("ghost/c00255", "UNKNOWN_ROLE"),
		);
		// A candidate of a type the permission is not for is refused where it stands.
		const mixed = listCase("mixed") as { candidates: Row[] };
		mixed.candidates[100] = {
			id: "odd",
			resource: { ref: { type: "shelf", id: "s1" }, ancestors: [] },
		};
		mixed.candidates = mixed.candidates.filter((entry) => entry.id !== "c00155");
		const { core, counts } = instrumented();
		const suite = prepared([
			{ ...mixed, expect: { allowedIds: candidateIds.slice(0, ASSIGNMENTS) } } as unknown as Row,
		]);
		const error = failureOf(() => runSuite(core, suite)) as { code: string; message: string };
		expect(error.code).toBe("STRUCTURAL_ERROR");
		expect(error.message).toStartWith("mixed/odd: ");
		expect(counts).toEqual({ create: 1, bind: 1, check: 101 });
	});
});
