import { types } from "node:util";
import { requireSource as check } from "./types.js";
export function own(value: object, key: string): unknown {
	check(!types.isProxy(value));
	const d = Object.getOwnPropertyDescriptor(value, key);
	check(
		d?.enumerable && Object.hasOwn(d, "value") && d.value !== undefined && !types.isProxy(d.value),
	);
	return d.value;
}

export function record(value: unknown): asserts value is Record<string, unknown> {
	check(value !== null && typeof value === "object" && !types.isProxy(value));
	const proto = Object.getPrototypeOf(value);
	check(proto === null || proto === Object.prototype);
}

export function fields(value: unknown, ...keys: string[]) {
	record(value);
	for (const key of Reflect.ownKeys(value)) check(typeof key === "string" && keys.includes(key));
}

const unsafe = new Set(["constructor", "prototype", "__proto__"]);
export function coreName(s: string) {
	check(typeof s === "string" && /^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(s) && !unsafe.has(s));
}
export function pointName(s: string) {
	coreName(s);
	check(!s.includes(".") && s.length <= 63);
}
