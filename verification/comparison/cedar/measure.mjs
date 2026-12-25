/* global console, process */
// node|bun measure.mjs --session s1|s2|confirm [--replication <name>] [--allow-busy]
// An experiment records each session once. --replication names a separate experiment.
// --smoke runs two pairs to check the harness itself. It prints no timing and writes nothing.
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { readArguments } from "./lib/arguments.mjs";
import { cedar } from "./lib/cedar.mjs";
import { ENGINES } from "./lib/engines.mjs";
import { checkSession, claimSession, openStore } from "./lib/experiments.mjs";
import { environment, hostSample, isIdle, runtime } from "./lib/host.mjs";
import { cases, ledgerCases, matchedCases } from "./lib/parity.mjs";
import { readJson, ROOT, verifyPins } from "./lib/pins.mjs";
import { record } from "./lib/records.mjs";
import { PARITY_CHECKS } from "./lib/results.mjs";

const plan = readJson(`${ROOT}plan.json`);
const { session, replication, smoke, allowBusy } = readArguments(
	process.argv.slice(2),
	plan,
	"smoke",
);
if (!plan.runtimes.includes(runtime)) throw new Error(`${runtime} is outside the frozen matrix`);
const [runtimeName] = runtime.split(" ");
const pairs = smoke
	? 2
	: session === plan.confirmation
		? plan.confirmationPairs
		: plan.sessionPairs;

const store = openStore(verifyPins());
const request = {
	session,
	runtime: runtimeName,
	replication,
	allowBusy,
	environment: { ...environment(), cedar: cedar.getCedarVersion() },
};
// Refused here, before anything is sampled, when the evidence already exists or is out of order.
if (!smoke) checkSession(request, store);
const idle = (sample) => isIdle(sample, plan.idleHost, cpus().length);
const started = await hostSample();
if (!idle(started) && !allowBusy)
	throw new Error(`The host is not idle: ${JSON.stringify(started)}`);
// Every outcome is established before any lane is timed.
const parity = [matchedCases(), ledgerCases()];
if (parity.some(({ failures }) => failures.length > 0))
	throw new Error(
		`Parity failed, nothing was timed:\n${parity.flatMap((each) => each.failures).join("\n")}`,
	);
const parityChecks = parity.map(({ checks }) => checks);
if (String(parityChecks) !== String(PARITY_CHECKS[runtimeName]))
	throw new Error(`Parity ran ${parityChecks} checks, not ${PARITY_CHECKS[runtimeName]}`);
// From here on the session is spent, whether it finishes or not.
const claim = smoke ? undefined : claimSession(request, store);

const now = () => process.hrtime.bigint();
const nanoseconds = (from) => Number(now() - from);

/** The requests of one run: the same records for every arm, with invoice IDs no other run uses. */
function requests(mix, mode, run) {
	const pick = (id) => mix.fresh.find((each) => each.id === id);
	const build = (spec, index) => ({
		spec,
		expected: cases.outcomes[spec.expect].rolebook,
		...record(cases, spec, `invoice-${run}-${index}`),
	});
	if (mode === "fresh")
		return [
			Array.from({ length: plan.freshRequestsPerRun }, (_, index) =>
				build(mix.fresh[index % mix.fresh.length], index),
			),
		];
	return Array.from({ length: plan.repeatedGroupsPerRun }, (_, group) =>
		Array.from({ length: plan.repeatedInvoicesPerGroup }, (_, item) =>
			build(
				pick(mix.repeated[(group + item) % mix.repeated.length]),
				group * plan.repeatedInvoicesPerGroup + item,
			),
		),
	);
}

/** One observation: an untimed-per-request pass for the run average, then a per-request pass. */
function observe(engine, mode, groups) {
	const outcomes = [];
	const latencies = [];
	const pass = (visit) => {
		for (const group of groups) visit(group);
	};
	const from = now();
	pass((group) => {
		if (mode === "fresh")
			for (const each of group) outcomes.push(engine.outcome(engine.fresh(each)));
		else {
			const check = engine.bind(group[0].authority);
			for (const { invoice } of group) outcomes.push(engine.outcome(check(invoice)));
		}
	});
	const total = nanoseconds(from);
	pass((group) => {
		if (mode === "fresh")
			for (const each of group) {
				const start = now();
				const outcome = engine.outcome(engine.fresh(each));
				latencies.push(nanoseconds(start));
				outcomes.push(outcome);
			}
		else {
			// Binding is part of the first request of its group.
			let start = now();
			const check = engine.bind(group[0].authority);
			for (const { invoice } of group) {
				const outcome = engine.outcome(check(invoice));
				latencies.push(nanoseconds(start));
				outcomes.push(outcome);
				start = now();
			}
		}
	});
	const flat = groups.flat();
	for (const [index, outcome] of outcomes.entries())
		if (outcome !== flat[index % flat.length].expected)
			throw new Error(
				`A timed request answered ${outcome}: ${JSON.stringify(flat[index % flat.length])}`,
			);
	// Tenths of a microsecond keep the raw file small. Reports read these stored values.
	return {
		averageNs: Math.round(total / flat.length),
		requests: latencies.map((value) => Math.round(value / 100)),
	};
}

/** Alternates which variant runs first, and interleaves each variant against itself. */
function schedule(variants, iteration) {
	const order = iteration % 2 === 0 ? variants : [...variants].reverse();
	return [
		...order.map((variant) => [variant, "main"]),
		...order.flatMap((variant) =>
			(iteration % 2 === 0 ? ["control-1", "control-2"] : ["control-2", "control-1"]).map((arm) => [
				variant,
				arm,
			]),
		),
	];
}

function sample(variants, run) {
	const arms = Object.fromEntries(
		variants.map((variant) => [variant, { main: [], "control-1": [], "control-2": [] }]),
	);
	for (let warmup = 0; warmup < plan.warmupsPerVariant; warmup += 1)
		for (const variant of variants) run(variant, warmup);
	for (let iteration = 0; iteration < pairs; iteration += 1)
		for (const [variant, arm] of schedule(variants, iteration))
			arms[variant][arm].push(run(variant, plan.warmupsPerVariant + iteration));
	return arms;
}

const lanes = {};
for (const mixId of plan.mixes) {
	const mix = cases.mixes[mixId];
	const engines = Object.fromEntries(plan.variants.map((id) => [id, ENGINES[id](mix.policy)]));
	for (const mode of plan.modes) {
		const prepared = new Map();
		const groupsFor = (run) => {
			if (!prepared.has(run)) prepared.set(run, requests(mix, mode, run));
			return prepared.get(run);
		};
		lanes[`${mixId}/${mode}`] = {
			caseOrder: groupsFor(0)
				.flat()
				.map(({ spec }) => spec.id),
			arms: sample(plan.variants, (variant, run) =>
				observe(engines[variant], mode, groupsFor(run)),
			),
		};
	}
}

// Rolebook only: Cedar returns its diagnostics with every answer, so it has no lane to match.
const mix = cases.mixes["rules-16"];
const explaining = ENGINES["rolebook-ordinary"](mix.policy);
const explain = { ...explaining, fresh: explaining.explain };
const explanation = sample(["check", "explain-conditions"], (variant, run) => {
	const { averageNs } = observe(
		variant === "check" ? explaining : explain,
		"fresh",
		requests(mix, "fresh", run),
	);
	return averageNs;
});

const cold = sample(plan.coldVariants, (variant) =>
	JSON.parse(
		execFileSync(process.execPath, [`${ROOT}cold.mjs`, variant, plan.coldPolicy], {
			encoding: "utf8",
		}),
	),
);

const finished = await hostSample();
const result = {
	pairs,
	environment: request.environment,
	host: { started, finished },
	idle: idle(started) && idle(finished),
	parityChecks,
	lanes,
	explanation,
	cold,
};
if (smoke) {
	console.log(`${runtime} smoke run passed`);
	process.exit();
}
claim.finish(result);
console.log(
	`${runtime} ${session}: ${pairs} pairs, idle host ${result.idle}, wrote ${claim.label}`,
);
