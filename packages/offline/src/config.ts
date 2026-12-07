import { copyBytes } from "./bytes.js";
import { IDENTIFIER, KID, QUALIFICATION_ID } from "./constants.js";
import type { RandomFn, SignFn, VerifyFn } from "./crypto.js";
import { matches } from "./json.js";
import { readRecord } from "./record.js";

export interface Root {
	readonly rootId: string;
	readonly kid: string;
	readonly publicKey: Uint8Array;
	readonly issuer: string;
	readonly authorityScope: string;
	readonly audience: string;
}

type Method = (...args: unknown[]) => unknown;

/** Dependencies shared by the verifier and the issuer, captured once at construction. */
export interface Dependencies {
	readonly now: () => unknown;
	readonly read: Method;
	readonly verify: VerifyFn;
}

export interface VerifierRuntime extends Dependencies {
	readonly roots: ReadonlyMap<string, Root>;
	readonly rootsByKid: ReadonlyMap<string, Root>;
	readonly enforcementQualified: boolean;
	readonly finalize: Method;
	readonly installLease: Method;
}

export interface IssuerRuntime extends Dependencies {
	readonly root: Root;
	readonly sign: SignFn;
	readonly random: RandomFn;
	readonly signingKid: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly reserve: Method;
}

function invalid(what: string): never {
	throw new TypeError(`@rolebook/offline: invalid ${what}`);
}

function record(
	value: unknown,
	what: string,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	return readRecord(value, required, optional) ?? invalid(what);
}

/** Captures a method once, bound to its adapter, so later adapter mutation changes nothing. */
function method(target: unknown, name: string, what: string): Method {
	if (typeof target !== "object" || target === null) invalid(what);
	const fn: unknown = Reflect.get(target, name);
	if (typeof fn !== "function") invalid(`${what}.${name}`);
	return (...args) => Reflect.apply(fn as Method, target, args);
}

function parseRoot(value: unknown): Root {
	const root = record(value, "root", [
		"rootId",
		"kid",
		"publicKey",
		"issuer",
		"authorityScope",
		"audience",
	]);
	const publicKey = copyBytes(root.publicKey, 32);
	if (
		!matches(root.rootId, IDENTIFIER) ||
		!matches(root.kid, KID) ||
		publicKey?.length !== 32 ||
		!matches(root.issuer, IDENTIFIER) ||
		!matches(root.authorityScope, IDENTIFIER) ||
		!matches(root.audience, IDENTIFIER)
	)
		invalid("root");
	return Object.freeze({
		rootId: root.rootId,
		kid: root.kid,
		publicKey,
		issuer: root.issuer,
		authorityScope: root.authorityScope,
		audience: root.audience,
	});
}

function common(config: Record<string, unknown>): Dependencies {
	return {
		now: method(config.clock, "now", "clock") as () => unknown,
		read: method(config.state, "read", "state"),
		verify: method(config.crypto, "verify", "crypto"),
	};
}

/**
 * Validates and copies a verifier configuration. Root IDs, root kids and namespaces are each
 * unique; one root public key may serve separately configured namespaces under distinct root IDs
 * and kids. `ui_only` forbids and `enforcement_qualified` requires a reviewed host qualification
 * ID. Nothing here can make a host qualified: that is the owner's assertion.
 */
export function readVerifyConfig(value: unknown): VerifierRuntime {
	const config = record(
		value,
		"verifier configuration",
		["roots", "clock", "state", "crypto", "qualification"],
		["hostQualificationId"],
	);
	const qualification = config.qualification;
	if (qualification === "ui_only") {
		if (Object.hasOwn(config, "hostQualificationId")) invalid("hostQualificationId");
	} else if (qualification === "enforcement_qualified") {
		if (!matches(config.hostQualificationId, QUALIFICATION_ID)) invalid("hostQualificationId");
	} else invalid("qualification");
	const list = config.roots;
	if (!Array.isArray(list) || list.length === 0) invalid("roots");
	const roots = new Map<string, Root>();
	const rootsByKid = new Map<string, Root>();
	const namespaces = new Set<string>();
	for (let index = 0; index < list.length; index++) {
		const root = parseRoot(list[index]);
		const namespace = `${root.issuer}\u0000${root.authorityScope}\u0000${root.audience}`;
		if (roots.has(root.rootId) || rootsByKid.has(root.kid) || namespaces.has(namespace))
			invalid("roots");
		roots.set(root.rootId, root);
		rootsByKid.set(root.kid, root);
		namespaces.add(namespace);
	}
	return Object.freeze({
		...common(config),
		roots,
		rootsByKid,
		enforcementQualified: qualification === "enforcement_qualified",
		finalize: method(config.state, "finalize", "state"),
		installLease: method(config.state, "installLease", "state"),
	});
}

/** Validates and copies an issuer configuration. */
export function readIssuerConfig(value: unknown): IssuerRuntime {
	const config = record(value, "issuer configuration", [
		"root",
		"clock",
		"state",
		"crypto",
		"randomBytes",
		"signingKid",
		"modelId",
		"policyGeneration",
		"sequenceAllocator",
	]);
	const root = parseRoot(config.root);
	const { signingKid, modelId, policyGeneration, randomBytes } = config;
	if (!matches(signingKid, KID) || signingKid === root.kid) invalid("signingKid");
	if (!matches(modelId, IDENTIFIER) || !matches(policyGeneration, IDENTIFIER))
		invalid("policy identity");
	if (typeof randomBytes !== "function") invalid("randomBytes");
	return Object.freeze({
		...common(config),
		root,
		sign: method(config.crypto, "sign", "crypto") as SignFn,
		random: (length: number) => Reflect.apply(randomBytes as Method, undefined, [length]),
		signingKid,
		modelId,
		policyGeneration,
		reserve: method(config.sequenceAllocator, "reserve", "sequenceAllocator"),
	});
}
