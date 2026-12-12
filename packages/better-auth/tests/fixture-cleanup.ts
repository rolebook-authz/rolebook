/**
 * Test-fixture teardown that never hides a failure. Every cleanup step is attempted even when an
 * earlier one fails; a test that failed rethrows its own error with the cleanup failures attached
 * (`cleanupFailures`), and a test that passed fails with the cleanup failures.
 */

export type FixtureOutcome<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: unknown };

/** Run the test body and keep its result or its error, without throwing. */
export async function captureOutcome<T>(run: () => Promise<T>): Promise<FixtureOutcome<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		return { ok: false, error };
	}
}

/** Attempt every step in order, collecting each failure into `failures`. */
export async function attemptAll(
	steps: Iterable<() => unknown>,
	failures: unknown[],
): Promise<void> {
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			failures.push(error);
		}
	}
}

/** Return the test's value, or rethrow its own error, or fail on the cleanup failures alone. */
export function settleOutcome<T>(
	label: string,
	outcome: FixtureOutcome<T>,
	failures: readonly unknown[],
): T {
	if (!outcome.ok) {
		if (failures.length > 0 && typeof outcome.error === "object" && outcome.error !== null) {
			try {
				Object.assign(outcome.error, {
					cleanupFailures: new AggregateError(failures, `${label}: cleanup also failed`),
				});
			} catch {
				// A frozen error keeps its own message; the original still wins.
			}
		}
		throw outcome.error;
	}
	if (failures.length > 0) throw new AggregateError(failures, `${label}: cleanup failed`);
	return outcome.value;
}
