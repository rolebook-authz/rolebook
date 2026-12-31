import { createHash } from "node:crypto";
import { canonicalPolicyJson, definePolicy, type RolebookPolicy } from "@rolebook/core";
import { parseP1 } from "@rolebook/scalars-p1";
import { DOCUMENT_BYTES, DOCUMENT_LIMITS, MAX_FACT_AGE_CEILING_MS } from "./constants.js";
import {
	copyBytes,
	frozenRef,
	ownDataArray,
	ownDataRecord,
	printableAscii,
	refValue,
	SCOPE_ID,
} from "./grammar.js";
import type { AuthorityLoadInput, GrantOperation, Ref } from "./types.js";

/** One validated grant. A fresh object for every successful registry publication. */
export interface GrantRecord {
	readonly credentialId: string;
	readonly actorId: string;
	readonly scopeId: string;
	readonly operations: ReadonlySet<GrantOperation>;
	/** Present for a `bound` selector. */
	readonly boundSubject: Ref | undefined;
}

/**
 * What one policy document compiles to. It depends on the document bytes alone, so scopes and
 * successive registries with identical bytes share one: Core freezes the policy deeply, and the
 * vocabulary is only ever read, inside this package.
 */
interface CompiledPolicy {
	readonly policy: RolebookPolicy;
	/** Lowercase hex SHA-256 of the document bytes. */
	readonly raw: string;
	/** Lowercase hex SHA-256 of the UTF-8 `canonicalPolicyJson` of the compiled policy. */
	readonly digest: string;
	readonly vocabulary: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * One compiled deployment. A fresh object for every successful registry publication, although its
 * `policy`, `digest` and `vocabulary` may be shared with other records.
 */
export interface DeploymentRecord {
	readonly scopeId: string;
	readonly generation: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policy: RolebookPolicy;
	/** Lowercase hex SHA-256 of the UTF-8 `canonicalPolicyJson` of the compiled policy. */
	readonly digest: string;
	readonly vocabulary: ReadonlyMap<string, ReadonlySet<string>>;
	readonly authorityProfileId: string;
	readonly load: (input: AuthorityLoadInput) => unknown;
	readonly maxFactAgeMs: number;
}

export interface RegistryState {
	readonly grants: ReadonlyMap<string, GrantRecord>;
	readonly deployments: ReadonlyMap<string, DeploymentRecord>;
}

export function grantKey(credentialId: string, actorId: string, scopeId: string): string {
	// Every component is printable ASCII or the scope grammar, so U+0000 cannot occur inside one.
	return `${credentialId}\u0000${actorId}\u0000${scopeId}`;
}

/**
 * Generation and policy-generation histories for one running service instance. They only grow,
 * so an earlier (scopeId, generation) or (scopeId, policyGeneration) can never be re-registered
 * with different content, and a retired policy can never be resurrected under its old name.
 *
 * The compiled policies are the exception: they are those of the last committed registry only, by
 * the SHA-256 of their bytes, and each commit replaces them.
 */
export class RegistryHistory {
	readonly #generations: Map<string, string>;
	readonly #policies: Map<string, string>;
	readonly #providerIds: WeakMap<object, number>;
	#compiled: ReadonlyMap<string, CompiledPolicy>;
	#nextProviderId: number;

	// An explicit constructor rather than field initializers: Bun 1.4.2 coverage reports a class's
	// implicit initializer function as never called even when instances are constructed.
	constructor() {
		this.#generations = new Map();
		this.#policies = new Map();
		this.#providerIds = new WeakMap();
		this.#compiled = new Map();
		this.#nextProviderId = 1;
	}

	providerId(provider: object): number {
		const known = this.#providerIds.get(provider);
		if (known !== undefined) return known;
		const id = this.#nextProviderId++;
		this.#providerIds.set(provider, id);
		return id;
	}

	checkGeneration(key: string, fingerprint: string, path: string): void {
		const previous = this.#generations.get(key);
		if (previous !== undefined && previous !== fingerprint)
			fail(`${path}.generation was already registered with a different configuration`);
	}

	checkPolicy(key: string, fingerprint: string, path: string): void {
		const previous = this.#policies.get(key);
		if (previous !== undefined && previous !== fingerprint)
			fail(`${path}.policyGeneration was already registered with a different policy or model`);
	}

	compiled(raw: string): CompiledPolicy | undefined {
		return this.#compiled.get(raw);
	}

	commit(
		generations: ReadonlyMap<string, string>,
		policies: ReadonlyMap<string, string>,
		compiled: ReadonlyMap<string, CompiledPolicy>,
	): void {
		// A later provider getter can publish a registry after an earlier scope was checked.
		// Both maps are in scope order. Recheck both in full before changing either.
		let index = 0;
		for (const [key, value] of generations)
			this.checkGeneration(key, value, `registry.scopes[${index++}]`);
		index = 0;
		for (const [key, value] of policies)
			this.checkPolicy(key, value, `registry.scopes[${index++}]`);
		for (const [key, value] of generations) this.#generations.set(key, value);
		for (const [key, value] of policies) this.#policies.set(key, value);
		this.#compiled = compiled;
	}
}

export class ConfigurationError extends TypeError {
	constructor(message: string) {
		super(`Invalid decision service configuration: ${message}`);
		this.name = "ConfigurationError";
	}
}

function fail(message: string): never {
	throw new ConfigurationError(message);
}

export function closedRecord(
	value: unknown,
	path: string,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	const record = ownDataRecord(value);
	if (record === undefined) fail(`${path} must be a plain object with data properties`);
	for (const key of Object.keys(record))
		if (!required.includes(key) && !optional.includes(key)) fail(`${path} has an unknown field`);
	for (const key of required) if (!Object.hasOwn(record, key)) fail(`${path}.${key} is required`);
	return record;
}

function array(value: unknown, path: string): unknown[] {
	const items = ownDataArray(value);
	if (items === undefined) fail(`${path} must be a dense array`);
	return items;
}

function ascii(value: unknown, path: string): string {
	if (!printableAscii(value)) fail(`${path} must be printable ASCII of 1..128 characters`);
	return value;
}

function sha256Hex(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

const OPERATIONS: readonly GrantOperation[] = ["check", "check_batch"];

function compileGrant(value: unknown, path: string): GrantRecord {
	const record = closedRecord(value, path, [
		"credentialId",
		"actorId",
		"scopeId",
		"operations",
		"subjectSelector",
	]);
	const credentialId = ascii(record["credentialId"], `${path}.credentialId`);
	const actorId = ascii(record["actorId"], `${path}.actorId`);
	const scopeId = record["scopeId"];
	if (typeof scopeId !== "string" || !SCOPE_ID.test(scopeId))
		fail(`${path}.scopeId does not match the scope grammar`);
	const operations = array(record["operations"], `${path}.operations`);
	if (operations.length === 0) fail(`${path}.operations must not be empty`);
	const set = new Set<GrantOperation>();
	for (const operation of operations) {
		if (!OPERATIONS.includes(operation as GrantOperation))
			fail(`${path}.operations has an unknown operation`);
		if (set.has(operation as GrantOperation)) fail(`${path}.operations repeats an operation`);
		set.add(operation as GrantOperation);
	}
	const selector = ownDataRecord(record["subjectSelector"]);
	let boundSubject: Ref | undefined;
	if (selector?.["kind"] === "bound") {
		const bound = closedRecord(selector, `${path}.subjectSelector`, ["kind", "subject"]);
		const subject = ownDataRecord(bound["subject"]);
		if (subject === undefined || !refValue({ ...subject }))
			fail(`${path}.subjectSelector.subject must be a Core ref`);
		boundSubject = frozenRef(subject as unknown as Ref);
	} else if (selector?.["kind"] === "any_in_scope") {
		closedRecord(selector, `${path}.subjectSelector`, ["kind"]);
	} else {
		fail(`${path}.subjectSelector.kind must be "bound" or "any_in_scope"`);
	}
	return Object.freeze({
		credentialId,
		actorId,
		scopeId,
		operations: Object.freeze(set) as ReadonlySet<GrantOperation>,
		boundSubject,
	});
}

interface CompiledScope {
	readonly record: DeploymentRecord;
	readonly generationFingerprint: string;
	readonly policyFingerprint: string;
}

/**
 * Compiles one policy document, or reuses the result for identical bytes from this registry
 * (`compiled`, which it adds to) or the last committed one. Only a success is ever kept, and the
 * bytes are copied, size-checked and hashed on every call.
 */
function compilePolicyBytes(
	value: unknown,
	path: string,
	history: RegistryHistory,
	compiled: Map<string, CompiledPolicy>,
): CompiledPolicy {
	const bytes = copyBytes(value, DOCUMENT_BYTES);
	if (bytes === undefined) fail(`${path} must be a Uint8Array`);
	if (bytes === "too_large") fail(`${path} exceeds ${DOCUMENT_BYTES} bytes`);
	const raw = sha256Hex(bytes);
	const known = compiled.get(raw) ?? history.compiled(raw);
	if (known !== undefined) {
		compiled.set(raw, known);
		return known;
	}
	const parsed = parseP1(bytes, DOCUMENT_LIMITS);
	if (!parsed.ok) fail(`${path} is not a P1 document (${parsed.error.code})`);
	let policy: RolebookPolicy;
	try {
		policy = definePolicy(parsed.value as never) as RolebookPolicy;
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		fail(`${path} is not a valid Rolebook policy (${typeof code === "string" ? code : "error"})`);
	}
	const digest = sha256Hex(canonicalPolicyJson(policy));
	const vocabulary = new Map<string, ReadonlySet<string>>();
	for (const [type, definition] of Object.entries(policy.resources))
		vocabulary.set(type, Object.freeze(new Set(definition.actions)));
	const result: CompiledPolicy = Object.freeze({ policy, raw, digest, vocabulary });
	compiled.set(raw, result);
	return result;
}

function compileScope(
	value: unknown,
	path: string,
	history: RegistryHistory,
	compiledPolicies: Map<string, CompiledPolicy>,
): CompiledScope {
	const record = closedRecord(value, path, [
		"scopeId",
		"generation",
		"modelId",
		"policyGeneration",
		"policyP1",
		"authorityProfileId",
		"provider",
		"maxFactAgeMs",
	]);
	const scopeId = record["scopeId"];
	if (typeof scopeId !== "string" || !SCOPE_ID.test(scopeId))
		fail(`${path}.scopeId does not match the scope grammar`);
	const generation = ascii(record["generation"], `${path}.generation`);
	const modelId = ascii(record["modelId"], `${path}.modelId`);
	const policyGeneration = ascii(record["policyGeneration"], `${path}.policyGeneration`);
	const authorityProfileId = ascii(record["authorityProfileId"], `${path}.authorityProfileId`);
	const maxFactAgeMs = record["maxFactAgeMs"];
	if (
		typeof maxFactAgeMs !== "number" ||
		!Number.isInteger(maxFactAgeMs) ||
		maxFactAgeMs < 0 ||
		maxFactAgeMs > MAX_FACT_AGE_CEILING_MS
	)
		fail(`${path}.maxFactAgeMs must be an integer 0..${MAX_FACT_AGE_CEILING_MS}`);
	const provider = record["provider"];
	if (provider === null || (typeof provider !== "object" && typeof provider !== "function"))
		fail(`${path}.provider must be an object`);
	let load: unknown;
	try {
		load = Reflect.get(provider, "load");
	} catch {
		fail(`${path}.provider.load could not be read`);
	}
	if (typeof load !== "function") fail(`${path}.provider.load must be a function`);
	const { policy, raw, digest, vocabulary } = compilePolicyBytes(
		record["policyP1"],
		`${path}.policyP1`,
		history,
		compiledPolicies,
	);
	const providerObject = provider as object;
	const bound = load as (input: AuthorityLoadInput) => unknown;
	const deployment: DeploymentRecord = Object.freeze({
		scopeId,
		generation,
		modelId,
		policyGeneration,
		policy,
		digest,
		vocabulary,
		authorityProfileId,
		load: (input: AuthorityLoadInput) => Reflect.apply(bound, providerObject, [input]),
		maxFactAgeMs,
	});
	const policyFingerprint = `${modelId}\u0000${raw}`;
	const generationFingerprint = [
		modelId,
		policyGeneration,
		raw,
		authorityProfileId,
		String(history.providerId(providerObject)),
		// The captured `load` callback is the authority implementation actually invoked, so a
		// replaced callback on the same provider object is a changed configuration too.
		String(history.providerId(bound)),
		String(maxFactAgeMs),
	].join("\u0000");
	return { record: deployment, generationFingerprint, policyFingerprint };
}

/**
 * Validates and compiles a whole registry, checking it against the instance's history. Either
 * returns a fresh state whose every record is a new object, and commits the history, or throws
 * `ConfigurationError` and commits nothing.
 */
export function compileRegistry(value: unknown, history: RegistryHistory): RegistryState {
	const registry = closedRecord(value, "registry", ["grants", "scopes"]);
	const scopes = array(registry["scopes"], "registry.scopes");
	const grants = array(registry["grants"], "registry.grants");
	const deployments = new Map<string, DeploymentRecord>();
	const generations = new Map<string, string>();
	const policies = new Map<string, string>();
	// Local until the commit: a provider's `load` getter may itself replace the registry.
	const compiledPolicies = new Map<string, CompiledPolicy>();
	for (const [index, entry] of scopes.entries()) {
		const path = `registry.scopes[${index}]`;
		const compiled = compileScope(entry, path, history, compiledPolicies);
		const { scopeId } = compiled.record;
		if (deployments.has(scopeId)) fail(`${path}.scopeId repeats another scope`);
		const generationKey = `${scopeId}\u0000${compiled.record.generation}`;
		history.checkGeneration(generationKey, compiled.generationFingerprint, path);
		const policyKey = `${scopeId}\u0000${compiled.record.policyGeneration}`;
		history.checkPolicy(policyKey, compiled.policyFingerprint, path);
		deployments.set(scopeId, compiled.record);
		generations.set(generationKey, compiled.generationFingerprint);
		policies.set(policyKey, compiled.policyFingerprint);
	}
	const grantRecords = new Map<string, GrantRecord>();
	for (const [index, entry] of grants.entries()) {
		const path = `registry.grants[${index}]`;
		const grant = compileGrant(entry, path);
		if (!deployments.has(grant.scopeId)) fail(`${path}.scopeId names no registered scope`);
		const key = grantKey(grant.credentialId, grant.actorId, grant.scopeId);
		if (grantRecords.has(key)) fail(`${path} repeats another grant's credential, actor and scope`);
		grantRecords.set(key, grant);
	}
	history.commit(generations, policies, compiledPolicies);
	return Object.freeze({ grants: grantRecords, deployments });
}
