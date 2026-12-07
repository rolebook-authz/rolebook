import type { FactSchema, FactType } from "../authoring.js";
import { createCollector, type DiagnosticResult, pointer } from "./authoring-diagnostics.js";
import { canonicalValueJson } from "./canonical.js";
import { factPath, hasOwn, type Plain, plain, policyName } from "./input.js";

/**
 * Schema input bounds. These are the schema's own; Core's runtime snapshot limits are separate.
 * `facts` bounds the global map, `resources` the resource map, `actions` one resource's action
 * map, `scopedFacts` one resource or action map, and `totalFacts` every declaration together.
 */
export const SCHEMA_LIMITS = Object.freeze({
	facts: 256,
	nodes: 4096,
	depth: 32,
	bytes: 64 * 1024,
	keys: 64,
	array: 128,
	string: 512,
	types: 6,
	resources: 128,
	actions: 128,
	scopedFacts: 256,
	totalFacts: 512,
});

/** The canonical UTF-8 bytes of one omitted default: `"required":false,`. */
const DEFAULT_REQUIRED_BYTES = 17;
/** Raw ingestion bounds: a compact form within the schema bounds may spell out every default. */
export const RAW_MAX_NODES = SCHEMA_LIMITS.nodes + SCHEMA_LIMITS.totalFacts;
export const RAW_MAX_BYTES =
	SCHEMA_LIMITS.bytes + SCHEMA_LIMITS.totalFacts * DEFAULT_REQUIRED_BYTES;

const SCHEMA_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SCALAR_TYPES: ReadonlySet<string> = new Set([
	"string",
	"number",
	"integer",
	"iso-date",
	"boolean",
	"null",
]);
const ELEMENT_TYPES: ReadonlySet<string> = new Set([...SCALAR_TYPES, "json"]);
const NAMED_TYPES: ReadonlySet<string> = new Set([...SCALAR_TYPES, "object", "json"]);
/** A refinement and the type it refines; declaring both is redundant. */
const REFINEMENTS: readonly (readonly [string, string])[] = [
	["integer", "number"],
	["iso-date", "string"],
];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `year` is a Gregorian leap year. */
function leapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** A real Gregorian calendar date `YYYY-MM-DD` with year 0001 to 9999. */
export function isValidIsoDate(value: string): boolean {
	const match = ISO_DATE.exec(value);
	if (match === null) return false;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year < 1 || month < 1 || month > 12 || day < 1) return false;
	const days = month === 2 ? (leapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
	return day <= days;
}

/** The reserved identity facts every request supplies. Each is a required string. */
export const IMPLICIT_FACTS: ReadonlySet<string> = new Set([
	"subject.type",
	"subject.id",
	"resource.type",
	"resource.id",
]);

/**
 * Every schema handle `defineFactSchema` produced in this module copy. Membership is the only
 * proof of origin: the handle carries no brand property, so a structurally identical object,
 * a deserialized copy or a handle from another copy of this module is not a member.
 */
const handles = new WeakSet<object>();

export function isFactSchemaHandle(value: unknown): value is FactSchema {
	return value !== null && typeof value === "object" && handles.has(value);
}

/**
 * The structural position of an object in a schema input. Each position has its own key bound,
 * and only `declaration` objects are candidates for the compact form.
 */
type Position =
	| "root"
	| "facts"
	| "resources"
	| "resource"
	| "resourceFacts"
	| "actions"
	| "actionFacts"
	| "declaration"
	| "other";

const POSITION_KEYS: Readonly<Record<Position, number>> = {
	root: SCHEMA_LIMITS.keys,
	facts: SCHEMA_LIMITS.facts,
	resources: SCHEMA_LIMITS.resources,
	resource: SCHEMA_LIMITS.keys,
	resourceFacts: SCHEMA_LIMITS.scopedFacts,
	actions: SCHEMA_LIMITS.actions,
	actionFacts: SCHEMA_LIMITS.scopedFacts,
	declaration: SCHEMA_LIMITS.keys,
	other: SCHEMA_LIMITS.keys,
};

/** The position of the value at `key` inside an object at `parent`. */
function childPosition(parent: Position, key: string): Position {
	switch (parent) {
		case "root":
			return key === "facts" ? "facts" : key === "resources" ? "resources" : "other";
		case "resources":
			return "resource";
		case "resource":
			return key === "facts" ? "resourceFacts" : key === "actions" ? "actions" : "other";
		case "actions":
			return "actionFacts";
		case "facts":
		case "resourceFacts":
		case "actionFacts":
			return "declaration";
		default:
			return "other";
	}
}

interface SnapshotState {
	nodes: number;
	readonly seen: Set<object>;
}

function fault(): never {
	throw new Error("schema snapshot fault");
}

/** Copy one value descriptor-safely under the schema bounds. Never runs a getter. */
function snapshotNode(
	value: unknown,
	depth: number,
	position: Position,
	state: SnapshotState,
): unknown {
	if (++state.nodes > RAW_MAX_NODES) fault();
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") return value.length > SCHEMA_LIMITS.string ? fault() : value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) fault();
		return Object.is(value, -0) ? 0 : value;
	}
	if (typeof value !== "object") fault();
	if (depth + 1 > SCHEMA_LIMITS.depth || state.seen.has(value)) fault();
	state.seen.add(value);
	try {
		return Array.isArray(value)
			? snapshotArray(value, depth + 1, state)
			: snapshotObject(value, depth + 1, position, state);
	} finally {
		state.seen.delete(value);
	}
}

function dataValue(value: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) fault();
	return descriptor.value;
}

function snapshotArray(value: unknown[], depth: number, state: SnapshotState): readonly unknown[] {
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	const length: unknown = lengthDescriptor?.value;
	if (
		typeof length !== "number" ||
		!Number.isSafeInteger(length) ||
		length < 0 ||
		length > SCHEMA_LIMITS.array
	)
		fault();
	if (Reflect.ownKeys(value).length !== length + 1) fault();
	const result: unknown[] = [];
	for (let index = 0; index < length; index++)
		result.push(snapshotNode(dataValue(value, String(index)), depth, "other", state));
	return Object.freeze(result);
}

function snapshotObject(
	value: object,
	depth: number,
	position: Position,
	state: SnapshotState,
): Readonly<Plain> {
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) fault();
	const ownKeys = Reflect.ownKeys(value);
	if (ownKeys.length > POSITION_KEYS[position]) fault();
	const result: Plain = Object.create(null);
	for (const key of ownKeys) {
		if (typeof key !== "string" || key.length > SCHEMA_LIMITS.string) fault();
		result[key] = snapshotNode(dataValue(value, key), depth, childPosition(position, key), state);
	}
	return Object.freeze(result);
}

/** UTF-8 length of a well-formed string such as `JSON.stringify` output. */
export function utf8Length(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff) {
			bytes += 4;
			index++;
		} else bytes += 3;
	}
	return bytes;
}

interface CompactState {
	stripped: number;
}

/**
 * A declaration without its explicit `required: false` default, when it is exactly
 * `{ types, required: false }`. Anything else, malformed content included, is kept as it is.
 */
function compactDeclaration(value: unknown, state: CompactState): unknown {
	if (
		state.stripped >= SCHEMA_LIMITS.totalFacts ||
		!plain(value) ||
		Object.keys(value).length !== 2 ||
		!hasOwn(value, "types") ||
		value.required !== false
	)
		return value;
	state.stripped++;
	const result: Plain = Object.create(null);
	result.types = value.types;
	return result;
}

/** Rebuild `value` with each own entry replaced by `map(entry)` when `value` is a plain object. */
function mapEntries(value: unknown, map: (entry: unknown) => unknown): unknown {
	if (!plain(value)) return value;
	const result: Plain = Object.create(null);
	for (const key of Object.keys(value)) result[key] = map(value[key]);
	return result;
}

/** Rebuild `value` with `map` applied to its own `key` when `value` is a plain object having it. */
function mapKey(value: unknown, key: string, map: (entry: unknown) => unknown): unknown {
	if (!plain(value) || !hasOwn(value, key)) return value;
	const result: Plain = Object.create(null);
	for (const own of Object.keys(value)) result[own] = own === key ? map(value[own]) : value[own];
	return result;
}

/**
 * The raw snapshot with the explicit defaults of well-shaped declarations omitted, at declaration
 * positions only: `facts[*]`, `resources[*].facts[*]` and `resources[*].actions[*][*]`.
 */
function compactSchema(copy: unknown, state: CompactState): unknown {
	const declarations = (map: unknown) =>
		mapEntries(map, (entry) => compactDeclaration(entry, state));
	const global = mapKey(copy, "facts", declarations);
	return mapKey(global, "resources", (resources) =>
		mapEntries(resources, (resource) =>
			mapKey(mapKey(resource, "facts", declarations), "actions", (actions) =>
				mapEntries(actions, declarations),
			),
		),
	);
}

/**
 * Snapshot the whole input under the raw bounds, then require its compact form, the input with
 * every explicit `required: false` default omitted, to fit the schema's node and byte bounds. A
 * normalized handle spells out every default, so this keeps every handle definable again. Any
 * fault, including one thrown by a Proxy trap, returns `undefined`.
 */
function snapshotSchema(input: unknown): unknown {
	try {
		const state: SnapshotState = { nodes: 0, seen: new Set() };
		const copy = snapshotNode(input, 0, "root", state);
		const bytes = utf8Length(canonicalValueJson(copy));
		if (bytes > RAW_MAX_BYTES) return undefined;
		if (state.nodes <= SCHEMA_LIMITS.nodes && bytes <= SCHEMA_LIMITS.bytes) return copy;
		const compact: CompactState = { stripped: 0 };
		const compactCopy = compactSchema(copy, compact);
		return state.nodes - compact.stripped <= SCHEMA_LIMITS.nodes &&
			utf8Length(canonicalValueJson(compactCopy)) <= SCHEMA_LIMITS.bytes
			? copy
			: undefined;
	} catch {
		return undefined;
	}
}
export interface NormalizedDeclaration {
	readonly types: readonly FactType[];
	readonly required: boolean;
}

type Declarations = ReadonlyMap<string, NormalizedDeclaration>;

/** How a reserved identity is known: a required string. */
const IMPLICIT_DECLARATION: NormalizedDeclaration = Object.freeze({
	types: Object.freeze(["string"] as const),
	required: true,
});

function typeKey(type: unknown): string | undefined {
	if (typeof type === "string") return NAMED_TYPES.has(type) ? type : undefined;
	if (
		plain(type) &&
		Object.keys(type).length === 1 &&
		typeof type.array === "string" &&
		ELEMENT_TYPES.has(type.array)
	)
		return `array:${type.array}`;
	return undefined;
}

/** A well-formed declaration as a fresh frozen normalized copy, or `undefined`. */
function parseDeclaration(value: unknown): NormalizedDeclaration | undefined {
	if (
		!plain(value) ||
		!hasOwn(value, "types") ||
		Object.keys(value).some((key) => key !== "types" && key !== "required") ||
		(hasOwn(value, "required") && typeof value.required !== "boolean") ||
		!Array.isArray(value.types) ||
		value.types.length === 0 ||
		value.types.length > SCHEMA_LIMITS.types
	)
		return undefined;
	const keys = value.types.map(typeKey);
	if (keys.some((key) => key === undefined) || new Set(keys).size !== keys.length) return undefined;
	if (keys.filter((key) => key?.startsWith("array:")).length > 1) return undefined;
	if (keys.includes("json") && keys.length > 1) return undefined;
	if (REFINEMENTS.some(([refined, base]) => keys.includes(refined) && keys.includes(base)))
		return undefined;
	const types = (value.types as FactType[]).map((type) =>
		typeof type === "string" ? type : Object.freeze({ array: type.array }),
	);
	return Object.freeze({ types: Object.freeze(types), required: value.required === true });
}

/** Whether a declaration lets a declared descendant be reached through it. */
function traversable(declaration: NormalizedDeclaration): boolean {
	return declaration.types.includes("object") || declaration.types.includes("json");
}

/** The proper ancestors of a fact path that are fact paths themselves, shortest first. */
function ancestors(path: string): string[] {
	const segments = path.split(".");
	const result: string[] = [];
	for (let length = 2; length < segments.length; length++)
		result.push(segments.slice(0, length).join("."));
	return result;
}

/** Whether a reserved identity or a non-traversable declaration of `layer` is an ancestor. */
function prefixConflict(path: string, layer: Declarations): boolean {
	for (const ancestor of ancestors(path)) {
		if (IMPLICIT_FACTS.has(ancestor)) return true;
		const declaration = layer.get(ancestor);
		if (declaration && !traversable(declaration)) return true;
	}
	return false;
}

/**
 * The paths of an inner layer that conflict with its outer layers: a redeclared path, or a proper
 * prefix pair, in either direction, whose shorter declaration is not traversable. The inner path is
 * always the one reported.
 */
function crossLayerConflicts(inner: Declarations, outers: readonly Declarations[]): Set<string> {
	const conflicts = new Set<string>();
	for (const outer of outers) {
		for (const path of inner.keys())
			if (outer.has(path) || prefixConflict(path, outer)) conflicts.add(path);
		for (const path of outer.keys())
			for (const ancestor of ancestors(path)) {
				const declaration = inner.get(ancestor);
				if (declaration && !traversable(declaration)) conflicts.add(ancestor);
			}
	}
	return conflicts;
}

/** A declaration map's well-formed declarations, keyed by path. */
function parseLayer(map: Plain): Map<string, NormalizedDeclaration> {
	const declarations = new Map<string, NormalizedDeclaration>();
	for (const path of Object.keys(map)) {
		const declaration = parseDeclaration(map[path]);
		if (declaration && factPath(path) && !IMPLICIT_FACTS.has(path))
			declarations.set(path, declaration);
	}
	return declarations;
}

/** A non-empty plain map of at most `limit` entries whose keys are all policy names. */
function namedMap(value: unknown, limit: number): value is Plain {
	if (!plain(value)) return false;
	const keys = Object.keys(value);
	return keys.length > 0 && keys.length <= limit && keys.every(policyName);
}

function nonEmptyMap(value: unknown): value is Plain {
	return plain(value) && Object.keys(value).length > 0;
}

/** A resource block: `facts` and/or `actions`, each non-empty when present. */
function resourceBlock(value: unknown): value is Plain {
	if (!plain(value)) return false;
	const keys = Object.keys(value);
	return (
		keys.length > 0 &&
		keys.every((key) => key === "facts" || key === "actions") &&
		(!hasOwn(value, "facts") || nonEmptyMap(value.facts)) &&
		(!hasOwn(value, "actions") ||
			(namedMap(value.actions, SCHEMA_LIMITS.actions) &&
				Object.values(value.actions).every(nonEmptyMap)))
	);
}

/** The header, global facts and optional resources, with every scoped block well shaped. */
function structurallyValid(copy: unknown): copy is Plain & { facts: Plain; id: string } {
	if (
		!plain(copy) ||
		!Object.keys(copy).every(
			(key) =>
				key === "format" ||
				key === "version" ||
				key === "id" ||
				key === "facts" ||
				key === "resources",
		) ||
		copy.format !== "rolebook-fact-schema" ||
		copy.version !== 1 ||
		typeof copy.id !== "string" ||
		!SCHEMA_ID.test(copy.id) ||
		!plain(copy.facts)
	)
		return false;
	if (!hasOwn(copy, "resources")) return true;
	const resources = copy.resources;
	if (
		!namedMap(resources, SCHEMA_LIMITS.resources) ||
		!Object.values(resources).every(resourceBlock)
	)
		return false;
	let total = Object.keys(copy.facts).length;
	for (const resource of Object.values(resources) as Plain[]) {
		if (hasOwn(resource, "facts")) total += Object.keys(resource.facts as Plain).length;
		if (hasOwn(resource, "actions"))
			for (const action of Object.values(resource.actions as Plain))
				total += Object.keys(action as Plain).length;
	}
	return total <= SCHEMA_LIMITS.totalFacts;
}

/** A frozen record on `Object.prototype` whose own keys are installed without assignment. */
function frozenRecord<T>(entries: Iterable<readonly [string, T]>): Readonly<Record<string, T>> {
	const record: Record<string, T> = {};
	for (const [key, value] of entries)
		Object.defineProperty(record, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	return Object.freeze(record);
}

/** A layer as a frozen record, in sorted path order. */
function layerRecord(layer: Declarations): Readonly<Record<string, NormalizedDeclaration>> {
	return frozenRecord(
		[...layer.keys()]
			.sort()
			.map((path) => [path, layer.get(path) as NormalizedDeclaration] as const),
	);
}

/** An own property of a frozen handle record, never one inherited from `Object.prototype`. */
function own<T>(record: object | undefined, key: string): T | undefined {
	return record !== undefined && Object.hasOwn(record, key)
		? ((record as Record<string, T>)[key] as T)
		: undefined;
}

export type SchemaDefinition =
	| { readonly ok: true; readonly schema: FactSchema }
	| { readonly ok: false; readonly result: DiagnosticResult };

/**
 * Validate, normalize and freeze a fact schema input. Structural faults stop at one diagnostic at
 * the empty pointer; declaration faults are one diagnostic per declared path, global paths first,
 * then each resource in sorted order: its facts, then each action in sorted order, each in sorted
 * path order.
 */
export function defineSchema(input: unknown): SchemaDefinition {
	const collector = createCollector();
	const copy = snapshotSchema(input);
	if (!structurallyValid(copy)) {
		collector.add("INVALID_SCHEMA", "");
		return { ok: false, result: collector.result() };
	}
	const report = (map: Plain, layer: Declarations, at: readonly string[], faults: Set<string>) => {
		for (const path of Object.keys(map).sort())
			if (!layer.has(path) || prefixConflict(path, layer) || faults.has(path))
				collector.add("INVALID_SCHEMA", pointer([...at, path]));
	};
	const global = parseLayer(copy.facts);
	report(copy.facts, global, ["facts"], new Set());
	const resources = (copy.resources ?? Object.create(null)) as Plain;
	const scoped: [string, Readonly<Record<string, unknown>>][] = [];
	for (const type of Object.keys(resources).sort()) {
		const block = resources[type] as Plain;
		const entries: [string, unknown][] = [];
		const resourceFacts = parseLayer((block.facts ?? Object.create(null)) as Plain);
		if (hasOwn(block, "facts")) {
			const faults = crossLayerConflicts(resourceFacts, [global]);
			report(block.facts as Plain, resourceFacts, ["resources", type, "facts"], faults);
			entries.push(["facts", layerRecord(resourceFacts)]);
		}
		if (hasOwn(block, "actions")) {
			const actions = block.actions as Plain;
			const normalized: [string, unknown][] = [];
			for (const action of Object.keys(actions).sort()) {
				const map = actions[action] as Plain;
				const layer = parseLayer(map);
				const faults = crossLayerConflicts(layer, [global, resourceFacts]);
				report(map, layer, ["resources", type, "actions", action], faults);
				normalized.push([action, layerRecord(layer)]);
			}
			entries.push(["actions", frozenRecord(normalized)]);
		}
		scoped.push([type, frozenRecord(entries)]);
	}
	const result = collector.result();
	if (!result.ok) return { ok: false, result };
	const fields: [string, unknown][] = [
		["format", "rolebook-fact-schema"],
		["version", 1],
		["id", copy.id],
		["facts", layerRecord(global)],
	];
	if (scoped.length > 0) fields.push(["resources", frozenRecord(scoped)]);
	const schema = frozenRecord(fields) as unknown as FactSchema;
	handles.add(schema);
	return { ok: true, schema };
}

/**
 * The facts in scope for one resource type and action, keyed by path in sorted order: the reserved
 * identities, the global facts, the resource's facts and, for a concrete action, that action's
 * facts. A wildcard `*` or omitted action adds no action facts, and an undeclared resource type or
 * action adds nothing. Every lookup is an own-property lookup, so a resource or action named like
 * an `Object.prototype` member is never confused with it.
 */
export function resolveEffectiveFacts(
	schema: FactSchema,
	resourceType: string,
	action?: string,
): ReadonlyMap<string, NormalizedDeclaration> {
	const effective = new Map<string, NormalizedDeclaration>();
	for (const path of IMPLICIT_FACTS) effective.set(path, IMPLICIT_DECLARATION);
	const layers: (object | undefined)[] = [schema.facts];
	const resource = own<{ facts?: object; actions?: object }>(
		own<object>(schema, "resources"),
		resourceType,
	);
	layers.push(own<object>(resource, "facts"));
	if (action !== undefined && action !== "*")
		layers.push(own<object>(own<object>(resource, "actions"), action));
	for (const layer of layers)
		if (layer !== undefined)
			for (const [path, declaration] of Object.entries(
				layer as Record<string, NormalizedDeclaration>,
			))
				effective.set(path, declaration);
	return new Map([...effective].sort(([left], [right]) => (left < right ? -1 : 1)));
}
