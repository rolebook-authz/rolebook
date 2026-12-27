import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	constants,
	existsSync,
	readFileSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as rolebook from "@rolebook/core";
import { definePolicy, diffPolicies } from "@rolebook/core";
// Development cross-check only: the Sharing test kit is not a dependency of the published CLI.
import {
	evaluatePreflightedSuite,
	parseBoundedJsonNumberToken,
	parseFixtureSuiteBytes,
	preflightFixtureSuite,
} from "../../sharing-testkit/src/core-decision-fixtures.js";
import { runTest, TEST_HELP } from "../src/commands/test.js";
import { loadCore } from "../src/core.js";
import { CliError } from "../src/io.js";
import {
	MAX_FILE_BYTES,
	numberToken,
	openFlags,
	parseStrictDocument,
	readBoundedFile,
	sameFile,
} from "../src/json-file.js";
import {
	buildMatrix,
	diffMatrices,
	effectiveRules,
	isUniversalDenyFieldPattern,
	type RolePermissionMatrix,
} from "../src/matrix.js";
import { loadPolicy } from "../src/policy-file.js";
import { prepareCoreFixtures, runSuite } from "../src/test-suite.js";
import { run } from "./harness.js";
import { project } from "./temp.js";

const REPO = join(import.meta.dir, "..", "..", "..");
const CORE_SUITE = join(REPO, "packages/sharing-testkit/fixtures/core-decision-suite-v1.json");

const user = (id: string) => ({ type: "user", id });
const book = (id: string) => ({ type: "book", id });

const LIBRARY = {
	version: "2.0.0",
	resources: {
		library: { actions: ["read"] },
		book: { parent: "library", actions: ["read", "update"] },
	},
	roles: {
		reader: { scope: "book", rules: [{ effect: "allow", permission: "book:read" }] },
		editor: {
			scope: "book",
			inherits: ["reader"],
			rules: [{ effect: "allow", permission: "book:update" }],
		},
		blocked: { scope: "book", rules: [{ effect: "deny", permission: "book:read" }] },
	},
};

function assignment(role: string, id: string, who = "alice") {
	return { subject: user(who), role, scope: { resource: book(id), appliesTo: "self" } };
}

function bookResource(id: string) {
	return { ref: book(id), ancestors: [{ type: "library", id: "main" }] };
}

function suite(extra: Record<string, unknown>) {
	return { format: "rolebook-test-suite", version: 1, suiteId: "library", ...extra };
}

const EDITOR_BINDING = { subject: user("alice"), assignments: [assignment("editor", "b1")] };

/** A passing decision case against the single registered policy. */
const READ_CASE = {
	id: "editor-reads",
	bindingRef: "alice",
	resourceRef: "b1",
	request: { permission: "book:read" },
	expect: { allowed: true, code: "ALLOWED", matchedRole: "reader" },
};

const BASE = {
	policies: [{ id: "library", policy: LIBRARY }],
	resources: { b1: bookResource("b1") },
	bindings: { alice: EDITOR_BINDING },
};

async function runIn(dir: string, argv: readonly string[]) {
	return run(argv, { cwd: dir });
}

function failure(code: string) {
	return expect.objectContaining({ code });
}

describe("rolebook test grammar", () => {
	test("help is printed only in its four exact forms", async () => {
		for (const argv of [
			["test", "--help"],
			["test", "-h"],
			["test", "matrix", "--help"],
			["test", "matrix", "-h"],
		]) {
			const result = await run(argv);
			expect({ argv, result }).toEqual({
				argv,
				result: { code: 0, stdout: `${TEST_HELP}\n`, stderr: "" },
			});
		}
		const dir = project({ "suite.json": suite({ ...BASE, cases: [READ_CASE] }) });
		for (const argv of [
			["test", "suite.json", "--help"],
			["test", "suite.json", "-h"],
			["test", "--json", "--help"],
			["test", "matrix", "p.json", "--help"],
		]) {
			const result = await runIn(dir, argv);
			expect({ argv, code: result.code, stdout: result.stdout }).toEqual({
				argv,
				code: 2,
				stdout: "",
			});
		}
		expect((await run(["--help"])).stdout).toContain(
			"  test            Run authorization test cases",
		);
	});

	test("operands and flags are exact in both modes", async () => {
		const dir = project({
			"suite.json": suite({ ...BASE, cases: [READ_CASE] }),
			"p.json": LIBRARY,
		});
		const cases: [readonly string[], string][] = [
			[["test"], "exactly one suite file"],
			[["test", "suite.json", "suite.json"], "exactly one suite file"],
			[["test", "--export", "policy", "suite.json"], "--export needs --policy"],
			[["test", "--snapshot", "s.json", "suite.json"], "Unknown option --snapshot"],
			[["test", "--json", "--json", "suite.json"], "more than once"],
			[["test", "--policy"], "--policy needs a value"],
			[["test", "matrix"], "exactly one policy file"],
			[["test", "matrix", "p.json", "p.json"], "exactly one policy file"],
			[["test", "matrix", "p.json", "--policy", "p.json"], "Unknown option --policy"],
			[["test", "matrix", "p.json", "--snapshot"], "--snapshot needs a value"],
			[["test", "matrix", "--json", "--json", "p.json"], "more than once"],
		];
		for (const [argv, message] of cases) {
			const result = await runIn(dir, argv);
			expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
			expect(result.stderr).toContain(message);
		}
	});

	test("`test -- matrix` runs a suite file named matrix; `test matrix -- file` reads a policy", async () => {
		const dir = project({ matrix: suite({ ...BASE, cases: [READ_CASE] }), "p.json": LIBRARY });
		const suiteRun = await runIn(dir, ["test", "--", "matrix"]);
		expect(suiteRun).toEqual({
			code: 0,
			stdout: "PASS editor-reads\nlibrary: 1 passed, 0 failed\n",
			stderr: "",
		});
		const matrixRun = await runIn(dir, ["test", "matrix", "--", "p.json"]);
		expect(matrixRun.code).toBe(0);
		expect(matrixRun.stdout).toContain("3 roles × 3 permissions, policy 2.0.0");
		// A suite file is data even when it is named like a module.
		const module = project({ "suite.mjs": suite({ ...BASE, cases: [READ_CASE] }) });
		expect((await runIn(module, ["test", "suite.mjs"])).code).toBe(0);
		writeFileSync(join(module, "evil.mjs"), "process.exit(0)");
		const evil = await runIn(module, ["test", "evil.mjs"]);
		expect(evil.code).toBe(2);
		expect(evil.stderr).toContain("is not strict JSON");
	});

	test("an oversized module policy is refused before a worker starts", async () => {
		const dir = project({ "big.mjs": "export default {};\n" });
		truncateSync(join(dir, "big.mjs"), MAX_FILE_BYTES + 1);
		const started = Date.now();
		await expect(loadPolicy("big.mjs", dir)).rejects.toMatchObject({
			code: "POLICY_INVALID",
			message: "big.mjs is larger than 4 MiB",
		});
		expect(Date.now() - started).toBeLessThan(2000);
		const result = await runIn(dir, ["test", "matrix", "big.mjs"]);
		expect(result).toMatchObject({ code: 2, stdout: "" });
	});

	test("a symlinked JSON policy is refused", async () => {
		const dir = project({ "real.json": LIBRARY });
		symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
		await expect(loadPolicy("link.json", dir)).rejects.toMatchObject({
			code: "POLICY_INVALID",
			message: "link.json is a symbolic link; give the file it points to",
		});
		expect((await loadPolicy("real.json", dir)).version).toBe("2.0.0");
	});

	test("a missing @rolebook/core peer is reported, with exit 2", async () => {
		const dir = project({ "suite.json": suite({ ...BASE, cases: [READ_CASE] }) });
		const missing = () =>
			loadCore(() =>
				Promise.reject(
					Object.assign(new Error("Cannot find package '@rolebook/core' imported from x"), {
						code: "ERR_MODULE_NOT_FOUND",
					}),
				),
			);
		const io = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
		const error = await runTest(["suite.json"], io, missing).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(CliError);
		expect(error).toMatchObject({ code: "MISSING_PEER", exitCode: 2 });
	});
});

describe("bounded file reader", () => {
	const labels = { missing: "GONE", invalid: "BAD", noun: "suite file" };

	test("reads regular files and refuses everything else", () => {
		const dir = project({ "ok.json": "{}", "sub/x.json": "{}" });
		expect(new TextDecoder().decode(readBoundedFile("ok.json", dir, labels))).toBe("{}");
		symlinkSync(join(dir, "ok.json"), join(dir, "link.json"));
		execFileSync("mkfifo", [join(dir, "fifo")]);
		writeFileSync(join(dir, "big.json"), "");
		truncateSync(join(dir, "big.json"), MAX_FILE_BYTES + 1);
		writeFileSync(join(dir, "locked.json"), "{}");
		chmodSync(join(dir, "locked.json"), 0o000);
		const refusals: [string, string, string][] = [
			["", "BAD", '"" is not a file path'],
			["a\0b", "BAD", "is not a file path"],
			["sub/", "BAD", "is not a file path"],
			["sub\\", "BAD", "is not a file path"],
			["missing.json", "GONE", "No suite file at missing.json"],
			["ok.json/x", "GONE", "No suite file at ok.json/x"],
			["link.json", "BAD", "link.json is a symbolic link"],
			["sub", "GONE", "sub is not a file"],
			["fifo", "GONE", "fifo is not a file"],
			["big.json", "BAD", "big.json is larger than 4 MiB"],
		];
		if (process.getuid?.() !== 0)
			refusals.push(["locked.json", "BAD", "Could not open locked.json"]);
		for (const [path, code, message] of refusals) {
			let caught: unknown;
			try {
				readBoundedFile(path, dir, labels);
			} catch (error) {
				caught = error;
			}
			expect({ path, caught }).toEqual({
				path,
				caught: expect.objectContaining({ code, message: expect.stringContaining(message) }),
			});
		}
		chmodSync(join(dir, "locked.json"), 0o644);
	});

	test("a file of exactly 4 MiB is read in full", () => {
		const dir = project({});
		const body = `{"a":"${"x".repeat(MAX_FILE_BYTES - 8)}"}`;
		writeFileSync(join(dir, "max.json"), body);
		expect(readBoundedFile("max.json", dir, labels).byteLength).toBe(MAX_FILE_BYTES);
		expect(Object.keys(parseStrictDocument(readBoundedFile("max.json", dir, labels)).root)).toEqual(
			["a"],
		);
	});
});

/** Documents both strict readers must agree on, accepted or refused. */
const JSON_CORPUS: readonly string[] = [
	"{}",
	' \t\r\n{ "a" : [ 1 , 2 , { } , [ ] ] } \n',
	'{"version":1}',
	'{"version":1.0}',
	'{"version":1e0}',
	'{"version":-0}',
	'{"a":-0.0}',
	'{"a":0.5e-3}',
	'{"a":1E+2}',
	'{"a":9007199254740991}',
	'{"a":9007199254740992}',
	'{"a":9007199254740991.5}',
	'{"a":-9007199254740992.5}',
	'{"a":-9007199254740991}',
	'{"a":9.007199254740991e15}',
	'{"a":9.007199254740992e15}',
	'{"a":900719925474099.2e1}',
	'{"a":90071992547409910e-1}',
	'{"a":12345678901234567}',
	'{"a":1e400}',
	'{"a":1e-400}',
	'{"a":0e-400}',
	'{"a":1.5e300}',
	'{"a":1e999999999999}',
	'{"a":01}',
	'{"a":-}',
	'{"a":1.}',
	'{"a":1e}',
	'{"a":1e+}',
	'{"a":.5}',
	'{"a":+1}',
	'{"a":1-2}',
	'{"a":--1}',
	'{"a":true,"b":false,"c":null}',
	'{"a":tru}',
	'{"a":nul}',
	'{"a":fals}',
	'{"a":undefined}',
	'{"a":"\\u0041\\n\\t\\r\\b\\f\\/\\\\\\""}',
	'{"a":"\\ud83d\\ude00"}',
	'{"a":"😀"}',
	'{"a":"\\ud83d"}',
	'{"a":"\\ude00"}',
	'{"a":"\\ud83dx"}',
	'{"a":"\\ud83d\\u0041"}',
	'{"a":"\\ud83d\\uzzzz"}',
	'{"a":"\\u12"}',
	'{"a":"\\u12g4"}',
	'{"a":"\\x"}',
	'{"a":"\\',
	'{"a":"abc',
	'{"a":"a\u0001"}',
	'{"a":1,"a":2}',
	'{"a":1,"\\u0061":2}',
	'{"__proto__":{"polluted":true}}',
	'{"constructor":1,"toString":2}',
	'{"a":1,}',
	'{"a":[1,]}',
	'{"a":[,1]}',
	"{,}",
	'{"a" 1}',
	'{"a":1 "b":2}',
	'{"a":[1 2]}',
	"{1:2}",
	'{"a":1}}',
	'{"a":1} x',
	'{"a":',
	'{"a"',
	"{",
	'{"a":[',
	'{"a":[1',
	"[]",
	"1",
	"",
	"   ",
	`{"a":${"[".repeat(30)}${"]".repeat(30)}}`,
	`{"a":${"[".repeat(31)}${"]".repeat(31)}}`,
	`{"a":${'{"b":'.repeat(31)}1${"}".repeat(31)}}`,
	`{"a":[${Array.from({ length: 99_998 }, () => "0").join(",")}]}`,
	`{"a":[${Array.from({ length: 99_999 }, () => "0").join(",")}]}`,
	`{"a":"\u{d800}"}`,
];

function outcome(read: () => unknown): unknown {
	try {
		return { ok: read() };
	} catch {
		return "refused";
	}
}

function encode(text: string): Uint8Array {
	// Lone surrogates in the source text stay lone: encode them as WTF-8 so the decoder sees them.
	const bytes: number[] = [];
	for (let index = 0; index < text.length; index += 1) {
		const code = text.codePointAt(index) as number;
		if (code > 0xffff) index += 1;
		bytes.push(...Buffer.from(String.fromCodePoint(code)));
		if (code >= 0xd800 && code <= 0xdfff)
			bytes.splice(-3, 3, 0xed, 0xa0 | ((code >> 6) & 0x1f), 0x80 | (code & 0x3f));
	}
	return new Uint8Array(bytes);
}

describe("strict JSON reader", () => {
	test("matches the Sharing test kit reader on a shared corpus", () => {
		for (const text of JSON_CORPUS) {
			const bytes = encode(text);
			const cli = outcome(() => {
				const { root, versionToken } = parseStrictDocument(bytes);
				return { root, versionToken };
			});
			const kit = outcome(() => {
				const { root, versionRawToken } = parseFixtureSuiteBytes(bytes);
				return { root, versionToken: versionRawToken };
			});
			expect({ text: text.slice(0, 80), cli }).toEqual({ text: text.slice(0, 80), cli: kit });
		}
	});

	test("refuses byte-order marks, malformed UTF-8 and oversized input", () => {
		const refused = (bytes: Uint8Array) => outcome(() => parseStrictDocument(bytes));
		expect(refused(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toBe("refused");
		expect(refused(new Uint8Array([0x7b, 0xff, 0x7d]))).toBe("refused");
		expect(refused(new Uint8Array(MAX_FILE_BYTES + 1))).toBe("refused");
		const parsed = parseStrictDocument(encode('{"__proto__":{"x":1}}')).root;
		expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
		expect(Object.keys(parsed)).toEqual(["__proto__"]);
	});

	test("number tokens match the Sharing test kit outside a document too", () => {
		for (const token of [
			"-",
			"0",
			"00",
			"-0",
			"1",
			"",
			"1.",
			"1e",
			"1e+",
			"9007199254740993",
			"12e-1",
		]) {
			const cli = outcome(() => numberToken(token, 0, token.length));
			const kit = outcome(() => parseBoundedJsonNumberToken(token, 0, token.length).value);
			expect({ token, cli }).toEqual({ token, cli: kit });
		}
	});
});

describe("rolebook-core-fixtures", () => {
	test("the frozen corpus gives the Sharing test kit's results", async () => {
		const bytes = new Uint8Array(readFileSync(CORE_SUITE));
		const kit = evaluatePreflightedSuite(preflightFixtureSuite(parseFixtureSuiteBytes(bytes)), {
			suiteDigest: "0".repeat(64),
			metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
		});
		const result = await run(["test", CORE_SUITE, "--json"]);
		expect(result.code).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report).toMatchObject({
			format: "rolebook-test-report",
			version: 1,
			suiteFormat: "rolebook-core-fixtures",
			suiteId: kit.suiteId,
			status: "passed",
			counts: kit.counts,
		});
		expect(
			report.cases.map(
				(entry: { id: string; status: string; actual: { allowed: boolean; code: string } }) => [
					entry.id,
					entry.status,
					entry.actual.allowed,
					entry.actual.code,
				],
			),
		).toEqual(
			kit.cases.map((entry) => [entry.id, entry.status, entry.actual.allowed, entry.actual.code]),
		);
	});

	const original = JSON.parse(readFileSync(CORE_SUITE, "utf8"));
	const firstCase = original.cases[0];
	const mutations: Record<string, (doc: Record<string, any>) => void> = {
		unchanged: () => {},
		"extra top-level key": (doc) => {
			doc.extra = 1;
		},
		"missing cases": (doc) => {
			delete doc.cases;
		},
		"version 2": (doc) => {
			doc.version = 2;
		},
		"version string": (doc) => {
			doc.version = "1";
		},
		"bad suiteId": (doc) => {
			doc.suiteId = "has space";
		},
		"policies not a list": (doc) => {
			doc.policies = {};
		},
		"no policies": (doc) => {
			doc.policies = [];
		},
		"no cases": (doc) => {
			doc.cases = [];
		},
		"duplicate policy id": (doc) => {
			doc.policies.push(doc.policies[0]);
		},
		"duplicate case id": (doc) => {
			doc.cases.push(doc.cases[0]);
		},
		"bad case id": (doc) => {
			doc.cases[0].id = "x".repeat(65);
		},
		"policy entry extra key": (doc) => {
			doc.policies[0].extra = true;
		},
		"policy not an object": (doc) => {
			doc.policies[0].policy = [];
		},
		"invalid policy": (doc) => {
			doc.policies[0].policy = { resources: {}, roles: {} };
		},
		"unknown policyId": (doc) => {
			doc.cases[0].policyId = "nope";
		},
		"binding not an object": (doc) => {
			doc.cases[0].binding = [];
		},
		"resource missing ancestors": (doc) => {
			delete doc.cases[0].resource.ancestors;
		},
		"resource extra key": (doc) => {
			doc.cases[0].resource.extra = 1;
		},
		"resource attributes not an object": (doc) => {
			doc.cases[0].resource.attributes = 1;
		},
		"resource with attributes": (doc) => {
			doc.cases[0].resource.attributes = { owner: "alice" };
		},
		"resource ref invalid": (doc) => {
			doc.cases[0].resource.ref = { type: "", id: "" };
		},
		"request with resource": (doc) => {
			doc.cases[0].request.resource = {};
		},
		"request with unknown key": (doc) => {
			doc.cases[0].request.extra = 1;
			doc.cases[0].expect = { allowed: false, code: "INVALID_REQUEST" };
		},
		"expect extra key": (doc) => {
			doc.cases[0].expect.matchedRole = "x";
		},
		"expect bad pair": (doc) => {
			doc.cases[0].expect = { allowed: true, code: "NOT_GRANTED" };
		},
		"case extra key": (doc) => {
			doc.cases[0].extra = 1;
		},
		"case not an object": (doc) => {
			doc.cases[0] = [];
		},
	};

	test("accepts and refuses exactly what the Sharing test kit does", async () => {
		const dir = project({});
		for (const [name, mutate] of Object.entries(mutations)) {
			const doc = structuredClone(original);
			doc.cases = [structuredClone(firstCase), ...doc.cases.slice(1, 3)];
			mutate(doc);
			const bytes = encode(JSON.stringify(doc));
			const kit = outcome(() => preflightFixtureSuite(parseFixtureSuiteBytes(bytes)).cases.length);
			const cli = outcome(() => {
				const parsed = parseStrictDocument(bytes);
				return prepareCoreFixtures(rolebook, parsed.root, parsed.versionToken).cases.length;
			});
			expect({ name, cli }).toEqual({ name, cli: kit });
			writeFileSync(join(dir, "suite.json"), JSON.stringify(doc));
			const result = await runIn(dir, ["test", "suite.json"]);
			expect({ name, code: result.code }).toEqual({ name, code: kit === "refused" ? 2 : 0 });
		}
	});

	test("a failing core fixture exits 1, and --policy is refused", async () => {
		const doc = structuredClone(original);
		doc.cases = [
			{ ...structuredClone(firstCase), expect: { allowed: false, code: "NOT_GRANTED" } },
		];
		const dir = project({ "suite.json": doc, "p.json": LIBRARY });
		const failed = await runIn(dir, ["test", "suite.json"]);
		expect(failed.code).toBe(1);
		expect(failed.stdout).toContain(
			`FAIL ${firstCase.id}: expected {"allowed":false,"code":"NOT_GRANTED"}`,
		);
		const refused = await runIn(dir, ["test", "--policy", "p.json", "suite.json"]);
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("drop --policy");
	});
});

describe("rolebook-test-suite", () => {
	async function outcomeOf(
		doc: unknown,
		extra: readonly string[] = [],
		files: Record<string, unknown> = {},
	) {
		const dir = project({ "suite.json": doc as object, ...(files as Record<string, object>) });
		return runIn(dir, ["test", ...extra, "suite.json"]);
	}

	test("refuses malformed suites with exit 2", async () => {
		const bad: [string, unknown][] = [
			["unknown format", { ...suite({ ...BASE, cases: [READ_CASE] }), format: "other" }],
			["unknown top-level key", suite({ ...BASE, cases: [READ_CASE], extra: 1 })],
			["no suiteId", { format: "rolebook-test-suite", version: 1, cases: [READ_CASE] }],
			["version 1.0", "VERSION"],
			["version 2", suite({ ...BASE, cases: [READ_CASE], version: 2 })],
			["bad suiteId", suite({ ...BASE, cases: [READ_CASE], suiteId: "a b" })],
			["no cases", suite({ ...BASE })],
			["empty cases", suite({ ...BASE, cases: [] })],
			["resources not an object", suite({ ...BASE, resources: [], cases: [READ_CASE] })],
			[
				"bad resource name",
				suite({ ...BASE, resources: { "a b": bookResource("b1") }, cases: [READ_CASE] }),
			],
			[
				"bad resource",
				suite({ ...BASE, resources: { b1: { ref: book("b1") } }, cases: [READ_CASE] }),
			],
			[
				"invalid resource",
				suite({ ...BASE, resources: { b1: { ref: {}, ancestors: [] } }, cases: [READ_CASE] }),
			],
			[
				"no policy",
				suite({ resources: BASE.resources, bindings: BASE.bindings, cases: [READ_CASE] }),
			],
			[
				"invalid policy",
				suite({ ...BASE, policies: [{ id: "p", policy: { resources: {} } }], cases: [READ_CASE] }),
			],
			[
				"policy entry extra key",
				suite({ ...BASE, policies: [{ id: "p", policy: LIBRARY, x: 1 }], cases: [READ_CASE] }),
			],
			["unknown case field", suite({ ...BASE, cases: [{ ...READ_CASE, extra: 1 }] })],
			[
				"binding and bindingRef",
				suite({ ...BASE, cases: [{ ...READ_CASE, binding: EDITOR_BINDING }] }),
			],
			["neither binding", suite({ ...BASE, cases: [{ ...READ_CASE, bindingRef: undefined }] })],
			["unknown bindingRef", suite({ ...BASE, cases: [{ ...READ_CASE, bindingRef: "bob" }] })],
			["bindingRef not a string", suite({ ...BASE, cases: [{ ...READ_CASE, bindingRef: 1 }] })],
			[
				"inline binding not an object",
				suite({ ...BASE, cases: [{ ...READ_CASE, bindingRef: undefined, binding: [] }] }),
			],
			[
				"resource and resourceRef",
				suite({ ...BASE, cases: [{ ...READ_CASE, resource: bookResource("b1") }] }),
			],
			["unknown resourceRef", suite({ ...BASE, cases: [{ ...READ_CASE, resourceRef: "b9" }] })],
			[
				"request with an unknown key",
				suite({ ...BASE, cases: [{ ...READ_CASE, request: { permission: "book:read", x: 1 } }] }),
			],
			["request without permission", suite({ ...BASE, cases: [{ ...READ_CASE, request: {} }] })],
			[
				"expect without allowed",
				suite({ ...BASE, cases: [{ ...READ_CASE, expect: { code: "ALLOWED" } }] }),
			],
			[
				"expect unknown key",
				suite({ ...BASE, cases: [{ ...READ_CASE, expect: { allowed: true, x: 1 } }] }),
			],
			[
				"expect bad pair",
				suite({ ...BASE, cases: [{ ...READ_CASE, expect: { allowed: false, code: "ALLOWED" } }] }),
			],
			[
				"matchedRole not a string",
				suite({ ...BASE, cases: [{ ...READ_CASE, expect: { allowed: true, matchedRole: 1 } }] }),
			],
			[
				"matchedRole on a plain denial",
				suite({
					...BASE,
					cases: [
						{
							...READ_CASE,
							expect: { allowed: false, code: "NOT_GRANTED", matchedRole: "reader" },
						},
					],
				}),
			],
			[
				"matchedRole on an unexplained denial",
				suite({
					...BASE,
					cases: [{ ...READ_CASE, expect: { allowed: false, matchedRole: "reader" } }],
				}),
			],
			["unknown policyId", suite({ ...BASE, cases: [{ ...READ_CASE, policyId: "nope" }] })],
		];
		for (const [name, doc] of bad) {
			const dir = project({});
			writeFileSync(
				join(dir, "suite.json"),
				doc === "VERSION"
					? JSON.stringify(suite({ ...BASE, cases: [READ_CASE] })).replace(
							'"version":1',
							'"version":1.0',
						)
					: JSON.stringify(doc),
			);
			const result = await runIn(dir, ["test", "suite.json"]);
			expect({ name, code: result.code, stdout: result.stdout }).toEqual({
				name,
				code: 2,
				stdout: "",
			});
		}
	});

	test("ids are checked for syntax and uniqueness before any policy is defined", async () => {
		const invalidPolicy = { id: "broken", policy: { resources: {}, roles: {} } };
		for (const [name, doc, message] of [
			[
				"duplicate policy",
				suite({ ...BASE, policies: [invalidPolicy, invalidPolicy], cases: [READ_CASE] }),
				"every policy needs a unique id",
			],
			[
				"duplicate case",
				suite({ ...BASE, policies: [invalidPolicy], cases: [READ_CASE, READ_CASE] }),
				"every case needs a unique id",
			],
			[
				"case and list case",
				suite({
					...BASE,
					policies: [invalidPolicy],
					cases: [READ_CASE],
					listCases: [{ id: "editor-reads" }],
				}),
				"every case needs a unique id",
			],
			[
				"bad policy id",
				suite({ ...BASE, policies: [{ ...invalidPolicy, id: "no/slash" }], cases: [READ_CASE] }),
				"every policy needs a unique id",
			],
		] as const) {
			const result = await outcomeOf(doc);
			expect({ name, code: result.code }).toEqual({ name, code: 2 });
			expect(result.stderr).toContain(message);
		}
	});

	test("--policy registers the default policy", async () => {
		const files = { "p.json": LIBRARY };
		const noPolicies = suite({
			resources: BASE.resources,
			bindings: BASE.bindings,
			cases: [READ_CASE],
		});
		expect((await outcomeOf(noPolicies, ["--policy", "p.json"], files)).code).toBe(0);
		const clash = suite({
			...BASE,
			policies: [{ id: "default", policy: LIBRARY }],
			cases: [READ_CASE],
		});
		const refused = await outcomeOf(clash, ["--policy", "p.json"], files);
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain('defines a policy "default"');
		// Two policies: each case must say which.
		const two = suite({ ...BASE, cases: [READ_CASE] });
		const ambiguous = await outcomeOf(two, ["--policy", "p.json"], files);
		expect(ambiguous.code).toBe(2);
		expect(ambiguous.stderr).toContain("policyId is required");
		expect(
			(
				await outcomeOf(
					suite({ ...BASE, cases: [{ ...READ_CASE, policyId: "default" }] }),
					["--policy", "p.json"],
					files,
				)
			).code,
		).toBe(0);
		const exported = project({
			"suite.json": noPolicies,
			"policy.mjs": `export const library = ${JSON.stringify(LIBRARY)};`,
		});
		expect(
			(
				await runIn(exported, [
					"test",
					"--policy",
					"policy.mjs",
					"--export",
					"library",
					"suite.json",
				])
			).code,
		).toBe(0);
	});

	test("matchedRole is the role that declares the deciding rule", async () => {
		const ok = await outcomeOf(suite({ ...BASE, cases: [READ_CASE] }), ["--json"]);
		expect(ok.code).toBe(0);
		expect(JSON.parse(ok.stdout).cases[0].actual).toEqual({
			allowed: true,
			code: "ALLOWED",
			matchedRole: "reader",
		});
		const wrong = await outcomeOf(
			suite({
				...BASE,
				cases: [{ ...READ_CASE, expect: { allowed: true, matchedRole: "editor" } }],
			}),
		);
		expect(wrong.code).toBe(1);
		expect(wrong.stdout).toContain("FAIL editor-reads");
		const denied = {
			id: "blocked",
			binding: {
				subject: user("alice"),
				assignments: [assignment("editor", "b1"), assignment("blocked", "b1")],
			},
			resourceRef: "b1",
			request: { permission: "book:read" },
			expect: { allowed: false, code: "EXPLICIT_DENY", matchedRole: "blocked" },
		};
		const notGranted = {
			id: "not-granted",
			bindingRef: "alice",
			resource: bookResource("b2"),
			request: { permission: "book:read" },
			expect: { allowed: false },
		};
		const field = {
			...READ_CASE,
			id: "field",
			request: { permission: "book:read", field: "title" },
			expect: { allowed: true },
		};
		expect((await outcomeOf(suite({ ...BASE, cases: [denied, notGranted, field] }))).code).toBe(0);
		const wrongCode = await outcomeOf(
			suite({
				...BASE,
				cases: [
					{ ...READ_CASE, expect: { allowed: true, code: "ALLOWED" } },
					{ ...notGranted, expect: { allowed: false, code: "EXPLICIT_DENY" } },
				],
			}),
		);
		expect(wrongCode.code).toBe(1);
		expect(wrongCode.stdout).toContain("library: 1 passed, 1 failed");
	});

	test("a structural Core code exits 2 unless the case expects that code", async () => {
		const invalidSubject = {
			...READ_CASE,
			bindingRef: undefined,
			binding: { subject: 5, assignments: [] },
			expect: { allowed: false },
		};
		const result = await outcomeOf(suite({ ...BASE, cases: [invalidSubject] }));
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("editor-reads: Core refused the input as INVALID_SUBJECT");
		const expected = { ...invalidSubject, expect: { allowed: false, code: "INVALID_SUBJECT" } };
		expect((await outcomeOf(suite({ ...BASE, cases: [expected] }))).code).toBe(0);
		const wrongStructural = { ...invalidSubject, expect: { allowed: false, code: "UNKNOWN_ROLE" } };
		expect((await outcomeOf(suite({ ...BASE, cases: [wrongStructural] }))).code).toBe(2);
		const badRequest = {
			...READ_CASE,
			request: { permission: 7 },
			expect: { allowed: false, code: "INVALID_REQUEST" },
		};
		expect((await outcomeOf(suite({ ...BASE, cases: [badRequest] }))).code).toBe(0);
		const mismatch = {
			...READ_CASE,
			resource: { ref: { type: "library", id: "main" }, ancestors: [] },
			resourceRef: undefined,
			expect: { allowed: false },
		};
		expect((await outcomeOf(suite({ ...BASE, cases: [mismatch] }))).stderr).toContain(
			"RESOURCE_MISMATCH",
		);
	});

	const multiBook = suite({
		policies: [{ id: "library", policy: LIBRARY }],
		resources: { b1: bookResource("b1"), b2: bookResource("b2"), b3: bookResource("b3") },
		bindings: {
			alice: {
				subject: user("alice"),
				assignments: [assignment("reader", "b1"), assignment("editor", "b2")],
			},
			revoked: { subject: user("alice"), assignments: [assignment("reader", "b1")] },
		},
		listCases: [
			{
				id: "alice-reads",
				bindingRef: "alice",
				permission: "book:read",
				candidates: [
					{ id: "b1", resourceRef: "b1" },
					{ id: "b2", resourceRef: "b2" },
					{ id: "b3", resourceRef: "b3" },
				],
				expect: { allowedIds: ["b2", "b1"], deniedIds: ["b3"] },
			},
			{
				id: "after-revocation",
				bindingRef: "revoked",
				permission: "book:read",
				field: "title",
				candidates: [
					{ id: "b1", resourceRef: "b1" },
					{ id: "b2", resource: bookResource("b2") },
				],
				expect: { allowedIds: ["b1"], deniedIds: ["b2"] },
			},
		],
	});

	test("list cases across several books, before and after a revocation", async () => {
		const result = await outcomeOf(multiBook, ["--json"]);
		expect(result.code).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report.cases).toEqual([
			{
				id: "alice-reads",
				kind: "list",
				status: "passed",
				expected: { allowedIds: ["b1", "b2"] },
				actual: { allowedIds: ["b1", "b2"] },
			},
			{
				id: "after-revocation",
				kind: "list",
				status: "passed",
				expected: { allowedIds: ["b1"] },
				actual: { allowedIds: ["b1"] },
			},
		]);
		const stale = structuredClone(multiBook) as any;
		stale.listCases[1].expect = { allowedIds: ["b1", "b2"] };
		const failed = await outcomeOf(stale);
		expect(failed.code).toBe(1);
		expect(failed.stdout).toContain(
			'FAIL after-revocation: expected {"allowedIds":["b1","b2"]}, got {"allowedIds":["b1"]}',
		);
	});

	test("list cases refuse malformed candidates and structural answers", async () => {
		const base = (multiBook as any).listCases[0];
		const variants: [string, Record<string, unknown>][] = [
			["no permission", { ...base, permission: undefined }],
			["unknown key", { ...base, extra: 1 }],
			["no candidates", { ...base, candidates: [] }],
			[
				"too many candidates",
				{
					...base,
					candidates: Array.from({ length: 257 }, (_, i) => ({ id: `c${i}`, resourceRef: "b1" })),
				},
			],
			["duplicate candidate", { ...base, candidates: [base.candidates[0], base.candidates[0]] }],
			["candidate unknown key", { ...base, candidates: [{ ...base.candidates[0], x: 1 }] }],
			["candidate unknown ref", { ...base, candidates: [{ id: "b1", resourceRef: "zz" }] }],
			["expect missing allowedIds", { ...base, expect: { deniedIds: [] } }],
			["expect unknown key", { ...base, expect: { allowedIds: [], x: 1 } }],
			["allowedIds not a candidate", { ...base, expect: { allowedIds: ["b9"] } }],
			["allowedIds repeated", { ...base, expect: { allowedIds: ["b1", "b1"] } }],
			["deniedIds not a list", { ...base, expect: { allowedIds: [], deniedIds: "b1" } }],
			["overlap", { ...base, expect: { allowedIds: ["b1"], deniedIds: ["b1"] } }],
			["structural", { ...base, permission: "nope", expect: { allowedIds: [] } }],
			[
				"bad binding",
				{
					...base,
					bindingRef: undefined,
					binding: { subject: user("alice"), assignments: [assignment("ghost", "b1")] },
					expect: { allowedIds: [] },
				},
			],
		];
		for (const [name, listCase] of variants) {
			const doc = { ...(multiBook as any), listCases: [listCase] };
			const result = await outcomeOf(doc);
			expect({ name, code: result.code }).toEqual({ name, code: 2 });
		}
	});

	test("an internal fault Core reports ends the run with exit 2, whatever the case expects", async () => {
		const dir = project({ "suite.json": suite({ ...BASE, cases: [READ_CASE] }) });
		const io = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
		const faulty = (behavior: "report" | "throw" | "garbage") => async () =>
			({
				...rolebook,
				createAuthorizer: (
					policy: rolebook.RolebookPolicy,
					options: { onInternalError: (e: unknown, c: { permission: string }) => void },
				) => {
					const real = rolebook.createAuthorizer(policy);
					return {
						bind: (input: rolebook.BindInput) => ({
							check: (request: rolebook.CheckRequest) => {
								if (behavior === "throw") throw new Error("boom");
								if (behavior === "garbage") return { allowed: true, code: "NOT_GRANTED" };
								options.onInternalError(new Error("fault"), { permission: request.permission });
								return real.bind(input).check(request);
							},
						}),
					};
				},
			}) as unknown as typeof rolebook;
		for (const behavior of ["report", "throw", "garbage"] as const) {
			const error = await runTest(["suite.json"], io, faulty(behavior)).catch(
				(caught: unknown) => caught,
			);
			expect({ behavior, error }).toEqual({ behavior, error: failure("CORE_INTERNAL") });
		}
		const report = runSuite(
			rolebook,
			prepareCoreFixtures(rolebook, JSON.parse(readFileSync(CORE_SUITE, "utf8")), "1"),
		);
		expect(report.status).toBe("passed");
	});
});

/** Every effect, and every universal deny pattern. */
const STATES = {
	version: "3.1.0",
	resources: {
		org: { actions: ["read"] },
		doc: {
			parent: "org",
			actions: ["read", "update", "delete", "share", "archive", "print", "export", "audit", "tag"],
		},
	},
	roles: {
		admin: {
			scope: "org",
			rules: [
				{ effect: "allow", permission: "org:read" },
				{ effect: "allow", permission: "doc:*" },
			],
		},
		member: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:*" },
				{ effect: "deny", permission: "doc:delete" },
				{ effect: "deny", permission: "doc:share", fields: ["*"] },
				{ effect: "deny", permission: "doc:archive", fields: ["*.*"] },
				{ effect: "deny", permission: "doc:print", fields: ["**.private"] },
				{ effect: "deny", permission: "doc:export", fields: ["*.**.private"] },
				{ effect: "deny", permission: "doc:audit", fields: ["bank.**"] },
				{
					effect: "deny",
					permission: "doc:tag",
					where: { fact: "context.blocked", operator: "equals", value: true },
				},
			],
		},
		guest: {
			scope: "doc",
			rules: [
				{ effect: "allow", permission: "doc:read", fields: ["title", "body"] },
				{
					effect: "allow",
					permission: "doc:update",
					where: { fact: "context.owner", operator: "equals", value: true },
				},
			],
		},
	},
};

describe("rolebook test matrix", () => {
	test("five effects, universal deny patterns, and out of scope", async () => {
		const policy = definePolicy(STATES as never);
		const matrix = buildMatrix(policy);
		const effect = (role: string, permission: string) => matrix.cells[role]?.[permission]?.effect;
		expect(matrix.roles).toEqual([
			{ role: "admin", scope: "org" },
			{ role: "guest", scope: "doc" },
			{ role: "member", scope: "doc" },
		]);
		expect(matrix.permissions[0]).toBe("doc:archive");
		expect(effect("admin", "org:read")).toBe("allow");
		expect(effect("admin", "doc:delete")).toBe("allow");
		expect(effect("member", "org:read")).toBe("out_of_scope");
		expect(matrix.cells.member?.["org:read"]).toEqual({
			effect: "out_of_scope",
			hasConditions: false,
			hasFieldRestrictions: false,
			allowFields: [],
			denyFields: [],
		});
		expect(effect("member", "doc:read")).toBe("allow");
		for (const permission of [
			"doc:delete",
			"doc:share",
			"doc:archive",
			"doc:print",
			"doc:export",
		]) {
			expect({ permission, effect: effect("member", permission) }).toEqual({
				permission,
				effect: "deny",
			});
		}
		expect(matrix.cells.member?.["doc:audit"]).toEqual({
			effect: "conditional",
			hasConditions: false,
			hasFieldRestrictions: true,
			allowFields: [],
			denyFields: ["bank.**"],
		});
		expect(matrix.cells.member?.["doc:tag"]).toMatchObject({
			effect: "conditional",
			hasConditions: true,
		});
		expect(matrix.cells.guest?.["doc:read"]).toEqual({
			effect: "conditional",
			hasConditions: false,
			hasFieldRestrictions: true,
			allowFields: ["body", "title"],
			denyFields: [],
		});
		expect(effect("guest", "doc:update")).toBe("conditional");
		expect(effect("guest", "doc:delete")).toBe("none");
		for (const pattern of ["*", "*.*", "**.private", "*.**.private", "**"])
			expect(isUniversalDenyFieldPattern(pattern)).toBe(true);
		for (const pattern of ["bank.**", "title", "*.title", "a.*"])
			expect(isUniversalDenyFieldPattern(pattern)).toBe(false);

		const dir = project({ "states.json": STATES });
		const text = await runIn(dir, ["test", "matrix", "states.json"]);
		expect(text.code).toBe(0);
		expect(text.stdout).toContain("3 roles × 10 permissions, policy 3.1.0\n");
		expect(text.stdout).toContain("guest (scope doc)\n");
		expect(text.stdout).toContain("  doc:read: conditional (allow fields body, title)\n");
		expect(text.stdout).toContain("  doc:audit: conditional (deny fields bank.**)\n");
		expect(text.stdout).toContain("  doc:tag: conditional (conditions)\n");
		expect(text.stdout).not.toContain("org:read: out_of_scope");
		const json = await runIn(dir, ["test", "matrix", "states.json", "--json"]);
		expect(JSON.parse(json.stdout)).toEqual(JSON.parse(JSON.stringify(matrix)));
	});

	test("diamond inheritance counts each inherited rule once, as diffPolicies does", () => {
		const diamond = {
			resources: { doc: { actions: ["read", "update", "delete"] } },
			roles: {
				base: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
				left: {
					scope: "doc",
					inherits: ["base"],
					rules: [{ effect: "allow", permission: "doc:update", fields: ["a"] }],
				},
				right: {
					scope: "doc",
					inherits: ["base"],
					rules: [{ effect: "deny", permission: "doc:update", fields: ["b"] }],
				},
				top: {
					scope: "doc",
					inherits: ["left", "right"],
					rules: [{ effect: "allow", permission: "doc:delete" }],
				},
			},
		};
		const policy = definePolicy(diamond as never);
		const closures = effectiveRules(policy);
		for (const role of Object.keys(diamond.roles)) {
			const empty = definePolicy({
				...diamond,
				roles: { ...diamond.roles, [role]: { scope: "doc", rules: [] } },
			} as never);
			const change = diffPolicies(empty, policy).roles.changed.find((entry) => entry.role === role);
			const mine = (closures.get(role) ?? []).map(
				({ resourceType: _t, action: _a, ...rule }) => rule,
			);
			const theirs = change?.effectiveRulesAdded ?? [];
			const key = (rule: unknown) => JSON.stringify(rule);
			expect({ role, rules: mine.map(key).sort() }).toEqual({
				role,
				rules: theirs.map(key).sort(),
			});
		}
		expect(closures.get("top")).toHaveLength(4);
		const matrix = buildMatrix(policy);
		expect(matrix.cells.top?.["doc:update"]).toMatchObject({
			effect: "conditional",
			allowFields: ["a"],
			denyFields: ["b"],
		});
	});

	test("a module policy whose version has an unpaired surrogate is refused before output", async () => {
		const dir = project({
			"policy.mjs": `export default { version: "v\\ud800", resources: { doc: { actions: ["read"] } }, roles: { r: { scope: "doc", rules: [] } } };`,
			"ok.mjs": `export default { version: "v\\ud83d\\ude00", resources: { doc: { actions: ["read"] } }, roles: { r: { scope: "doc", rules: [] } } };`,
		});
		const result = await runIn(dir, ["test", "matrix", "policy.mjs", "--json"]);
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("policy.mjs has a version with an unpaired surrogate");
		const ok = await runIn(dir, ["test", "matrix", "ok.mjs", "--json"]);
		expect(ok.code).toBe(0);
		expect(JSON.parse(ok.stdout).policyVersion).toBe("v😀");
	});

	function square(fields: number, actionName = (i: number) => `a${String(i).padStart(3, "0")}`) {
		const actions = Array.from({ length: 128 }, (_, i) => actionName(i));
		const roles: Record<string, unknown> = {};
		for (let i = 0; i < 128; i += 1) {
			roles[`r${String(i).padStart(3, "0")}`] = {
				scope: "res",
				rules:
					fields === 0
						? [{ effect: "allow", permission: `res:${actions[i]}` }]
						: [
								{
									effect: "allow",
									permission: `res:${actions[i]}`,
									fields: Array.from({ length: fields }, (_, f) => `f${f}`),
								},
							],
			};
		}
		return { resources: { res: { actions } }, roles };
	}

	function countNodes(value: unknown): number {
		if (Array.isArray(value))
			return 1 + value.reduce((sum: number, item) => sum + countNodes(item), 0);
		if (value !== null && typeof value === "object")
			return 1 + Object.values(value).reduce((sum: number, item) => sum + countNodes(item), 0);
		return 1;
	}

	test("a field-free 128 × 128 matrix holds 98,950 values and round-trips as a snapshot", async () => {
		const dir = project({ "p.json": square(0) });
		const result = await runIn(dir, ["test", "matrix", "p.json", "--json"]);
		expect(result.code).toBe(0);
		const parsed = parseStrictDocument(new TextEncoder().encode(result.stdout));
		expect(countNodes(parsed.root)).toBe(98_950);
		writeFileSync(join(dir, "snapshot.json"), result.stdout);
		const again = await runIn(dir, ["test", "matrix", "p.json", "--snapshot", "snapshot.json"]);
		expect(again).toEqual({ code: 0, stdout: "The matrix matches the snapshot.\n", stderr: "" });
	});

	test("a field-bearing 128 × 128 matrix over 100,000 values is refused before output", async () => {
		const dir = project({ "p.json": square(9) });
		const result = await runIn(dir, ["test", "matrix", "p.json", "--json"]);
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("more than 100,000 JSON values");
	});

	test("too many cells, and too many bytes, are refused before output", async () => {
		const wide = {
			resources: {
				a: { actions: Array.from({ length: 128 }, (_, i) => `x${i}`) },
				b: { actions: Array.from({ length: 128 }, (_, i) => `x${i}`) },
			},
			roles: Object.fromEntries(
				Array.from({ length: 65 }, (_, i) => [`r${i}`, { scope: "a", rules: [] }]),
			),
		};
		const segment = (n: number) => `s${String(n).padStart(3, "0")}${"x".repeat(120)}`;
		const longFields = Array.from({ length: 64 }, (_, f) =>
			[segment(f), segment(1), segment(2), segment(3)].join("."),
		);
		const heavy = {
			resources: { res: { actions: Array.from({ length: 128 }, (_, i) => `a${i}`) } },
			roles: {
				r: { scope: "res", rules: [{ effect: "allow", permission: "res:*", fields: longFields }] },
			},
		};
		const longNames = square(0, (i) => `${"n".repeat(120)}${String(i).padStart(3, "0")}`);
		const dir = project({ "wide.json": wide, "heavy.json": heavy, "long.json": longNames });
		for (const [file, message] of [
			["wide.json", "65 roles × 256 permissions is more than 16,384 cells"],
			["heavy.json", "larger than 4 MiB"],
			["long.json", "larger than 4 MiB"],
		] as const) {
			const result = await runIn(dir, ["test", "matrix", file, "--json"]);
			expect({ file, code: result.code, stdout: result.stdout }).toEqual({
				file,
				code: 2,
				stdout: "",
			});
			expect(result.stderr).toContain(message);
		}
	});

	test("snapshots: match, drift, version-only change, and malformed files", async () => {
		const policy = definePolicy(STATES as never);
		const snapshot = JSON.parse(JSON.stringify(buildMatrix(policy))) as RolePermissionMatrix;
		const changed = structuredClone(STATES) as any;
		changed.version = "3.2.0";
		changed.resources.doc.actions.push("comment");
		delete changed.roles.admin;
		changed.roles.guest.scope = "doc";
		changed.roles.editor = { scope: "doc", rules: [] };
		changed.roles.member.rules.splice(1, 1);
		changed.resources.org.actions = ["view"];
		const versionOnly = { ...STATES, version: "9.9.9" };
		const unversioned: Record<string, unknown> = { ...STATES };
		delete unversioned.version;
		const dir = project({
			"snapshot.json": snapshot,
			"same.json": STATES,
			"changed.json": changed,
			"version.json": versionOnly,
			"unversioned.json": unversioned,
		});
		const same = await runIn(dir, [
			"test",
			"matrix",
			"same.json",
			"--snapshot",
			"snapshot.json",
			"--json",
		]);
		expect(same.code).toBe(0);
		expect(JSON.parse(same.stdout)).toEqual({
			format: "rolebook-role-matrix-diff",
			version: 1,
			identical: true,
			addedRoles: [],
			removedRoles: [],
			addedPermissions: [],
			removedPermissions: [],
			changedCells: [],
		});
		const version = await runIn(dir, [
			"test",
			"matrix",
			"version.json",
			"--snapshot",
			"snapshot.json",
		]);
		expect(version).toEqual({
			code: 0,
			stdout: "The matrix matches the snapshot.\nPolicy version: 3.1.0 → 9.9.9\n",
			stderr: "",
		});
		const dropped = await runIn(dir, [
			"test",
			"matrix",
			"unversioned.json",
			"--snapshot",
			"snapshot.json",
			"--json",
		]);
		expect(JSON.parse(dropped.stdout).policyVersionChange).toEqual({ from: "3.1.0" });
		const drift = await runIn(dir, [
			"test",
			"matrix",
			"changed.json",
			"--snapshot",
			"snapshot.json",
			"--json",
		]);
		expect(drift.code).toBe(1);
		const diff = JSON.parse(drift.stdout);
		expect(diff).toMatchObject({
			identical: false,
			policyVersionChange: { from: "3.1.0", to: "3.2.0" },
			addedRoles: [{ role: "editor", scope: "doc" }],
			removedRoles: [{ role: "admin", scope: "org" }],
			addedPermissions: ["doc:comment", "org:view"],
			removedPermissions: ["org:read"],
		});
		expect(diff.changedCells).toEqual([
			{
				role: "member",
				permission: "doc:delete",
				from: snapshot.cells.member?.["doc:delete"],
				to: {
					effect: "allow",
					hasConditions: false,
					hasFieldRestrictions: false,
					allowFields: [],
					denyFields: [],
				},
			},
		]);
		const text = await runIn(dir, [
			"test",
			"matrix",
			"changed.json",
			"--snapshot",
			"snapshot.json",
		]);
		expect(text.stdout).toBe(
			[
				"The matrix differs from the snapshot.",
				"Policy version: 3.1.0 → 3.2.0",
				"+ role editor (scope doc)",
				"- role admin (scope org)",
				"+ permission doc:comment",
				"+ permission org:view",
				"- permission org:read",
				"~ member doc:delete: deny → allow",
				"",
			].join("\n"),
		);
		const added = diffMatrices(
			buildMatrix(definePolicy(unversioned as never)),
			buildMatrix(policy),
		);
		expect(added.policyVersionChange).toEqual({ to: "3.1.0" });
	});

	test("a malformed snapshot exits 2 before the policy is loaded", async () => {
		const good = JSON.parse(JSON.stringify(buildMatrix(definePolicy(STATES as never))));
		const cell = good.cells.guest["doc:read"];
		const variants: [string, unknown][] = [
			["extra key", { ...good, extra: 1 }],
			["format", { ...good, format: "other" }],
			["version", { ...good, version: 2 }],
			["policyVersion type", { ...good, policyVersion: 1 }],
			["empty policyVersion", { ...good, policyVersion: "" }],
			["roles unsorted", { ...good, roles: [...good.roles].reverse() }],
			["role extra key", { ...good, roles: good.roles.map((r: object) => ({ ...r, x: 1 })) }],
			["roles not a list", { ...good, roles: {} }],
			["role not a string", { ...good, roles: [{ role: 1, scope: "org" }] }],
			[
				"permissions duplicated",
				{ ...good, permissions: [good.permissions[0], ...good.permissions] },
			],
			["permissions not strings", { ...good, permissions: [1] }],
			["cells missing role", { ...good, cells: { ...good.cells, admin: undefined } }],
			["cells not an object", { ...good, cells: [] }],
			[
				"row missing permission",
				{
					...good,
					cells: { ...good.cells, guest: { ...good.cells.guest, "doc:read": undefined } },
				},
			],
			[
				"cell extra key",
				{
					...good,
					cells: { ...good.cells, guest: { ...good.cells.guest, "doc:read": { ...cell, x: 1 } } },
				},
			],
			[
				"cell effect",
				{
					...good,
					cells: {
						...good.cells,
						guest: { ...good.cells.guest, "doc:read": { ...cell, effect: "maybe" } },
					},
				},
			],
			[
				"cell boolean",
				{
					...good,
					cells: {
						...good.cells,
						guest: { ...good.cells.guest, "doc:read": { ...cell, hasConditions: 0 } },
					},
				},
			],
			[
				"cell other boolean",
				{
					...good,
					cells: {
						...good.cells,
						guest: { ...good.cells.guest, "doc:read": { ...cell, hasFieldRestrictions: "no" } },
					},
				},
			],
			[
				"cell fields unsorted",
				{
					...good,
					cells: {
						...good.cells,
						guest: { ...good.cells.guest, "doc:read": { ...cell, allowFields: ["title", "body"] } },
					},
				},
			],
			[
				"cell deny fields",
				{
					...good,
					cells: {
						...good.cells,
						guest: { ...good.cells.guest, "doc:read": { ...cell, denyFields: [1] } },
					},
				},
			],
			["row not an object", { ...good, cells: { ...good.cells, guest: [] } }],
		];
		const dir = project({ "states.json": STATES, "never.mjs": "throw new Error('ran')" });
		for (const [name, doc] of variants) {
			writeFileSync(join(dir, "snapshot.json"), JSON.stringify(doc));
			const result = await runIn(dir, [
				"test",
				"matrix",
				"never.mjs",
				"--snapshot",
				"snapshot.json",
			]);
			expect({ name, code: result.code, stdout: result.stdout }).toEqual({
				name,
				code: 2,
				stdout: "",
			});
			expect(result.stderr).toContain("is not a role matrix snapshot");
		}
		writeFileSync(
			join(dir, "snapshot.json"),
			JSON.stringify(good).replace('"version":1', '"version":1.0'),
		);
		expect(
			(await runIn(dir, ["test", "matrix", "states.json", "--snapshot", "snapshot.json"])).code,
		).toBe(2);
		writeFileSync(join(dir, "snapshot.json"), '{"a":1,"a":1}');
		const repeated = await runIn(dir, [
			"test",
			"matrix",
			"states.json",
			"--snapshot",
			"snapshot.json",
		]);
		expect(repeated.code).toBe(2);
		expect(repeated.stderr).toContain("snapshot.json is not strict JSON: an object repeats a key");
		expect(
			(await runIn(dir, ["test", "matrix", "states.json", "--snapshot", "missing.json"])).stderr,
		).toContain("No snapshot file at missing.json");
	});
});

describe("review fixes", () => {
	test("a .json policy with an invalid UTF-8 byte in its version exits 2 with no output", async () => {
		const dir = project({ "suite.json": suite({ ...BASE, policies: [], cases: [READ_CASE] }) });
		const text = JSON.stringify({ ...LIBRARY, version: "2.0.0-MARK" });
		const at = text.indexOf("MARK");
		const bytes = Buffer.concat([
			Buffer.from(text.slice(0, at)),
			Buffer.from([0xff]),
			Buffer.from(text.slice(at + 4)),
		]);
		writeFileSync(join(dir, "bad-utf8.json"), bytes);
		const result = await runIn(dir, ["test", "--policy", "bad-utf8.json", "suite.json"]);
		expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: "" });
		expect(result.stderr).toContain("not valid UTF-8");
		for (const [name, body, message] of [
			["bom.json", `﻿${JSON.stringify(LIBRARY)}`, "byte-order mark"],
			["dup.json", '{"version":"1","version":"2"}', "repeats a key"],
			["surrogate.json", '{"version":"\\ud800"}', "unpaired surrogate"],
		] as const) {
			writeFileSync(join(dir, name), body);
			await expect(loadPolicy(name, dir)).rejects.toMatchObject({
				code: "POLICY_INVALID",
				message: expect.stringContaining(message),
			});
		}
	});

	test("a symbolic link is refused even when O_NOFOLLOW is zero or missing", () => {
		const labels = { missing: "GONE", invalid: "BAD", noun: "suite file" };
		const dir = project({ "ok.json": "{}" });
		symlinkSync(join(dir, "ok.json"), join(dir, "link.json"));
		for (const flags of [openFlags({ O_NOFOLLOW: 0, O_NONBLOCK: 0 }), openFlags({})]) {
			expect(flags).toBe(constants.O_RDONLY);
			expect(() => readBoundedFile("link.json", dir, labels, flags)).toThrow(
				expect.objectContaining({ code: "BAD", message: expect.stringContaining("symbolic link") }),
			);
			expect(new TextDecoder().decode(readBoundedFile("ok.json", dir, labels, flags))).toBe("{}");
		}
		expect(sameFile({ dev: 1, ino: 2 }, { dev: 1, ino: 2 })).toBe(true);
		expect(sameFile({ dev: 1, ino: 2 }, { dev: 3, ino: 2 })).toBe(false);
		expect(sameFile({ dev: 1, ino: 2 }, { dev: 1, ino: 3 })).toBe(false);
		expect(sameFile({ dev: 0, ino: 0 }, { dev: 1, ino: 3 })).toBe(true);
	});

	test("a refused suite never loads the --policy module", async () => {
		const dir = project({});
		const marker = join(dir, "loaded");
		writeFileSync(
			join(dir, "policy.mjs"),
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "x", { flag: "a" });
export const policy = ${JSON.stringify(LIBRARY)};`,
		);
		const variants: [string, unknown, string][] = [
			["duplicate case", suite({ ...BASE, cases: [READ_CASE, READ_CASE] }), "unique id"],
			[
				"default collision",
				suite({ ...BASE, policies: [{ id: "default", policy: LIBRARY }], cases: [READ_CASE] }),
				'defines a policy "default"',
			],
		];
		for (const [name, doc, message] of variants) {
			writeFileSync(join(dir, "suite.json"), JSON.stringify(doc));
			const result = await runIn(dir, ["test", "--policy", "policy.mjs", "suite.json"]);
			expect({ name, code: result.code }).toEqual({ name, code: 2 });
			expect(result.stderr).toContain(message);
			expect(existsSync(marker)).toBe(false);
		}
		// The same module is loaded, exactly once, for a suite that passes.
		writeFileSync(
			join(dir, "suite.json"),
			JSON.stringify(suite({ ...BASE, policies: [], cases: [READ_CASE] })),
		);
		expect((await runIn(dir, ["test", "--policy", "policy.mjs", "suite.json"])).code).toBe(0);
		expect(readFileSync(marker, "utf8")).toBe("x");
	});

	test("empty optional collections, and more than 1,000 decision cases, in a developer suite", async () => {
		const LIST_CASE = {
			id: "listing",
			bindingRef: "alice",
			permission: "book:read",
			candidates: [{ id: "b1", resourceRef: "b1" }],
			expect: { allowedIds: ["b1"] },
		};
		const files = { "p.json": LIBRARY };
		const cases: [string, unknown, readonly string[]][] = [
			["cases and empty listCases", suite({ ...BASE, cases: [READ_CASE], listCases: [] }), []],
			["empty cases and listCases", suite({ ...BASE, cases: [], listCases: [LIST_CASE] }), []],
			[
				"empty policies with --policy",
				suite({ ...BASE, policies: [], cases: [READ_CASE] }),
				["--policy", "p.json"],
			],
			[
				"1,001 decision cases",
				suite({
					...BASE,
					cases: Array.from({ length: 1001 }, (_, i) => ({ ...READ_CASE, id: `c${i}` })),
				}),
				[],
			],
		];
		for (const [name, doc, extra] of cases) {
			const dir = project({ "suite.json": doc as object, ...files });
			const result = await runIn(dir, ["test", ...extra, "suite.json"]);
			expect({ name, code: result.code, stderr: result.stderr }).toEqual({
				name,
				code: 0,
				stderr: "",
			});
		}
		for (const [name, doc, message] of [
			["no case at all", suite({ ...BASE, cases: [], listCases: [] }), "at least one case"],
			["empty policies alone", suite({ ...BASE, policies: [], cases: [READ_CASE] }), "no policy"],
			["cases not a list", suite({ ...BASE, cases: {} }), "cases must be a list"],
			[
				"too many policies",
				suite({
					...BASE,
					policies: Array.from({ length: 65 }, (_, i) => ({ id: `p${i}`, policy: LIBRARY })),
					cases: [READ_CASE],
				}),
				"at most 64 entries",
			],
		] as const) {
			const dir = project({ "suite.json": doc });
			const result = await runIn(dir, ["test", "suite.json"]);
			expect({ name, code: result.code, stdout: result.stdout }).toEqual({
				name,
				code: 2,
				stdout: "",
			});
			expect(result.stderr).toContain(message);
		}
	});

	test("a snapshot over 16,384 cells is refused before its rows are read", async () => {
		const roles = Array.from({ length: 128 }, (_, i) => `r${String(i).padStart(3, "0")}`);
		const permissions = Array.from({ length: 129 }, (_, i) => `p:${String(i).padStart(3, "0")}`);
		const cell = {
			effect: "none",
			hasConditions: false,
			hasFieldRestrictions: false,
			allowFields: [],
			denyFields: [],
		};
		const snapshot = {
			format: "rolebook-role-matrix",
			version: 1,
			roles: roles.map((role) => ({ role, scope: "p" })),
			permissions,
			cells: Object.fromEntries(
				roles.map((role) => [role, Object.fromEntries(permissions.map((p) => [p, cell]))]),
			),
		};
		const text = JSON.stringify(snapshot);
		expect(Buffer.byteLength(text)).toBeLessThan(MAX_FILE_BYTES);
		expect(() => parseStrictDocument(new TextEncoder().encode(text))).not.toThrow();
		const dir = project({ "p.json": LIBRARY });
		writeFileSync(join(dir, "snapshot.json"), text);
		const result = await runIn(dir, ["test", "matrix", "p.json", "--snapshot", "snapshot.json"]);
		expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: "" });
		const io = { stdout: () => {}, stderr: () => {}, env: {}, cwd: dir };
		await expect(
			runTest(["matrix", "p.json", "--snapshot", "snapshot.json"], io),
		).rejects.toMatchObject({ code: "SNAPSHOT_INVALID", exitCode: 2 });
		expect(result.stderr).toContain("128 roles × 129 permissions is more than 16,384 cells");
	});
});
