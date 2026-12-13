import { describe, expect, test } from "bun:test";
import type { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { createAuthorizer } from "@rolebook/core";
import {
	buildSanitizedChildEnv,
	CLI_USAGE_TEXT,
	collectGitSourceMetadata,
	deriveScriptPaths,
	parseRolebookCliArgs,
	readAndVerifyRootManifest,
	runBoundedFixedSubprocess,
	runRolebookCli,
	terminateAndReapChild,
	validateWorkerResultMessage,
	writeBoundedStream,
	MAX_WORKER_STDIO_BYTES,
} from "../runner/cli.js";
import {
	isValidWorkerJobPayload,
	MAX_IPC_PAYLOAD_BYTES,
	WORKER_JOB_TYPE,
	WORKER_PROTOCOL_VERSION,
	WORKER_RESULT_TYPE,
} from "../runner/protocol.js";
import {
	executeWorkerJob,
	type FixtureFileHost,
	readRegularFixtureFileOnce,
	runWorkerProcess,
} from "../runner/worker.js";
import {
	CORE_DECISION_CODE_ALLOWED,
	CORE_FIXTURE_REPORT_SCHEMA,
	CORE_FIXTURE_REPORT_VERSION,
	CoreFixtureRunnerError,
	createErrorReport,
	evaluatePreflightedSuite,
	formatReportText,
	isDecisionCode,
	isPlainJsonObject,
	isSafeFixtureId,
	isValidDecisionPair,
	MAX_FIXTURE_BYTES,
	parseBoundedJsonNumberToken,
	parseFixtureSuiteBytes,
	preflightFixtureSuite,
	serializeReportJson,
	sha256HexBytes,
	verifyNormalReportAccounting,
} from "../src/core-decision-fixtures.js";

const CANONICAL_FIXTURE_PATH = join(
	import.meta.dir,
	"..",
	"fixtures",
	"core-decision-suite-v1.json",
);
const canonicalSuiteBytes = readFileSync(CANONICAL_FIXTURE_PATH);
const canonicalSuite = JSON.parse(canonicalSuiteBytes.toString("utf8")) as {
	readonly cases: readonly unknown[];
};

/** A Core-shaped authorizer whose `check` is supplied by the test. */
function coreStub(check: (reportInternalError: () => void) => unknown): typeof createAuthorizer {
	const factory = (_policy: unknown, options: { onInternalError: () => void }) => ({
		bind: () => ({ check: () => check(options.onInternalError) }),
	});
	return factory as unknown as typeof createAuthorizer;
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), `rolebook-fixture-${prefix}-`));
}

interface MutableSuite {
	format: string;
	version: number;
	suiteId: string;
	policies: [Record<string, unknown>, ...Array<Record<string, unknown>>];
	cases: [
		Record<string, unknown>,
		Record<string, unknown>,
		Record<string, unknown>,
		...Array<Record<string, unknown>>,
	];
}

function cloneSuite(): MutableSuite {
	return JSON.parse(JSON.stringify(canonicalSuite)) as MutableSuite;
}

function parseNum(token: string) {
	return parseBoundedJsonNumberToken(token, 0, token.length);
}

describe("ROLEBOOK-11 / ROLEBOOK-66 Core decision-fixture runner v1", () => {
	test("exhaustive DecisionCode runtime map and type guards", () => {
		expect(CORE_DECISION_CODE_ALLOWED).toEqual({
			ALLOWED: true,
			INVALID_REQUEST: false,
			INVALID_SUBJECT: false,
			INVALID_ASSIGNMENT: false,
			UNKNOWN_ROLE: false,
			RESOURCE_MISMATCH: false,
			EXPLICIT_DENY: false,
			NOT_GRANTED: false,
		});
		expect(Object.isFrozen(CORE_DECISION_CODE_ALLOWED)).toBe(true);
		expect(isDecisionCode("ALLOWED")).toBe(true);
		expect(isDecisionCode("EXPLICIT_DENY")).toBe(true);
		expect(isDecisionCode("UNKNOWN_CODE")).toBe(false);
		expect(isDecisionCode(123)).toBe(false);

		expect(isValidDecisionPair(true, "ALLOWED")).toBe(true);
		expect(isValidDecisionPair(false, "ALLOWED")).toBe(false);
		expect(isValidDecisionPair(false, "EXPLICIT_DENY")).toBe(true);
		expect(isValidDecisionPair(true, "EXPLICIT_DENY")).toBe(false);
		expect(isValidDecisionPair("true", "ALLOWED")).toBe(false);

		expect(isSafeFixtureId("valid_id-01")).toBe(true);
		expect(isSafeFixtureId("")).toBe(false);
		expect(isSafeFixtureId("a".repeat(65))).toBe(false);
		expect(isSafeFixtureId("bad id")).toBe(false);
		expect(isSafeFixtureId(null)).toBe(false);

		expect(isPlainJsonObject({})).toBe(true);
		expect(isPlainJsonObject([])).toBe(false);
		expect(isPlainJsonObject(null)).toBe(false);
		expect(isPlainJsonObject(Object.create(null))).toBe(false);
	});

	test("canonical v1 authoring fixture file passes evaluation", async () => {
		const rawBytes = canonicalSuiteBytes;

		const parsed = parseFixtureSuiteBytes(rawBytes);
		const preflighted = preflightFixtureSuite(parsed);
		const report = evaluatePreflightedSuite(preflighted, {
			suiteDigest: sha256HexBytes(rawBytes),
			metadata: {
				coreVersion: "4.0.0",
				sourceRevision: "3cfce682c999cea9b32b6b41776084004ebc0a17",
				sourceDirty: false,
			},
		});

		expect(report.status).toBe("passed");
		expect(report.counts).toEqual({
			total: canonicalSuite.cases.length,
			passed: canonicalSuite.cases.length,
			failed: 0,
		});
		expect(
			verifyNormalReportAccounting(
				report,
				preflighted.cases.map((c) => c.id),
			),
		).toBe(true);

		const jsonRun = await runRolebookCli(["test", CANONICAL_FIXTURE_PATH, "--format", "json"]);
		expect(jsonRun.exitCode).toBe(0);
		expect(jsonRun.stderr).toBe("");
		const parsedCliReport = JSON.parse(jsonRun.stdout);
		expect(parsedCliReport.status).toBe("passed");
		expect(parsedCliReport.suiteDigest).toBe(sha256HexBytes(rawBytes));

		const textRun = await runRolebookCli(["test", CANONICAL_FIXTURE_PATH]);
		expect(textRun.exitCode).toBe(0);
		expect(textRun.stdout).toContain(
			"rolebook-fixture-report v1 status=passed suite=core-authoring-v1",
		);
	});

	test("deliberate expectation mutations catch false-allow, false-deny, and code-only mismatch with exit 1", () => {
		const mutated = cloneSuite();
		// Case 0: actual is true:ALLOWED -> mutate expected to false:NOT_GRANTED (false-allow check)
		mutated.cases[0].expect = { allowed: false, code: "NOT_GRANTED" };
		// Case 1: actual is false:EXPLICIT_DENY -> mutate expected to true:ALLOWED (false-deny check)
		mutated.cases[1].expect = { allowed: true, code: "ALLOWED" };
		// Case 2: actual is false:NOT_GRANTED -> mutate expected to false:EXPLICIT_DENY (code-only mismatch)
		mutated.cases[2].expect = { allowed: false, code: "EXPLICIT_DENY" };

		const bytes = Buffer.from(JSON.stringify(mutated), "utf8");
		const preflighted = preflightFixtureSuite(parseFixtureSuiteBytes(bytes));
		const report = evaluatePreflightedSuite(preflighted, {
			suiteDigest: sha256HexBytes(bytes),
			metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
		});

		expect(report.status).toBe("failed");
		expect(report.counts).toEqual({
			total: mutated.cases.length,
			passed: mutated.cases.length - 3,
			failed: 3,
		});
		expect(report.cases[0]?.mismatch).toEqual(["allowed", "code"]);
		expect(report.cases[1]?.mismatch).toEqual(["allowed", "code"]);
		expect(report.cases[2]?.mismatch).toEqual(["code"]);
		expect(
			verifyNormalReportAccounting(
				report,
				preflighted.cases.map((c) => c.id),
			),
		).toBe(true);
		expect(formatReportText(report)).toContain("mismatch=allowed,code");
		expect(formatReportText(report)).toContain("mismatch=code");
	});

	test("bounded JSON parser enforces UTF-8, BOM, trailing tokens, escapes, surrogates, and duplicate keys", () => {
		// Empty and BOM
		expect(() => parseFixtureSuiteBytes(new Uint8Array(0))).toThrow(CoreFixtureRunnerError);
		expect(() => parseFixtureSuiteBytes(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toThrow(
			/BOM/,
		);

		// Malformed UTF-8
		expect(() => parseFixtureSuiteBytes(new Uint8Array([0xff, 0xfe]))).toThrow(/UTF-8/);

		// Non-object root and trailing tokens
		expect(() => parseFixtureSuiteBytes(Buffer.from("[]"))).toThrow(/plain object/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1}{"b":2}'))).toThrow(/Trailing/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1,}'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a": [1,]}'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a": [1 2]}'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a" 1}'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1 "b":2}'))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from("{1:2}"))).toThrow();
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a": tru}'))).toThrow();

		// Duplicate keys: direct and Unicode-escaped equivalent
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1,"a":2}'))).toThrow(/Duplicate/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":1,"\\u0061":2}'))).toThrow(/Duplicate/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"nested":{"x":1,"\\u0078":2}}'))).toThrow(
			/Duplicate/,
		);

		// Distinct NFC vs NFD strings are not normalized together
		const nfcNfd = parseFixtureSuiteBytes(
			Buffer.from('{"\\u00e9":1,"e\\u0301":2,"escapes":"\\"\\\\\\/\\b\\f\\n\\r\\t\\uD83D\\uDE00"}'),
		);
		expect(Object.keys(nfcNfd.root)).toHaveLength(3);

		// Unpaired UTF-16 surrogates and invalid escapes
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\uD800"}'))).toThrow(/surrogate/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\uDC00"}'))).toThrow(/surrogate/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\uD800\\u0041"}'))).toThrow(
			/surrogate/,
		);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\uD800x"}'))).toThrow(/surrogate/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\u123G"}'))).toThrow(/unicode/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\q"}'))).toThrow(/escape/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\n"}'))).toThrow(/control/i);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"unterminated'))).toThrow(/Unterminated/);
		expect(() => parseFixtureSuiteBytes(Buffer.from('{"a":"\\'))).toThrow(/Unterminated/);
	});

	test("safe own data property installation for __proto__, constructor, and prototype", () => {
		const parsed = parseFixtureSuiteBytes(
			Buffer.from('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"x":2}}'),
		);
		expect(Object.getPrototypeOf(parsed.root)).toBe(Object.prototype);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.hasOwn(parsed.root, "__proto__")).toBe(true);
		expect(Object.hasOwn(parsed.root, "constructor")).toBe(true);
		expect(Object.hasOwn(parsed.root, "prototype")).toBe(true);
	});

	test("numeric literal boundary rules: safe integers, exponents, underflow, and -0 preservation", () => {
		const negZero = parseNum("-0");
		expect(Object.is(negZero.value, -0)).toBe(true);
		expect(Object.is(parseNum("-0.0e0").value, -0)).toBe(true);
		expect(parseNum("9007199254740991").value).toBe(9007199254740991);
		expect(parseNum("-9007199254740991").value).toBe(-9007199254740991);
		expect(parseNum("9007199254740991.0").value).toBe(9007199254740991);
		expect(parseNum("90071992547409910e-1").value).toBe(9007199254740991);
		expect(parseNum("0.125").value).toBe(0.125);
		expect(parseNum("0.000001e2").value).toBe(0.0001);

		// Unsafe integers & exponent/decimal spellings
		expect(() => parseNum("9007199254740992")).toThrow(/safe/i);
		expect(() => parseNum("-9007199254740992")).toThrow(/safe/i);
		expect(() => parseNum("9007199254740992.0")).toThrow(/safe/i);
		expect(() => parseNum("90071992547409920e-1")).toThrow(/safe/i);
		expect(() => parseNum("1e16")).toThrow(/safe/i);
		expect(() => parseNum("9007199254740991.9999999999999999")).toThrow(/safe/i);

		// Overflow and underflow
		expect(() => parseNum("1e500")).toThrow(/Non-finite/);
		expect(() => parseNum("1e-400")).toThrow(/underflow/);

		// Malformed numeric syntax
		expect(() => parseNum("-")).toThrow();
		expect(() => parseNum("01")).toThrow();
		expect(() => parseNum("1.")).toThrow();
		expect(() => parseNum("1e")).toThrow();
		expect(() => parseNum("1e+")).toThrow();
		expect(() => parseNum("")).toThrow();
	});

	test("byte limit (4 MiB), container depth (32), and node count (100,000) boundaries", () => {
		// Depth 32 passes, depth 33 fails (root object is depth 1; scalars do not add depth)
		const depth32 = `${'{"a":'.repeat(31)}{"scalar":1}${"}".repeat(31)}`;
		expect(() => parseFixtureSuiteBytes(Buffer.from(depth32))).not.toThrow();

		const depth33 = `${'{"a":'.repeat(32)}{"scalar":1}${"}".repeat(32)}`;
		expect(() => parseFixtureSuiteBytes(Buffer.from(depth33))).toThrow(/depth/);

		const arrayDepth33 = `{"a":${"[".repeat(32)}1${"]".repeat(32)}}`;
		expect(() => parseFixtureSuiteBytes(Buffer.from(arrayDepth33))).toThrow(/depth/);

		// Node count: root object (1) + array (1) + 99,998 scalar elements = 100,000 nodes
		const arr99998 = Array.from({ length: 99_998 }, () => "0").join(",");
		const exact100k = `{"a":[${arr99998}]}`;
		expect(() => parseFixtureSuiteBytes(Buffer.from(exact100k))).not.toThrow();

		const over100k = `{"a":[${arr99998},0]}`;
		expect(() => parseFixtureSuiteBytes(Buffer.from(over100k))).toThrow(/node count/);

		// 4 MiB exact vs 4 MiB + 1 byte
		const prefix = '{"pad":"';
		const suffix = '"}';
		const padLen = MAX_FIXTURE_BYTES - prefix.length - suffix.length;
		const exact4MiB = Buffer.alloc(MAX_FIXTURE_BYTES, 0x61);
		exact4MiB.write(prefix, 0, "utf8");
		exact4MiB.write(suffix, prefix.length + padLen, "utf8");
		expect(() => parseFixtureSuiteBytes(exact4MiB)).not.toThrow();

		const over4MiB = Buffer.alloc(MAX_FIXTURE_BYTES + 1, 0x20);
		expect(() => parseFixtureSuiteBytes(over4MiB)).toThrow(/byte length/i);
	});

	test("R3 two-pass envelope validation, version selection, and caseId attribution rules", () => {
		const parseAndPreflight = (rawJson: string) =>
			preflightFixtureSuite(parseFixtureSuiteBytes(Buffer.from(rawJson, "utf8")));

		// Version token rules
		const v2Suite = { ...canonicalSuite, version: 2 };
		expect(() => parseAndPreflight(JSON.stringify(v2Suite))).toThrow(
			expect.objectContaining({ code: "VERSION_UNSUPPORTED", caseId: undefined }),
		);

		const v1FloatJson = JSON.stringify(canonicalSuite).replace('"version":1', '"version":1.0');
		expect(() => parseAndPreflight(v1FloatJson)).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		const v1ExpJson = JSON.stringify(canonicalSuite).replace('"version":1', '"version":1e0');
		expect(() => parseAndPreflight(v1ExpJson)).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		// Top-level envelope errors (no caseId)
		expect(() => parseAndPreflight(JSON.stringify({ ...canonicalSuite, extra: 1 }))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);
		expect(() => parseAndPreflight(JSON.stringify({ ...canonicalSuite, format: "wrong" }))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);
		expect(() =>
			parseAndPreflight(JSON.stringify({ ...canonicalSuite, suiteId: "bad id" })),
		).toThrow(expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }));
		expect(() =>
			parseAndPreflight(JSON.stringify({ ...canonicalSuite, policies: "not-array" })),
		).toThrow(expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }));

		// Pass 1: array bounds and global ID uniqueness (never carries caseId, even if earlier case has bad policyId!)
		expect(() => parseAndPreflight(JSON.stringify({ ...canonicalSuite, policies: [] }))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);
		expect(() => parseAndPreflight(JSON.stringify({ ...canonicalSuite, cases: [] }))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		const dupCaseSuite = cloneSuite();
		// First case has a Pass 2 error (missing policyId), second case duplicates first case's ID:
		// R3 mandates Pass 1 rejects duplicate ID BEFORE Pass 2 inspects case 0's policyId, so caseId is undefined!
		dupCaseSuite.cases[0].policyId = "nonexistent-policy";
		dupCaseSuite.cases[1].id = dupCaseSuite.cases[0].id;
		expect(() => parseAndPreflight(JSON.stringify(dupCaseSuite))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		// Pass 2: case-attributable errors always carry caseId
		const badPolicyRef = cloneSuite();
		badPolicyRef.cases[0].policyId = "missing-policy";
		expect(() => parseAndPreflight(JSON.stringify(badPolicyRef))).toThrow(
			expect.objectContaining({
				code: "INPUT_INVALID",
				caseId: "allow-workspace-editor",
			}),
		);

		// request.resource presence is always INPUT_INVALID even if null
		const injectedResource = cloneSuite();
		injectedResource.cases[0].request = { permission: "project:update", resource: null };
		expect(() => parseAndPreflight(JSON.stringify(injectedResource))).toThrow(
			expect.objectContaining({
				code: "INPUT_INVALID",
				caseId: "allow-workspace-editor",
			}),
		);

		// Unknown expect code or mismatched allowed/code pair
		const badExpect = cloneSuite();
		badExpect.cases[0].expect = { allowed: true, code: "EXPLICIT_DENY" };
		expect(() => parseAndPreflight(JSON.stringify(badExpect))).toThrow(
			expect.objectContaining({
				code: "INPUT_INVALID",
				caseId: "allow-workspace-editor",
			}),
		);

		// Malformed last case prevents partial run: fails in preflight with last case's caseId
		const badLastCase = cloneSuite();
		const lastCase = badLastCase.cases[badLastCase.cases.length - 1];
		if (lastCase) {
			lastCase.resource = {
				ref: { type: "", id: "bad" },
				ancestors: [],
			};
		}
		expect(() => parseAndPreflight(JSON.stringify(badLastCase))).toThrow(
			expect.objectContaining({
				code: "INPUT_INVALID",
				caseId: "code-resource-mismatch",
			}),
		);

		// Unused valid policy is allowed; invalid unused policy fails with INPUT_INVALID (no caseId)
		const unusedInvalidPolicy = cloneSuite();
		unusedInvalidPolicy.policies.push({
			id: "unused-invalid",
			policy: { version: "4.0.0", resources: {}, roles: {} },
		});
		expect(() => parseAndPreflight(JSON.stringify(unusedInvalidPolicy))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		// Additional Pass 1 & Pass 2 coverage branches
		const dupPolicySuite = cloneSuite();
		dupPolicySuite.policies.push(JSON.parse(JSON.stringify(dupPolicySuite.policies[0])));
		expect(() => parseAndPreflight(JSON.stringify(dupPolicySuite))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		const badPolicyShape = cloneSuite();
		badPolicyShape.policies[0].extra = true;
		expect(() => parseAndPreflight(JSON.stringify(badPolicyShape))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: undefined }),
		);

		const badBinding = cloneSuite();
		badBinding.cases[0].binding = [] as unknown as Record<string, unknown>;
		expect(() => parseAndPreflight(JSON.stringify(badBinding))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);

		const badResourceWrapper = cloneSuite();
		badResourceWrapper.cases[0].resource = { ref: { type: "project", id: "p1" } };
		expect(() => parseAndPreflight(JSON.stringify(badResourceWrapper))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);

		const badResourceAttrs = cloneSuite();
		badResourceAttrs.cases[0].resource = {
			ref: { type: "project", id: "p1" },
			ancestors: [],
			attributes: "not-an-object",
		};
		expect(() => parseAndPreflight(JSON.stringify(badResourceAttrs))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);

		const badRequestObj = cloneSuite();
		badRequestObj.cases[0].request = "not-an-object" as unknown as Record<string, unknown>;
		expect(() => parseAndPreflight(JSON.stringify(badRequestObj))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);

		const badExpectShape = cloneSuite();
		badExpectShape.cases[0].expect = { allowed: true, code: "ALLOWED", extra: 1 };
		expect(() => parseAndPreflight(JSON.stringify(badExpectShape))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);

		const badCaseKeys = cloneSuite();
		badCaseKeys.cases[0].extraField = 123;
		expect(() => parseAndPreflight(JSON.stringify(badCaseKeys))).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: "allow-workspace-editor" }),
		);
	});

	test("onInternalError callback precedence (before return and before throw) and RUNTIME_ERROR handling", () => {
		const rawBytes = Buffer.from(JSON.stringify(canonicalSuite), "utf8");
		const preflighted = preflightFixtureSuite(parseFixtureSuiteBytes(rawBytes));
		const meta = { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null };

		// 1. Callback raised before returning a closed decision that would otherwise match expect
		expect(() =>
			evaluatePreflightedSuite(preflighted, {
				suiteDigest: sha256HexBytes(rawBytes),
				metadata: meta,
				createAuthorizer: coreStub((reportInternalError) => {
					reportInternalError();
					return { allowed: true, code: "ALLOWED" };
				}),
			}),
		).toThrow(
			expect.objectContaining({
				code: "CORE_INTERNAL",
				caseId: "allow-workspace-editor",
			}),
		);

		// 2. Callback raised before throwing an exception -> CORE_INTERNAL wins over RUNTIME_ERROR
		expect(() =>
			evaluatePreflightedSuite(preflighted, {
				suiteDigest: sha256HexBytes(rawBytes),
				metadata: meta,
				createAuthorizer: coreStub((reportInternalError) => {
					reportInternalError();
					throw new Error("boom");
				}),
			}),
		).toThrow(
			expect.objectContaining({
				code: "CORE_INTERNAL",
				caseId: "allow-workspace-editor",
			}),
		);

		// 3. Unexpected throw without callback -> RUNTIME_ERROR
		expect(() =>
			evaluatePreflightedSuite(preflighted, {
				suiteDigest: sha256HexBytes(rawBytes),
				metadata: meta,
				createAuthorizer: coreStub(() => {
					throw new Error("unexpected");
				}),
			}),
		).toThrow(
			expect.objectContaining({
				code: "RUNTIME_ERROR",
				caseId: "allow-workspace-editor",
			}),
		);

		// 4. Non-object or invalid decision returned -> RUNTIME_ERROR
		expect(() =>
			evaluatePreflightedSuite(preflighted, {
				suiteDigest: sha256HexBytes(rawBytes),
				metadata: meta,
				createAuthorizer: coreStub(() => null),
			}),
		).toThrow(expect.objectContaining({ code: "RUNTIME_ERROR" }));

		expect(() =>
			evaluatePreflightedSuite(preflighted, {
				suiteDigest: sha256HexBytes(rawBytes),
				metadata: meta,
				createAuthorizer: coreStub(() => ({ allowed: true, code: "EXPLICIT_DENY" })),
			}),
		).toThrow(expect.objectContaining({ code: "RUNTIME_ERROR" }));
	});

	test("report serialization, formatting, and accounting validation", () => {
		const errNoCase = createErrorReport("CLI_INVALID");
		expect(serializeReportJson(errNoCase)).toBe(
			'{"schema":"rolebook-fixture-report","version":1,"status":"error","error":{"code":"CLI_INVALID"}}\n',
		);
		expect(formatReportText(errNoCase)).toBe(
			"rolebook-fixture-report v1 status=error code=CLI_INVALID\n",
		);

		const errWithCase = createErrorReport("INPUT_INVALID", "case-1");
		expect(serializeReportJson(errWithCase)).toBe(
			'{"schema":"rolebook-fixture-report","version":1,"status":"error","error":{"code":"INPUT_INVALID","caseId":"case-1"}}\n',
		);
		expect(formatReportText(errWithCase)).toBe(
			"rolebook-fixture-report v1 status=error code=INPUT_INVALID caseId=case-1\n",
		);

		const validReport = {
			schema: CORE_FIXTURE_REPORT_SCHEMA,
			version: CORE_FIXTURE_REPORT_VERSION,
			suiteId: "suite-1",
			suiteDigest: "a".repeat(64),
			coreVersion: "4.0.0",
			sourceRevision: null,
			sourceDirty: null,
			status: "passed" as const,
			counts: { total: 1, passed: 1, failed: 0 },
			cases: [
				{
					id: "case-1",
					status: "passed" as const,
					expected: { allowed: true, code: "ALLOWED" as const },
					actual: { allowed: true, code: "ALLOWED" as const },
					mismatch: [] as const,
				},
			],
		};
		expect(verifyNormalReportAccounting(validReport, ["case-1"])).toBe(true);
		expect(verifyNormalReportAccounting(validReport, ["wrong-id"])).toBe(false);
		expect(verifyNormalReportAccounting(validReport, ["case-1", "case-2"])).toBe(false);
		expect(verifyNormalReportAccounting(null)).toBe(false);
		expect(verifyNormalReportAccounting({ ...validReport, extra: 1 })).toBe(false);
		expect(verifyNormalReportAccounting({ ...validReport, suiteDigest: "bad" })).toBe(false);
		expect(
			verifyNormalReportAccounting({
				...validReport,
				counts: { total: 2, passed: 1, failed: 1 },
			}),
		).toBe(false);
		expect(
			verifyNormalReportAccounting({
				...validReport,
				status: "failed",
			}),
		).toBe(false);
	});

	test("CLI grammar validation (parseRolebookCliArgs)", () => {
		expect(parseRolebookCliArgs(["--help"])).toEqual({ kind: "help" });
		expect(parseRolebookCliArgs(["test", "--help"])).toEqual({ kind: "help" });

		expect(parseRolebookCliArgs(["test", "suite.json"])).toEqual({
			kind: "test",
			file: "suite.json",
			format: "text",
			timeoutMs: 30_000,
		});
		expect(
			parseRolebookCliArgs(["test", "--format", "json", "suite.json", "--timeout-ms", "60000"]),
		).toEqual({
			kind: "test",
			file: "suite.json",
			format: "json",
			timeoutMs: 60_000,
		});
		expect(parseRolebookCliArgs(["test", "--", "-dash-suite.json"])).toEqual({
			kind: "test",
			file: "-dash-suite.json",
			format: "text",
			timeoutMs: 30_000,
		});

		// Rejections
		for (const badArgs of [
			[],
			["unknown"],
			["--help", "extra"],
			["test", "suite.json", "--help"],
			["test"],
			["test", "-dash.json"],
			["test", "--", "-a.json", "extra"],
			["test", "a.json", "--", "b.json"],
			["test", "--", ""],
			["test", "--format=json", "suite.json"],
			["test", "--format", "xml", "suite.json"],
			["test", "--format", "json", "--format", "text", "suite.json"],
			["test", "--format"],
			["test", "--timeout-ms", "0", "suite.json"],
			["test", "--timeout-ms", "60001", "suite.json"],
			["test", "--timeout-ms", "0100", "suite.json"],
			["test", "--timeout-ms", "-10", "suite.json"],
			["test", "--timeout-ms", "1e3", "suite.json"],
			["test", "--timeout-ms", "100", "--timeout-ms", "200", "suite.json"],
			["test", "--timeout-ms"],
			["test", "a.json", "b.json"],
		]) {
			expect(parseRolebookCliArgs(badArgs)).toEqual({
				kind: "error",
				code: "CLI_INVALID",
			});
		}
	});

	test("special file rejection (missing, directory, symlink file, symlink dir) and read-once digest", () => {
		const dir = makeTempDir("io");
		try {
			const regularFile = join(dir, "suite.json");
			const payload = JSON.stringify(canonicalSuite);
			writeFileSync(regularFile, payload, "utf8");

			const bytes = readRegularFixtureFileOnce("suite.json", dir);
			expect(Buffer.from(bytes).toString("utf8")).toBe(payload);

			// Missing file
			expect(() => readRegularFixtureFileOnce("missing.json", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);

			// Directory
			const subDir = join(dir, "subdir");
			mkdirSync(subDir);
			expect(() => readRegularFixtureFileOnce("subdir", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);

			// Symlink file
			const symFile = join(dir, "sym-suite.json");
			symlinkSync(regularFile, symFile);
			expect(() => readRegularFixtureFileOnce("sym-suite.json", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);

			// Symlink directory component
			const symDir = join(dir, "sym-dir");
			symlinkSync(dir, symDir);
			expect(() => readRegularFixtureFileOnce("sym-dir/suite.json", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);

			// Invalid path strings
			expect(() => readRegularFixtureFileOnce("", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);
			expect(() => readRegularFixtureFileOnce("suite.json/", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);
			expect(() => readRegularFixtureFileOnce("/", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);
			expect(() => readRegularFixtureFileOnce("subdir/..", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);
			expect(() => readRegularFixtureFileOnce("suite.json/child", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_IO" }),
			);

			// File > 4 MiB rejected during streaming read as INPUT_INVALID
			const bigFile = join(dir, "big.json");
			writeFileSync(bigFile, Buffer.alloc(MAX_FIXTURE_BYTES + 10, 0x20));
			expect(() => readRegularFixtureFileOnce("big.json", dir)).toThrow(
				expect.objectContaining({ code: "INPUT_INVALID" }),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("worker job validation, executeWorkerJob, runWorkerProcess, and validateWorkerResultMessage", () => {
		const { repoRoot } = deriveScriptPaths();
		const fixturePath = "packages/sharing-testkit/fixtures/core-decision-suite-v1.json";

		expect(isValidWorkerJobPayload(null)).toBe(false);
		expect(isValidWorkerJobPayload({ type: "wrong" })).toBe(false);
		expect(
			isValidWorkerJobPayload({
				type: WORKER_JOB_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				inputPath: fixturePath,
				invocationCwd: "relative/path",
				metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
			}),
		).toBe(false);
		expect(
			isValidWorkerJobPayload({
				type: WORKER_JOB_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				inputPath: fixturePath,
				invocationCwd: repoRoot,
				metadata: { coreVersion: "", sourceRevision: null, sourceDirty: null },
			}),
		).toBe(false);

		const badJobRes = executeWorkerJob({} as never);
		expect(badJobRes.report).toEqual(createErrorReport("RUNTIME_ERROR"));

		const ioErrRes = executeWorkerJob({
			type: WORKER_JOB_TYPE,
			version: WORKER_PROTOCOL_VERSION,
			inputPath: "nonexistent.json",
			invocationCwd: repoRoot,
			metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
		});
		expect(ioErrRes.report).toEqual(createErrorReport("INPUT_IO"));

		const okRes = executeWorkerJob({
			type: WORKER_JOB_TYPE,
			version: WORKER_PROTOCOL_VERSION,
			inputPath: fixturePath,
			invocationCwd: repoRoot,
			metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
		});
		expect(okRes.report.status).toBe("passed");
		expect(validateWorkerResultMessage(okRes)).toEqual(okRes.report);
		expect(validateWorkerResultMessage(JSON.stringify(okRes))).toEqual(okRes.report);
		expect(validateWorkerResultMessage(ioErrRes)).toEqual(ioErrRes.report);

		// Invalid worker result messages
		expect(validateWorkerResultMessage("not-json{")).toBeNull();
		expect(validateWorkerResultMessage("x".repeat(MAX_IPC_PAYLOAD_BYTES + 10))).toBeNull();
		expect(validateWorkerResultMessage({ type: "wrong", version: 1, report: {} })).toBeNull();
		expect(
			validateWorkerResultMessage({
				...okRes,
				declaredCaseIds: ["only-one"],
			}),
		).toBeNull();
		expect(
			validateWorkerResultMessage({
				type: WORKER_RESULT_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				report: createErrorReport("CLI_INVALID"), // Disallowed from worker
			}),
		).toBeNull();

		// runWorkerProcess mock IPC tests
		const noSendProc = { on: () => {}, exitCode: undefined as number | undefined };
		runWorkerProcess(noSendProc);
		expect(noSendProc.exitCode).toBe(2);

		const sentMessages: unknown[] = [];
		let disconnected = false;
		const listeners = new Map<string, (msg: unknown) => void>();
		const mockProc = {
			exitCode: undefined as number | undefined,
			on: (ev: string, fn: (...args: unknown[]) => void) => {
				listeners.set(ev, fn as (msg: unknown) => void);
			},
			send: (msg: unknown, cb?: (err: Error | null) => void) => {
				sentMessages.push(msg);
				cb?.(null);
				return true;
			},
			disconnect: () => {
				disconnected = true;
			},
		};
		runWorkerProcess(mockProc);
		listeners.get("message")?.(
			JSON.stringify({
				type: WORKER_JOB_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				inputPath: "nonexistent.json",
				invocationCwd: repoRoot,
				metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
			}),
		);
		expect(sentMessages).toHaveLength(1);
		expect(disconnected).toBe(true);

		// Second message on same worker sets exitCode = 2
		listeners.get("message")?.("{}");
		expect(mockProc.exitCode).toBe(2);
	});

	test("environment sanitization, root manifest check, and git metadata collection", async () => {
		const env = buildSanitizedChildEnv(
			{
				PATH: "/usr/bin:/bin",
				TMPDIR: "/tmp",
				SECRET_TOKEN: "should-not-leak",
				NODE_OPTIONS: "--inspect",
				BUN_OPTIONS: "--hot",
				SYSTEMROOT: "C:\\Windows",
				WINDIR: "C:\\Windows",
			},
			"win32",
		);
		expect(env).toEqual({
			TZ: "UTC",
			LANG: "C",
			NO_COLOR: "1",
			BUN_ENV_FILES: "0",
			PATH: "/usr/bin:/bin",
			TMPDIR: "/tmp",
			SYSTEMROOT: "C:\\Windows",
			WINDIR: "C:\\Windows",
		});
		expect(env.SECRET_TOKEN).toBeUndefined();

		const { repoRoot } = deriveScriptPaths();
		expect(readAndVerifyRootManifest(repoRoot, "1.4.3")).toEqual({
			coreVersion: JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version,
			pinnedBunVersion: "1.4.3",
		});
		expect(() => readAndVerifyRootManifest(repoRoot, "1.4.4")).toThrow(/Unsupported Bun/);

		const tempDir = makeTempDir("manifest");
		try {
			expect(() => readAndVerifyRootManifest(tempDir, "1.4.3")).toThrow();
			writeFileSync(
				join(tempDir, "package.json"),
				JSON.stringify({ name: "other", version: "1.0.0" }),
			);
			expect(() => readAndVerifyRootManifest(tempDir, "1.4.3")).toThrow();

			// Git metadata in a non-git directory degrades to null without failing
			const metaOutside = await collectGitSourceMetadata({
				repoRoot: tempDir,
				env,
				remainingDeadlineMs: () => 5000,
			});
			expect(metaOutside).toEqual({
				status: "ok",
				sourceRevision: null,
				sourceDirty: null,
			});

			// Git metadata with missing git binary degrades to null
			const metaNoGit = await collectGitSourceMetadata({
				repoRoot,
				env,
				remainingDeadlineMs: () => 5000,
				gitExecutable: "/nonexistent/git-binary",
			});
			expect(metaNoGit).toEqual({
				status: "ok",
				sourceRevision: null,
				sourceDirty: null,
			});

			// Git metadata with expired overall deadline returns timeout
			const metaTimedOut = await collectGitSourceMetadata({
				repoRoot,
				env,
				remainingDeadlineMs: () => 0,
			});
			expect(metaTimedOut).toEqual({ status: "timeout" });
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("CLI parent controls: help, CLI_INVALID format rule, timeout, signals, worker faults, and broken stdout", async () => {
		const { repoRoot } = deriveScriptPaths();
		const fixturePath = join(
			repoRoot,
			"packages",
			"sharing-testkit",
			"fixtures",
			"core-decision-suite-v1.json",
		);

		// 1. --help and test --help
		const helpRes = await runRolebookCli(["--help"]);
		expect(helpRes.exitCode).toBe(0);
		expect(helpRes.stdout).toBe(CLI_USAGE_TEXT);

		// 2. CLI_INVALID always outputs text even if --format json was supplied
		const cliErrRes = await runRolebookCli(["test", "--format", "json", "--unknown-flag"]);
		expect(cliErrRes.exitCode).toBe(2);
		expect(cliErrRes.stdout).toBe("rolebook-fixture-report v1 status=error code=CLI_INVALID\n");

		// 3. Unsupported Bun version fails with RUNTIME_ERROR
		const badBunRes = await runRolebookCli(["test", fixturePath, "--format", "json"], {
			bunVersion: "1.4.4",
		});
		expect(badBunRes.exitCode).toBe(2);
		expect(JSON.parse(badBunRes.stdout)).toEqual(createErrorReport("RUNTIME_ERROR"));

		// 4. Broken stdout exits 2 and writes sanitized diagnostic to stderr
		const brokenOut = {
			write(_chunk: string, cb?: (err?: Error | null) => void): boolean {
				cb?.(new Error("EPIPE"));
				return false;
			},
		};
		let capturedErr = "";
		const customErr = {
			write(chunk: string, cb?: (err?: Error | null) => void): boolean {
				capturedErr += chunk;
				cb?.(null);
				return true;
			},
		};
		const brokenRes = await runRolebookCli(["test", fixturePath], {
			stdout: brokenOut,
			stderr: customErr,
		});
		expect(brokenRes.exitCode).toBe(2);
		expect(capturedErr).toBe("rolebook test error: RUNTIME_ERROR\n");

		// 5. Blocked stdout exceeding flush timeout exits 2
		const blockedOut = {
			write(): boolean {
				return false; // Never invokes callback
			},
		};
		const blockedHelpRes = await runRolebookCli(["--help"], {
			stdout: blockedOut,
			flushTimeoutMs: 20,
		});
		expect(blockedHelpRes.exitCode).toBe(2);

		// 6. Worker timeout kills & reaps worker and emits TIMEOUT (exit 2)
		const tempDir = makeTempDir("workers");
		try {
			const sleepyWorker = join(tempDir, "sleepy-worker.ts");
			writeFileSync(sleepyWorker, "setInterval(() => {}, 1000);\n", "utf8");

			const timeoutRes = await runRolebookCli(
				["test", fixturePath, "--format", "json", "--timeout-ms", "1000"],
				{ workerScriptPath: sleepyWorker },
			);
			expect(timeoutRes.exitCode).toBe(2);
			expect(JSON.parse(timeoutRes.stdout)).toEqual(createErrorReport("TIMEOUT"));

			// 7. Worker stdout/stderr overflow (> 64 KiB) kills worker and emits RUNTIME_ERROR
			const noisyWorker = join(tempDir, "noisy-worker.ts");
			writeFileSync(
				noisyWorker,
				`process.stdout.write("x".repeat(${MAX_WORKER_STDIO_BYTES + 4096}));\n`,
				"utf8",
			);
			const noisyRes = await runRolebookCli(["test", fixturePath, "--format", "json"], {
				workerScriptPath: noisyWorker,
			});
			expect(noisyRes.exitCode).toBe(2);
			expect(JSON.parse(noisyRes.stdout)).toEqual(createErrorReport("RUNTIME_ERROR"));

			// 8. Worker sending duplicate IPC messages fails with RUNTIME_ERROR
			const dupIpcWorker = join(tempDir, "dup-ipc-worker.ts");
			writeFileSync(
				dupIpcWorker,
				'process.on("message", () => { process.send?.({ a: 1 }); process.send?.({ a: 2 }); });\n',
				"utf8",
			);
			const dupIpcRes = await runRolebookCli(["test", fixturePath, "--format", "json"], {
				workerScriptPath: dupIpcWorker,
			});
			expect(dupIpcRes.exitCode).toBe(2);
			expect(JSON.parse(dupIpcRes.stdout)).toEqual(createErrorReport("RUNTIME_ERROR"));

			// 9. SIGINT (130) and SIGTERM (143) cancellation with signal source
			const sigEmitter = new EventEmitter();
			const sigintPromise = runRolebookCli(
				["test", fixturePath, "--format", "json", "--timeout-ms", "5000"],
				{
					workerScriptPath: sleepyWorker,
					signalSource: sigEmitter as never,
				},
			);
			setTimeout(() => {
				sigEmitter.emit("SIGINT");
				// Second signal accelerates kill without changing exit code 130
				sigEmitter.emit("SIGTERM");
			}, 80);
			const sigintRes = await sigintPromise;
			expect(sigintRes.exitCode).toBe(130);
			expect(JSON.parse(sigintRes.stdout)).toEqual(createErrorReport("CANCELLED"));

			const sigtermEmitter = new EventEmitter();
			const sigtermPromise = runRolebookCli(
				["test", fixturePath, "--format", "json", "--timeout-ms", "5000"],
				{
					workerScriptPath: sleepyWorker,
					signalSource: sigtermEmitter as never,
				},
			);
			setTimeout(() => {
				sigtermEmitter.emit("SIGTERM");
			}, 80);
			const sigtermRes = await sigtermPromise;
			expect(sigtermRes.exitCode).toBe(143);
			expect(JSON.parse(sigtermRes.stdout)).toEqual(createErrorReport("CANCELLED"));
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("terminateAndReapChild and runBoundedFixedSubprocess unreaped / overflow edge cases", async () => {
		// Unreaped fake child process
		const fakeUnreapedChild = new EventEmitter() as unknown as ChildProcess;
		Object.assign(fakeUnreapedChild, {
			exitCode: null,
			signalCode: null,
			kill: () => true,
		});
		const reaper = terminateAndReapChild(fakeUnreapedChild, {
			killGraceMs: 10,
			reapWaitMs: 20,
		});
		expect(await reaper.promise).toBe(false);

		// Already exited child resolves true immediately
		const fakeExitedChild = new EventEmitter() as unknown as ChildProcess;
		Object.assign(fakeExitedChild, {
			exitCode: 0,
			signalCode: null,
			kill: () => true,
		});
		expect(await terminateAndReapChild(fakeExitedChild).promise).toBe(true);

		// Subprocess stderr overflow
		const overflowRes = await runBoundedFixedSubprocess({
			command: process.execPath,
			args: ["-e", 'process.stderr.write("e".repeat(2048))'],
			cwd: process.cwd(),
			env: buildSanitizedChildEnv(),
			timeoutMs: 5000,
			maxBytes: 256,
		});
		expect(overflowRes.status).toBe("failed");

		// Subprocess stdout overflow
		const stdoutOverflowRes = await runBoundedFixedSubprocess({
			command: process.execPath,
			args: ["-e", 'process.stdout.write("o".repeat(2048))'],
			cwd: process.cwd(),
			env: buildSanitizedChildEnv(),
			timeoutMs: 5000,
			maxBytes: 256,
		});
		expect(stdoutOverflowRes.status).toBe("failed");

		// Subprocess timeout
		const subTimeoutRes = await runBoundedFixedSubprocess({
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000)"],
			cwd: process.cwd(),
			env: buildSanitizedChildEnv(),
			timeoutMs: 40,
			maxBytes: 1024,
		});
		expect(subTimeoutRes.status).toBe("timeout");
	});

	test("lexical and envelope edge cases reject as INPUT_INVALID", () => {
		const invalid = expect.objectContaining({ code: "INPUT_INVALID" });
		for (const token of ["-", "x", "1x", "1e1000000000"]) {
			expect(() => parseNum(token)).toThrow(invalid);
		}
		expect(parseNum("0e1000000000").value).toBe(0);

		for (const json of [
			'{"a":"\\u12',
			'{"a":"\\ud83d\\uZZZZ"}',
			'{"a":',
			'{"a":falsy}',
			'{"a":nulx}',
		]) {
			expect(() => parseFixtureSuiteBytes(Buffer.from(json))).toThrow(invalid);
		}
		// A raw surrogate pair decoded from valid UTF-8 is accepted.
		expect(parseFixtureSuiteBytes(Buffer.from('{"a":"\u{1F600}"}')).root).toEqual({
			a: "\u{1F600}",
		});

		const parseAndPreflight = (suite: unknown) =>
			preflightFixtureSuite(parseFixtureSuiteBytes(Buffer.from(JSON.stringify(suite))));

		const unknownPolicyKey = cloneSuite();
		unknownPolicyKey.policies[0] = { id: unknownPolicyKey.policies[0].id, extra: 1 };
		expect(() => parseAndPreflight(unknownPolicyKey)).toThrow(invalid);

		const badResource = cloneSuite();
		badResource.cases[0].resource = "not-an-object";
		expect(() => parseAndPreflight(badResource)).toThrow(
			expect.objectContaining({ code: "INPUT_INVALID", caseId: badResource.cases[0].id }),
		);

		const preflighted = preflightFixtureSuite(parseFixtureSuiteBytes(canonicalSuiteBytes));
		expect(() =>
			evaluatePreflightedSuite(
				{ ...preflighted, policies: new Map() },
				{
					suiteDigest: sha256HexBytes(canonicalSuiteBytes),
					metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
				},
			),
		).toThrow(expect.objectContaining({ code: "RUNTIME_ERROR" }));
	});

	test("input open and read failures report INPUT_IO, and worker faults stay closed", () => {
		const dir = makeTempDir("io");
		try {
			mkdirSync(join(dir, "subdir"));
			writeFileSync(join(dir, "suite.json"), canonicalSuiteBytes);
			const inputIo = expect.objectContaining({ code: "INPUT_IO" });
			const nodeHost: FixtureFileHost = {
				platform: process.platform,
				lstatSync,
				openSync,
				readSync,
			};

			expect(() => readRegularFixtureFileOnce("/.", dir)).toThrow(inputIo);
			expect(readRegularFixtureFileOnce("subdir/../suite.json", dir)).toEqual(canonicalSuiteBytes);

			// The file passes lstat and then cannot be opened (removed, swapped, or unreadable).
			const openFails: FixtureFileHost = {
				...nodeHost,
				openSync: () => {
					throw Object.assign(new Error("EACCES"), { code: "EACCES" });
				},
			};
			expect(() => readRegularFixtureFileOnce("suite.json", dir, openFails)).toThrow(inputIo);

			// The path is swapped for a directory between lstat and open.
			const opensDirectory: FixtureFileHost = { ...nodeHost, openSync: () => openSync(dir, "r") };
			expect(() => readRegularFixtureFileOnce("suite.json", dir, opensDirectory)).toThrow(inputIo);

			const readFails: FixtureFileHost = {
				...nodeHost,
				readSync: () => {
					throw Object.assign(new Error("EIO"), { code: "EIO" });
				},
			};
			expect(() => readRegularFixtureFileOnce("suite.json", dir, readFails)).toThrow(inputIo);

			// macOS root firmlinks (/tmp -> /private/tmp) are the only tolerated symlink component.
			const kinds: Record<string, "symlink" | "directory" | "file"> = {
				"/tmp": "symlink",
				"/tmp/work": "directory",
				"/tmp/work/suite.json": "file",
			};
			const darwinHost: FixtureFileHost = {
				platform: "darwin",
				lstatSync: (path) => ({
					isSymbolicLink: () => kinds[path] === "symlink",
					isDirectory: () => kinds[path] === "directory",
					isFile: () => kinds[path] === "file",
				}),
				openSync: () => openSync(join(dir, "suite.json"), "r"),
				readSync,
			};
			expect(readRegularFixtureFileOnce("/tmp/work/suite.json", dir, darwinHost)).toEqual(
				canonicalSuiteBytes,
			);
			expect(() =>
				readRegularFixtureFileOnce("/tmp/work/suite.json", dir, {
					...darwinHost,
					platform: "linux",
				}),
			).toThrow(inputIo);

			// executeWorkerJob maps an open failure to INPUT_IO through the real filesystem path too.
			const job = {
				type: WORKER_JOB_TYPE,
				version: WORKER_PROTOCOL_VERSION,
				inputPath: "subdir/missing.json",
				invocationCwd: dir,
				metadata: { coreVersion: "4.0.0", sourceRevision: null, sourceDirty: null },
			} as const;
			expect(executeWorkerJob(job).report).toEqual(createErrorReport("INPUT_IO"));

			// A job whose inspection throws something unexpected is a RUNTIME_ERROR, never a pass.
			const hostile = new Proxy(
				{},
				{
					getPrototypeOf() {
						throw new Error("hostile");
					},
				},
			);
			expect(executeWorkerJob(hostile as never).report).toEqual(createErrorReport("RUNTIME_ERROR"));

			const runOnce = (raw: unknown, sendError: Error | null = null) => {
				const sent: unknown[] = [];
				const listeners = new Map<string, (msg: unknown) => void>();
				const proc = {
					exitCode: undefined as number | undefined,
					on: (ev: string, fn: (...args: unknown[]) => void) => {
						listeners.set(ev, fn as (msg: unknown) => void);
					},
					send: (msg: unknown, cb?: (err: Error | null) => void) => {
						sent.push(msg);
						cb?.(sendError);
						return true;
					},
					disconnect: () => {},
				};
				runWorkerProcess(proc);
				listeners.get("message")?.(raw);
				return { sent, proc };
			};
			const runtimeError = expect.objectContaining({ report: createErrorReport("RUNTIME_ERROR") });

			expect(runOnce("x".repeat(MAX_IPC_PAYLOAD_BYTES + 1)).sent).toEqual([runtimeError]);
			expect(runOnce("not-json{").sent).toEqual([runtimeError]);
			const objectJob = runOnce({ ...job });
			expect(objectJob.sent).toEqual([
				expect.objectContaining({ report: createErrorReport("INPUT_IO") }),
			]);
			expect(objectJob.proc.exitCode).toBeUndefined();
			expect(runOnce(JSON.stringify(job), new Error("channel closed")).proc.exitCode).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("supervision stays bounded when a child never closes or cannot be reaped", async () => {
		const fakeSpawn = (onKill: (child: EventEmitter) => void): typeof spawn => {
			const impl = () => {
				const child = new EventEmitter();
				Object.assign(child, {
					exitCode: null,
					signalCode: null,
					stdout: new PassThrough(),
					stderr: new PassThrough(),
					kill: () => {
						onKill(child);
						return true;
					},
				});
				return child as unknown as ChildProcess;
			};
			return impl as unknown as typeof spawn;
		};

		// The child exits when killed, but a descendant keeps its pipes open: `close` never fires.
		const exitsWithoutClose = fakeSpawn((child) => {
			queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
		});
		const neverClosed = await runBoundedFixedSubprocess({
			command: "git",
			args: ["status"],
			cwd: process.cwd(),
			env: buildSanitizedChildEnv(),
			timeoutMs: 20,
			maxBytes: 256,
			spawnImpl: exitsWithoutClose,
		});
		expect(neverClosed.status).toBe("timeout");

		// A signal arrives while a metadata subprocess that ignores SIGTERM and SIGKILL is running.
		const signals = new EventEmitter();
		const startedAt = performance.now();
		const pending = runRolebookCli(
			["test", CANONICAL_FIXTURE_PATH, "--format", "json", "--timeout-ms", "30000"],
			{ signalSource: signals as never, spawnImpl: fakeSpawn(() => {}) },
		);
		setTimeout(() => signals.emit("SIGTERM"), 20);
		const unreaped = await pending;
		expect(unreaped.exitCode).toBe(2);
		expect(JSON.parse(unreaped.stdout)).toEqual(createErrorReport("RUNTIME_ERROR"));
		expect(performance.now() - startedAt).toBeLessThan(3000);
	});

	test("the Bun pin comes from packageManager and a mismatch names the required version", async () => {
		const { repoRoot } = deriveScriptPaths();
		const pinned = /^bun@(.+)$/.exec(
			(
				JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
					packageManager: string;
				}
			).packageManager,
		)?.[1];

		const dir = makeTempDir("manifest");
		try {
			const manifest = { name: "@rolebook/core", version: "4.0.0", packageManager: "bun@9.9.9" };
			writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
			expect(readAndVerifyRootManifest(dir, "9.9.9")).toEqual({
				coreVersion: "4.0.0",
				pinnedBunVersion: "9.9.9",
			});
			expect(() => readAndVerifyRootManifest(dir, "9.9.8")).toThrow(/pins bun@9\.9\.9/);
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify({ ...manifest, packageManager: "npm@1" }),
			);
			expect(() => readAndVerifyRootManifest(dir, "9.9.9")).toThrow(/does not pin a Bun version/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const wrongRuntime = await runRolebookCli(
			["test", CANONICAL_FIXTURE_PATH, "--format", "json"],
			{
				bunVersion: "0.0.1",
			},
		);
		expect(wrongRuntime.exitCode).toBe(2);
		expect(JSON.parse(wrongRuntime.stdout)).toEqual(createErrorReport("RUNTIME_ERROR"));
		expect(wrongRuntime.stderr).toBe(
			`rolebook test error: RUNTIME_ERROR (requires bun@${pinned})\n`,
		);
	});

	test("a real output stream that fails is reported with exit 2, never an uncaught error", async () => {
		// A Node.js stream that fails a write calls the write callback and then emits `error`. A stub
		// with only `write` never does the second part, so these cases use real Writable streams.
		const failing = () =>
			new Writable({
				write(_chunk, _encoding, callback) {
					callback(new Error("EPIPE: broken pipe"));
				},
			});
		const capture = () => {
			let text = "";
			return {
				stream: {
					write(chunk: string, callback?: (error?: Error | null) => void): boolean {
						text += chunk;
						callback?.(null);
						return true;
					},
				},
				text: () => text,
			};
		};
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

		// Usage output to a closed pipe.
		const helpErr = capture();
		const help = await runRolebookCli(["--help"], { stdout: failing(), stderr: helpErr.stream });
		await settle();
		expect(help.exitCode).toBe(2);
		expect(helpErr.text()).toBe("rolebook test error: RUNTIME_ERROR\n");

		// A passing suite whose report cannot be written still exits 2, not 0.
		const reportErr = capture();
		const report = await runRolebookCli(["test", CANONICAL_FIXTURE_PATH, "--format", "json"], {
			stdout: failing(),
			stderr: reportErr.stream,
		});
		await settle();
		expect(report.exitCode).toBe(2);
		expect(reportErr.text()).toBe("rolebook test error: RUNTIME_ERROR\n");

		// Both streams closed: there is nowhere to write the diagnostic, and the exit code holds.
		const bothClosed = await runRolebookCli(["--help"], { stdout: failing(), stderr: failing() });
		await settle();
		expect(bothClosed.exitCode).toBe(2);

		// A stream that is destroyed mid-write emits `error` without calling the write callback.
		// The write fails on that event, long before the flush timeout.
		const destroyed = new Writable({
			write() {
				this.destroy(new Error("destroyed mid-write"));
			},
		});
		const startedAt = performance.now();
		expect(await writeBoundedStream(destroyed, "report", 5000)).toBe(false);
		expect(performance.now() - startedAt).toBeLessThan(1000);

		// A healthy real stream is still written in full.
		const chunks: string[] = [];
		const healthy = new Writable({
			write(chunk, _encoding, callback) {
				chunks.push(String(chunk));
				callback();
			},
		});
		expect(await writeBoundedStream(healthy, "report")).toBe(true);
		expect(chunks.join("")).toBe("report");
	});
});
