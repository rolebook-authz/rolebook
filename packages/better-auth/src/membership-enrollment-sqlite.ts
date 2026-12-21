import { rolebookOwned, unplannedIncomingSqlite } from "./membership-catalog-inventory.js";
import { baseline, fail, refuse, type EnrollmentPlan } from "./membership-enrollment-plan.js";
import { enrollmentRows } from "./membership-enrollment-rows.js";
import { projectionsFit, scanSource, type Encoding } from "./membership-enrollment-source.js";
import type { MembershipEnrollment } from "./membership-enrollment.js";
import { integer, type InspectionQuery } from "./membership-inspection-sqlite-metadata.js";

async function boundary(q: InspectionQuery): Promise<Encoding | false> {
	const databases = await q("PRAGMA database_list", []);
	const main = databases.filter((d) => d.name === "main");
	if (main.length !== 1 || typeof main[0]?.file !== "string") fail();
	if (!main[0].file || databases.some((d) => d.name !== "main" && d.name !== "temp")) return false;
	for (const [name, value] of [
		["main.journal_mode", "wal"],
		["main.synchronous", 2],
		["foreign_keys", 1],
		["defer_foreign_keys", 0],
		["ignore_check_constraints", 0],
		["query_only", 0],
		["read_uncommitted", 0],
		["writable_schema", 0],
		["busy_timeout", 0],
	] as const) {
		const rows = await q(`PRAGMA ${name}`, []);
		const key = name === "busy_timeout" ? "timeout" : name.replace("main.", "");
		const actual = rows[0]?.[key];
		if (rows.length !== 1 || actual === undefined) fail();
		if (name === "main.synchronous" && integer(actual) === 3) continue;
		if ((typeof value === "number" ? integer(actual) : actual) !== value) return false;
	}
	const rows = await q("PRAGMA main.encoding", []);
	if (rows.length !== 1) fail();
	const encoding = rows[0]?.encoding;
	const tag =
		encoding === "UTF-8"
			? "41"
			: encoding === "UTF-16le"
				? "4100"
				: encoding === "UTF-16be"
					? "0041"
					: false;
	return tag &&
		!(
			await q(
				"SELECT 1 FROM temp.sqlite_schema UNION ALL SELECT 1 FROM main.sqlite_schema WHERE lower(name) GLOB 'rblm_rec_*' LIMIT 1",
				[],
			)
		).length
		? tag
		: false;
}

/** BEGIN IMMEDIATE and the outer commit/rollback belong exclusively to the runtime. */
async function enrollSqlite(
	plan: EnrollmentPlan,
	q: InspectionQuery,
): Promise<MembershipEnrollment> {
	const encoding = await boundary(q);
	if (!encoding) return refuse("boundary_unproven");
	if (!projectionsFit(plan.c, encoding)) return refuse("batch_limit");
	const { anchor, migration, names } = plan;
	const slot = await anchor.inventorySqlite(q);
	if (slot.state === "refused") return refuse("anchor_mismatch");
	const replay = slot.state === "present";
	// The shared fixed validation includes the rolled-back main write probe on an existing layout.
	const layout = await migration.sqlite(q, "validate");
	if (layout.status === "partial") return refuse("ledger_partial");
	if (layout.status === "incompatible") return refuse("ledger_incompatible");
	if (layout.status === "absent") {
		if (replay) return refuse("anchor_mismatch");
		for (const sql of migration.statements) await q(sql, []);
		if ((await migration.sqlite(q, "validate")).status !== "migrated") fail();
	}
	const token = replay ? await anchor.verifySqlite(q) : undefined;
	if (token && "reason" in token) return refuse("anchor_mismatch");
	const observed = await plan.catalog.verifySqlite(
		q,
		token ? [{ schema: "main", name: token.table, oid: null }] : [],
	);
	const reason = baseline(observed, replay);
	if (reason) return refuse(reason);
	// Only Rolebook's own relations may reference Rolebook-owned ones.
	const owned = plan.c.catalog.relations.filter((r) => rolebookOwned(r.role)).map((r) => r.name);
	if (await unplannedIncomingSqlite(q, owned)) return refuse("boundary_unproven");
	if (token && !(await anchor.readSqlite(q, token, names)).anchorMatches)
		return refuse("anchor_mismatch");
	const source = await scanSource(plan.c, q, undefined, encoding);
	if (typeof source === "string") return refuse(source);
	const rows = enrollmentRows(plan, source, undefined, encoding);
	if (!replay) {
		await rows.insert(q);
		await anchor.bindSqlite(q, names);
	}
	const verified = await rows.verify(q);
	if (verified !== true)
		return refuse(verified === "batch_limit" ? verified : "enrollment_mismatch");
	if ((await boundary(q)) !== encoding) fail();
	plan.witness?.(source);
	return Object.freeze({ enrolled: true, status: replay ? "already_enrolled" : "created" });
}

export function sqliteEnrollment(plan: EnrollmentPlan) {
	return (q: InspectionQuery) => enrollSqlite(plan, q);
}
