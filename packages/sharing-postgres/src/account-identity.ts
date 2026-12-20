import type { TenantContext, TenantIdentityAdapter } from "@rolebook/sharing";
import { captureStackDescriptor } from "@rolebook/sharing/internal/transaction-runtime";
import { createPostgresLocalIdentityAdapter } from "./local-identity-adapter.js";
import {
	createPostgresLocalIdentityLifecycle,
	validLocalIdentityId,
} from "./local-identity-lifecycle.js";
import { captureOwnData, isCheckedPgExecutor } from "./pg-executor.js";
import { quoteIdentifier, type QualifiedIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor } from "./sql.js";
import type { PostgresSharingStackOptions } from "./stack.js";

type AccountIdentity = PostgresSharingStackOptions["identity"];
const accounts = new WeakMap<
	object,
	{
		readonly executor: ParameterizedSqlExecutor;
		readonly identity: AccountIdentity;
		readonly table: string;
	}
>();

/** Internal. Never combine one account directory with another database or another set of fences. */
export function assertAccountStack(
	identity: AccountIdentity,
	source: TenantIdentityAdapter,
	executor: ParameterizedSqlExecutor,
) {
	const registered = accounts.get(source);
	if (registered && (identity !== registered.identity || executor !== registered.executor))
		throw new TypeError("Use the original account identity and executor together");
}

export function accountTableFor(source: object | undefined): string | undefined {
	return source && accounts.get(source)?.table;
}

/**
 * Wire an application's own account table to a Sharing stack. The namespace identifies one
 * app and sign-in deployment. The verified user ID stays opaque and is never a tenant selector.
 */
export function createPostgresAccountIdentity(options: {
	readonly executor: ParameterizedSqlExecutor;
	readonly table: QualifiedIdentifier;
	readonly namespace: string;
	readonly provider: "clerk" | "better-auth";
}): Readonly<{
	tenantId: string;
	identity: PostgresSharingStackOptions["identity"];
	lifecycle: ReturnType<typeof createPostgresLocalIdentityLifecycle>;
	projection: ReturnType<typeof createPostgresLocalIdentityAdapter>["projection"];
	contextForUser(userId: unknown): TenantContext | undefined;
}> {
	const config = captureOwnData(options, ["executor", "table", "namespace", "provider"]);
	if (!config) throw new TypeError("Expected individual account options");
	const { namespace, provider } = config;
	const executor = config.executor as ParameterizedSqlExecutor;
	if (!isCheckedPgExecutor(executor))
		throw new TypeError("Individual accounts require createPgExecutor");
	if (provider !== "clerk" && provider !== "better-auth")
		throw new TypeError("Invalid account provider");
	if (typeof namespace !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(namespace))
		throw new TypeError("Invalid account namespace");
	const tenantId = `account:${provider}:${namespace}`;
	const table = captureStackDescriptor(config.table as QualifiedIdentifier);
	const local = createPostgresLocalIdentityAdapter({ executor, table, tenantId });
	const lifecycle = createPostgresLocalIdentityLifecycle({ table, tenantId });
	const identity: AccountIdentity = Object.freeze({
		source: local.source,
		fences: local.projection,
		pageResolver: local.projection.identity,
	});
	accounts.set(local.source, { executor, identity, table: quoteIdentifier(table) });
	return Object.freeze({
		tenantId,
		identity,
		lifecycle,
		projection: local.projection,
		/** A trusted server session must have verified this exact ID. This does not provision anyone. */
		contextForUser(userId: unknown): TenantContext | undefined {
			if (!validLocalIdentityId(userId) || userId.trim() !== userId || /\p{Cc}/u.test(userId))
				return undefined;
			return Object.freeze({ tenantId, actor: Object.freeze({ type: "user", id: userId }) });
		},
	});
}
