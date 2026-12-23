/**
 * What a driver could reject with, for the rule that an audit reader passes a rejection on
 * unchanged: values on which reading a property, or anything else, throws, and values that code
 * looking for a retryable error would act on. Internal, like the contract in `audit-reader.ts`.
 *
 * Compare with `===` and carry a caught value in an object: a promise that resolves to one of these
 * reads its `then`, and a matcher that prints one reads all of it.
 */
export function hostileRejections(): readonly (readonly [name: string, rejection: unknown])[] {
	const refuse = (): never => {
		throw new Error("the rejection was inspected");
	};
	const revoked = Proxy.revocable(new Error("driver"), {});
	revoked.revoke();
	const traps = Object.fromEntries(
		Object.getOwnPropertyNames(Reflect).map((trap) => [trap, refuse]),
	);
	return [
		["an ordinary error", new Error("driver")],
		...["code", "cause", "rawCode", "errcode", "extendedCode", "name", "message"].map(
			(property) =>
				[
					`an error whose ${property} throws`,
					Object.defineProperty(new Error("driver"), property, { get: refuse }),
				] as const,
		),
		["a proxy whose every trap throws", new Proxy(new Error("driver"), traps)],
		["a revoked proxy", revoked.proxy],
		["a busy error", Object.assign(new Error("driver"), { code: "SQLITE_BUSY" })],
		["a serialization failure", Object.assign(new Error("driver"), { code: "40001" })],
		["null", null],
		["undefined", undefined],
	];
}

/**
 * What a broken executor could answer for a column that is read as hex, given the hex of the stored
 * value. `Buffer.from(…, "hex")` decodes most of these to that value, or to an empty one.
 */
export function unreadableHex(
	stored: string,
): readonly (readonly [name: string, value: unknown])[] {
	return [
		["bytes that are not UTF-8", "70ff"],
		["other characters after the hex", `${stored}zz_tenant_b`],
		["a line break after the hex", `${stored}\n`],
		["an odd digit after the hex", `${stored}7`],
		["no hex at all", "tenant_a"],
		["a number", 6162],
		["the bytes themselves", Buffer.from(stored, "hex")],
		["an object that prints the hex", { toString: () => stored }],
		["undefined", undefined],
	];
}

/**
 * A row of a broken executor, whose `column` gives `first()` when it is read the first time and
 * throws after that. `reads()` counts, since a reader could catch what a second read throws.
 */
export function readableOnce(
	row: Readonly<Record<string, unknown>>,
	column: string,
	first: () => unknown,
): { readonly row: Record<string, unknown>; reads(): number } {
	let reads = 0;
	return {
		row: Object.defineProperty({ ...row }, column, {
			enumerable: true,
			get() {
				reads += 1;
				if (reads > 1) throw new Error("the value was read again");
				return first();
			},
		}),
		reads: () => reads,
	};
}
