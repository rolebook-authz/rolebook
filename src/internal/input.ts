import type {
	PolicyErrorCode,
	PolicyErrorLocation,
	ResourceRef,
	Subject,
	TrustedResource,
} from "../types.js";

export const MAX = {
	string: 512,
	permission: 257,
	id: 128,
	keys: 64,
	array: 128,
	depth: 16,
	nodes: 1024,
	resourceDefinitions: 128,
	roleDefinitions: 128,
	rules: 256,
	totalRules: 4096,
	assignments: 256,
	principals: 64,
	assignmentNodes: 4096,
	ancestry: 16,
	trace: 64,
	/**
	 * Condition-tree nodes one detailed explanation retains for the rules that do not decide the
	 * request, shared in evaluation order. The deciding rule's tree, at most `conditionNodes`, is
	 * retained whole beside them, so one explanation holds at most 512 nodes.
	 */
	explanationNodes: 256,
	fields: 64,
	conditionNodes: 256,
	compiledWeight: 16_384,
	compiledRulesPerRole: 4_096,
} as const;

// Policy names become object keys and fact/field path segments. Application identifiers are
// opaque values and intentionally use a separate validator below.
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);

export type Plain = Record<string, unknown>;
export interface SnapshotLimits {
	readonly array: number;
	readonly depth: number;
	readonly keys: number;
	readonly nodes: number;
}

export const RUNTIME_SNAPSHOT: SnapshotLimits = {
	array: MAX.array,
	depth: MAX.depth,
	keys: MAX.keys,
	nodes: MAX.nodes,
};
// A subject or resource wraps its fact tree in `attributes`. Only the depth budget
// offsets that wrapper. The whole envelope still shares one node budget.
const FACT_ENVELOPE_SNAPSHOT: SnapshotLimits = { ...RUNTIME_SNAPSHOT, depth: MAX.depth + 1 };

export function snapshotFactEnvelope(value: unknown): unknown {
	return snapshot(value, FACT_ENVELOPE_SNAPSHOT);
}

export const POLICY_SNAPSHOT: SnapshotLimits = {
	array: MAX.totalRules,
	// The deepest valid policy nests: 5 envelope levels (policy -> roles -> role -> rules -> rule,
	// whose `where` is the first condition), then 2 levels per logical step (`all`/`any` array ->
	// condition) for MAX.depth steps, then 1 for the operand (`value`), then MAX.depth of literal
	// nesting inside it: 5 + 2 * MAX.depth + 1 + MAX.depth = 3 * MAX.depth + 6, which is 54 today.
	// Change this formula when either the condition depth or the literal depth limit changes.
	depth: MAX.depth * 3 + 6,
	// One above the largest map, so an oversized `roles` or `resources` map reaches its own count
	// check and fails with that limit's code instead of a generic snapshot error. Every other policy
	// object has a fixed key set, and condition literals are snapshotted again under the runtime
	// profile's key bound.
	keys: Math.max(MAX.resourceDefinitions, MAX.roleDefinitions) + 1,
	nodes: MAX.totalRules * 8,
};
export const ASSIGNMENT_SNAPSHOT: SnapshotLimits = {
	array: MAX.assignments,
	depth: MAX.depth,
	keys: MAX.keys,
	nodes: MAX.assignmentNodes,
};

export function hasOwn(value: object, key: string): boolean {
	return Object.hasOwn(value, key);
}

export function plain(value: unknown): value is Plain {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function safeKey(key: string): boolean {
	return POLICY_NAME.test(key) && !UNSAFE.has(key);
}

/**
 * Thrown by `definePolicy()`, `createAuthorizer()`, and every other entry point that compiles a
 * policy. `code` is the stable, machine-readable classification; the message is for people and
 * always starts with `Invalid Rolebook policy:`.
 */
export class PolicyError extends Error {
	readonly code: PolicyErrorCode;
	readonly location: PolicyErrorLocation;

	constructor(message: string, code: PolicyErrorCode, location: PolicyErrorLocation = {}) {
		const where = [
			location.resource === undefined ? undefined : `resource "${location.resource}"`,
			location.role === undefined ? undefined : `role "${location.role}"`,
			location.rule === undefined ? undefined : `rule ${location.rule}`,
			location.condition === undefined ? undefined : `condition ${location.condition}`,
		].filter((part) => part !== undefined);
		super(
			`Invalid Rolebook policy: ${message}${where.length === 0 ? "" : ` (${where.join(", ")})`}`,
		);
		this.name = "PolicyError";
		this.code = code;
		this.location = Object.freeze({ ...location });
	}
}

export function fail(
	message: string,
	code: PolicyErrorCode,
	location?: PolicyErrorLocation,
): never {
	throw new PolicyError(message, code, location);
}

/** Capture a plain object's own data properties once without invoking caller-controlled getters. */
export function shallowDataRecord(value: unknown, maximumKeys: number = MAX.keys): Readonly<Plain> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		throw new Error("values must be plain objects");
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		throw new Error("values must be plain objects");
	const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
		PropertyKey,
		PropertyDescriptor
	>;
	const keys = Reflect.ownKeys(descriptors);
	if (keys.length > maximumKeys || keys.some((key) => typeof key !== "string"))
		throw new Error("objects exceed the maximum key count");
	const result: Plain = Object.create(null);
	for (const key of keys as string[]) {
		const descriptor = descriptors[key];
		if (
			!safeKey(key) ||
			!descriptor ||
			!Object.hasOwn(descriptor, "value") ||
			!descriptor.enumerable
		)
			throw new Error("unsafe object property");
		result[key] = descriptor.value;
	}
	return Object.freeze(result);
}

interface SnapshotRecord {
	/** The profile the copy was produced under; reuse is confined to the identical profile. */
	readonly limits: SnapshotLimits;
	/** Nodes the subtree consumed, so a reuse charges the same budget without walking it. */
	readonly nodes: number;
	/** Levels below the subtree root, so a reuse can be rejected when it would exceed `depth`. */
	readonly height: number;
}

/**
 * Every container `snapshot()` has produced. Membership is proof that a value is a deep frozen
 * copy this module made: a caller cannot forge an entry, and a frozen deep copy cannot be mutated
 * afterwards, so copying one again can only ever reproduce it. That makes reuse equivalent to
 * re-snapshotting, which is what lets a repeated binding skip work without weakening validation -
 * every reused value is still validated by its caller exactly as a fresh copy would be.
 */
const produced = new WeakMap<object, SnapshotRecord>();

/**
 * Whether anything has ever been registered. An application that never prepares a reusable
 * snapshot pays nothing for this machinery: the lookup below is skipped on an integer test rather
 * than probing the map for every container of every request.
 */
let hasProducedSnapshots = false;

export interface SnapshotState {
	nodes: number;
	seen: Set<object>;
	/**
	 * Register what this pass produces so a later pass can reuse it. Off by default: registration
	 * costs a write per container, and only a copy a caller keeps and passes back is ever reused.
	 * `prepareAssignments` turns it on once; the per-request snapshots that dominate the hot path
	 * only ever read the registry.
	 */
	record?: boolean;
}

function heightOf(value: unknown): number {
	return value !== null && typeof value === "object" ? (produced.get(value)?.height ?? 0) : 0;
}

/**
 * Whether `value` is a copy this module produced under `limits` that still fits within `depth`.
 * Both conditions matter: the profile carries the array, key, and depth bounds the copy was
 * checked against, so a copy made under a laxer profile must not be admitted under a stricter one.
 */
function reusable(
	value: unknown,
	limits: SnapshotLimits,
	depth: number,
): SnapshotRecord | undefined {
	if (!hasProducedSnapshots) return undefined;
	if (value === null || typeof value !== "object") return undefined;
	// Registry membership already proves this is a frozen copy. Identity lookup invokes no caller
	// traps; probing Object.isFrozen first would change snapshot behavior for unregistered Proxies.
	const entry = produced.get(value);
	if (!entry || entry.limits !== limits || depth + entry.height > limits.depth) return undefined;
	return entry;
}

/** Register a copy `snapshot()` just produced, when the pass records; see `produced`. */
function recordProduced(
	result: object,
	limits: SnapshotLimits,
	state: SnapshotState,
	startNodes: number,
	childHeight: number,
): void {
	if (!state.record) return;
	hasProducedSnapshots = true;
	produced.set(result, { limits, nodes: state.nodes - startNodes + 1, height: childHeight + 1 });
}

/** Capture an array's own descriptors, requiring a dense, bounded array of data properties. */
function denseArrayDescriptors(
	value: unknown[],
	limits: SnapshotLimits,
): { readonly descriptors: Record<string, PropertyDescriptor>; readonly length: number } {
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length = lengthDescriptor?.value;
	if (
		!lengthDescriptor ||
		!Object.hasOwn(lengthDescriptor, "value") ||
		typeof length !== "number" ||
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > limits.array
	)
		throw new Error("arrays must be dense and bounded");
	const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
		string,
		PropertyDescriptor
	>;
	if (Reflect.ownKeys(descriptors).length !== length + 1)
		throw new Error("arrays must be dense and bounded");
	for (let index = 0; index < length; index++) {
		const key = String(index);
		const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
		if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable)
			throw new Error("arrays must not contain accessors");
	}
	return { descriptors, length };
}

/**
 * Where inside a snapshotted value a snapshot failure was raised; see `snapshotErrorPath`. The
 * path belongs to one snapshot pass, identified by its `SnapshotState`. A caller-controlled value
 * (a proxy, for example) can throw the same error object in call after call, so a path recorded
 * against that object by an earlier pass must never be extended or reported by a later one.
 */
const snapshotErrorPaths = new WeakMap<
	object,
	{ readonly pass: SnapshotState; readonly path: readonly (string | number)[] }
>();

/**
 * Prefix the failure path this pass recorded on `error` with the key or index it was raised under.
 * A path left by another pass is discarded, so the path is at most as long as the depth limit.
 */
function atSnapshotPath(error: unknown, key: string | number, state: SnapshotState): unknown {
	if (error !== null && typeof error === "object") {
		const recorded = snapshotErrorPaths.get(error);
		snapshotErrorPaths.set(error, {
			pass: state,
			path: [key, ...(recorded?.pass === state ? recorded.path : [])],
		});
	}
	return error;
}

/**
 * Called with the error a pass is about to throw from its root. Drops a path an earlier pass
 * recorded on the same error object, so a failure this pass raised without a path reports none.
 */
function forgetEarlierPass(error: unknown, state: SnapshotState): void {
	if (error === null || typeof error !== "object") return;
	const recorded = snapshotErrorPaths.get(error);
	if (recorded !== undefined && recorded.pass !== state) snapshotErrorPaths.delete(error);
}

/**
 * The path from the snapshotted root to the value `snapshot()` rejected, as object keys and array
 * indexes, or `undefined` for an error `snapshot()` did not raise. Object keys on the path have
 * passed the safe-name check, and the path never includes a value, so a denial may name it.
 */
export function snapshotErrorPath(error: unknown): readonly (string | number)[] | undefined {
	return error !== null && typeof error === "object"
		? snapshotErrorPaths.get(error)?.path
		: undefined;
}

/** Render a path such as `["tags", 2, "label"]` as `tags[2].label`. */
export function formatPath(path: readonly (string | number)[]): string {
	return path
		.map((key, index) => (typeof key === "number" ? `[${key}]` : index === 0 ? key : `.${key}`))
		.join("");
}

function snapshotArray(
	value: unknown[],
	limits: SnapshotLimits,
	state: SnapshotState,
	depth: number,
	startNodes: number,
): readonly unknown[] {
	const { descriptors, length } = denseArrayDescriptors(value, limits);
	if (state.seen.has(value)) throw new Error("cyclic values are not supported");
	state.seen.add(value);
	let index = 0;
	try {
		const result = new Array<unknown>(length);
		let height = 0;
		for (; index < length; index++) {
			result[index] = snapshotNode(descriptors[String(index)]?.value, limits, state, depth + 1);
			if (state.record) height = Math.max(height, heightOf(result[index]));
		}
		Object.freeze(result);
		recordProduced(result, limits, state, startNodes, height);
		return result;
	} catch (error) {
		throw atSnapshotPath(error, index, state);
	} finally {
		state.seen.delete(value);
	}
}

function snapshotObject(
	value: object,
	limits: SnapshotLimits,
	state: SnapshotState,
	depth: number,
	startNodes: number,
): Readonly<Plain> {
	if (state.seen.has(value)) throw new Error("cyclic values are not supported");
	state.seen.add(value);
	// Every key here passed `shallowDataRecord`, so it is a safe policy name and may be reported.
	let current: string | undefined;
	try {
		const source = shallowDataRecord(value, limits.keys);
		const result: Plain = Object.create(null);
		let height = 0;
		for (const key of Object.keys(source)) {
			current = key;
			result[key] = snapshotNode(source[key], limits, state, depth + 1);
			if (state.record) height = Math.max(height, heightOf(result[key]));
		}
		Object.freeze(result);
		recordProduced(result, limits, state, startNodes, height);
		return result;
	} catch (error) {
		throw current === undefined ? error : atSnapshotPath(error, current, state);
	} finally {
		state.seen.delete(value);
	}
}

/**
 * Snapshot one value: the root of a pass. `state` identifies the pass; every call gets its own
 * unless a caller supplies one. The only `try` is here, at the root, so nested values pay nothing.
 */
export function snapshot(
	value: unknown,
	limits: SnapshotLimits = RUNTIME_SNAPSHOT,
	state: SnapshotState = { nodes: 0, seen: new Set<object>() },
): unknown {
	try {
		return snapshotNode(value, limits, state, 0);
	} catch (error) {
		forgetEarlierPass(error, state);
		throw error;
	}
}

function snapshotNode(
	value: unknown,
	limits: SnapshotLimits,
	state: SnapshotState,
	depth: number,
): unknown {
	if (depth > limits.depth) throw new Error("value nesting exceeds the maximum depth");
	state.nodes++;
	if (state.nodes > limits.nodes) throw new Error("value exceeds the maximum size");
	const startNodes = state.nodes;
	const reuse = reusable(value, limits, depth);
	if (reuse) {
		// Charge the whole subtree; this node was already counted above.
		state.nodes += reuse.nodes - 1;
		if (state.nodes > limits.nodes) throw new Error("value exceeds the maximum size");
		return value;
	}
	if (value === null || typeof value === "boolean" || typeof value === "string") {
		if (typeof value === "string" && value.length > MAX.string)
			throw new Error("string exceeds the maximum length");
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("numbers must be finite");
		return Object.is(value, -0) ? 0 : value;
	}
	if (Array.isArray(value)) return snapshotArray(value, limits, state, depth, startNodes);
	if (value === null || typeof value !== "object") throw new Error("values must be plain objects");
	return snapshotObject(value, limits, state, depth, startNodes);
}

export function policyName(value: unknown): value is string {
	return typeof value === "string" && safeKey(value);
}

export function opaqueId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX.id;
}

export function resourceRef(value: unknown): value is ResourceRef {
	return (
		plain(value) &&
		Object.keys(value).length === 2 &&
		hasOwn(value, "type") &&
		hasOwn(value, "id") &&
		policyName(value.type) &&
		opaqueId(value.id)
	);
}

export function subjectShape(value: unknown): value is Subject {
	return (
		plain(value) &&
		Object.keys(value).every((key) => key === "type" || key === "id" || key === "attributes") &&
		hasOwn(value, "type") &&
		hasOwn(value, "id") &&
		policyName(value.type) &&
		opaqueId(value.id) &&
		(!hasOwn(value, "attributes") || plain(value.attributes))
	);
}

export function fieldPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX.string) return false;
	const segments = value.split(".");
	return segments.length <= MAX.depth && segments.every(safeKey);
}

export function fieldPattern(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX.string) return false;
	const segments = value.split(".");
	return (
		segments.length <= MAX.depth &&
		segments.every((segment) => segment === "*" || segment === "**" || safeKey(segment))
	);
}

export function permission(value: unknown, pattern: boolean): value is string {
	if (typeof value !== "string" || value.length > MAX.permission) return false;
	const parts = value.split(":");
	return (
		parts.length === 2 &&
		policyName(parts[0]) &&
		(policyName(parts[1]) || (pattern && parts[1] === "*"))
	);
}

export function factPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length > MAX.string) return false;
	const [root, ...segments] = value.split(".");
	return (
		(root === "subject" || root === "resource" || root === "context") &&
		segments.length > 0 &&
		segments.length <= MAX.depth &&
		segments.every(policyName)
	);
}

export function factReference(value: unknown): value is { readonly fact: string } {
	return plain(value) && Object.keys(value).length === 1 && factPath(value.fact);
}

export function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

export function trustedResourceShape(
	value: unknown,
	requiredType?: string,
): value is TrustedResource {
	return (
		plain(value) &&
		Object.keys(value).length === 3 &&
		resourceRef(value.ref) &&
		(requiredType === undefined || value.ref.type === requiredType) &&
		Array.isArray(value.ancestors) &&
		value.ancestors.length <= MAX.ancestry &&
		value.ancestors.every(resourceRef) &&
		plain(value.attributes)
	);
}
