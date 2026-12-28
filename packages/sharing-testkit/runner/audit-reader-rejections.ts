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

/**
 * `rows` as a broken executor could hold it: every property gives its value once and throws after
 * that. `reads` lists what was read, in order.
 */
export function arrayReadableOnce<T>(rows: readonly T[]): {
	readonly rows: readonly T[];
	readonly reads: readonly PropertyKey[];
} {
	const reads: PropertyKey[] = [];
	return {
		rows: new Proxy(rows, {
			get(target, key) {
				if (reads.includes(key)) throw new Error("the property was read again");
				reads.push(key);
				return Reflect.get(target, key);
			},
		}),
		reads,
	};
}

/**
 * What a broken executor could fulfill a query with, in place of a result whose `rows` is an array
 * that holds `row` alone.
 */
export function malformedResults(row: object): readonly (readonly [name: string, unknown])[] {
	const refuse = (): never => {
		throw new Error("sentinel");
	};
	const throwingOn = <T extends object>(target: T, property: string): T =>
		new Proxy(target, {
			get: (own, key) => (key === property ? refuse() : Reflect.get(own, key)),
		});
	const revoked = Proxy.revocable([row], {});
	revoked.revoke();
	return [
		["null", null],
		["undefined", undefined],
		["a string", "text"],
		["a number", 1],
		["the array itself", [row]],
		["no rows", { rowCount: 1 }],
		["null rows", { rows: null }],
		["a rows getter that throws", Object.defineProperty({}, "rows", { get: refuse })],
		["a proxy that throws on rows", throwingOn({ rows: [row] }, "rows")],
		["an array-like object", { rows: { length: 1, 0: row } }],
		["an array-like object with a map", { rows: { length: 1, 0: row, map: () => [row] } }],
		["a set", { rows: new Set([row]) }],
		["a revoked array", { rows: revoked.proxy }],
		["an array whose length throws", { rows: throwingOn([row], "length") }],
		["an array whose first row throws", { rows: throwingOn([row], "0") }],
	];
}

/**
 * What a broken executor could answer a query with, so that waiting for it reads a `then` that throws:
 * the result itself without a promise, or a thenable fulfilled with it. A native promise is not here:
 * it rejects with what `then` threw, which nobody can tell from a rejection of the driver.
 */
export function unawaitableAnswers(
	result: object,
): readonly (readonly [name: string, answer: unknown])[] {
	const hostile = new Proxy(result, {
		get(own, key) {
			if (key === "then") throw new Error("sentinel");
			return Reflect.get(own, key);
		},
	});
	return [
		["a result whose then throws", hostile],
		[
			"a thenable fulfilled with it",
			// oxlint-disable-next-line unicorn/no-thenable -- a query object of a driver is one.
			{ then: (fulfill: (value: unknown) => void) => fulfill(hostile) },
		],
	];
}

/**
 * Thenables of a broken executor that settle more than once, or throw when `then` is called. Like
 * `await`, a reader keeps the first settlement: `result`, or a rejection with exactly `error` where
 * that is given. `ignored()` counts how often the `then` of a later fulfillment was read. That `then`
 * rejects, so a reader that waits for it also leaves a rejection nobody handles.
 */
export function unrulyThenables(result: object): readonly {
	readonly name: string;
	readonly answer: unknown;
	readonly error?: Error;
	ignored(): number;
}[] {
	type Settle = (value: unknown) => void;
	const unruly = (
		name: string,
		run: (fulfill: Settle, reject: Settle, late: object) => void,
		error?: Error,
	) => {
		let reads = 0;
		// oxlint-disable-next-line unicorn/no-thenable -- reading it is what the test counts.
		const late = Object.defineProperty({}, "then", {
			get() {
				reads += 1;
				return (_: Settle, reject: Settle) => reject(new Error("the ignored value was awaited"));
			},
		});
		return {
			name,
			// oxlint-disable-next-line unicorn/no-thenable -- a query object of a driver is one.
			answer: { then: (fulfill: Settle, reject: Settle) => run(fulfill, reject, late) },
			...(error ? { error } : {}),
			ignored: () => reads,
		};
	};
	const error = new Error("driver");
	return [
		unruly("fulfills twice", (fulfill, _, late) => {
			fulfill(result);
			fulfill(late);
		}),
		unruly(
			"rejects, then fulfills",
			(fulfill, reject, late) => {
				reject(error);
				fulfill(late);
			},
			error,
		),
		unruly(
			"queues a fulfillment, then throws",
			(fulfill, _, late) => {
				queueMicrotask(() => fulfill(late));
				throw error;
			},
			error,
		),
		unruly(
			"throws",
			() => {
				throw error;
			},
			error,
		),
	];
}

/** The rejections that nobody handled while `body` ran. */
export async function unhandledRejections(body: () => Promise<void>): Promise<readonly unknown[]> {
	const seen: unknown[] = [];
	const note = (reason: unknown) => void seen.push(reason);
	process.on("unhandledRejection", note);
	try {
		await body();
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	} finally {
		process.off("unhandledRejection", note);
	}
	return seen;
}

/**
 * `rows` with each length that no array has. An array proxy may report any of them and still pass
 * `Array.isArray`, and `<` or `==` would turn most of them into 1 or 2. `reads` lists what was read
 * of the array, and `coerced()` counts how often a length was turned into a primitive.
 */
export function malformedLengths<T>(rows: readonly T[]): readonly {
	readonly name: string;
	readonly rows: readonly T[];
	readonly reads: readonly PropertyKey[];
	coerced(): number;
}[] {
	const lengths: readonly (readonly [name: string, make: (count: () => number) => unknown])[] = [
		["0.5", () => 0.5],
		["1.5", () => 1.5],
		["a string", () => "1"],
		["true", () => true],
		["a bigint", () => 1n],
		["a boxed number", () => new Number(1)],
		["an object worth 1", (count) => ({ valueOf: () => count() && 1 })],
		["an object worth 2, then 1", (count) => ({ valueOf: () => (count() === 1 ? 2 : 1) })],
		[
			"a primitive of 2, then 1",
			(count) => ({ [Symbol.toPrimitive]: () => (count() === 1 ? 2 : 1) }),
		],
		["-1", () => -1],
		["NaN", () => Number.NaN],
		["Infinity", () => Number.POSITIVE_INFINITY],
		["one more than an array can have", () => 0x1_0000_0000],
		["undefined", () => undefined],
		["null", () => null],
	];
	return lengths.map(([name, make]) => {
		let coerced = 0;
		const length = make(() => {
			coerced += 1;
			return coerced;
		});
		const reads: PropertyKey[] = [];
		return {
			name,
			rows: new Proxy(rows, {
				get(target, key) {
					reads.push(key);
					return key === "length" ? length : Reflect.get(target, key);
				},
			}),
			reads,
			coerced: () => coerced,
		};
	});
}
