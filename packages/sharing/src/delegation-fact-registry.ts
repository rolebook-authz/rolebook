/**
 * ROLEBOOK-76 trusted fact-class registry and the static `sessionFactFree` gate.
 *
 * Core makes a missing ordinary fact unknown (an allow needs true, a deny matches true or unknown)
 * but evaluates `exists: false` on a missing fact as TRUE, and `not`/`none` preserve that. So an
 * absent session is not universally "unknown": a rule reading a session or request-derived path
 * could grant or lift a deny for a chain party that has no live session. This gate therefore
 * refuses, before any delegated Core evaluation, every reachable rule that reads a path not backed
 * by a complete transactional projection. It never evaluates a condition and never decides access.
 */
import { createHash } from "node:crypto";
import {
	canonicalValueJson,
	type PolicyCondition,
	type PolicyRule,
	type RolebookPolicy,
} from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import { captureUntrusted } from "./delegated-capture.js";

/** Core's maximum node budget for a captured context. */
export const DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES = 1_024;

export type DurableContextLoader = (
	loaders: readonly string[],
) => Promise<Readonly<Record<string, unknown>>>;

/** Closed fact classes. Only the first three are ever admissible to delegated evaluation. */
export type DelegationFactClass =
	| "identity"
	| "resource"
	| "durableContext"
	| "session"
	| "requestDerived";
const CLASSES: readonly DelegationFactClass[] = [
	"identity",
	"resource",
	"durableContext",
	"session",
	"requestDerived",
];
const ADMISSIBLE: ReadonlySet<DelegationFactClass> = new Set([
	"identity",
	"resource",
	"durableContext",
]);

export interface DelegationFactRegistryEntry {
	/** A `subject.<...>` or `context.<...>` segment prefix. `resource` and subject identity are built in. */
	readonly prefix: string;
	readonly class: DelegationFactClass;
	/** Required exactly for `durableContext`: the named transactional loader with a commit fence. */
	readonly loader?: string;
}

export interface DelegationFactClassification {
	readonly class: DelegationFactClass;
	readonly loader?: string;
}

export interface DelegationFactRegistry {
	readonly version: string;
	/** Digest of version and entries; part of the effect witness and configuration fence. */
	readonly digest: string;
	classify(path: string): DelegationFactClassification | undefined;
}

interface CapturedRegistryEntry {
	readonly parts: readonly string[];
	readonly prefix: string;
	readonly entry: DelegationFactClassification;
}

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_ENTRIES = 128;
const MAX_SEGMENTS = 16;
const registryEntries = new WeakMap<DelegationFactRegistry, readonly CapturedRegistryEntry[]>();

function segments(path: unknown): readonly string[] | undefined {
	if (typeof path !== "string" || path.length > 512) return undefined;
	const parts = path.split(".");
	return parts.length >= 2 &&
		parts.length <= MAX_SEGMENTS + 1 &&
		parts.every((p) => SEGMENT.test(p))
		? parts
		: undefined;
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= path.length && prefix.every((segment, index) => path[index] === segment);
}

const BUILT_IN_IDENTITY: readonly (readonly string[])[] = [
	["subject", "type"],
	["subject", "id"],
];

/**
 * Builds the immutable registry for one adapter/factory. Overlapping or ambiguous prefixes, a
 * built-in collision, a `resource` entry, a missing or stray loader, or an unknown class throws.
 */
export function createDelegationFactRegistry(options: {
	readonly version: string;
	readonly entries: readonly DelegationFactRegistryEntry[];
}): DelegationFactRegistry {
	if (
		options === null ||
		typeof options !== "object" ||
		!validOpaqueId(options.version) ||
		!Array.isArray(options.entries) ||
		options.entries.length > MAX_ENTRIES
	)
		throw new TypeError("Invalid delegation fact registry");
	const captured: {
		parts: readonly string[];
		entry: DelegationFactClassification;
		prefix: string;
	}[] = [];
	for (const raw of options.entries as readonly unknown[]) {
		// Captured once from own data properties: no inherited keys, accessors or re-reads.
		const entry = captureUntrusted(raw) as Record<string, unknown> | undefined;
		if (entry === undefined || entry === null || typeof entry !== "object" || Array.isArray(entry))
			throw new TypeError("Invalid delegation fact registry entry");
		const keys = Object.keys(entry);
		const parts = segments(entry.prefix);
		const cls = entry.class;
		if (
			!parts ||
			(parts[0] !== "subject" && parts[0] !== "context") ||
			typeof cls !== "string" ||
			!(CLASSES as readonly string[]).includes(cls) ||
			keys.some((key) => key !== "prefix" && key !== "class" && key !== "loader") ||
			(cls === "durableContext") !== Object.hasOwn(entry, "loader") ||
			(cls === "durableContext" && (parts[0] !== "context" || !validOpaqueId(entry.loader))) ||
			(cls === "identity" && parts[0] !== "subject") ||
			cls === "resource"
		)
			throw new TypeError("Invalid delegation fact registry entry");
		if (
			BUILT_IN_IDENTITY.some((builtIn) => startsWith(parts, builtIn) || startsWith(builtIn, parts))
		)
			throw new TypeError("Delegation fact registry entry overlaps a built-in class");
		for (const other of captured)
			if (startsWith(parts, other.parts) || startsWith(other.parts, parts))
				throw new TypeError("Delegation fact registry entries overlap");
		captured.push({
			parts: Object.freeze([...parts]),
			prefix: parts.join("."),
			entry: Object.freeze(
				cls === "durableContext"
					? { class: cls, loader: entry.loader as string }
					: { class: cls as DelegationFactClass },
			),
		});
	}
	const canonicalEntries = captured
		.map(({ prefix, entry }) => ({ prefix, ...entry }))
		.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
	const digest = `sha256:${createHash("sha256")
		.update(
			canonicalValueJson({
				v: "rolebook/delegation-fact-registry/v1",
				version: options.version,
				entries: canonicalEntries,
			}),
			"utf8",
		)
		.digest("hex")}`;
	const registry: DelegationFactRegistry = Object.freeze({
		version: options.version,
		digest,
		classify(path: string): DelegationFactClassification | undefined {
			const parts = segments(path);
			if (!parts) return undefined;
			if (parts[0] === "resource") return Object.freeze({ class: "resource" as const });
			if (parts[0] !== "subject" && parts[0] !== "context") return undefined;
			// Built-ins are EXACT leaves: Core's subject facts hold scalar `type`/`id`, so a longer
			// path such as `subject.type.x` is always missing, and `exists:false` on it is TRUE.
			// It must stay unregistered (the gate fails), never be admitted as identity.
			if (
				BUILT_IN_IDENTITY.some(
					(builtIn) => parts.length === builtIn.length && startsWith(parts, builtIn),
				)
			)
				return Object.freeze({ class: "identity" as const });
			if (BUILT_IN_IDENTITY.some((builtIn) => startsWith(parts, builtIn))) return undefined;
			return captured.find((candidate) => startsWith(parts, candidate.parts))?.entry;
		},
	});
	registryEntries.set(registry, Object.freeze(captured));
	return registry;
}

/** One required operation: a concrete `type:action` permission. */
export interface FactGateTuple {
	readonly permission: string;
}

export type FactGateResult =
	| {
			readonly ok: true;
			/** Admissible classes the reachable rules read; each needs its complete projection and fence. */
			readonly classes: readonly DelegationFactClass[];
			/** Durable-context loaders the reachable rules need, sorted. */
			readonly loaders: readonly string[];
	  }
	| { readonly ok: false; readonly code: "UNAVAILABLE"; readonly reason: string };

const MAX_WALK_DEPTH = 64;

/** Complete inherited rule closure of one role, or `undefined` for a missing/corrupt role graph. */
function closure(policy: RolebookPolicy, roleName: string): readonly PolicyRule[] | undefined {
	const rules: PolicyRule[] = [];
	const visited = new Set<string>();
	const pending = [roleName];
	for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
		if (visited.has(name)) continue;
		visited.add(name);
		const role = Object.hasOwn(policy.roles, name) ? policy.roles[name] : undefined;
		if (!role || !Array.isArray(role.rules)) return undefined;
		rules.push(...role.rules);
		pending.push(...(role.inherits ?? []));
	}
	return rules;
}

function ruleCanMatch(rule: PolicyRule, permission: string): boolean {
	const [type] = permission.split(":");
	return rule.permission === permission || rule.permission === `${type}:*`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Internal helper used by `checkDelegated()` to verify that a captured durable-context object
 * contains every registered prefix owned by every required loader, so a partial `{}` cannot make
 * `exists: false` evaluate to `true`.
 */
export function durableContextHasRequiredPrefixes(
	registry: DelegationFactRegistry,
	loaders: readonly string[],
	context: unknown,
	policy?: RolebookPolicy,
	tuples?: readonly FactGateTuple[],
): context is Readonly<Record<string, unknown>> {
	const entries = registryEntries.get(registry);
	if (!entries || !isPlainObject(context)) return false;
	const requiredEntries: CapturedRegistryEntry[] = [];
	for (const loader of loaders) {
		const matched = entries.filter(
			(item) => item.entry.class === "durableContext" && item.entry.loader === loader,
		);
		if (matched.length === 0) return false;
		requiredEntries.push(...matched);
	}
	const deeperPrefixes = new Set<string>();
	if (policy && tuples && tuples.length > 0) {
		const permissions = tuples.map((tuple) => tuple?.permission);
		const recordAccessed = (path: unknown) => {
			const parts = segments(path);
			if (!parts || parts[0] !== "context") return;
			const entry = entries.find((candidate) => startsWith(parts, candidate.parts));
			if (entry && parts.length > entry.parts.length) deeperPrefixes.add(entry.prefix);
		};
		const walkPaths = (node: PolicyCondition, depth: number): void => {
			if (depth > MAX_WALK_DEPTH || node === null || typeof node !== "object") return;
			const record = node as Record<string, unknown>;
			if (Object.hasOwn(record, "fact")) {
				recordAccessed(record.fact);
				const value = record.value;
				if (
					value !== null &&
					typeof value === "object" &&
					!Array.isArray(value) &&
					Object.hasOwn(value, "fact")
				)
					recordAccessed((value as { fact: unknown }).fact);
				return;
			}
			for (const key of ["all", "any", "none"] as const)
				if (Object.hasOwn(record, key) && Array.isArray(record[key])) {
					for (const child of record[key] as readonly PolicyCondition[])
						walkPaths(child, depth + 1);
					return;
				}
			if (Object.hasOwn(record, "not")) walkPaths(record.not as PolicyCondition, depth + 1);
		};
		for (const roleName of Object.keys(policy.roles)) {
			const rules = closure(policy, roleName);
			if (!rules) return false;
			if (!rules.some((rule) => permissions.some((p) => ruleCanMatch(rule, p as string)))) continue;
			for (const rule of rules) if (rule.where !== undefined) walkPaths(rule.where, 0);
		}
	}
	for (const item of requiredEntries) {
		const pathSegments = item.parts.slice(1);
		if (pathSegments.length === 0) return false;
		let current: unknown = context;
		for (let index = 0; index < pathSegments.length; index += 1) {
			if (!isPlainObject(current)) return false;
			const segment = pathSegments[index] as string;
			if (!Object.hasOwn(current, segment)) return false;
			current = current[segment];
			if (index < pathSegments.length - 1 && !isPlainObject(current)) return false;
		}
		if (current === undefined) return false;
		if (deeperPrefixes.has(item.prefix) && !isPlainObject(current)) return false;
	}
	return true;
}

/**
 * Static proof that no rule reachable for `tuples` reads a session, request-derived, unregistered
 * or unknown-root path, in allow or deny, at any depth or operand position. Every role whose
 * complete inherited closure can match any tuple has its WHOLE closure walked. Any failure,
 * including an unrecognised condition shape or an unregistered registry, is unavailable.
 */
export function sessionFactFree(
	policy: RolebookPolicy,
	tuples: readonly FactGateTuple[],
	registry: DelegationFactRegistry,
): FactGateResult {
	const unavailable = (reason: string) =>
		Object.freeze({ ok: false as const, code: "UNAVAILABLE" as const, reason });
	try {
		if (!registryEntries.has(registry)) return unavailable("registry");
		if (!Array.isArray(tuples) || tuples.length === 0) return unavailable("tuples");
		const permissions = tuples.map((tuple) => tuple?.permission);
		if (permissions.some((p) => typeof p !== "string" || p.split(":").length !== 2))
			return unavailable("tuples");
		const classes = new Set<DelegationFactClass>();
		const loaders = new Set<string>();
		let failure: string | undefined;
		const visitPath = (path: unknown) => {
			const classified = typeof path === "string" ? registry.classify(path) : undefined;
			if (!classified) failure ??= "unregistered";
			else if (!ADMISSIBLE.has(classified.class)) failure ??= classified.class;
			else {
				classes.add(classified.class);
				if (classified.loader) loaders.add(classified.loader);
			}
		};
		const walk = (node: PolicyCondition, depth: number): void => {
			if (failure) return;
			if (depth > MAX_WALK_DEPTH || node === null || typeof node !== "object") {
				failure = "shape";
				return;
			}
			const record = node as Record<string, unknown>;
			// Exactly one compiled node shape (defense in depth; Core validation already rejects
			// mixtures): a leaf has only fact/operator[/value]; a logical node has exactly one key.
			const keys = Object.keys(record);
			const logical = keys.filter((key) => ["all", "any", "none", "not"].includes(key));
			if (
				Object.hasOwn(record, "fact")
					? logical.length > 0 ||
						keys.some((key) => key !== "fact" && key !== "operator" && key !== "value") ||
						typeof record.operator !== "string"
					: logical.length !== 1 || keys.length !== 1
			) {
				failure = "shape";
				return;
			}
			if (Object.hasOwn(record, "fact")) {
				visitPath(record.fact);
				const value = record.value;
				if (
					value !== null &&
					typeof value === "object" &&
					!Array.isArray(value) &&
					Object.hasOwn(value, "fact")
				)
					visitPath((value as { fact: unknown }).fact);
				return;
			}
			for (const key of ["all", "any", "none"] as const)
				if (Object.hasOwn(record, key)) {
					const children = record[key];
					if (!Array.isArray(children)) failure = "shape";
					else for (const child of children) walk(child as PolicyCondition, depth + 1);
					return;
				}
			if (Object.hasOwn(record, "not")) {
				walk(record.not as PolicyCondition, depth + 1);
				return;
			}
			failure = "shape";
		};
		for (const roleName of Object.keys(policy.roles)) {
			const rules = closure(policy, roleName);
			if (!rules) return unavailable("role_graph");
			if (!rules.some((rule) => permissions.some((p) => ruleCanMatch(rule, p as string)))) continue;
			for (const rule of rules) if (rule.where !== undefined) walk(rule.where, 0);
			if (failure) return unavailable(failure);
		}
		return Object.freeze({
			ok: true as const,
			classes: Object.freeze([...classes].sort()),
			loaders: Object.freeze([...loaders].sort()),
		});
	} catch {
		return unavailable("fault");
	}
}
