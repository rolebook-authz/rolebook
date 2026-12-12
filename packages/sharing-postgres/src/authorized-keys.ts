import type {
	ActionFor,
	ConsistentPage,
	ResourceSharing,
	ResourceType,
	SharingResourceConfigurations,
	TenantContext,
} from "@rolebook/sharing";
import { runAuthorizedKeyRead } from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { postgresPageQuery } from "./consistent-page.js";
import { DetachedPostgresTransactionError } from "./pg-executor.js";
import type { ParameterizedSqlExecutor, SqlRow, SqlValue } from "./sql.js";
import type { PostgresAdapterContext } from "./statements.js";

/** Counts supplied IDs before deduplication. */
export { MAX_ACCESS_BATCH_SIZE as MAX_AUTHORIZED_KEY_INPUT } from "@rolebook/sharing";

export interface PostgresAuthorizedKeyTransaction extends Pick<ParameterizedSqlExecutor, "query"> {
	readonly context: TenantContext;
	readonly resourceIds: readonly string[];
	readonly evaluatedAt: string;
}

export interface PostgresAuthorizedKeyReader<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	/** Scope trusted server SQL to both context.tenantId and resourceIds, including an empty set. */
	read<TType extends ResourceType<TResources>, TResult>(
		input: {
			readonly context: TenantContext;
			readonly type: TType;
			readonly action: ActionFor<TResources, TType>;
			/** Require the actor's own live membership on the target, alongside full authorization. */
			readonly directMembershipOnly?: boolean;
			/** Check up to MAX_AUTHORIZED_KEY_INPUT (200) IDs. Returns distinct allowed IDs in input order. */
			readonly resourceIds?: readonly string[];
		},
		work: (tx: PostgresAuthorizedKeyTransaction) => Promise<TResult>,
	): Promise<TResult>;
}

// Prevent accidental batches and transaction control. This is not a sandbox for untrusted SQL.
const readStatement = /^\s*(?:SELECT|WITH)\b[^;]*;?\s*$/i;

async function applicationRead<T>(
	db: PostgresAdapterContext,
	page: ConsistentPage,
	resourceIds: readonly string[],
	context: TenantContext,
	work: (tx: PostgresAuthorizedKeyTransaction) => Promise<T>,
): Promise<T> {
	const lease = postgresPageQuery(page, db);
	let active = true;
	let pending = false;
	let failure: { error: unknown } | undefined;

	function assertActive() {
		if (!active || lease.signal.aborted) throw new DetachedPostgresTransactionError();
	}

	async function run<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
		assertActive();
		if (failure) throw failure.error;
		try {
			if (pending) throw new TypeError("Await each authorized key query");
			if (typeof sql !== "string" || !readStatement.test(sql))
				throw new TypeError("Expected one SELECT or WITH statement");
			pending = true;
			const result = await lease.query<TRow>(sql, values);
			assertActive();
			pending = false;
			return result;
		} catch (error) {
			failure ??= { error };
			throw error;
		}
	}

	const handle: PostgresAuthorizedKeyTransaction = Object.freeze({
		context,
		resourceIds,
		evaluatedAt: page.evaluatedAt,
		query<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
			const running = run<TRow>(sql, values);
			// Observe even an abandoned rejection. The lease drains outstanding SQL on abort.
			void running.catch(() => undefined);
			return running;
		},
	});
	try {
		const result = await work(handle);
		if (failure) throw failure.error;
		if (pending) throw new TypeError("Authorized key queries must be awaited");
		return result;
	} finally {
		active = false;
	}
}

/** Run application reads once in the same strict PostgreSQL page that authorized the keys. */
export function createPostgresAuthorizedKeyReader<
	TResources extends SharingResourceConfigurations,
>(options: {
	readonly sharing: ResourceSharing<TResources>;
	readonly adapter: PostgresSharingAdapter;
}): PostgresAuthorizedKeyReader<TResources> {
	const { sharing, adapter } = options;
	const db = getPostgresAdapterAuthority(adapter);
	const reader: PostgresAuthorizedKeyReader<TResources> = {
		async read(input, work) {
			if (typeof work !== "function") throw new TypeError("Expected an authorized key callback");
			return runAuthorizedKeyRead(sharing, adapter, input, (page, ids, captured) =>
				applicationRead(db, page, ids, captured, work),
			);
		},
	};
	return Object.freeze(reader);
}
