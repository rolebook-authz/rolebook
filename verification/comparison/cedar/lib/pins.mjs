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

/** Compare every frozen input and the installed Cedar package with pins.json. Throws on drift. */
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
	if (problems.length > 0) throw new Error(`Pinned inputs changed:\n${problems.join("\n")}`);
	return pins;
}
