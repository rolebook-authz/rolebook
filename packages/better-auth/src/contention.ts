/** The SQLSTATEs with which PostgreSQL aborts one of two conflicting transactions. */
const ABORTED: ReadonlySet<unknown> = new Set(["40001", "40P01"]);
/** `statement_timeout`, `lock_timeout` and `transaction_timeout`. */
const TIMED_OUT: ReadonlySet<unknown> = new Set(["57014", "55P03", "25P04"]);
/** `transaction_timeout` alone. */
const SESSION_ENDED: ReadonlySet<unknown> = new Set(["25P04"]);
/** Sharing refused its next step because the budget was spent; nothing after that step ran. */
const DEADLINE: ReadonlySet<unknown> = new Set(["MUTATION_DEADLINE_EXCEEDED"]);

/**
 * A server timeout is armed with the whole milliseconds left, and Sharing arms its three a
 * millisecond apart, so one can fire this shortly before the budget reads zero.
 */
const TIMER_SLACK_MS = 10;

/**
 * Whether the error or one of its causes has one of `codes`. A COMMIT whose outcome is unknown
 * never matches, whatever caused it. An error that throws when it is read proves nothing.
 */
function reports(error: unknown, codes: ReadonlySet<unknown>): boolean {
	const seen = new Set<unknown>();
	let current = error;
	try {
		for (let depth = 0; depth <= 8; depth++) {
			if (typeof current !== "object" || current === null || seen.has(current)) return false;
			seen.add(current);
			const { code } = current as { readonly code?: unknown };
			if (code === "COMMIT_OUTCOME_UNKNOWN") return false;
			if (codes.has(code)) return true;
			current = (current as { readonly cause?: unknown }).cause;
		}
	} catch {
		return false;
	}
	return false;
}

/**
 * Whether `error` says another writer won and this attempt was rolled back: on PostgreSQL a
 * serialization failure or a deadlock, on the error or its causes; on SQLite a busy
 * `BEGIN IMMEDIATE`. A COMMIT whose outcome is unknown is never contention.
 */
export function contended(dialect: "postgres" | "sqlite", error: unknown): boolean {
	if (dialect === "sqlite") {
		if (typeof error !== "object" || error === null) return false;
		try {
			const { code, errno } = error as { readonly code?: unknown; readonly errno?: unknown };
			if (typeof code === "string") return /^SQLITE_BUSY(_[A-Z]+)?$/.test(code);
			const n = typeof errno === "number" ? errno : code;
			return typeof n === "number" && (n & 0xff) === 5;
		} catch {
			return false;
		}
	}
	return reports(error, ABORTED);
}

/** Whether `error` is, or was caused by, a PostgreSQL `transaction_timeout`: it ends the session. */
export function sessionTimedOut(error: unknown): boolean {
	return reports(error, SESSION_ENDED);
}

/**
 * Whether `error` says the time budget ended the work: Sharing's own deadline refusal, or a server
 * timeout once `remainingMs` is spent. A timeout with budget left is someone else's limit. The
 * caller must know that nothing was committed.
 */
export function outOfTime(error: unknown, remainingMs: number): boolean {
	return reports(error, DEADLINE) || (!(remainingMs > TIMER_SLACK_MS) && reports(error, TIMED_OUT));
}
