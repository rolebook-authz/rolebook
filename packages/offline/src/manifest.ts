import { canonicalValueJson } from "@rolebook/core";
import { sha256Hex } from "./bytes.js";
import {
	IDENTIFIER,
	MAX_FACT_AGE_MS,
	MAX_MANIFEST_ENTRIES,
	MAX_MANIFEST_PATHS,
} from "./constants.js";
import { refuse } from "./failure.js";
import {
	closedObject,
	isObject,
	isPositiveInteger,
	type JsonObject,
	matches,
	member,
	type P1Value,
} from "./json.js";
import type { SnapshotParts } from "./snapshot.js";
import type { OfflineFailure, ProviderManifestClass } from "./types.js";

export interface ManifestEntry {
	readonly class: ProviderManifestClass;
	readonly path: string;
}

export interface Manifest {
	readonly id: string;
	readonly maxFactAgeMs: number;
	readonly required: readonly ManifestEntry[];
	readonly digest: string;
}

/** The Core fact root each class may name a fact path under; others allow only `$present`. */
const FACT_ROOT: Readonly<Record<ProviderManifestClass, string | undefined>> = {
	subject: "subject",
	principals: undefined,
	assignments: undefined,
	resource: undefined,
	ancestors: undefined,
	resource_attributes: "resource",
	context: "context",
};
const CLASSES = Object.keys(FACT_ROOT);
const PRESENT = "$present";
const STRUCTURAL: readonly ProviderManifestClass[] = [
	"subject",
	"assignments",
	"resource",
	"ancestors",
];
/** Core's fact segment grammar (safe policy name), depth and length bounds. */
const SEGMENT = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);
const FACT_MAX_LENGTH = 512;
const FACT_MAX_SEGMENTS = 16;

function validPath(cls: ProviderManifestClass, path: unknown): path is string {
	if (path === PRESENT) return true;
	const root = FACT_ROOT[cls];
	if (root === undefined || typeof path !== "string" || path.length > FACT_MAX_LENGTH) return false;
	const [head, ...segments] = path.split(".");
	return (
		head === root &&
		segments.length > 0 &&
		segments.length <= FACT_MAX_SEGMENTS &&
		segments.every((segment) => SEGMENT.test(segment) && !UNSAFE.has(segment))
	);
}

function entries(value: P1Value | undefined, fail: OfflineFailure): ManifestEntry[] {
	if (!Array.isArray(value) || value.length > MAX_MANIFEST_ENTRIES) refuse(fail);
	const out: ManifestEntry[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		const entry = closedObject(item, ["class", "paths"]);
		if (entry === undefined || typeof entry.class !== "string" || !CLASSES.includes(entry.class))
			refuse(fail);
		const cls = entry.class as ProviderManifestClass;
		const paths = entry.paths;
		if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_MANIFEST_PATHS)
			refuse(fail);
		const distinct = new Set<string>();
		for (const path of paths) {
			if (!validPath(cls, path) || distinct.has(path)) refuse(fail);
			distinct.add(path);
			const pair = `${cls}\u0000${path}`;
			if (seen.has(pair)) refuse(fail);
			seen.add(pair);
			out.push({ class: cls, path });
		}
	}
	return out;
}

/**
 * Validates the closed lease `providerManifest` and derives its canonical digest. `optional`
 * entries are validated (class, path grammar, uniqueness, disjointness from `required`) and
 * covered by the digest, but impose no presence check: they mark fact paths allowed to be absent.
 * Unknown class or path is a manifest-entry schema failure; it does not restrict extra valid Core
 * values carried in a signed snapshot, which P1/Core admit and the provider contract owns (§4).
 */
export function parseManifest(value: P1Value | undefined, fail: OfflineFailure): Manifest {
	const object = closedObject(value, ["id", "maxFactAgeMs", "required", "optional"]);
	if (object === undefined || !matches(object.id, IDENTIFIER)) refuse(fail);
	const maxFactAgeMs = object.maxFactAgeMs;
	if (!isPositiveInteger(maxFactAgeMs) || maxFactAgeMs > MAX_FACT_AGE_MS) refuse(fail);
	const required = entries(object.required, fail);
	const optional = entries(object.optional, fail);
	const requiredPairs = new Set(required.map((entry) => `${entry.class}\u0000${entry.path}`));
	for (const entry of optional)
		if (requiredPairs.has(`${entry.class}\u0000${entry.path}`)) refuse(fail);
	for (const cls of STRUCTURAL) if (!requiredPairs.has(`${cls}\u0000${PRESENT}`)) refuse(fail);
	return {
		id: object.id,
		maxFactAgeMs,
		required,
		digest: sha256Hex(canonicalValueJson(object)),
	};
}

/** Core's fact resolution: own data members of plain objects only, never an invented value. */
function resolve(root: unknown, segments: readonly string[]): boolean {
	let current = root;
	for (const segment of segments) {
		if (!isObject(current) || !Object.hasOwn(current, segment)) return false;
		current = current[segment];
	}
	return true;
}

function factRoot(
	attributes: P1Value | undefined,
	type: P1Value | undefined,
	id: P1Value | undefined,
): JsonObject {
	return { ...(isObject(attributes) ? attributes : {}), type: type ?? null, id: id ?? null };
}

function present(entry: ManifestEntry, snapshot: SnapshotParts): boolean {
	const binding = snapshot.binding ?? {};
	const resource = snapshot.resource ?? {};
	const subject = member(binding, "subject");
	const context = member(binding, "context");
	const attributes = member(resource, "attributes");
	const segments = entry.path.split(".").slice(1);
	const isPresent = entry.path === PRESENT;
	switch (entry.class) {
		case "subject":
			if (!isObject(subject)) return false;
			return (
				isPresent ||
				resolve(
					factRoot(member(subject, "attributes"), member(subject, "type"), member(subject, "id")),
					segments,
				)
			);
		case "principals":
			return Array.isArray(member(binding, "principals"));
		case "assignments":
			return Array.isArray(member(binding, "assignments"));
		case "resource":
			return snapshot.resource !== undefined;
		case "ancestors":
			return Array.isArray(member(resource, "ancestors"));
		case "resource_attributes": {
			if (!isObject(attributes)) return false;
			const ref = member(resource, "ref");
			const refObject = isObject(ref) ? ref : {};
			return (
				isPresent ||
				resolve(factRoot(attributes, member(refObject, "type"), member(refObject, "id")), segments)
			);
		}
		default:
			return isObject(context) && (isPresent || resolve(context, segments));
	}
}

/**
 * The signed snapshot must carry every manifest-required structural member and fact path.
 * Optional entries and un-enumerated optional values (for example principals or context under a
 * manifest without such an entry) never refuse here. This proves requested coverage only:
 * element-level completeness of assignments, principals and ancestry is the qualified provider's
 * obligation and cannot be read from the JSON.
 */
export function checkClosure(manifest: Manifest, snapshot: SnapshotParts): void {
	for (const entry of manifest.required)
		if (!present(entry, snapshot)) refuse("incomplete_snapshot");
}
