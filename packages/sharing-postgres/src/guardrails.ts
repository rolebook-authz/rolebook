/**
 * `@rolebook/sharing-postgres/guardrails`: the durable PostgreSQL `ApprovalStore` for `@rolebook/guardrails`.
 *
 * This entry is separate from the package root because its declarations import types from
 * `@rolebook/guardrails`, an optional peer dependency. An application that does not install
 * `@rolebook/guardrails` imports only the root entry, whose declarations never reference it.
 */
export {
	applyPostgresApprovalStoreMigrations,
	createPostgresApprovalStore,
	createPostgresApprovalStoreMigrations,
	type PostgresApprovalStoreOptions,
} from "./approval-store.js";
