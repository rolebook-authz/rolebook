import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_DIRECTORY } from "../prototypes/decision-contract/generate.js";
import type { CorpusManifest } from "../prototypes/decision-contract/manifest.js";

export const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
export const FIXTURES = join(REPO_ROOT, FIXTURE_DIRECTORY);

export function readJson(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

export function loadManifest(): CorpusManifest {
	return readJson(join(FIXTURES, "manifest.json")) as CorpusManifest;
}

export function readWire(id: string): Uint8Array | undefined {
	try {
		return readFileSync(join(FIXTURES, `${id}.wire`));
	} catch {
		return undefined;
	}
}

/**
 * Structural equality for decoded JSON values that never reserializes: numbers by Object.is (so
 * -0, infinities and NaN stay distinct), strings by code units, objects by prototype, own key
 * order and data-property descriptors, arrays element by element.
 */
export function sameJsonValue(left: unknown, right: unknown): boolean {
	if (typeof left === "number" || typeof right === "number") return Object.is(left, right);
	if (left === null || typeof left !== "object") return left === right;
	if (right === null || typeof right !== "object") return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
	const leftKeys = Reflect.ownKeys(left);
	const rightKeys = Reflect.ownKeys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	return leftKeys.every((key, index) => {
		if (key !== rightKeys[index]) return false;
		const a = Object.getOwnPropertyDescriptor(left, key);
		const b = Object.getOwnPropertyDescriptor(right, key);
		if (a === undefined || b === undefined || !("value" in a) || !("value" in b)) return false;
		if (a.enumerable !== b.enumerable || a.writable !== b.writable) return false;
		return a.configurable === b.configurable && sameJsonValue(a.value, b.value);
	});
}
