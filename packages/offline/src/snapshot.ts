import { canonicalValueJson } from "@rolebook/core";
import { concat, sha256Hex, u32be, utf8 } from "./bytes.js";
import { refuse } from "./failure.js";
import { closedObject, isObject, type JsonObject, member, type P1Value } from "./json.js";

/** The admitted signed snapshot, split into its four exact members. */
export interface SnapshotParts {
	/** The whole admitted snapshot object, as P1 produced it. */
	readonly raw: JsonObject;
	readonly policy: P1Value;
	/** Absent members stay absent: missing is never `null` and never a default. */
	readonly binding: JsonObject | undefined;
	readonly resource: JsonObject | undefined;
	readonly permission: string;
	readonly field: string | undefined;
}

/**
 * Closes the snapshot shape. Unknown members and wrongly typed `request` members are malformed.
 * An absent `binding` or `resource` is left for the snapshot key, manifest and Core checks, which
 * report missing required structure as `incomplete_snapshot`.
 */
export function parseSnapshot(value: P1Value | undefined): SnapshotParts {
	const raw = closedObject(value, ["policy", "request"], ["binding", "resource"]);
	if (raw === undefined) refuse("malformed_bundle");
	const binding = member(raw, "binding");
	const resource = member(raw, "resource");
	if (
		(binding !== undefined &&
			closedObject(binding, [], ["subject", "principals", "assignments", "context"]) ===
				undefined) ||
		(resource !== undefined &&
			closedObject(resource, [], ["ref", "ancestors", "attributes"]) === undefined)
	)
		refuse("malformed_bundle");
	const request = closedObject(raw.request, ["permission"], ["field"]);
	if (request === undefined || typeof request.permission !== "string") refuse("malformed_bundle");
	const field = member(request, "field");
	if (field !== undefined && typeof field !== "string") refuse("malformed_bundle");
	return {
		raw,
		policy: raw.policy as P1Value,
		binding: binding as JsonObject | undefined,
		resource: resource as JsonObject | undefined,
		permission: request.permission,
		field,
	};
}

/** A required identity member: absent is incomplete, present but not a string is malformed. */
function identity(object: JsonObject | undefined, key: string): string {
	const value = object === undefined ? undefined : member(object, key);
	if (value === undefined) refuse("incomplete_snapshot");
	if (typeof value !== "string") refuse("malformed_bundle");
	return value;
}

function container(object: JsonObject | undefined, key: string): JsonObject {
	const value = object === undefined ? undefined : member(object, key);
	if (value === undefined) refuse("incomplete_snapshot");
	if (!isObject(value)) refuse("malformed_bundle");
	return value;
}

const KEY_PREFIX = concat([utf8("rolebook-snapshot-key-v1"), new Uint8Array([0])]);

function lengthPrefixed(value: string): Uint8Array {
	const bytes = utf8(value);
	return concat([u32be(bytes.length), bytes]);
}

/**
 * `snapshotKey`: lowercase SHA-256 of `"rolebook-snapshot-key-v1" 0x00`, then length-prefixed
 * UTF-8 subject type, subject id, resource type, resource id and permission, then `0x00` when
 * the field is absent or `0x01` and the length-prefixed field when present.
 */
export function deriveSnapshotKey(snapshot: SnapshotParts): string {
	const subject = container(snapshot.binding, "subject");
	const ref = container(snapshot.resource, "ref");
	const parts = [
		KEY_PREFIX,
		lengthPrefixed(identity(subject, "type")),
		lengthPrefixed(identity(subject, "id")),
		lengthPrefixed(identity(ref, "type")),
		lengthPrefixed(identity(ref, "id")),
		lengthPrefixed(snapshot.permission),
	];
	if (snapshot.field === undefined) parts.push(new Uint8Array([0]));
	else parts.push(new Uint8Array([1]), lengthPrefixed(snapshot.field));
	return sha256Hex(concat(parts));
}

/** SHA-256 of the UTF-8 Core-v4 canonical JSON of the admitted snapshot, excluding metadata. */
export function snapshotContentSha256(snapshot: SnapshotParts): string {
	return sha256Hex(canonicalValueJson(snapshot.raw));
}
