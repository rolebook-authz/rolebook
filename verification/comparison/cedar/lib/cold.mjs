/**
 * One cold start on an injected clock. The engine is built once: its own phase marks time the setup,
 * and the first request runs on that same instance.
 */
export async function coldStart({ load, policy, request, now }) {
	const from = now();
	const create = await load();
	const loaded = now();
	const marks = {};
	const engine = create(policy, (phase) => {
		marks[phase] = now();
	});
	const ready = now();
	const outcome = engine.outcome(engine.fresh(request));
	const answered = now();
	return {
		outcome,
		phases: {
			// Results without this field built the engine twice. See the README.
			engineBuilds: 1,
			loadMs: loaded - from,
			compileMs: marks.compile - loaded,
			schemaMs: marks.schema === undefined ? null : marks.schema - marks.compile,
			firstRequestMs: answered - ready,
			startupMs: answered - from,
		},
	};
}

/** Imports only the engine that is measured. */
export const COLD_LOADERS = {
	"rolebook-ordinary": async () => (await import("./rolebook.mjs")).rolebookEngine(false),
	"cedar-validated": async () => (await import("./cedar.mjs")).cedarEngine(true),
};
