import {
	createSqliteLocalIdentityProjection,
	withImmediateRetry,
	quoteIdentifier,
	type ParameterizedSqliteExecutor,
} from "@rolebook/sharing-sqlite";
import {
	createProjectionKit,
	type ProjectionKit,
	type ProjectionOptions,
} from "@rolebook/sharing/internal/identity-sync";

/** Transactional fences cover committed local state. Provider revocation latency equals webhook/reconciliation lag. */
export function createWorkOSSqliteIdentityProjectionKit(
	options: ProjectionOptions & { readonly executor: ParameterizedSqliteExecutor },
): ProjectionKit<ReturnType<typeof createSqliteLocalIdentityProjection>> {
	const { executor } = options;
	return createProjectionKit(
		{
			...options,
			provider: "workos",
			dialect: "sqlite",
			schema: "main",
			quoteIdentifier,
			transaction: (run) => withImmediateRetry(executor, run),
			createProjection: createSqliteLocalIdentityProjection,
		},
		executor,
	);
}
