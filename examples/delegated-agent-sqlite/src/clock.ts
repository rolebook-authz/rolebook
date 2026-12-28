import type { Database } from "bun:sqlite";
import type { OwnedDatabase } from "@rolebook/sharing-sqlite/bun";

/** A clock that follows the computer's clock plus the time the demo has skipped. */
export interface DemoClock {
	readonly now: () => number;
	/** Skips ahead without waiting. */
	readonly advance: (milliseconds: number) => void;
	readonly skipped: () => number;
}

export function createDemoClock(): DemoClock {
	let skipped = 0;
	return {
		now: () => Date.now() + skipped,
		advance(milliseconds) {
			skipped += milliseconds;
		},
		skipped: () => skipped,
	};
}

/**
 * Rolebook judges a grant's expiry by SQLite's own clock, read inside the transaction that writes.
 * This connection adds the skipped time to every `'now'` in a statement, so the demo can reach an
 * expiry without sleeping. For demos and tests only: a real application opens the database directly.
 */
export function openWithClock(database: Database, clock: DemoClock): OwnedDatabase {
	return {
		prepare(sql) {
			const skipped = clock.skipped();
			return database.prepare(
				skipped === 0 ? sql : sql.replaceAll("'now'", `'now', '+${skipped / 1000} seconds'`),
			);
		},
		get inTransaction() {
			return database.inTransaction;
		},
		close: () => database.close(),
	};
}
