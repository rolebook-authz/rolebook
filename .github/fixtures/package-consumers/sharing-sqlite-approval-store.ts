// `@rolebook/sharing-sqlite/guardrails` with `@rolebook/guardrails` installed: the durable store is
// a guardrails `ApprovalStore` and drives `createApprovals` (skipLibCheck: false).
import { type ApprovalStore, createApprovals, type Guardrails } from "@rolebook/guardrails";
import type { ParameterizedSqliteExecutor } from "@rolebook/sharing-sqlite";
import {
	applySqliteApprovalStoreMigrations,
	createSqliteApprovalStore,
	createSqliteApprovalStoreMigrations,
	type SqliteApprovalStoreOptions,
} from "@rolebook/sharing-sqlite/guardrails";

declare const executor: ParameterizedSqliteExecutor;
declare const guardrails: Guardrails;

const options: SqliteApprovalStoreOptions = { executor, tablePrefix: "app" };
const migrations: readonly { readonly name: string; readonly sql: string }[] =
	createSqliteApprovalStoreMigrations({ tablePrefix: "app" });
void migrations;

export async function approvals() {
	await applySqliteApprovalStoreMigrations(executor, { tablePrefix: "app" });
	const store: ApprovalStore = createSqliteApprovalStore(options);
	return createApprovals({ store, guardrails, tenant: "default" });
}
