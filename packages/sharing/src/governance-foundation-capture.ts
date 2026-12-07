/**
 * @internal PROVISIONAL ROLEBOOK-74 governance FOUNDATION: immutable payload capture and digest
 * input. Not exported from any entry point. Capturing a payload authorizes nothing; it only fixes
 * the exact bytes a later request, approval and effect are bound to.
 *
 * Capture reads own enumerable data properties once each, after checking the prototype, and
 * refuses accessors, symbol keys, unknown keys, missing keys, proxies that throw, and any value
 * outside the closed grammar. The result is deeply frozen and built only from captured
 * primitives, so mutating the caller's object afterwards cannot change it.
 */
import { createHash } from "node:crypto";
import { validEpochMs } from "./epoch.js";
import {
	GOVERNANCE_FOUNDATION_COMMAND_KINDS,
	GOVERNANCE_FOUNDATION_LIMITS,
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationCommandKind,
	type GovernanceFoundationFormerOwnerMode,
	type GovernanceFoundationPayload,
	type GovernanceFoundationPolicyRolePair,
	type GovernanceFoundationPriorWitness,
	type GovernanceFoundationRef,
	type GovernanceFoundationResource,
} from "./governance-foundation-types.js";

/** Raised inside capture for any malformed value; never escapes this module. */
const MALFORMED: unique symbol = Symbol("malformed");

const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const hasOwn = Object.hasOwn;

export function governanceFoundationOpaqueId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= GOVERNANCE_FOUNDATION_LIMITS.opaqueIdLength
	);
}

/**
 * Own data properties of a plain object whose key set is exactly `required` plus any subset of
 * `optional`. Anything else throws `MALFORMED`.
 */
function exactRecord(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw MALFORMED;
	const prototype = getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) throw MALFORMED;
	const keys = ownKeys(value);
	if (keys.length > required.length + optional.length) throw MALFORMED;
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key)))
			throw MALFORMED;
		const descriptor = getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) throw MALFORMED;
		result[key] = descriptor.value;
	}
	for (const key of required) if (!hasOwn(result, key)) throw MALFORMED;
	return result;
}

function opaque(value: unknown): string {
	if (!governanceFoundationOpaqueId(value)) throw MALFORMED;
	return value;
}

function ref(value: unknown): GovernanceFoundationRef {
	const source = exactRecord(value, ["type", "id"]);
	return Object.freeze({ type: opaque(source.type), id: opaque(source.id) });
}

function resource(value: unknown): GovernanceFoundationResource {
	const source = exactRecord(value, ["type", "id", "incarnation"]);
	return Object.freeze({
		type: opaque(source.type),
		id: opaque(source.id),
		incarnation: opaque(source.incarnation),
	});
}

/** Exact expiry: a nonnegative safe-integer epoch millisecond, or `null` for permanent. */
function expiry(value: unknown): number | null {
	if (value === null) return null;
	if (!validEpochMs(value) || value < 0) throw MALFORMED;
	return value;
}

function membershipWitness(
	value: unknown,
): Extract<GovernanceFoundationPriorWitness, { kind: "membership" }> {
	const source = exactRecord(value, ["kind", "membershipId", "role", "expiresAt"]);
	if (source.kind !== "membership") throw MALFORMED;
	return Object.freeze({
		kind: "membership",
		membershipId: opaque(source.membershipId),
		role: opaque(source.role),
		expiresAt: expiry(source.expiresAt),
	});
}

function ownershipWitness(
	value: unknown,
): Extract<GovernanceFoundationPriorWitness, { kind: "ownership" }> {
	const source = exactRecord(value, ["kind", "owner", "ownershipRevision"]);
	if (source.kind !== "ownership") throw MALFORMED;
	return Object.freeze({
		kind: "ownership",
		owner: ref(source.owner),
		ownershipRevision: opaque(source.ownershipRevision),
	});
}

function absentWitness(value: unknown): { readonly kind: "absent" } {
	const source = exactRecord(value, ["kind"]);
	if (source.kind !== "absent") throw MALFORMED;
	return Object.freeze({ kind: "absent" });
}

function formerOwnerMode(value: unknown): GovernanceFoundationFormerOwnerMode {
	const probe = exactRecord(value, ["mode"], ["role"]);
	if (probe.mode === "none" && !hasOwn(probe, "role")) return Object.freeze({ mode: "none" });
	if (probe.mode === "role" && hasOwn(probe, "role"))
		return Object.freeze({ mode: "role", role: opaque(probe.role) });
	throw MALFORMED;
}

function commandKind(value: unknown): GovernanceFoundationCommandKind {
	for (const kind of GOVERNANCE_FOUNDATION_COMMAND_KINDS) if (value === kind) return kind;
	throw MALFORMED;
}

const COMMON_KEYS = ["version", "command", "tenantId", "resource", "target", "prior"] as const;

function capturePayload(value: unknown): GovernanceFoundationPayload {
	// One read of every own property; the exact key set then depends on the captured command.
	const source = exactRecord(value, COMMON_KEYS, ["role", "expiresAt", "formerOwner"]);
	const command = commandKind(source.command);
	const extra: readonly string[] =
		command === "grantRole" || command === "changeRole"
			? ["role", "expiresAt"]
			: command === "transferOwnership"
				? ["formerOwner"]
				: [];
	for (const key of ["role", "expiresAt", "formerOwner"])
		if (hasOwn(source, key) !== extra.includes(key)) throw MALFORMED;
	if (source.version !== GOVERNANCE_FOUNDATION_PAYLOAD_VERSION) throw MALFORMED;
	const common = {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		tenantId: opaque(source.tenantId),
		resource: resource(source.resource),
		target: ref(source.target),
	} as const;
	switch (command) {
		case "grantRole":
			return Object.freeze({
				...common,
				command,
				role: opaque(source.role),
				expiresAt: expiry(source.expiresAt),
				prior: absentWitness(source.prior),
			});
		case "changeRole":
			return Object.freeze({
				...common,
				command,
				role: opaque(source.role),
				expiresAt: expiry(source.expiresAt),
				prior: membershipWitness(source.prior),
			});
		case "revokeMember":
			return Object.freeze({ ...common, command, prior: membershipWitness(source.prior) });
		case "transferOwnership": {
			const prior = ownershipWitness(source.prior);
			// The incoming owner must differ from the witnessed current owner.
			if (prior.owner.type === common.target.type && prior.owner.id === common.target.id)
				throw MALFORMED;
			return Object.freeze({
				...common,
				command,
				formerOwner: formerOwnerMode(source.formerOwner),
				prior,
			});
		}
	}
}

/**
 * Canonical text of a captured payload: JSON with object keys sorted by code unit. Only the
 * captured grammar reaches this function (strings, safe integers, `null`, frozen plain objects),
 * so it is total and injective over captured payloads.
 */
export function canonicalGovernanceFoundationJson(value: unknown): string {
	if (value === null || typeof value === "string" || typeof value === "number")
		return JSON.stringify(value);
	if (typeof value !== "object" || Array.isArray(value))
		throw new TypeError("governance foundation: non-canonical value");
	const keys = Object.keys(value).sort();
	return `{${keys
		.map(
			(key) =>
				`${JSON.stringify(key)}:${canonicalGovernanceFoundationJson((value as Record<string, unknown>)[key])}`,
		)
		.join(",")}}`;
}

/** SHA-256 (hex) over the canonical payload text. The version tag is inside the payload. */
export function governanceFoundationPayloadDigest(payload: GovernanceFoundationPayload): string {
	return createHash("sha256")
		.update(canonicalGovernanceFoundationJson(payload), "utf8")
		.digest("hex");
}

export type GovernanceFoundationCaptureResult =
	| {
			readonly ok: true;
			readonly payload: GovernanceFoundationPayload;
			readonly digest: string;
			readonly canonical: string;
	  }
	| { readonly ok: false; readonly code: "INVALID_REQUEST" };

const INVALID: GovernanceFoundationCaptureResult = Object.freeze({
	ok: false,
	code: "INVALID_REQUEST",
});

/**
 * Capture one governed command payload. A malformed request is terminal `INVALID_REQUEST`; there
 * is no partial capture, no default role or expiry, and no fallback to a non-governed command.
 */
export function captureGovernanceFoundationPayload(
	value: unknown,
): GovernanceFoundationCaptureResult {
	try {
		const payload = capturePayload(value);
		const canonical = canonicalGovernanceFoundationJson(payload);
		const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
		return Object.freeze({ ok: true, payload, digest, canonical });
	} catch {
		// MALFORMED, or a proxy trap or accessor that threw: the same fixed refusal.
		return INVALID;
	}
}

/** Strict capture of a reference; `undefined` when malformed. */
export function captureGovernanceFoundationRef(
	value: unknown,
): GovernanceFoundationRef | undefined {
	try {
		return ref(value);
	} catch {
		return undefined;
	}
}

/** Strict capture of a policy/role pair; `undefined` when malformed. */
export function captureGovernanceFoundationPolicyRolePair(
	value: unknown,
): GovernanceFoundationPolicyRolePair | undefined {
	try {
		const source = exactRecord(value, [
			"policyRevision",
			"tenantRoleRevision",
			"governanceRuleId",
			"governanceRuleRevision",
		]);
		return Object.freeze({
			policyRevision: opaque(source.policyRevision),
			tenantRoleRevision: opaque(source.tenantRoleRevision),
			governanceRuleId: opaque(source.governanceRuleId),
			governanceRuleRevision: opaque(source.governanceRuleRevision),
		});
	} catch {
		return undefined;
	}
}

/**
 * Strict capture of a current prior-state witness read at seal. `undefined` when malformed, so a
 * caller can tell unreadable evidence (unavailable) from a well-formed different state (mismatch).
 */
export function captureGovernanceFoundationPriorWitness(
	value: unknown,
): GovernanceFoundationPriorWitness | undefined {
	try {
		const kind = exactRecord(
			value,
			["kind"],
			["membershipId", "role", "expiresAt", "owner", "ownershipRevision"],
		).kind;
		if (kind === "absent") return absentWitness(value);
		if (kind === "membership") return membershipWitness(value);
		if (kind === "ownership") return ownershipWitness(value);
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Strict capture of a dense array of references (a complete principal closure). `undefined` when
 * malformed, empty, oversized or duplicated: an unreadable closure is never treated as empty.
 */
export function captureGovernanceFoundationClosure(
	value: unknown,
): readonly GovernanceFoundationRef[] | undefined {
	try {
		if (!Array.isArray(value) || getPrototypeOf(value) !== Array.prototype) return undefined;
		const length: unknown = getOwnPropertyDescriptor(value, "length")?.value;
		if (
			typeof length !== "number" ||
			length < 1 ||
			length > GOVERNANCE_FOUNDATION_LIMITS.maxClosure ||
			ownKeys(value).length !== length + 1
		)
			return undefined;
		const result: GovernanceFoundationRef[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor)) return undefined;
			const captured = ref(descriptor.value);
			if (result.some((other) => sameGovernanceFoundationRef(other, captured))) return undefined;
			result.push(captured);
		}
		return Object.freeze(result);
	} catch {
		return undefined;
	}
}

export function sameGovernanceFoundationRef(
	left: GovernanceFoundationRef,
	right: GovernanceFoundationRef,
): boolean {
	return left.type === right.type && left.id === right.id;
}
