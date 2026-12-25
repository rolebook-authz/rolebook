import { createHash } from "node:crypto";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { CatalogRelation } from "./membership-catalog.js";
import { wellFormed, type Dialect, type Row } from "./membership-evidence.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import type { ReconcileResult } from "./membership-reconciliation.js";
import { quote } from "./tables.js";

export type Reason = Extract<ReconcileResult, { status: "refused" }>["reason"];
export class Refusal extends Error {
	constructor(
		readonly reason: Reason,
		cause?: unknown,
	) {
		super(reason, cause === undefined ? undefined : { cause });
	}
}
export function requireFact(value: unknown, reason: Reason = "unproven"): asserts value {
	if (!value) throw new Refusal(reason);
}
export function one(rows: readonly Row[], reason: Reason = "unproven"): Row {
	requireFact(rows.length === 1 && rows[0], reason);
	return rows[0];
}
export const max = 9223372036854775807n;
export function decimal(value: unknown, zero = false): bigint {
	requireFact(typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value));
	const n = BigInt(value);
	requireFact(n <= max && (zero || n > 0n));
	return n;
}
export function opaque(
	value: unknown,
	bound: number | "invitation" = 128,
): asserts value is string {
	requireFact(
		wellFormed(value) &&
			value.length <= (bound === "invitation" ? 128 : bound) &&
			(bound !== "invitation" || !value.includes(".")) &&
			!value.includes("\0") &&
			!value.startsWith("\uFEFF"),
	);
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// SQLite may return replacement characters for malformed TEXT. Check the
// original bytes before trusting a value or binding it back to SQL.
function strictSqliteText(hex: unknown, actual: unknown): string {
	requireFact(
		typeof hex === "string" && typeof actual === "string" && hex.length > 0 && hex.length % 2 === 0,
	);
	let decoded: string;
	try {
		decoded = utf8.decode(Buffer.from(hex, "hex"));
	} catch {
		throw new Refusal("unproven");
	}
	requireFact(decoded === actual);
	return decoded;
}

export function bytes(a: string, b: string) {
	return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

// Explicit tags and byte lengths keep NULL, empty text and field boundaries distinct.
export function digestWriter(domain: string) {
	const hash = createHash("sha256").update(`rolebook/reconciliation/v1/${domain}\0`);
	return {
		append(fields: Iterable<string | null>) {
			for (const field of fields) {
				if (field === null) hash.update("N");
				else hash.update(`T${Buffer.byteLength(field)}:`).update(field);
			}
		},
		finish() {
			return hash.digest("hex");
		},
	};
}
export function digest(domain: string, fields: Iterable<string | null>) {
	const writer = digestWriter(domain);
	writer.append(fields);
	return writer.finish();
}
export function table(r: Pick<CatalogRelation, "schema" | "name">) {
	return `${quote(r.schema)}.${quote(r.name)}`;
}
/**
 * One sealed relation: Rolebook-owned (`columns` `null`, every column and attachment sealed) or
 * application-owned (`content === "application_data"`), sealed through exactly the columns
 * Rolebook reads: the source user's ID, incarnation and eligibility column; the membership's
 * tenant, subject, tenure and eligibility column; a resource's tenant, ID, resource-version and
 * sharing-revision columns.
 */
export interface SealedRelation {
	readonly schema: string;
	readonly name: string;
	readonly columns: readonly string[] | null;
}

export function sealedRelations(c: CapturedBinding): readonly SealedRelation[] {
	const { user, membership } = c.source.configuration;
	return c.catalog.relations.map((r) => {
		if (r.content !== "application_data") return { schema: r.schema, name: r.name, columns: null };
		let columns: (string | null | undefined)[];
		if (r.role === "source_user") columns = [user.id, user.incarnation, user.eligibility?.column];
		else if (r.role === "source_membership" && membership)
			columns = [
				membership.tenant,
				membership.subject,
				membership.tenure,
				membership.eligibility?.column,
			];
		else {
			const family = c.catalog.families.find((f) => f.family === r.family);
			requireFact(r.role === "resource" && family);
			const { storage } = family;
			columns = [
				storage.tenantColumn,
				storage.idColumn,
				storage.resourceVersionColumn,
				storage.sharingRevisionColumn,
			];
		}
		const names = [...new Set(columns.filter((n): n is string => typeof n === "string"))];
		return { schema: r.schema, name: r.name, columns: names };
	});
}

export interface Seal {
	readonly epoch: string;
	readonly layout: string;
	readonly count: string;
	readonly witness: string;
}
export interface Session {
	readonly c: CapturedBinding;
	readonly q: InspectionQuery;
	readonly rec: Record<Relation, string>;
	readonly pg: boolean;
	readonly strictSqliteText: typeof strictSqliteText;
	readonly textColumns: (
		required: readonly string[],
		nullable?: readonly string[],
		expressions?: Readonly<Record<string, string>>,
	) => { readonly sql: string; readonly query: InspectionQuery };
	readonly share: string;
	readonly update: string;
	readonly order: string;
	readonly now: string;
}

// The one arming singleton gives every key in this reserved namespace its installation and epoch.
// A second epoch requires a different, independently provisioned installation.
const definitions = {
	arming:
		"singleton+ format_version+ deployment_id restore_epoch initial_count# sha256_digest layout_digest | singleton",
	tenant_counter: "tenant_id revision# | tenant_id",
	account_head: "subject_id current_u? proposed_u? state revision# | subject_id",
	history:
		"tenant_id subject_id generation+ phase tenure? account? operation_id proof actor actor_generation+ recorded_at | tenant_id subject_id generation phase operation_id",
	// Only fixed-size digests enter the claim keys. Keep the full values for exact comparisons.
	tenure_claim:
		"tenant_id subject_id tenure_digest tenure generation+ operation_id | tenant_id subject_id tenure_digest",
	account_claim: "subject_id account_digest account operation_id | subject_id account_digest",
	job: "tenant_id subject_id old_generation+ origin operation_id fingerprint intent old_m? old_u? next_m? next_u? proof actor actor_generation+ state revision+ started_at | tenant_id operation_id",
	action:
		"tenant_id family resource_id namespace native_key operation_id digest actor actor_generation+ subject_id subject_generation+ incarnation version expected_revision# kind target state result_revision? event_id? native_fingerprint? | tenant_id family resource_id namespace native_key | tenant_id operation_id family resource_id incarnation kind target expected_revision",
	invitation:
		"tenant_id family resource_id incarnation invitation_id issuer issuer_generation+ recipient recipient_generation+ issue_key settlement? | tenant_id family resource_id incarnation invitation_id",
} as const;
type Relation = keyof typeof definitions;
export const relations = Object.freeze(Object.keys(definitions) as Relation[]);
export function session(c: CapturedBinding, driver: InspectionQuery): Session {
	requireFact(c.source && c.ledger && typeof driver === "function");
	const pg = c.dialect === "postgres";
	const rec = {} as Record<Relation, string>;
	for (const role of relations)
		rec[role] = table({
			schema: pg ? "rolebook_reconciliation" : "main",
			name: `rblm_rec_${role}`,
		});
	const q: InspectionQuery = async (sql, values) => {
		let index = 0;
		const text = pg ? sql.replaceAll("?", () => `$${++index}`) : sql;
		const rows = await driver(text, values);
		requireFact(Array.isArray(rows));
		return rows;
	};
	// Keep the projection and byte checks together. Only SQL NULL in a nullable
	// column may bypass decoding. Expressions are internal SQL, including casts
	// whose exact result must also be the input to hex().
	const textColumns: Session["textColumns"] = (required, nullable = [], expressions = {}) => {
		const names = [...required, ...nullable];
		const fields = names.map((name) =>
			expressions[name] ? `${expressions[name]} AS ${name}` : name,
		);
		if (!pg)
			for (const name of names) fields.push(`hex(${expressions[name] ?? name}) AS ${name}_hex`);
		const query: InspectionQuery = async (statement, values) => {
			const rows = await q(statement, values);
			if (!pg)
				for (const row of rows)
					for (const name of names) {
						if (row[name] === null && nullable.includes(name)) continue;
						strictSqliteText(row[`${name}_hex`], row[name]);
					}
			return rows;
		};
		return { sql: fields.join(","), query };
	};
	return Object.freeze({
		c,
		pg,
		strictSqliteText,
		rec: Object.freeze(rec),
		share: pg ? " FOR SHARE OF r" : "",
		update: pg ? " FOR UPDATE OF r" : "",
		order: pg ? ' COLLATE pg_catalog."C", r.ctid' : " COLLATE BINARY",
		now: pg ? "CAST(pg_catalog.clock_timestamp() AS text)" : "strftime('%Y-%m-%dT%H:%M:%fZ','now')",
		q,
		textColumns,
	});
}

export function layout(s: Session) {
	const statements: string[] = [];
	const eq = s.pg ? " OPERATOR(pg_catalog.=) " : "=";
	const length = s.pg ? "pg_catalog.length" : "length";
	const ne = s.pg ? " OPERATOR(pg_catalog.<>) " : " <> ";
	if (s.pg)
		statements.push(
			'CREATE SCHEMA "rolebook_reconciliation"',
			`CREATE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"() RETURNS pg_catalog.trigger LANGUAGE plpgsql SET search_path=pg_catalog, pg_temp AS $$ BEGIN RAISE EXCEPTION 'immutable reconciliation record'; END $$`,
		);
	for (const name of relations) {
		const [fields, ...keys] = definitions[name].split(" | ");
		const columns = (fields as string).split(" ").map((field) => {
			const col = field.replace(/[?+#]$/, "");
			if (field.endsWith("+") || field.endsWith("#")) {
				const op = field.endsWith("+") ? ">" : ">=";
				return `${col} ${s.pg ? "pg_catalog.int8" : "INTEGER"} NOT NULL CHECK (${col} ${s.pg ? `OPERATOR(pg_catalog.${op})` : op} 0)`;
			}
			return (
				col +
				(s.pg ? ' pg_catalog.text COLLATE pg_catalog."C"' : " TEXT COLLATE BINARY") +
				(field.endsWith("?") ? "" : ` NOT NULL CHECK (${col}${ne}'')`)
			);
		});
		for (const [i, key] of keys.entries())
			columns.push(`${i ? "UNIQUE" : "PRIMARY KEY"} (${key.replaceAll(" ", ",")})`);
		if (name === "arming")
			columns.push(
				`CHECK (singleton${eq}1 AND format_version${eq}1 AND ${length}(sha256_digest)${eq}64 AND ${length}(layout_digest)${eq}64)`,
			);
		if (name === "tenure_claim") columns.push(`CHECK (${length}(tenure_digest)${eq}64)`);
		if (name === "account_claim") columns.push(`CHECK (${length}(account_digest)${eq}64)`);
		if (name === "account_head")
			columns.push(
				`CHECK ((state${eq}'active' AND proposed_u IS NULL) OR (state${eq}'frozen' AND proposed_u IS NOT NULL))`,
			);
		if (name === "job")
			columns.push(
				`CHECK (origin IN ('active','retired') AND intent IN ('replace','remove','rejoin') AND ((state${eq}'pending' AND revision${eq}1) OR (state IN ('retired','rebound','superseded') AND revision${eq}2)))`,
			);
		if (name === "action")
			columns.push(
				`CHECK ((namespace${eq}'mutation' AND kind NOT IN ('delete','move'))
 OR (namespace${eq}'lifecycle:delete' AND kind${eq}'delete')
 OR (namespace${eq}'lifecycle:move' AND kind${eq}'move'))`,
				`CHECK ((state IN ('pending','void') AND result_revision IS NULL AND event_id IS NULL AND native_fingerprint IS NULL)
 OR (state${eq}'committed' AND result_revision IS NOT NULL AND native_fingerprint IS NOT NULL
 AND result_revision${ne}'' AND native_fingerprint${ne}''
 AND ((event_id IS NOT NULL AND event_id${ne}'') OR (event_id IS NULL AND namespace${eq}'mutation'
 AND kind${eq}'transferOwnership' AND result_revision${eq}CAST(expected_revision AS ${s.pg ? "pg_catalog.text" : "text"})))))`,
			);
		if (name === "history") columns.push("CHECK (phase IN ('admit','retire','block','rejoin'))");
		const target = s.rec[name];
		statements.push(
			`CREATE TABLE ${target} (${columns.join(", ")})${s.pg ? "" : " STRICT, WITHOUT ROWID"}`,
		);
		if (name === "job")
			statements.push(
				`CREATE UNIQUE INDEX ${s.pg ? "" : "main."}rblm_rec_job_one_pending ON ${s.pg ? target : "rblm_rec_job"} (tenant_id,subject_id) WHERE ${s.pg ? "state OPERATOR(pg_catalog.=) 'pending'::pg_catalog.text" : "state='pending'"}`,
			);
		const immutable = ["arming", "history", "tenure_claim", "account_claim"].includes(name);
		const events = immutable ? ["DELETE", "UPDATE"] : ["DELETE"];
		if (s.pg)
			statements.push(
				`CREATE TRIGGER rblm_rec_guard BEFORE ${events.join(" OR ")} OR TRUNCATE ON ${target} FOR EACH STATEMENT EXECUTE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"()`,
			);
		else
			for (const event of events)
				statements.push(
					`CREATE TRIGGER main.rblm_rec_${name}_no_${event.toLowerCase()} BEFORE ${event} ON "rblm_rec_${name}" BEGIN SELECT RAISE(ABORT,'immutable reconciliation record'); END`,
				);
		// Column guards protect proposal and attribution independently from the phase CAS.
		if (!immutable) {
			const mutable =
				name === "account_head"
					? ["current_u", "proposed_u", "state", "revision"]
					: name === "job"
						? ["state", "revision"]
						: name === "action"
							? ["state", "result_revision", "event_id", "native_fingerprint"]
							: name === "invitation"
								? ["settlement"]
								: ["revision"];
			const fixed = (fields as string)
				.replaceAll(/[+#?]/g, "")
				.split(" ")
				.filter((field) => !mutable.includes(field));
			const changed = fixed.map((field) => `OLD.${field} IS DISTINCT FROM NEW.${field}`);
			if (name === "job") changed.push(`OLD.state${ne}'pending' OR NEW.state${eq}'pending'`);
			if (name === "action")
				changed.push(`OLD.state${ne}'pending' OR NEW.state NOT IN ('committed','void')`);
			if (name === "invitation")
				changed.push("OLD.settlement IS NOT NULL OR NEW.settlement IS NULL");
			if (name === "tenant_counter" || name === "account_head" || name === "job")
				changed.push(
					s.pg
						? `NEW.revision${ne}(OLD.revision OPERATOR(pg_catalog.+) 1)`
						: "NEW.revision <> OLD.revision + 1",
				);
			const condition = changed.join(" OR ");
			statements.push(
				s.pg
					? `CREATE TRIGGER rblm_rec_transition BEFORE UPDATE ON ${target} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"()`
					: `CREATE TRIGGER main.rblm_rec_${name}_transition BEFORE UPDATE ON "rblm_rec_${name}" WHEN ${condition} BEGIN SELECT RAISE(ABORT,'invalid reconciliation transition'); END`,
			);
		}
		if (!s.pg) {
			// SQLite REPLACE may bypass DELETE triggers when recursive_triggers is off.
			const conflicts = keys.map((key) =>
				key
					.split(" ")
					.map((field) => `${field}=NEW.${field}`)
					.join(" AND "),
			);
			if (name === "job")
				conflicts.push(
					"NEW.state='pending' AND state='pending' AND tenant_id=NEW.tenant_id AND subject_id=NEW.subject_id",
				);
			statements.push(
				`CREATE TRIGGER main.rblm_rec_${name}_no_replace BEFORE INSERT ON "rblm_rec_${name}" WHEN EXISTS(SELECT 1 FROM "rblm_rec_${name}" WHERE ${conflicts.join(" OR ")}) BEGIN SELECT RAISE(ABORT,'duplicate reconciliation key'); END`,
			);
		}
	}
	return statements;
}

export function namespace(dialect: Dialect) {
	return dialect === "postgres" ? '"rolebook_membership"' : '"main"';
}
