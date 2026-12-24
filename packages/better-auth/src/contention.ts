/**
 * Whether `error` says another writer won and this attempt was rolled back: on PostgreSQL a
 * serialization failure or a deadlock, on the error or its causes; on SQLite a busy
 * `BEGIN IMMEDIATE`. A COMMIT whose outcome is unknown is never contention.
 */
export function contended(dialect: "postgres" | "sqlite", error: unknown): boolean {
	if (dialect === "sqlite") {
		if (typeof error !== "object" || error === null) return false;
		const { code, errno } = error as { readonly code?: unknown; readonly errno?: unknown };
		if (typeof code === "string") return /^SQLITE_BUSY(_[A-Z]+)?$/.test(code);
		const n = typeof errno === "number" ? errno : code;
		return typeof n === "number" && (n & 0xff) === 5;
	}
	const seen = new Set<unknown>();
	let current = error;
	for (let depth = 0; depth <= 8; depth++) {
		if (typeof current !== "object" || current === null || seen.has(current)) return false;
		seen.add(current);
		const { code } = current as { readonly code?: unknown };
		if (code === "COMMIT_OUTCOME_UNKNOWN") return false;
		if (code === "40001" || code === "40P01") return true;
		current = (current as { readonly cause?: unknown }).cause;
	}
	return false;
}
