import { describe, expect, test } from "bun:test";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveServerConfig } from "../src/config.js";
import { createMcpHandler } from "../src/mcp/server.js";
import { loadPolicy } from "../src/policy-file.js";
import { buildWhatIf, readJsonFile } from "../src/what-if.js";
import { BASE_URL, OWNER_TOKEN, run } from "./harness.js";
import { project } from "./temp.js";
import {
	BASELINE,
	CANDIDATE,
	CANDIDATE_WITHOUT_EDITOR,
	CHECKS,
	IMPACT,
	QUIET_IMPACT,
	request,
	SAME_CHECKS,
	SHADOW,
} from "./what-if-fixtures.js";

const FILES = {
	"baseline.json": BASELINE,
	"candidate.json": CANDIDATE,
	"checks.json": CHECKS,
	"same.json": SAME_CHECKS,
	"impact.json": IMPACT,
	"quiet.json": QUIET_IMPACT,
	"shadow.json": SHADOW,
};
const OFFLINE = ["--baseline", "baseline.json", "--candidate", "candidate.json", "--checks"];

function whatIf(dir: string, ...args: string[]) {
	return run(["what-if", ...args], { cwd: dir });
}

function mcp(options: { readonly cwd: string; readonly policyPath?: string }) {
	const handle = createMcpHandler({
		config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
		readOnly: true,
		cwd: options.cwd,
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
		})) as { result: { structuredContent: any; isError: boolean } };
		return answer.result;
	};
}

describe("what-if: checks a policy cannot read fail closed", () => {
	test("a malformed request is an error under either side, never no impact", async () => {
		const dir = project({
			...FILES,
			"typo.json": {
				checks: [
					{ request: request("vic", "viewer", "read") },
					{ name: "typo", request: { subjekt: { type: "user", id: "vic" } } },
				],
			},
			"empty-request.json": { checks: [{ request: {} }] },
			"dropped.json": CANDIDATE_WITHOUT_EDITOR,
			"editor.json": {
				checks: [{ name: "editor reads", request: request("eve", "editor", "read") }],
			},
		});
		const typo = await whatIf(dir, ...OFFLINE, "typo.json");
		expect(typo.code).toBe(2);
		expect(typo.stdout).toBe("");
		expect(typo.stderr).toMatch(
			/typo\.json: check #1 \("typo"\) is refused by the baseline as INVALID_[A-Z]+; fix the check, or remove it/,
		);
		const empty = await whatIf(dir, ...OFFLINE, "empty-request.json");
		expect(empty.code).toBe(2);
		expect(empty.stderr).toMatch(/check #0 is refused by the baseline as INVALID_[A-Z]+/);
		// A role the candidate drops: valid under the baseline, UNKNOWN_ROLE under the candidate.
		const dropped = await whatIf(
			dir,
			"--baseline",
			"baseline.json",
			"--candidate",
			"dropped.json",
			"--checks",
			"editor.json",
		);
		expect(dropped.code).toBe(2);
		expect(dropped.stderr).toContain(
			'editor.json: check #0 ("editor reads") is refused by the candidate as UNKNOWN_ROLE',
		);
	});
});

describe("what-if: numbers and peers fail closed", () => {
	test("negative zero is not a whole number here", async () => {
		const dir = project(FILES);
		writeFileSync(join(dir, "minus-zero.json"), '{"runId":"r1","samples":[],"falseDenyBudget":-0}');
		const result = await whatIf(dir, ...OFFLINE, "same.json", "--shadow", "minus-zero.json");
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("minus-zero.json: falseDenyBudget must be a whole number");
	});

	test("a shadow peer that throws becomes a clean error without its text", async () => {
		const dir = project(FILES);
		const readers = {
			policy: (path: string) => loadPolicy(path, dir),
			json: (path: string) => readJsonFile(path, dir),
		};
		const sources = {
			offline: { baseline: "baseline.json", candidate: "candidate.json", checks: "same.json" },
			shadow: "shadow.json",
		};
		const throwing = (where: "create" | "assess") => async () => ({
			createShadowComparison: () => {
				if (where === "create") throw new TypeError("secret detail \u001b[2J");
				return { compare: () => {}, report: () => ({}) as never };
			},
			assessCutover: () => {
				throw new TypeError("secret detail");
			},
		});
		for (const where of ["create", "assess"] as const) {
			const error = await buildWhatIf(sources, readers, { migrate: throwing(where) }).catch(
				(caught: Error) => caught,
			);
			expect(error).toMatchObject({
				code: "SHADOW_INVALID",
				message: "shadow.json: the shadow comparison refused this input",
			});
		}
	});
});

describe("what-if: the server impact preview", () => {
	test("counts distinct subjects by type and id separately for gains and losses", async () => {
		const gain = IMPACT.changes[0] as (typeof IMPACT.changes)[number];
		const loss = IMPACT.changes[1] as (typeof IMPACT.changes)[number];
		const changes = [
			gain,
			{ ...gain, resource: { type: "project", id: "p2" } },
			{ ...gain, subject: { type: "team", id: gain.subject.id } },
			{ ...loss, subject: gain.subject },
		];
		const summary = { ...IMPACT.summary, grantsGained: 3, subjectsGaining: 2 };
		const dir = project({
			"valid.json": { ...IMPACT, changes, summary },
			"gains.json": { ...QUIET_IMPACT, summary: { ...QUIET_IMPACT.summary, subjectsGaining: 1 } },
			"losses.json": { ...IMPACT, changes, summary: { ...summary, subjectsLosing: 0 } },
			"duplicate.json": { ...IMPACT, changes, summary: { ...summary, subjectsGaining: 3 } },
		});
		const valid = await whatIf(dir, "--impact", "valid.json", "--json");
		expect(valid.code).toBe(1);
		expect(JSON.parse(valid.stdout).impactPreview.summary).toEqual(summary);
		const call = mcp({ cwd: dir });
		for (const impact of ["gains.json", "losses.json", "duplicate.json"]) {
			const result = await whatIf(dir, "--impact", impact);
			expect(result).toMatchObject({ code: 2, stdout: "" });
			expect(result.stderr).toContain("summary does not match its changes");
			expect(await call({ impact })).toMatchObject({
				isError: true,
				structuredContent: { code: "INPUT_INVALID" },
			});
		}
	});

	test("is its own section, alone or beside the offline checks", async () => {
		const dir = project(FILES);
		const text = await whatIf(dir, "--impact", "impact.json");
		expect(text.code).toBe(1);
		const lines = text.stdout.split("\n");
		expect(lines[0]).toBe(
			"Policy impact: skipped. No baseline, candidate and sample checks were given.",
		);
		expect(lines).toContain(
			`Server impact preview: impact.json, generation 7 (sha256:aaaaaaaaaaaa) to sha256:bbbbbbbbbbbb, every named pair`,
		);
		expect(lines).toContain(
			"  4 pairs evaluated: 1 grants gained, 1 lost (1 subjects gaining, 1 losing)",
		);
		expect(lines).toContain(
			"  + user:vic update (project:update) on project:p1: NOT_GRANTED → ALLOWED",
		);
		expect(lines).toContain(
			"  - user:eve management.members (project:manage_members) on project:p1: ALLOWED → NOT_GRANTED",
		);
		expect(lines).toContain("  2 not evaluable (1 subject ineligible, 1 resource not found)");
		expect(lines).toContain("  Custom roles losing availability: custom:auditor");

		const json = JSON.parse((await whatIf(dir, "--impact", "impact.json", "--json")).stdout);
		expect(json.policy).toEqual({
			status: "skipped",
			impact: false,
			reason: "No baseline, candidate and sample checks were given",
		});
		expect(json.impactPreview).toEqual({
			status: "ok",
			impact: true,
			path: "impact.json",
			active: IMPACT.active,
			candidate: IMPACT.candidate,
			exhaustive: true,
			summary: IMPACT.summary,
			changes: IMPACT.changes,
			unevaluableCount: { total: 2, SUBJECT_INELIGIBLE: 1, RESOURCE_NOT_FOUND: 1 },
			unevaluable: IMPACT.unevaluable,
			customRolesLosingAvailability: ["custom:auditor"],
		});

		const both = JSON.parse(
			(await whatIf(dir, ...OFFLINE, "same.json", "--impact", "quiet.json", "--json")).stdout,
		);
		expect(both.policy.status).toBe("ok");
		expect(both.impactPreview).toMatchObject({ status: "ok", impact: false, exhaustive: false });
		expect(both.impact).toBe(false);
		const quiet = await whatIf(dir, ...OFFLINE, "same.json", "--impact", "quiet.json");
		expect(quiet.code).toBe(0);
		expect(quiet.stdout).toContain("  Custom roles losing availability: none");
		expect(quiet.stdout).toContain("a sample");
		// Without --impact the section is skipped and the offline report is unchanged.
		const offline = JSON.parse((await whatIf(dir, ...OFFLINE, "checks.json", "--json")).stdout);
		expect(offline.impactPreview).toEqual({
			status: "skipped",
			impact: false,
			reason: "No server impact preview was given",
		});
	});

	test("each of unevaluable pairs and lost custom roles alone is impact", async () => {
		const dir = project({
			...FILES,
			"unevaluable.json": { ...QUIET_IMPACT, unevaluable: IMPACT.unevaluable },
			"roles.json": { ...QUIET_IMPACT, customRolesLosingAvailability: ["custom:x"] },
		});
		expect((await whatIf(dir, "--impact", "unevaluable.json")).code).toBe(1);
		expect((await whatIf(dir, "--impact", "roles.json")).code).toBe(1);
		expect((await whatIf(dir, "--impact", "quiet.json")).code).toBe(0);
	});

	test("identical inputs give byte-identical output, and MCP answers the same report", async () => {
		const dir = project(FILES);
		const args = [...OFFLINE, "checks.json", "--impact", "impact.json", "--json"];
		const first = await whatIf(dir, ...args);
		expect((await whatIf(dir, ...args)).stdout).toBe(first.stdout);
		const text = ["--impact", "impact.json"];
		expect((await whatIf(dir, ...text)).stdout).toBe((await whatIf(dir, ...text)).stdout);
		const call = mcp({ cwd: dir });
		const answer = await call({
			baseline: "baseline.json",
			candidate: "candidate.json",
			checks: "checks.json",
			impact: "impact.json",
		});
		expect(answer.structuredContent).toEqual(JSON.parse(first.stdout));
		const alone = await call({ impact: "impact.json" });
		expect(alone.structuredContent).toEqual(
			JSON.parse((await whatIf(dir, "--impact", "impact.json", "--json")).stdout),
		);
	});

	test("a malformed or failed preview is refused", async () => {
		const change = IMPACT.changes[0] as (typeof IMPACT.changes)[number];
		const variants: [unknown, string][] = [
			[
				{ ok: false, code: "VERSION_NOT_FOUND" },
				"the server's impact preview did not run (VERSION_NOT_FOUND)",
			],
			[{ ok: false, code: "SOMETHING" }, "the server's impact preview did not run"],
			[{ ok: false, code: "VERSION_CORRUPT", extra: 1 }, 'has an unknown key "extra"'],
			[{ ...IMPACT, code: "DONE" }, 'ok must be true and code "PREVIEWED"'],
			[{ ...IMPACT, ok: "yes" }, 'ok must be true and code "PREVIEWED"'],
			[{ ...IMPACT, extra: 1 }, 'has an unknown key "extra"'],
			[
				{ ...IMPACT, active: { generation: "7", digest: "abc" } },
				"active.digest must be a sha256: policy digest",
			],
			[
				{ ...IMPACT, active: { generation: "", digest: IMPACT.active.digest } },
				"active.generation must be a string",
			],
			[{ ...IMPACT, candidate: { digest: 5 } }, "candidate.digest must be a sha256: policy digest"],
			[{ ...IMPACT, exhaustive: "yes" }, "exhaustive must be true or false"],
			[{ ...IMPACT, changes: {} }, "changes must be an array"],
			[
				{ ...IMPACT, changes: [{ ...change, after: change.before }] },
				"changes[0] does not change a decision",
			],
			[
				{ ...IMPACT, changes: [{ ...change, before: { allowed: 1, code: "X" } }] },
				"changes[0].before.allowed must be true or false",
			],
			[{ ...IMPACT, changes: [{ ...change, label: "" }] }, "changes[0].label must be a string"],
			[
				{ ...IMPACT, changes: [{ ...change, subject: { type: "user" } }] },
				"changes[0].subject needs id",
			],
			[
				{ ...IMPACT, unevaluable: [{ subject: { type: "u", id: "1" }, reason: "GONE" }] },
				"unevaluable[0].reason must be SUBJECT_INELIGIBLE or RESOURCE_NOT_FOUND",
			],
			[
				{
					...IMPACT,
					unevaluable: [
						{ subject: { type: "u", id: "1" }, resource: {}, reason: "RESOURCE_NOT_FOUND" },
					],
				},
				"unevaluable[0].resource needs type",
			],
			[
				{ ...IMPACT, summary: { ...IMPACT.summary, grantsGained: 2 } },
				"summary does not match its changes",
			],
			[
				{ ...IMPACT, summary: { ...IMPACT.summary, grantsLost: 0 } },
				"summary does not match its changes",
			],
			[
				{ ...IMPACT, summary: { ...IMPACT.summary, pairsEvaluated: -1 } },
				"summary.pairsEvaluated must be a whole number",
			],
			[
				{ ...IMPACT, customRolesLosingAvailability: ["auditor"] },
				"customRolesLosingAvailability[0] must be a custom: role label",
			],
			[[], "must be an object"],
		];
		const files: Record<string, unknown> = { ...FILES };
		variants.forEach(([value], index) => {
			files[`i${index}.json`] = value;
		});
		const dir = project(files as Record<string, object>);
		for (const [index, [, message]] of variants.entries()) {
			const result = await whatIf(dir, "--impact", `i${index}.json`);
			expect({ index, code: result.code }).toEqual({ index, code: 2 });
			expect(result.stderr).toContain(message);
		}
	});
});

describe("what-if: MCP baselines and the impact path", () => {
	test("only a defaulted baseline skips the path checks", async () => {
		const outside = project({ "policy.json": BASELINE });
		const outsidePolicy = join(outside, "policy.json");
		const dir = project(FILES);
		// The operator's ROLEBOOK_POLICY may live outside cwd; an agent's path may not.
		symlinkSync(outsidePolicy, join(dir, "policy.json"));
		const call = mcp({ cwd: dir, policyPath: outsidePolicy });
		const defaulted = await call({ candidate: "candidate.json", checks: "same.json" });
		expect(defaulted.isError).toBe(false);
		expect(defaulted.structuredContent.policy.baseline.path).toBe(outsidePolicy);
		const explicitOutside = await call({
			baseline: outsidePolicy,
			candidate: "candidate.json",
			checks: "same.json",
		});
		expect(explicitOutside.structuredContent.code).toBe("PATH_REFUSED");
		const explicit = await call({
			baseline: "policy.json",
			candidate: "candidate.json",
			checks: "same.json",
		});
		expect(explicit.structuredContent).toMatchObject({
			code: "PATH_REFUSED",
			message: "policy.json: a link leads out of the server's working directory",
		});
		// A link leading out as candidate goes through the checks too.
		const candidate = await call({ candidate: "policy.json", checks: "same.json" });
		expect(candidate.structuredContent.code).toBe("PATH_REFUSED");
	});

	test("the impact path follows the same rules, and the offline inputs go together", async () => {
		const dir = project(FILES);
		const call = mcp({ cwd: dir, policyPath: "baseline.json" });
		expect((await call({ impact: "../impact.json" })).structuredContent.code).toBe("PATH_REFUSED");
		expect((await call({ impact: "impact.mjs" })).structuredContent.code).toBe("INVALID_ARGUMENTS");
		// ROLEBOOK_POLICY is not used when no offline comparison is asked for.
		const alone = await call({ impact: "impact.json" });
		expect(alone.structuredContent.policy.status).toBe("skipped");
		expect((await call({ checks: "same.json" })).structuredContent).toMatchObject({
			code: "USAGE",
			message: "baseline, candidate, checks go together: give all three or none",
		});
		expect((await call({ baseline: "baseline.json" })).structuredContent.code).toBe("USAGE");
		expect((await call({})).structuredContent).toMatchObject({
			code: "USAGE",
			message: "Give a baseline, a candidate and checks, or an impact preview, or both",
		});
	});
});
