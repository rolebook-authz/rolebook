/* global console, process */
// node native.mjs --parity-only
// node native.mjs --session s1|s2|confirm [--replication <name>] [--allow-busy]
// Builds the release companion and verifies its pins and outcomes. Only --session times anything.
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { dirname } from "node:path";
import { readArguments } from "./lib/arguments.mjs";
import { checkSession, claimSession, openStore } from "./lib/experiments.mjs";
import { environment, hostSample, isIdle } from "./lib/host.mjs";
import {
	builtCrateProblems,
	builtExecutable,
	readJson,
	ROOT,
	sha256,
	verifyPins,
} from "./lib/pins.mjs";
import { PARITY_CHECKS } from "./lib/results.mjs";

const plan = readJson(`${ROOT}plan.json`);
const {
	session,
	replication,
	allowBusy,
	"parity-only": parityOnly,
} = readArguments(process.argv.slice(2), plan, "parity-only");
const pins = verifyPins();
const { cedarRust } = pins;
const store = openStore(pins);
const cwd = `${ROOT}native`;
const idle = (sample) => isIdle(sample, plan.idleHost, cpus().length);
const refuseBusy = (sample) => {
	if (!idle(sample) && !allowBusy)
		throw new Error(`The host is not idle: ${JSON.stringify(sample)}`);
};
let request;
if (!parityOnly) {
	const measured = {
		...environment(),
		runtime: `native ${execFileSync("rustc", ["--version"], { cwd, encoding: "utf8" }).trim()}`,
		cedar: cedarRust.version,
	};
	// Refused here, before the build, when the evidence already exists or is out of order. The host
	// is sampled again after the build, and that later sample is the recorded one.
	request = { session, runtime: "native", replication, allowBusy, environment: measured };
	checkSession(request, store);
	refuseBusy(await hostSample());
}
const cargo = (...args) =>
	execFileSync("cargo", [...args, "--locked"], {
		cwd,
		encoding: "utf8",
		maxBuffer: 2 ** 28,
		stdio: ["ignore", "pipe", "inherit"],
	});
const companion = builtExecutable(
	cargo("build", "--release", "--message-format", "json-render-diagnostics"),
	"rolebook-cedar-native-companion",
);
const { packages } = JSON.parse(cargo("metadata", "--format-version", "1"));
const crate = packages.find(({ name }) => name === cedarRust.name);
const vcs = readJson(`${dirname(crate.manifest_path)}/.cargo_vcs_info.json`);
const problems = builtCrateProblems(crate, vcs, cedarRust);

const run = (...args) =>
	JSON.parse(
		execFileSync(companion, [`${ROOT}fixtures`, ...args.map(String)], {
			encoding: "utf8",
			maxBuffer: 2 ** 28,
		}),
	);
// The companion stops on the first outcome or determining policy that differs.
const parity = run("--parity-only");
const [expected] = PARITY_CHECKS.native;
if (parity.cedar !== cedarRust.version)
	problems.push(`the companion reports Cedar ${parity.cedar}, not ${cedarRust.version}`);
if (parity.verified !== expected)
	problems.push(`the companion verified ${parity.verified} of ${expected} checks`);
if (problems.length > 0) throw new Error(`Native verification failed:\n${problems.join("\n")}`);
console.log(`native, Cedar ${parity.cedar}: matched ${parity.verified}/${expected}`);
if (parityOnly) process.exit();

const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;
const started = await hostSample();
refuseBusy(started);
request.environment.companionSha256 = sha256(companion);
// From here on the session is spent, whether it finishes or not.
const claim = claimSession(request, store);
const output = run(pairs, plan.warmupsPerVariant, plan.freshRequestsPerRun);
const finished = await hostSample();
const result = {
	pairs,
	environment: { ...request.environment, cedar: output.cedar },
	host: { started, finished },
	idle: idle(started) && idle(finished),
	parityChecks: [output.verified],
	lanes: output.lanes,
};
claim.finish(result);
console.log(`native ${session}: ${pairs} pairs, idle host ${result.idle}, wrote ${claim.label}`);
