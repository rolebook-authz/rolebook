import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

export const readText = (path) => readFileSync(path, "utf8");
export const readJson = (path) => JSON.parse(readText(path));
export const fixtureText = (name) => readText(`${ROOT}fixtures/${name}`);
export const fixtureJson = (name) => JSON.parse(fixtureText(name));
export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const sha256 = (path) => digest(readFileSync(path));

/** JSON text with sorted object keys, so equal content always gives equal text. */
export const canonical = (value) =>
	JSON.stringify(value, (_, each) =>
		each && typeof each === "object" && !Array.isArray(each)
			? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
			: each,
	);

/** Every file below a directory, as sorted relative paths. A link would hide what was measured. */
function filesBelow(root, path) {
	return readdirSync(`${root}${path}`, { withFileTypes: true })
		.filter(({ name }) => name !== ".DS_Store")
		.flatMap((entry) => {
			const below = `${path}/${entry.name}`;
			if (entry.isDirectory()) return filesBelow(root, below);
			if (!entry.isFile()) throw new Error(`${below} is not a regular file`);
			return [below];
		})
		.sort();
}
const digestFiles = (root, paths) =>
	digest(paths.map((path) => `${sha256(`${root}${path}`)}  ${path}\n`).join(""));

/** The complete build output that is measured, not only its entry file. */
export const buildDigest = (root = REPO) => digestFiles(root, filesBelow(root, "dist"));

/** Everything here that takes part in a measurement: code, fixtures, plan, pins and lockfiles. */
export const harnessDigest = (root = ROOT) =>
	digestFiles(root, [
		...readdirSync(root)
			.filter((name) => /\.(mjs|json|lock)$/.test(name) && !name.endsWith(".test.mjs"))
			.sort(),
		...["fixtures", "lib", "native/src"].flatMap((path) => filesBelow(root, path)),
		"native/Cargo.lock",
		"native/Cargo.toml",
	]);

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

/** What every new session and registration records: the plan, the cases and the judging code. */
export const methodOf = (pins) => ({
	"plan.json": pins.plan,
	"fixtures/cases.json": pins.fixtures["cases.json"],
	...pins.method,
});

function changedFiles(pins) {
	const expected = {
		...Object.fromEntries(
			Object.entries(pins.fixtures).map(([name, value]) => [`fixtures/${name}`, value]),
		),
		"plan.json": pins.plan,
		"results/originals.json": pins.originals,
		...pins.method,
	};
	return Object.entries(expected)
		.map(([name, value]) => [name, value, sha256(`${ROOT}${name}`)])
		.filter(([, value, actual]) => actual !== value)
		.map(([name, value, actual]) => `${name}: expected ${value}, found ${actual}`);
}
const refuseChanges = (problems) => {
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
};

/** Compare the plan, fixtures and judging code with pins.json. Needs no installed package. */
export function verifyMethod() {
	const pins = readJson(`${ROOT}pins.json`);
	refuseChanges(changedFiles(pins));
	return pins;
}

/** Compare every frozen input and the Cedar pins with the installed and locked files. */
export function verifyPins() {
	const pins = readJson(`${ROOT}pins.json`);
	const problems = changedFiles(pins);
	const expect = (label, actual, expected) => {
		if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
	};
	const installed = `${ROOT}node_modules/@cedar-policy/cedar-wasm/`;
	expect(
		"cedar-wasm version",
		readJson(`${installed}package.json`).version,
		pins.cedarWasm.version,
	);
	for (const [name, value] of Object.entries(pins.cedarWasm.files))
		expect(`cedar-wasm/${name}`, sha256(`${installed}${name}`), value);
	if (!readText(`${ROOT}bun.lock`).includes(`"${pins.cedarWasm.integrity}"`))
		problems.push("bun.lock does not hold the pinned cedar-wasm integrity");
	problems.push(...lockedCrateProblems(readText(`${ROOT}native/Cargo.lock`), pins.cedarRust));
	refuseChanges(problems);
	return pins;
}
