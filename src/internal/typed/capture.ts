import type {
	CompilePolicyV2Result,
	TypedConstruct,
	TypedConstructInventory,
	TypedDiagnosticCode,
} from "../../typed.js";
import {
	factPath,
	MAX,
	type Plain,
	POLICY_SNAPSHOT,
	plain,
	policyName,
	RUNTIME_SNAPSHOT,
} from "../input.js";

/** Where something sits in the document: map keys as strings, array positions as numbers. */
export type Path = readonly (string | number)[];

/** The most diagnostics one compilation reports; further ones only set `truncated`. */
const MAX_DIAGNOSTICS = 64;

/**
 * The phase each code belongs to and its fixed text. Only the earliest phase that found anything is
 * reported, so a malformed document never looks merely "not implemented".
 */
const CODES: Readonly<Record<TypedDiagnosticCode, readonly [phase: number, message: string]>> = {
	INVALID_VERSION: [0, 'The document is not a "rolebook-policy" of version 2.'],
	INVALID_SHAPE: [1, "The document is malformed here."],
	LIMIT_EXCEEDED: [1, "This exceeds a size limit."],
	CYCLIC_REFERENCE: [1, "This refers back to itself."],
	INVALID_SCHEMA: [2, "The schema is malformed here."],
	INVALID_NAME: [2, "The name is unsafe, not declared, or not available here."],
	TYPE_MISMATCH: [2, "A condition must be a bool."],
	UNIMPLEMENTED_CONSTRUCT: [3, "This construct is recognized but not implemented."],
};

/** What a rule's author is told about a key that belongs to 1.x policies. */
const RULE_HINTS: ReadonlyMap<string, string> = new Map([
	[
		"where",
		"`where` is not part of the typed policy format. Write the rule's condition as `when`.",
	],
]);

/** Definitions, and permission sets, one document may hold; and the permissions one set may. */
const MAX_DEFINITIONS = 128;
const MAX_SET = 64;

/** An RFC 6901 pointer. */
export function pointer(path: Path): string {
	return path
		.map((token) => `/${String(token).replaceAll("~", "~0").replaceAll("/", "~1")}`)
		.join("");
}

interface Finding {
	readonly code: TypedDiagnosticCode;
	readonly path: Path;
	readonly source: string;
	readonly use: string;
	readonly message: string;
}

/** Document order: map keys by UTF-16 code unit, array positions by number, parents first. */
function byPath({ path: left }: Finding, { path: right }: Finding): number {
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const [a, b] = [left[index] as string, right[index] as string];
		if (a !== b) return a < b ? -1 : 1;
	}
	return left.length - right.length;
}

/** Everything one compilation found wrong. */
export class Findings {
	readonly #found: Finding[];

	// Written out because the coverage gate counts an implicit constructor as never called.
	constructor() {
		this.#found = [];
	}

	/** `origin` holds the source and use-site pointers of a site that already has them. */
	add(
		code: TypedDiagnosticCode,
		path: Path,
		origin: readonly [source: string, use: string] = [pointer(path), pointer(path)],
		message: string = CODES[code][1],
	): void {
		this.#found.push({ code, path, source: origin[0], use: origin[1], message });
	}

	get any(): boolean {
		return this.#found.length > 0;
	}

	/** Whether a fault of shape, size or reference was found, which any later phase would only hide. */
	get malformed(): boolean {
		return this.#found.some(({ code }) => CODES[code][0] <= CODES.INVALID_SHAPE[0]);
	}

	/** The findings of the earliest phase, in document order. */
	failure(): Extract<CompilePolicyV2Result, { readonly ok: false }> {
		const earliest = Math.min(...new Set(this.#found.map(({ code }) => CODES[code][0])));
		const reported = this.#found.filter(({ code }) => CODES[code][0] === earliest).sort(byPath);
		return Object.freeze({
			ok: false,
			diagnostics: Object.freeze(
				reported
					.slice(0, MAX_DIAGNOSTICS)
					.map(({ code, source, use, message }) => Object.freeze({ code, source, use, message })),
			),
			truncated: reported.length > MAX_DIAGNOSTICS,
		});
	}
}

const SCALARS = ["bool", "int", "string", "date", "instant"] as const;
type Scalar = (typeof SCALARS)[number];

/** Operators over `args`, with the least and the most arguments each takes. */
const OPERATORS: ReadonlyMap<string, readonly [least: number, most: number]> = new Map([
	...arity(1, MAX.conditionNodes, "all", "any", "none"),
	...arity(1, 1, "not", "exists", "isNull", "utcDate", "count", "sum", "min", "max"),
	...arity(2, 2, "defaultMissing", "equals", "notEquals", "oneOf", "noneOf", "contains"),
	...arity(2, 2, "lessThan", "lessThanOrEqual", "greaterThan", "greaterThanOrEqual"),
	...arity(2, 2, "containsAll", "sizeEquals", "startsWith", "endsWith"),
	...arity(2, 2, "add", "sub", "mul", "div", "mod"),
	...arity(2, 2, "addDays", "daysBetween", "addMillis", "millisBetween"),
	...arity(3, 3, "if", "addMonths"),
]);

/** Operators over `items`, `as` and `body`. */
const BINDERS = ["some", "every", "noneWhere", "map", "filter"];

function arity(least: number, most: number, ...names: string[]) {
	return names.map((name) => [name, [least, most]] as const);
}

/** What the compiler can run. Everything else it recognizes is refused. */
const IMPLEMENTED: ReadonlySet<string> = new Set([
	"bool",
	"int",
	"string",
	"record",
	"array",
	"fact",
]);

function constructs(kind: TypedConstruct["kind"], names: readonly string[]): TypedConstruct[] {
	return names.map((name) =>
		Object.freeze({
			kind,
			name,
			status: IMPLEMENTED.has(name) ? "implemented" : "unimplemented",
		}),
	);
}

/** Every construct the compiler recognizes, from the tables it recognizes them with. */
export const CONSTRUCTS: TypedConstructInventory = Object.freeze({
	version: 1,
	constructs: Object.freeze([
		...constructs("document", ["definitions", "permissionSets", "output"]),
		...constructs("type", [...SCALARS, "record", "array"]),
		...constructs("expression", ["fact", "lit", "var", "call", "let", "get"]),
		...constructs("operator", [...OPERATORS.keys(), ...BINDERS]),
	]),
});

export type TypeTag = Scalar | { readonly record: Declarations } | { readonly array: TypeTag };
export interface Declaration {
	readonly type: TypeTag;
	readonly required: boolean;
	readonly nullable: boolean;
}
/** Like every map in a captured document, an object without a prototype. */
export type Declarations = Readonly<Record<string, Declaration>>;
/**
 * What stands where a part of the schema is malformed. The fault is reported there, and a fact that
 * may be declared in such a part is not reported as undeclared too.
 */
export const UNREAD: Declarations & Readonly<Record<string, never>> = Object.freeze(
	Object.create(null),
);
export const UNREAD_TYPE: TypeTag = Object.freeze({ record: UNREAD });
const UNREAD_DECLARATION: Declaration = Object.freeze({
	type: UNREAD_TYPE,
	required: true,
	nullable: false,
});
export interface Overlay {
	readonly subject: Declarations;
	readonly context: Declarations;
	readonly resource: Declarations;
}
/** The schema exactly as written. */
export interface Schema {
	readonly subject: Declarations;
	readonly context: Declarations;
	readonly resources: Readonly<Record<string, Declarations>>;
	readonly actions?: Readonly<Record<string, Overlay>>;
}
export interface ResourceEntry {
	readonly actions: readonly string[];
	readonly parent?: string;
	readonly recursive?: true;
}
export interface RuleEntry {
	readonly effect: "allow" | "deny";
	/** A permission, or the name of a permission set. */
	readonly permission: string | { readonly set: string };
	readonly fields: readonly string[] | null;
	readonly conditional: boolean;
	/** The fact the condition reads. Any other condition was already reported. */
	readonly when: string | null;
}
export interface RoleEntry {
	readonly scope: string;
	readonly inherits: readonly string[];
	readonly rules: readonly RuleEntry[];
}
export interface TypedDocument {
	readonly schema: Schema;
	readonly permissionSets: Readonly<Record<string, readonly string[]>>;
	readonly resources: Readonly<Record<string, ResourceEntry>>;
	readonly roles: Readonly<Record<string, RoleEntry>>;
}

/** What a structural fault is called: inside `schema` it is the schema that is malformed. */
type Fault = "INVALID_SHAPE" | "INVALID_SCHEMA";

/** An own data property, or `undefined`, which no place in a document accepts, for any other. */
function dataValue(container: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(container, key);
	return descriptor?.enumerable === true ? descriptor.value : undefined;
}

/** Marks what was read from an object that also has a symbol key, which no object here may have. */
const FOREIGN = Symbol("foreign");

/**
 * A plain object's own properties, keys sorted by UTF-16 code unit. `known` holds the values of
 * those read already, which are not read again.
 */
function ownFields(
	value: Plain,
	most: number,
	known?: ReadonlyMap<string, unknown>,
): Plain | "limit" {
	const keys = Reflect.ownKeys(value);
	if (keys.length > most) return "limit";
	const names = keys.filter((key) => typeof key === "string").sort();
	const fields: Plain = Object.create(null);
	for (const name of names) {
		if (name.length > MAX.string) return "limit";
		fields[name] = known?.has(name) ? known.get(name) : dataValue(value, name);
	}
	return names.length === keys.length ? fields : Object.assign(fields, { [FOREIGN]: true });
}

/** An array's items. A hole reads as `undefined`; any property beside the items refuses it. */
function ownItems(value: unknown, most: number): unknown[] | "limit" | undefined {
	if (!Array.isArray(value)) return undefined;
	// Read once: a proxy may give another length each time, and what was checked is what counts.
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || !Number.isInteger(length) || length < 0) return undefined;
	if (length > most) return "limit";
	const keys = Reflect.ownKeys(value);
	if (keys.length > length + 1) return undefined;
	return Array.from({ length }, (_, index) => dataValue(value, String(index)));
}

/** `Array.isArray` throws for a revoked proxy, which is no array either. */
function arrayValue(value: unknown): boolean {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
}

/** A name the typed format introduces. Unlike a role or a resource type it has no dot. */
export function segment(name: string): boolean {
	return policyName(name) && !name.includes(".");
}

/** What tells which compiler a document is for. */
function headerOf(value: Plain): ReadonlyMap<string, unknown> {
	return new Map(["format", "version"].map((key) => [key, dataValue(value, key)]));
}

/**
 * Reads a caller's document, through property descriptors, so no getter runs. A reader that meets
 * something malformed records it and goes on, and leaves `undefined` in its place, never the
 * caller's value, so nothing the caller owns reaches a later phase. Nothing inside a
 * malformed value is read, with one exception: a malformed part of the schema is a fault of a later
 * phase than a limit or a cycle inside it, so its known keys are read all the same.
 */
class Reader {
	readonly #findings: Findings;
	readonly #open = new Set<unknown>();
	#nodes = 1;

	constructor(findings: Findings) {
		this.#findings = findings;
	}

	#fail<T>(code: TypedDiagnosticCode, at: Path): T {
		this.#findings.add(code, at);
		return undefined as T;
	}

	/** Refuse a well-formed construct the compiler recognizes but cannot run. */
	#recognized(construct: string, at: Path): void {
		if (!IMPLEMENTED.has(construct)) this.#findings.add("UNIMPLEMENTED_CONSTRUCT", at);
	}

	/** Report a container with the wrong keys, and whether to leave the others unread. */
	#unreadable(fault: Fault, at: Path): boolean {
		this.#findings.add(fault, at);
		return fault === "INVALID_SHAPE";
	}

	/** Open one container and read its content while it is marked open, to recognize a cycle. */
	#enter<C extends object, T>(
		value: unknown,
		at: Path,
		fault: Fault,
		own: () => C | "limit" | undefined,
		read: (content: C) => T,
	): T {
		// The budget is spent and reported. Nothing further is opened.
		if (this.#nodes > POLICY_SNAPSHOT.nodes) return undefined as T;
		if (this.#open.has(value)) return this.#fail("CYCLIC_REFERENCE", at);
		let content: C | "limit" | undefined;
		try {
			content = own();
		} catch {
			// Only a proxy can throw here.
			content = undefined;
		}
		if (content === undefined) return this.#fail(fault, at);
		if (content === "limit" || at.length > POLICY_SNAPSHOT.depth)
			return this.#fail("LIMIT_EXCEEDED", at);
		if (FOREIGN in content && this.#unreadable(fault, at)) return undefined as T;
		this.#nodes += Object.keys(content).length;
		if (this.#nodes > POLICY_SNAPSHOT.nodes) return this.#fail("LIMIT_EXCEEDED", at);
		this.#open.add(value);
		const result = read(content);
		this.#open.delete(value);
		return result;
	}

	#record<T>(value: unknown, at: Path, fault: Fault, most: number, read: (own: Plain) => T): T {
		const own = () => (plain(value) ? ownFields(value, most) : undefined);
		return this.#enter(value, at, fault, own, read);
	}

	#list<T>(
		value: unknown,
		at: Path,
		fault: Fault,
		most: number,
		read: (item: unknown, at: Path) => T,
	): readonly T[] {
		return this.#enter(
			value,
			at,
			fault,
			() => ownItems(value, most),
			(items) => Object.freeze(items.map((item, index) => read(item, [...at, index]))),
		);
	}

	/** Whether a record has every `required` key, any `optional` one, and nothing else. */
	#keys(
		own: Plain,
		at: Path,
		fault: Fault,
		required: readonly string[],
		optional: readonly string[],
		hints?: ReadonlyMap<string, string>,
	): boolean {
		const extra = Object.keys(own).filter(
			(key) => !required.includes(key) && !optional.includes(key),
		);
		for (const key of extra) this.#findings.add(fault, [...at, key], undefined, hints?.get(key));
		if (extra.length > 0) return false;
		const complete = required.every((key) => Object.hasOwn(own, key));
		if (!complete) this.#findings.add(fault, at);
		return complete;
	}

	#shape<T>(
		value: unknown,
		at: Path,
		required: readonly string[],
		optional: readonly string[],
		read: (own: Plain) => T,
		hints?: ReadonlyMap<string, string>,
	): T {
		return this.#record(value, at, "INVALID_SHAPE", POLICY_SNAPSHOT.keys, (own) =>
			this.#keys(own, at, "INVALID_SHAPE", required, optional, hints)
				? read(own)
				: (undefined as T),
		);
	}

	/** A record in the schema. `part` reads one key, or gives `unread` where it is missing. */
	#declared<T>(
		value: unknown,
		at: Path,
		fault: Fault,
		required: readonly string[],
		optional: readonly string[],
		read: (part: <P>(key: string, unread: P, read: (item: unknown, at: Path) => P) => P) => T,
	): T | undefined {
		return this.#record(value, at, fault, POLICY_SNAPSHOT.keys, (own) => {
			if (!this.#keys(own, at, fault, required, optional) && fault === "INVALID_SHAPE")
				return undefined;
			return read((key, unread, item) =>
				Object.hasOwn(own, key) ? item(own[key], [...at, key]) : unread,
			);
		});
	}

	/** A record whose keys are the document's own names, every entry read the same way. */
	#map<T>(
		value: unknown,
		at: Path,
		fault: Fault,
		most: number,
		read: (item: unknown, at: Path) => T,
	): Readonly<Record<string, T>> {
		return this.#record(value, at, fault, most, (own) => {
			const result: Record<string, T> = Object.create(null);
			for (const [key, item] of Object.entries(own)) result[key] = read(item, [...at, key]);
			return Object.freeze(result);
		});
	}

	#text(value: unknown, at: Path): string {
		if (typeof value !== "string") return this.#fail("INVALID_SHAPE", at);
		return value.length > MAX.string ? this.#fail("LIMIT_EXCEEDED", at) : value;
	}

	/** Text that must satisfy `accept`, such as a safe name. */
	#name(value: unknown, at: Path, accept: (name: string) => boolean): string {
		const name = this.#text(value, at);
		return name === undefined || accept(name) ? name : this.#fail("INVALID_NAME", at);
	}

	#flag(value: unknown, at: Path, fault: Fault): boolean {
		return typeof value === "boolean" ? value : this.#fail(fault, at);
	}

	/** A list of texts, by default all different. */
	#texts(value: unknown, at: Path, least: number, most: number, distinct = true) {
		const seen = new Set<unknown>();
		const items = this.#list(value, at, "INVALID_SHAPE", most, (item, itemAt) => {
			if (distinct && seen.has(item)) return this.#fail<string>("INVALID_SHAPE", itemAt);
			seen.add(item);
			return this.#text(item, itemAt);
		});
		return items?.length < least ? this.#fail<typeof items>("INVALID_SHAPE", at) : items;
	}

	#type(value: unknown, at: Path, fault: Fault): TypeTag {
		// Only the schema's types stand alone. Any other is part of a construct reported as a whole.
		if (SCALARS.includes(value as Scalar)) {
			if (fault === "INVALID_SCHEMA") this.#recognized(value as Scalar, at);
			return value as Scalar;
		}
		const type = this.#record(value, at, fault, POLICY_SNAPSHOT.keys, (own) => {
			const known = ["array", "record"].filter((form) => Object.hasOwn(own, form));
			const exact = known.length === 1 && Object.keys(own).length === 1;
			if (!exact && this.#unreadable(fault, at)) return undefined;
			const [type] = known.map((form): TypeTag =>
				form === "record"
					? Object.freeze({ record: this.#declarations(own.record, [...at, form], fault) })
					: Object.freeze({ array: this.#type(own.array, [...at, form], fault) }),
			);
			return exact ? type : undefined;
		});
		return type ?? UNREAD_TYPE;
	}

	#declarations(value: unknown, at: Path, fault: Fault = "INVALID_SCHEMA"): Declarations {
		const declarations = this.#map(value, at, fault, MAX.keys, (item, itemAt): Declaration => {
			if (!segment(itemAt.at(-1) as string)) this.#fail("INVALID_NAME", itemAt);
			const keys = ["type", "required", "nullable"];
			const declaration = this.#declared(item, itemAt, fault, keys, [], (part) =>
				Object.freeze({
					type: part("type", UNREAD_TYPE, (type, typeAt) => this.#type(type, typeAt, fault)),
					required: part("required", true, (flag, flagAt) => this.#flag(flag, flagAt, fault)),
					nullable: part("nullable", false, (flag, flagAt) => this.#flag(flag, flagAt, fault)),
				}),
			);
			return declaration ?? UNREAD_DECLARATION;
		});
		return declarations ?? UNREAD;
	}

	#overlay(value: unknown, at: Path): Overlay {
		const keys = ["subject", "context", "resource"];
		const overlay = this.#declared(value, at, "INVALID_SCHEMA", keys, [], (part) => {
			const under = (key: string) =>
				part(key, UNREAD, (item, itemAt) => this.#declarations(item, itemAt));
			return Object.freeze({
				subject: under("subject"),
				context: under("context"),
				resource: under("resource"),
			});
		});
		return overlay ?? Object.freeze({ subject: UNREAD, context: UNREAD, resource: UNREAD });
	}

	#schema(value: unknown, at: Path): Schema {
		const fault = "INVALID_SCHEMA";
		const declarations = (item: unknown, itemAt: Path) => this.#declarations(item, itemAt);
		const keys = ["subject", "context", "resources"];
		const schema = this.#declared(value, at, fault, keys, ["actions"], (part): Schema => {
			const resources = part("resources", UNREAD, (item, itemAt) =>
				this.#map(item, itemAt, fault, MAX.resourceDefinitions, declarations),
			);
			// The one map whose keys are permissions, so they contain a colon.
			const actions = part("actions", undefined, (item, itemAt) => ({
				actions:
					this.#map(item, itemAt, fault, MAX.totalRules, (overlay, overlayAt) =>
						this.#overlay(overlay, overlayAt),
					) ?? UNREAD,
			}));
			return Object.freeze({
				subject: part("subject", UNREAD, declarations),
				context: part("context", UNREAD, declarations),
				resources: resources ?? UNREAD,
				...actions,
			});
		});
		return schema ?? Object.freeze({ subject: UNREAD, context: UNREAD, resources: UNREAD });
	}

	/** Data under Core's runtime limits, kept opaque: nothing inside it is an expression. */
	#literal(value: unknown, at: Path, budget = { nodes: 0 }, depth = 0): void {
		const over = ++budget.nodes - RUNTIME_SNAPSHOT.nodes;
		// Only the first node beyond the budget is reported.
		if (over > 1) return;
		if (over === 1 || depth > RUNTIME_SNAPSHOT.depth) return this.#fail("LIMIT_EXCEEDED", at);
		if (value === null || typeof value === "boolean" || Number.isFinite(value)) return;
		if (typeof value === "string") return void this.#text(value, at);
		const item = (child: unknown, childAt: Path) =>
			this.#literal(child, childAt, budget, depth + 1);
		if (arrayValue(value))
			return void this.#list(value, at, "INVALID_SHAPE", RUNTIME_SNAPSHOT.array, item);
		this.#map(value, at, "INVALID_SHAPE", RUNTIME_SNAPSHOT.keys, (child, childAt) => {
			if (!policyName(childAt.at(-1))) this.#fail("INVALID_NAME", childAt);
			item(child, childAt);
		});
	}

	/**
	 * One expression node, recognized by exactly its own keys. Returns the construct it is, and the
	 * path when it is a fact. Inside a construct that is not implemented only the structure is
	 * checked: what its names refer to and what types it combines is for that construct to define.
	 */
	#expression(value: unknown, at: Path): { readonly form: string; readonly fact?: string } {
		return this.#record(value, at, "INVALID_SHAPE", POLICY_SNAPSHOT.keys, (own) => {
			const name = (key: string) => this.#name(own[key], [...at, key], segment);
			const child = (key: string) => this.#expression(own[key], [...at, key]);
			switch (Object.keys(own).join()) {
				case "fact":
					return { form: "fact", fact: this.#name(own.fact, [...at, "fact"], factPath) };
				case "lit,type":
					this.#literal(own.lit, [...at, "lit"]);
					this.#type(own.type, [...at, "type"], "INVALID_SHAPE");
					return { form: "lit" };
				case "var":
					name("var");
					return { form: "var" };
				case "args,call":
					name("call");
					this.#args(own.args, [...at, "args"], 0, MAX.array);
					return { form: "call" };
				case "body,let,value":
					name("let");
					child("value");
					child("body");
					return { form: "let" };
				case "from,get":
					name("get");
					child("from");
					return { form: "get" };
				case "args,op": {
					const { op } = own;
					const bounds = typeof op === "string" ? OPERATORS.get(op) : undefined;
					if (bounds === undefined) break;
					this.#args(own.args, [...at, "args"], ...bounds, op === "addMonths");
					return { form: op as string };
				}
				case "as,body,items,op":
					if (!BINDERS.includes(own.op as string)) break;
					name("as");
					child("items");
					child("body");
					return { form: own.op as string };
			}
			return this.#fail("INVALID_SHAPE", at);
		});
	}

	/**
	 * An operator's or a call's arguments. The third of `addMonths` says what to do past the end of a
	 * month. A later stage decides whether that word is written bare, so both spellings pass here.
	 */
	#args(value: unknown, at: Path, least: number, most: number, months = false): void {
		const args = this.#list(value, at, "INVALID_SHAPE", MAX.conditionNodes, (item, itemAt) => {
			const mode = months && itemAt.at(-1) === 2 && (item === "reject" || item === "constrain");
			return mode || this.#expression(item, itemAt);
		});
		if (args?.length < least || args?.length > most) this.#fail("INVALID_SHAPE", at);
	}

	#definition(value: unknown, at: Path): void {
		if (!segment(at.at(-1) as string)) this.#fail("INVALID_NAME", at);
		this.#shape(value, at, ["params", "result", "body"], [], (own) => {
			this.#list(own.params, [...at, "params"], "INVALID_SHAPE", MAX.array, (item, itemAt) =>
				this.#shape(item, itemAt, ["name", "type"], [], (param) => {
					this.#name(param.name, [...itemAt, "name"], segment);
					this.#type(param.type, [...itemAt, "type"], "INVALID_SHAPE");
				}),
			);
			this.#type(own.result, [...at, "result"], "INVALID_SHAPE");
			this.#expression(own.body, [...at, "body"]);
		});
	}

	#permissionSet(value: unknown, at: Path): readonly string[] {
		if (!segment(at.at(-1) as string)) this.#fail("INVALID_NAME", at);
		return this.#texts(value, at, 1, MAX_SET);
	}

	#resource(value: unknown, at: Path): ResourceEntry {
		return this.#shape(value, at, ["actions"], ["parent", "recursive"], (own) => {
			if (Object.hasOwn(own, "recursive") && own.recursive !== true)
				this.#fail("INVALID_SHAPE", [...at, "recursive"]);
			return Object.freeze({
				actions: this.#texts(own.actions, [...at, "actions"], 1, MAX.array),
				...(Object.hasOwn(own, "parent") && { parent: this.#text(own.parent, [...at, "parent"]) }),
				...(Object.hasOwn(own, "recursive") && { recursive: true as const }),
			});
		});
	}

	#rule(value: unknown, at: Path): RuleEntry {
		return this.#shape(
			value,
			at,
			["effect", "permission"],
			["fields", "when", "output"],
			(own) => {
				const { effect } = own;
				const permissionAt = [...at, "permission"];
				const permission =
					typeof own.permission === "string"
						? this.#text(own.permission, permissionAt)
						: this.#shape(own.permission, permissionAt, ["set"], [], (set) => ({
								set: this.#text(set.set, [...permissionAt, "set"]),
							}));
				const when = Object.hasOwn(own, "when")
					? this.#expression(own.when, [...at, "when"])
					: undefined;
				if (when !== undefined) this.#recognized(when.form, [...at, "when"]);
				if (Object.hasOwn(own, "output")) this.#output(own.output, [...at, "output"]);
				return Object.freeze({
					effect:
						effect === "allow" || effect === "deny"
							? effect
							: this.#fail<RuleEntry["effect"]>("INVALID_SHAPE", [...at, "effect"]),
					permission,
					// Like Core, a field may be listed twice.
					fields: Object.hasOwn(own, "fields")
						? this.#texts(own.fields, [...at, "fields"], 1, MAX.fields, false)
						: null,
					conditional: Object.hasOwn(own, "when"),
					when: when?.fact ?? null,
				});
			},
			RULE_HINTS,
		);
	}

	#output(value: unknown, at: Path): void {
		this.#shape(value, at, ["labels", "obligations"], [], (own) => {
			this.#texts(own.labels, [...at, "labels"], 0, MAX.array);
			this.#texts(own.obligations, [...at, "obligations"], 0, MAX.array);
		});
		this.#recognized("output", at);
	}

	#role(value: unknown, at: Path): RoleEntry {
		return this.#shape(value, at, ["scope", "rules"], ["inherits"], (own) =>
			Object.freeze({
				scope: this.#text(own.scope, [...at, "scope"]),
				inherits: Object.hasOwn(own, "inherits")
					? this.#texts(own.inherits, [...at, "inherits"], 0, MAX.roleDefinitions)
					: Object.freeze([]),
				rules: this.#list(own.rules, [...at, "rules"], "INVALID_SHAPE", MAX.rules, (item, itemAt) =>
					this.#rule(item, itemAt),
				),
			}),
		);
	}

	document(value: unknown): TypedDocument | undefined {
		let header: ReadonlyMap<string, unknown> | undefined;
		try {
			header = plain(value) ? headerOf(value) : undefined;
		} catch {
			// Only a proxy can throw here. A header that could not be read is not taken for a valid one.
		}
		if (header === undefined) return this.#fail("INVALID_SHAPE", []);
		// Before anything else, even the number of keys.
		if (header.get("format") !== "rolebook-policy" || header.get("version") !== 2)
			return this.#fail("INVALID_VERSION", []);
		const fields = () => ownFields(value as Plain, POLICY_SNAPSHOT.keys, header);
		return this.#enter(value, [], "INVALID_SHAPE", fields, (own) => {
			const required = ["format", "version", "schema", "definitions", "resources", "roles"];
			if (!this.#keys(own, [], "INVALID_SHAPE", required, ["permissionSets"])) return undefined;
			const top = <T>(key: string, most: number, read: (item: unknown, at: Path) => T) =>
				this.#map(own[key], [key], "INVALID_SHAPE", most, read);
			const definitions = top("definitions", MAX_DEFINITIONS, (item, at) =>
				this.#definition(item, at),
			);
			const permissionSets = Object.hasOwn(own, "permissionSets")
				? top("permissionSets", MAX_DEFINITIONS, (item, at) => this.#permissionSet(item, at))
				: Object.freeze(Object.create(null) as Record<string, readonly string[]>);
			const resources = top("resources", MAX.resourceDefinitions, (item, at) =>
				this.#resource(item, at),
			);
			const roles = top("roles", MAX.roleDefinitions, (item, at) => this.#role(item, at));
			for (const [key, map] of Object.entries({ definitions, permissionSets }))
				if (nonEmpty(map)) this.#recognized(key, [key]);
			for (const [key, map] of Object.entries({ resources, roles }))
				if (map !== undefined && !nonEmpty(map)) this.#fail("INVALID_SHAPE", [key]);
			const schema = this.#schema(own.schema, ["schema"]);
			return Object.freeze({ schema, permissionSets, resources, roles });
		});
	}
}

function nonEmpty(map: object | undefined): boolean {
	return map !== undefined && Object.keys(map).length > 0;
}

/**
 * Capture a document, or `undefined` when nothing in it could be read. Whatever is wrong is recorded
 * and does not stop the later checks. Unless `findings.malformed`, only the schema has parts missing,
 * and `UNREAD` stands in their place.
 */
export function captureDocument(value: unknown, findings: Findings): TypedDocument | undefined {
	return new Reader(findings).document(value);
}
