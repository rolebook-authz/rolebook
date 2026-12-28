/* global process */
import { existsSync, readdirSync } from "node:fs";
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

const CERBOS_BINARY = /^@cerbos\/cerbos-/;
/** npm installs only the Cerbos binary of this platform. */
const isInstalledHere = (name) =>
	!CERBOS_BINARY.test(name) || name === `@cerbos/cerbos-${process.platform}-${process.arch}`;

function packageProblems(pins) {
	const problems = [];
	const expect = (label, actual, expected) => {
		if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
	};
	for (const [name, value] of Object.entries(pins.install))
		expect(name, sha256(`${ROOT}${name}`), value);
	const lock = readText(`${ROOT}bun.lock`);
	for (const [name, pin] of Object.entries(pins.packages)) {
		const { resolved, integrity } = lockedPackage(lock, name);
		expect(`bun.lock ${name}`, resolved, `${name}@${pin.version}`);
		// bun.lock keeps the integrity of a package with an `os` field in the same place.
		expect(`bun.lock ${name} integrity`, integrity, pin.integrity);
		if (!isInstalledHere(name)) continue;
		const installed = `${ROOT}node_modules/${name}/`;
		for (const [file, value] of Object.entries(pin.files))
			expect(`${name}/${file}`, sha256(`${installed}${file}`), value);
		// A second copy below a package would be loaded instead of the pinned one.
		if (existsSync(`${installed}node_modules`)) problems.push(`${name} has packages of its own`);
	}
	return problems;
}

function refuse(problems) {
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
}

/** Compares the fixtures and the harness with their pins. Needs no installed package. */
export function verifyMethod() {
	const pins = readJson(`${ROOT}pins.json`);
	refuse(fileProblems(pins.files, frozenFiles()));
	return pins;
}

/** The same, and the locked and installed packages. */
export function verifyPins() {
	const pins = verifyMethod();
	refuse(packageProblems(pins));
	return pins;
}
