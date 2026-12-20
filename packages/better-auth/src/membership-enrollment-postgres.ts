import {
	inventoryPostgres,
	inventoryScope,
	rolebookOwned,
	unplannedIncomingPostgres,
} from "./membership-catalog-inventory.js";
import type { LedgerTuple } from "./membership-deployment-anchor-plan.js";
import { baseline, fail, refuse, type EnrollmentPlan } from "./membership-enrollment-plan.js";
import { enrollmentRows } from "./membership-enrollment-rows.js";
import { projectionsFit, scanSource } from "./membership-enrollment-source.js";
import type { MembershipEnrollment } from "./membership-enrollment.js";
import {
	distinctLockedOids,
	oidArray,
	PG_LOCK_TIMEOUT,
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	pgErrorCode,
	requireExactLocks,
	requireOid,
} from "./membership-inspection-postgres-identity.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

const seal = {
	schema: "rolebook_membership",
	name: "rblm_deployment_anchor",
	sql: '"rolebook_membership"."rblm_deployment_anchor"',
};
const locks = PG_NON_CATALOG_ACCESS_SHARE_LOCKS;
const fences = locks.replace("AccessShareLock", "ShareRowExclusiveLock");
const creations = locks.replace("AccessShareLock", "AccessExclusiveLock");
const shares = locks.replace("AccessShareLock", "RowShareLock");
const writes = locks.replace("AccessShareLock", "RowExclusiveLock");
const safePath = "SET LOCAL search_path = pg_catalog, pg_temp";
const eq = "OPERATOR(pg_catalog.=)";
type Target = { schema: string; name: string; sql: string; bare?: string | null };

/** Pin the namespace as well as the relation. Re-resolve the consumer's bare names under
 * its original path. This detects drift, it cannot replace the operator's DDL exclusion. */
async function resolve(q: InspectionQuery, targets: readonly Target[]) {
	const rows = await q(
		`SELECT t.i,c.oid::pg_catalog.text AS oid,n.oid::pg_catalog.text AS namespace,
 c.relkind::pg_catalog.text AS kind,pg_catalog.to_regclass(t.q)::pg_catalog.oid::pg_catalog.text AS qualified,
 pg_catalog.to_regclass(t.b)::pg_catalog.oid::pg_catalog.text AS bare
 FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS t(i pg_catalog.int4,s pg_catalog.text,r pg_catalog.text,q pg_catalog.text,b pg_catalog.text)
 LEFT JOIN pg_catalog.pg_namespace n ON n.nspname ${eq} t.s COLLATE pg_catalog."C"
 LEFT JOIN pg_catalog.pg_class c ON c.relnamespace ${eq} n.oid AND c.relname ${eq} t.r COLLATE pg_catalog."C"
 ORDER BY t.i`,
		[
			JSON.stringify(
				targets.map((t, i) => ({ i, s: t.schema, r: t.name, q: t.sql, b: t.bare ?? null })),
			),
		],
	);
	if (rows.length !== targets.length) fail();
	const seen = new Set<string>();
	const result = new Map<string, { oid: string; namespace: string }>();
	for (const [i, t] of targets.entries()) {
		const r = rows[i];
		if (!r || r.i !== i) fail();
		if (r.kind !== "r" || (t.bare && r.bare !== r.oid)) return undefined;
		const oid = requireOid(r.oid);
		if (r.qualified !== oid || seen.has(oid)) fail();
		seen.add(oid);
		result.set(t.sql, { oid, namespace: requireOid(r.namespace) });
	}
	return result;
}

async function restore(q: InspectionQuery, path: string) {
	const rows = await q("SELECT pg_catalog.set_config('search_path',$1,true) AS restored", [path]);
	if (rows.length !== 1 || rows[0]?.restored !== path) fail();
}

async function storage(q: InspectionQuery, base: readonly string[]) {
	const rows = await q(
		`WITH owned AS (
 SELECT c.oid,c.reltoastrelid AS toast FROM pg_catalog.pg_class c WHERE c.oid ${eq} ANY ($1::pg_catalog.oid[]))
 SELECT oid::pg_catalog.text AS oid FROM owned
 UNION ALL SELECT toast::pg_catalog.text FROM owned WHERE toast OPERATOR(pg_catalog.<>) 0::pg_catalog.oid
 UNION ALL SELECT i.indexrelid::pg_catalog.text FROM pg_catalog.pg_index i JOIN owned o ON i.indrelid ${eq} o.oid OR i.indrelid ${eq} o.toast`,
		[oidArray(base)],
	);
	const result = distinctLockedOids(rows);
	for (const id of base) if (!result.has(id)) fail();
	return result;
}

/** The immutable anchor plan accounts for its own creation locks. A freshly created ledger
 * also holds AccessExclusive until commit. Prove that entire separate DDL footprint first,
 * then require it to remain intact on both anchor delta checks. No observed extra is exempt. */
async function bind(
	plan: EnrollmentPlan,
	q: InspectionQuery,
	ids: LedgerTuple,
	reads: string[],
	fenced: string[],
	created: boolean,
) {
	if (!created) return plan.anchor.bindPostgres(q, ids, reads, fenced);
	const footprint = await storage(q, ids);
	requireExactLocks(await q(creations, []), footprint);
	const anchorQuery: InspectionQuery = async (sql, values) => {
		const rows = await q(sql, values);
		if (sql !== creations) return rows;
		const held = distinctLockedOids(rows);
		for (const oid of footprint) if (!held.has(oid)) fail();
		return rows.filter((r) => !footprint.has(r.oid as string));
	};
	await plan.anchor.bindPostgres(anchorQuery, ids, reads, fenced);
}

async function reserved(q: InspectionQuery) {
	return (
		(
			await q(
				`SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname ${eq} 'rolebook_reconciliation'::pg_catalog.name LIMIT 1`,
				[],
			)
		).length !== 0
	);
}

// Only the same driver that finished enrollment may compose its still-held
// locks with arming. This is consumed once, before arming runs another phase.
const fencesForArming = new WeakMap<InspectionQuery, EnrollmentPlan["c"]>();
export function consumeEnrollmentFence(driver: InspectionQuery, c: EnrollmentPlan["c"]) {
	if (fencesForArming.get(driver) !== c) fail();
	fencesForArming.delete(driver);
}
async function attempt(
	plan: EnrollmentPlan,
	q: InspectionQuery,
	taint: () => void,
): Promise<MembershipEnrollment> {
	const { anchor, migration, schema, catalog } = plan;
	await q(PG_LOCK_TIMEOUT, []);
	const inspect = () =>
		q(
			`SELECT pg_catalog.current_setting('search_path') AS path,pg_catalog.pg_is_in_recovery() AS standby,
 (SELECT pg_catalog.count(*)::pg_catalog.int4 FROM pg_catalog.pg_locks WHERE pid ${eq} pg_catalog.pg_backend_pid() AND locktype ${eq} 'advisory'::pg_catalog.text) AS held`,
			[],
		);
	const settings = await inspect();
	const path = settings[0]?.path;
	if (
		settings.length !== 1 ||
		typeof path !== "string" ||
		settings[0]?.standby !== false ||
		settings[0]?.held !== 0
	) {
		taint();
		fail();
	}
	await q(
		"SELECT pg_catalog.pg_advisory_xact_lock(1380076365::pg_catalog.int4, 1::pg_catalog.int4)",
		[],
	);
	for (const key of migration.compose.advisoryKeys)
		await q("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8)", [key]);
	const acquired = await inspect();
	if (
		acquired.length !== 1 ||
		acquired[0]?.held !== migration.compose.advisoryKeys.length + 1 ||
		acquired[0].path !== path ||
		acquired[0].standby !== false
	) {
		taint();
		fail();
	}
	if (!projectionsFit(plan.c, "41")) return refuse("batch_limit");
	if (await reserved(q)) return refuse("boundary_unproven");
	// An empty ledger schema and a vacant anchor have no table OID yet.
	const namespaces = await q(
		`SELECT nspname::pg_catalog.text AS name,oid::pg_catalog.text AS oid FROM pg_catalog.pg_namespace WHERE nspname ${eq} $1::pg_catalog.name OR nspname ${eq} $2::pg_catalog.name`,
		[seal.schema, plan.c.ledger.schema as string],
	);
	const slot = await anchor.inventoryPostgres(q);
	if (slot.state === "refused")
		return refuse(
			slot.refusal.reason === "privilege_missing" ? "privilege_missing" : "anchor_mismatch",
		);
	const replay = slot.state === "present";
	await q(safePath, []);
	const layout = await migration.compose.inspectPostgres(q, "inventory");
	await restore(q, path);
	if (layout.status === "partial") return refuse("ledger_partial");
	if (layout.status === "incompatible") return refuse("ledger_incompatible");
	const created = layout.status === "absent";
	if (created && replay) return refuse("anchor_mismatch");
	// Built-in kits: Better Auth names its user table bare, through this same search_path.
	const writers = schema.writerTargets.map((t) =>
		plan.bareUser && t.role === "user" ? { ...t, bare: quote(t.name) } : t,
	);
	const targets = [...(replay ? [seal] : []), ...writers, ...plan.structure];
	const existing = targets.filter((t) => !(created && "ledger" in t && t.ledger));
	const initial = await resolve(q, existing);
	if (!initial) return refuse("schema_incompatible");
	for (const t of existing) await q(`LOCK TABLE ONLY ${t.sql} IN SHARE ROW EXCLUSIVE MODE`, []);
	if (created) {
		await q(safePath, []);
		for (const sql of migration.statements) await q(sql, []);
		await restore(q, path);
		for (const t of schema.writerTargets)
			if (t.ledger) await q(`LOCK TABLE ONLY ${t.sql} IN SHARE ROW EXCLUSIVE MODE`, []);
	}
	const pinned = await resolve(q, targets);
	if (!pinned) fail();
	for (const [sql, id] of initial)
		if (pinned.get(sql)?.oid !== id.oid || pinned.get(sql)?.namespace !== id.namespace) fail();
	const fenced = [...pinned.values()].map((t) => t.oid);
	requireExactLocks(await q(fences, []), new Set(fenced));
	if (replay) {
		const locked = await anchor.lockPostgres(q);
		if ("reason" in locked) return refuse("anchor_mismatch");
	}
	const token = replay ? await anchor.verifyPostgres(q, []) : undefined;
	if (token && "reason" in token) return refuse("anchor_mismatch");
	if (token && token.oid !== pinned.get(seal.sql)?.oid) fail();
	const locked = await catalog.lockPostgres(q, "timeout_already_set");
	if (locked && !locked.catalogMatches)
		return refuse(
			locked.reason === "privilege_missing" ? "privilege_missing" : "schema_incompatible",
		);
	requireExactLocks(await q(locks, []), new Set(fenced));
	await q(safePath, []);
	const checked = await migration.compose.inspectPostgres(q, "fenced");
	await restore(q, path);
	if (checked.status !== "migrated") return refuse("ledger_incompatible");
	const observed = await catalog.verifyPostgres(q, token ? [{ ...seal, oid: token.oid }] : []);
	const reason = baseline(observed, replay);
	if (reason) return refuse(reason);
	if (!observed.observed) fail();
	// Only Rolebook's own relations may reference Rolebook-owned ones.
	const owned = () => [
		...observed.verified.filter((t) => rolebookOwned(t.relation)).map((t) => requireOid(t.oid)),
		...(pinned.has(seal.sql) ? [requireOid(pinned.get(seal.sql)?.oid)] : []),
	];
	if (await unplannedIncomingPostgres(q, owned())) return refuse("boundary_unproven");
	const oids = new Map<string, string>();
	for (const t of observed.verified) {
		const oid = requireOid(t.oid);
		if (pinned.get(`${quote(t.schema)}.${quote(t.name)}`)?.oid !== oid) fail();
		oids.set(t.relation, oid);
	}
	const ids: LedgerTuple = [
		requireOid(oids.get("ledger_deployment")),
		requireOid(oids.get("ledger_families")),
		requireOid(oids.get("ledger_bindings")),
	];
	const sourceIds = [requireOid(oids.get("source_user"))];
	if (plan.c.source.mode === "membership-table")
		sourceIds.push(requireOid(oids.get("source_membership")));
	// The composed catalog has just proved its exact read set, including its validated auxiliaries.
	let reads = distinctLockedOids(await q(locks, []));
	const domain = await storage(q, fenced);
	for (const oid of fenced) if (!reads.has(oid)) fail();
	for (const oid of reads) if (!domain.has(oid)) fail();
	const accept = async (allowed: Set<string>) => {
		const held = distinctLockedOids(await q(locks, []));
		for (const oid of reads) if (!held.has(oid)) fail();
		for (const oid of held) if (!reads.has(oid) && !allowed.has(oid)) fail();
		reads = held;
	};
	const guarded =
		(allowed: Set<string>): InspectionQuery =>
		async (sql, values) => {
			requireExactLocks(await q(locks, []), reads);
			const rows = await q(sql, values);
			await accept(allowed);
			return rows;
		};
	const ledgerStorage = {
		deployment: await storage(q, [ids[0]]),
		families: await storage(q, [ids[1]]),
		bindings: await storage(q, [ids[2]]),
	};
	const ledgers = new Set([
		...ledgerStorage.deployment,
		...ledgerStorage.families,
		...ledgerStorage.bindings,
	]);
	if (token) {
		const match = await anchor.readPostgres(q, token, ids, [...reads]);
		if (!match.anchorMatches) return refuse("anchor_mismatch");
		await accept(await storage(q, [token.oid, ...ids]));
	}
	await q(safePath, []);
	const sources = await storage(q, sourceIds);
	const facts = new Set([...sources, ...ledgers]);
	const probed = distinctLockedOids(await q(shares, []));
	for (const oid of [...sourceIds, ...ids]) if (!probed.has(oid)) fail();
	for (const oid of probed) if (!facts.has(oid)) fail();
	requireExactLocks(await q(writes, []), new Set());
	const source = await scanSource(plan.c, guarded(sources), oids);
	if (typeof source === "string") return refuse(source);
	const rows = enrollmentRows(plan, source, oids);
	if (!replay) {
		// Immediate FK checks can also open the deployment parent. A write lock,
		// however, must belong to this INSERT's own table or auxiliary storage.
		let written = new Set<string>();
		await rows.insert(async (sql, values, role) => {
			if (role === "facts") fail();
			const target = ledgerStorage[role];
			const result = await guarded(new Set([...target, ...ledgerStorage.deployment]))(sql, values);
			const held = distinctLockedOids(await q(writes, []));
			for (const oid of written) if (!held.has(oid)) fail();
			for (const oid of held) if (!written.has(oid) && !target.has(oid)) fail();
			if (!held.has(requireOid(oids.get(`ledger_${role}`)))) fail();
			written = held;
			return result;
		});
		await restore(q, path);
		await bind(plan, q, ids, [...reads], fenced, created);
		const bound = await resolve(q, [seal]);
		const oid = requireOid(bound?.get(seal.sql)?.oid);
		pinned.set(seal.sql, bound?.get(seal.sql) ?? fail());
		targets.push(seal);
		fenced.push(oid);
		await accept(await storage(q, [oid, ...ids]));
		await q(safePath, []);
	}
	const verified = await rows.verify((sql, values, role) =>
		guarded(role === "facts" ? facts : ledgerStorage[role])(sql, values),
	);
	if (verified !== true)
		return refuse(verified === "batch_limit" ? verified : "enrollment_mismatch");
	await restore(q, path);
	requireExactLocks(await q(fences, []), new Set(fenced));
	const finalShares = distinctLockedOids(await q(shares, []));
	for (const oid of probed) if (!finalShares.has(oid)) fail();
	for (const oid of finalShares) if (!probed.has(oid) && !ledgerStorage.deployment.has(oid)) fail();
	const written = distinctLockedOids(await q(writes, []));
	const allowed = replay
		? new Set<string>()
		: await storage(q, [...ids, requireOid(pinned.get(seal.sql)?.oid)]);
	for (const id of written) if (!allowed.has(id)) fail();
	if (await reserved(q)) fail();
	if (
		(await inventoryPostgres(
			q,
			[...observed.verified, { ...seal, oid: requireOid(pinned.get(seal.sql)?.oid) }],
			inventoryScope(plan.c.catalog),
		)) ||
		(await unplannedIncomingPostgres(q, owned()))
	)
		fail();
	if ((await anchor.inventoryPostgres(q)).state !== "present") fail();
	if (namespaces.length !== 2) fail();
	for (const row of namespaces) {
		const target = targets.find((t) => t.schema === row.name);
		if (!target || pinned.get(target.sql)?.namespace !== requireOid(row.oid)) fail();
	}
	const final = await resolve(q, targets);
	for (const [sql, id] of pinned)
		if (final?.get(sql)?.oid !== id.oid || final.get(sql)?.namespace !== id.namespace) fail();
	requireExactLocks(await q(locks, []), reads);
	plan.witness?.(source);
	if (plan.witness && !replay) fencesForArming.set(q, plan.c);
	return Object.freeze({ enrolled: true, status: replay ? "already_enrolled" : "created" });
}

/** Bind the fixed operation before a checkout. Only its owner supplies the statement function. */
export function postgresEnrollment(plan: EnrollmentPlan) {
	return async (q: InspectionQuery, taint: () => void): Promise<MembershipEnrollment> => {
		try {
			return await attempt(plan, q, taint);
		} catch (error) {
			if (pgErrorCode(error) === "42501") return refuse("privilege_missing");
			throw error;
		}
	};
}
