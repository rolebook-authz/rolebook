import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
import { postgresAnchor } from "./membership-deployment-anchor-postgres.js";
import { sqliteAnchor } from "./membership-deployment-anchor-sqlite.js";
import type {
	AnchorInspection,
	AnchorInventory,
	AnchorReason,
} from "./membership-deployment-anchor.js";
import {
	invalid,
	readText,
	render,
	requireUtf8,
	statementColumns,
	type Dialect,
	type Row,
} from "./membership-evidence.js";
import { isOid } from "./membership-inspection-postgres-identity.js";
import { fold, integer } from "./membership-inspection-sqlite-metadata.js";
import { planLedgerMigration } from "./membership-ledger-migration-plan.js";
import { quote } from "./tables.js";

const table = "rblm_deployment_anchor";
const schema = "rolebook_membership";
const triggers = Object.freeze([
	"rblm_anchor_no_insert",
	"rblm_anchor_no_update",
	"rblm_anchor_no_delete",
]);
const columns = Object.freeze([
	"deployment_id",
	"ledger_schema",
	"deployment_table",
	"families_table",
	"bindings_table",
	"source",
	"catalog",
]);
const header = Object.freeze(["deployment_id", "status", "source", "catalog"]);
export type LedgerTuple<T = string> = readonly [T, T, T];
export type Refusal = Extract<AnchorInspection, { anchorMatches: false }>;
export type AnchorSpec = ReturnType<typeof specification>;

function specification(c: CapturedBinding) {
	const { ledger, dialect, catalog } = c;
	const names: LedgerTuple = Object.freeze([
		ledger.deployment.name,
		ledger.families.name,
		ledger.bindings.name,
	]);
	const [deployment, families, bindings] = names;
	const placement = ledger.schema === undefined ? {} : { schema: ledger.schema };
	// Validate the migrator's exact reserved names and derived keys without executing it.
	planLedgerMigration({ dialect, ledger: { ...placement, deployment, families, bindings } });
	for (const item of [...catalog.relations, ...catalog.indexes, ...catalog.triggers]) {
		if (
			dialect === "postgres"
				? item.schema === schema || item.name === table
				: fold(item.name) === table || triggers.includes(fold(item.name))
		)
			invalid("Reserved deployment anchor placement");
	}
	if (dialect === "postgres" && c.deploymentId.includes("\0"))
		invalid("Invalid PostgreSQL deployment ID");
	const values = Object.freeze([
		c.deploymentId,
		ledger.schema ?? "main",
		...names,
		c.expectedSource,
		c.expectedCatalog,
	]);
	const enrolled = Object.freeze([c.deploymentId, "enrolled", c.expectedSource, c.expectedCatalog]);
	const qualify = (name: string) =>
		dialect === "postgres"
			? `${quote(ledger.schema as string)}.${quote(name)}`
			: `main.${quote(name)}`;
	const qualified: LedgerTuple = Object.freeze([
		qualify(deployment),
		qualify(families),
		qualify(bindings),
	]);
	return Object.freeze({
		table,
		schema,
		triggers,
		columns,
		header,
		names,
		qualified,
		values,
		enrolled,
		refuse(reason: AnchorReason): Refusal {
			return Object.freeze({ anchorMatches: false, reason });
		},
		refused(refusal: Refusal): AnchorInventory {
			return Object.freeze({ state: "refused", refusal });
		},
		fail(): never {
			throw new ConsistencyUnavailableError("dependency_unavailable");
		},
		projection(engine: Dialect, seal: boolean) {
			const fields = seal ? columns : header;
			const expected = seal ? values : enrolled;
			const parts = statementColumns(engine, false);
			for (const [i, alias] of fields.entries()) {
				const value = expected[i] as string;
				const size = Buffer.byteLength(value);
				const sql =
					engine === "postgres"
						? `CASE WHEN pg_catalog.octet_length(r.${alias}) OPERATOR(pg_catalog.<=) ${size} THEN r.${alias} END`
						: `CASE WHEN typeof(r.${alias})='text' AND octet_length(r.${alias}) <= ${Math.max(size, value.length * 2)} THEN hex(CAST(r.${alias} AS BLOB)) END`;
				parts.push({ sql, alias });
				// Keep an oversized but different value distinct from malformed storage.
				if (seal)
					parts.push({
						sql:
							engine === "postgres"
								? `pg_catalog.octet_length(r.${alias}) OPERATOR(pg_catalog.>) ${size}`
								: `typeof(r.${alias})='text' AND octet_length(r.${alias}) > ${Math.max(size, value.length * 2)}`,
						alias: `rb_long_${alias}`,
					});
			}
			return render(parts);
		},
		compare(
			engine: Dialect,
			rows: readonly Row[],
			seal: boolean,
			oids?: LedgerTuple,
		): AnchorInspection {
			const row = rows[0];
			if (rows.length !== 1 || !row)
				return this.refuse(seal ? "anchor_corrupt" : "deployment_mismatch");
			if (engine === "postgres") requireUtf8(row);
			else if (!["41", "4100", "0041"].includes(row.rb_encoding as string)) this.fail();
			if (
				seal &&
				(integer(row.singleton) !== 1 ||
					integer(row.format_version) !== 1 ||
					(engine === "sqlite" &&
						(integer(row.rb_singleton_int) !== 1 || integer(row.rb_version_int) !== 1)))
			)
				return this.refuse("anchor_corrupt");
			const fields = seal ? columns : header;
			const expected = seal ? values : enrolled;
			for (const [i, key] of fields.entries()) {
				if (seal && engine === "postgres" && i === 5) {
					const stored = [row.deployment_oid, row.families_oid, row.bindings_oid];
					if (!stored.every(isOid)) return this.refuse("anchor_corrupt");
					if (!oids || stored.some((oid, j) => oid !== oids[j]))
						return this.refuse("ledger_mismatch");
				}
				const actual = readText(row, engine, "identifier", key);
				if (actual !== expected[i]) {
					if (!seal) return this.refuse("deployment_mismatch");
					const oversized = row[`rb_long_${key}`];
					if (
						actual === undefined &&
						!(
							row[key] === null &&
							(engine === "postgres" ? oversized === true : integer(oversized) === 1)
						)
					)
						return this.refuse("anchor_corrupt");
					return this.refuse(
						i === 0 ? "deployment_mismatch" : i < 5 ? "ledger_mismatch" : "configuration_mismatch",
					);
				}
			}
			return Object.freeze({ anchorMatches: true });
		},
	});
}

/** Only a future fenced owner may commit a bind. No plan retains a connection. */
export function planDeploymentAnchor(captured: CapturedBinding) {
	const spec = specification(captured);
	const pg = postgresAnchor(spec);
	const db = sqliteAnchor(spec);
	return Object.freeze({
		postgres: pg.inspect,
		sqlite: db.inspect,
		compose: Object.freeze({ ...pg.compose, ...db.compose }),
	});
}
