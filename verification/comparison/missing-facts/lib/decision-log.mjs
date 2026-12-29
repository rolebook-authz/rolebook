/**
 * The evaluation errors of each request, from the decision log. Without exactly one entry for each
 * expected request, a missing error could not be told from a missing entry, so that is refused.
 */
export function evaluationErrorsOf(log, expected) {
	const errors = new Map();
	for (const { requestId, evaluationErrors = [] } of log.flatMap(
		({ checkResources }) => checkResources?.outputs ?? [],
	)) {
		if (!expected.has(requestId)) throw new Error(`unexpected decision log entry ${requestId}`);
		if (errors.has(requestId)) throw new Error(`duplicate decision log entry ${requestId}`);
		errors.set(
			requestId,
			evaluationErrors.map(({ celError }) => `${celError.expression}: ${celError.message}`),
		);
	}
	const missing = [...expected].filter((id) => !errors.has(id));
	if (missing.length > 0) throw new Error(`no decision log entry for ${missing.join(", ")}`);
	return errors;
}
