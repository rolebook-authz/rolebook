import type { QueryExecutor } from "./directory.js";
import { fail, type EnrollmentPlan } from "./membership-enrollment-plan.js";
import {
	encoded,
	factsBudget,
	framing,
	storedBytes,
	STATEMENT_BYTES,
	MAX_BYTES,
	type Encoding,
} from "./membership-enrollment-source.js";
import {
	binder,
	readText,
	render,
	requireUtf8,
	statementColumns,
	type MembershipEvidence,
	type Row,
} from "./membership-evidence.js";
import { integer } from "./membership-inspection-sqlite-metadata.js";
import type { LedgerRole } from "./membership-ledger-migration-plan.js";

type RowQuery = (
	sql: string,
	values: readonly string[],
	target: LedgerRole | "facts",
) => Promise<readonly Row[]>;
type Tuple = readonly (string | null)[];
const fields = {
	deployment: ["deployment_id", "status", "source", "catalog"],
	families: ["deployment_id", "family", "storage", "status"],
	bindings: [
		"deployment_id",
		"tenant_id",
		"subject_type",
		"subject_id",
		"mode",
		"generation",
		"state",
		"membership_incarnation",
		"user_incarnation",
	],
};
const PAGE = 64;

/** Every key and every value, including SQL NULL, is compared. No deployment or status filter
 * may hide a foreign row. Only a matching page advances the verified keyset position. */
export function enrollmentRows(
	plan: EnrollmentPlan,
	source: readonly MembershipEvidence[],
	oids?: ReadonlyMap<string, string>,
	encoding: Encoding = "41",
) {
	const { c } = plan;
	const { dialect, deploymentId, ledger } = c;
	const pg = dialect === "postgres";
	const families = c.catalog.families
		.map((f) => [deploymentId, f.family, f.expectedStorage, "enrolled"])
		.sort((a, b) =>
			Buffer.compare(encoded(a[1] as string, encoding), encoded(b[1] as string, encoding)),
		);
	const expected: Record<LedgerRole, readonly Tuple[]> = {
		deployment: [[deploymentId, "enrolled", c.expectedSource, c.expectedCatalog]],
		families,
		bindings: source.map((e) => [
			deploymentId,
			e.tenantId,
			"user",
			e.userId,
			e.mode,
			"1",
			"active",
			e.mode === "membership-table" ? e.membershipIncarnation : null,
			e.userIncarnation ?? null,
		]),
	};
	const roles = ["deployment", "families", "bindings"] as const;
	const identity = (row: Row, role: LedgerRole) => {
		if (pg && row.rb_tableoid !== oids?.get(`ledger_${role}`)) fail();
	};
	async function insert(q: RowQuery) {
		for (const role of roles) {
			const rows = expected[role];
			for (let offset = 0; offset < rows.length; offset += PAGE) {
				const batch = rows.slice(offset, offset + PAGE);
				const { values, param } = binder(dialect);
				const tuples = batch.map(
					(row) =>
						`(${row
							.map((v, i) =>
								v === null ? "NULL" : fields[role][i] === "generation" ? "1" : param(v),
							)
							.join(",")})`,
				);
				const returned = await q(
					`INSERT INTO ${ledger[role].sql} (${fields[role].join(",")}) VALUES ${tuples.join(",")} RETURNING ${pg ? "tableoid::pg_catalog.text AS rb_tableoid" : "1 AS rb_inserted"}`,
					values,
					role,
				);
				if (returned.length !== batch.length) fail();
				for (const r of returned) {
					identity(r, role);
					if (!pg && integer(r.rb_inserted) !== 1) fail();
				}
			}
		}
	}
	async function compareRows(q: RowQuery) {
		for (const role of roles) {
			const rows = expected[role];
			const columns = statementColumns(dialect, false);
			if (pg) columns.push({ sql: "r.tableoid::pg_catalog.text", alias: "rb_tableoid" });
			let rowBytes = pg ? 18 : 4;
			for (const [i, name] of fields[role].entries()) {
				let size = 1;
				for (const tuple of rows) size = Math.max(size, storedBytes(tuple[i] ?? "", encoding));
				const expr = `r.${name}`;
				if (name === "generation") {
					rowBytes += 20; // signed int64 in decimal
					columns.push({
						sql: pg
							? `${expr}::pg_catalog.text`
							: `CASE WHEN typeof(${expr})='integer' THEN CAST(${expr} AS TEXT) END`,
						alias: name,
					});
					continue;
				}
				rowBytes += size * (pg ? 1 : 2) + 1; // value and NULL flag
				columns.push(
					{
						sql: pg
							? `CASE WHEN pg_catalog.octet_length(${expr}) OPERATOR(pg_catalog.<=) ${size} THEN ${expr} END`
							: `CASE WHEN typeof(${expr})='text' AND octet_length(${expr})<=${size} THEN hex(CAST(${expr} AS BLOB)) END`,
						alias: name,
					},
					{ sql: `(${expr} IS NULL)`, alias: `${name}_null` },
				);
			}
			rowBytes += framing(pg, columns.length);
			const maxReturned = Math.floor((MAX_BYTES - STATEMENT_BYTES) / rowBytes);
			const page = Math.min(role === "deployment" ? 1 : PAGE, maxReturned - 1);
			if (page < 1) return "batch_limit";
			const keys =
				role === "bindings"
					? ["deployment_id", "tenant_id", "subject_type", "subject_id"]
					: role === "families"
						? ["family"]
						: ["deployment_id"];
			const order = keys.map((k) => `r.${k} COLLATE ${pg ? 'pg_catalog."C"' : "BINARY"}`).join(",");
			const tupleSql = (list: string) => (keys.length === 1 ? list : `(${list})`);
			for (let offset = 0; ; offset += page) {
				const { values, param } = binder(dialect);
				const previous = rows[offset - 1];
				const seek = previous
					? `WHERE ${tupleSql(order)} ${pg ? "OPERATOR(pg_catalog.>)" : ">"} ${tupleSql(keys.map((k) => param(previous[fields[role].indexOf(k)] as string)).join(","))}`
					: "";
				const actual = await q(
					`SELECT ${render(columns)} FROM ${pg ? "ONLY " : ""}${ledger[role].sql} AS r ${seek} ORDER BY ${order} LIMIT ${page + 1}`,
					values,
					role,
				);
				if (actual.length !== Math.min(page + 1, rows.length - offset)) return false;
				for (const [j, row] of actual.entries()) {
					identity(row, role);
					if (pg) requireUtf8(row);
					else if (row.rb_encoding !== encoding) fail();
					const tuple = rows[offset + j] as Tuple;
					for (const [i, name] of fields[role].entries()) {
						const value = tuple[i];
						if (name === "generation") {
							if (row[name] !== value) return false;
						} else {
							const missing = pg ? row[`${name}_null`] : integer(row[`${name}_null`]);
							if (missing !== (pg ? value === null : Number(value === null))) return false;
							if (
								value === null
									? row[name] !== null
									: readText(row, dialect, "identifier", name) !== value
							)
								return false;
						}
					}
				}
				if (rows.length - offset <= page) break;
			}
		}
		return true;
	}
	async function verify(q: RowQuery) {
		const comparison = await compareRows(q);
		if (comparison !== true) return comparison;
		const verifier = plan.verifier(oids);
		const facts = factsBudget(c, encoding);
		const executor: QueryExecutor = {
			async query<T extends Record<string, unknown>>(sql: string, values: readonly unknown[] = []) {
				return { rows: (await q(sql, values as readonly string[], "facts")) as readonly T[] };
			},
		};
		for (let i = 0; i < source.length;) {
			const tenantId = (source[i] as MembershipEvidence).tenantId;
			const subjects = [];
			let bytes = facts.header;
			while (subjects.length < PAGE && source[i]?.tenantId === tenantId) {
				const subject = source[i] as MembershipEvidence;
				bytes += facts.subject(subject);
				if (bytes > MAX_BYTES) break;
				i++;
				subjects.push({
					type: "user",
					id: subject.userId,
					expectedGeneration: 1n,
				});
			}
			if (!subjects.length) fail();
			const result = await verifier.verify({ purpose: "read", executor, tenantId, subjects });
			if (!result.verified) return false;
		}
		return true;
	}
	return { insert, verify };
}
