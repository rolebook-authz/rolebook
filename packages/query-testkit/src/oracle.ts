import {
	createAuthorizer,
	PolicyError,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import {
	type CaptureError,
	captureResource,
	captureStrings,
	isObject,
	isRecord,
	MISSING,
	NONE,
	ownData,
	thrownCode,
} from "./capture.js";

/**
 * The reference expectation for one comparison: either the exact authorized keys in reference
 * order, or the single operational failure every candidate operation must report.
 */
export type OracleExpectation =
	| { readonly ok: true; readonly keys: readonly string[] }
	| { readonly ok: false; readonly code: "AUTHORITY_INVALID" | "RESOURCE_INVALID" };

type DeliberateCode = "AUTHORITY_INVALID" | "RESOURCE_INVALID";

/** The oracle's methods, looked up once at the start of the comparison, and their receiver. */
export interface OracleMethods {
	readonly receiver: object;
	readonly authority: (...args: never[]) => unknown;
	readonly keys: (...args: never[]) => unknown;
	readonly load: (...args: never[]) => unknown;
}

function harnessError(message: string): Error {
	return new Error(`query-testkit harness error: ${message}`);
}

/**
 * Await one oracle call directly and capture its result in the first continuation. A fixture
 * signals a known operational failure by throwing an object or function whose own data `code` is
 * exactly one of the two deliberate codes. Anything else thrown rejects the run unchanged.
 */
async function oracleCall<T>(
	oracle: OracleMethods,
	method: (...args: never[]) => unknown,
	args: readonly unknown[],
	capture: (value: unknown) => T,
): Promise<{ ok: true; value: T } | { ok: false; code: DeliberateCode }> {
	let value: unknown;
	try {
		value = await Reflect.apply(method, oracle.receiver, args);
	} catch (error) {
		const code = thrownCode(error);
		if (code === "AUTHORITY_INVALID" || code === "RESOURCE_INVALID") return { ok: false, code };
		throw error;
	}
	return { ok: true, value: capture(value) };
}

/** AUTHORITY_INVALID takes precedence over RESOURCE_INVALID; otherwise the first failure wins. */
function precedence(current: DeliberateCode | undefined, next: DeliberateCode): DeliberateCode {
	return next === "AUTHORITY_INVALID" ? next : (current ?? next);
}

/** The authority, prepared in the continuation that captured it: Core's verdict or a bound authorizer. */
type PreparedAuthority =
	| {
			readonly ok: true;
			readonly bound: ReturnType<ReturnType<typeof createAuthorizer>["bind"]>;
			readonly permission: string;
			readonly resourceType: string;
	  }
	| { readonly ok: false };

/**
 * Capture the authority envelope (own data `policy`, `binding` and `permission`) and, in the same
 * synchronous continuation, compile the policy, bind the binding and run the preflight. Only the
 * bound authorizer or the failure is carried forward: nothing of the adapter's policy or binding is
 * read afterwards. A missing or non-data member is a fixture error. Invalid values in present
 * members are classified by Core: its PolicyError from compile, bind or preflight is expected
 * AUTHORITY_INVALID, and anything else thrown there rejects the run with a fixed harness error.
 */
function prepareAuthority(value: unknown): PreparedAuthority {
	if (!isRecord(value)) throw harnessError("oracle.authority() must resolve to an object");
	const members: Record<string, unknown> = Object.create(null);
	for (const member of ["policy", "binding", "permission"]) {
		const captured = ownData(value, member);
		if (captured === MISSING || captured === NONE)
			throw harnessError(`oracle.authority() must supply its own ${member} property as data`);
		members[member] = captured;
	}
	const { policy, binding, permission } = members;
	if (typeof permission !== "string")
		throw harnessError("oracle.authority() must supply a string permission");
	const resourceType = permission.split(":")[0] ?? "";

	let bound: ReturnType<ReturnType<typeof createAuthorizer>["bind"]>;
	let preflight: ReturnType<typeof bound.allowedScopes>;
	try {
		bound = createAuthorizer(policy as Parameters<typeof createAuthorizer>[0]).bind(
			binding as Parameters<ReturnType<typeof createAuthorizer>["bind"]>[0],
		);
		// Forces Core's complete assignment validation even when the universe is empty. The scope
		// list itself never grants access, and the candidate's scope lists are never consulted.
		preflight = bound.allowedScopes({ permission, scopeType: resourceType });
	} catch (error) {
		// Core's PolicyError is its verdict on the authority. Anything else is not, and is replaced
		// by a fixed harness error without reading any property of the thrown value.
		if (isPolicyError(error)) return { ok: false };
		throw harnessError("Rolebook Core could not prepare the oracle.authority() result");
	}
	if (preflight.kind === "invalid") return { ok: false };
	return Object.freeze({ ok: true, bound, permission, resourceType });
}

/** Whether Core threw its own PolicyError. A prototype lookup that throws means it did not. */
function isPolicyError(error: unknown): boolean {
	try {
		return error instanceof PolicyError;
	} catch {
		return false;
	}
}

/** Enumerate once and reject a malformed or duplicated enumeration. */
function captureEnumeration(value: unknown): readonly string[] {
	let keys: readonly string[];
	try {
		keys = captureStrings(value, 2 ** 32 - 1);
	} catch (error) {
		throw harnessError(`oracle.keys() result ${(error as CaptureError).message}`);
	}
	const seen = new Set<string>();
	for (const key of keys) {
		if (seen.has(key)) throw harnessError(`oracle.keys() enumerates ${JSON.stringify(key)} twice`);
		seen.add(key);
	}
	return keys;
}

/**
 * The deep own-data snapshot of one loaded resource, identity-checked against its key and the
 * permission's resource type; a contract violation or a wrong identity rejects the run.
 */
function loadedResource(key: string, type: string) {
	return (value: unknown) => {
		if (!isObject(value))
			throw harnessError(`oracle.load(${JSON.stringify(key)}) returned no resource reference`);
		try {
			return captureResource(value, { id: key, type });
		} catch (error) {
			// Capture converts every failing operation to a CaptureError where it is performed.
			throw harnessError(
				`oracle.load(${JSON.stringify(key)}) result ${(error as CaptureError).message}`,
			);
		}
	};
}

/**
 * Pass the snapshot through `trustedResource`. Returns `undefined` when Core rejects it: the
 * row is then RESOURCE_INVALID.
 */
function trusted(resource: Readonly<Record<string, unknown>>): TrustedResource | undefined {
	// Capture has required own `ancestors` and `attributes`; a present but invalid value (including
	// `undefined`) is rejected here or by Core, never defaulted.
	const { ref, ancestors, attributes } = resource;
	if (Object.keys(resource).length !== 3 || ancestors === undefined || attributes === undefined)
		return undefined;
	try {
		return trustedResource(ref as never, ancestors as never, attributes as never);
	} catch {
		return undefined;
	}
}

/**
 * Compute the reference expectation. Uses only the oracle callbacks and Rolebook Core: no
 * candidate code, no shared loader, no SQL.
 */
export async function computeExpectation(oracle: OracleMethods): Promise<OracleExpectation> {
	const authority = await oracleCall(oracle, oracle.authority, [], prepareAuthority);
	if (!authority.ok) return { ok: false, code: authority.code };
	// A failed preflight skips enumeration.
	if (!authority.value.ok) return { ok: false, code: "AUTHORITY_INVALID" };
	const { bound, permission, resourceType } = authority.value;

	const listed = await oracleCall(oracle, oracle.keys, [], captureEnumeration);
	if (!listed.ok) return { ok: false, code: listed.code };

	const allowed: string[] = [];
	let failed: DeliberateCode | undefined;
	for (const key of listed.value) {
		const loaded = await oracleCall(oracle, oracle.load, [key], loadedResource(key, resourceType));
		if (!loaded.ok) {
			failed = precedence(failed, loaded.code);
			continue;
		}
		// Identity validation (during capture) and the Core check both use this one snapshot. Every
		// loaded row is identity-checked and checked by Core, even after an earlier row failed.
		const checked = loaded.value.invalid ? undefined : trusted(loaded.value.value);
		const decision = checked ? bound.check({ permission, resource: checked }) : undefined;
		if (decision?.code === "ALLOWED") allowed.push(key);
		else if (decision?.code !== "EXPLICIT_DENY" && decision?.code !== "NOT_GRANTED")
			failed = precedence(failed, "RESOURCE_INVALID");
	}
	if (failed) return { ok: false, code: failed };
	return { ok: true, keys: Object.freeze(allowed) };
}
