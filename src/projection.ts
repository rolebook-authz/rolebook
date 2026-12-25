import { createAuthorizer } from "./authorizer.js";
import {
	fieldPath,
	MAX,
	type Plain,
	plain,
	safeKey,
	shallowDataRecord,
	snapshot,
} from "./internal/input.js";
import type {
	AuthorizationDecision,
	Authorizer,
	BindInput,
	BoundAuthorizer,
	CheckRequest,
	DecisionCode,
	RequestPermission,
	ResourceDefinitions,
	RolebookPolicy,
	TrustedResource,
} from "./types.js";

export interface PermittedFieldsRequest<TPermission extends string = string> {
	readonly permission: TPermission;
	readonly resource: TrustedResource;
	/** 1 to 64 unique concrete field paths, such as `"bank.iban"`. Patterns are not accepted. */
	readonly fields: readonly string[];
}

export interface ProjectFieldsRequest<
	TPermission extends string = string,
	TRecord extends object = object,
> extends PermittedFieldsRequest<TPermission> {
	/** Stable trusted plain record loaded from the same authoritative row and version as `resource`. */
	readonly record: TRecord;
}

export type PermittedFieldsResult =
	| {
			readonly valid: true;
			readonly allowed: readonly string[];
			readonly denied: readonly string[];
			readonly decisions: Readonly<Record<string, AuthorizationDecision>>;
	  }
	| {
			readonly valid: false;
			readonly allowed: readonly [];
			readonly denied: readonly [];
			readonly decisions: Readonly<Record<string, AuthorizationDecision>>;
			readonly reason: string;
	  };

export type FieldProjectionResult =
	| {
			readonly valid: true;
			/** Fresh JSON-safe plain object holding only allowed declared leaves present in `record`. */
			readonly projected: Readonly<Record<string, unknown>>;
			readonly allowed: readonly string[];
			readonly denied: readonly string[];
			readonly decisions: Readonly<Record<string, AuthorizationDecision>>;
	  }
	| {
			readonly valid: false;
			readonly projected: undefined;
			readonly allowed: readonly [];
			readonly denied: readonly [];
			readonly decisions: Readonly<Record<string, AuthorizationDecision>>;
			readonly reason: string;
	  };

/** Caller-visible refusals. Any other error inside the fault boundary is reported generically. */
const refusals = new WeakSet<object>();

function refuse(reason: string): never {
	const error = new Error(reason);
	refusals.add(error);
	throw error;
}

const REQUEST_KEYS = ["permission", "resource", "fields"] as const;
const BINDING_KEYS = ["subject", "principals", "assignments", "context"] as const;
const TARGET_KEYS = ["resources", "roles", "bind", "check"] as const;
/**
 * Codes that mean the request, binding, or resource could not be evaluated at all. Any of them
 * fails the whole call closed: a partial field list would be an answer to a different question.
 * @internal
 */
export const STRUCTURAL: ReadonlySet<string> = new Set<DecisionCode>([
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);
const POLICY_OUTCOMES: ReadonlySet<string> = new Set<DecisionCode>([
	"ALLOWED",
	"NOT_GRANTED",
	"EXPLICIT_DENY",
]);

type TargetKind = "policy" | "authorizer" | "bound";
type Lookup = { readonly found: false } | { readonly found: true; readonly value: unknown };

/**
 * Resolve `key` through `value`'s own and inherited data descriptors without invoking any getter.
 * An accessor anywhere on the chain, or a chain deeper than `MAX.depth`, is refused.
 */
function lookup(value: object, key: string): Lookup {
	let current: object | null = value;
	for (let level = 0; level <= MAX.depth && current !== null; level++) {
		const descriptor = Object.getOwnPropertyDescriptor(current, key);
		if (descriptor) {
			if (!Object.hasOwn(descriptor, "value")) refuse(`the target's "${key}" is an accessor`);
			return { found: true, value: descriptor.value };
		}
		current = Object.getPrototypeOf(current) as object | null;
	}
	if (current !== null) refuse("the target's prototype chain is too deep");
	return { found: false };
}

function targetKind(target: unknown): TargetKind {
	if (target === null || typeof target !== "object")
		refuse("the target must be a policy, an authorizer, or a bound authorizer");
	for (const key of TARGET_KEYS) {
		const descriptor = Object.getOwnPropertyDescriptor(target, key);
		if (descriptor && !Object.hasOwn(descriptor, "value"))
			refuse(`the target's "${key}" is an accessor`);
	}
	// A policy-shaped value is always compiled, so extra `check` or `bind` keys meet Core's own
	// policy validation instead of being called.
	if (plain(target) && (Object.hasOwn(target, "resources") || Object.hasOwn(target, "roles")))
		return "policy";
	const check = lookup(target, "check");
	if (!check.found || typeof check.value !== "function")
		refuse("the target must be a policy, an authorizer, or a bound authorizer");
	const bind = lookup(target, "bind");
	if (!bind.found) return "bound";
	if (typeof bind.value !== "function")
		refuse("the target must be a policy, an authorizer, or a bound authorizer");
	return "authorizer";
}

function method(target: object, key: string): (this: unknown, input: unknown) => unknown {
	const found = lookup(target, key);
	if (!found.found || typeof found.value !== "function")
		refuse(`the authorizer has no "${key}" method`);
	return found.value as (this: unknown, input: unknown) => unknown;
}

/** Own, enumerable data elements of a dense standard array of at most `maximum` entries. */
function denseElements(value: unknown, maximum: number): unknown[] {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
		refuse("arrays must be dense standard arrays");
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length: unknown = lengthDescriptor?.value;
	if (typeof length !== "number" || length > maximum) refuse("an array exceeds its maximum length");
	if (Reflect.ownKeys(value).length !== length + 1) refuse("arrays must be dense standard arrays");
	const elements: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true)
			refuse("arrays must not contain accessors or holes");
		elements.push(descriptor.value);
	}
	return elements;
}

function captureFields(value: unknown, disjoint: boolean): readonly string[] {
	const fields = denseElements(value, MAX.fields);
	if (fields.length === 0) refuse("fields must name at least one field");
	const seen = new Set<string>();
	for (const field of fields) {
		if (!fieldPath(field)) refuse("fields must be concrete field paths");
		if (seen.has(field)) refuse(`field "${field}" is repeated`);
		seen.add(field);
	}
	const captured = fields as string[];
	if (disjoint)
		for (const outer of captured)
			for (const inner of captured)
				if (inner.startsWith(`${outer}.`))
					refuse(`field "${inner}" overlaps field "${outer}"; declare leaves only`);
	return captured;
}

/** Read an own data property, or `undefined` when it is absent. Never invokes a getter. */
function readOwn(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && dataValue(descriptor);
}

function dataValue(descriptor: PropertyDescriptor): unknown {
	if (!Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true)
		refuse("record values must be own enumerable data properties");
	return descriptor.value;
}

interface CopyState {
	nodes: number;
	readonly seen: Set<object>;
}

function copyLeaf(value: unknown, depth: number, state: CopyState): unknown {
	if (depth > MAX.depth) refuse("a record value nests too deeply");
	if (++state.nodes > MAX.nodes) refuse("the projected values exceed the maximum size");
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) refuse("record numbers must be finite");
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value !== "object") refuse("record values must be JSON-safe");
	if (Array.isArray(value)) {
		if (state.seen.has(value)) refuse("cyclic record values are not supported");
		state.seen.add(value);
		const copy = denseElements(value, MAX.array).map((element) =>
			copyLeaf(element, depth + 1, state),
		);
		state.seen.delete(value);
		return Object.freeze(copy);
	}
	if (Object.getPrototypeOf(value) === Date.prototype && Reflect.ownKeys(value).length === 0) {
		const time = Date.prototype.getTime.call(value);
		if (!Number.isFinite(time)) refuse("record dates must be valid");
		return new Date(time);
	}
	// A container leaf would disclose children that no check covered.
	refuse("a declared field holds an object; declare its leaves instead");
}

function install(output: Plain, segments: readonly string[], value: unknown, made: object[]) {
	let current = output;
	for (const segment of segments.slice(0, -1)) {
		if (!Object.hasOwn(current, segment)) {
			const child: Plain = {};
			made.push(child);
			Object.defineProperty(current, segment, {
				value: child,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		current = current[segment] as Plain;
	}
	Object.defineProperty(current, segments.at(-1) as string, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

/** Whether to descend into `value`. One that cannot be inspected is a leaf. */
function subtree(value: unknown): value is Plain {
	try {
		return plain(value);
	} catch {
		return false;
	}
}

/**
 * Every leaf of `record` by its path, for a caller that names no fields. The record is walked once,
 * and `projectLeaves` copies from the descriptors kept here. Anything but a plain object is a leaf,
 * an array included. No getter runs: an accessor is a leaf that `projectLeaves` refuses when it is
 * allowed. Symbol keys and properties that are not enumerable are ignored. A name that is not one
 * segment of a field path is refused, because no rule could be asked about it.
 * @internal
 */
export function recordLeaves(record: unknown): ReadonlyMap<string, PropertyDescriptor> {
	if (!plain(record)) refuse("the record must be a plain object");
	const leaves = new Map<string, PropertyDescriptor>();
	let nodes = 0;
	const visit = (parent: object, prefix: string): void => {
		for (const key of Reflect.ownKeys(parent)) {
			if (typeof key !== "string") continue;
			const descriptor = Object.getOwnPropertyDescriptor(parent, key);
			if (!descriptor?.enumerable) continue;
			if (++nodes > MAX.nodes) refuse("the record exceeds the maximum size");
			const path = `${prefix}${key}`;
			// A name with a dot is safe to Core, but would share its path with a nested leaf.
			if (key.includes(".") || !safeKey(key) || !fieldPath(path))
				refuse("record names must form field paths");
			const value: unknown = descriptor.value;
			if (subtree(value)) visit(value, `${path}.`);
			// An `undefined` value is an absent one. An accessor has no value to look at.
			else if (value !== undefined || !Object.hasOwn(descriptor, "value"))
				leaves.set(path, descriptor);
			if (leaves.size > MAX.fields) refuse("the record has too many leaves");
		}
	};
	visit(record, "");
	return leaves;
}

/**
 * Copy the allowed ones of the leaves `recordLeaves` kept, without reading the record again. Any
 * value that cannot be copied fails the whole copy.
 * @internal
 */
export function projectLeaves(
	leaves: ReadonlyMap<string, PropertyDescriptor>,
	allowed: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
	const output: Plain = {};
	const made: object[] = [output];
	const state: CopyState = { nodes: 0, seen: new Set() };
	for (const [path, descriptor] of leaves) {
		if (!allowed.has(path)) continue;
		const segments = path.split(".");
		install(output, segments, copyLeaf(dataValue(descriptor), segments.length, state), made);
	}
	for (const container of made) Object.freeze(container);
	return output;
}

/** Copy the allowed leaves present in `record`. Any value that cannot be copied fails the whole copy. */
function projectRecord(
	record: object,
	allowed: readonly string[],
): Readonly<Record<string, unknown>> {
	const output: Plain = {};
	const made: object[] = [output];
	const state: CopyState = { nodes: 0, seen: new Set() };
	for (const path of allowed) {
		const segments = path.split(".");
		const leaf = segments.at(-1) as string;
		let parent: object | undefined = record;
		for (const segment of segments.slice(0, -1)) {
			const next = readOwn(parent, segment);
			// An absent or null intermediate omits the leaf without creating an empty parent.
			if (next === undefined || next === null) {
				parent = undefined;
				break;
			}
			if (!plain(next)) refuse("a record path crosses a value that is not a plain object");
			parent = next;
		}
		if (parent === undefined) continue;
		const value = readOwn(parent, leaf);
		if (value === undefined) continue;
		install(output, segments, copyLeaf(value, segments.length, state), made);
	}
	for (const container of made) Object.freeze(container);
	return output;
}

function decisionCode(decision: unknown): string {
	const captured = shallowDataRecord(decision);
	const code = captured.code;
	if (typeof code !== "string" || captured.allowed !== (code === "ALLOWED"))
		refuse("the authorizer returned a malformed decision");
	return code;
}

interface Evaluation {
	readonly valid: true;
	readonly allowed: readonly string[];
	readonly denied: readonly string[];
	readonly decisions: Readonly<Record<string, AuthorizationDecision>>;
	readonly projected: Readonly<Record<string, unknown>> | undefined;
}
interface Invalid {
	readonly valid: false;
	readonly reason: string;
}

function evaluate(target: unknown, request: unknown, withRecord: boolean): Evaluation | Invalid {
	let kind: TargetKind;
	try {
		kind = targetKind(target);
	} catch (error) {
		return failure(error);
	}
	// Outside the fault boundary: compiling a policy throws `PolicyError` exactly as `check()` does.
	const authorizer: object =
		kind === "policy" ? createAuthorizer(target as RolebookPolicy) : (target as object);
	try {
		const source = shallowDataRecord(request);
		const keys = new Set<string>(REQUEST_KEYS);
		if (withRecord) keys.add("record");
		if (kind !== "bound") for (const key of BINDING_KEYS) keys.add(key);
		for (const key of Object.keys(source))
			if (!keys.has(key)) refuse(`the request carries an unsupported "${key}" key`);
		const fields = captureFields(source.fields, withRecord);
		const record = withRecord ? source.record : undefined;
		if (withRecord && !plain(record)) refuse("the record must be a plain object");
		let bound: object = authorizer;
		if (kind !== "bound") {
			if (!Object.hasOwn(source, "subject") || !Object.hasOwn(source, "assignments"))
				refuse("an unbound authorizer needs a subject and assignments");
			const binding: Plain = {};
			for (const key of BINDING_KEYS) if (Object.hasOwn(source, key)) binding[key] = source[key];
			const result = method(authorizer, "bind").call(authorizer, binding);
			if (result === null || typeof result !== "object")
				refuse("the authorizer did not return a bound authorizer");
			bound = result;
		}
		const check = method(bound, "check");
		// One frozen copy serves every field, so all checks judge the same resource.
		const resource = snapshot(source.resource);
		const decisions: Record<string, AuthorizationDecision> = Object.create(null);
		const allowed: string[] = [];
		const denied: string[] = [];
		for (const field of fields) {
			const decision = check.call(bound, {
				permission: source.permission,
				resource,
				field,
			} as CheckRequest);
			const code = decisionCode(decision);
			if (STRUCTURAL.has(code)) refuse(`the check for field "${field}" returned ${code}`);
			if (!POLICY_OUTCOMES.has(code)) refuse("the authorizer returned a malformed decision");
			decisions[field] = decision as AuthorizationDecision;
			(code === "ALLOWED" ? allowed : denied).push(field);
		}
		return {
			valid: true,
			allowed: Object.freeze(allowed),
			denied: Object.freeze(denied),
			decisions: Object.freeze(decisions),
			projected: withRecord ? projectRecord(record as object, allowed) : undefined,
		};
	} catch (error) {
		return failure(error);
	}
}

function failure(error: unknown): Invalid {
	return {
		valid: false,
		reason:
			error instanceof Error && refusals.has(error)
				? error.message
				: "the request could not be inspected safely",
	};
}

function invalidResult(reason: string) {
	return Object.freeze({
		valid: false as const,
		allowed: Object.freeze([]) as readonly [],
		denied: Object.freeze([]) as readonly [],
		decisions: Object.freeze(Object.create(null)) as Readonly<
			Record<string, AuthorizationDecision>
		>,
		reason,
	});
}

/**
 * Check each declared concrete field with Core's single-field `check` and partition the fields
 * into allowed and denied. Any structural failure, on any field, fails the whole call closed.
 * A policy target is compiled first and throws `PolicyError` when it is invalid.
 */
export function permittedFieldsOf<TRole extends string, TPermission extends string>(
	authorizer: Authorizer<TRole, TPermission>,
	request: BindInput<NoInfer<TRole>> & PermittedFieldsRequest<NoInfer<TPermission>>,
): PermittedFieldsResult;
export function permittedFieldsOf<TPermission extends string>(
	authorizer: BoundAuthorizer<TPermission> & { readonly bind?: never },
	request: PermittedFieldsRequest<NoInfer<TPermission>>,
): PermittedFieldsResult;
export function permittedFieldsOf<
	TRole extends string,
	TPermission extends string,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: BindInput<NoInfer<TRole>> &
		PermittedFieldsRequest<RequestPermission<NoInfer<TPermission>, TResources>>,
): PermittedFieldsResult;
export function permittedFieldsOf(target: unknown, request: unknown): PermittedFieldsResult {
	const result = evaluate(target, request, false);
	if (!result.valid) return invalidResult(result.reason);
	return Object.freeze({
		valid: true as const,
		allowed: result.allowed,
		denied: result.denied,
		decisions: result.decisions,
	});
}

/**
 * Check each declared concrete leaf like `permittedFieldsOf`, then copy only the allowed leaves
 * present in `record` into a fresh, frozen, JSON-safe object. Denied paths are never read.
 */
export function projectAllowedFields<
	TRole extends string,
	TPermission extends string,
	TRecord extends object,
>(
	authorizer: Authorizer<TRole, TPermission>,
	request: BindInput<NoInfer<TRole>> & ProjectFieldsRequest<NoInfer<TPermission>, TRecord>,
): FieldProjectionResult;
export function projectAllowedFields<TPermission extends string, TRecord extends object>(
	authorizer: BoundAuthorizer<TPermission> & { readonly bind?: never },
	request: ProjectFieldsRequest<NoInfer<TPermission>, TRecord>,
): FieldProjectionResult;
export function projectAllowedFields<
	TRole extends string,
	TPermission extends string,
	TRecord extends object,
	TResources extends ResourceDefinitions = ResourceDefinitions,
>(
	policy: RolebookPolicy<TRole, TPermission, TResources>,
	request: BindInput<NoInfer<TRole>> &
		ProjectFieldsRequest<RequestPermission<NoInfer<TPermission>, TResources>, TRecord>,
): FieldProjectionResult;
export function projectAllowedFields(target: unknown, request: unknown): FieldProjectionResult {
	const result = evaluate(target, request, true);
	if (!result.valid)
		return Object.freeze({ ...invalidResult(result.reason), projected: undefined });
	return Object.freeze({
		valid: true as const,
		projected: result.projected as Readonly<Record<string, unknown>>,
		allowed: result.allowed,
		denied: result.denied,
		decisions: result.decisions,
	});
}
