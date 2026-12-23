/* global console, process */
// node native.mjs --session s1|s2|confirm [--allow-busy]. Builds and runs the release companion.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { environment, hostSample, isIdle } from "./lib/host.mjs";
import { readJson, readText, ROOT, verifyPins } from "./lib/pins.mjs";

const plan = readJson(`${ROOT}plan.json`);
const session = process.argv[process.argv.indexOf("--session") + 1];
if (![...plan.sessions, plan.confirmation].includes(session)) throw new Error("Unknown --session");
const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;

const { cedarRust } = verifyPins();
if (!readText(`${ROOT}native/Cargo.lock`).includes(`checksum = "${cedarRust.crateSha256}"`))
	throw new Error("native/Cargo.lock does not hold the pinned cedar-policy checksum");
const cwd = `${ROOT}native`;
execFileSync("cargo", ["build", "--release", "--locked"], { cwd, stdio: "inherit" });
const started = await hostSample();
// The single confirmation run is only valid in a clean session, so a busy host cannot spend it.
const allowBusy = process.argv.includes("--allow-busy") && session !== plan.confirmation;
if (!isIdle(started, plan.idleHost) && !allowBusy)
	throw new Error(`The host is not idle: ${JSON.stringify(started)}`);
const output = JSON.parse(
	execFileSync(
		`${cwd}/target/release/rolebook-cedar-native-companion`,
		[`${ROOT}fixtures`, ...[pairs, plan.warmupsPerVariant, plan.freshRequestsPerRun].map(String)],
		{ encoding: "utf8", maxBuffer: 2 ** 28 },
	),
);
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
	idle: isIdle(started, plan.idleHost) && isIdle(finished, plan.idleHost),
	parityChecks: [output.verified],
	lanes: output.lanes,
};
const file = `results/${session}-native.json.gz`;
writeFileSync(`${ROOT}${file}`, gzipSync(JSON.stringify(result), { level: 9 }));
console.log(`native ${session}: ${pairs} pairs, idle host ${result.idle}, wrote ${file}`);
