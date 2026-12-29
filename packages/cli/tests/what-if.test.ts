import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthorizer, definePolicy } from "@rolebook/core";
import {
	createGuardedAuthorizer,
	createGuardrails,
	type GuardedCheckEvent,
	recordFrom,
} from "@rolebook/guardrails";
import { resolveServerConfig } from "../src/config.js";
import { CliError } from "../src/io.js";
import { createMcpHandler } from "../src/mcp/server.js";
import { loadGuardrails, loadMigrate, loadPeer } from "../src/peers.js";
import {
	agentJsonPath,
	buildWhatIf,
	guardrailSources,
	readJsonFile,
	type PolicySection,
	type WhatIfReport,
} from "../src/what-if.js";
import { BASE_URL, OWNER_TOKEN, run } from "./harness.js";
import { project } from "./temp.js";
import {
	ATTESTED,
	BASELINE,
	CANDIDATE,
	CHECKS,
	DECISIONS,
	GUARDRAIL,
	MATCHING_SHADOW,
	record,
	request,
	SAME_CHECKS,
	SHADOW,
} from "./what-if-fixtures.js";

const FILES = {
	"baseline.json": BASELINE,
	"candidate.json": CANDIDATE,
	"checks.json": CHECKS,
	"same.json": SAME_CHECKS,
	"guardrail.json": GUARDRAIL,
	"decisions.json": DECISIONS,
	"shadow.json": SHADOW,
	"matching.json": MATCHING_SHADOW,
};

const CORE = ["--baseline", "baseline.json", "--candidate", "candidate.json", "--checks"];
const GUARD = [
	"--guardrail",
	"guardrail.json",
	"--decisions",
	"decisions.json",
	"--since",
	"2026-11-01",
	"--until",
	"2026-11-03",
];

function whatIf(dir: string, ...args: string[]) {
	return run(["what-if", ...args], { cwd: dir });
}

function mcp(options: { readonly cwd: string; readonly policyPath?: string }) {
	const handle = createMcpHandler({
		config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
		readOnly: true,
		cwd: options.cwd,
		fetch: async () => {
			throw new Error("what_if_report must not call the server");
		},
		...(options.policyPath === undefined ? {} : { policyPath: options.policyPath }),
	});
	let id = 0;
	return async (args: unknown) => {
		id += 1;
		const answer = (await handle({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name: "what_if_report", arguments: args },
		})) as { result: { structuredContent: any; isError: boolean; content: { text: string }[] } };
		return answer.result;
	};
}

describe("what-if: the report", () => {
	test("combines every section, in text and JSON, and exits 1 on impact", async () => {
		const dir = project(FILES);
		const args = [...CORE, "checks.json", ...GUARD, "--shadow", "shadow.json"];
		const text = await whatIf(dir, ...args);
		expect(text.code).toBe(1);
		expect(text.stderr).toBe("");
		const lines = text.stdout.split("\n");
		expect(lines).toContain("What if baseline.json became candidate.json");
		expect(lines).toContain(
			"Policy impact: 5 checks, 4 changed (1 gained, 2 lost, 1 with a new code)",
		);
		expect(lines).toContain(
			"  + #1 viewer updates: user:vic project:update on project:p1: NOT_GRANTED → ALLOWED",
		);
		expect(lines).toContain("  - #2: user:eve project:update on project:p1: ALLOWED → NOT_GRANTED");
		expect(lines).toContain(
			"  ~ #3 suspended reads: user:sam project:read on project:p1: NOT_GRANTED → EXPLICIT_DENY",
		);
		expect(lines).toContain(
			"  - #4 editor reads a field: user:eve project:read on project:p1 (field title): ALLOWED → EXPLICIT_DENY",
		);
		expect(lines).toContain(
			"  4 records in the window (1 outside it), 3 allowed by Rolebook, 2 matched",
		);
		// Newest first.
		expect(lines.filter((line) => line.startsWith("  block d"))).toEqual([
			"  block d3 2026-11-02T00:00:00Z: user:vic project:update on project:p1",
			"  block d1 2026-11-01T10:00:00Z: user:vic project:update on project:p1",
		]);
		expect(lines).toContain(
			"  Cutover: not ready (false_allow_unexplained, false_allow_disposition_missing, noncomparable_disposition_missing)",
		);
		expect(lines.at(-2)).toBe("Impact found.");

		const json = await whatIf(dir, ...args, "--json");
		expect(json.code).toBe(1);
		const report = JSON.parse(json.stdout) as WhatIfReport;
		expect(report).toMatchObject({
			format: "rolebook.what-if/1",
			impact: true,
			policy: {
				status: "ok",
				impact: true,
				baseline: { path: "baseline.json", version: "1.0.0" },
				candidate: { path: "candidate.json", version: "2.0.0" },
				checks: 5,
				unchanged: 1,
				gained: 1,
				lost: 2,
				codeChanged: 1,
			},
			guardrail: {
				status: "ok",
				impact: true,
				tenantId: "tenant_a",
				since: "2026-11-01T00:00:00.000Z",
				until: "2026-11-03T00:00:00.000Z",
				outsideWindow: 1,
				simulation: { policyId: "block-updates", scanned: 4, considered: 3, matched: 2 },
			},
			shadow: {
				status: "ok",
				impact: true,
				path: "shadow.json",
				report: { runId: "run-1", compared: 2, counts: { false_allow: 1, noncomparable: 1 } },
				cutover: { ready: false, falseDenyBudget: 0 },
			},
		});
		const policy = report.policy as PolicySection;
		expect(policy.changes.map((change) => [change.index, change.change])).toEqual([
			[1, "gained"],
			[2, "lost"],
			[3, "code_changed"],
			[4, "lost"],
		]);
		expect(policy.changes[3]?.field).toBe("title");
		expect(policy.changes[1]?.name).toBeUndefined();
		// The candidate digest is the one the shadow comparison reports for the same policy.
		expect(report.shadow.status === "ok" && report.shadow.report.policyDigest).toBe(
			policy.candidate.digest,
		);
	});

	test("identical inputs give byte-identical output", async () => {
		const dir = project(FILES);
		const args = [...CORE, "checks.json", ...GUARD, "--shadow", "shadow.json", "--json"];
		const first = await whatIf(dir, ...args);
		const second = await whatIf(dir, ...args);
		expect(second.stdout).toBe(first.stdout);
		const text = [...CORE, "checks.json", ...GUARD, "--shadow", "shadow.json"];
		expect((await whatIf(dir, ...text)).stdout).toBe((await whatIf(dir, ...text)).stdout);
	});

	test("skips the optional sections and exits 0 without impact", async () => {
		const dir = project(FILES);
		const text = await whatIf(dir, ...CORE, "same.json");
		expect(text.code).toBe(0);
		expect(text.stdout).toContain("Policy impact: 1 checks, 0 changed");
		expect(text.stdout).toContain(
			"Guardrail simulation: skipped. No guardrail policy, decision records and window were given.",
		);
		expect(text.stdout).toContain(
			"Shadow comparison: skipped. No shadow comparison samples were given.",
		);
		expect(text.stdout.endsWith("No impact found.\n")).toBe(true);
		const json = JSON.parse((await whatIf(dir, ...CORE, "same.json", "--json")).stdout);
		expect(json.impact).toBe(false);
		expect(json.policy.changes).toEqual([]);
		expect(json.guardrail).toEqual({
			status: "skipped",
			impact: false,
			reason: "No guardrail policy, decision records and window were given",
		});
		expect(json.shadow).toMatchObject({ status: "skipped", impact: false });
	});

	test("sections that run and find nothing keep the exit status 0", async () => {
		const dir = project({
			...FILES,
			"reads.json": {
				tenantId: "tenant_a",
				records: [record("r1", "2026-11-01T01:00:00Z", { permission: "project:read" })],
			},
			"versionless.json": { ...BASELINE, version: undefined },
		});
		const result = await whatIf(
			dir,
			"--baseline",
			"versionless.json",
			"--candidate",
			"baseline.json",
			"--checks",
			"same.json",
			"--guardrail",
			"guardrail.json",
			"--decisions",
			"reads.json",
			"--since",
			"2026-11-01T00:00:00Z",
			"--until",
			"2026-11-02",
			"--shadow",
			"matching.json",
		);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("baseline (no version)");
		expect(result.stdout).toContain(
			"  1 records in the window (0 outside it), 1 allowed by Rolebook, 0 matched",
		);
		expect(result.stdout).toContain("  Cutover: ready");
		expect(result.stdout).toContain("No impact found.");
	});

	test("a Rolebook error and an acknowledged false allow are reported", async () => {
		const dir = project({
			...FILES,
			"errors.json": {
				...SHADOW,
				maxSamples: 1,
				falseDenyBudget: 3,
				samples: [
					...SHADOW.samples,
					{ request: { subject: 1 }, legacy: "allow", comparability: ATTESTED },
				],
				dispositions: {
					false_allow: "Intended: viewers may now update",
					noncomparable: "Legacy had no answer",
					rolebook_error_legacy_allow: "Malformed sample",
				},
				explainedFalseAllows: [{ runId: "run-1", policyDigest: "0".repeat(64), sampleId: 2 }],
			},
		});
		const result = await whatIf(dir, ...CORE, "same.json", "--shadow", "errors.json", "--json");
		expect(result.code).toBe(1);
		const report = JSON.parse(result.stdout);
		expect(report.shadow.report.counts.rolebook_error_legacy_allow).toBe(1);
		expect(report.shadow.report.dropped.rolebook_error_legacy_allow).toBe(1);
		expect(report.shadow.cutover.falseDenyBudget).toBe(3);
		// The acknowledgment names another digest, so it does not count.
		expect(report.shadow.cutover.blockers).toContain("false_allow_unexplained");
		const text = await whatIf(dir, ...CORE, "same.json", "--shadow", "errors.json");
		expect(text.stdout).toContain("  1 Rolebook errors, 1 not comparable");
	});

	test("an acknowledged run is ready for cutover but still shows its mismatch", async () => {
		const dir = project(FILES);
		const first = JSON.parse(
			(await whatIf(dir, ...CORE, "same.json", "--shadow", "shadow.json", "--json")).stdout,
		);
		const digest = first.shadow.report.policyDigest as string;
		const acknowledged = project({
			...FILES,
			"ack.json": {
				...SHADOW,
				dispositions: { false_allow: "Intended", noncomparable: "No legacy answer" },
				explainedFalseAllows: [{ runId: "run-1", policyDigest: digest, sampleId: 2 }],
			},
		});
		const report = JSON.parse(
			(await whatIf(acknowledged, ...CORE, "same.json", "--shadow", "ack.json", "--json")).stdout,
		);
		expect(report.shadow.cutover).toEqual({ ready: true, blockers: [], falseDenyBudget: 0 });
		expect(report.shadow.impact).toBe(true);
	});

	test("text output escapes control characters from the input files", async () => {
		const dir = project({
			...FILES,
			"named.json": {
				checks: [{ name: "evil\u001b[2J\u202e", request: request("vic", "viewer", "update") }],
			},
		});
		const text = await whatIf(dir, ...CORE, "named.json");
		expect(text.stdout).toContain("evil\\u{1b}[2J\\u{202e}");
		expect(text.stdout).not.toContain("\u001b");
		const json = await whatIf(dir, ...CORE, "named.json", "--json");
		expect(json.stdout).not.toContain("\u202e");
		expect(JSON.parse(json.stdout).policy.changes[0].name).toBe("evil\u001b[2J\u202e");
	});
});

describe("what-if: arguments", () => {
	test("help, and the command in the command list", async () => {
		const help = await run(["what-if", "--help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toContain("Usage: rolebook what-if");
		expect(help.stdout).toContain("Exit status: 0 no impact, 1 impact found");
		expect((await run(["--help"])).stdout).toContain("what-if         Report what a policy change");
	});

	test("usage errors exit 2", async () => {
		const dir = project(FILES);
		const cases: [string[], string][] = [
			[[], "Give a baseline, a candidate and checks, or an impact preview, or both"],
			[["--json"], "Give a baseline, a candidate and checks, or an impact preview, or both"],
			[
				["--candidate", "candidate.json", "--checks", "checks.json"],
				"--baseline, --candidate, --checks go together: give all three or none",
			],
			[["--baseline", "baseline.json", "--impact", "impact.json"], "go together"],
			[
				["--impact", "impact.json", "--shadow", "shadow.json"],
				"The shadow comparison needs the baseline, candidate and checks",
			],
			[[...CORE, "checks.json", "extra"], "Unexpected argument extra"],
			[
				[...CORE, "checks.json", "--guardrail", "guardrail.json"],
				"--guardrail, --decisions, --since, --until go together: give all four or none",
			],
			[[...CORE, "checks.json", "--since", "2026-11-01", "--until", "2026-11-02"], "go together"],
			[
				[...CORE, "checks.json", ...GUARD.slice(0, 5), "yesterday", ...GUARD.slice(6)],
				"--since must be a real date",
			],
			[[...CORE, "checks.json", ...GUARD.slice(0, 7), "2026-02-30"], "--until must be a real date"],
			[
				[...CORE, "checks.json", ...GUARD.slice(0, 7), "2026-11-01"],
				"--until must be later than --since",
			],
		];
		for (const [args, message] of cases) {
			const result = await whatIf(dir, ...args);
			expect({ args, code: result.code }).toEqual({ args, code: 2 });
			expect(result.stderr).toContain(message);
			expect(result.stdout).toBe("");
		}
	});

	test("guardrailSources returns nothing for nothing", () => {
		expect(
			guardrailSources(
				{ guardrail: undefined, decisions: undefined, since: undefined, until: undefined },
				(name) => name,
			),
		).toBeUndefined();
	});

	test("policies load as for policy diff, modules and --export included", async () => {
		const dir = project({
			...FILES,
			"candidate.mjs": `export const next = ${JSON.stringify(CANDIDATE)};`,
		});
		const result = await whatIf(
			dir,
			"--baseline",
			"baseline.json",
			"--candidate",
			"candidate.mjs",
			"--export",
			"next",
			"--checks",
			"checks.json",
			"--json",
		);
		expect(result.code).toBe(1);
		expect(JSON.parse(result.stdout).policy.candidate.version).toBe("2.0.0");
		const missing = await whatIf(
			dir,
			"--baseline",
			"nope.json",
			"--candidate",
			"candidate.json",
			"--checks",
			"checks.json",
		);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("No policy file at nope.json");
	});
});

describe("what-if: inputs fail closed", () => {
	const big = `{"checks":[],"pad":"${"x".repeat(4 * 1024 * 1024)}"}`;
	const files: Record<string, string | object> = {
		...FILES,
		"array.json": [1],
		"unknown.json": { checks: [], extra: 1 },
		"empty.json": { checks: [] },
		"notarray.json": { checks: {} },
		"toomany.json": `{"checks":[${Array(10_001).fill("{}").join(",")}]}`,
		"entrykey.json": { checks: [{ request: {}, why: 1 }] },
		"norequest.json": { checks: [{ name: "x" }] },
		"requestarray.json": { checks: [{ request: [] }] },
		"badname.json": { checks: [{ name: "", request: {} }] },
		"repeat.json": '{"checks":[],"checks":[]}',
		"broken.json": "{",
		"big.json": big,
		"checks.txt": "{}",
		"dir.json/inner": "x",
	};

	test("a malformed checks file is refused", async () => {
		const dir = project(files);
		writeFileSync(join(dir, "latin1.json"), Buffer.from([0x7b, 0xff, 0x7d]));
		const cases: [string, string][] = [
			["array.json", "array.json must be an object"],
			["unknown.json", 'unknown.json has an unknown key "extra"'],
			["empty.json", "empty.json: checks is empty"],
			["notarray.json", "notarray.json: checks must be an array"],
			["toomany.json", "toomany.json: checks has more than 10000 entries"],
			["entrykey.json", 'entrykey.json: checks[0] has an unknown key "why"'],
			["norequest.json", "norequest.json: checks[0] needs request"],
			["requestarray.json", "requestarray.json: checks[0].request must be an object"],
			["badname.json", "badname.json: checks[0].name must be a string of 1 to 200 characters"],
			["repeat.json", "repeat.json is not valid JSON, or repeats a key"],
			["broken.json", "broken.json is not valid JSON"],
			["big.json", "big.json is larger than 4 MiB"],
			["latin1.json", "latin1.json is not UTF-8 text"],
			["checks.txt", "checks.txt: use a .json file"],
			["dir.json", "dir.json is not a file"],
			["missing.json", "No file at missing.json"],
		];
		for (const [file, message] of cases) {
			const result = await whatIf(dir, ...CORE, file);
			expect({ file, code: result.code }).toEqual({ file, code: 2 });
			expect(result.stderr).toContain(message);
		}
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a FIFO and an unreadable file are refused without hanging",
		async () => {
			const dir = project(FILES);
			execFileSync("mkfifo", [join(dir, "fifo.json")]);
			const fifo = await whatIf(dir, ...CORE, "fifo.json");
			expect(fifo.code).toBe(2);
			expect(fifo.stderr).toContain("fifo.json is not a file");
			writeFileSync(join(dir, "locked.json"), "{}");
			chmodSync(join(dir, "locked.json"), 0o000);
			const locked = await whatIf(dir, ...CORE, "locked.json");
			expect(locked.stderr).toContain("locked.json could not be read");
		},
	);

	test("malformed decision records are refused, in the window or not", async () => {
		const base = record("x", "2020-01-01T00:00:00Z");
		const variants: [Record<string, unknown>, string][] = [
			[{ tenantId: "tenant_b" }, "records[0].tenantId is not the file's tenantId"],
			[{ id: "" }, "records[0].id must be a string"],
			[{ at: "yesterday" }, "records[0].at must be an RFC 3339 time"],
			[{ at: 5 }, "records[0].at must be an RFC 3339 time"],
			[{ subject: { type: "user" } }, "records[0].subject needs id"],
			[{ subject: { type: 1, id: "a" } }, "records[0].subject.type must be a string"],
			[{ subject: { type: "user", id: "" } }, "records[0].subject.id must be a string"],
			[
				{ subject: { type: "user", id: "a", attributes: [] } },
				"records[0].subject.attributes must be an object",
			],
			[
				{ subject: { type: "user", id: "a", attributes: { mfa: true } }, extra: 1 },
				'unknown key "extra"',
			],
			[{ principals: {} }, "records[0].principals must be an array"],
			[{ principals: [{ type: "team" }] }, "records[0].principals[0] needs id"],
			[{ permission: 3 }, "records[0].permission must be a string"],
			[{ field: "" }, "records[0].field must be a string"],
			[{ field: "f".repeat(513) }, "records[0].field must be a string of 1 to 512 characters"],
			[{ resource: { ref: { type: "p", id: "1" } } }, "records[0].resource needs ancestors"],
			[
				{ resource: { ref: { type: "p", id: "1" }, ancestors: [{}], attributes: {} } },
				"records[0].resource.ancestors[0] needs type",
			],
			[
				{ resource: { ref: { type: "p", id: "1" }, ancestors: [], attributes: null } },
				"records[0].resource.attributes must be an object",
			],
			[{ context: "x" }, "records[0].context must be an object"],
			[{ dropped: ["everything"] }, "records[0].dropped names an unknown fact bag"],
			[{ coreAllowed: "yes" }, "records[0].coreAllowed must be true or false"],
			[{ code: "MAYBE" }, "records[0].code is not a decision code"],
			[{ code: "EXPLICIT_DENY" }, "records[0].code does not match coreAllowed"],
			[{ coreAllowed: false }, "records[0].code does not match coreAllowed"],
			[{ coreAllowed: false, code: "BLOCKED" }, "records[0].code does not match coreAllowed"],
			[
				{ coreAllowed: false, code: "NOT_GRANTED", enforced: ["block-updates"] },
				"records[0] lists guardrails for a check Core denied",
			],
			[
				{ coreAllowed: false, code: "NOT_GRANTED", monitored: ["block-updates"] },
				"records[0] lists guardrails for a check Core denied",
			],
			[{ enforced: [1] }, "records[0].enforced[0] must be a string"],
			[{ monitored: "x" }, "records[0].monitored must be an array"],
		];
		const files: Record<string, object> = { ...FILES };
		variants.forEach(([change], index) => {
			files[`d${index}.json`] = { tenantId: "tenant_a", records: [{ ...base, ...change }] };
		});
		files["notenant.json"] = { records: [] };
		files["norecords.json"] = { tenantId: "tenant_a", records: "x" };
		files["withfield.json"] = {
			tenantId: "tenant_a",
			records: [
				{
					...base,
					field: "title",
					subject: { type: "user", id: "a", attributes: { mfa: true } },
					principals: [{ type: "team", id: "t" }],
				},
			],
		};
		files["longfield.json"] = {
			tenantId: "tenant_a",
			records: [129, 512].map((length) => ({
				...base,
				id: `field-${length}`,
				field: `${"f".repeat(100)}.${"g".repeat(length - 101)}`,
			})),
		};
		const dir = project(files);
		const guard = (decisions: string) => [
			...CORE,
			"same.json",
			"--guardrail",
			"guardrail.json",
			"--decisions",
			decisions,
			"--since",
			"2026-11-01",
			"--until",
			"2026-11-03",
		];
		for (const [index, [, message]] of variants.entries()) {
			const result = await whatIf(dir, ...guard(`d${index}.json`));
			expect({ index, code: result.code }).toEqual({ index, code: 2 });
			expect(result.stderr).toContain(message);
		}
		expect((await whatIf(dir, ...guard("notenant.json"))).stderr).toContain(
			"notenant.json needs tenantId",
		);
		expect((await whatIf(dir, ...guard("norecords.json"))).stderr).toContain(
			"norecords.json: records must be an array",
		);
		const fine = await whatIf(dir, ...guard("withfield.json"), "--json");
		expect(fine.code).toBe(0);
		expect(JSON.parse(fine.stdout).guardrail.outsideWindow).toBe(1);
		// Core checks a field path of up to 512 characters, so a record can hold one.
		const longest = await whatIf(dir, ...guard("longfield.json"), "--json");
		expect({ code: longest.code, stderr: longest.stderr }).toEqual({ code: 0, stderr: "" });
		expect(JSON.parse(longest.stdout).guardrail.outsideWindow).toBe(2);
	});

	test("a denial recorded for a request over Core's limits does not stop the replay", async () => {
		const refs = (type: string, length: number) =>
			Array.from({ length }, (_, index) => ({ type, id: `${index}` }));
		const target = { type: "project", id: "p1" };
		const requests: [string, Record<string, unknown>, Record<string, unknown>][] = [
			["INVALID_SUBJECT", { subject: { type: "user", id: "" } }, {}],
			["INVALID_SUBJECT", { subject: { type: "user", id: "a".repeat(200) } }, {}],
			["INVALID_SUBJECT", { subject: { type: "", id: "a" } }, {}],
			["INVALID_SUBJECT", { principals: refs("team", 65) }, {}],
			["INVALID_REQUEST", {}, { permission: "" }],
			["INVALID_REQUEST", {}, { field: "f".repeat(513) }],
			[
				"RESOURCE_MISMATCH",
				{},
				{ resource: { ref: target, ancestors: refs("project", 65), attributes: {} } },
			],
		];
		const events: GuardedCheckEvent[] = [];
		const guarded = createGuardedAuthorizer(
			createAuthorizer(definePolicy(BASELINE as never)),
			createGuardrails({ format: "rolebook.guardrails/1", policies: [] }),
			{ tenantId: "tenant_a", onDecision: (event) => void events.push(event) },
		);
		for (const [, binding, check] of requests)
			guarded
				.bind({ subject: { type: "user", id: "vic" }, assignments: [], ...binding } as never)
				.check({
					permission: "project:read",
					resource: { ref: target, ancestors: [], attributes: {} },
					...check,
				} as never);
		const denials = events.map((event, index) => ({
			...recordFrom(event, { id: `denied-${index}` }),
			at: "2026-11-01T12:00:00Z",
		}));
		expect(denials.map(({ code }) => code)).toEqual(requests.map(([code]) => code as never));
		const dir = project({
			...FILES,
			"denials.json": { tenantId: "tenant_a", records: [...denials, ...DECISIONS.records] },
			"malformed.json": {
				tenantId: "tenant_a",
				records: [{ ...denials[0], subject: { type: "user", id: 1 } }],
			},
		});
		const guard = GUARD.map((value) => (value === "decisions.json" ? "denials.json" : value));
		const before = await whatIf(dir, ...CORE, "same.json", ...GUARD, "--json");
		const after = await whatIf(dir, ...CORE, "same.json", ...guard, "--json");
		expect(after.stderr).toBe("");
		const simulation = JSON.parse(before.stdout).guardrail.simulation;
		expect(JSON.parse(after.stdout).guardrail.simulation).toEqual({
			...simulation,
			scanned: simulation.scanned + denials.length,
		});
		const malformed = GUARD.map((value) => (value === "decisions.json" ? "malformed.json" : value));
		expect((await whatIf(dir, ...CORE, "same.json", ...malformed)).stderr).toContain(
			"records[0].subject.id must be a string",
		);
	});

	test("a guardrail failure is accepted whether Core allowed or denied the check", async () => {
		const guardrails = createGuardrails({ format: "rolebook.guardrails/1", policies: [] });
		const authorizer = createAuthorizer(definePolicy(BASELINE as never));
		const records = ["read", "update"].map((action) => {
			const check = request("vic", "viewer", action);
			const { subject, resource, permission } = check;
			const decision = guardrails.decide({
				decision: authorizer.check(check as never),
				subject,
				resource,
				now: new Date("2026-11-01T12:00:00Z"),
				unknown: true,
			} as never);
			const at = "2026-11-01T12:00:00Z";
			const event = { tenantId: "tenant_a", at, subject, permission, resource, decision };
			return recordFrom(event as never, { id: action });
		});
		expect(records.map(({ code, coreAllowed }) => [code, coreAllowed])).toEqual([
			["GUARDRAIL_ERROR", true],
			["GUARDRAIL_ERROR", false],
		]);
		const dir = project({ ...FILES, "decisions.json": { tenantId: "tenant_a", records } });
		const result = await whatIf(dir, ...CORE, "same.json", ...GUARD, "--json");
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout).guardrail.simulation.scanned).toBe(2);
	});

	test("an invalid guardrail policy is refused with its code", async () => {
		const dir = project({ ...FILES, "bad-guardrail.json": { ...GUARDRAIL, id: "Not Valid" } });
		const result = await whatIf(
			dir,
			...CORE,
			"same.json",
			...GUARD.slice(0, 1),
			"bad-guardrail.json",
			...GUARD.slice(2),
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toMatch(
			/bad-guardrail\.json is not a valid guardrail policy \([A-Z_]+\)/,
		);
	});

	test("malformed shadow input is refused", async () => {
		const sample = SHADOW.samples[0];
		const variants: [Record<string, unknown>, string][] = [
			[{ runId: "has space" }, "runId must be 1 to 128 letters"],
			[{ runId: 7 }, "runId must be 1 to 128 letters"],
			[{ maxSamples: 0 }, "maxSamples must be a whole number from 1 to 10000"],
			[{ maxSamples: 1.5 }, "maxSamples must be a whole number"],
			[{ samples: {} }, "samples must be an array"],
			[{ samples: [{ ...sample, extra: 1 }] }, 'samples[0] has an unknown key "extra"'],
			[{ samples: [{ ...sample, request: "x" }] }, "samples[0].request must be an object"],
			[
				{ samples: [{ ...sample, comparability: null }] },
				"samples[0].comparability must be an object",
			],
			[
				{ samples: [{ ...sample, legacy: "maybe" }] },
				'samples[0].legacy must be "allow", "deny" or "unknown"',
			],
			[{ falseDenyBudget: -1 }, "falseDenyBudget must be a whole number"],
			[{ dispositions: { match_allow: "x" } }, 'dispositions has an unknown key "match_allow"'],
			[{ dispositions: { false_allow: "" } }, "dispositions.false_allow must be a string"],
			[{ explainedFalseAllows: {} }, "explainedFalseAllows must be an array"],
			[
				{ explainedFalseAllows: [{ runId: "r", policyDigest: "d" }] },
				"explainedFalseAllows[0] needs sampleId",
			],
			[
				{ explainedFalseAllows: [{ runId: "r", policyDigest: "d", sampleId: 0 }] },
				"explainedFalseAllows[0].sampleId must be a whole number",
			],
			[{ unknown: true }, 'has an unknown key "unknown"'],
		];
		const files: Record<string, object> = { ...FILES, "norun.json": { samples: [] } };
		variants.forEach(([change], index) => {
			files[`s${index}.json`] = { ...SHADOW, ...change };
		});
		const dir = project(files);
		for (const [index, [, message]] of variants.entries()) {
			const result = await whatIf(dir, ...CORE, "same.json", "--shadow", `s${index}.json`);
			expect({ index, code: result.code }).toEqual({ index, code: 2 });
			expect(result.stderr).toContain(message);
		}
		expect((await whatIf(dir, ...CORE, "same.json", "--shadow", "norun.json")).stderr).toContain(
			"norun.json needs runId",
		);
	});

	test("readJsonFile reads a JSON value", async () => {
		const dir = project({ "a.json": { ok: true } });
		expect(await readJsonFile("a.json", dir)).toEqual({ ok: true });
	});
});

describe("what-if: optional peers", () => {
	const notFound = (name: string) => () =>
		Promise.reject({
			code: "ERR_MODULE_NOT_FOUND",
			message: `Cannot find package '${name}' imported from x`,
		});

	test("a missing peer is MISSING_PEER, any other failure PEER_FAILED", async () => {
		await expect(loadGuardrails(notFound("@rolebook/guardrails"))).rejects.toMatchObject({
			code: "MISSING_PEER",
			message: expect.stringContaining(
				"The guardrail simulation needs the @rolebook/guardrails package",
			),
		});
		await expect(loadMigrate(notFound("@rolebook/migrate"))).rejects.toMatchObject({
			code: "MISSING_PEER",
			message: expect.stringContaining(
				"The migration shadow comparison needs the @rolebook/migrate",
			),
		});
		// A missing package that is not the peer itself is a broken peer, not a missing one.
		await expect(loadMigrate(notFound("@rolebook/core"))).rejects.toMatchObject({
			code: "PEER_FAILED",
		});
		await expect(loadPeer("x", "y", () => Promise.reject(undefined))).rejects.toMatchObject({
			code: "PEER_FAILED",
			message: "The installed x package could not be loaded",
		});
		expect(typeof (await loadGuardrails()).simulateGuardrail).toBe("function");
		expect(typeof (await loadMigrate()).createShadowComparison).toBe("function");
	});

	test("the peer is checked before any input is read", async () => {
		const readers = {
			policy: () => Promise.reject(new Error("read")),
			json: () => Promise.reject(new Error("read")),
		};
		const missing = () =>
			Promise.reject(new CliError("MISSING_PEER", "The guardrail simulation needs it"));
		const sources = {
			offline: { baseline: "a.json", candidate: "b.json", checks: "c.json" },
			guardrail: {
				policy: "g.json",
				decisions: "d.json",
				since: new Date(0),
				until: new Date(1),
			},
		};
		await expect(buildWhatIf(sources, readers, { guardrails: missing })).rejects.toMatchObject({
			code: "MISSING_PEER",
		});
		await expect(
			buildWhatIf({ ...sources, guardrail: undefined, shadow: "s.json" } as never, readers, {
				migrate: missing,
			}),
		).rejects.toMatchObject({ code: "MISSING_PEER" });
	});

	test("a guardrail peer failure that is not a policy error names no code", async () => {
		const dir = project(FILES);
		const readers = {
			policy: async (path: string) => (await import("../src/policy-file.js")).loadPolicy(path, dir),
			json: (path: string) => readJsonFile(path, dir),
		};
		const failing = async () => ({
			simulateGuardrail: () => {
				throw new TypeError("boom");
			},
		});
		await expect(
			buildWhatIf(
				{
					offline: {
						baseline: "baseline.json",
						candidate: "candidate.json",
						checks: "same.json",
					},
					guardrail: {
						policy: "guardrail.json",
						decisions: "decisions.json",
						since: new Date("2026-11-01T00:00:00Z"),
						until: new Date("2026-11-03T00:00:00Z"),
					},
				},
				readers,
				{ guardrails: failing },
			),
		).rejects.toMatchObject({
			code: "GUARDRAIL_INVALID",
			message: "guardrail.json is not a valid guardrail policy",
		});
	});
});

describe("what-if: MCP tool", () => {
	test("is listed read-only and answers with the same report as --json", async () => {
		const dir = project(FILES);
		const handle = createMcpHandler({
			config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
			readOnly: true,
			cwd: dir,
		});
		const tools = ((await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result
			.tools as any[];
		const tool = tools.find((entry) => entry.name === "what_if_report");
		expect(tool.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(tool.inputSchema.additionalProperties).toBe(false);
		expect(tool.inputSchema.required).toEqual([]);

		const call = mcp({ cwd: dir });
		const answer = await call({
			baseline: "baseline.json",
			candidate: "candidate.json",
			checks: "checks.json",
			guardrail: "guardrail.json",
			decisions: "decisions.json",
			since: "2026-11-01",
			until: "2026-11-03",
			shadow: "shadow.json",
		});
		expect(answer.isError).toBe(false);
		const cli = await whatIf(
			dir,
			...CORE,
			"checks.json",
			...GUARD,
			"--shadow",
			"shadow.json",
			"--json",
		);
		expect(answer.structuredContent).toEqual(JSON.parse(cli.stdout));
		expect(JSON.parse(answer.content[0]?.text as string)).toEqual(answer.structuredContent);
	});

	test("the baseline defaults to ROLEBOOK_POLICY, and is required without it", async () => {
		const dir = project({
			...FILES,
			"policy.mjs": `export const policy = ${JSON.stringify(BASELINE)};`,
		});
		const configured = mcp({ cwd: dir, policyPath: "policy.mjs" });
		const answer = await configured({ candidate: "candidate.json", checks: "same.json" });
		expect(answer.structuredContent).toMatchObject({
			impact: false,
			policy: { baseline: { path: "policy.mjs", version: "1.0.0" } },
		});
		// An agent cannot name a module, not even the configured one.
		expect(
			(
				await configured({
					baseline: "policy.mjs" as never,
					candidate: "candidate.json",
					checks: "same.json",
				})
			).structuredContent.code,
		).toBe("INVALID_ARGUMENTS");
		const none = await mcp({ cwd: dir })({ candidate: "candidate.json", checks: "same.json" });
		expect(none.isError).toBe(true);
		expect(none.structuredContent).toMatchObject({
			code: "INVALID_ARGUMENTS",
			message: "Give baseline, or configure ROLEBOOK_POLICY for this server",
		});
	});

	test("refuses absolute, escaping, linked-out and non-JSON paths", async () => {
		const outside = project({ "secret.json": BASELINE, "code.mjs": "export default 1;" });
		const dir = project({ ...FILES, "sub/inner.json": SAME_CHECKS, "bad.json": "{" });
		symlinkSync(join(outside, "secret.json"), join(dir, "linked.json"));
		symlinkSync(join(outside, "code.mjs"), join(dir, "code.json"));
		mkdirSync(join(dir, "nested"));
		const call = mcp({ cwd: dir });
		const base = { baseline: "baseline.json", candidate: "candidate.json", checks: "same.json" };
		const refused: [Record<string, string>, string, string][] = [
			[
				{ checks: join(dir, "same.json") },
				"PATH_REFUSED",
				"relative to the server's working directory",
			],
			[{ checks: "../escape.json" }, "PATH_REFUSED", "leaves the server's working directory"],
			[
				{ checks: "sub/../../escape.json" },
				"PATH_REFUSED",
				"leaves the server's working directory",
			],
			[
				{ baseline: "linked.json" },
				"PATH_REFUSED",
				"a link leads out of the server's working directory",
			],
			[{ checks: "missing.json" }, "INPUT_NOT_FOUND", "No file at missing.json"],
			[{ checks: "code.mjs" }, "INVALID_ARGUMENTS", "has the wrong format"],
			[{ shadow: "C:\\x.json" }, "PATH_REFUSED", "relative"],
			[{ checks: "nested/../" }, "INVALID_ARGUMENTS", "has the wrong format"],
			[{ guardrail: "guardrail.json" }, "USAGE", "guardrail, decisions, since, until go together"],
		];
		for (const [change, code, message] of refused) {
			const answer = await call({ ...base, ...change });
			expect({ change, code: answer.structuredContent.code }).toEqual({ change, code });
			expect(answer.structuredContent.message).toContain(message);
			expect(answer.isError).toBe(true);
		}
		// An error about a file names it as the agent wrote it, not by the server's own path.
		const bad = await call({ ...base, checks: "bad.json" });
		expect(bad.structuredContent.message).toBe("bad.json is not valid JSON, or repeats a key");
		const badPolicy = await call({ ...base, candidate: "bad.json" });
		expect(badPolicy.structuredContent.message).toBe(
			"bad.json is not valid JSON: the document ends early",
		);
		expect(JSON.stringify(badPolicy.structuredContent)).not.toContain(dir);
		const inner = await call({ ...base, checks: "sub/inner.json" });
		expect(inner.structuredContent.policy.checks).toBe(1);
		const since = await call({
			...base,
			guardrail: "guardrail.json",
			decisions: "decisions.json",
			since: "not a date",
			until: "2026-11-03",
		});
		expect(since.structuredContent.message).toBe(
			"since must be a real date (2026-11-01) or an RFC 3339 time (2026-11-01T00:00:00Z)",
		);
	});

	test("agentJsonPath refuses what the schema cannot see", async () => {
		const outside = project({ "code.mjs": "export default 1;" });
		const dir = project({ "a.json": {} });
		symlinkSync(join(outside, "code.mjs"), join(dir, "code.json"));
		symlinkSync(join(dir, "a.json"), join(dir, "a-link.json"));
		const refusal = (path: string) =>
			agentJsonPath(path, dir).then(
				() => "accepted",
				(error: CliError) => `${error.code}: ${error.message}`,
			);
		expect(await refusal("a.mjs")).toBe("PATH_REFUSED: a.mjs: only .json files are read");
		expect(await refusal("a\0.json")).toContain("PATH_REFUSED");
		expect(await refusal("code.json")).toBe(
			"PATH_REFUSED: code.json: a link leads out of the server's working directory",
		);
		expect(await refusal("a-link.json")).toBe("accepted");
		const inside = project({ "code.mjs": "export default 1;" });
		symlinkSync(join(inside, "code.mjs"), join(inside, "code.json"));
		expect(await agentJsonPath("code.json", inside).catch((error: CliError) => error.message)).toBe(
			"code.json: a link leads to a file that is not .json",
		);
	});
});
