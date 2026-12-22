import { types } from "node:util";
import type { Catalog } from "./catalog.js";
import { enforced, localChecks } from "./certificate.js";
import { validText } from "./codecs.js";
import type { Relation } from "./identity.js";
import { rootEndpoints } from "./relationships.js";
import { fields, own, pointName } from "./shape.js";
import { ListError, type QuerySource, requireSource as check } from "./types.js";
import { decodeScalar } from "./wire.js";

// Private experiment. One extra root fact reaches Core as a JavaScript number,
// and only with a declared finite domain the database itself enforces. No
// public descriptor can express it, and the public entry never re-exports it.
export interface Int4NumberFact {
	readonly fact: string;
	readonly value: { readonly name: string; readonly codec: "int4" };
	readonly as: "number";
	readonly values: readonly number[];
}
export interface CapturedInt4Fact extends Int4NumberFact {
	readonly valueSet: ReadonlySet<number>;
}
export interface Int4DomainProof {
	readonly values: readonly number[];
	readonly valueSet: ReadonlySet<number>;
}

export function isSignedInt4Literal(v: unknown): v is number {
	return (
		typeof v === "number" &&
		Number.isInteger(v) &&
		v >= -2147483648 &&
		v <= 2147483647 &&
		!Object.is(v, -0)
	);
}

function domainValues(raw: unknown) {
	check(
		!types.isProxy(raw) &&
			Array.isArray(raw) &&
			Object.getPrototypeOf(raw) === Array.prototype &&
			raw.length >= 1 &&
			raw.length <= 512 &&
			Reflect.ownKeys(raw).length === raw.length + 1,
	);
	let last = -Infinity;
	return Object.freeze(
		Array.from({ length: raw.length }, (_, i) => {
			const value = own(raw, String(i));
			check(isSignedInt4Literal(value) && value > last);
			last = value;
			return value;
		}),
	);
}

// The source is already captured. Take an owned copy synchronously, before
// any checkout, and never let the fact alias another logical or physical input.
export function captureInt4Fact(raw: unknown, source: QuerySource): CapturedInt4Fact {
	try {
		fields(raw, "fact", "value", "as", "values");
		const input = raw as object;
		const fact = own(input, "fact") as string;
		pointName(fact);
		check(fact !== "id" && fact !== "type" && own(input, "as") === "number");
		const column = own(input, "value");
		fields(column, "name", "codec");
		const name = own(column as object, "name");
		check(
			validText(name, 63) &&
				Buffer.byteLength(name) <= 63 &&
				own(column as object, "codec") === "int4",
		);
		const values = domainValues(own(input, "values"));
		const edges = source.relationships ?? [];
		// Core allows 64 attributes, and every relationship supplies one too.
		check(source.facts.length + edges.length <= 63);
		check(![...source.facts, ...edges].some((f) => f.fact === fact));
		const physical = [
			source.tenant.name,
			source.key.name,
			...("jsonb" in source.ancestors
				? [source.ancestors.jsonb]
				: source.ancestors.map((a) => a.id.name)),
			...source.facts.flatMap((f) => [f.value.name, f.present]),
			...source.observable.map((o) => o.column.name),
			...rootEndpoints(source).map((c) => c.name),
		];
		check(!physical.includes(name));
		return Object.freeze({
			fact,
			value: Object.freeze({ name, codec: "int4" as const }),
			as: "number" as const,
			values,
			valueSet: new Set(values),
		});
	} catch {
		throw new ListError("SOURCE_INVALID");
	}
}

function constant(text: string) {
	const quoted = /^'(-[1-9]\d{0,9})'::integer$/.exec(text)?.[1];
	const digits = quoted ?? (/^(?:0|[1-9]\d{0,9})$/.test(text) ? text : undefined);
	const value = Number(digits);
	return isSignedInt4Literal(value) ? value : undefined;
}

// Only consume the server's non-pretty forms. A NULL element, an array
// constant or a widened operand is not a list of int4 constants.
export function matchExactInt4Check(expr: string, quoted: string): Set<number> | undefined {
	const prefix = `(${quoted} = `;
	if (!expr.startsWith(prefix) || !expr.endsWith(")")) return;
	const body = expr.slice(prefix.length, -1);
	const list = body.startsWith("ANY (ARRAY[") && body.endsWith("])");
	const items = list ? body.slice(11, -2).split(", ") : [body];
	if (list && items.length < 2) return;
	const values = new Set<number>();
	for (const item of items) {
		const value = constant(item);
		if (value === undefined || values.has(value)) return;
		values.add(value);
	}
	return values;
}

// Admission maps every failure here to SOURCE_INVALID at registration and to
// SOURCE_CHANGED on reuse. Once pinned, no later equivalent CHECK is credited.
export function proveInt4Domain(
	catalog: Catalog,
	relation: Relation,
	int4Fact: CapturedInt4Fact,
	records: unknown[],
	checkIds: number[],
	pinned: ReadonlySet<number> | undefined,
): Int4DomainProof {
	const { root, children, columns } = relation;
	check(root.kind === "r" && !root.partition && children.length === 0);
	const column = columns.find((c) => c.mapping.name === int4Fact.value.name);
	check(column);
	const { attr, base } = column;
	check(
		attr.type === 23 &&
			base.id === 23 &&
			base.name === "int4" &&
			attr.generated === "" &&
			attr.notNull,
	);
	if (catalog.major === 18) {
		const [required, ...others] = localChecks(catalog, attr, "n");
		check(required && others.length === 0 && (!pinned || pinned.has(required.id)));
		records.push(required);
		checkIds.push(required.id);
	}
	const { values, valueSet } = int4Fact;
	// localChecks is in OID order, so the lowest matching OID is the evidence.
	const proof = localChecks(catalog, attr, "c").find((c) => {
		if (!enforced(catalog, c) || (pinned && !pinned.has(c.id)) || c.expr === null) return false;
		const actual = matchExactInt4Check(c.expr, attr.quoted);
		return actual?.size === valueSet.size && values.every((v) => actual.has(v));
	});
	check(proof);
	records.push(proof);
	checkIds.push(proof.id);
	return Object.freeze({ values, valueSet });
}

export function decodeInt4Number(raw: unknown, major: number): number {
	const wire = decodeScalar("int4", raw, major);
	if (wire === null) throw new ListError("RESOURCE_INVALID");
	return Number(wire);
}

const MAX_POLICY_DEPTH = 54;
const MAX_POLICY_NODES = 32_768;
const MAX_POLICY_ARRAY = 4_096;
const MAX_POLICY_KEYS = 129;
const MAX_POLICY_STRING = 512;

// Take one descriptor-only, deeply frozen policy snapshot preserving -0 so
// Core and the operand guard inspect the exact same immutable graph.
export function snapshotPolicy(
	value: unknown,
	seen = new WeakSet<object>(),
	depth = 0,
	budget = { left: MAX_POLICY_NODES },
): unknown {
	if (depth > MAX_POLICY_DEPTH || --budget.left < 0) throw new ListError("AUTHORITY_INVALID");
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value.length > MAX_POLICY_STRING) throw new ListError("AUTHORITY_INVALID");
		return value;
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new ListError("AUTHORITY_INVALID");
		return value;
	}
	if (typeof value !== "object" || types.isProxy(value) || seen.has(value))
		throw new ListError("AUTHORITY_INVALID");
	seen.add(value);
	try {
		const frozen = Object.isFrozen(value);
		if (Array.isArray(value)) {
			if (
				Object.getPrototypeOf(value) !== Array.prototype ||
				value.length > MAX_POLICY_ARRAY ||
				value.length > budget.left ||
				Reflect.ownKeys(value).length !== value.length + 1
			)
				throw new ListError("AUTHORITY_INVALID");
			let unchanged = frozen;
			const copy = new Array<unknown>(value.length);
			for (let i = 0; i < value.length; i++) {
				const d = Object.getOwnPropertyDescriptor(value, String(i));
				if (!d?.enumerable || !Object.hasOwn(d, "value")) throw new ListError("AUTHORITY_INVALID");
				const next = snapshotPolicy(d.value, seen, depth + 1, budget);
				if (!Object.is(next, d.value)) unchanged = false;
				copy[i] = next;
			}
			return unchanged ? value : Object.freeze(copy);
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) throw new ListError("AUTHORITY_INVALID");
		const keys = Reflect.ownKeys(value);
		if (keys.length > MAX_POLICY_KEYS || keys.length > budget.left)
			throw new ListError("AUTHORITY_INVALID");
		let unchanged = frozen;
		const copy: Record<string, unknown> = Object.create(null);
		for (const key of keys) {
			if (typeof key !== "string") throw new ListError("AUTHORITY_INVALID");
			const d = Object.getOwnPropertyDescriptor(value, key);
			if (!d?.enumerable || !Object.hasOwn(d, "value")) throw new ListError("AUTHORITY_INVALID");
			const next = snapshotPolicy(d.value, seen, depth + 1, budget);
			if (!Object.is(next, d.value)) unchanged = false;
			Object.defineProperty(copy, key, {
				value: next,
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		return unchanged ? value : Object.freeze(copy);
	} finally {
		seen.delete(value);
	}
}
