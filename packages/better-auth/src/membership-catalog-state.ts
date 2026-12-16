import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the deterministic state partition and the presence probes of the
 * 1B.2d.3 combined catalog inspection. Pure: no connection or transaction; the probes consume only
 * the statement function the owner of the one rollback-only transaction supplies.
 *
 * The observation is global: across all tenants, deployment IDs and families, with no join, no
 * filter (eligibility, expiry, generation, status, revision) and no ordering. Each probe reads at
 * most one row and no application value: PostgreSQL through the read guard's identity projection
 * alone (`LIMIT 1`), SQLite `SELECT 1 AS rb_present FROM main."<table>" LIMIT 1`. A row with a
 * zero, negative or malformed revision counts exactly like any other row.
 *
 * Order, always complete (every probe runs, for one fixed trace): every resource in sorted family
 * order, then the state roles: the three ledgers; the controls in structure order without the
 * descriptor profile (a registry) and, on PostgreSQL, the tenant key codec (a seed evaluated by the
 * seed phase, whose existing-state finding takes its position here); then each sorted family's
 * owner, member, invitation, audit, idempotency, lifecycle, revision floor and import receipt.
 * Construction asserts every planned relation falls in exactly one class: source, resource, state,
 * seed or registry.
 */
import type { CapturedBinding } from "./membership-binding-config.js";
import type { CatalogRelation, CatalogRelationRole } from "./membership-catalog.js";
import { invalid } from "./membership-evidence.js";
import type { PgReadGuard, PgReadTarget } from "./membership-inspection-postgres-reads.js";
import { type InspectionQuery, integer } from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

/** One planned relation the state phase probes. */
export interface StateProbe {
	readonly relation: CatalogRelationRole;
	readonly familyIndex: number | null;
	readonly schema: string;
	readonly name: string;
}

/** The state partition: resources, then state roles (with the codec's position marked). */
export interface StatePlan {
	readonly resources: readonly StateProbe[];
	readonly state: readonly (StateProbe | "codec")[];
}

/** Presence: the first populated resource and the first nonempty state role, if any. */
export interface StateObservation {
	readonly resourceRows: boolean;
	readonly firstResource: number | null;
	readonly firstState: {
		readonly relation: CatalogRelationRole;
		readonly familyIndex: number | null;
	} | null;
	readonly firstNonLedgerState: StateObservation["firstState"];
	readonly deploymentPresent: boolean;
	readonly familiesPresent: boolean;
	readonly bindingsPresent: boolean;
}

const LEDGERS: readonly CatalogRelationRole[] = [
	"ledger_deployment",
	"ledger_families",
	"ledger_bindings",
];
const FAMILY_STATE = [
	"owner",
	"member",
	"invitation",
	"audit",
	"idempotency",
	"lifecycle",
	"revisionFloor",
	"importReceipt",
] as const;
const STATE_CONTENT = new Set(["ledger_state", "authority_state", "retry_state", "history"]);

/**
 * The state partition of the captured plan. Every planned relation must fall in exactly one
 * class; any relation outside them, or covered twice, is a configuration error here.
 */
export function planState(captured: CapturedBinding): StatePlan {
	const plan = captured.catalog;
	const probe = (relation: CatalogRelation, familyIndex: number | null): StateProbe =>
		Object.freeze({
			relation: relation.role,
			familyIndex,
			schema: relation.schema,
			name: relation.name,
		});
	const byRole = new Map<CatalogRelationRole, CatalogRelation>();
	for (const relation of plan.relations)
		if (relation.family === null) byRole.set(relation.role, relation);
	const resources = plan.families.map((family, index) => probe(family.resource, index));
	const state: (StateProbe | "codec")[] = [];
	for (const role of LEDGERS) {
		const relation = byRole.get(role);
		if (relation === undefined) invalid(`the catalog plan has no ${role} relation`);
		state.push(probe(relation, null));
	}
	for (const relation of plan.relations) {
		if (relation.family !== null || !relation.role.startsWith("control_")) continue;
		if (relation.content === "exact_registration") continue;
		if (relation.content === "migration_seed") state.push("codec");
		else state.push(probe(relation, null));
	}
	plan.families.forEach((family, index) => {
		for (const role of FAMILY_STATE) state.push(probe(family.sharing[role], index));
	});
	assertCoverage(captured, resources, state);
	return Object.freeze({ resources: Object.freeze(resources), state: Object.freeze(state) });
}

/** Exact coverage: each relation once, in its class by content and role. */
function assertCoverage(
	captured: CapturedBinding,
	resources: readonly StateProbe[],
	state: readonly (StateProbe | "codec")[],
): void {
	const plan = captured.catalog;
	const key = (schema: string, name: string) => `${schema}\0${name}`;
	const covered = new Map<string, string>();
	const cover = (schema: string, name: string, what: string) => {
		if (covered.has(key(schema, name)))
			invalid("the catalog inspection covers a planned relation twice");
		covered.set(key(schema, name), what);
	};
	for (const entry of resources) cover(entry.schema, entry.name, "resource");
	for (const entry of state) if (entry !== "codec") cover(entry.schema, entry.name, "state");
	for (const relation of plan.relations) {
		const what = covered.get(key(relation.schema, relation.name));
		const expected = relation.role.startsWith("source_")
			? undefined
			: relation.role === "resource"
				? "resource"
				: STATE_CONTENT.has(relation.content)
					? "state"
					: undefined;
		if (what !== expected)
			invalid("the catalog inspection does not cover the planned state exactly");
		if (
			expected === undefined &&
			!relation.role.startsWith("source_") &&
			relation.content !== "exact_registration" &&
			relation.content !== "migration_seed"
		)
			invalid("the catalog inspection does not cover the planned state exactly");
	}
	const seeds = plan.relations.filter((relation) => relation.content === "migration_seed");
	const codecs = state.filter((entry) => entry === "codec").length;
	const expectedSeeds = captured.dialect === "postgres" ? 2 : 0;
	if (seeds.length !== expectedSeeds || codecs !== expectedSeeds / 2)
		invalid("the catalog inspection does not cover the planned seeds exactly");
	if (covered.size !== resources.length + state.length - codecs)
		invalid("the catalog inspection does not cover the planned state exactly");
}

/** Where each probe reads: a PostgreSQL guarded target, or a SQLite `main` table name. */
export type ProbeTarget =
	| { readonly dialect: "postgres"; readonly target: PgReadTarget }
	| { readonly dialect: "sqlite"; readonly name: string };

/** Whether one table holds any row, by one bounded statement that reads no value. */
async function present(
	query: InspectionQuery,
	target: ProbeTarget,
	guard: PgReadGuard | undefined,
): Promise<boolean | "refused"> {
	if (target.dialect === "postgres") {
		if (guard === undefined) fail();
		const read = await guard.read(query, target.target, [], 1);
		if (read.refused) return "refused";
		return read.rows.length === 1;
	}
	const rows = await query(`SELECT 1 AS rb_present FROM main.${quote(target.name)} LIMIT 1`, []);
	if (rows.length === 0) return false;
	if (rows.length !== 1 || integer(rows[0]?.rb_present) !== 1) fail();
	return true;
}

/**
 * Every presence probe in the fixed order. `targets` resolves each probe to its verified relation;
 * `codecState` is the seed phase's finding for the codec position.
 */
export async function observeState(
	query: InspectionQuery,
	plan: StatePlan,
	targets: (probe: StateProbe) => ProbeTarget,
	codecState: boolean,
	guard?: PgReadGuard,
): Promise<StateObservation | { readonly refused: StateProbe }> {
	let firstResource: number | null = null;
	for (const probe of plan.resources) {
		const found = await present(query, targets(probe), guard);
		if (found === "refused") return { refused: probe };
		if (found && firstResource === null) firstResource = probe.familyIndex;
	}
	let firstLedgerState: StateObservation["firstState"] = null;
	let firstNonLedgerState: StateObservation["firstState"] = null;
	const ledgers = new Map<CatalogRelationRole, boolean>();
	for (const entry of plan.state) {
		if (entry === "codec") {
			if (codecState)
				firstNonLedgerState ??= Object.freeze({
					relation: "control_tenantKeyCodec",
					familyIndex: null,
				});
			continue;
		}
		const found = await present(query, targets(entry), guard);
		if (found === "refused") return { refused: entry };
		const { relation, familyIndex } = entry;
		if (LEDGERS.includes(relation)) {
			ledgers.set(relation, found);
			if (found) firstLedgerState ??= Object.freeze({ relation, familyIndex });
		} else if (found) firstNonLedgerState ??= Object.freeze({ relation, familyIndex });
	}
	return Object.freeze({
		resourceRows: firstResource !== null,
		firstResource,
		firstState: firstLedgerState ?? firstNonLedgerState,
		firstNonLedgerState,
		deploymentPresent: ledgers.get("ledger_deployment") === true,
		familiesPresent: ledgers.get("ledger_families") === true,
		bindingsPresent: ledgers.get("ledger_bindings") === true,
	});
}
