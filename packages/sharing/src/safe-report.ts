export function safeReport<Args extends unknown[]>(
	report: ((...args: Args) => void) | undefined,
	...args: Args
): void {
	if (!report) return;
	try {
		void Promise.resolve(report(...args)).catch(() => {});
	} catch {
		// Diagnostics cannot change the decision.
	}
}
