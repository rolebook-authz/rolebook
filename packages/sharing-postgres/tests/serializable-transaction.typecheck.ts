import type {
	InitializePostgresSharingResourceInput,
	ParameterizedSqlExecutor,
	PostgresSharingAdapter,
	SerializablePostgresTransaction,
} from "../src/index.js";

declare const adapter: PostgresSharingAdapter;
declare const input: InitializePostgresSharingResourceInput;
declare const executor: ParameterizedSqlExecutor;
declare const transaction: SerializablePostgresTransaction;

// @ts-expect-error Caller-owned initialization requires an explicit SERIALIZABLE transaction.
void adapter.initializeResourceInTransaction(executor, input);
void adapter.initializeResourceInTransaction(transaction, input);
