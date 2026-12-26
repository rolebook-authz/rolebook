/**
 * Cleanup that never skips a resource and never hides a failure: every step runs even when an
 * earlier one fails, and the first failure stays the primary one.
 */

/** Runs every step in order, each after the previous one settled, and returns what they threw. */
export async function attemptAll(steps: readonly (() => unknown)[]): Promise<readonly unknown[]> {
	const failures: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			failures.push(error);
		}
	}
	return failures;
}

/** The failures behind each error `combineFailures` built, so another layer can extend the list. */
const cleanupFailures = new WeakMap<AggregateError, readonly unknown[]>();

/** The failures of an error built here; any other error, even an `AggregateError`, stays whole. */
function expandFailure(failure: unknown): readonly unknown[] {
	const tracked = failure instanceof AggregateError ? cleanupFailures.get(failure) : undefined;
	return tracked ?? [failure];
}

/**
 * The error to throw for one or more failures, the primary one first. A lone failure is returned
 * unchanged. With more, an `AggregateError` keeps the primary message, has the primary failure as
 * its `cause`, and lists every failure in `errors`. The list stays flat when cleanup layers nest.
 */
export function combineFailures(primary: unknown, ...later: readonly unknown[]): unknown {
	if (later.length === 0) return primary;
	const failures = [...expandFailure(primary), ...later.flatMap(expandFailure)];
	const first = failures[0];
	const message = first instanceof Error ? first.message : String(first);
	const combined = new AggregateError(failures, `${message} (cleanup also failed)`, {
		cause: first,
	});
	cleanupFailures.set(combined, failures);
	return combined;
}

/** Runs every step, then throws if any of them failed. */
export async function closeAll(steps: readonly (() => unknown)[]): Promise<void> {
	const failures = await attemptAll(steps);
	if (failures.length > 0) throw combineFailures(failures[0], ...failures.slice(1));
}
