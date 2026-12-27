import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../", import.meta.url));
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

export const readText = (path) => readFileSync(path, "utf8");
export const readJson = (path) => JSON.parse(readText(path));
export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const sha256 = (path) => digest(readFileSync(path));

/** Every file below a directory, as sorted relative paths. A link would hide what was compared. */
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

/** The Rolebook build under test. Printed and never pinned, so a change to Core needs no new pin. */
export const buildDigest = () =>
	digest(
		filesBelow(REPO, "dist")
			.map((path) => `${sha256(`${REPO}${path}`)}  ${path}\n`)
			.join(""),
	);

/** The frozen inputs and the code that judges them. A new or missing file changes this list. */
export const pinnedFiles = () => [
	...filesBelow(ROOT, "fixtures"),
	...filesBelow(ROOT, "lib"),
	"cold.mjs",
	"measure.mjs",
	"parity.mjs",
	"pin.mjs",
	"plan.json",
	"report.mjs",
];

/** `bun.lock` is JSON with trailing commas. */
export function lockedPackage(lock, name) {
	const { packages } = JSON.parse(lock.replace(/,(\s*[}\]])/g, "$1"));
	const [resolved, , , integrity] = packages[name] ?? [];
	return { resolved, integrity };
}

/** What `pins.json` must pin. Stated here, so that removing a pin from it cannot remove the check. */
const REQUIRED_INSTALL = ["package.json", "bun.lock"];
const REQUIRED_PACKAGES = {
	casbin: ["package.json", "lib/esm/index.mjs"],
	"@casbin/expression-eval": ["package.json", "dist/expression-eval.js"],
	jsep: ["package.json", "build/jsep.js"],
};

/** Compares the names and value types in `pins.json` with the required inventory. */
function inventoryProblems(pins) {
	const problems = [];
	const expectKeys = (label, value, required) => {
		const keys = Object.keys(value ?? {});
		for (const key of required)
			if (!keys.includes(key)) problems.push(`pins.json ${label}: missing ${key}`);
		for (const key of keys)
			if (!required.includes(key)) problems.push(`pins.json ${label}: unexpected ${key}`);
	};
	const expectText = (label, value) => {
		if (typeof value !== "string" || value === "")
			problems.push(`pins.json ${label}: must be a non-empty string`);
	};
	expectKeys("install", pins.install, REQUIRED_INSTALL);
	for (const name of REQUIRED_INSTALL) expectText(`install ${name}`, pins.install?.[name]);
	expectKeys("packages", pins.packages, Object.keys(REQUIRED_PACKAGES));
	for (const [name, files] of Object.entries(REQUIRED_PACKAGES)) {
		const pin = pins.packages?.[name];
		for (const field of ["version", "integrity", "entry"])
			expectText(`${name} ${field}`, pin?.[field]);
		expectKeys(`${name} files`, pin?.files, files);
		for (const file of files) expectText(`${name} files ${file}`, pin?.files?.[file]);
		if (!files.includes(pin?.entry)) problems.push(`pins.json ${name} entry: not a pinned file`);
	}
	return problems;
}

/** Compares the locked and installed Casbin packages with their pins. */
function packageProblems(pins) {
	const problems = [];
	/** A value that cannot be read is a problem of its own, never a match. */
	const expect = (label, read, expected) => {
		try {
			const actual = read();
			if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
			return actual;
		} catch (error) {
			problems.push(`${label}: expected ${expected}, failed with ${error?.code ?? error}`);
			return undefined;
		}
	};
	for (const [name, value] of Object.entries(pins.install))
		expect(name, () => sha256(`${ROOT}${name}`), value);
	const locked = (name) => lockedPackage(readText(`${ROOT}bun.lock`), name);
	for (const [name, pin] of Object.entries(pins.packages)) {
		const installed = `${ROOT}node_modules/${name}/`;
		expect(`bun.lock ${name}`, () => locked(name).resolved, `${name}@${pin.version}`);
		expect(`bun.lock ${name} integrity`, () => locked(name).integrity, pin.integrity);
		expect(`${name} version`, () => readJson(`${installed}package.json`).version, pin.version);
		for (const [file, value] of Object.entries(pin.files))
			expect(`${name}/${file}`, () => sha256(`${installed}${file}`), value);
	}
	// The hashed files must also be the ones this runtime loads. Each package is resolved from the one
	// that imports it, so a second copy in a nested `node_modules` is found and refused.
	const expectLoaded = (name, resolve) => {
		let resolved;
		expect(
			`${name} loads the pinned entry`,
			() => {
				resolved = resolve();
				const pinned = realpathSync(join(ROOT, "node_modules", name, pins.packages[name].entry));
				const loaded = realpathSync(resolved);
				return loaded === pinned ? "pinned" : relative(realpathSync(ROOT), loaded);
			},
			"pinned",
		);
		return resolved;
	};
	const entry = expectLoaded("casbin", () => fileURLToPath(import.meta.resolve("casbin")));
	const evaluator = expectLoaded("@casbin/expression-eval", () =>
		createRequire(entry).resolve("@casbin/expression-eval"),
	);
	expectLoaded("jsep", () => createRequire(evaluator).resolve("jsep"));
	return problems;
}

/** Compares the frozen inputs and the harness code with their pins. */
function fileProblems(pins) {
	const found = Object.fromEntries(pinnedFiles().map((name) => [name, sha256(`${ROOT}${name}`)]));
	return [...new Set([...Object.keys(pins.files), ...Object.keys(found)])]
		.filter((name) => found[name] !== pins.files[name])
		.map((name) => `${name}: expected ${pins.files[name]}, found ${found[name]}`);
}

function refuseChanges(pins, problems) {
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
	return pins;
}

/** Fails closed when a frozen input, a harness module or an installed Casbin file has changed. */
export function verifyPins() {
	const pins = readJson(`${ROOT}pins.json`);
	const problems = inventoryProblems(pins);
	// Nothing below may rely on an incomplete list of pins.
	if (problems.length === 0) problems.push(...packageProblems(pins));
	return refuseChanges(pins, [...problems, ...fileProblems(pins)]);
}

/** The same for a reader of recorded sessions, which needs no installed package. */
export function verifyMethod() {
	const pins = readJson(`${ROOT}pins.json`);
	return refuseChanges(pins, [...inventoryProblems(pins), ...fileProblems(pins)]);
}
