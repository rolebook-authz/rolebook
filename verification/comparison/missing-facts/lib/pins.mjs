/* global process */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { lockedPackage, readJson, readText, sha256 } from "../../casbin/lib/pins.mjs";

export { readJson, sha256 };
export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const POLICIES = ["unguarded", "guarded"];
export const fixtureText = (name) => readText(`${ROOT}fixtures/${name}`);
export const fixtureJson = (name) => readJson(`${ROOT}fixtures/${name}`);

/** Every file below a directory, as sorted relative paths. A link would hide what was compared. */
function filesBelow(path) {
	return readdirSync(`${ROOT}${path}`, { withFileTypes: true })
		.filter(({ name }) => name !== ".DS_Store")
		.flatMap((entry) => {
			const below = `${path}/${entry.name}`;
			if (entry.isDirectory()) return filesBelow(below);
			if (!entry.isFile()) throw new Error(`${below} is not a regular file`);
			return [below];
		})
		.sort();
}

/** The frozen inputs and the code that asks and judges. */
export const frozenFiles = () =>
	Object.fromEntries(
		[
			...filesBelow("fixtures"),
			...filesBelow("lib"),
			"parity.mjs",
			"pin.mjs",
			"record.mjs",
			"report.mjs",
		].map((name) => [name, sha256(`${ROOT}${name}`)]),
	);

/** An added, missing or changed file is a problem. */
export const fileProblems = (pinned, found) =>
	[...new Set([...Object.keys(pinned), ...Object.keys(found)])]
		.filter((name) => pinned[name] !== found[name])
		.map((name) => `${name}: expected ${pinned[name]}, found ${found[name]}`);

const ESM = ["package.json", "dist/esm/index.mjs"];
const cerbosBinary = (platform) => [
	`@cerbos/cerbos-${platform}`,
	["package.json", `cerbos-${platform}`],
];
/** What `pins.json` must pin. Stated here, so that removing a pin from it cannot remove the check. */
const REQUIRED_INSTALL = ["package.json", "bun.lock"];
const REQUIRED_PACKAGES = {
	"@casl/ability": [...ESM, "dist/esm/utils-DKbKIB4O.mjs"],
	"@ucast/core": ESM,
	"@ucast/js": ESM,
	"@ucast/mongo": ESM,
	"@ucast/mongo2js": ESM,
	cerbos: ["package.json", "index.js"],
	...Object.fromEntries(
		["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map(cerbosBinary),
	),
};
/** npm installs only the Cerbos binary of this platform. */
const [HERE, [, HERE_BINARY]] = cerbosBinary(`${process.platform}-${process.arch}`);
const isInstalledHere = (name) => !name.startsWith("@cerbos/") || name === HERE;

/** Collects every value that differs from its pin. */
function collect() {
	const problems = [];
	const expect = (label, actual, expected) => {
		if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
	};
	return { problems, expect };
}

/** Compares the names in `pins.json` with the required inventory. Every pin must be a text. */
export function inventoryProblems(pins) {
	const problems = [];
	const expectPins = (label, value, required) => {
		for (const key of new Set([...required, ...Object.keys(value ?? {})]))
			if (!required.includes(key)) problems.push(`pins.json ${label}: unexpected ${key}`);
			else if (typeof value?.[key] !== "string" || value[key] === "")
				problems.push(`pins.json ${label}: missing ${key}`);
	};
	expectPins("install", pins.install, REQUIRED_INSTALL);
	for (const name of Object.keys(pins.packages ?? {}))
		if (!Object.hasOwn(REQUIRED_PACKAGES, name))
			problems.push(`pins.json packages: unexpected ${name}`);
	for (const [name, files] of Object.entries(REQUIRED_PACKAGES)) {
		const { files: pinned, ...pin } = pins.packages?.[name] ?? {};
		expectPins(name, pin, ["version", "integrity"]);
		expectPins(`${name} files`, pinned, files);
	}
	return problems;
}

/** Compares the manifest and the lockfile with their pins. Needs no installed package. */
function lockProblems(pins) {
	const { problems, expect } = collect();
	for (const [name, value] of Object.entries(pins.install))
		expect(name, sha256(`${ROOT}${name}`), value);
	const lock = readText(`${ROOT}bun.lock`);
	for (const [name, pin] of Object.entries(pins.packages)) {
		const { resolved, integrity } = lockedPackage(lock, name);
		expect(`bun.lock ${name}`, resolved, `${name}@${pin.version}`);
		expect(`bun.lock ${name} integrity`, integrity, pin.integrity);
	}
	return problems;
}

function installedProblems(pins) {
	const { problems, expect } = collect();
	for (const [name, pin] of Object.entries(pins.packages).filter(([name]) =>
		isInstalledHere(name),
	)) {
		const installed = `${ROOT}node_modules/${name}/`;
		for (const [file, value] of Object.entries(pin.files))
			expect(`${name}/${file}`, sha256(`${installed}${file}`), value);
		// A second copy below a package would be loaded instead of the pinned one.
		if (existsSync(`${installed}node_modules`)) problems.push(`${name} has packages of its own`);
	}
	return problems;
}

/** The binary that the verified `cerbos` package resolves to, which is the one that runs. */
function binaryProblems(pins) {
	const { problems, expect } = collect();
	const { binaryPath } = createRequire(import.meta.url)("cerbos");
	expect("Cerbos binary", sha256(binaryPath), pins.packages[HERE].files[HERE_BINARY]);
	expect(
		"Cerbos binary path",
		realpathSync(binaryPath),
		realpathSync(`${ROOT}node_modules/${HERE}/${HERE_BINARY}`),
	);
	return problems;
}

function refuse(problems) {
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
}

/** Compares the fixtures, the harness, the manifest and the lockfile with their pins. Needs no installed package. */
export function verifyMethod() {
	const pins = readJson(`${ROOT}pins.json`);
	// Nothing below may rely on an incomplete list of pins.
	refuse(inventoryProblems(pins));
	refuse([...lockProblems(pins), ...fileProblems(pins.files, frozenFiles())]);
	return pins;
}

/** The same, and the installed packages. */
export function verifyPins() {
	const pins = verifyMethod();
	refuse(installedProblems(pins));
	// Loads the package, so its files are verified first.
	refuse(binaryProblems(pins));
	return pins;
}
