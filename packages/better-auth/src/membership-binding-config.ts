import { types } from "node:util";
import { canonicalValueJson } from "@rolebook/core";
/**
 * Internal (no package export): the binding configuration of increment 1B.1, captured and
 * validated once. Moved unchanged out of `membership-binding.ts` so that the binding verifier and
 * the 1B.2a schema inspection (`membership-inspection.ts`) read one physical configuration through
 * the same code, defaults and quoting, without adding a runtime export to `membership-binding.ts`.
 * The 1B.2b ledger migration (`membership-ledger-migration-plan.ts`) names its three relations
 * through the same ledger capture (`ledgerRelations`).
 *
 * The family catalog (1B.2c) is the `catalog` option, planned once per capture by the physical
 * catalog planner (`membership-catalog.ts`) from the caller's option as given, the captured
 * source configuration and the resolved ledger. The frozen plan is the binding's one catalog
 * representation: its versioned `expectedCatalog` envelope and each family's `expectedStorage`
 * are the exact texts the verifier compares. The earlier top-level `families` option and its
 * three-field storage are refused, never translated.
 */
import {
	MAX_BINDING_FAMILIES,
	type MembershipPhysicalCatalogPlan,
	planMembershipPhysicalCatalog,
} from "./membership-catalog.js";
import {
	capture,
	columnName,
	createMembershipEvidenceSource,
	type Dialect,
	identifierText,
	invalid,
	type MembershipEvidenceSource,
	nameKey,
} from "./membership-evidence.js";
import { quote, type ResolvedBetterAuthTables } from "./tables.js";

/** The most families a catalog names: the planner's own limit, re-exported unchanged. */
export { MAX_BINDING_FAMILIES };

/**
 * Refuse any Proxy, callable or revoked ones included, before reflecting on `value`: its own-key
 * and descriptor reads would run traps. `types.isProxy` runs no trap and never throws.
 */
function notProxy(value: unknown, where: string): void {
	if (types.isProxy(value)) invalid(`${where} must be a plain object`);
}

/** A dense array's elements, each an own data property read once, else `undefined`. */
export function elements(value: unknown, max: number): unknown[] | undefined {
	if (types.isProxy(value)) return undefined;
	if (!Array.isArray(value)) return undefined;
	const length = value.length;
	if (length > max) return undefined;
	const items: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined || !("value" in descriptor)) return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/** One ledger relation as configured: its name and its quoted SQL. */
export interface LedgerRelation {
	readonly name: string;
	readonly sql: string;
}

/** The three ledger relations, each named once in the configuration. */
export interface LedgerRelations {
	readonly deployment: LedgerRelation;
	readonly families: LedgerRelation;
	readonly bindings: LedgerRelation;
}

/**
 * The three ledger relations of a captured `ledger` option, in the verifier's own order, names and
 * quoting: each a validated SQL name (1 to 63 ASCII letters, digits or `_`), qualified by
 * `main` on SQLite and by `schema` (when given) on PostgreSQL, and the three distinct as the
 * dialect compares names (SQLite folds ASCII case). Shared by the binding verifier and the 1B.2b
 * ledger migration, so both name one physical layout through the same code.
 */
export function ledgerRelations(
	ledger: Readonly<Record<string, unknown>>,
	schema: string | undefined,
	dialect: Dialect,
	where: string,
): LedgerRelations {
	const relation = (key: "deployment" | "families" | "bindings"): LedgerRelation => {
		const name = columnName(ledger[key], `${where}.${key}`);
		// SQLite: only the durable `main` relation, never a temporary or attached one of that name.
		const sql =
			dialect === "sqlite"
				? `main.${quote(name)}`
				: schema === undefined
					? quote(name)
					: `${quote(schema)}.${quote(name)}`;
		return Object.freeze({ name, sql });
	};
	const deployment = relation("deployment");
	const families = relation("families");
	const bindings = relation("bindings");
	const names = new Set([deployment, families, bindings].map(({ name }) => nameKey(name, dialect)));
	if (names.size !== 3) invalid(`${where} must name three distinct relations`);
	return Object.freeze({ deployment, families, bindings });
}

/**
 * Module-internal: the binding configuration, captured and validated once, exactly as the verifier
 * uses it. Shared with the schema inspector so both read one physical configuration.
 */
export interface CapturedBinding {
	readonly source: MembershipEvidenceSource;
	readonly dialect: Dialect;
	readonly deploymentId: string;
	readonly ledger: {
		/** PostgreSQL: the resolved ledger schema, if any. SQLite: always `undefined`. */
		readonly schema: string | undefined;
		readonly deployment: LedgerRelation;
		readonly families: LedgerRelation;
		readonly bindings: LedgerRelation;
	};
	/** The one frozen physical catalog plan, planned once from the `catalog` option. */
	readonly catalog: MembershipPhysicalCatalogPlan;
	readonly expectedSource: string;
	/** Exactly `catalog.expectedCatalog`: the versioned envelope, never recomputed. */
	readonly expectedCatalog: string;
}

/** Capture `options` once, in the verifier's own order, defaults and quoting. */
export function captureBinding(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): CapturedBinding {
	notProxy(options, "binding");
	const root = capture(options, "binding", ["tenancy", "deploymentId", "ledger", "catalog"]);
	notProxy(context, "binding context");
	notProxy(root.tenancy, "tenancy");
	const source: MembershipEvidenceSource = createMembershipEvidenceSource(root.tenancy, context);
	const { dialect } = source;
	const deploymentId = identifierText(root.deploymentId, "binding.deploymentId");
	notProxy(root.ledger, "binding.ledger");
	const ledger = capture(root.ledger, "binding.ledger", [
		"schema",
		"deployment",
		"families",
		"bindings",
	]);
	// The ledger defaults to the Better Auth schema exactly as the source captured it.
	const schema =
		ledger.schema === undefined
			? (source.configuration.user.schema ?? undefined)
			: columnName(ledger.schema, "binding.ledger.schema");
	if (dialect === "sqlite" && schema !== undefined)
		invalid("binding.ledger.schema is PostgreSQL only");
	const {
		deployment,
		families: familyRelation,
		bindings,
	} = ledgerRelations(ledger, schema, dialect, "binding.ledger");
	const resolvedLedger = Object.freeze({ schema, deployment, families: familyRelation, bindings });
	// Once, from the caller's option as given: the planner captures it itself, refuses any Proxy,
	// accessor or unknown field, and never calls or retains a callback.
	const catalog = planMembershipPhysicalCatalog(root.catalog, {
		source: source.configuration,
		ledger: resolvedLedger,
	});
	const expectedSource = canonicalValueJson(source.configuration);
	return Object.freeze({
		source,
		dialect,
		deploymentId,
		ledger: resolvedLedger,
		catalog,
		expectedSource,
		expectedCatalog: catalog.expectedCatalog,
	});
}
