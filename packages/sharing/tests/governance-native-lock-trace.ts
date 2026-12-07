/** One real native transaction, including failed/retried attempts. */
export interface LockTrace {
	readonly resource?: string;
	readonly outcome: "commit" | "rollback";
	readonly projection: readonly string[];
	readonly governance: readonly string[];
}

export function nativeLockTrace(
	sqls: readonly string[],
	driver: "postgres" | "sqlite",
	connections: readonly number[] = [],
): LockTrace[] {
	const active = new Map<
		number,
		{ projection: string[]; governance: string[]; resource?: string }
	>();
	const completed: LockTrace[] = [];
	for (let index = 0; index < sqls.length; index++) {
		const sql = (sqls[index] ?? "").replace(/\s+/g, " ").trim().toLowerCase().replace(/;$/, "");
		const connection = connections[index] ?? 0;
		if (/^(begin|start transaction)\b/.test(sql)) {
			if (active.has(connection)) throw new Error("overlapping transactions on one connection");
			active.set(connection, { projection: [], governance: [] });
			continue;
		}
		const attempt = active.get(connection);
		if (!attempt) continue;
		if (/^(commit|end|rollback)\b/.test(sql)) {
			active.delete(connection);
			completed.push({ ...attempt, outcome: sql.startsWith("rollback") ? "rollback" : "commit" });
			continue;
		}
		const relation = /\b(?:from|update|into)\s+([a-z0-9_."]+)/
			.exec(sql)?.[1]
			?.replaceAll('"', "")
			.split(".")
			.pop();
		if (!relation) continue;
		if (sql.startsWith("select 1 as locked")) attempt.resource ??= relation;
		const writing = /^(insert|update|delete)\b/.test(sql);
		const tupleLock = /\bfor (?:no key update|update|key share|share)\b/.test(sql);
		const orderedScan = sql.includes("order by resource_id, subject_type, subject_id");
		// SQLite takes its physical writer lock at BEGIN IMMEDIATE. Its ordered
		// table scans record the logical acquisitions under that writer lock.
		if (relation.endsWith("_rolebook_owner") || relation.endsWith("_rolebook_member")) {
			if (driver === "postgres" ? !tupleLock && !writing : !orderedScan && !writing) continue;
			if (attempt.projection.includes(relation)) continue;
			if (!attempt.resource || !orderedScan || (driver === "postgres" && !tupleLock)) {
				throw new Error(`first table acquisition was not a tenant-wide ordered scan: ${relation}`);
			}
			attempt.projection.push(relation);
		} else if (relation.startsWith("gov_governance_") && !relation.endsWith("_outcome")) {
			if (driver === "postgres" ? !tupleLock && !writing : attempt.projection.length !== 4)
				continue;
			if (!attempt.governance.includes(relation)) attempt.governance.push(relation);
		}
	}
	if (active.size) throw new Error("unclosed transaction in native lock trace");
	if (!completed.length) throw new Error("no completed transactions in native lock trace");
	return completed;
}
