import { MAX_OPAQUE_ID_LENGTH } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
import { fail } from "./membership-enrollment-plan.js";
import {
	binder,
	projection,
	readText,
	render,
	requireUtf8,
	statementColumns,
	wellFormed,
	type Column,
	type EligibilityConfiguration,
	type MembershipEvidence,
	type Row,
} from "./membership-evidence.js";
import { integer, type InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

const PAGE = 64;
const MAX_KEYS = 100_000;
export const MAX_BYTES = 64 * 1024 * 1024;
const MAX_INCARNATION = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Key = readonly [tenant: string, subject: string];

// Sharing passes identifiers to the driver directly. Bun may strip a leading byte order
// mark or use its byte-swapped spelling to reinterpret the rest of a UTF-16 binding.
function validId(id: string | undefined, pg: boolean): id is string {
	return (
		wellFormed(id) &&
		id.length <= MAX_OPAQUE_ID_LENGTH &&
		!id.includes("\0") &&
		(pg || (!id.startsWith("\uFEFF") && !id.startsWith("\uFFFE")))
	);
}

export type Encoding = "41" | "4100" | "0041";
export function encoded(value: string, encoding: Encoding) {
	const bytes = Buffer.from(value, encoding === "41" ? "utf8" : "utf16le");
	return encoding === "0041" ? bytes.swap16() : bytes;
}

export function storedBytes(value: string, encoding: Encoding) {
	return encoding === "41" ? Buffer.byteLength(value) : value.length * 2;
}

// PostgreSQL v3 DataRow includes the tag, length, field count and a length for every
// field (even NULL). Reserve RowDescription, command completion and ReadyForQuery separately.
export const STATEMENT_BYTES = 4096;
export function framing(pg: boolean, columns: number) {
	return pg ? 7 + 4 * columns : 0;
}

export function projectionsFit(c: CapturedBinding, encoding: Encoding) {
	const pg = c.dialect === "postgres";
	const { ledger, deploymentId, expectedSource, expectedCatalog } = c;
	if (factsBudget(c, encoding).header > MAX_BYTES) return false;
	// The shared anchor reader guards SQLite fields for either UTF-8 or UTF-16.
	// Its two LIMIT 2 reads must fit even when a foreign lookahead row is present.
	const width = (v: string) =>
		pg ? Buffer.byteLength(v) : 2 * Math.max(Buffer.byteLength(v), v.length * 2);
	const common = width(deploymentId) + width(expectedSource) + width(expectedCatalog);
	const metadata = pg ? 8 + 10 : 4; // encoding probes and tableoid
	const deployment = common + width("enrolled") + metadata + 4 + framing(pg, 11);
	const names = [
		ledger.schema ?? "main",
		ledger.deployment.name,
		ledger.families.name,
		ledger.bindings.name,
	];
	// Seven long flags, singleton/version, then three OIDs or two SQLite type flags.
	const anchor =
		common +
		names.reduce((sum, v) => sum + width(v), 0) +
		metadata +
		7 +
		(pg ? 12 + 30 : 40 + 2) +
		framing(pg, 22);
	return STATEMENT_BYTES + 2 * Math.max(deployment, anchor) <= MAX_BYTES;
}

// The fenced source and exact ledger comparison guarantee one row per branch.
// Charge the deployment (including its serialized predicates) once per statement,
// and the matching eligibility values once per subject. Fixed allowances cover
// JSON keys, delimiters, flags, OIDs, generation, statuses and statement metadata.
export function factsBudget(c: CapturedBinding, encoding: Encoding) {
	const wire = (value: string) =>
		c.dialect === "postgres"
			? Buffer.byteLength(JSON.stringify(value))
			: 2 * storedBytes(value, encoding);
	const deployment = wire(c.deploymentId);
	// Up to 132 columns in the facts statement need a larger RowDescription reserve.
	let header =
		64 * 1024 +
		2 * STATEMENT_BYTES +
		framing(c.dialect === "postgres", 4) +
		deployment +
		wire(c.expectedSource) +
		wire(c.expectedCatalog);
	for (const f of c.catalog.families)
		header += 512 + deployment + wire(f.family) + wire(f.expectedStorage);
	const { user, membership } = c.source.configuration;
	let fixed = 2048 + deployment + (c.dialect === "postgres" ? 8 : 0); // two aggregate fields
	for (const value of [user.eligibility?.equals, membership?.eligibility?.equals])
		if (typeof value === "string") fixed += wire(value);
	return {
		header,
		subject(e: MembershipEvidence) {
			// Binding and user both carry the ID. A membership repeats ID and tenant.
			let bytes = fixed + wire(e.tenantId) + 2 * wire(e.userId);
			if (e.userIncarnation !== undefined) bytes += 2 * wire(e.userIncarnation);
			if (e.mode === "membership-table")
				bytes += wire(e.tenantId) + wire(e.userId) + 2 * wire(e.membershipIncarnation);
			return bytes;
		},
	};
}

function compare(a: Key, b: Key, encoding: Encoding) {
	return (
		Buffer.compare(encoded(a[0], encoding), encoded(b[0], encoding)) ||
		Buffer.compare(encoded(a[1], encoding), encoded(b[1], encoding))
	);
}

/** A unique source key is a schema precondition. Never lose orphans, NULLs or suspended rows
 * through a join or filter. The checked lookahead must be the next page's first key. */
export async function scanSource(
	c: CapturedBinding,
	q: InspectionQuery,
	oids?: ReadonlyMap<string, string>,
	encoding: Encoding = "41",
): Promise<MembershipEvidence[] | "source_invalid" | "batch_limit"> {
	const { source, dialect } = c;
	const pg = dialect === "postgres";
	const { user, membership: m, tenantId: pinned } = source.configuration;
	const table = source.relations;
	const length = (value: string) => storedBytes(value, encoding);
	let facts: ReturnType<typeof factsBudget> | undefined;
	const wireFactor = pg ? 1 : 2;
	const available = MAX_BYTES - STATEMENT_BYTES;
	const metadata = statementColumns(dialect, false);
	const identifiers: Column[] = [];
	const columns: Column[] = [];
	const projections: Array<(remaining: number, wireCap: number) => Column[]> = [];
	const lengths: string[] = [];
	let projectedFields = 0;
	let joinedId = "";
	let rowMaxBytes = 0;
	let oversized = false;
	const text = (expr: string, alias: string, max: number, identifier = false) => {
		rowMaxBytes += max;
		const octets = pg
			? `pg_catalog.octet_length(${expr}::pg_catalog.text)`
			: `octet_length(${expr})`;
		// In membership mode the joined user ID repeats the subject key.
		const term = pg ? `COALESCE(${octets},0)::pg_catalog.int8` : `COALESCE(${octets},0)`;
		if (m && alias === "u_id") joinedId = term;
		else lengths.push(term);

		const parts = projection(dialect, identifier ? "identifier" : "text", expr, alias);
		projectedFields += parts.length + 2; // long and NULL flags
		const first = parts[0] as Column;
		const greater = pg ? "OPERATOR(pg_catalog.>)" : ">";
		const guarded = (size: string) => [
			{ sql: `CASE WHEN ${size} THEN NULL ELSE ${first.sql} END`, alias },
			...parts.slice(1),
			{ sql: `COALESCE(${size},${pg ? "false" : "0"})`, alias: `${alias}_long` },
		];
		if (identifier) identifiers.push(...guarded(`${octets} ${greater} ${max}`));
		projections.push((remaining, wireCap) => {
			const cap = Math.min(remaining, wireCap);
			let size = `${octets} ${greater} ${Math.min(max, cap)}`;
			if (rowMaxBytes > cap) {
				const plus = pg ? " OPERATOR(pg_catalog.+) " : " + ";
				const total = lengths.join(plus);
				size += ` OR (${total}) ${greater} ${cap}`;
				// The repeated ID consumes wire space even though it counts only once decoded.
				if (joinedId && rowMaxBytes > wireCap)
					size += ` OR (${total}${plus}${joinedId}) ${greater} ${wireCap}`;
			}
			return [...guarded(size), { sql: `(${expr} IS NULL)`, alias: `${alias}_null` }];
		});
	};
	const predicate = (alias: string, check: EligibilityConfiguration | null) => {
		if (!check) return;
		const expr = `${alias}.${quote(check.column)}`;
		const name = `${alias}_eligible`;
		if (typeof check.equals === "string") {
			const size = length(check.equals);
			if (size > MAX_BYTES) oversized = true;
			text(expr, name, Math.min(MAX_BYTES, Math.max(MAX_INCARNATION, size)));
		} else
			columns.push(...projection(dialect, "boolean", expr, name), {
				sql: `(${expr} IS NULL)`,
				alias: `${name}_null`,
			});
	};
	const u = `u.${quote(user.id)}`;
	text(u, "u_id", MAX_OPAQUE_ID_LENGTH * 4, true);
	if (user.incarnation) text(`u.${quote(user.incarnation)}`, "u_incarnation", MAX_INCARNATION);
	predicate("u", user.eligibility);
	const only = pg ? "ONLY " : "";
	let from = `${only}${table.user.table} AS u`;
	let keys = [u];
	if (pg) metadata.push({ sql: "u.tableoid::pg_catalog.text", alias: "rb_user_oid" });
	if (m && table.membership) {
		const tenant = `m.${quote(m.tenant)}`;
		const subject = `m.${quote(m.subject)}`;
		keys = [tenant, subject];
		text(tenant, "m_tenant", MAX_OPAQUE_ID_LENGTH * 4, true);
		text(subject, "m_subject", MAX_OPAQUE_ID_LENGTH * 4, true);
		text(`m.${quote(m.tenure)}`, "m_tenure", MAX_INCARNATION);
		predicate("m", m.eligibility);
		if (pg) metadata.push({ sql: "m.tableoid::pg_catalog.text", alias: "rb_member_oid" });
		from = `${only}${table.membership.table} AS m LEFT JOIN ${from} ON ${subject} ${pg ? "OPERATOR(pg_catalog.=)" : "="} ${u}`;
	}
	if (oversized) return "batch_limit";
	const selectedCount = columns.length + projectedFields;
	// Every selected field other than the variable-width texts is a one-byte flag.
	const rowMetaWire =
		(pg ? 8 + (m ? 20 : 10) : 4) +
		selectedCount -
		projections.length +
		framing(pg, metadata.length + selectedCount);
	const order = keys
		.map((key) => (pg ? `${key}::pg_catalog.text COLLATE pg_catalog."C"` : `${key} COLLATE BINARY`))
		.join(",");
	const flag = (r: Row, key: string) => {
		const v = pg ? r[key] : integer(r[key]);
		if (v === (pg ? true : 1)) return true;
		if (v === (pg ? false : 0)) return false;
		return fail();
	};
	const validTenant = (value: string | undefined): value is string =>
		validId(value, pg) && (c.catalog.tenantSqlType !== "uuid" || UUID.test(value));
	if (pinned !== null && !validTenant(pinned)) return "source_invalid";
	const result: MembershipEvidence[] = [];
	let count = 0,
		bytes = 0;
	let last: Key | undefined, lookahead: Key | undefined;
	const page = (selected: Column[], limit: number) => {
		const { param, values } = binder(dialect);
		const seek = last
			? `WHERE (${order}) ${pg ? "OPERATOR(pg_catalog.>)" : ">"} (${(m ? last : [last[1]]).map((v) => (pg ? `${param(v)}::pg_catalog.text` : param(v))).join(",")})`
			: "";
		return q(
			`SELECT ${render([...metadata, ...selected])} FROM ${from} ${seek} ORDER BY ${order} LIMIT ${limit}`,
			values,
		);
	};
	const readKey = (row: Row): Key | "batch_limit" | "source_invalid" => {
		if (pg) {
			requireUtf8(row);
			if (
				(m && row.rb_member_oid !== oids?.get("source_membership")) ||
				(row.rb_user_oid === null
					? !m || row.u_id !== null
					: row.rb_user_oid !== oids?.get("source_user"))
			)
				fail();
		} else if (row.rb_encoding !== encoding) fail();
		if (
			flag(row, "u_id_long") ||
			(m && (flag(row, "m_tenant_long") || flag(row, "m_subject_long")))
		)
			return "batch_limit";
		const tenant = pinned ?? readText(row, dialect, "identifier", "m_tenant");
		const id = readText(row, dialect, "identifier", m ? "m_subject" : "u_id");
		if (
			!validTenant(tenant) ||
			!validId(id, pg) ||
			readText(row, dialect, "identifier", "u_id") !== id
		)
			return "source_invalid";
		const key: Key = [tenant, id];
		return last && compare(last, key, encoding) >= 0 ? "source_invalid" : key;
	};
	for (;;) {
		const remaining = MAX_BYTES - bytes;
		const pageLimit = Math.max(
			1,
			Math.min(
				PAGE,
				Math.floor(Math.max(1, remaining) / Math.max(1, rowMaxBytes)),
				Math.floor(available / (rowMaxBytes * wireFactor + rowMetaWire)),
			),
		);
		const wireCap = Math.floor((available - pageLimit * rowMetaWire) / (pageLimit * wireFactor));
		const rows = await page(
			[...columns, ...projections.flatMap((project) => project(remaining, wireCap))],
			pageLimit,
		);
		if (rows.length > pageLimit || (lookahead && !rows.length)) fail();
		for (const row of rows) {
			const key = readKey(row);
			if (typeof key === "string") return key;
			if (lookahead && compare(lookahead, key, encoding) !== 0) return "source_invalid";
			lookahead = undefined;
			const [tenant, id] = key;
			last = key;
			if (++count > MAX_KEYS) return "batch_limit";
			bytes += length(tenant) + length(id);
			let eligible = true;
			for (const [name, check] of [
				["u_eligible", user.eligibility],
				["m_eligible", m?.eligibility],
			] as const) {
				if (!check) continue;
				if (flag(row, `${name}_null`)) {
					eligible = false;
					continue;
				}
				if (typeof check.equals === "boolean") {
					const value = pg ? row[name] : integer(row[name]);
					if (
						pg
							? typeof value !== "boolean" || row[`${name}_typed`] !== true
							: value !== 0 && value !== 1
					)
						return "source_invalid";
					if (Boolean(value) !== check.equals) eligible = false;
				} else {
					if (flag(row, `${name}_long`)) return "batch_limit";
					const actual = readText(row, dialect, "text", name);
					if (actual === undefined) return "source_invalid";
					bytes += length(actual);
					if (actual !== check.equals) eligible = false;
				}
			}
			for (const name of ["u_incarnation", "m_tenure"]) {
				if (name === "u_incarnation" ? !user.incarnation : !m) continue;
				if (flag(row, `${name}_null`)) continue;
				if (flag(row, `${name}_long`)) return "batch_limit";
				const actual = readText(row, dialect, "text", name);
				if (actual === undefined) return "source_invalid";
				bytes += length(actual);
			}
			if (bytes > MAX_BYTES) return "batch_limit";
			if (!eligible) continue;
			const evidence = source.interpret(row, tenant, id);
			if (!evidence) return "source_invalid";
			facts ??= factsBudget(c, encoding);
			if (facts.header + facts.subject(evidence) > MAX_BYTES) return "batch_limit";
			result.push(evidence);
		}
		if (rows.length < pageLimit) return result;
		const next = await page(identifiers, 1);
		if (next.length > 1) fail();
		if (!next[0]) return result;
		const key = readKey(next[0]);
		if (typeof key === "string") return key;
		lookahead = key;
	}
}
