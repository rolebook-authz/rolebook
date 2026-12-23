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
