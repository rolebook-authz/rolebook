/* global process */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { select } from "./affected.mjs";
import { expected, gate, GROUPS, JOBS, readSelection } from "./gate.mjs";
import { groupEvent, queueRepository } from "./queue-fixture.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url), "utf8"));
const manifests = {};
for (const [folder, config] of Object.entries(policy.components))
	if (config.manifest)
		manifests[folder] = JSON.parse(readFileSync(join(root, config.manifest), "utf8"));

/** What `needs.affected.outputs` holds for these paths. The runner drops empty outputs. */
const outputsFor = (paths) =>
	Object.fromEntries(
		Object.entries(select(paths, policy, manifests))
			.map(([name, value]) => [
				name,
				typeof value === "object" ? JSON.stringify(value) : String(value),
			])
			.filter(([, value]) => value !== ""),
	);

const ALWAYS = ["affected", "verify", "docs", "verify-decision"];
const EXPERIMENTS = ["experiment-184", "experiment-206", "experiment-230", "experiment-workflow"];
const PACKAGES = ["verify-core", "verify-consumers", "runtimes"];
const SHARDS = ["verify-workspaces-postgres", "verify-workspaces"];
const BASE = "0123456789abcdef0123456789abcdef01234567";
// Written out by hand, so a wrong rule in gate.mjs cannot agree with itself.
const FIXTURES = {
	"full pull request": {
		event: "pull_request",
		// A pull request can also select every component without being a full run.
		independent: "full",
		paths: [".github/workflows/ci.yml"],
		succeed: Object.keys(JOBS),
		docs: { lint: "skipped", verify: "success" },
	},
	"manual full run": {
		event: "workflow_dispatch",
		paths: null,
		succeed: Object.keys(JOBS).filter(
			(job) => !["changeset-check", "cedar-evidence"].includes(job),
		),
		docs: { lint: "skipped", verify: "success" },
	},
	"empty diff": {
		event: "pull_request",
		paths: [],
		succeed: [...ALWAYS, "changeset-check"],
		docs: { lint: "skipped", verify: "skipped" },
	},
	"docs only": {
		event: "pull_request",
		paths: ["docs/MAINTAINING.md"],
		succeed: [...ALWAYS, "changeset-check"],
		docs: { lint: "success", verify: "success" },
	},
	"core only": {
		event: "pull_request",
		paths: ["tests/v4-a.test.ts"],
		succeed: [...ALWAYS, "changeset-check", "verify-core", "experiment-184", "authoring-operators"],
		docs: { lint: "skipped", verify: "skipped" },
	},
	"SDK stage program only": {
		event: "pull_request",
		paths: ["scripts/release/published/container/stage.py"],
		succeed: [
			...ALWAYS,
			"changeset-check",
			"verify-core",
			"experiment-184",
			"authoring-operators",
			"sdk-python",
			"sdk-go",
			"sdk-rust",
		],
		docs: { lint: "skipped", verify: "skipped" },
	},
	"experiments only": {
		event: "pull_request",
		paths: ["experiments/rolebook-184/reproduce.ts"],
		succeed: [...ALWAYS, "changeset-check", ...EXPERIMENTS],
		docs: { lint: "skipped", verify: "skipped" },
	},
	"Go SDK only": {
		event: "pull_request",
		paths: ["sdks/go/client.go"],
		succeed: [...ALWAYS, "changeset-check", "sdk-go"],
		docs: { lint: "skipped", verify: "skipped" },
	},
	"Core source": {
		event: "pull_request",
		// A dependency change selects nothing that this change does not.
		independent: "g1",
		paths: ["src/authorizer.ts"],
		succeed: Object.keys(JOBS).filter((job) => job !== "cedar-evidence"),
		docs: { lint: "success", verify: "success" },
	},
	"Cedar evidence": {
		event: "pull_request",
		independent: "g1",
		paths: ["verification/comparison/cedar/results/summary.md"],
		succeed: Object.keys(JOBS),
		docs: { lint: "success", verify: "success" },
	},
	"React source": {
		event: "pull_request",
		// The core job already runs, so the same selection with a dependency change is valid too.
		independent: "g1",
		paths: ["packages/react/src/index.ts"],
		// The example that the Workflow experiment uses builds on React through Better Auth.
		succeed: [...ALWAYS, "changeset-check", ...PACKAGES, ...SHARDS, "experiment-workflow"],
		docs: { lint: "success", verify: "success" },
	},
	"Better Auth source": {
		event: "pull_request",
		independent: "g1",
		paths: ["packages/better-auth/src/index.ts"],
		succeed: [...ALWAYS, "changeset-check", ...PACKAGES, ...SHARDS, "experiment-workflow"],
		docs: { lint: "success", verify: "success" },
	},
};
// A merge group runs the same jobs as a pull request with the same change.
for (const [name, fixture] of Object.entries(FIXTURES))
	if (fixture.event === "pull_request")
		FIXTURES[`${name} (merge group)`] = { ...fixture, event: "merge_group" };

function run({ event, paths, succeed, docs }) {
	const needs = Object.fromEntries(
		Object.keys(JOBS).map((job) => [
			job,
			{ result: succeed.includes(job) ? "success" : "skipped", outputs: {} },
		]),
	);
	needs.affected.outputs = outputsFor(paths);
	if (event !== "workflow_dispatch") needs.affected.outputs.base = BASE;
	needs.docs.outputs = { ...docs };
	return { event, needs, policy };
}

for (const [name, fixture] of Object.entries(FIXTURES)) {
	test(`${name}: the gate passes only when every job has its expected result`, () => {
		assert.deepEqual(gate(run(fixture)), []);
		for (const job of Object.keys(JOBS)) {
			const wanted = fixture.succeed.includes(job) ? "success" : "skipped";
			for (const result of ["success", "failure", "cancelled", "skipped", undefined]) {
				if (result === wanted) continue;
				const changed = run(fixture);
				changed.needs[job].result = result;
				assert.deepEqual(gate(changed), [`${job}: expected ${wanted}, got ${result}`]);
			}
			const missing = run(fixture);
			delete missing.needs[job];
			assert.ok(gate(missing).includes(`${job}: missing from the gate's needs`), job);
		}
	});

	test(`${name}: a successful docs job must report the work it was selected for`, () => {
		for (const [step, label] of [
			["lint", "docs lint"],
			["verify", "docs verification"],
		]) {
			const wanted = fixture.docs[step];
			for (const outcome of ["success", "failure", "cancelled", "skipped", undefined]) {
				if (outcome === wanted) continue;
				const changed = run(fixture);
				changed.needs.docs.outputs[step] = outcome;
				assert.deepEqual(gate(changed), [`${label}: expected ${wanted}, got ${outcome}`]);
			}
		}
	});

	test(`${name}: a missing, malformed or contradictory flag is refused`, () => {
		for (const flag of ["full", ...GROUPS]) {
			const valid = run(fixture).needs.affected.outputs[flag];
			const flipped = valid === "true" ? "false" : "true";
			const values = [undefined, "", "TRUE", "1", " true"];
			if (flag !== fixture.independent) values.push(flipped);
			for (const value of values) {
				const changed = run(fixture);
				changed.needs.affected.outputs[flag] = value;
				assert.throws(() => gate(changed), /^Error: Output /, `${flag}=${value}`);
			}
		}
	});
}

test("a missing, malformed or unexpected base is refused", () => {
	const refused = {
		pull_request: [
			undefined,
			"",
			"main",
			BASE.slice(1),
			`${BASE}0`,
			BASE.toUpperCase(),
			` ${BASE}`,
		],
		workflow_dispatch: [BASE, "main"],
	};
	refused.merge_group = refused.pull_request;
	for (const [name, fixture] of Object.entries(FIXTURES))
		for (const value of refused[fixture.event]) {
			const changed = run(fixture);
			changed.needs.affected.outputs.base = value;
			assert.throws(() => gate(changed), /^Error: Output base must be /, `${name}: ${value}`);
		}
	const manual = run(FIXTURES["manual full run"]);
	manual.needs.affected.outputs.base = "";
	assert.deepEqual(gate(manual), []);
});

test("the fixtures select what they are named after", () => {
	const scopes = Object.fromEntries(
		Object.entries(FIXTURES).map(([name, { paths }]) => [name, select(paths, policy, manifests)]),
	);
	const components = Object.keys(policy.components).sort();
	assert.deepEqual(scopes["full pull request"].selected, components);
	assert.deepEqual(scopes["manual full run"].selected, components);
	assert.deepEqual(scopes["empty diff"].selected, []);
	assert.deepEqual(scopes["docs only"].selected, ["scripts/docs"]);
	assert.deepEqual(scopes["core only"].selected, []);
	assert.equal(scopes["core only"].core, true);
	assert.equal(scopes["core only"].experiment_184, true);
	assert.deepEqual(scopes["experiments only"].selected, ["experiments"]);
	assert.deepEqual(scopes["Go SDK only"].selected, ["sdks/go"]);
	assert.equal(scopes["React source"].selected.length, 8);
	assert.ok(scopes["React source"].selected.includes("examples/developer-lab"));
	assert.equal(scopes["docs only"].g15, false);
	assert.equal(scopes["React source"].postgres, true);
});

test("full with an implied flag false is refused", () => {
	for (const flag of GROUPS) {
		const changed = run(FIXTURES["full pull request"]);
		changed.needs.affected.outputs[flag] = "false";
		assert.throws(() => gate(changed), {
			message: `Output ${flag} is false, but the selection makes it true`,
		});
	}
});

test("a malformed or inconsistent selection is refused", () => {
	const refuse = (name, change, message) => {
		const changed = run(FIXTURES[name]);
		Object.assign(changed.needs.affected.outputs, change);
		assert.throws(() => gate(changed), message, `${name}: ${JSON.stringify(change)}`);
	};
	const all = JSON.stringify(Object.keys(policy.components).sort());
	for (const value of [undefined, "", "[", "undefined"])
		refuse("docs only", { selected: value }, /^Error: Output selected is not JSON/);
	for (const value of [
		"null",
		"{}",
		'"scripts/docs"',
		"[1]",
		'[["scripts/docs"]]',
		'["unknown"]',
		'["scripts/docs","scripts/docs"]',
		'["skills","scripts/docs"]',
		'[ "scripts/docs" ]',
	])
		refuse("docs only", { selected: value }, /^Error: Output selected is not a sorted/);
	// The workflow compares this exact text, so another spelling would start the runtime job.
	refuse("experiments only", { selected: '["experiments" ]' }, /not a sorted list/);

	refuse("docs only", { selected: "[]" }, /^Error: Output \w+ is /);
	refuse("React source", { selected: "[]" }, /^Error: Output \w+ is /);
	refuse("empty diff", { selected: '["scripts/docs"]' }, /^Error: Output \w+ is /);
	refuse("full pull request", { selected: "[]" }, /does not list every component/);
	refuse("full pull request", { selected: '["skills"]' }, /does not list every/);
	refuse("docs only", { full: "true" }, /does not list every component/);
	refuse("docs only", { selected: all }, /^Error: Output \w+ is false/);
	refuse("React source", { selected: '["packages/react"]' }, /^Error: Output /);

	for (const name of ["docs only", "core only", "Go SDK only", "React source", "full pull request"])
		for (const value of [undefined, "", "not-a-core-path"])
			refuse(name, { paths: value }, /^Error: Output paths is /);
	refuse("empty diff", { paths: "scripts/docs" }, /^Error: Output paths is /);
	refuse("docs only", { paths: "scripts/docs tests" }, /^Error: Output paths is /);
	refuse("core only", { paths: "tests tests" }, /^Error: Output paths is /);
	refuse("core only", { paths: "tests unknown" }, /^Error: Output paths is /);
});

test("the gate accepts every selection the selector makes", () => {
	const paths = [
		...Object.keys(policy.components).map((folder) =>
			folder === "." ? "src/a.ts" : `${folder}/a`,
		),
		...Object.keys(policy.components).map((folder) => join(folder, "package.json")),
		...Object.keys(policy.inputs),
		".github/dependabot.yml",
		"AGENTS.md",
		"LICENSE",
		"internal/package.json",
		"patches/a.patch",
		"docs/site/package.json",
		"tests/v4-a.test.ts",
		"verification/decision/run.ts",
	];
	for (const path of paths)
		for (const others of [[], ["README.md"], ["sdks/rust/Cargo.lock"]])
			assert.doesNotThrow(() => readSelection(outputsFor([path, ...others]), policy), path);
	// A dependency change that selects no component is valid: g1 alone starts the core job.
	const dependency = outputsFor(["internal/package.json"]);
	assert.equal(dependency.selected, "[]");
	assert.equal(dependency.g1, "true");
	const outputs = { ...dependency, base: BASE };
	const results = expected({ event: "pull_request", outputs, policy });
	assert.equal(results["verify-core"], "success");
	// g15 follows g1, so runtimes checks the changed dependency graph too.
	assert.equal(results.runtimes, "success");
});

test("the gate accepts what the selector writes to GITHUB_OUTPUT", (t) => {
	const scratch = mkdtempSync(join(tmpdir(), "rolebook-gate-"));
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();

		// Two queued pull requests: the first changes CI, the second only docs.
		const files = Object.values(policy.components).flatMap(({ manifest }) => manifest ?? []);
		const queue = queueRepository(
			t,
			Object.fromEntries(
				[".github/ci/affected.json", ...files].map((file) => [
					file,
					readFileSync(join(root, file)),
				]),
			),
		);
		const first = queue.branch(queue.main, { ".github/dependabot.yml": "changed" });
		const second = queue.branch(queue.main, { "docs/MAINTAINING.md": "changed" });
		const ahead = queue.merge(queue.main, first);
		const group = groupEvent(queue.merge(ahead, second), ahead);

		for (const [name, payload, base, cwd = root] of [
			["manual full run", {}, ""],
			["empty diff", { pull_request: { base: { sha: head } } }, head],
			["docs only (merge group)", group, ahead, queue.cwd],
		]) {
			const event = join(scratch, "event.json");
			const output = join(scratch, "output");
			writeFileSync(event, JSON.stringify(payload));
			writeFileSync(output, "");
			const env = {
				PATH: process.env.PATH,
				GITHUB_EVENT_NAME: FIXTURES[name].event,
				GITHUB_EVENT_PATH: event,
				GITHUB_OUTPUT: output,
			};
			const selector = join(root, ".github/ci/affected.mjs");
			const log = execFileSync(process.execPath, [selector], { cwd, env }).toString();
			if (payload.merge_group)
				for (const value of [ahead, group.merge_group.head_sha, group.merge_group.head_ref])
					assert.ok(log.split("\n")[0].includes(value), value);
			const written = Object.fromEntries(
				readFileSync(output, "utf8")
					.trimEnd()
					.split("\n")
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
			);
			const actual = run(FIXTURES[name]);
			actual.needs.affected.outputs = written;
			assert.deepEqual(gate(actual), [], name);
			assert.equal(written.base, base, name);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("a failed selection fails the gate whatever the other jobs report", () => {
	for (const result of ["failure", "cancelled", "skipped"]) {
		const { needs } = run(FIXTURES["empty diff"]);
		for (const job of Object.keys(needs)) needs[job] = { result: "skipped", outputs: {} };
		needs.affected.result = result;
		assert.deepEqual(gate({ event: "pull_request", needs, policy }), [
			`affected: expected success, got ${result}`,
		]);
	}
});

test("a job without an expected result, an empty needs and an unknown event are refused", () => {
	const extra = run(FIXTURES["docs only"]);
	extra.needs["new-job"] = { result: "success", outputs: {} };
	assert.deepEqual(gate(extra), ["new-job: no expected result in .github/ci/gate.mjs"]);
	assert.equal(
		gate({ event: "pull_request", needs: {}, policy }).length,
		Object.keys(JOBS).length + 1,
	);
	for (const event of [undefined, "", "pull-request", "schedule", "workflow_call"])
		assert.throws(() => gate({ ...run(FIXTURES["docs only"]), event }), /Unknown event name/);
	const manual = { ...run(FIXTURES["docs only"]), event: "workflow_dispatch" };
	assert.throws(() => gate(manual), /^Error: Output full is false, but a workflow_dispatch run/);
});

test("the command passes and fails in a symlinked checkout that holds only .github/ci", () => {
	const scratch = mkdtempSync(join(tmpdir(), "rolebook-gate-"));
	try {
		mkdirSync(join(scratch, "real"));
		cpSync(join(root, ".github/ci"), join(scratch, "real/.github/ci"), { recursive: true });
		symlinkSync(join(scratch, "real"), join(scratch, "link"));
		const command = (env) =>
			spawnSync(process.execPath, [".github/ci/gate.mjs"], {
				cwd: join(scratch, "link"),
				env: { PATH: process.env.PATH, PWD: join(scratch, "link"), ...env },
				encoding: "utf8",
			});
		const absolute = (env) =>
			spawnSync(process.execPath, [join(scratch, "link/.github/ci/gate.mjs")], {
				env: { PATH: process.env.PATH, ...env },
				encoding: "utf8",
			});
		const { event, needs } = run(FIXTURES["React source"]);
		const env = { EVENT_NAME: event, NEEDS_JSON: JSON.stringify(needs) };
		for (const start of [command, absolute]) {
			const passed = start(env);
			assert.equal(passed.status, 0, passed.stderr);
			assert.match(passed.stdout, /Every upstream CI job has its expected result/);
			needs["verify-core"].result = "skipped";
			const failed = start({ ...env, NEEDS_JSON: JSON.stringify(needs) });
			assert.equal(failed.status, 1);
			assert.match(failed.stderr, /::error::verify-core: expected success, got skipped/);
			needs["verify-core"].result = "success";
			for (const broken of [{}, { ...env, NEEDS_JSON: "" }, { ...env, NEEDS_JSON: "null" }])
				assert.notEqual(start(broken).status, 0);
			assert.notEqual(start({ NEEDS_JSON: env.NEEDS_JSON }).status, 0);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

// The rest reads ci.yml as text: these tests run before any dependency is installed.
const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const jobText = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
const bodies = Object.fromEntries(
	jobText
		.split(/^(?= {2}[\w-]+:$)/m)
		.map((body) => [body.slice(2, body.indexOf(":\n")), body])
		.filter(([, body]) => body.startsWith("  ")),
);
const expression = (text) => `\${{ ${text} }}`;
const condition = (body, indent) =>
	body.match(new RegExp(`^ {${indent}}if: (.+)$`, "m"))?.[1] ?? null;
const needsOf = (body) => {
	const [, inline, list] = body.match(/^ {4}needs:(?: (.+)|\n((?: {4}- .+\n)+))/m) ?? [];
	return inline ? [inline] : (list?.match(/[\w-]+(?=\n)/g) ?? []);
};
const steps = (body) =>
	body
		.split(/^ {4}- /m)
		.slice(1)
		.filter((step) => /^[\w-]+:/.test(step))
		.map((step) => step.replace(/^/, "      "));

test("every job is classified, and the gate waits for exactly the classified ones", () => {
	const ungated = ["baseline-core", "baseline-postgres", "baseline-matrix"];
	assert.deepEqual(
		Object.keys(bodies).sort(),
		[...Object.keys(JOBS), ...ungated, "ci-ok"].sort(),
		"classify a new job in .github/ci/gate.mjs and add it to the needs of ci-ok",
	);
	assert.deepEqual(needsOf(bodies["ci-ok"]).sort(), Object.keys(JOBS).sort());
	for (const job of ungated)
		assert.match(condition(bodies[job], 4), /inputs\.full == true && github\.event_name != 'pull_/);
});

test("each job's condition is the one its expected result was written for", () => {
	for (const [job, { condition: wanted }] of Object.entries(JOBS)) {
		assert.equal(condition(bodies[job], 4), wanted && expression(wanted), job);
		// Without always(), a skipped dependency would skip the job too.
		if (job !== "verify")
			assert.deepEqual(needsOf(bodies[job]), job === "affected" ? [] : ["affected"], job);
		assert.doesNotMatch(bodies[job], /continue-on-error/, job);
	}
});

test("only ci.yml runs on merge groups, and no merge group run cancels another", () => {
	const directory = join(root, ".github/workflows");
	for (const name of readdirSync(directory))
		if (name !== "ci.yml")
			assert.doesNotMatch(readFileSync(join(directory, name), "utf8"), /merge_group/, name);
	const triggers = workflow.slice(
		workflow.indexOf("\n'on':\n"),
		workflow.indexOf("\npermissions:"),
	);
	assert.ok(
		triggers.startsWith(
			"\n'on':\n  pull_request: null\n  merge_group:\n    types: [checks_requested]\n  workflow_dispatch: null\n",
		),
		triggers,
	);
	const number = "github.event.pull_request.number || github.run_id";
	assert.ok(
		workflow.includes(
			`\nconcurrency:\n  group: ci-affected-${expression("github.event_name")}-${expression(number)}\n  cancel-in-progress: ${expression("github.event_name == 'pull_request'")}\njobs:\n`,
		),
	);
});

test("the changeset check compares with the base the selection used", () => {
	const checkout = steps(bodies["changeset-check"])[0];
	assert.match(
		checkout,
		/^ {6}uses: actions\/checkout@\S+ # \S+\n {6}with:\n {8}fetch-depth: 0\n/m,
	);
	const command = steps(bodies["changeset-check"]).at(-1);
	assert.equal(condition(command, 6), null);
	assert.ok(command.includes(`\n        BASE_SHA: ${expression("needs.affected.outputs.base")}\n`));
	assert.match(command, /^ {6}run: bun run changeset:check -- --base "\$BASE_SHA"$/m);
});

test("the Cedar evidence check compares with the base the selection used", () => {
	const [checkout, command, ...rest] = steps(bodies["cedar-evidence"]);
	assert.deepEqual(rest, []);
	assert.match(checkout, /^ {8}fetch-depth: 0\n {8}persist-credentials: false$/m);
	assert.equal(condition(checkout, 6), null);
	assert.equal(condition(command, 6), null);
	assert.ok(command.includes(`\n        BASE_SHA: ${expression("needs.affected.outputs.base")}\n`));
	assert.match(command, /^ {6}run: node \.github\/ci\/cedar-evidence\.mjs$/m);
});

test("the selection job publishes every output the gate reads and runs these tests", () => {
	const outputs = bodies.affected.match(/^ {4}outputs:\n((?: {6}.+\n)+)/m)[1];
	assert.deepEqual(
		outputs.trimEnd().split("\n").sort(),
		["full", ...GROUPS, "paths", "selected", "base"]
			.map((name) => `      ${name}: ${expression(`steps.scope.outputs.${name}`)}`)
			.sort(),
	);
	assert.match(bodies.affected, /^ {4}timeout-minutes: 10$/m);
	const files = readdirSync(new URL(".", import.meta.url)).filter((name) =>
		name.endsWith(".test.mjs"),
	);
	assert.ok(files.includes("gate.test.mjs"));
	const selector = bodies.affected.indexOf("process.execPath, ['.github/ci/affected.mjs']");
	for (const name of files) {
		const at = bodies.affected.indexOf(`process.execPath, ['--test', '.github/ci/${name}']`);
		assert.ok(at > 0 && at < selector, name);
	}
});

test("the docs job runs its work when docs are selected and reports it", () => {
	const docs = expression("needs.affected.outputs.docs == 'true'");
	const partial = expression(
		"needs.affected.outputs.docs == 'true' && needs.affected.outputs.full != 'true'",
	);
	assert.deepEqual(
		steps(bodies.docs).map((step) => [
			step.match(/^ {6}name: (.+)$/m)[1],
			step.match(/^ {6}id: (.+)$/m)?.[1],
			condition(step, 6),
		]),
		[
			["Verify affected-check selection", undefined, expression("always()")],
			["Check out source", undefined, docs],
			["Set up Bun", undefined, docs],
			["Install locked root dependencies", undefined, docs],
			["Check docs scripts formatting and lint", "lint", partial],
			["Build core declarations for the docs snippet check", undefined, docs],
			["Build first-party packages for the docs snippet check", undefined, docs],
			["Verify docs MDX, snippets, and entry-point coverage", "verify", docs],
		],
	);
	const outputs = bodies.docs.match(/^ {4}outputs:\n((?: {6}.+\n)+)/m)[1];
	assert.equal(
		outputs,
		["lint", "verify"].map((id) => `      ${id}: ${expression(`steps.${id}.outcome`)}\n`).join(""),
	);
});

test("the core job lints the selected paths and verifies the selected workspaces", () => {
	const core = bodies["verify-core"];
	assert.ok(core.includes(`\n      CI_PATHS: ${expression("needs.affected.outputs.paths")}\n`));
	const conditionOf = (text) => condition(steps(core).find((step) => step.includes(text)) ?? "", 6);
	assert.equal(
		conditionOf("$CI_PATHS"),
		expression("needs.affected.outputs.paths != '' && needs.affected.outputs.full != 'true'"),
	);
	assert.equal(
		conditionOf("workspaces -- verify --selection-file"),
		expression(
			"needs.affected.outputs.g15 == 'true' && needs.affected.outputs.g6 != 'true' && needs.affected.outputs.full != 'true' && needs.affected.outputs.selected != '[]'",
		),
	);
});

test("the gate job always runs the gate from its own checkout", () => {
	const gateJob = bodies["ci-ok"];
	assert.equal(condition(gateJob, 4), expression("always()"));
	assert.match(gateJob, /^ {4}permissions:\n {6}contents: read\n {4}needs:/m);
	assert.doesNotMatch(gateJob, /continue-on-error/);
	const [checkout, command, ...rest] = steps(gateJob);
	assert.deepEqual(rest, []);
	assert.match(checkout, /^ {8}persist-credentials: false\n {8}sparse-checkout: \.github\/ci$/m);
	assert.equal(condition(checkout, 6), null);
	assert.equal(condition(command, 6), null);
	assert.ok(command.includes(`\n        EVENT_NAME: ${expression("github.event_name")}\n`));
	assert.ok(command.includes(`\n        NEEDS_JSON: ${expression("toJSON(needs)")}\n`));
	assert.match(command, /^ {6}run: node \.github\/ci\/gate\.mjs$/m);
});
