/* global console, process */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { lintPaths } from "./affected.mjs";

const always = () => true;
const flag = (name) => ({
	selected: ({ flags }) => flags[name],
	condition: `needs.affected.outputs.${name} == 'true'`,
});
const sharded = {
	selected: ({ flags }) => flags.g6 && flags.g15,
	condition: "needs.affected.outputs.g6 == 'true' && needs.affected.outputs.g15 == 'true'",
};

/**
 * Every job the CI Gate waits for: when it must succeed (otherwise it must be skipped), and the
 * `if:` in ci.yml that decides the same thing. gate.test.mjs keeps the two together.
 */
export const JOBS = {
	affected: { selected: always, condition: null },
	verify: { selected: always, condition: "always()" },
	docs: { selected: always, condition: "always()" },
	"verify-decision": { selected: always, condition: null },
	"changeset-check": {
		selected: ({ event }) => event !== "workflow_dispatch",
		condition: "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
	},
	"verify-core": {
		selected: ({ flags }) => flags.core || flags.g15,
		condition: "needs.affected.outputs.core == 'true' || needs.affected.outputs.g15 == 'true'",
	},
	"verify-consumers": flag("g15"),
	"verify-workspaces-postgres": sharded,
	"verify-workspaces": sharded,
	"decision-service-container": flag("decision_service"),
	"experiment-184": flag("experiment_184"),
	"experiment-206": flag("experiment_206"),
	"experiment-230": flag("experiment_230"),
	"experiment-workflow": flag("experiment_workflow"),
	// A manual run has no base to compare the evidence with.
	"cedar-evidence": {
		selected: ({ event, flags }) =>
			(event === "pull_request" || event === "merge_group") && flags.cedar_evidence,
		condition:
			"(github.event_name == 'pull_request' || github.event_name == 'merge_group') && needs.affected.outputs.cedar_evidence == 'true'",
	},
	"sdk-python": flag("sdk_python"),
	"sdk-go": flag("sdk_go"),
	"sdk-rust": flag("sdk_rust"),
	runtimes: {
		selected: ({ flags, selected }) => flags.g15 && JSON.stringify(selected) !== '["experiments"]',
		condition:
			"needs.affected.outputs.g15 == 'true' && needs.affected.outputs.selected != '[\"experiments\"]'",
	},
	"authoring-operators": flag("core"),
};

/** What `github.event_name` can be in ci.yml. A reusable workflow sees its caller's event. */
const EVENTS = ["pull_request", "merge_group", "workflow_dispatch"];

/** The policy groups ci.yml reads as flags. `full` is a flag too, but not a group. */
export const GROUPS = [
	"g1",
	"docs",
	"core",
	"g6",
	"g15",
	"sdk_python",
	"sdk_go",
	"sdk_rust",
	"decision_service",
	"experiment_184",
	"experiment_206",
	"experiment_230",
	"experiment_workflow",
	"cedar_evidence",
	"postgres",
];

/**
 * Reads the `affected` job's outputs and throws unless they describe one selection the selector can
 * produce. The jobs read each output separately, so a lost or altered one could skip work unnoticed.
 */
export function readSelection(outputs, policy) {
	const flags = {};
	for (const name of ["full", ...GROUPS]) {
		const value = outputs[name];
		if (value !== "true" && value !== "false")
			throw new Error(`Output ${name} must be true or false, not ${JSON.stringify(value)}`);
		flags[name] = value === "true";
	}

	let selected;
	try {
		selected = JSON.parse(outputs.selected);
	} catch {
		throw new Error(`Output selected is not JSON: ${JSON.stringify(outputs.selected)}`);
	}
	// ci.yml compares the serialized list, so only the selector's own form is accepted: known
	// components, sorted, without repeats or whitespace.
	const known = Object.keys(policy.components).sort();
	const canonical =
		Array.isArray(selected) && JSON.stringify(known.filter((name) => selected.includes(name)));
	if (outputs.selected !== canonical)
		throw new Error(`Output selected is not a sorted list of components: ${outputs.selected}`);
	if (flags.full && selected.length !== known.length)
		throw new Error("Output full is true, but selected does not list every component");

	const coreFromComponents = policy.groups.core.components.some((component) =>
		selected.includes(component),
	);
	const coreOnly = flags.core && !flags.full && !coreFromComponents;

	// The runner drops empty outputs, so an empty path list arrives as a missing one.
	const rawPaths = (outputs.paths ?? "").split(" ").filter(Boolean);
	const pathSet = new Set(rawPaths);
	const base = new Set(lintPaths(selected, policy));
	const allowedCore = new Set(
		(policy.coreOnly ?? []).filter((folder) => /^[\w./-]+$/.test(folder)),
	);
	const missing = [...base].filter((folder) => !pathSet.has(folder));
	const extras = rawPaths.filter((folder) => !base.has(folder));
	const pathsError = () =>
		new Error(
			`Output paths is "${[...rawPaths].sort().join(" ")}", but the selection makes it "${[...base].sort().join(" ")}"`,
		);
	if (
		pathSet.size !== rawPaths.length ||
		extras.some((folder) => !allowedCore.has(folder)) ||
		(extras.length > 0 && (!flags.core || flags.full)) ||
		(coreOnly && extras.length === 0)
	)
		throw pathsError();

	const agree = (name, wanted) => {
		if (flags[name] !== wanted)
			throw new Error(`Output ${name} is ${flags[name]}, but the selection makes it ${wanted}`);
	};
	for (const name of GROUPS) {
		// g1 is the only output that reports a dependency change. The other groups must follow it.
		const { components, dependencies = false, core = false } = policy.groups[name];
		agree(
			name,
			flags.full ||
				(dependencies && flags.g1) ||
				(core && extras.length > 0) ||
				components.some((component) => selected.includes(component)),
		);
	}

	if (missing.length > 0) throw pathsError();

	return { flags, selected };
}

/** The result each job must have, `success` or `skipped`, for this event and selection. */
export function expected({ event, outputs, policy }) {
	if (!EVENTS.includes(event)) throw new Error(`Unknown event name: ${JSON.stringify(event)}`);
	const selection = { event, ...readSelection(outputs, policy) };
	const manual = event === "workflow_dispatch";
	if (manual && !selection.flags.full)
		throw new Error(`Output full is false, but a ${event} run checks everything`);
	// The changeset check compares with this commit. A manual run has none, and the runner drops it.
	const base = outputs.base ?? "";
	if (manual ? base !== "" : !/^[a-f0-9]{40}$/.test(base))
		throw new Error(
			`Output base must be ${manual ? "empty" : "a full commit SHA"} on ${event}, not ${JSON.stringify(outputs.base)}`,
		);
	return Object.fromEntries(
		Object.entries(JOBS).map(([job, { selected }]) => [
			job,
			selected(selection) ? "success" : "skipped",
		]),
	);
}

/** Every way the `needs` context differs from what the CI Gate requires. Empty means it passes. */
export function gate({ event, needs, policy }) {
	const problems = [];
	for (const job of Object.keys(JOBS))
		if (!Object.hasOwn(needs, job)) problems.push(`${job}: missing from the gate's needs`);
	for (const job of Object.keys(needs))
		if (!Object.hasOwn(JOBS, job))
			problems.push(`${job}: no expected result in .github/ci/gate.mjs`);
	const check = (label, wanted, actual) => {
		if (actual !== wanted) problems.push(`${label}: expected ${wanted}, got ${actual}`);
	};
	// Without a selection there is nothing to compare the other jobs with.
	if (needs.affected?.result !== "success") {
		check("affected", "success", needs.affected?.result);
		return problems;
	}

	const outputs = needs.affected.outputs ?? {};
	for (const [job, wanted] of Object.entries(expected({ event, outputs, policy })))
		if (Object.hasOwn(needs, job)) check(job, wanted, needs[job].result);

	// The docs job always runs and succeeds without doing anything when docs were not selected.
	const docs = outputs.docs === "true";
	const steps = needs.docs?.outputs ?? {};
	check("docs lint", docs && outputs.full !== "true" ? "success" : "skipped", steps.lint);
	check("docs verification", docs ? "success" : "skipped", steps.verify);
	return problems;
}

// Compare real paths: under a symlinked checkout a plain comparison would skip the gate and pass.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const policy = JSON.parse(readFileSync(new URL("./affected.json", import.meta.url), "utf8"));
	const needs = JSON.parse(process.env.NEEDS_JSON);
	const problems = gate({ event: process.env.EVENT_NAME, needs, policy });
	for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
	for (const problem of problems) console.error(`::error::${problem}`);
	if (problems.length > 0) process.exitCode = 1;
	else console.log("Every upstream CI job has its expected result.");
}
