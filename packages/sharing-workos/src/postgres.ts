import {
	createPostgresLocalIdentityProjection,
	withSerializableRetry,
	quoteIdentifier,
	type ParameterizedSqlExecutor,
} from "@rolebook/sharing-postgres";
import {
	createProjectionKit,
	type ProjectionKit,
	type ProjectionOptions,
} from "@rolebook/sharing/internal/identity-sync";

/** Transactional fences cover committed local state. Provider revocation latency equals webhook/reconciliation lag. */
export function createWorkOSPostgresIdentityProjectionKit(
	options: ProjectionOptions & {
		readonly executor: ParameterizedSqlExecutor;
		readonly schema?: string;
	},
): ProjectionKit<ReturnType<typeof createPostgresLocalIdentityProjection>> {
	const { executor } = options;
	return createProjectionKit(
		{
			...options,
			provider: "workos",
			dialect: "postgres",
			schema: options.schema ?? "public",
			quoteIdentifier,
			transaction: (run) => withSerializableRetry(executor, run),
			createProjection: createPostgresLocalIdentityProjection,
		},
		executor,
	);
}
