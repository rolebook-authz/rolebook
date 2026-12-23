import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

export const readText = (path) => readFileSync(path, "utf8");
export const readJson = (path) => JSON.parse(readText(path));
export const fixtureText = (name) => readText(`${ROOT}fixtures/${name}`);
export const fixtureJson = (name) => JSON.parse(fixtureText(name));
export const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * Compares the one locked `cedar-policy` entry with the pin. Name, version, registry and checksum are
 * read from the same entry, so a checksum elsewhere in the lockfile does not count.
 */
export function lockedCrateProblems(lock, pin) {
	const field = (entry, key) => new RegExp(`^${key} = "(.*)"$`, "m").exec(entry)?.[1];
	const entries = lock.split("[[package]]").filter((entry) => field(entry, "name") === pin.name);
	if (entries.length !== 1)
		return [`native/Cargo.lock holds ${entries.length} entries for ${pin.name}`];
	return [
		["version", pin.version],
		["source", pin.source],
		["checksum", pin.crateSha256],
	]
		.filter(([key, expected]) => field(entries[0], key) !== expected)
		.map(
			([key, expected]) =>
				`native/Cargo.lock ${pin.name} ${key}: expected ${expected}, found ${field(entries[0], key)}`,
		);
}

/** Compares the crate Cargo built from with the pin. `vcs` is the commit record inside the crate. */
export const builtCrateProblems = (crate, vcs, pin) =>
	[
		["name", crate.name, pin.name],
		["version", crate.version, pin.version],
		["source", crate.source, pin.source],
		["commit", vcs.git?.sha1, pin.commit],
	]
		.filter(([, actual, expected]) => actual !== expected)
		.map(([key, actual, expected]) => `crate ${key}: expected ${expected}, found ${actual}`);

/**
 * The binary Cargo reports in its JSON build messages, so a changed target directory cannot leave a
 * missing or stale one in use.
 */
export function builtExecutable(messages, name) {
	const executables = messages
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line))
		.filter(
			({ reason, target, executable }) =>
				reason === "compiler-artifact" &&
				target.name === name &&
				target.kind.includes("bin") &&
				executable,
		)
		.map(({ executable }) => executable);
	if (executables.length !== 1)
		throw new Error(`Cargo reported ${executables.length} executables for ${name}`);
	return executables[0];
}

/** Compare every frozen input and the Cedar pins with the installed and locked files. */
export function verifyPins() {
	const pins = readJson(`${ROOT}pins.json`);
	const problems = [];
	const expect = (label, actual, expected) => {
		if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
	};
	for (const [name, digest] of Object.entries(pins.fixtures))
		expect(`fixtures/${name}`, sha256(`${ROOT}fixtures/${name}`), digest);
	expect("plan.json", sha256(`${ROOT}plan.json`), pins.plan);
	const installed = `${ROOT}node_modules/@cedar-policy/cedar-wasm/`;
	expect(
		"cedar-wasm version",
		readJson(`${installed}package.json`).version,
		pins.cedarWasm.version,
	);
	for (const [name, digest] of Object.entries(pins.cedarWasm.files))
		expect(`cedar-wasm/${name}`, sha256(`${installed}${name}`), digest);
	if (!readText(`${ROOT}bun.lock`).includes(`"${pins.cedarWasm.integrity}"`))
		problems.push("bun.lock does not hold the pinned cedar-wasm integrity");
	problems.push(...lockedCrateProblems(readText(`${ROOT}native/Cargo.lock`), pins.cedarRust));
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
	return pins;
}
