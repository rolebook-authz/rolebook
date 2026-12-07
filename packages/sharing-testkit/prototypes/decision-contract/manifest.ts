import type { DecisionCode } from "@rolebook/core";
import {
	type ContractDecodeResult,
	type ContractEnvelope,
	DECISION_CONTRACT_ID,
	decodeContractBytes,
	isJsonObject,
	type JsonObject,
	MAX_WIRE_BYTES,
	MAX_WIRE_DEPTH,
	type ScalarObservations,
	WIRE_REJECTION_CLASSES,
	type WireRejectionClass,
} from "./decoder.js";
import {
	CONTRACT_FEATURES,
	type ContractFeature,
	type ContractOutcome,
	DECISION_CODE_ALLOWED,
	type DecisionCoreApi,
	evaluateContractBytes,
	type MatchedProjection,
	sha256Hex,
} from "./evaluate.js";

/**
 * ROLEBOOK-72 corpus manifest and statement-index model, with strict validation (R4, R20, R21).
 * Validation proves that the recorded links, digests and rules hold; it does not prove that the
 * prose is right or that behaviour is exhaustively specified.
 */
export const CORPUS_FORMAT = "rolebook-decision-contract-corpus";
export const STATEMENTS_FORMAT = "rolebook-decision-contract-statements";
export const CORPUS_VERSION = 1;
/** The Core package the corpus is pinned against (manifest.schema.json: core.package const). */
export const CORE_PACKAGE = "@rolebook/core";
export const VECTOR_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_VECTOR_ID_LENGTH = 96;
export const STATEMENT_ID_PATTERN = /^[CHW][1-9][0-9]{0,2}$/;
/** `namespace:value`; values keep Core's spellings (operator names, wire classes such as too_deep). */
export const TAG_PATTERN = /^[a-z]+:[a-z][A-Za-z0-9_.-]*$/;
/** Tag namespaces whose members are derived and checked rather than authored freely. */
export const DERIVED_TAG_NAMESPACES = ["wire", "scalar", "op", "logic", "feature"] as const;
export const VALUE_OPERATORS = [
	"equals",
	"notEquals",
	"oneOf",
	"noneOf",
	"contains",
	"containsAll",
	"sizeEquals",
	"startsWith",
	"endsWith",
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
	"exists",
] as const;
export const LOGICAL_FORMS = ["all", "any", "none", "not"] as const;
export const PROBE_TRUTHS = ["true", "false", "unknown"] as const;
export type ProbeTruth = (typeof PROBE_TRUTHS)[number];
type ProbeDecisions = Readonly<Record<ProbeTruth, readonly [DecisionCode, DecisionCode]>>;

/** R22: the decisions that a guarded allow and a guarded deny give for each condition truth. */
export const PROBE_DECISIONS: ProbeDecisions = Object.freeze({
	true: ["ALLOWED", "EXPLICIT_DENY"],
	false: ["NOT_GRANTED", "ALLOWED"],
	unknown: ["NOT_GRANTED", "EXPLICIT_DENY"],
});

export type Expectation =
	| { readonly outcome: "wire_rejected"; readonly class: WireRejectionClass }
	| { readonly outcome: "policy_rejected" }
	| {
			readonly outcome: "decision";
			readonly allowed: boolean;
			readonly code: DecisionCode;
			readonly matched?: MatchedProjection | null;
	  }
	| { readonly outcome: "canonical"; readonly json: string; readonly sha256: string };

export interface VectorEntry {
	readonly id: string;
	readonly sha256: string;
	readonly statements: readonly string[];
	readonly claim: string;
	readonly requiredFeatures: readonly ContractFeature[];
	readonly tags: readonly string[];
	readonly expect: Expectation;
}

export interface ProbeEntry {
	readonly id: string;
	readonly truth: ProbeTruth;
	readonly guardedAllow: string;
	readonly guardedDeny: string;
}

export interface PinnedFile {
	readonly path: string;
	readonly sha256: string;
}

export interface CorpusManifest {
	readonly format: typeof CORPUS_FORMAT;
	readonly corpusVersion: typeof CORPUS_VERSION;
	readonly contract: typeof DECISION_CONTRACT_ID;
	readonly profile: {
		readonly maxBytes: typeof MAX_WIRE_BYTES;
		readonly maxDepth: typeof MAX_WIRE_DEPTH;
		readonly classOrder: readonly WireRejectionClass[];
	};
	readonly core: {
		readonly package: typeof CORE_PACKAGE;
		readonly version: string;
		readonly implementationBase: string;
		readonly sourceDigest: string;
		readonly sourceFiles: readonly PinnedFile[];
	};
	readonly legacy: {
		readonly suite: PinnedFile & { readonly cases: number };
		readonly runner: readonly PinnedFile[];
	};
	readonly features: readonly ContractFeature[];
	readonly vectors: readonly VectorEntry[];
	readonly probes: readonly ProbeEntry[];
}

export type StatementCategory = "C" | "H" | "W";
export type StatementEvidence =
	| { readonly file: string; readonly symbol: string }
	| { readonly operation: string }
	| { readonly rationale: string };

export interface StatementEntry {
	readonly id: string;
	readonly category: StatementCategory;
	readonly text: string;
	readonly evidence: StatementEvidence;
	readonly links: readonly string[];
	readonly exemption?: string;
}

export interface SnapshotProfileRow {
	readonly profile: string;
	readonly array: number;
	readonly depth: number;
	readonly keys: number;
	readonly nodes: number;
	readonly locations: readonly string[];
	readonly vectors: readonly string[];
	readonly notes: string;
}

export type MaxCoverageStatus = "observable" | "lower-bound-only" | "unreachable";

export interface MaxCoverageRow {
	readonly entry: string;
	readonly value: number;
	readonly status: MaxCoverageStatus;
	readonly accepted: readonly string[];
	readonly rejected: readonly string[];
	readonly notes: string;
}

export interface UnobservableRow {
	readonly id: string;
	readonly stages: readonly string[];
	readonly projected: string;
	readonly reason: string;
}

export interface StatementsDocument {
	readonly format: typeof STATEMENTS_FORMAT;
	readonly contract: string;
	readonly statements: readonly StatementEntry[];
	readonly snapshotProfiles: readonly SnapshotProfileRow[];
	readonly maxCoverage: readonly MaxCoverageRow[];
	readonly unobservable: readonly UnobservableRow[];
}

const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const EVIDENCE_KEYS: Readonly<Record<string, readonly string[]>> = {
	C: ["file", "symbol"],
	H: ["operation"],
	W: ["rationale"],
};

function listOf(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

class Checker {
	readonly errors: string[];

	constructor() {
		this.errors = [];
	}

	need(condition: boolean, message: string): boolean {
		if (!condition) this.errors.push(message);
		return condition;
	}

	/** Require exactly the `required` keys plus any of `optional`; report unknown and missing keys. */
	shape(
		value: unknown,
		path: string,
		required: readonly string[],
		optional: readonly string[] = [],
	): value is JsonObject {
		if (!this.need(isJsonObject(value), `${path}: must be an object`)) return false;
		const keys = Object.keys(value as JsonObject);
		const unknown = keys.filter((key) => !required.includes(key) && !optional.includes(key));
		const missing = required.filter((key) => !keys.includes(key));
		this.need(unknown.length === 0, `${path}: unknown field(s) ${unknown.join(", ")}`);
		return this.need(missing.length === 0, `${path}: missing field(s) ${missing.join(", ")}`);
	}

	string(value: unknown, path: string, pattern?: RegExp): value is string {
		const valid = typeof value === "string" && value.length > 0;
		return this.need(valid && (pattern?.test(value) ?? true), `${path}: invalid string`);
	}

	/** A duplicate-free array of strings, each matching `pattern` when given. */
	strings(value: unknown, path: string, pattern?: RegExp): value is string[] {
		if (!this.need(Array.isArray(value), `${path}: must be an array`)) return false;
		const items = value as unknown[];
		const valid = items.every((item, index) => this.string(item, `${path}[${index}]`, pattern));
		return this.need(new Set(items).size === items.length, `${path}: duplicate entries`) && valid;
	}

	features(value: unknown, path: string): void {
		if (!this.strings(value, path)) return;
		const known = value.every((item) => CONTRACT_FEATURES.includes(item as ContractFeature));
		this.need(known, `${path}: unknown feature`);
	}

	pinned(value: unknown, path: string, extra: readonly string[] = []): void {
		if (!this.shape(value, path, ["path", "sha256", ...extra])) return;
		this.string(value.path, `${path}.path`);
		this.string(value.sha256, `${path}.sha256`, SHA256);
	}

	links(value: unknown, path: string, linkIds: ReadonlySet<string>): void {
		if (!this.strings(value, path, VECTOR_ID_PATTERN)) return;
		for (const link of value) this.need(linkIds.has(link), `${path}: unknown link ${link}`);
	}
}

function checkMatched(check: Checker, value: unknown, path: string): void {
	if (value === null) return;
	if (!check.shape(value, path, ["effect", "role", "permission"], ["via"])) return;
	check.need(value.effect === "allow" || value.effect === "deny", `${path}.effect: invalid`);
	check.string(value.role, `${path}.role`);
	check.string(value.permission, `${path}.permission`);
	const via = value.via;
	if (!Object.hasOwn(value, "via") || !check.shape(via, `${path}.via`, ["type", "id"])) return;
	check.string(via.type, `${path}.via.type`);
	check.string(via.id, `${path}.via.id`);
}

/** R20: exactly one normative expectation per vector, with an outcome-specific closed shape. */
function checkExpectation(check: Checker, value: unknown, path: string): void {
	if (!check.need(isJsonObject(value), `${path}: must be an object`)) return;
	const expect = value as JsonObject;
	switch (expect.outcome) {
		case "wire_rejected": {
			if (!check.shape(expect, path, ["outcome", "class"])) return;
			const known = WIRE_REJECTION_CLASSES.includes(expect.class as WireRejectionClass);
			check.need(known, `${path}.class: unknown wire rejection class`);
			return;
		}
		case "policy_rejected":
			check.shape(expect, path, ["outcome"]);
			return;
		case "decision": {
			if (!check.shape(expect, path, ["outcome", "allowed", "code"], ["matched"])) return;
			// No String() coercion: the schema enum rejects non-strings such as ["ALLOWED"].
			const code = expect.code;
			const pair =
				typeof code === "string" &&
				Object.hasOwn(DECISION_CODE_ALLOWED, code) &&
				DECISION_CODE_ALLOWED[code as DecisionCode] === expect.allowed;
			check.need(pair, `${path}: invalid allowed/code pair`);
			if (Object.hasOwn(expect, "matched")) checkMatched(check, expect.matched, `${path}.matched`);
			return;
		}
		case "canonical": {
			if (!check.shape(expect, path, ["outcome", "json", "sha256"])) return;
			if (!check.string(expect.json, `${path}.json`)) return;
			const digest = sha256Hex(expect.json) === expect.sha256;
			check.need(digest, `${path}.sha256: must be the SHA-256 of the canonical UTF-8 bytes`);
			return;
		}
		default:
			check.need(false, `${path}.outcome: unknown outcome`);
	}
}

function checkVector(check: Checker, vector: unknown, path: string, ids: Set<string>): void {
	const keys = ["id", "sha256", "statements", "claim", "requiredFeatures", "tags", "expect"];
	if (!check.shape(vector, path, keys)) return;
	if (check.string(vector.id, `${path}.id`, VECTOR_ID_PATTERN)) {
		check.need(vector.id.length <= MAX_VECTOR_ID_LENGTH, `${path}.id: too long`);
		check.need(!ids.has(vector.id), `${path}.id: duplicate id ${vector.id}`);
		ids.add(vector.id);
	}
	check.string(vector.sha256, `${path}.sha256`, SHA256);
	check.strings(vector.statements, `${path}.statements`, STATEMENT_ID_PATTERN);
	check.need(listOf(vector.statements).length > 0, `${path}.statements: at least one`);
	check.string(vector.claim, `${path}.claim`);
	check.features(vector.requiredFeatures, `${path}.requiredFeatures`);
	check.strings(vector.tags, `${path}.tags`, TAG_PATTERN);
	checkExpectation(check, vector.expect, `${path}.expect`);
}

function checkProbe(check: Checker, probe: unknown, path: string, ids: Set<string>): void {
	if (!check.shape(probe, path, ["id", "truth", "guardedAllow", "guardedDeny"])) return;
	if (check.string(probe.id, `${path}.id`, VECTOR_ID_PATTERN)) {
		check.need(probe.id.length <= MAX_VECTOR_ID_LENGTH, `${path}.id: too long`);
		check.need(!ids.has(probe.id), `${path}.id: duplicate id ${probe.id}`);
		ids.add(probe.id);
	}
	check.need(PROBE_TRUTHS.includes(probe.truth as ProbeTruth), `${path}.truth: invalid`);
	for (const member of ["guardedAllow", "guardedDeny"] as const) {
		const id = probe[member];
		if (check.string(id, `${path}.${member}`, VECTOR_ID_PATTERN))
			check.need(id.length <= MAX_VECTOR_ID_LENGTH, `${path}.${member}: too long`);
	}
}

/** R20 / A2: closed manifest shape, unique IDs, and well-formed expectations. */
export function validateManifestShape(raw: unknown): string[] {
	const check = new Checker();
	const top = [
		"format",
		"corpusVersion",
		"contract",
		"profile",
		"core",
		"legacy",
		"features",
		"vectors",
		"probes",
	];
	if (!check.shape(raw, "manifest", top)) return check.errors;
	check.need(raw.format === CORPUS_FORMAT, "manifest.format: unexpected format");
	check.need(raw.corpusVersion === CORPUS_VERSION, "manifest.corpusVersion: unsupported");
	// The constants below are the committed schema's `const` values (checked against it by test).
	check.need(
		raw.contract === DECISION_CONTRACT_ID,
		`manifest.contract: must be ${DECISION_CONTRACT_ID}`,
	);
	if (check.shape(raw.profile, "manifest.profile", ["maxBytes", "maxDepth", "classOrder"])) {
		const profile = raw.profile;
		check.need(
			profile.maxBytes === MAX_WIRE_BYTES,
			`manifest.profile.maxBytes: must be ${MAX_WIRE_BYTES}`,
		);
		check.need(
			profile.maxDepth === MAX_WIRE_DEPTH,
			`manifest.profile.maxDepth: must be ${MAX_WIRE_DEPTH}`,
		);
		const order = JSON.stringify(profile.classOrder) === JSON.stringify(WIRE_REJECTION_CLASSES);
		check.need(order, "manifest.profile.classOrder: must be the W6 order");
	}
	const coreKeys = ["package", "version", "implementationBase", "sourceDigest", "sourceFiles"];
	if (check.shape(raw.core, "manifest.core", coreKeys)) {
		const core = raw.core;
		check.need(core.package === CORE_PACKAGE, `manifest.core.package: must be ${CORE_PACKAGE}`);
		check.string(core.version, "manifest.core.version");
		check.string(core.implementationBase, "manifest.core.implementationBase", COMMIT);
		check.string(core.sourceDigest, "manifest.core.sourceDigest", SHA256);
		check.need(Array.isArray(core.sourceFiles), "manifest.core.sourceFiles: array");
		for (const [index, file] of listOf(core.sourceFiles).entries())
			check.pinned(file, `manifest.core.sourceFiles[${index}]`);
	}
	if (check.shape(raw.legacy, "manifest.legacy", ["suite", "runner"])) {
		check.pinned(raw.legacy.suite, "manifest.legacy.suite", ["cases"]);
		const cases = isJsonObject(raw.legacy.suite) ? raw.legacy.suite.cases : undefined;
		const counted = Number.isSafeInteger(cases) && (cases as number) >= 1;
		check.need(counted, "manifest.legacy.suite.cases: must be an integer of at least 1");
		check.need(Array.isArray(raw.legacy.runner), "manifest.legacy.runner: array");
		for (const [index, file] of listOf(raw.legacy.runner).entries())
			check.pinned(file, `manifest.legacy.runner[${index}]`);
	}
	check.features(raw.features, "manifest.features");
	const ids = new Set<string>();
	check.need(Array.isArray(raw.vectors), "manifest.vectors: array");
	for (const [index, vector] of listOf(raw.vectors).entries())
		checkVector(check, vector, `manifest.vectors[${index}]`, ids);
	check.need(Array.isArray(raw.probes), "manifest.probes: array");
	for (const [index, probe] of listOf(raw.probes).entries())
		checkProbe(check, probe, `manifest.probes[${index}]`, ids);
	return check.errors;
}

/** Scalar-behaviour tags accounted for from the decoder's lexical observations (R21). */
export function scalarTags(scalars: ScalarObservations): Set<string> {
	const tags = new Set<string>();
	if (scalars.unsafeInteger) tags.add("scalar:unsafe-integer");
	if (scalars.overflow) tags.add("scalar:overflow");
	if (scalars.underflow) tags.add("scalar:underflow");
	if (scalars.subnormal) tags.add("scalar:subnormal");
	if (scalars.negativeZero) tags.add("scalar:negative-zero");
	if (scalars.loneSurrogate) tags.add("scalar:lone-surrogate");
	return tags;
}

function isFactOperand(value: unknown): boolean {
	return isJsonObject(value) && Object.keys(value).length === 1 && typeof value.fact === "string";
}

/**
 * Policy- and request-derived tags for a decoded envelope. The walk is tolerant and iterative: it
 * reads only plain JSON structure and never throws, so it can describe any admitted document.
 */
export function semanticTags(envelope: ContractEnvelope): Set<string> {
	const tags = new Set<string>();
	const conditions: unknown[] = [];
	const roles = envelope.policy.roles;
	for (const role of isJsonObject(roles) ? Object.values(roles) : []) {
		if (!isJsonObject(role)) continue;
		if (listOf(role.inherits).length > 0) tags.add("feature:inherits");
		for (const rule of listOf(role.rules)) {
			if (!isJsonObject(rule)) continue;
			if (Object.hasOwn(rule, "fields")) tags.add("feature:fields");
			if (String(rule.permission).endsWith(":*")) tags.add("feature:wildcard");
			if (Object.hasOwn(rule, "where")) conditions.push(rule.where);
		}
	}
	while (conditions.length > 0) {
		const node = conditions.pop();
		if (!isJsonObject(node)) continue;
		const keys = Object.keys(node);
		const form = LOGICAL_FORMS.find((candidate) => keys.length === 1 && keys[0] === candidate);
		if (form !== undefined) {
			tags.add(`logic:${form}`);
			const children = node[form];
			conditions.push(...(Array.isArray(children) ? children : [children]));
		} else if (VALUE_OPERATORS.includes(node.operator as (typeof VALUE_OPERATORS)[number])) {
			tags.add(`op:${String(node.operator)}`);
			if (node.operator !== "exists" && isFactOperand(node.value)) tags.add("feature:fact-operand");
		}
	}
	if (envelope.kind === "check") {
		if (listOf(envelope.binding.principals).length > 0) tags.add("feature:principals");
		if (Object.hasOwn(envelope.request, "field")) tags.add("feature:field-request");
	}
	return tags;
}

function namespaced(tags: Iterable<string>, namespaces: readonly string[]): string {
	const prefix = (tag: string) => tag.slice(0, tag.indexOf(":"));
	return [...tags]
		.filter((tag) => namespaces.includes(prefix(tag)))
		.sort()
		.join(",");
}

/**
 * R21 / A4: class-specific feature and tag rules. Wire-rejected vectors carry exactly their
 * `wire:` class tag and no derived tags (their input may not decode). Policy-rejected vectors carry
 * the scalar tags of their admitted input; their operator/form/feature tags are exempt because Core
 * did not compile the policy. Decision and canonical vectors carry exactly the derived tags.
 */
export function featureAndTagErrors(vector: VectorEntry, decoded: ContractDecodeResult): string[] {
	const check = new Checker();
	const path = `vector ${vector.id}`;
	const expect = vector.expect;
	const features = [...vector.requiredFeatures].sort().join(",");
	if (expect.outcome === "wire_rejected") {
		check.need(features === "", `${path}: wire rejections require no features`);
		const tags = namespaced(vector.tags, DERIVED_TAG_NAMESPACES);
		check.need(tags === `wire:${expect.class}`, `${path}: carry exactly wire:${expect.class}`);
		return check.errors;
	}
	if (!decoded.ok) {
		check.need(false, `${path}: the decoder refuses an input expected to be admitted`);
		return check.errors;
	}
	const kind = decoded.envelope.kind;
	const derived = scalarTags(decoded.scalars);
	let namespaces: readonly string[] = DERIVED_TAG_NAMESPACES;
	if (expect.outcome === "policy_rejected") {
		const base = kind === "check" ? "decision" : "canonical";
		check.need(features === base, `${path}: policy rejections require exactly ${base}`);
		check.need(namespaced(vector.tags, ["op", "logic", "feature"]) === "", `${path}: exempt tags`);
		namespaces = ["wire", "scalar"];
	} else if (expect.outcome === "decision") {
		check.need(kind === "check", `${path}: decision expectations need a check envelope`);
		const wanted = Object.hasOwn(expect, "matched") ? "decision,matched" : "decision";
		check.need(features === wanted, `${path}: decision vectors require ${wanted}`);
	} else {
		check.need(kind === "policy", `${path}: canonical expectations need a policy envelope`);
		check.need(features === "canonical", `${path}: canonical vectors require canonical`);
	}
	if (expect.outcome !== "policy_rejected")
		for (const tag of semanticTags(decoded.envelope)) derived.add(tag);
	const authored = namespaced(vector.tags, namespaces);
	const required = namespaced(derived, namespaces);
	check.need(authored === required, `${path}: derived tags [${required}], recorded [${authored}]`);
	return check.errors;
}

export interface ManifestContext {
	readonly statementIds: ReadonlySet<string>;
	readonly readWire: (id: string) => Uint8Array | undefined;
}

/** A2-A4: digests, statement references, probe pairs, and feature/tag accounting. */
export function validateManifestReferences(
	manifest: CorpusManifest,
	context: ManifestContext,
): string[] {
	const check = new Checker();
	const vectors = new Map(manifest.vectors.map((vector) => [vector.id, vector]));
	for (const vector of manifest.vectors) {
		const path = `vector ${vector.id}`;
		for (const statement of vector.statements)
			check.need(context.statementIds.has(statement), `${path}: unknown statement ${statement}`);
		const bytes = context.readWire(vector.id);
		if (bytes === undefined) {
			check.need(false, `${path}: missing ${vector.id}.wire`);
			continue;
		}
		check.need(sha256Hex(bytes) === vector.sha256, `${path}: input digest mismatch`);
		check.errors.push(...featureAndTagErrors(vector, decodeContractBytes(bytes)));
	}
	const probed = new Map<string, string>();
	for (const probe of manifest.probes) {
		check.errors.push(...assessProbe(probe, vectors, context.readWire).errors);
		for (const member of [probe.guardedAllow, probe.guardedDeny]) {
			const owner = probed.get(member);
			check.need(owner === undefined, `probe ${probe.id}: ${member} already belongs to ${owner}`);
			probed.set(member, probe.id);
		}
	}
	for (const vector of manifest.vectors) {
		const probeTagged = vector.tags.some((tag) => tag.startsWith("probe:"));
		check.need(
			!probeTagged || probed.has(vector.id),
			`vector ${vector.id}: carries a probe: tag but belongs to no probe`,
		);
	}
	return check.errors;
}

/**
 * Structural equality of two decoded values without reserialization: numbers by Object.is (so -0
 * and 0 differ), strings by code unit, arrays in order, objects by their own key set. The decoder
 * bounds container depth, so the recursion is bounded too.
 */
export function sameDecodedValue(left: unknown, right: unknown): boolean {
	if (typeof left === "number" || typeof right === "number") return Object.is(left, right);
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
		return left === right;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		return left.every((item, index) => sameDecodedValue(item, right[index]));
	}
	const leftObject = left as JsonObject;
	const rightObject = right as JsonObject;
	const keys = Object.keys(leftObject);
	if (keys.length !== Object.keys(rightObject).length) return false;
	return keys.every(
		(key) => Object.hasOwn(rightObject, key) && sameDecodedValue(leftObject[key], rightObject[key]),
	);
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is JsonObject {
	if (!isJsonObject(value)) return false;
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** The operator or logical form a probe condition exercises: its root node. */
export function probeSubject(condition: unknown): string | undefined {
	if (!isJsonObject(condition)) return undefined;
	const keys = Object.keys(condition);
	const form = LOGICAL_FORMS.find((candidate) => keys.length === 1 && keys[0] === candidate);
	if (form !== undefined) return `logic:${form}`;
	const operator = condition.operator;
	const known = VALUE_OPERATORS.includes(operator as (typeof VALUE_OPERATORS)[number]);
	return known && typeof condition.fact === "string" ? `op:${String(operator)}` : undefined;
}

export type CheckEnvelope = Extract<ContractEnvelope, { kind: "check" }>;

export type ProbePairResult =
	| {
			readonly ok: true;
			readonly condition: unknown;
			readonly subject: string;
			/** The decoded guarded-allow envelope; its facts equal the guarded deny's. */
			readonly envelope: CheckEnvelope;
	  }
	| { readonly ok: false; readonly errors: readonly string[] };

/**
 * R22: decode a probe's two inputs and require the exact paired construction. Both are admitted
 * check envelopes with identical binding, resource and request (the facts) and identical policy
 * members other than `roles`. Each policy has exactly one role, the same name with the same scope
 * and no inheritance. The guarded allow's role holds exactly `[allow P where C]`; the guarded
 * deny's role holds exactly `[allow P, deny P where C]`, where P is the request permission and C is
 * the same condition in both. Anything else cannot be a probe, whatever codes it expects.
 */
export function decodeProbePair(allowBytes: Uint8Array, denyBytes: Uint8Array): ProbePairResult {
	const errors: string[] = [];
	const allow = decodeContractBytes(allowBytes);
	const deny = decodeContractBytes(denyBytes);
	if (!allow.ok || allow.envelope.kind !== "check")
		errors.push("guarded allow is not an admitted check envelope");
	if (!deny.ok || deny.envelope.kind !== "check")
		errors.push("guarded deny is not an admitted check envelope");
	if (!allow.ok || !deny.ok || allow.envelope.kind !== "check" || deny.envelope.kind !== "check")
		return { ok: false, errors };
	const a = allow.envelope;
	const d = deny.envelope;
	for (const member of ["binding", "resource", "request"] as const)
		if (!sameDecodedValue(a[member], d[member])) errors.push(`the two inputs differ in ${member}`);
	const permission = a.request.permission;
	if (typeof permission !== "string") errors.push("the request has no string permission");
	const policyKeys = Object.keys(a.policy);
	const samePolicyKeys = hasExactKeys(d.policy, policyKeys) && policyKeys.includes("roles");
	if (!samePolicyKeys) errors.push("the two policies have different members or no roles");
	for (const key of policyKeys.filter((name) => name !== "roles"))
		if (!sameDecodedValue(a.policy[key], d.policy[key]))
			errors.push(`the policies differ in ${key}`);
	const allowRoles = isJsonObject(a.policy.roles) ? Object.entries(a.policy.roles) : [];
	const denyRoles = isJsonObject(d.policy.roles) ? Object.entries(d.policy.roles) : [];
	const [allowEntry] = allowRoles;
	const [denyEntry] = denyRoles;
	if (
		allowRoles.length !== 1 ||
		denyRoles.length !== 1 ||
		allowEntry === undefined ||
		denyEntry === undefined ||
		allowEntry[0] !== denyEntry[0]
	) {
		errors.push("each policy must hold exactly one role, with the same name");
		return { ok: false, errors };
	}
	const allowRole = allowEntry[1];
	const denyRole = denyEntry[1];
	if (!hasExactKeys(allowRole, ["scope", "rules"]) || !hasExactKeys(denyRole, ["scope", "rules"])) {
		errors.push("the probed role must have exactly scope and rules");
		return { ok: false, errors };
	}
	if (!sameDecodedValue(allowRole.scope, denyRole.scope)) errors.push("the role scopes differ");
	const allowRules = listOf(allowRole.rules);
	const denyRules = listOf(denyRole.rules);
	const [guardedAllow] = allowRules;
	const [unconditional, guardedDeny] = denyRules;
	const isRule = (rule: unknown, effect: string, guarded: boolean): rule is JsonObject =>
		hasExactKeys(rule, guarded ? ["effect", "permission", "where"] : ["effect", "permission"]) &&
		rule.effect === effect &&
		rule.permission === permission;
	if (allowRules.length !== 1 || !isRule(guardedAllow, "allow", true))
		errors.push(
			"the guarded allow must hold exactly [allow P where C] for the request permission P",
		);
	if (
		denyRules.length !== 2 ||
		!isRule(unconditional, "allow", false) ||
		!isRule(guardedDeny, "deny", true)
	)
		errors.push(
			"the guarded deny must hold exactly [allow P, deny P where C] for the request permission P",
		);
	if (errors.length > 0) return { ok: false, errors };
	const condition = (guardedAllow as JsonObject).where;
	if (!sameDecodedValue(condition, (guardedDeny as JsonObject).where))
		errors.push("the two conditions differ");
	const subject = probeSubject(condition);
	if (subject === undefined) errors.push("the condition has no probed operator or logical form");
	if (errors.length > 0 || subject === undefined) return { ok: false, errors };
	return { ok: true, condition, subject, envelope: a };
}

interface ProbeAssessment {
	readonly errors: readonly string[];
	/** The decoded pair; present only when the probe has no errors at all. */
	readonly pair?: Extract<ProbePairResult, { ok: true }>;
}

function assessProbe(
	probe: ProbeEntry,
	vectors: ReadonlyMap<string, VectorEntry>,
	readWire: (id: string) => Uint8Array | undefined,
): ProbeAssessment {
	const check = new Checker();
	const path = `probe ${probe.id}`;
	const distinct =
		probe.guardedAllow !== probe.guardedDeny &&
		probe.guardedAllow !== probe.id &&
		probe.guardedDeny !== probe.id;
	check.need(distinct, `${path}: must name two distinct vectors other than itself`);
	// Own-property lookup only: a truth such as "constructor" or "__proto__" is reported, never
	// resolved through Object.prototype.
	const known = Object.hasOwn(PROBE_DECISIONS, probe.truth);
	check.need(known, `${path}.truth: invalid`);
	const decisions: readonly (DecisionCode | undefined)[] = known
		? PROBE_DECISIONS[probe.truth]
		: [];
	const [allowCode, denyCode] = decisions;
	const allowVector = vectors.get(probe.guardedAllow);
	const denyVector = vectors.get(probe.guardedDeny);
	const allow = allowVector?.expect;
	const deny = denyVector?.expect;
	const allowOk = allow?.outcome === "decision" && allow.code === allowCode;
	const denyOk = deny?.outcome === "decision" && deny.code === denyCode;
	check.need(allowOk, `${path}: guarded allow must expect ${allowCode}`);
	check.need(denyOk, `${path}: guarded deny must expect ${denyCode}`);
	for (const member of [allowVector, denyVector]) {
		if (member === undefined) continue;
		const probeTags = member.tags.filter((tag) => tag.startsWith("probe:"));
		const tagged = probeTags.length === 1 && probeTags[0] === `probe:${probe.truth}`;
		check.need(tagged, `${path}: ${member.id} must carry exactly probe:${probe.truth}`);
	}
	const allowBytes = allowVector === undefined ? undefined : readWire(allowVector.id);
	const denyBytes = denyVector === undefined ? undefined : readWire(denyVector.id);
	if (!distinct || allowBytes === undefined || denyBytes === undefined) {
		check.need(!distinct, `${path}: missing guarded vector or input bytes`);
		return { errors: check.errors };
	}
	const pair = decodeProbePair(allowBytes, denyBytes);
	if (!pair.ok) {
		for (const error of pair.errors) check.need(false, `${path}: ${error}`);
		return { errors: check.errors };
	}
	return check.errors.length > 0 ? { errors: check.errors } : { errors: [], pair };
}

export interface ValidatedProbe {
	readonly probe: ProbeEntry;
	readonly subject: string;
	readonly condition: unknown;
	readonly envelope: CheckEnvelope;
}

/**
 * The probes whose pair validates structurally from its bytes and whose expectations follow the
 * truth table, with the decoded condition and facts. Only these earn coverage credit.
 */
export function validatedProbes(
	manifest: CorpusManifest,
	readWire: (id: string) => Uint8Array | undefined,
): ValidatedProbe[] {
	const vectors = new Map(manifest.vectors.map((vector) => [vector.id, vector]));
	const validated: ValidatedProbe[] = [];
	for (const probe of manifest.probes) {
		const { pair } = assessProbe(probe, vectors, readWire);
		if (pair === undefined) continue;
		const { subject, condition, envelope } = pair;
		validated.push({ probe, subject, condition, envelope });
	}
	return validated;
}

/**
 * R22 / R23 coverage credit: the truths observed for each probed operator and logical form, taken
 * only from probes whose pair validates structurally and whose expectations follow the truth table.
 * Tags on unrelated vectors earn nothing.
 */
export function probeCoverage(
	manifest: CorpusManifest,
	readWire: (id: string) => Uint8Array | undefined,
): Map<string, Set<ProbeTruth>> {
	const coverage = new Map<string, Set<ProbeTruth>>();
	for (const { probe, subject } of validatedProbes(manifest, readWire)) {
		const truths = coverage.get(subject) ?? new Set<ProbeTruth>();
		truths.add(probe.truth);
		coverage.set(subject, truths);
	}
	return coverage;
}

function checkStatement(
	check: Checker,
	entry: unknown,
	path: string,
	ids: Set<string>,
	linkIds: ReadonlySet<string>,
): void {
	const keys = ["id", "category", "text", "evidence", "links"];
	if (!check.shape(entry, path, keys, ["exemption"])) return;
	if (check.string(entry.id, `${path}.id`, STATEMENT_ID_PATTERN)) {
		check.need(!ids.has(entry.id), `${path}.id: duplicate statement ${entry.id}`);
		ids.add(entry.id);
		check.need(entry.category === entry.id[0], `${path}.category: must match the id prefix`);
	}
	check.string(entry.text, `${path}.text`);
	// Own-property lookup only: a category such as "constructor" must be reported, never resolved
	// through Object.prototype.
	const category = String(entry.category);
	const evidenceKeys = Object.hasOwn(EVIDENCE_KEYS, category) ? EVIDENCE_KEYS[category] : undefined;
	if (check.need(evidenceKeys !== undefined, `${path}.category: must be C, H or W`)) {
		const keys = evidenceKeys as readonly string[];
		if (check.shape(entry.evidence, `${path}.evidence`, keys))
			for (const key of keys) check.string(entry.evidence[key], `${path}.evidence.${key}`);
	}
	check.links(entry.links, `${path}.links`, linkIds);
	const linked = listOf(entry.links).length > 0;
	const hasExemption = Object.hasOwn(entry, "exemption");
	const exempt = typeof entry.exemption === "string" && entry.exemption.length > 0;
	if (hasExemption) check.need(exempt, `${path}.exemption: must be a non-empty string`);
	check.need(linked || exempt, `${path}: needs a vector/probe link or a written exemption`);
}

function checkMaxRow(check: Checker, row: unknown, path: string, linkIds: Set<string>): void {
	if (!check.shape(row, path, ["entry", "value", "status", "accepted", "rejected", "notes"]))
		return;
	check.string(row.entry, `${path}.entry`);
	check.need(Number.isSafeInteger(row.value), `${path}.value: integer`);
	check.links(row.accepted, `${path}.accepted`, linkIds);
	check.links(row.rejected, `${path}.rejected`, linkIds);
	check.string(row.notes, `${path}.notes`);
	const accepted = listOf(row.accepted).length > 0;
	const rejected = listOf(row.rejected).length > 0;
	const evidence: Record<string, boolean> = {
		observable: accepted && rejected,
		"lower-bound-only": accepted,
		unreachable: true,
	};
	// No String() coercion: a non-string status such as ["observable"] is reported, as in the schema.
	const status = typeof row.status === "string" ? row.status : undefined;
	const knownStatus = status !== undefined && Object.hasOwn(evidence, status);
	if (
		!check.need(knownStatus, `${path}.status: unknown status ${String(row.status)}`) ||
		status === undefined
	)
		return;
	check.need(evidence[status] === true, `${path}: status ${status} lacks its required evidence`);
}

/** A required array with at least one entry; anything else is an error, never an empty list. */
function nonEmptyArray(check: Checker, value: unknown, path: string): unknown[] {
	const ok = Array.isArray(value) && value.length > 0;
	check.need(ok, `${path}: non-empty array`);
	return ok ? (value as unknown[]) : [];
}

/** R4 / R17 / R24 / R16: statements, snapshot profiles, MAX rows and the unobservable register. */
export function validateStatements(raw: unknown, linkIds: Set<string>): string[] {
	const check = new Checker();
	const top = [
		"format",
		"contract",
		"statements",
		"snapshotProfiles",
		"maxCoverage",
		"unobservable",
	];
	if (!check.shape(raw, "statements", top)) return check.errors;
	check.need(raw.format === STATEMENTS_FORMAT, "statements.format: unexpected format");
	check.need(
		raw.contract === DECISION_CONTRACT_ID,
		`statements.contract: must be ${DECISION_CONTRACT_ID}`,
	);
	const ids = new Set<string>();
	for (const [index, entry] of nonEmptyArray(
		check,
		raw.statements,
		"statements.statements",
	).entries())
		checkStatement(check, entry, `statements[${index}]`, ids, linkIds);
	const profiles = nonEmptyArray(check, raw.snapshotProfiles, "statements.snapshotProfiles");
	for (const [index, row] of profiles.entries()) {
		const path = `snapshotProfiles[${index}]`;
		const keys = ["profile", "array", "depth", "keys", "nodes", "locations", "vectors", "notes"];
		if (!check.shape(row, path, keys)) continue;
		check.string(row.profile, `${path}.profile`);
		for (const key of ["array", "depth", "keys", "nodes"])
			check.need(Number.isSafeInteger(row[key]), `${path}.${key}: integer`);
		check.strings(row.locations, `${path}.locations`);
		check.links(row.vectors, `${path}.vectors`, linkIds);
		check.string(row.notes, `${path}.notes`);
	}
	for (const [index, row] of nonEmptyArray(
		check,
		raw.maxCoverage,
		"statements.maxCoverage",
	).entries())
		checkMaxRow(check, row, `maxCoverage[${index}]`, linkIds);
	check.need(Array.isArray(raw.unobservable), "statements.unobservable: must be an array");
	for (const [index, row] of listOf(raw.unobservable).entries()) {
		const path = `unobservable[${index}]`;
		if (!check.shape(row, path, ["id", "stages", "projected", "reason"])) continue;
		check.string(row.id, `${path}.id`, VECTOR_ID_PATTERN);
		check.strings(row.stages, `${path}.stages`);
		check.string(row.projected, `${path}.projected`);
		check.string(row.reason, `${path}.reason`);
	}
	return check.errors;
}

export type VectorVerdict =
	| { readonly status: "agree"; readonly unsupported: readonly string[] }
	| { readonly status: "disagree"; readonly mismatches: readonly string[] }
	| { readonly status: "unsupported"; readonly feature: ContractFeature };

/**
 * W17: compare matched attributions field by field (effect, role, permission, and via type/id when
 * either side has via). Member order in the manifest is irrelevant; null matches only null.
 */
export function sameMatched(
	expected: MatchedProjection | null,
	actual: MatchedProjection | null,
): boolean {
	if (expected === null || actual === null) return expected === actual;
	if (expected.effect !== actual.effect || expected.role !== actual.role) return false;
	if (expected.permission !== actual.permission) return false;
	if (expected.via === undefined || actual.via === undefined) return expected.via === actual.via;
	return expected.via.type === actual.via.type && expected.via.id === actual.via.id;
}

/**
 * R12 / R13: compare the required projection, and the separately claimable matched and canonical
 * features only when the implementation declares them. Nothing is approximated (W20).
 */
export function compareOutcome(
	expect: Expectation,
	actual: ContractOutcome,
	features: ReadonlySet<ContractFeature>,
): VectorVerdict {
	const mismatches: string[] = [];
	const unsupported: string[] = [];
	if (expect.outcome !== actual.outcome) {
		mismatches.push(`outcome ${actual.outcome} != ${expect.outcome}`);
	} else if (expect.outcome === "wire_rejected" && actual.outcome === "wire_rejected") {
		if (expect.class !== actual.class) mismatches.push(`class ${actual.class} != ${expect.class}`);
	} else if (expect.outcome === "decision" && actual.outcome === "decision") {
		if (expect.allowed !== actual.allowed) mismatches.push("allowed");
		if (expect.code !== actual.code) mismatches.push(`code ${actual.code} != ${expect.code}`);
		if (expect.matched !== undefined && !features.has("matched")) unsupported.push("matched");
		else if (expect.matched !== undefined && !sameMatched(expect.matched, actual.matched))
			mismatches.push("matched");
	} else if (expect.outcome === "canonical" && actual.outcome === "canonical") {
		if (expect.json !== actual.json) mismatches.push("canonical json");
		if (expect.sha256 !== actual.sha256) mismatches.push("canonical sha256");
	}
	if (mismatches.length > 0) return { status: "disagree", mismatches };
	return { status: "agree", unsupported };
}

/** The feature a vector's base expectation needs, or none for a wire rejection. */
export function baseFeature(vector: VectorEntry): ContractFeature | undefined {
	if (vector.requiredFeatures.includes("canonical")) return "canonical";
	return vector.requiredFeatures.includes("decision") ? "decision" : undefined;
}

/** Run one vector against an implementation that declares `features`; refuse what it lacks. */
export function runVector(
	core: DecisionCoreApi,
	vector: VectorEntry,
	bytes: Uint8Array,
	features: ReadonlySet<ContractFeature>,
	decode: (bytes: Uint8Array) => ContractDecodeResult = decodeContractBytes,
): VectorVerdict {
	const base = baseFeature(vector);
	if (base !== undefined && !features.has(base)) return { status: "unsupported", feature: base };
	return compareOutcome(vector.expect, evaluateContractBytes(core, bytes, decode), features);
}
