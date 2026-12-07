// `@rolebook/sharing-postgres/guardrails` with `@rolebook/guardrails` installed: the durable store is
// a guardrails `ApprovalStore` and drives `createApprovals` (skipLibCheck: false).
import { type ApprovalStore, createApprovals, type Guardrails } from "@rolebook/guardrails";
import { createPgExecutor, type ParameterizedSqlExecutor } from "@rolebook/sharing-postgres";
import {
	applyPostgresApprovalStoreMigrations,
	createPostgresApprovalStore,
	createPostgresApprovalStoreMigrations,
	type PostgresApprovalStoreOptions,
} from "@rolebook/sharing-postgres/guardrails";

declare const pool: Parameters<typeof createPgExecutor>[0];
declare const guardrails: Guardrails;

const executor: ParameterizedSqlExecutor = createPgExecutor(pool);
const options: PostgresApprovalStoreOptions = { executor, schema: "rolebook" };
const migrations: readonly { readonly name: string; readonly sql: string }[] =
	createPostgresApprovalStoreMigrations({ schema: options.schema });
void migrations;

export async function approvals() {
	await applyPostgresApprovalStoreMigrations(executor, { schema: options.schema });
	const store: ApprovalStore = createPostgresApprovalStore(options);
	return createApprovals({ store, guardrails, tenant: "default" });
}
