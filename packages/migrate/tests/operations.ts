/**
 * Runs `work` and returns how many times `target[name]` was called with a receiver and first
 * argument that `matches` accepts. The original method is always restored.
 */
export function countCalls(
	target: object,
	name: string,
	matches: (receiver: unknown, argument: unknown) => boolean,
	work: () => void,
): number {
	const original = Object.getOwnPropertyDescriptor(target, name) as PropertyDescriptor;
	let calls = 0;
	Object.defineProperty(target, name, {
		...original,
		value(this: unknown, ...values: unknown[]) {
			if (matches(this, values[0])) calls++;
			return Reflect.apply(original.value, this, values);
		},
	});
	try {
		work();
	} finally {
		Object.defineProperty(target, name, original);
	}
	return calls;
}
