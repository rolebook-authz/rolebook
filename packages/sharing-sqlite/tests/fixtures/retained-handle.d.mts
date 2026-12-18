import type { BunSqliteStatementLike, OwnedDatabase } from "../../src/bun.js";

export interface RetainedDatabase {
	prepare(sql: string): BunSqliteStatementLike;
	readonly inTransaction: boolean;
	close?(): void;
}

/** FAULT INJECTION ONLY: breaks the one-connection rule on purpose; see retained-handle.mjs. */
export function retainedHandleForFaultInjection(
	database: RetainedDatabase | { prepare(sql: string): unknown; readonly inTransaction: boolean },
	hooks?: {
		prepare?(sql: string): BunSqliteStatementLike | undefined;
		inTransaction?(read: () => unknown): unknown;
	},
): OwnedDatabase;
