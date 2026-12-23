/* global console, process */
// node native.mjs --parity-only
// node native.mjs --session s1|s2|confirm [--allow-busy | --retry]
// Builds the release companion and verifies its pins and outcomes. Only --session times anything.
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { dirname } from "node:path";
import { environment, hostSample, isIdle } from "./lib/host.mjs";
import { builtCrateProblems, fixtureJson, readJson, ROOT, verifyPins } from "./lib/pins.mjs";
import { reserveResult, writeResult } from "./lib/results.mjs";

const plan = readJson(`${ROOT}plan.json`);
const parityOnly = process.argv.includes("--parity-only");
const session = process.argv[process.argv.indexOf("--session") + 1];
if (!parityOnly && ![...plan.sessions, plan.confirmation].includes(session))
	throw new Error("Unknown --session");
const allowBusyFlag = process.argv.includes("--allow-busy");
// Refused here, before anything is sampled, when the evidence already exists or is out of order.
const file = parityOnly
	? undefined
	: reserveResult(session, "native", {
			plan,
			retry: process.argv.includes("--retry"),
			allowBusy: allowBusyFlag,
		});

const { cedarRust } = verifyPins();
const cwd = `${ROOT}native`;
const cargo = (args, options) =>
	execFileSync("cargo", [...args, "--locked"], { cwd, maxBuffer: 2 ** 28, ...options });
cargo(["build", "--release"], { stdio: "inherit" });
const { packages } = JSON.parse(cargo(["metadata", "--format-version", "1"], { encoding: "utf8" }));
const crate = packages.find(({ name }) => name === cedarRust.name);
const vcs = readJson(`${dirname(crate.manifest_path)}/.cargo_vcs_info.json`);
const problems = builtCrateProblems(crate, vcs, cedarRust);

const run = (...args) =>
	JSON.parse(
		execFileSync(
			`${cwd}/target/release/rolebook-cedar-native-companion`,
			[`${ROOT}fixtures`, ...args.map(String)],
			{ encoding: "utf8", maxBuffer: 2 ** 28 },
		),
	);
// The companion stops on the first outcome or determining policy that differs.
const parity = run("--parity-only");
const mixes = Object.values(fixtureJson("cases.json").mixes);
const expected = mixes.reduce((sum, { fresh }) => sum + fresh.length * 2, 0);
if (parity.cedar !== cedarRust.version)
	problems.push(`the companion reports Cedar ${parity.cedar}, not ${cedarRust.version}`);
if (parity.verified !== expected)
	problems.push(`the companion verified ${parity.verified} of ${expected} checks`);
if (problems.length > 0) throw new Error(`Native verification failed:\n${problems.join("\n")}`);
console.log(`native, Cedar ${parity.cedar}: matched ${parity.verified}/${expected}`);
if (parityOnly) process.exit();

const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;
const idle = (sample) => isIdle(sample, plan.idleHost, cpus().length);
const started = await hostSample();
// The single confirmation run is only valid in a clean session, so a busy host cannot spend it.
const allowBusy = allowBusyFlag && session !== plan.confirmation;
if (!idle(started) && !allowBusy)
	throw new Error(`The host is not idle: ${JSON.stringify(started)}`);
const output = run(pairs, plan.warmupsPerVariant, plan.freshRequestsPerRun);
const finished = await hostSample();
const result = {
	session,
	pairs,
	environment: {
		...environment(),
		runtime: `native ${execFileSync("rustc", ["--version"], { cwd, encoding: "utf8" }).trim()}`,
		cedar: output.cedar,
	},
	host: { started, finished },
	idle: idle(started) && idle(finished),
	parityChecks: [output.verified],
	lanes: output.lanes,
};
writeResult(file, result);
console.log(`native ${session}: ${pairs} pairs, idle host ${result.idle}, wrote ${file}`);
