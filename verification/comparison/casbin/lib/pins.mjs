import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { relative } from "node:path";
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
	"parity.mjs",
	"pin.mjs",
];

/** `bun.lock` is JSON with trailing commas. */
export function lockedPackage(lock, name) {
	const { packages } = JSON.parse(lock.replace(/,(\s*[}\]])/g, "$1"));
	const [resolved, , , integrity] = packages[name] ?? [];
	return { resolved, integrity };
}

/** Compares the locked and installed Casbin packages with their pins. */
function packageProblems(pins) {
	const problems = [];
	const expect = (label, actual, expected) => {
		if (actual !== expected) problems.push(`${label}: expected ${expected}, found ${actual}`);
	};
	for (const [name, value] of Object.entries(pins.install))
		expect(name, sha256(`${ROOT}${name}`), value);
	const lock = readText(`${ROOT}bun.lock`);
	for (const [name, pin] of Object.entries(pins.packages)) {
		const locked = lockedPackage(lock, name);
		const installed = `${ROOT}node_modules/${name}/`;
		expect(`bun.lock ${name}`, locked.resolved, `${name}@${pin.version}`);
		expect(`bun.lock ${name} integrity`, locked.integrity, pin.integrity);
		expect(`${name} version`, readJson(`${installed}package.json`).version, pin.version);
		for (const [file, value] of Object.entries(pin.files))
			expect(`${name}/${file}`, sha256(`${installed}${file}`), value);
	}
	// The pinned files must also be the ones this runtime loads.
	const entry = fileURLToPath(import.meta.resolve("casbin"));
	const evaluator = createRequire(entry).resolve("@casbin/expression-eval");
	for (const [name, path] of [
		["casbin", entry],
		["@casbin/expression-eval", evaluator],
	]) {
		const file = Object.keys(pins.packages[name].files).find((each) =>
			path.endsWith(`/node_modules/${name}/${each}`),
		);
		expect(`${name} loads ${relative(ROOT, path)}`, file, pins.packages[name].entry);
	}
	return problems;
}

/** Fails closed when a frozen input, a judging module or an installed Casbin file has changed. */
export function verifyPins() {
	const pins = readJson(`${ROOT}pins.json`);
	const found = Object.fromEntries(pinnedFiles().map((name) => [name, sha256(`${ROOT}${name}`)]));
	const problems = packageProblems(pins);
	for (const name of new Set([...Object.keys(pins.files), ...Object.keys(found)]))
		if (found[name] !== pins.files[name])
			problems.push(`${name}: expected ${pins.files[name]}, found ${found[name]}`);
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
	return pins;
}
