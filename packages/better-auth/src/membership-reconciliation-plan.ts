import { types } from "node:util";
import { grantRuntime } from "./membership-activation-grants.js";
import type { CapturedBinding } from "./membership-binding-config.js";
import { planCatalogInspection } from "./membership-catalog-inspection-checks.js";
import {
	rolebookOwned,
	unplannedIncomingPostgres,
	unplannedIncomingSqlite,
} from "./membership-catalog-inventory.js";
import { planDeploymentAnchor } from "./membership-deployment-anchor-plan.js";
import { consumeEnrollmentFence } from "./membership-enrollment-postgres.js";
import { MAX_BYTES, STATEMENT_BYTES, framing } from "./membership-enrollment-source.js";
import { binder, readText, requireUtf8, wellFormed, type Row } from "./membership-evidence.js";
import { integer, type InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import { lifecycleSchema, lifecycleTable, operationTable } from "./membership-lifecycle-schema.js";
import {
	bytes,
	decimal,
	digest,
	digestWriter,
	layout,
	namespace,
	one,
	opaque,
	requireFact,
	session,
	table,
	type Seal,
	type Session,
} from "./membership-reconciliation-layout.js";
import { postgresLayout, withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import { sqliteLayout } from "./membership-reconciliation-sqlite.js";
import { quote } from "./tables.js";

const MAX_INCARNATION = 4096;
const MAX_BATCH_KEYS = 64;
const BATCH_SLOT = "rolebook_batch_slot";
type Tuple = { m: string | null; u: string | null };

// The checks of one key's candidate rows, shared by the point read and the activation batch.
// Cardinality comes first, so a duplicate is never hidden by its encoding or eligibility.
// `attributed`: a batch slot chose the row, so a row of another key is a fault, not an absence.
function interpretCandidateRows(
	c: CapturedBinding,
	rows: readonly Row[],
	tenant: string,
	id: string,
	departing?: Tuple,
	attributed = false,
): Tuple | undefined {
	requireFact(rows.length <= 1);
	const row = rows[0];
	if (!row) return;
	if (c.dialect === "postgres") requireUtf8(row);
	if (attributed)
		requireFact(
			readText(row, c.dialect, "identifier", "u_id") === id &&
				(c.source.mode !== "membership-table" ||
					(readText(row, c.dialect, "identifier", "m_tenant") === tenant &&
						readText(row, c.dialect, "identifier", "m_subject") === id)),
		);
	// Suspension can hide an otherwise different tuple. A departure receipt is
	// authoritative only for its original, exact incarnations.
	if (departing) {
		if (c.source.relations.membership)
			requireFact(readText(row, c.dialect, "text", "m_tenure") === departing.m, "conflict");
		if (c.source.configuration.user.incarnation)
			requireFact(readText(row, c.dialect, "text", "u_incarnation") === departing.u, "conflict");
	}
	const found = c.source.interpret(row, tenant, id);
	if (!found) return;
	const m = found.mode === "single" ? null : found.membershipIncarnation;
	const u = found.userIncarnation ?? null;
	for (const value of [m, u])
		if (value !== null)
			requireFact(
				wellFormed(value) &&
					!value.includes("\0") &&
					!value.startsWith("\uFEFF") &&
					Buffer.byteLength(value) <= MAX_INCARNATION,
			);
	return { m, u };
}

export async function evidence({ q, c }: Session, tenant: string, id: string, departing?: Tuple) {
	requireFact(!c.source.pinnedTenantId || c.source.pinnedTenantId === tenant);
	const b = binder(c.dialect);
	const rows = await q(c.source.candidates(tenant, id, b.param, false).sql, b.values);
	return interpretCandidateRows(c, rows, tenant, id, departing);
}

// The most bytes one key can add to a batch: its arm of the statement, its parameters and the
// two rows that `LIMIT 2` admits. Batching runs only on PostgreSQL under the live enrollment
// fence (`consumeEnrollmentFence`), where `scanSource` has already enforced these text widths.
function batchKeyBudget({ c }: Session) {
	const { user, membership } = c.source.configuration;
	const probe = binder(c.dialect);
	const { sql, columns } = c.source.candidates("", "", probe.param, false);
	requireFact(columns.every((column) => column.alias.toLowerCase() !== BATCH_SLOT));
	// 16 bytes per column cover the slot, flags and encoding names.
	let row = framing(true, columns.length + 1) + 16 * (columns.length + 1);
	if (membership) row += MAX_INCARNATION;
	if (user.incarnation) row += MAX_INCARNATION;
	for (const check of [user.eligibility, membership?.eligibility])
		if (typeof check?.equals === "string")
			row += Math.max(MAX_INCARNATION, Buffer.byteLength(check.equals));
	// 128 bytes cover the wrapper around each arm and its longer placeholders.
	const fixed = 2 * row + Buffer.byteLength(sql) + 128;
	return (tenant: string, id: string) =>
		fixed +
		3 *
			(membership ? Buffer.byteLength(tenant) + 2 * Buffer.byteLength(id) : Buffer.byteLength(id));
}

// A driver may parse int4 as a number, a bigint or its canonical decimal text.
function batchSlot(value: unknown, size: number) {
	const slot = integer(
		typeof value === "string" && /^(0|[1-9][0-9]{0,8})$/.test(value) ? Number(value) : value,
	);
	requireFact(slot !== undefined && slot >= 0 && slot < size);
	return slot;
}

/**
 * Activation only: the evidence of each key, in the order of `keys`. Fenced PostgreSQL activation
 * (`batched`) reads it in statements of at most 64 keys, and a key that has no other to share a
 * statement with takes the point read. SQLite has no round trip to save, and standalone arming no
 * fence that bounds the text, so both use point reads, as do departure and locking reads.
 */
async function* activationEvidence(
	s: Session,
	keys: readonly (readonly [string, string])[],
	batched: boolean,
) {
	if (!s.pg || !batched) {
		for (const [tenant, id] of keys) yield await evidence(s, tenant, id);
		return;
	}
	const { q, c } = s;
	const budget = batchKeyBudget(s);
	for (let offset = 0; offset < keys.length;) {
		const page: (readonly [string, string])[] = [];
		let size = STATEMENT_BYTES;
		for (const [tenant, id] of keys.slice(offset, offset + MAX_BATCH_KEYS)) {
			requireFact(!c.source.pinnedTenantId || c.source.pinnedTenantId === tenant);
			size += budget(tenant, id);
			if (page.length > 0 && size > MAX_BYTES) break;
			page.push([tenant, id]);
		}
		offset += page.length;
		if (page.length === 1) {
			for (const [tenant, id] of page) yield await evidence(s, tenant, id);
			continue;
		}
		const b = binder(c.dialect);
		// A bare LIMIT would apply to the whole UNION ALL, so each arm is a subquery.
		const arms = page.map(
			([tenant, id], slot) =>
				`SELECT ${slot} AS ${BATCH_SLOT}, q.* FROM (${c.source.candidates(tenant, id, b.param, false).sql}) AS q`,
		);
		const slots: Row[][] = page.map(() => []);
		// UNION ALL promises no row order: only the slot attributes a row to its key.
		for (const row of await q(arms.join(" UNION ALL "), b.values)) {
			const slot = row && typeof row === "object" ? row[BATCH_SLOT] : undefined;
			slots[batchSlot(slot, page.length)]?.push(row);
		}
		for (const [slot, [tenant, id]] of page.entries())
			yield interpretCandidateRows(c, slots[slot] ?? [], tenant, id, undefined, true);
	}
}

async function physical(s: Session, offline = false) {
	return s.pg ? postgresLayout(s, offline) : sqliteLayout(s);
}

// Validate all static profile records before requesting B. Neither the issuer nor a request
// can select a descriptor, prefix, alternate control profile, schema or SQL fragment.
export async function profile(s: Session) {
	const { catalog } = s.c;
	const { control, families } = catalog;
	for (const rel of catalog.relations) {
		if (rel.content !== "exact_registration" && rel.content !== "migration_seed") continue;
		const fields = s.pg
			? { sql: "*", query: s.q }
			: rel.role === "control_tenantKeyCodec"
				? s.textColumns(["profile_id", "state"], ["codec"])
				: rel.role === "control_descriptorProfile"
					? s.textColumns([
							"descriptor_binding",
							"resource_type",
							"profile_id",
							"sharing_table_prefix",
						])
					: rel.role === "descriptor_hierarchy_binding"
						? s.textColumns(["profile_id", "sharing_table_prefix"])
						: s.textColumns(["descriptor_binding", "sharing_table_prefix"]);
		const version = !s.pg && rel.role === "control_tenantKeyCodec" ? ",version" : "";
		const rows = await fields.query(
			`SELECT ${fields.sql}${version} FROM ${table(rel)} LIMIT ${families.length + 1}`,
			[],
		);
		if (rel.role === "control_tenantKeyCodec") {
			const row = one(rows);
			requireFact(
				row.profile_id === control.profileId &&
					String(row.version) === "1" &&
					row.codec === null &&
					row.state === "unbound",
			);
			continue;
		}
		requireFact(rows.length === families.length);
		for (const { family, storage, sharing } of families) {
			const row = rows.find((r) =>
				rel.role === "access_delivery_origin"
					? r.audit_table === sharing.audit.name
					: r.sharing_table_prefix === storage.sharingTablePrefix,
			);
			requireFact(row);
			switch (rel.role) {
				case "access_delivery_origin":
					requireFact(
						String(row.epoch) === "1" &&
							row.cluster_id ===
								one(
									await s.q(
										"SELECT system_identifier::text AS cluster FROM pg_catalog.pg_control_system()",
										[],
									),
								).cluster,
					);
					break;
				case "control_descriptorProfile":
					requireFact(
						row.descriptor_binding === storage.descriptorBinding &&
							row.resource_type === family &&
							row.profile_id === control.profileId &&
							(!s.pg ||
								(row.resource_schema === storage.resourceSchema &&
									row.sharing_schema === storage.sharingSchema)),
					);
					break;
				case "descriptor_hierarchy_binding":
					requireFact(row.profile_id === control.profileId);
					break;
				default:
					requireFact(
						row.descriptor_binding === storage.descriptorBinding &&
							(!s.pg ||
								(row.hierarchy_control_schema === control.schema &&
									row.hierarchy_control_prefix === control.prefix &&
									row.hierarchy_control_profile_id === control.profileId)),
					);
			}
		}
	}
}

export async function barrier(s: Session, tenant: string, exclusive: boolean) {
	const { q, c } = s;
	const { tables } = c.catalog.control;
	requireFact(tables.barrier && tables.admission && tables.groupGraph);
	if (c.catalog.tenantSqlType === "uuid")
		requireFact(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(tenant));
	const b = table(tables.barrier);
	await q(`INSERT INTO ${b} (tenant_id,revision) VALUES (?,0) ON CONFLICT (tenant_id) DO NOTHING`, [
		tenant,
	]);
	const fields =
		"CAST(revision AS text) AS rev,CASE WHEN enrollment_lifecycle IS NULL THEN 1 ELSE 0 END AS idle";
	const row = one(
		await q(
			exclusive
				? `UPDATE ${b} SET revision=revision+1 WHERE tenant_id=? AND revision<9223372036854775807 RETURNING ${fields}`
				: `SELECT ${fields} FROM ${b} r WHERE tenant_id=?${s.share}`,
			[tenant],
		),
		"exhausted",
	);
	decimal(row.rev, true);
	requireFact(String(row.idle) === "1", "unsupported");
	for (const rel of [tables.admission, tables.groupGraph])
		requireFact(
			!(await q(`SELECT 1 FROM ${table(rel)} r WHERE tenant_id=? LIMIT 1${s.share}`, [tenant]))
				.length,
			"unsupported",
		);
}

async function anchor(s: Session) {
	const { q, c } = s;
	const { ledger: l } = c;
	const fields = s.textColumns([
		"deployment_id",
		"ledger_schema",
		"deployment_table",
		"families_table",
		"bindings_table",
		"source",
		"catalog",
	]);
	const oids = s.pg ? ",deployment_oid,families_oid,bindings_oid" : "";
	const row = one(
		await fields.query(
			`SELECT singleton,format_version,${fields.sql}${oids} FROM ${namespace(c.dialect)}."rblm_deployment_anchor" LIMIT 2`,
			[],
		),
	);
	requireFact(
		String(row.singleton) === "1" &&
			String(row.format_version) === "1" &&
			row.deployment_id === c.deploymentId &&
			row.ledger_schema === (l.schema ?? "main") &&
			row.deployment_table === l.deployment.name &&
			row.families_table === l.families.name &&
			row.bindings_table === l.bindings.name &&
			row.source === c.expectedSource &&
			row.catalog === c.expectedCatalog,
	);
	if (s.pg)
		for (const key of ["deployment", "families", "bindings"] as const) {
			requireFact(
				String(row[`${key}_oid`]) ===
					one(await q("SELECT pg_catalog.to_regclass(?)::oid::text AS id", [l[key].sql])).id,
			);
		}
}
async function deployment(s: Session, lock: string) {
	const { c } = s;
	const header = s.textColumns(["deployment_id", "status", "source", "catalog"]);
	const d = one(
		await header.query(`SELECT ${header.sql} FROM ${c.ledger.deployment.sql} r LIMIT 2${lock}`, []),
	);
	requireFact(
		d.deployment_id === c.deploymentId &&
			d.status === "enrolled" &&
			d.source === c.expectedSource &&
			d.catalog === c.expectedCatalog,
	);
	const families = c.catalog.families;
	const fields = s.textColumns(["deployment_id", "family", "status", "storage"]);
	const rows = await fields.query(
		`SELECT ${fields.sql} FROM ${c.ledger.families.sql} r ORDER BY family${s.order} LIMIT ${families.length + 1}${lock}`,
		[],
	);
	requireFact(rows.length === families.length);
	for (const f of families)
		requireFact(
			rows.some(
				(r) =>
					r.deployment_id === c.deploymentId &&
					r.family === f.family &&
					r.status === "enrolled" &&
					r.storage === f.expectedStorage,
			),
		);
}
export type EnrollmentWitness = Readonly<{ count: number; sha256: string }>;

function witnessWriter(c: CapturedBinding) {
	const writer = digestWriter("enrollment");
	writer.append([c.deploymentId, c.expectedSource, c.expectedCatalog]);
	return {
		append(row: Row) {
			opaque(row.tenant_id);
			opaque(row.subject_id);
			requireFact(
				(row.tenure === null || wellFormed(row.tenure)) &&
					(row.account === null || wellFormed(row.account)),
			);
			writer.append([
				row.tenant_id,
				"user",
				row.subject_id,
				c.source.mode,
				"1",
				"active",
				row.tenure,
				row.account,
			]);
		},
		finish: writer.finish,
	};
}

// Enrollment supplies its generation-one tuples independently of the later arming snapshot.
// Canonical byte order makes the same witness reproducible without a database connection.
export function enrollmentWitness(c: CapturedBinding, rows: readonly Row[]): EnrollmentWitness {
	requireFact(Array.isArray(rows) && rows.length <= 100000);
	const ordered = rows.map((row: Row) => {
		opaque(row.tenant_id);
		opaque(row.subject_id);
		return {
			tenant_id: row.tenant_id,
			subject_id: row.subject_id,
			tenure: row.tenure,
			account: row.account,
		};
	});
	ordered.sort((a, b) => bytes(a.tenant_id, b.tenant_id) || bytes(a.subject_id, b.subject_id));
	const writer = witnessWriter(c);
	for (const row of ordered) writer.append(row);
	return Object.freeze({ count: rows.length, sha256: writer.finish() });
}

function captureWitness(value: EnrollmentWitness): EnrollmentWitness {
	requireFact(
		value &&
			typeof value === "object" &&
			!types.isProxy(value) &&
			(Object.getPrototypeOf(value) === Object.prototype ||
				Object.getPrototypeOf(value) === null) &&
			Reflect.ownKeys(value).length === 2,
	);
	const count = Object.getOwnPropertyDescriptor(value, "count")?.value;
	const sha256 = Object.getOwnPropertyDescriptor(value, "sha256")?.value;
	requireFact(
		Number.isSafeInteger(count) &&
			count >= 0 &&
			count <= 100000 &&
			typeof sha256 === "string" &&
			/^[0-9a-f]{64}$/.test(sha256),
	);
	return { count, sha256 };
}
export async function verifyActivationIdentity(s: Session) {
	await anchor(s);
	await deployment(s, "");
}

// In the owned snapshot, reject oversized evidence before projecting text or
// SQLite hex. Limit the aggregate input as well as each subsequent keyset page.
export async function replayWitness(s: Session, seal: Seal) {
	const fields = ["tenant_id", "subject_id", "tenure", "account"];
	const sizes = fields.map(
		(name) => `COALESCE(${s.pg ? "pg_catalog." : ""}octet_length(${name}),0)`,
	);
	const valid = sizes.map((size, i) => `${size}<=${i < 2 ? 512 : 4096}`).join(" AND ");
	const from = `FROM ${s.rec.history} WHERE generation=1 AND phase='admit'`;
	const budget = one(
		await s.q(
			`SELECT CAST(count(*) AS text) AS n, CAST(COALESCE(sum(cost),0) AS text) AS total
 FROM (SELECT CASE WHEN ${valid} THEN (${sizes.join("+")})*${s.pg ? 1 : 3}+${framing(s.pg, 4)}
 ELSE ${MAX_BYTES + 1} END AS cost ${from} LIMIT 100001) AS witness`,
			[],
		),
	);
	requireFact(
		budget.n === seal.count &&
			decimal(budget.n, true) <= 100000n &&
			decimal(budget.total, true) <= BigInt(MAX_BYTES),
	);
	const history = s.textColumns(["tenant_id", "subject_id"], ["tenure", "account"]);
	// The history columns use PostgreSQL C or SQLite BINARY order, the same
	// byte order as enrollment. Keep only the cursor and the current page.
	const writer = witnessWriter(s.c);
	let cursor: string[] = [];
	let remaining = Number(seal.count);
	while (remaining > 0) {
		const seek = cursor.length ? " AND (tenant_id,subject_id)>(?,?)" : "";
		const page = await history.query(
			`SELECT ${history.sql} ${from} AND ${valid}${seek} ORDER BY tenant_id,subject_id LIMIT 64`,
			cursor,
		);
		requireFact(page.length > 0 && page.length <= 64 && page.length <= remaining);
		for (const row of page) writer.append(row);
		const last = page.at(-1);
		requireFact(last);
		cursor = [String(last.tenant_id), String(last.subject_id)];
		remaining -= page.length;
	}
	requireFact(writer.finish() === seal.witness);
}

export async function verifyDeployment(s: Session, seal: Seal, offline = false) {
	await anchor(s);
	const arming = s.textColumns([
		"deployment_id",
		"restore_epoch",
		"sha256_digest",
		"layout_digest",
	]);
	const row = one(
		await arming.query(
			`SELECT singleton,format_version,${arming.sql},CAST(initial_count AS text) AS n FROM ${s.rec.arming} LIMIT 2`,
			[],
		),
	);
	requireFact(
		row.restore_epoch === seal.epoch &&
			row.deployment_id === s.c.deploymentId &&
			String(row.format_version) === "1" &&
			String(row.singleton) === "1" &&
			row.n === seal.count &&
			row.sha256_digest === seal.witness &&
			row.layout_digest === seal.layout &&
			(await physical(s, offline)) === seal.layout,
	);
	await deployment(s, offline ? "" : s.share);
	// Claims are permanent, including those from previous generations. Losing one is
	// corruption, never permission to allocate the same identity a second time.
	const { rec } = s;
	requireFact(
		!(
			await s.q(
				`SELECT 1 FROM ${rec.history} h WHERE h.phase='admit' AND (
 NOT EXISTS (SELECT 1 FROM ${rec.tenant_counter} t WHERE t.tenant_id=h.tenant_id)
 OR NOT EXISTS (SELECT 1 FROM ${rec.account_head} a WHERE a.subject_id=h.subject_id)
 OR NOT EXISTS (SELECT 1 FROM ${s.c.ledger.bindings.sql} b WHERE b.deployment_id=? AND b.tenant_id=h.tenant_id AND b.subject_type='user' AND b.subject_id=h.subject_id AND b.generation>=h.generation)
 OR (h.tenure IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${rec.tenure_claim} k WHERE k.tenant_id=h.tenant_id AND k.subject_id=h.subject_id AND k.tenure=h.tenure AND k.generation=h.generation AND (k.operation_id=h.operation_id OR EXISTS (
 SELECT 1 FROM ${rec.job} old_job JOIN ${rec.job} new_job ON new_job.tenant_id=old_job.tenant_id AND new_job.subject_id=old_job.subject_id
 AND new_job.old_generation=old_job.old_generation AND new_job.next_m=old_job.next_m AND new_job.origin=old_job.origin
 AND new_job.intent=old_job.intent AND COALESCE(new_job.old_m,'')=COALESCE(old_job.old_m,'') AND COALESCE(new_job.old_u,'')=COALESCE(old_job.old_u,'')
 JOIN ${rec.history} original ON original.tenant_id=old_job.tenant_id AND original.subject_id=old_job.subject_id
 AND original.operation_id=old_job.operation_id AND original.generation=old_job.old_generation AND original.proof=old_job.proof
 AND original.phase=CASE WHEN old_job.intent='rejoin' THEN 'rejoin' ELSE 'block' END
 WHERE old_job.tenant_id=h.tenant_id AND old_job.subject_id=h.subject_id AND old_job.operation_id=k.operation_id
 AND old_job.old_generation=h.generation-1 AND old_job.next_m=k.tenure AND old_job.state='superseded' AND old_job.revision=2
 AND new_job.operation_id=h.operation_id AND new_job.state='rebound' AND new_job.revision=2 AND new_job.proof LIKE 'readmit.%'
 AND COALESCE(new_job.next_u,'')=COALESCE(h.account,'') AND h.proof LIKE 'readmit.%'))))
 OR (h.account IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${rec.account_claim} u WHERE u.subject_id=h.subject_id AND u.account=h.account))) LIMIT 1`,
				[s.c.deploymentId],
			)
		).length,
	);
	await replayWitness(s, seal);
}

/**
 * Whether the bare user table name resolves, through the caller's own `search_path` (a TEMP shadow
 * included), to the qualified one. `$1` the quoted bare name, `$2` the qualified name.
 */
export const LIVE_USER_SQL =
	"SELECT COALESCE(pg_catalog.to_regclass($1::pg_catalog.text) = pg_catalog.to_regclass($2::pg_catalog.text), false) AS same";

// Called only inside the independent offline owner's already proven, clean enrollment fence.
// A returned seal is usable only after that owner confirms COMMIT and pins it out of band.
// `bareUser`: a built-in PostgreSQL kit, whose Better Auth names the user table bare.
export function planReconciliation(
	c: CapturedBinding,
	epoch: string,
	options: { readonly bareUser: boolean },
) {
	opaque(epoch);
	opaque(c.deploymentId);
	requireFact(typeof options?.bareUser === "boolean");
	for (const r of [...c.catalog.relations, ...c.catalog.indexes, ...c.catalog.triggers])
		requireFact(
			r.schema !== "rolebook_reconciliation" && !r.name.toLowerCase().startsWith("rblm_rec_"),
		);
	const catalog = planCatalogInspection(c).compose;
	const base = planDeploymentAnchor(c).compose;
	return Object.freeze({
		async arm(
			driver: InspectionQuery,
			expectedWitness: EnrollmentWitness,
			activation?: { readonly runtimeRole: string | undefined },
		): Promise<Seal> {
			const pinned = captureWitness(expectedWitness);
			// Re-run the base inspections before adding the reserved relations. In particular a
			// fingerprint of an unverified physical installation must never become its baseline.
			if (c.dialect === "postgres") {
				if (options.bareUser === true) {
					const user = c.catalog.relations.find((r) => r.role === "source_user");
					requireFact(user);
					const rows = await driver(LIVE_USER_SQL, [quote(user.name), table(user)]);
					requireFact(one(rows).same === true);
				}
				// Atomic activation has already run catalog.lock/verify, anchor binding and
				// final inventory under the still-held writer fences. The standalone verifier
				// requires a clean lock set and cannot accept enrollment's index and probe locks.
				if (activation) consumeEnrollmentFence(driver, c);
				else {
					requireFact("locked" in (await base.lockPostgres(driver)));
					const token = await base.verifyPostgres(driver, []);
					requireFact(!("reason" in token));
					requireFact(!(await catalog.lockPostgres(driver)));
					const result = await catalog.verifyPostgres(driver, [
						{ schema: "rolebook_membership", name: "rblm_deployment_anchor", oid: token.oid },
					]);
					requireFact(
						result.observed && result.firstNonLedgerState === null && !result.resourceRows,
					);
					// Only Rolebook's own relations may reference Rolebook-owned ones.
					const owned = [
						token.oid,
						...result.verified.filter((r) => rolebookOwned(r.relation)).map((r) => r.oid as string),
					];
					requireFact(!(await unplannedIncomingPostgres(driver, owned)));
				}
			} else {
				const token = await base.verifySqlite(driver);
				requireFact(!("reason" in token));
				const result = await catalog.verifySqlite(driver, [
					{ schema: "main", name: token.table, oid: null },
				]);
				requireFact(result.observed && result.firstNonLedgerState === null && !result.resourceRows);
				const owned = c.catalog.relations.filter((r) => rolebookOwned(r.role)).map((r) => r.name);
				requireFact(!(await unplannedIncomingSqlite(driver, owned)));
			}
			const s = session(c, driver);
			return withPinnedSearchPath(
				s,
				async () => {
					const { q, rec } = s;
					await anchor(s);
					await deployment(s, "");
					await profile(s);
					requireFact(
						!(
							await q(
								s.pg
									? "SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='rolebook_reconciliation'"
									: "SELECT 1 FROM main.sqlite_schema WHERE lower(name) GLOB 'rblm_rec_*' LIMIT 1",
								[],
							)
						).length,
					);
					for (const r of c.catalog.relations)
						if (
							r.role === "resource" ||
							["authority_state", "retry_state", "history"].includes(r.content)
						) {
							requireFact(!(await q(`SELECT 1 FROM ${table(r)} LIMIT 1`, [])).length);
						}
					const bindings = s.textColumns(
						["deployment_id", "tenant_id", "subject_id", "subject_type", "mode", "state"],
						["tenure", "account"],
						{ tenure: "membership_incarnation", account: "user_incarnation" },
					);
					const rows = await bindings.query(
						`SELECT ${bindings.sql},CAST(generation AS text) AS g FROM ${c.ledger.bindings.sql} ORDER BY tenant_id,subject_id LIMIT 100001`,
						[],
					);
					requireFact(rows.length <= 100000);
					const initial = enrollmentWitness(c, rows).sha256;
					requireFact(pinned.count === rows.length && pinned.sha256 === initial);
					let size = 0;
					const accounts = new Map<string, string | null>();
					const tenants = new Set<string>();
					const keys = new Set<string>();
					const enrolled = activationEvidence(
						s,
						rows.map((row) => [row.tenant_id as string, row.subject_id as string]),
						activation !== undefined,
					);
					for (const row of rows) {
						const t = row.tenant_id as string,
							id = row.subject_id as string;
						const { value: live } = await enrolled.next();
						requireFact(
							row.deployment_id === c.deploymentId &&
								row.subject_type === "user" &&
								row.mode === c.source.mode &&
								row.state === "active" &&
								row.g === "1" &&
								live &&
								live.m === row.tenure &&
								live.u === row.account &&
								(!accounts.has(id) || accounts.get(id) === live.u),
						);
						size +=
							Buffer.byteLength(t) +
							Buffer.byteLength(id) +
							Buffer.byteLength(live.m ?? "") +
							Buffer.byteLength(live.u ?? "");
						requireFact(size * (s.pg ? 1 : 3) + rows.length * framing(s.pg, 4) <= MAX_BYTES);
						accounts.set(id, live.u);
						tenants.add(t);
						keys.add(JSON.stringify([t, id]));
					}
					const { user, membership: m } = c.source.relations;
					const source = s.textColumns(m ? ["t", "id"] : ["id"], [], {
						...(m ? { t: `CAST(${quote(m.tenant)} AS text)` } : {}),
						id: `CAST(${quote(m ? m.subject : user.id)} AS text)`,
					});
					const sourceRows = await source.query(
						`SELECT ${source.sql} FROM ${m ? m.table : user.table} LIMIT 100001`,
						[],
					);
					requireFact(sourceRows.length <= 100000);
					// Check every source key before reading evidence for the unmatched ones.
					const unmatched: [string, string][] = [];
					for (const row of sourceRows) {
						const t = c.source.pinnedTenantId ?? row.t;
						opaque(t);
						opaque(row.id);
						if (!keys.has(JSON.stringify([t, row.id]))) unmatched.push([t, row.id]);
					}
					for await (const live of activationEvidence(s, unmatched, activation !== undefined))
						requireFact(!live);
					if (c.source.pinnedTenantId) tenants.add(c.source.pinnedTenantId);
					for (const sql of layout(s)) await q(sql, []);
					if (activation) {
						for (const statement of lifecycleSchema(s.pg)) await q(statement, []);
						for (const target of [lifecycleTable(s.pg), operationTable(s.pg)])
							requireFact(!(await q(`SELECT 1 FROM ${target} LIMIT 1`, [])).length);
						if (s.pg) await grantRuntime(s, activation.runtimeRole);
					}

					// Use at most 320 parameters and less than 1 MiB per batch even at the
					// maximum incarnation lengths. A missing RETURNING row aborts the owner.
					async function insert<T>(
						target: string,
						tuple: string,
						items: readonly T[],
						values: (item: T) => string[],
					) {
						for (let offset = 0; offset < items.length; offset += 64) {
							const page = items.slice(offset, offset + 64);
							const stored = await q(
								`INSERT INTO ${target} VALUES ${page.map(() => tuple).join(",")} RETURNING 1`,
								page.flatMap(values),
							);
							requireFact(stored.length === page.length);
						}
					}
					await insert(rec.tenant_counter, "(?,0)", [...tenants].sort(bytes), (t) => [t]);
					const ids = [...accounts.keys()].sort(bytes);
					await insert(rec.account_head, "(?,NULLIF(?,''),NULL,'active',0)", ids, (id) => [
						id,
						accounts.get(id) ?? "",
					]);
					if (c.source.configuration.user.incarnation)
						await insert(rec.account_claim, "(?,?,?,'initial')", ids, (id) => {
							const u = accounts.get(id);
							requireFact(u);
							return [id, digest("account-claim", [u]), u];
						});
					await insert(
						rec.history,
						`(?,?,1,'admit',NULLIF(?,''),NULLIF(?,''),'initial',?,'offline',1,${s.now})`,
						rows,
						(row) => [
							String(row.tenant_id),
							String(row.subject_id),
							String(row.tenure ?? ""),
							String(row.account ?? ""),
							initial,
						],
					);
					if (m)
						await insert(rec.tenure_claim, "(?,?,?,?,1,'initial')", rows, (row) => [
							String(row.tenant_id),
							String(row.subject_id),
							digest("tenure-claim", [String(row.tenure)]),
							String(row.tenure),
						]);
					const seal = Object.freeze({
						epoch,
						count: String(rows.length),
						witness: initial,
						layout: await physical(s, true),
					});
					one(
						await q(
							`INSERT INTO ${rec.arming} VALUES (1,1,?,?,CAST(? AS bigint),?,?) RETURNING singleton`,
							[c.deploymentId, epoch, seal.count, initial, seal.layout],
						),
					);
					await verifyDeployment(s, seal, true);
					const expected = {
						arming: 1,
						tenant_counter: tenants.size,
						account_head: accounts.size,
						history: rows.length,
						tenure_claim: m ? rows.length : 0,
						account_claim: c.source.configuration.user.incarnation ? accounts.size : 0,
						job: 0,
						action: 0,
						invitation: 0,
					};
					for (const [role, count] of Object.entries(expected)) {
						const stored = one(
							await q(
								`SELECT CAST(${s.pg ? "pg_catalog.count" : "count"}(*) AS text) AS n FROM ${rec[role as keyof typeof rec]}`,
								[],
							),
						);
						requireFact(stored.n === String(count));
					}
					return seal;
				},
				true,
			);
		},
	});
}
