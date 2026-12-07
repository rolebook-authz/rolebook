/**
 * @internal PROVISIONAL ROLEBOOK-74 governance FOUNDATION: schema-neutral record/constraint
 * specification. Not a migration and not exported. It states the constraints the PostgreSQL/
 * SQLite twins must create, `validateGovernanceFoundationSchema` checks the structural rules those
 * constraints must satisfy, the foundation outcome ledger (`governance-foundation-state.ts`)
 * enforces its uniqueness directly from `GOVERNANCE_FOUNDATION_SCHEMA.governance_outcome`, and the
 * SQL store tests compare their real DDL against this specification.
 */

export interface GovernanceFoundationUniqueSpec {
	readonly name: string;
	readonly columns: readonly string[];
	/** Partial-index predicate: the constraint applies only to rows where `column = value`. */
	readonly where?: { readonly column: string; readonly equals: string };
}

export interface GovernanceFoundationTableSpec {
	readonly columns: readonly string[];
	readonly primaryKey: readonly string[];
	readonly unique: readonly GovernanceFoundationUniqueSpec[];
	/** Columns whose values may never change after insert. */
	readonly immutable: readonly string[];
	/** Columns that are `NULL` at insert and may be set exactly once, never changed or cleared. */
	readonly writeOnce: readonly string[];
	/** `disabled`: the adapter must refuse every insert. No table in this specification uses it. */
	readonly writes: "enabled" | "disabled";
}

export type GovernanceFoundationTableName =
	| "governance_request"
	| "governance_approval"
	| "governance_owner_consent"
	| "governance_outcome";

/** The full governance identity columns, stored wherever a policy/role pair is bound. */
export const GOVERNANCE_FOUNDATION_PAIR_COLUMNS = Object.freeze([
	"policy_revision",
	"tenant_role_revision",
	"governance_rule_id",
	"governance_rule_revision",
] as const);
const PAIR = GOVERNANCE_FOUNDATION_PAIR_COLUMNS;

/** Every fact an owner consent binds; a seal-time difference in any of them invalidates it. */
export const GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING = Object.freeze([
	"tenant_id",
	"request_id",
	"payload_digest",
	"resource_type",
	"resource_id",
	"resource_incarnation",
	"owner_type",
	"owner_id",
	"ownership_revision",
	...PAIR,
	"created_at",
] as const);
const OWNER_CONSENT_BINDING = GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING;

const freezeTable = (
	table: Omit<GovernanceFoundationTableSpec, "writeOnce"> & {
		readonly writeOnce?: readonly string[];
	},
): GovernanceFoundationTableSpec =>
	Object.freeze({
		columns: Object.freeze([...table.columns]),
		primaryKey: Object.freeze([...table.primaryKey]),
		unique: Object.freeze(
			table.unique.map((unique) =>
				Object.freeze({
					...unique,
					columns: Object.freeze([...unique.columns]),
					...(unique.where ? { where: Object.freeze({ ...unique.where }) } : {}),
				}),
			),
		),
		immutable: Object.freeze([...table.immutable]),
		writeOnce: Object.freeze([...(table.writeOnce ?? [])]),
		writes: table.writes,
	});

const REQUEST_IMMUTABLE = [
	"tenant_id",
	"request_id",
	"requester_type",
	"requester_id",
	"command",
	"payload_json",
	"payload_digest",
	"resource_type",
	"resource_id",
	"resource_incarnation",
	"prior_witness_json",
	...PAIR,
	// The captured threshold baseline. Never rewritten; a later lower current threshold is
	// POLICY_INCOMPATIBLE at seal, never a max() substitution.
	"threshold",
	"deadline",
	"restore_epoch",
	"execution_key",
	"created_at",
];

export const GOVERNANCE_FOUNDATION_SCHEMA: Readonly<
	Record<GovernanceFoundationTableName, GovernanceFoundationTableSpec>
> = Object.freeze({
	governance_request: freezeTable({
		columns: [...REQUEST_IMMUTABLE, "status", "refusal_code", "cas_revision", "updated_at"],
		primaryKey: ["tenant_id", "request_id"],
		unique: [{ name: "governance_request_execution_key", columns: ["tenant_id", "execution_key"] }],
		immutable: REQUEST_IMMUTABLE,
		writes: "enabled",
	}),
	governance_approval: freezeTable({
		columns: [
			"tenant_id",
			"request_id",
			"approver_type",
			"approver_id",
			"decision",
			"payload_digest",
			...PAIR,
			"principal_digest",
			"recorded_at",
		],
		primaryKey: ["tenant_id", "request_id", "approver_type", "approver_id"],
		unique: [
			{
				name: "governance_approval_request_approver",
				columns: ["tenant_id", "request_id", "approver_type", "approver_id"],
			},
		],
		immutable: [
			"tenant_id",
			"request_id",
			"approver_type",
			"approver_id",
			"decision",
			"payload_digest",
			...PAIR,
			"principal_digest",
			"recorded_at",
		],
		writes: "enabled",
	}),
	// Written only for an owner-requested transfer, in the request's creation transaction, after
	// the owner's consenter guards. Immutable and non-counting: no decision, approver or count
	// column. Invalidation records a reason once; it never rewrites a binding.
	governance_owner_consent: freezeTable({
		columns: [...OWNER_CONSENT_BINDING, "invalidation_reason"],
		primaryKey: ["tenant_id", "request_id"],
		unique: [{ name: "governance_owner_consent_request", columns: ["tenant_id", "request_id"] }],
		immutable: [...OWNER_CONSENT_BINDING],
		writeOnce: ["invalidation_reason"],
		writes: "enabled",
	}),
	governance_outcome: freezeTable({
		columns: ["tenant_id", "execution_key", "attempt", "kind", "request_id", "payload_digest"],
		primaryKey: ["tenant_id", "execution_key", "attempt"],
		unique: [
			// Receipt and void compete for this one row: `kind` is not part of the key.
			{ name: "governance_outcome_attempt", columns: ["tenant_id", "execution_key", "attempt"] },
			// At most one receipt per execution key, across all attempts.
			{
				name: "governance_outcome_one_receipt",
				columns: ["tenant_id", "execution_key"],
				where: { column: "kind", equals: "receipt" },
			},
		],
		immutable: ["tenant_id", "execution_key", "attempt", "kind", "request_id", "payload_digest"],
		writes: "enabled",
	}),
});

const sameColumns = (left: readonly string[], right: readonly string[]) =>
	left.length === right.length && left.every((column, index) => column === right[index]);

/**
 * Structural rules the SQL twins must preserve. Returns every violation (empty when valid); it
 * never repairs a specification.
 */
export function validateGovernanceFoundationSchema(
	schema: Readonly<Record<GovernanceFoundationTableName, GovernanceFoundationTableSpec>>,
): readonly string[] {
	const violations: string[] = [];
	for (const [name, table] of Object.entries(schema) as [
		GovernanceFoundationTableName,
		GovernanceFoundationTableSpec,
	][]) {
		if (table.primaryKey[0] !== "tenant_id")
			violations.push(`${name}: primary key not tenant-scoped`);
		for (const unique of table.unique) {
			if (unique.columns[0] !== "tenant_id")
				violations.push(`${name}.${unique.name}: unique key not tenant-scoped`);
			for (const column of [...unique.columns, ...(unique.where ? [unique.where.column] : [])])
				if (!table.columns.includes(column))
					violations.push(`${name}.${unique.name}: unknown column ${column}`);
		}
		for (const column of [...table.primaryKey, ...table.immutable, ...table.writeOnce])
			if (!table.columns.includes(column)) violations.push(`${name}: unknown column ${column}`);
		for (const column of table.primaryKey)
			if (!table.immutable.includes(column)) violations.push(`${name}: mutable key ${column}`);
		for (const column of table.writeOnce)
			if (table.immutable.includes(column))
				violations.push(`${name}: ${column} is both immutable and write-once`);
	}
	for (const name of [
		"governance_request",
		"governance_approval",
		"governance_owner_consent",
	] as const)
		for (const column of PAIR)
			if (!schema[name].immutable.includes(column))
				violations.push(`${name}: missing immutable pair column ${column}`);
	if (!schema.governance_request.immutable.includes("threshold"))
		violations.push("governance_request: captured threshold must be immutable");
	const approval = schema.governance_approval;
	if (
		!approval.unique.some(
			(unique) =>
				!unique.where &&
				sameColumns(unique.columns, ["tenant_id", "request_id", "approver_type", "approver_id"]),
		)
	)
		violations.push("governance_approval: missing (request, approver) uniqueness");
	if (approval.columns.some((column) => /session|status|counted|guard|eligib/.test(column)))
		violations.push("governance_approval: stores more than request facts");
	if (approval.columns.some((column) => !approval.immutable.includes(column)))
		violations.push("governance_approval: every column must be immutable");
	const outcome = schema.governance_outcome;
	const attemptKeys = outcome.unique.filter((unique) => !unique.where);
	if (
		!attemptKeys.some((unique) =>
			sameColumns(unique.columns, ["tenant_id", "execution_key", "attempt"]),
		)
	)
		violations.push("governance_outcome: missing (execution_key, attempt) uniqueness");
	if (attemptKeys.some((unique) => unique.columns.includes("kind")))
		violations.push("governance_outcome: kind must not be part of the attempt key");
	if (
		!outcome.unique.some(
			(unique) =>
				unique.where?.column === "kind" &&
				unique.where.equals === "receipt" &&
				sameColumns(unique.columns, ["tenant_id", "execution_key"]),
		)
	)
		violations.push("governance_outcome: missing partial receipt uniqueness by execution key");
	const consent = schema.governance_owner_consent;
	for (const column of GOVERNANCE_FOUNDATION_OWNER_CONSENT_BINDING)
		if (!consent.columns.includes(column) || !consent.immutable.includes(column))
			violations.push(`governance_owner_consent: missing immutable binding ${column}`);
	if (
		consent.columns.some(
			(column) => !consent.immutable.includes(column) && !consent.writeOnce.includes(column),
		)
	)
		violations.push("governance_owner_consent: every column must be immutable or write-once");
	if (consent.columns.some((column) => /approver|decision|count|session|accept/.test(column)))
		violations.push("governance_owner_consent: consent is not an approval or acceptance");
	if (!consent.unique.some((unique) => sameColumns(unique.columns, ["tenant_id", "request_id"])))
		violations.push("governance_owner_consent: missing unique request");
	return Object.freeze(violations);
}
