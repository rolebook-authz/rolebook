import type { ResourceRef } from "@rolebook/core";
import type {
	AccessibleCandidatePage,
	AuditEventPage,
	ReadMutationIdempotencyResult,
	SharingAccessSnapshot,
	SharingAdapter,
	SharingCommandPreviewFacts,
	SharingCommandPreviewFactsInput,
	SharingInvitation,
	SharingMembership,
	SharingOwnership,
} from "@rolebook/sharing";
import {
	ConsistencyUnavailableError,
	captureMemberRoleHint,
	captureRequestingPrincipals,
	MAX_ACCESS_BATCH_SIZE,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	MAX_PENDING_INVITATIONS,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
	OwnerInventoryUnavailableError,
} from "@rolebook/sharing";
import type { RoleUsageCount } from "@rolebook/sharing";
import {
	attachGraphSnapshotDecision,
	captureOwnerRead,
	storedOwnerRows,
	type AuthorizedKeySelection,
	governanceCommandKind,
	type HierarchyEnteredRead,
	type HierarchyReadEntry,
	type HierarchyReadRuntime,
	HierarchyUnavailableError,
	type InheritedRead,
	type InheritedReadSession,
	inheritedEvidence,
	isInheritedTargetMissing,
	type GraphSnapshotDecision,
	markUnqualifiedGraphSnapshot,
	type MembershipReadTarget,
	membershipReadTarget,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	InvalidPostgresAuditCursorError,
	InvalidPostgresCursorError,
	PostgresSharingRowError,
} from "./errors.js";
import {
	admitPostgresGroupGraph,
	confirmAfterGraphCorruption,
	expandPostgresLineagePrincipals,
	expandPostgresLineageRead,
	observePostgresGroupGraph,
} from "./group-graph-fence.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	confirmAfterInheritedCorruption,
	inheritedActor,
	inheritedSnapshot,
	postgresInheritedTargetRead,
	postgresReadMode,
	postgresHierarchyReadConfiguration,
	postgresTenantEnrolled,
	validatePostgresQueryAdmission,
} from "./hierarchy-reads.js";
import { postgresInheritedReadSession } from "./hierarchy-store.js";
import { storageInheriting } from "./inherited-flat-refusal.js";
import {
	boundAdapter,
	requireBoundInvocation,
	refuseUnsupportedBoundRoute,
	withBoundSerializableRetry,
	withReceiptRetry,
	verifyBoundReplay,
	verifyBoundTransaction,
	readAndClearBoundScope,
	bindBoundAuditScope,
} from "./membership-bridge.js";
import { pageKey } from "./page-keys.js";
import {
	asString,
	auditEventFrom,
	first,
	incarnationFrom,
	invitationFrom,
	membershipFrom,
	ownershipFrom,
	type ResourceRow,
	single,
	values,
} from "./rows.js";
import { sharingTables } from "./schema.js";
import { type ParameterizedSqlExecutor, type SqlRow, withSerializableRetry } from "./sql.js";
import { assertBoundGraphAbsent } from "./statements.js";
import {
	expiryClock,
	expiryNowSql,
	flatReadProbe,
	flatWriterBarrier,
	liveMembershipSql,
	type PostgresAdapterContext,
	readIdempotency,
	resourceRow,
	validatedSnapshot,
	canonicalPostgresId,
	validPostgresId,
	classifyBeforeClosedKey,
	validResourceKey,
} from "./statements.js";

const memberColumns =
	"membership.*, (date_part('microseconds', membership.expires_at)::int % 1000) AS expiry_remainder_micros";

/**
 * C1 §E: one OUTER adapter-owned inherited-read attempt. Only after the
 * retry helper has REJECTED (its final transaction attempt settled) is at most one structural tag
 * recorded for that exact error consumed and confirmed in a fresh same-capture control
 * transaction; the SAME error object is then rethrown unchanged. Caller-owned transaction paths
 * (`readAccessInTransaction`, command decision reads, pages) never come through here.
 */
async function confirmedOuterRead<T>(
	context: { readonly options: object },
	attempt: () => Promise<T>,
): Promise<T> {
	try {
		return await attempt();
	} catch (error) {
		await confirmAfterInheritedCorruption(context.options, error);
		await confirmAfterGraphCorruption(context.options, error);
		throw error;
	}
}
export function previewEnrolled(
	context: PostgresAdapterContext,
	tenantId: string,
): Promise<boolean> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	if (!validPostgresId(tenantId, context.tenantSqlType)) return Promise.resolve(false);
	return confirmedOuterRead(context, () =>
		withSerializableRetry(
			context.sql,
			(tx) => postgresTenantEnrolled(context, tx, tenantId),
			context.options.serializableRetry,
		),
	);
}

type ReadAccessInput = Parameters<SharingAdapter["readAccess"]>[0];
type ReadAccessBatchInput = Parameters<SharingAdapter["readAccessBatch"]>[0];
type ReadInvitationInput = Parameters<SharingAdapter["readInvitation"]>[0];
type ReadMutationIdempotencyInput = Parameters<SharingAdapter["readMutationIdempotency"]>[0];
type ListCandidatesInput = Parameters<SharingAdapter["listCandidates"]>[0];
type ListPendingInvitationsInput = Parameters<SharingAdapter["listPendingInvitations"]>[0];
type ListAuditEventsInput = Parameters<SharingAdapter["listAuditEvents"]>[0];

/** A cursor is an ID its column accepts; a text cursor is also a non-empty opaque ID. */
function validCursor(cursor: unknown, resourceSqlType: "text" | "uuid"): cursor is string {
	return (
		validPostgresId(cursor, resourceSqlType) &&
		(resourceSqlType === "uuid" || (cursor.length > 0 && cursor.length <= MAX_OPAQUE_ID_LENGTH))
	);
}

function validateCursor(
	cursor: unknown,
	resourceSqlType: "text" | "uuid",
): asserts cursor is string {
	if (!validCursor(cursor, resourceSqlType)) throw new InvalidPostgresCursorError(resourceSqlType);
}

/**
 * A page cursor must round-trip through `listCandidates()`. Reject malformed database output
 * rather than skipping its position or returning a continuation the next request cannot use.
 */
function candidateCursor(value: unknown, resourceSqlType: "text" | "uuid"): string {
	if (!validCursor(value, resourceSqlType) || !pageKey(resourceSqlType).canonical(value)) {
		throw new TypeError("PostgreSQL candidate resource ID cannot be issued as a cursor");
	}
	return value;
}

/**
 * SQL expression: the UTF-16 code units of `bytes`, a `bytea` expression holding UTF-8.
 * Units are code points plus supplementary characters. In UTF-8 a code point starts at every
 * byte that is not a continuation byte (`80`–`bf`), and a supplementary character at every
 * four-byte lead byte (`f0`–`f7`), so both are tallied from the hex form, one comma-terminated
 * pair per byte. Nothing here reads the server's own character semantics, so the result is the
 * same in every server encoding. It does not depend on `standard_conforming_strings` either: the
 * only backslash is in an `E''` literal, which always processes escapes.
 *
 * Exported for tests only; it is not part of the package API.
 */
export function utf16UnitCountSql(bytes: string): string {
	const hexPairs = `regexp_replace(encode(${bytes}, 'hex') COLLATE "C", '(..)', E'\\\\1,', 'g')`;
	const pairsMatching = (pattern: string) =>
		`(length(${hexPairs}) - length(regexp_replace(${hexPairs}, '${pattern}', '', 'g'))) / 3`;
	return `(octet_length(${bytes}) - ${pairsMatching("[89ab].,")} + ${pairsMatching("f[0-7],")})`;
}

/**
 * SQL predicate: the text ID in `column` is a valid opaque ID, measured in UTF-16 code units
 * like `validOpaqueId`. The exact count converts the ID to UTF-8 first, so it is correct where
 * the server's `length()` is not: a `SQL_ASCII` database counts bytes, and an `EUC_JIS_2004`
 * database stores some two-code-point kana sequences as one character. Two bounds in the
 * server's own bytes settle most IDs without the exact count: every server encoding spends at
 * least one byte per unit and at most four bytes per character, and a character is at most two
 * units, so units never exceed bytes and never fall below a quarter of them.
 */
function representableTextIdSql(column: string): string {
	const bytes = `octet_length(${column})`;
	const units = utf16UnitCountSql(`convert_to(${column}, 'UTF8')`);
	return `${bytes} BETWEEN 1 AND ${4 * MAX_OPAQUE_ID_LENGTH} AND (${bytes} <= ${MAX_OPAQUE_ID_LENGTH} OR ${units} <= ${MAX_OPAQUE_ID_LENGTH})`;
}

/**
 * SQL predicate: the row's `(subject_type, subject_id)` pair equals one of the principals passed
 * as two parallel text arrays. Pairs are compared exactly, never as a type in one list and an ID in
 * the other, so `(user, design)` never matches principals `(user, alice)` and `(team, design)`.
 * The `(tenant_id, subject_type, subject_id, resource_id)` indexes can serve each pair lookup; the
 * plan is the server's choice, and the tests bound statement counts, not plan shapes.
 */
function principalPairSql(alias: string, typesParameter: string, idsParameter: string): string {
	return `(${alias}.subject_type, ${alias}.subject_id) IN (SELECT principal.subject_type, principal.subject_id FROM unnest(CAST(${typesParameter} AS text[]), CAST(${idsParameter} AS text[])) AS principal(subject_type, subject_id))`;
}

/** The parallel type and ID arrays `principalPairSql` reads. */
function principalArrays(
	principals: readonly ResourceRef[],
): readonly [readonly string[], readonly string[]] {
	return [
		Object.freeze(principals.map((principal) => principal.type)),
		Object.freeze(principals.map((principal) => principal.id)),
	];
}

/**
 * One snapshot. A projected read expands the graph closure before memberships are filtered.
 * An unprojected read (no requesting principals) proves the current graph profile in that same
 * snapshot and returns the resource's memberships; it does not invent an actor and is not an
 * authorization decision. Quarantine, profile mismatch and corruption are typed unavailability.
 * Strict pages and named queries use their own checked transaction and are not this entry.
 */
export async function readAccess(
	context: PostgresAdapterContext,
	input: ReadAccessInput,
): Promise<SharingAccessSnapshot | undefined> {
	requireBoundInvocation(context);
	// Retain pre-transaction validation and the existing read retry contract.
	if (!validResourceKey(context, input.tenantId, input.resourceId)) return undefined;
	const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
	if (requestingPrincipals === null)
		return readSnapshot(context, input.tenantId, async () => undefined);
	const capturedInput = { ...input, ...(requestingPrincipals ? { requestingPrincipals } : {}) };
	const member = requestedReadTarget(input, requestingPrincipals);
	return confirmedOuterRead(context, () =>
		withBoundSerializableRetry(
			context,
			async (transaction) => {
				if (boundAdapter(context)) {
					await verifyRead(context, transaction, input.tenantId);
					return readAccessRows(context, transaction, capturedInput, undefined, undefined, member);
				}
				// An enrolled tenant served inherited validates admission/policy/receipt and resolves its
				// local identity BEFORE any eligibility fence (in readAccessRows): no local pre-admission
				// denial. Flat reads keep the fence first, unchanged.
				if (
					input.hierarchy !== undefined &&
					(await postgresReadMode(context, transaction, input.tenantId, input.hierarchy)).kind ===
						"inherited"
				)
					return readAccessRows(context, transaction, capturedInput, undefined, undefined, member);
				const identitiesCurrent = await context.options.lockEligibleSubjects({
					executor: transaction,
					tenantId: capturedInput.tenantId,
					subjects: capturedInput.requiredEligibleSubjects,
				});
				if (identitiesCurrent !== true) return undefined;
				return readAccessRows(context, transaction, capturedInput, undefined, undefined, member);
			},
			context.options.serializableRetry,
		),
	);
}

/**
 * ROLEBOOK-111: what Sharing marked this `readAccess` input to inspect. A member counts only when
 * it is one of the requested principals; it joins the membership-row selection alone. `"all"`
 * counts only on an unprojected read; the actor is still qualified from the directory. Either is
 * attested on the snapshot's graph decision (see `readAccessRows`).
 */
function requestedReadTarget(
	input: ReadAccessInput,
	requested: readonly ResourceRef[] | undefined,
): MembershipReadTarget | undefined {
	const target = membershipReadTarget(input);
	if (target === "all") return requested === undefined ? target : undefined;
	return target !== undefined &&
		requested?.some((principal) => principal.type === target.type && principal.id === target.id)
		? target
		: undefined;
}

/**
 * The authoritative decision read Sharing enters with the RAW actor (see `HierarchyReadEntry`):
 * ONE serializable transaction routes the tenant and, when enrolled, serves the inherited read in
 * order (admission/policy/runtime/receipt, local identity, eligibility fence, memberships,
 * resource). `flat` resolves no identity and decides nothing. An enrolled tenant without the
 * evaluating runtime or the internal read configuration is `HIERARCHY_UNAVAILABLE (enrolled)`
 * here, before any generic identity call. An unaddressable key is routed flat: the generic route
 * then answers it with its ordinary denial, exactly as before.
 */
export async function enteredDecisionRead(
	context: PostgresAdapterContext,
	input: Parameters<HierarchyReadEntry["read"]>[0],
): Promise<HierarchyEnteredRead> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	// A key the column cannot hold names no row. On storage claimed as inheriting the tenant is
	// classified first (a flat tenant refuses by type, as it would for any well-formed key); then, on
	// a publicly enabled adapter, an enrolled tenant gets the ordinary closed denial; otherwise the
	// flat route, as before.
	if (!validResourceKey(context, input.tenantId, input.resourceId)) {
		// Only storage claimed as inheriting is classified here; other storage keeps the earlier
		// shortcut exactly (no database read before identity resolution).
		if (
			storageInheriting(context.options) &&
			validPostgresId(input.tenantId, context.tenantSqlType)
		) {
			const enrolled = await confirmedOuterRead(context, () =>
				withSerializableRetry(
					context.sql,
					(transaction) => postgresTenantEnrolled(context, transaction, input.tenantId),
					context.options.serializableRetry,
				),
			);
			if (!enrolled) return FLAT_ROUTE;
		}
		return postgresHierarchyReadConfiguration(context)?.inheritance === undefined
			? FLAT_ROUTE
			: Object.freeze({ kind: "inherited" as const, state: undefined });
	}
	return confirmedOuterRead(context, () =>
		withSerializableRetry(
			context.sql,
			async (transaction) => {
				const mode = await postgresReadMode(context, transaction, input.tenantId, input.hierarchy);
				if (mode.kind === "flat") return FLAT_ROUTE;
				const read: ReadAccessInput = {
					tenantId: input.tenantId,
					resourceId: input.resourceId,
					requiredEligibleSubjects: [Object.freeze({ type: input.actor.type, id: input.actor.id })],
					hierarchy: mode.hierarchy,
				};
				if (input.members === "all") describeReads.add(read);
				const load = (request: ReadAccessInput) => readAccessRows(context, transaction, request);
				const state = await load(read);
				if (state && input.inspection?.authorized(state)) {
					const target = input.inspection.target;
					const targetState =
						target.type === input.actor.type && target.id === input.actor.id
							? state
							: await load({ ...read, requiredEligibleSubjects: [target] });
					return { kind: "inherited" as const, state, targetState };
				}
				if (state?.incarnationId && input.audit?.authorized(state)) {
					const { limit, cursor } = input.audit;
					const auditPage = await listAuditEvents(
						{ ...context, sql: transaction },
						{
							tenantId: input.tenantId,
							resourceId: input.resourceId,
							incarnationId: state.incarnationId,
							limit,
							...(cursor === undefined ? {} : { cursor }),
						},
					);
					return { kind: "inherited" as const, state, auditPage };
				}
				return Object.freeze({ kind: "inherited" as const, state });
			},
			context.options.serializableRetry,
		),
	);
}

const FLAT_ROUTE: HierarchyEnteredRead = Object.freeze({ kind: "flat" });

/**
 * `describeAccess` decision reads (sharing.inheritance/1): an inherited read of one of these inputs
 * selects every subject's memberships on the target and its chain (bounded) instead of only the
 * actor's. Only `enteredDecisionRead` marks an input; the decision still projects the actor alone.
 */
const describeReads = new WeakSet<ReadAccessInput>();

/**
 * Internal rows-only seam: resource/sharing reads use the supplied transaction.
 * The caller must establish eligibility and preceding resource/policy locks in
 * its own ordered authority-loading stage. This helper acquires no identity lock.
 * It never opens a nested transaction or uses the adapter's executor.
 * Protected writes pass their captured database evaluation time; ordinary reads
 * retain the existing advancing/test clock behavior. This reads, but does not seal.
 */
export async function readAccessInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	evaluationTime?: string,
): Promise<SharingAccessSnapshot | undefined> {
	return readAccessRows(context, transaction, input, evaluationTime);
}

/**
 * Enrolled writer state read on the writer transaction: the inherited read for `actor` (local
 * identity at the read point) plus `member`'s own target membership row for the planner.
 */
export function readEnrolledAccessInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	member: ResourceRef | undefined,
): Promise<SharingAccessSnapshot | undefined> {
	return readAccessRows(context, transaction, input, undefined, undefined, member);
}

/** The invitation row on the caller's transaction (enrolled writers; already locked in R). */
export async function readInvitationInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadInvitationInput,
): Promise<SharingInvitation | undefined> {
	if (!validResourceKey(context, input.tenantId, input.resourceId)) return undefined;
	const row = first(
		await transaction.query<SqlRow>(
			`SELECT * FROM ${context.invitationTable} WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3`,
			values(input.tenantId, input.resourceId, input.invitationId),
		),
	);
	return row ? invitationFrom(row) : undefined;
}

const TRANSACTION_TIME = Symbol("exact PostgreSQL transaction time");
const authorizationEvidence = new WeakMap<
	SharingAccessSnapshot,
	{ readonly expiries: readonly string[]; readonly rows: readonly string[] }
>();
export function authorizationMembershipExpiries(state: SharingAccessSnapshot): readonly string[] {
	const evidence = authorizationEvidence.get(state);
	if (!evidence) throw new ConsistencyUnavailableError("dependency_unavailable");
	return evidence.expiries;
}
/**
 * ROLEBOOK-111: the graph decision for an unprojected write read. The membership read stays
 * unprojected; only the actor (`requiredEligibleSubjects[0]`, the subject Sharing resolved) is
 * qualified from the directory, and the decision attests `"all"`. A flat or absent graph has no
 * decision. A missing actor fails closed in the expansion (`lineage_invalid`).
 */
async function qualifyUnprojectedActor(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
): Promise<GraphSnapshotDecision | undefined> {
	const actor =
		input.requiredEligibleSubjects.length === 1 ? input.requiredEligibleSubjects[0] : undefined;
	const principals = actor ? [Object.freeze({ type: actor.type, id: actor.id })] : [];
	return (await expandPostgresLineageRead(context, transaction, input.tenantId, principals, "all"))
		.decision;
}

/** B2: the target's physical row in this snapshot (an id its column rejects names no row). */
function physicallyPresent(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): () => Promise<boolean> {
	return async () =>
		validResourceKey(context, tenantId, resourceId) &&
		(await resourceRow(context, transaction, tenantId, resourceId)) !== undefined;
}

async function readAccessRows(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	evaluationTime?: string | typeof TRANSACTION_TIME,
	protectedResourceRow?: SqlRow,
	/**
	 * The changed/revoked member (enrolled writers, and the flat `changeRole`/`revokeMember` read):
	 * its own TARGET row joins the membership selection. It is never lineage and never one of the
	 * snapshot decision's groups, so it does not join the actor's principals. `"all"`: an unprojected
	 * write read whose actor is still qualified. The graph decision attests either as `inspected`.
	 */
	inspect?: MembershipReadTarget,
): Promise<SharingAccessSnapshot | undefined> {
	const { ownerTable, memberTable } = context;
	if (
		evaluationTime !== undefined &&
		evaluationTime !== TRANSACTION_TIME &&
		(typeof evaluationTime !== "string" ||
			!Number.isFinite(Date.parse(evaluationTime)) ||
			new Date(evaluationTime).toISOString() !== evaluationTime)
	) {
		throw new TypeError("Expected a valid captured authorization time");
	}
	if (!validResourceKey(context, input.tenantId, input.resourceId)) return undefined;
	const capturedPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
	if (capturedPrincipals === null) return undefined;
	let requestingPrincipals = capturedPrincipals;
	const enrolledMember = inspect === "all" ? undefined : inspect;
	const describing = describeReads.has(input) && inspect === undefined;
	// R6: after pure input validation and before any data read, a flat read never serves a tenant
	// whose hierarchy enrollment has started (profile binding validated first). An enrolled tenant is
	// served only from the registered hierarchy at this read point, and only for a decision read
	// that passed the evaluating runtime; tenant-level unavailability precedes the resource lookup.
	const mode = await postgresReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context);
	const read =
		mode.kind === "inherited"
			? await postgresInheritedTargetRead(
					context,
					transaction,
					mode,
					input.tenantId,
					input.resourceId,
					inheritedActor(input.requiredEligibleSubjects),
					// B2: physical existence in this same snapshot, always classified with the target link.
					// C2: the enrolled protected read passes the row it ALREADY locked (R) — that row is
					// the physical-existence answer, never a second generic resource read.
					protectedResourceRow !== undefined
						? async () => true
						: physicallyPresent(context, transaction, input.tenantId, input.resourceId),
					describing ? "all" : undefined,
				)
			: undefined;
	// A physically absent target (after tenant health and the actor's identity): ordinary not-found.
	if (read !== undefined && isInheritedTargetMissing(read)) return undefined;
	const inherited = read;
	// The local projection found the actor ineligible at this read point: a closed denial, decided
	// only after admission, policy, runtime and receipt were validated by the inherited read.
	if (inherited !== undefined && inherited.identity === undefined) return undefined;
	if (inherited?.identity !== undefined && !describing) {
		// A describe read keeps every target membership; its decision uses the inherited evidence.
		// The complete local projection's transaction-local eligible state is the ONLY identity
		// authority of an inherited read: the generic `lockEligibleSubjects` callback is never called
		// (it is not bound to that projection and could veto or observe outside the snapshot). The
		// target memberships are selected by the LOCAL principal set.
		const local = inherited.identity.principal;
		const principals = [local.subject, ...(local.groups ?? [])];
		// The member's own row on the TARGET only (planner input); projection uses the inherited
		// evidence alone, so this row never contributes to the actor's binding.
		if (
			enrolledMember &&
			!principals.some(
				(principal) => principal.type === enrolledMember.type && principal.id === enrolledMember.id,
			)
		)
			principals.push({ type: enrolledMember.type, id: enrolledMember.id });
		requestingPrincipals = Object.freeze(principals);
	}
	let graphDecision: Awaited<ReturnType<typeof expandPostgresLineageRead>>["decision"];
	let graphUnqualified = false;
	if (requestingPrincipals && requestingPrincipals.length > 0) {
		const expanded = await expandPostgresLineageRead(
			context,
			transaction,
			input.tenantId,
			requestingPrincipals,
			enrolledMember,
		);
		requestingPrincipals = expanded.principals;
		graphDecision = expanded.decision;
	} else if (mode.kind === "flat" && inspect === "all") {
		// An unprojected Sharing read (ROLEBOOK-111): every membership is read, and the actor Sharing
		// asked to qualify is still resolved from the directory so stale team hints never reach
		// planning or description. The decision attests `"all"`.
		graphDecision = await qualifyUnprojectedActor(context, transaction, input);
	} else if (mode.kind === "flat") {
		// Unprojected: prove the current graph profile in this snapshot. Do not invent an actor.
		// Quarantine, a flat adapter's row, and a corrupt row refuse. A proved-absent graph keeps
		// the full membership read. Mark a graph-backed snapshot so Sharing never falls back to
		// stale hints if a wrapper dropped the `"all"` read mark.
		graphUnqualified =
			(await observePostgresGroupGraph(context, transaction, input.tenantId)).kind === "nested";
	}
	const resource =
		protectedResourceRow ??
		(await resourceRow(context, transaction, input.tenantId, input.resourceId));
	const owner = await transaction.query<SqlRow>(
		`SELECT * FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
		values(input.tenantId, input.resourceId),
	);
	// An expired membership grants nothing, so it is left out of every read.
	const memberships = await transaction.query<SqlRow>(
		requestingPrincipals
			? `SELECT ${evaluationTime === TRANSACTION_TIME ? `${memberColumns}, to_char(membership.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authorization_expiry, row_to_json(membership)::text AS authorization_row` : memberColumns} FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = $2 AND ${principalPairSql("membership", "$3", "$4")} AND ${evaluationTime === TRANSACTION_TIME ? "(membership.expires_at IS NULL OR membership.expires_at > transaction_timestamp())" : liveMembershipSql("membership", "$5")} ORDER BY subject_type, subject_id`
			: describing
				? // A describe read keeps expired target rows: the description judges every expiry at
					// the inherited read point's one instant, as it judges the chain's rows.
					`SELECT ${memberColumns} FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_type, subject_id`
				: `SELECT ${evaluationTime === TRANSACTION_TIME ? `${memberColumns}, to_char(membership.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS authorization_expiry, row_to_json(membership)::text AS authorization_row` : memberColumns} FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = $2 AND ${evaluationTime === TRANSACTION_TIME ? "(membership.expires_at IS NULL OR membership.expires_at > transaction_timestamp())" : liveMembershipSql("membership", "$3")} ORDER BY subject_type, subject_id`,
		requestingPrincipals
			? values(
					input.tenantId,
					input.resourceId,
					...principalArrays(requestingPrincipals),
					...(evaluationTime === TRANSACTION_TIME ? [] : [evaluationTime ?? expiryClock(context)]),
				)
			: describing
				? values(input.tenantId, input.resourceId)
				: values(
						input.tenantId,
						input.resourceId,
						...(evaluationTime === TRANSACTION_TIME
							? []
							: [evaluationTime ?? expiryClock(context)]),
					),
	);
	const ownerRow = single(owner);
	const ownership = ownerRow ? ownershipFrom(ownerRow) : undefined;
	if (!resource || !ownership) return undefined;
	// The row's own ID column names the resource, as in `readAccessBatch`: a `uuid` column
	// accepts several input forms for one value (case, braces, omitted hyphens), and the
	// snapshot must carry and be validated against the stored form, not the caller's.
	const resourceId = asString(resource[context.descriptor.idColumn]);
	if (!resourceId) return undefined;
	const validated = validatedSnapshot(context, resource, resourceId);
	if (!validated) return undefined;
	const parsedMemberships = memberships.rows.map(membershipFrom);
	if (parsedMemberships.some((member) => !member)) return undefined;
	const snapshot = Object.freeze({
		tenantId: input.tenantId,
		resourceId,
		resource: validated.resource,
		resourceVersion: validated.resourceVersion,
		sharingRevision: validated.sharingRevision,
		ownership,
		memberships: Object.freeze(parsedMemberships as SharingMembership[]),
		...incarnationFrom(ownerRow as SqlRow),
	});
	// C2: the enrolled protected read is the inherited evidence-bearing snapshot WITH the same
	// transaction-time exact-row evidence a flat protected read carries (postcondition and seal).
	const result =
		inherited !== undefined && mode.kind === "inherited"
			? inheritedSnapshot(snapshot, inherited, mode.hierarchy)
			: snapshot;
	if (evaluationTime === TRANSACTION_TIME) {
		const expiries: string[] = [];
		const rows: string[] = [];
		for (const row of memberships.rows) {
			if (
				typeof row.authorization_row !== "string" ||
				(row.authorization_expiry !== null && typeof row.authorization_expiry !== "string")
			)
				throw new ConsistencyUnavailableError("dependency_unavailable");
			rows.push(row.authorization_row);
			if (typeof row.authorization_expiry === "string") expiries.push(row.authorization_expiry);
		}
		authorizationEvidence.set(
			result,
			Object.freeze({ expiries: Object.freeze(expiries), rows: Object.freeze(rows) }),
		);
	}
	if (graphDecision) attachGraphSnapshotDecision(result, graphDecision);
	else if (graphUnqualified) markUnqualifiedGraphSnapshot(result);
	return result;
}

/**
 * Index owner rows by resource. A resource with a duplicate or undecodable owner row is excluded,
 * so only that resource reads as absent. A row whose resource cannot be identified cannot be
 * scoped to one resource, so it fails the whole batch closed (`undefined`).
 */
function ownershipsByResource(rows: readonly SqlRow[]):
	| ReadonlyMap<
			string,
			{
				readonly ownership: SharingOwnership;
				readonly incarnation: { readonly incarnationId?: string };
			}
	  >
	| undefined {
	const owners = new Map<
		string,
		{
			readonly ownership: SharingOwnership;
			readonly incarnation: { readonly incarnationId?: string };
		}
	>();
	const invalidOwners = new Set<string>();
	for (const row of rows) {
		const resourceId = asString(row.resource_id);
		if (!resourceId) return undefined;
		const ownership = ownershipFrom(row);
		if (!ownership || owners.has(resourceId) || invalidOwners.has(resourceId)) {
			owners.delete(resourceId);
			invalidOwners.add(resourceId);
			continue;
		}
		owners.set(resourceId, { ownership, incarnation: incarnationFrom(row) });
	}
	return owners;
}

/**
 * Group membership rows by resource. A resource with any undecodable membership is excluded; a
 * row whose resource cannot be identified fails the whole batch closed (`undefined`).
 */
function membershipsByResource(rows: readonly SqlRow[]):
	| {
			readonly memberships: ReadonlyMap<string, SharingMembership[]>;
			readonly invalidMemberships: ReadonlySet<string>;
	  }
	| undefined {
	const memberships = new Map<string, SharingMembership[]>();
	const invalidMemberships = new Set<string>();
	for (const row of rows) {
		const resourceId = asString(row.resource_id);
		if (!resourceId) return undefined;
		const membership = membershipFrom(row);
		if (!membership) {
			invalidMemberships.add(resourceId);
			continue;
		}
		const current = memberships.get(resourceId);
		if (current) current.push(membership);
		else memberships.set(resourceId, [membership]);
	}
	return { memberships, invalidMemberships };
}

async function readAccessBatchInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessBatchInput,
	resourceIds: readonly string[],
	requestingPrincipals: readonly ResourceRef[] | undefined,
): Promise<readonly SharingAccessSnapshot[]> {
	const {
		options,
		descriptor,
		resourceSqlType,
		resourceSelection,
		resourceTable,
		tenantColumn,
		idColumn,
		ownerTable,
		memberTable,
	} = context;
	// R6: a flat read never serves a tenant whose hierarchy enrollment has started; an enrolled one
	// is served from the registered hierarchy, every requested resource at this one read point or
	// the whole batch is unavailable (no silently shorter page).
	const mode = await postgresReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context);
	// B2: physical existence first. A physically absent id (after tenant health and identity) is
	// left out exactly as a flat batch leaves it out (the listing decides what a vanished candidate
	// means); an extant id with an absent link is `corrupt` and fails the whole batch.
	const inherited = new Map<string, InheritedRead>();
	let ineligible = false;
	if (mode.kind === "inherited")
		for (const resourceId of resourceIds) {
			const read = await postgresInheritedTargetRead(
				context,
				transaction,
				mode,
				input.tenantId,
				resourceId,
				inheritedActor(input.requiredEligibleSubjects),
				physicallyPresent(context, transaction, input.tenantId, resourceId),
			);
			if (read.identity === undefined) ineligible = true;
			if (!isInheritedTargetMissing(read)) inherited.set(resourceId, read);
		}
	// An actor the local projection finds ineligible reads nothing, as an ordinary read answers.
	if (ineligible) return Object.freeze([]);
	// Flat batches keep the adapter's eligibility fence; an inherited batch is decided by the
	// complete local projection alone (never the generic callback).
	if (boundAdapter(context)) {
		await assertBoundGraphAbsent(context, transaction, input.tenantId);
		await verifyBoundTransaction(context, transaction, "read");
	} else if (
		mode.kind === "flat" &&
		(await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.tenantId,
			subjects: input.requiredEligibleSubjects,
		})) !== true
	)
		return Object.freeze([]);
	let batchPrincipals = requestingPrincipals;
	let batchDecision: Awaited<ReturnType<typeof expandPostgresLineageRead>>["decision"];
	let batchUnqualified = false;
	if (batchPrincipals && batchPrincipals.length > 0) {
		const expanded = await expandPostgresLineageRead(
			context,
			transaction,
			input.tenantId,
			batchPrincipals,
		);
		batchPrincipals = expanded.principals;
		batchDecision = expanded.decision;
	} else if (mode.kind === "flat") {
		// Same unprojected rule as readAccess: current profile, no imaginary actor.
		batchUnqualified =
			(await observePostgresGroupGraph(context, transaction, input.tenantId)).kind === "nested";
	}
	const resourceIdsParameter = Object.freeze(resourceIds);
	const resourceRows = await transaction.query<ResourceRow>(
		`SELECT ${resourceSelection} FROM ${resourceTable} WHERE ${tenantColumn} = $1 AND ${idColumn} = ANY(CAST($2 AS ${resourceSqlType}[]))`,
		values(input.tenantId, resourceIdsParameter),
	);
	const ownerRows = await transaction.query<SqlRow>(
		`SELECT * FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = ANY(CAST($2 AS ${resourceSqlType}[]))`,
		values(input.tenantId, resourceIdsParameter),
	);
	const membershipRows = await transaction.query<SqlRow>(
		batchPrincipals
			? `SELECT ${memberColumns} FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = ANY(CAST($2 AS ${resourceSqlType}[])) AND ${principalPairSql("membership", "$3", "$4")} AND ${liveMembershipSql("membership", "$5")} ORDER BY resource_id, subject_type, subject_id`
			: `SELECT ${memberColumns} FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = ANY(CAST($2 AS ${resourceSqlType}[])) AND ${liveMembershipSql("membership", "$3")} ORDER BY resource_id, subject_type, subject_id`,
		batchPrincipals
			? values(
					input.tenantId,
					resourceIdsParameter,
					...principalArrays(batchPrincipals),
					expiryClock(context),
				)
			: values(input.tenantId, resourceIdsParameter, expiryClock(context)),
	);
	const owners = ownershipsByResource(ownerRows.rows);
	const groupedMemberships = membershipsByResource(membershipRows.rows);
	if (!owners || !groupedMemberships) return Object.freeze([]);
	const { memberships, invalidMemberships } = groupedMemberships;
	const snapshots: SharingAccessSnapshot[] = [];
	for (const resource of resourceRows.rows) {
		const resourceId = asString(resource[descriptor.idColumn]);
		const owner = resourceId ? owners.get(resourceId) : undefined;
		if (!resourceId || !owner || invalidMemberships.has(resourceId)) continue;
		const validated = validatedSnapshot(context, resource, resourceId);
		if (!validated) continue;
		snapshots.push(
			Object.freeze({
				tenantId: input.tenantId,
				resourceId,
				resource: validated.resource,
				resourceVersion: validated.resourceVersion,
				sharingRevision: validated.sharingRevision,
				ownership: owner.ownership,
				memberships: Object.freeze(memberships.get(resourceId) ?? []),
				...owner.incarnation,
			}),
		);
	}
	const finished =
		mode.kind === "inherited"
			? // Every requested, physically extant (hence linked) resource must be present; a physically
				// absent id was proved absent at this read point and is left out like a flat batch does.
				snapshots.length !== inherited.size
				? undefined
				: snapshots.map((snapshot) => {
						const read = inherited.get(snapshot.resourceId);
						if (!read) throw new HierarchyUnavailableError("corrupt");
						return inheritedSnapshot(snapshot, read, mode.hierarchy);
					})
			: snapshots;
	if (!finished) throw new HierarchyUnavailableError("corrupt");
	if (batchDecision)
		for (const snapshot of finished) attachGraphSnapshotDecision(snapshot, batchDecision);
	else if (batchUnqualified)
		for (const snapshot of finished) markUnqualifiedGraphSnapshot(snapshot);
	return Object.freeze(finished);
}

export async function readAccessBatch(
	context: PostgresAdapterContext,
	input: ReadAccessBatchInput,
): Promise<readonly SharingAccessSnapshot[]> {
	requireBoundInvocation(context);
	const { options } = context;
	if (input.resourceIds.length > MAX_ACCESS_BATCH_SIZE) {
		throw new RangeError(`resourceIds must contain at most ${MAX_ACCESS_BATCH_SIZE} entries`);
	}
	const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
	if (requestingPrincipals === null)
		return readSnapshot(context, input.tenantId, async () => Object.freeze([]));
	if (!validPostgresId(input.tenantId, context.tenantSqlType)) return Object.freeze([]);
	// An ID its column rejects names no resource, so it is left out like any other absent one.
	const resourceIds = [...new Set(input.resourceIds)].filter((resourceId) =>
		validPostgresId(resourceId, context.resourceSqlType),
	);
	if (resourceIds.length === 0)
		return readSnapshot(context, input.tenantId, async () => Object.freeze([]));
	return confirmedOuterRead(context, () =>
		withBoundSerializableRetry(
			context,
			(transaction) =>
				readAccessBatchInTransaction(
					context,
					transaction,
					input,
					resourceIds,
					requestingPrincipals,
				),
			options.serializableRetry,
		),
	);
}

async function verifyRead(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<void> {
	await postgresReadMode(context, tx, tenantId, undefined);
	await assertBoundGraphAbsent(context, tx, tenantId);
	await verifyBoundTransaction(context, tx, "read");
}

function readSnapshot<T>(
	context: PostgresAdapterContext,
	tenantId: string,
	operation: (tx: ParameterizedSqlExecutor) => Promise<T>,
): Promise<T> {
	if (!boundAdapter(context)) return operation(context.sql);
	return withBoundSerializableRetry(context, async (tx) => {
		await verifyRead(context, tx, tenantId);
		return operation(tx);
	});
}

export async function readInvitation(
	context: PostgresAdapterContext,
	input: ReadInvitationInput,
): Promise<SharingInvitation | undefined> {
	requireBoundInvocation(context);
	if (!validResourceKey(context, input.tenantId, input.resourceId)) return undefined;
	return readSnapshot(context, input.tenantId, (tx) =>
		readInvitationInTransaction(context, tx, input),
	);
}

/**
 * Every invitation of the resource that is neither consumed nor revoked, oldest first. Expiry is
 * the module's to judge with its own clock, so expired invitations are included. One row that
 * does not decode throws `PostgresSharingRowError` rather than answering part of the list or none
 * of it, which would hide invitations that can still be accepted.
 *
 * With `incarnationId` (the identifier of the snapshot the caller was authorized on), the list
 * answers only for that incarnation: when the key's live owner row carries another identifier, or
 * the key has no owner, it answers `undefined`. The owner lookup and the invitations are one
 * statement, so they read one snapshot.
 */
export async function listPendingInvitations(
	context: PostgresAdapterContext,
	input: ListPendingInvitationsInput,
): Promise<readonly SharingInvitation[] | undefined> {
	requireBoundInvocation(context);
	const { invitationTable, ownerTable } = context;
	if (!validResourceKey(context, input.tenantId, input.resourceId))
		return input.incarnationId === undefined ? Object.freeze([]) : undefined;
	return readSnapshot(context, input.tenantId, async (sql) => {
		// One row per pending invitation, or a single filler row (no `invitation_id`) when none is
		// pending, each carrying the live owner's identifier.
		const result = await sql.query<SqlRow>(
			`SELECT live.incarnation_id AS live_incarnation_id, invitation.*
FROM (SELECT (SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2) AS incarnation_id) AS live
LEFT JOIN ${invitationTable} AS invitation
  ON invitation.tenant_id = $1 AND invitation.resource_id = $2
  AND invitation.consumed_at IS NULL AND invitation.revoked_at IS NULL
ORDER BY invitation.created_at, invitation.invitation_id${input.bounded ? ` LIMIT ${MAX_PENDING_INVITATIONS + 1}` : ""}`,
			values(input.tenantId, input.resourceId),
		);
		if (
			input.incarnationId !== undefined &&
			first(result)?.live_incarnation_id !== input.incarnationId
		)
			return undefined;
		if (input.bounded && result.rows.length > MAX_PENDING_INVITATIONS) return undefined;
		const invitations = result.rows
			.filter((row) => isPresent(row.invitation_id))
			.map((row) => {
				const invitation = invitationFrom(row);
				if (!invitation)
					throw new PostgresSharingRowError(
						sharingTables(context.descriptor).invitation,
						"a pending invitation row does not decode",
					);
				return invitation;
			});
		return Object.freeze(invitations);
	});
}

/**
 * The audit position format: `occurred_at` in UTC at its full microsecond precision, as
 * `to_char` renders it below. Unlike `occurred_at::text`, it reads the same whatever the
 * session's `DateStyle` and `TimeZone`, and PostgreSQL parses it back to the exact instant.
 */
const AUDIT_POSITION_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;

/** Whether `value` is an instant in `AUDIT_POSITION_TIME` form that names a real calendar time. */
function validAuditPositionTime(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = AUDIT_POSITION_TIME.exec(value);
	if (!match) return false;
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
	return (
		year >= 1 &&
		monthDays !== undefined &&
		day >= 1 &&
		day <= monthDays &&
		hour <= 23 &&
		minute <= 59 &&
		second <= 59
	);
}

/**
 * An event ID a position may carry: a non-empty string of at most `MAX_AUDIT_EVENT_ID_LENGTH`
 * UTF-16 units that PostgreSQL `text` can hold. The bound is wider than an opaque ID's so that
 * history written with longer lifecycle event IDs stays readable.
 */
function validAuditEventId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_AUDIT_EVENT_ID_LENGTH &&
		validPostgresId(value, "text")
	);
}

/** A position after one event: its exact `occurred_at` and its ID. */
interface AuditPosition {
	readonly occurredAt: string;
	readonly eventId: string;
}

/**
 * Open an audit cursor strictly, before PostgreSQL sees any of it: a non-empty string of at most
 * `MAX_AUDIT_CURSOR_LENGTH` characters holding the JSON pair `[occurred_at, event_id]` this
 * adapter issued, the event ID bounded by `MAX_AUDIT_EVENT_ID_LENGTH`. Anything else throws `InvalidPostgresAuditCursorError`.
 */
function parseAuditPosition(cursor: unknown): AuditPosition {
	if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_AUDIT_CURSOR_LENGTH)
		throw new InvalidPostgresAuditCursorError();
	let parsed: unknown;
	try {
		parsed = JSON.parse(cursor);
	} catch {
		throw new InvalidPostgresAuditCursorError();
	}
	if (!Array.isArray(parsed) || parsed.length !== 2) throw new InvalidPostgresAuditCursorError();
	const [occurredAt, eventId] = parsed as readonly unknown[];
	if (!validAuditPositionTime(occurredAt) || !validAuditEventId(eventId))
		throw new InvalidPostgresAuditCursorError();
	return Object.freeze({ occurredAt, eventId });
}

/**
 * The cursor after `row`, or `undefined` when the row's position cannot be issued as one: a time
 * outside the format's range (`to_char` gave `NULL` or another shape), an ID a cursor cannot
 * carry, or an encoding longer than `MAX_AUDIT_CURSOR_LENGTH`.
 */
function auditCursor(row: SqlRow): string | undefined {
	const occurredAt = row.occurred_at_text;
	const eventId = row.event_id;
	if (!validAuditPositionTime(occurredAt) || !validAuditEventId(eventId)) return undefined;
	const cursor = JSON.stringify([occurredAt, eventId]);
	return cursor.length <= MAX_AUDIT_CURSOR_LENGTH ? cursor : undefined;
}

const UNANCHORED_AUDIT_CURSOR = "audit cursor does not name an event of this resource";

const EMPTY_AUDIT_PAGE: AuditEventPage = Object.freeze({
	events: Object.freeze([]),
	exhausted: true,
});

function isPresent(value: unknown): boolean {
	return value !== null && value !== undefined;
}

/**
 * One page of the resource's audit events, newest first by `(occurred_at, event_id)` descending,
 * with `event_id` compared in code-unit order (`COLLATE "C"`) whatever the database's collation.
 * Only the key's current incarnation is listed: rows whose `incarnation_id` is the identifier on
 * the key's live owner row. Earlier resources under the same key (deleted, or moved away, and
 * re-created, or replaced by a resource moved in) carry other identifiers, and legacy rows of keys
 * with no owner at upgrade time carry none, so neither is ever listed; a key with no owner row lists
 * nothing. With `incarnationId` (the identifier of the snapshot the caller was authorized on),
 * the read answers `undefined` when the live owner row carries another identifier or the key has
 * no owner, so a deletion and re-creation between authorization and listing never lists the new
 * resource's events. It fetches `limit + 1` rows to learn whether another page follows. A cursor must name an
 * event of this tenant and resource in the current incarnation: one issued for another key or
 * another incarnation, even a well-formed one, is refused rather than read as a position here.
 *
 * The owner lookup, the cursor's anchor check, and the page are one statement, so all three read
 * one snapshot whatever the executor's isolation: a deletion or re-creation committing
 * concurrently cannot pass a cursor the page then reads under another incarnation. The
 * `(tenant_id, resource_id, incarnation_id, occurred_at DESC)` index serves the page.
 *
 * A row that does not decode, and a page whose last row cannot be issued as a cursor, throw
 * `PostgresSharingRowError`; the read never answers a short or empty page in their place.
 */
export async function listAuditEvents(
	context: PostgresAdapterContext,
	input: ListAuditEventsInput,
): Promise<AuditEventPage | undefined> {
	requireBoundInvocation(context);
	const { auditTable, ownerTable, descriptor } = context;
	const limit = input.limit;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_PAGE_LIMIT) {
		throw new RangeError(`limit must be an integer from 1 to ${MAX_AUDIT_PAGE_LIMIT}`);
	}
	const position = input.cursor === undefined ? undefined : parseAuditPosition(input.cursor);
	if (!validResourceKey(context, input.tenantId, input.resourceId)) {
		// No owner and no event can exist under a key the columns reject, so no incarnation is
		// live there and no cursor can name an event.
		if (input.incarnationId !== undefined) return undefined;
		if (position) throw new InvalidPostgresAuditCursorError(UNANCHORED_AUDIT_CURSOR);
		return boundAdapter(context) ? undefined : EMPTY_AUDIT_PAGE;
	}
	return readSnapshot(context, input.tenantId, async (sql) => {
		// One row for the owner's identifier and the anchor check (`anchored` is NULL when the cursor
		// names no event of the current incarnation), joined to the page's rows; `listed` marks the rows
		// that are events. Each reference to the live identifier is a scalar subquery, so the planner
		// can probe `(tenant_id, resource_id, incarnation_id, occurred_at DESC)` with it, and the range
		// bound `occurred_at <= $3` in front of the exact keyset predicate bounds the index scan. No
		// owner row makes the identifier NULL, so nothing is listed and no cursor is anchored.
		// `$3` is declared `text`: postgres.js serializes a parameter PostgreSQL describes as
		// `timestamptz` through a JavaScript `Date`, which drops the position's microseconds. The null
		// tests stay on the bare text, because the planner folds those but not the STABLE cast, and an
		// unfolded `OR` would keep `occurred_at <= $3` out of the index condition.
		const result = await sql.query<SqlRow>(
			`WITH anchor AS (
  SELECT (SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2) AS live_incarnation_id,
    CASE WHEN $3::text IS NULL OR EXISTS (
      SELECT 1 FROM ${auditTable} AS audit
      WHERE audit.tenant_id = $1 AND audit.resource_id = $2
        AND audit.incarnation_id = (SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2)
        AND audit.occurred_at = $3::text::timestamptz AND audit.event_id COLLATE "C" = $4::text
    ) THEN 1 END AS anchored
)
SELECT anchor.live_incarnation_id, anchor.anchored, page.* FROM anchor LEFT JOIN LATERAL (
  SELECT 1 AS listed, audit.event_id, audit.tenant_id, audit.resource_id, audit.actor_type,
    audit.actor_id, audit.action, audit.subject_type, audit.subject_id, audit.invitation_id,
    audit.from_tenant_id, audit.to_tenant_id, audit.occurred_at, audit.idempotency_key, audit.lineage_direct,
    audit.lineage_witness, audit.source, audit.plan_digest,
    CASE WHEN audit.occurred_at >= '0001-01-01T00:00:00Z'::timestamptz
      THEN to_char(audit.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS occurred_at_text
  FROM ${auditTable} AS audit
  WHERE anchor.anchored IS NOT NULL AND audit.tenant_id = $1 AND audit.resource_id = $2
    AND audit.incarnation_id = (SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2)
    AND ($3::text IS NULL OR (audit.occurred_at <= $3::text::timestamptz
      AND (audit.occurred_at < $3::text::timestamptz
        OR (audit.occurred_at = $3::text::timestamptz AND audit.event_id COLLATE "C" < $4::text))))
  ORDER BY audit.occurred_at DESC, audit.event_id COLLATE "C" DESC
  LIMIT $5
) AS page ON true
ORDER BY page.occurred_at DESC, page.event_id COLLATE "C" DESC`,
			values(
				input.tenantId,
				input.resourceId,
				position?.occurredAt ?? null,
				position?.eventId ?? null,
				limit + 1,
			),
		);
		const head = first(result);
		// The caller's incarnation is checked first: a stale snapshot is denied, not told its cursor
		// is invalid. A cursor into another incarnation than the live one is still refused below.
		if (input.incarnationId !== undefined && head?.live_incarnation_id !== input.incarnationId)
			return undefined;
		if (!isPresent(head?.anchored))
			throw new InvalidPostgresAuditCursorError(UNANCHORED_AUDIT_CURSOR);
		const listed = result.rows.filter((row) => isPresent(row.listed));
		const rows = listed.slice(0, limit);
		const table = sharingTables(descriptor).audit;
		const key = { tenantId: input.tenantId, resourceId: input.resourceId };
		const events = rows.map((row) => {
			const event = auditEventFrom(row, descriptor.resourceType, key);
			if (!event) throw new PostgresSharingRowError(table, "an audit row does not decode");
			return event;
		});
		const exhausted = listed.length <= limit;
		// A page that is not exhausted holds `limit` rows, so its last row is the position after it.
		const nextCursor = exhausted ? undefined : auditCursor(rows[limit - 1] as SqlRow);
		if (!exhausted && !nextCursor)
			throw new PostgresSharingRowError(
				table,
				`the position after the page's last event cannot be issued as a cursor of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
			);
		const page = Object.freeze({
			events: Object.freeze(events),
			...(nextCursor ? { nextCursor } : {}),
			exhausted,
		});
		if (boundAdapter(context))
			bindBoundAuditScope(page, readAndClearBoundScope(sql), head?.live_incarnation_id);
		return page;
	});
}

export async function readMutationIdempotency(
	context: PostgresAdapterContext,
	input: ReadMutationIdempotencyInput,
): Promise<ReadMutationIdempotencyResult> {
	requireBoundInvocation(context);
	if (!validResourceKey(context, input.tenantId, input.resourceId)) {
		// Storage claimed as inheriting classifies the tenant first, as for any other key.
		await classifyBeforeClosedKey(context, input.tenantId);
		return { status: "missing" };
	}
	// Current B, then graph admission or proved absence, before the idempotency row. A stored
	// success is not returned from a snapshot that has not classified the route.
	return confirmedOuterRead(context, () =>
		withReceiptRetry(context, async (transaction) => {
			await flatWriterBarrier(context, transaction, [input.tenantId]);
			await assertBoundGraphAbsent(context, transaction, input.tenantId);
			const gate = await admitPostgresGroupGraph(context, transaction, input.tenantId);
			if (gate.kind !== "flat") refuseUnsupportedBoundRoute(context);
			const replay = await readIdempotency(context, transaction, input);
			await verifyBoundReplay(context, transaction, input, replay);
			return replay;
		}),
	);
}

/** Read the owner side first. A hidden or missing application row must fail the page. */
export async function readOwnerInventory(
	context: PostgresAdapterContext,
	input: Parameters<NonNullable<SharingAdapter["readOwnerInventory"]>>[0],
) {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	const { tenantId, owner, type, limit, after } = captureOwnerRead(input);
	if (type !== context.descriptor.resourceType || context.groupSubjectTypes.has(owner.type))
		throw new TypeError("Invalid resource or owner type for owner inventory");
	if (
		!validPostgresId(tenantId, context.tenantSqlType) ||
		canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId ||
		(after !== undefined &&
			(!validCursor(after, context.resourceSqlType) ||
				canonicalPostgresId(after, context.resourceSqlType) !== after))
	)
		throw new TypeError("Owner inventory requires canonical PostgreSQL keys");
	// Text pages require byte order. A default-collation index may still need a sort
	// unless its resource_id key also uses COLLATE "C".
	const order = context.resourceSqlType === "uuid" ? "o.resource_id" : 'o.resource_id COLLATE "C"';
	const { ownerTable, resourceTable, idColumn, tenantColumn, revisionColumn } = context;
	return withSerializableRetry(
		context.sql,
		async (tx) => {
			await flatReadProbe(context, tx, tenantId);
			const encoding = (
				await tx.query<SqlRow>(
					"SELECT current_setting('server_encoding') AS encoding, current_setting('client_encoding') AS client_encoding",
				)
			).rows[0];
			if (encoding?.encoding !== "UTF8" || encoding.client_encoding !== "UTF8")
				throw new OwnerInventoryUnavailableError("invalid_page");
			const result = await tx.query<SqlRow>(
				`SELECT o.tenant_id, o.resource_id, o.subject_type, o.subject_id, o.incarnation_id,
       CAST(r.${revisionColumn} AS TEXT) AS sharing_revision
FROM ${ownerTable} AS o
LEFT JOIN ${resourceTable} AS r ON o.tenant_id = r.${tenantColumn} AND o.resource_id = r.${idColumn}
WHERE o.tenant_id = $1 AND o.subject_type = $2 AND o.subject_id = $3
  ${after === undefined ? "" : `AND ${order} > $5`}
ORDER BY ${order} ASC LIMIT $4`,
				values(tenantId, owner.type, owner.id, limit + 1, ...(after === undefined ? [] : [after])),
			);
			const rows = storedOwnerRows(type, result);
			for (const {
				resource: { id },
			} of rows) {
				if (
					!validPostgresId(id, context.resourceSqlType) ||
					canonicalPostgresId(id, context.resourceSqlType) !== id
				)
					throw new OwnerInventoryUnavailableError("invalid_page");
			}
			return { rows, exhausted: rows.length <= limit };
		},
		context.options.serializableRetry,
	);
}

/**
 * Advisory and other raw candidate lists. Graph expansion and the membership filter share one
 * snapshot. A strict page calls {@link listCandidatesInTransaction} on its own transaction
 * instead, so this does not open a second one. Sampled preview evaluation after the list is
 * still per resource.
 */
export async function listCandidates(
	context: PostgresAdapterContext,
	input: ListCandidatesInput,
): Promise<AccessibleCandidatePage> {
	requireBoundInvocation(context);
	return confirmedOuterRead(context, () =>
		withBoundSerializableRetry(
			context,
			(transaction) => listCandidatesInTransaction(context, input, undefined, false, transaction),
			context.options.serializableRetry,
		),
	);
}

interface KeyScan {
	readonly selection: AuthorizedKeySelection | undefined;
	readonly evaluatedAt: string;
	readonly progress: { expectedFirst?: string };
}

export async function listCandidatesInTransaction(
	context: PostgresAdapterContext,
	input: ListCandidatesInput,
	keys?: KeyScan,
	strictPage = false,
	sql = context.sql,
): Promise<AccessibleCandidatePage> {
	const { resourceSqlType, resourceTable, tenantColumn, idColumn, ownerTable, memberTable } =
		context;
	if (input.resourceIds.length > MAX_CANDIDATE_HINT_SIZE) {
		throw new RangeError(`resourceIds must contain at most ${MAX_CANDIDATE_HINT_SIZE} entries`);
	}
	const limit = input.limit;
	const cursor = input.cursor;
	if (cursor !== undefined) validateCursor(cursor, resourceSqlType);
	const capturedPrincipals = captureRequestingPrincipals(input.principals);
	if (!capturedPrincipals) {
		throw new RangeError(
			`principals must contain 1 to ${1 + MAX_GROUP_PRINCIPALS} well-formed references`,
		);
	}
	const memberRoles = captureMemberRoleHint(input.memberRoles);
	if (memberRoles === null) {
		throw new RangeError(
			`memberRoles must contain at most ${MAX_CANDIDATE_HINT_SIZE} valid member-role labels`,
		);
	}
	// A tenant its column rejects holds no resources; a hint its column rejects names none.
	if (!validPostgresId(input.tenantId, context.tenantSqlType)) {
		if (input.refuseFlat || storageInheriting(context.options))
			throw new HierarchyUnavailableError("not_enrolled");
		return Object.freeze({ candidates: Object.freeze([]), exhausted: true });
	}
	if (!strictPage && boundAdapter(context)) await verifyRead(context, sql, input.tenantId);
	const principals = await expandPostgresLineagePrincipals(
		context,
		sql,
		input.tenantId,
		capturedPrincipals,
	);
	const resourceIds = Object.freeze(
		input.resourceIds.filter((resourceId) => validPostgresId(resourceId, resourceSqlType)),
	);
	// An enrolled tenant's inherited access is not membership-driven: when Sharing passed the
	// evaluating runtime and the adapter serves inherited reads, scan every tenant resource; the
	// hydration then decides each at one read point. Flat tenants keep their plan.
	// With the evaluating runtime, the route is always proved first. Without it, storage claimed as
	// inheriting still proves the route before any candidate (the all-tenant plan included), so a
	// flat tenant answers by type; other storage keeps its earlier plan and statement count.
	let inherited = false;
	if (input.hierarchy !== undefined) {
		inherited =
			(await postgresReadMode(context, sql, input.tenantId, input.hierarchy)).kind === "inherited";
		if (!inherited && (input.refuseFlat || storageInheriting(context.options)))
			throw new HierarchyUnavailableError("not_enrolled");
		if (inherited) {
			refuseUnsupportedBoundRoute(context);
			await validatePostgresQueryAdmission(context, sql, input.tenantId, input.hierarchy);
		}
	} else if (storageInheriting(context.options))
		await postgresTenantEnrolled(context, sql, input.tenantId);
	// A complete read may narrow the source even for an enrolled tenant. Keep admission and
	// graph validation above, and all membership and ancestor evidence in strict hydration.
	if (keys?.selection) {
		const actor = capturedPrincipals[0];
		if (!actor) throw new ConsistencyUnavailableError("dependency_unavailable");
		return selectedKeyCandidates(context, input, actor, keys, inherited);
	}
	const includeAll = input.includeAllTenantResources || inherited;
	const candidateId = includeAll ? idColumn : "resource_id";
	// Filter IDs the lookahead row included, so one unrepresentable application ID cannot
	// block later valid pages.
	const candidateIdFilter =
		resourceSqlType === "text" ? ` AND ${representableTextIdSql(candidateId)}` : "";
	// Owner and member rows are matched on exact (type, id) principal pairs. UNION returns each
	// resource once however many principals reach it, and the outer ORDER BY applies the
	// application column's collation (it outranks the sharing tables' default collation), so one
	// cursor orders the whole page. Cursor filtering and the limit stay outside the UNION for that
	// reason: a per-branch ORDER BY would use the sharing table's collation instead.
	// Memberships whose role cannot grant the action (memberRoles) are left out, and the
	// tenant-wide and hinted-ID branches keep only resources with an ownership row: an application
	// row Sharing never initialized is not a Sharing resource (every read skips it), so it is never a
	// candidate, and a strict page never treats it as missing examined data. These are pre-filters:
	// Rolebook confirms every candidate.
	const query = includeAll
		? `SELECT ${idColumn} AS resource_id FROM ${resourceTable} AS candidate WHERE ${tenantColumn} = $1 AND (CAST($2 AS ${resourceSqlType}) IS NULL OR ${idColumn} > CAST($2 AS ${resourceSqlType}))${candidateIdFilter} AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = candidate.${idColumn}) ORDER BY ${idColumn} ASC LIMIT $3`
		: `SELECT resource_id FROM (
  SELECT resource_id FROM ${ownerTable} AS ownership WHERE tenant_id = $1 AND ${principalPairSql("ownership", "$3", "$4")}
  UNION
  SELECT resource_id FROM ${memberTable} AS membership WHERE tenant_id = $1 AND ${principalPairSql("membership", "$3", "$4")} AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))
  UNION
  SELECT ${idColumn} AS resource_id FROM ${resourceTable} AS hinted WHERE ${tenantColumn} = $1 AND ${idColumn} = ANY(CAST($5 AS ${resourceSqlType}[])) AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = hinted.${idColumn})
) candidates WHERE (CAST($2 AS ${resourceSqlType}) IS NULL OR resource_id > CAST($2 AS ${resourceSqlType}))${candidateIdFilter} ORDER BY resource_id ASC LIMIT $6`;
	const result = includeAll
		? await sql.query<SqlRow>(query, values(input.tenantId, cursor ?? null, limit + 1))
		: await sql.query<SqlRow>(
				query,
				values(
					input.tenantId,
					cursor ?? null,
					...principalArrays(principals),
					resourceIds,
					limit + 1,
					memberRoles ?? null,
				),
			);
	return candidatePage(result.rows, limit, resourceSqlType, keys?.progress);
}

/** Source direct keys from the subject index before applying the scan limit. Never prefilter
 * by the direct role: an independent grant can supply the requested permission. */
async function selectedKeyCandidates(
	context: PostgresAdapterContext,
	input: ListCandidatesInput,
	actor: ResourceRef,
	{ selection, evaluatedAt, progress }: KeyScan,
	inherited: boolean,
): Promise<AccessibleCandidatePage> {
	const { sql, memberTable, ownerTable, resourceTable, tenantColumn, idColumn } = context;
	const tenantKey = pageKey(context.tenantSqlType);
	const resourceKey = pageKey(context.resourceSqlType);
	const target = resourceKey.column(`r.${idColumn}`);
	const directMembershipOnly = selection?.directMembershipOnly;
	// Selected IDs are exact application references. Never expand a UUID alias to
	// a different string, or cast invalid input. An empty selection stays empty.
	const resourceIds = selection?.resourceIds?.filter(resourceKey.canonical);
	const { tenantId, cursor, limit } = input;
	if (!directMembershipOnly && !resourceIds)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	// An application-selected ID can be absent. On flat storage, ignore application rows
	// never initialized for sharing. A membership with a missing owner must still reach
	// strict hydration, as must every physical target on an enrolled hierarchy.
	const result = directMembershipOnly
		? await sql.query(
				`SELECT tenant_id, subject_type, subject_id, resource_id FROM ${memberTable}
			 WHERE tenant_id = ${tenantKey.scalar(1)} AND subject_type = $2 AND subject_id = $3
			   AND (expires_at IS NULL OR expires_at > $4::timestamptz)
			   AND (${resourceKey.array(5)} IS NULL OR resource_id = ANY(${resourceKey.array(5)}))
			   AND (${resourceKey.scalar(6)} IS NULL OR resource_id > ${resourceKey.scalar(6)})
			 ORDER BY resource_id LIMIT $7`,
				values(
					tenantId,
					actor.type,
					actor.id,
					evaluatedAt,
					resourceIds ?? null,
					cursor ?? null,
					limit + 1,
				),
			)
		: await sql.query(
				`SELECT r.${tenantColumn} AS tenant_id, r.${idColumn} AS resource_id
			 FROM ${resourceTable} AS r
			 WHERE ${tenantKey.column(`r.${tenantColumn}`)} = ${tenantKey.scalar(1)} AND ${target} = ANY(${resourceKey.array(2)})
			   AND ($3::boolean
			     OR EXISTS (SELECT 1 FROM ${ownerTable} o WHERE o.tenant_id = ${tenantKey.scalar(1)} AND o.resource_id = ${target})
			     OR EXISTS (SELECT 1 FROM ${memberTable} m WHERE m.tenant_id = ${tenantKey.scalar(1)} AND m.resource_id = ${target}))
			 ORDER BY ${target} LIMIT $4`,
				values(tenantId, resourceIds ?? [], inherited, limit + 1),
			);
	// Validate the lookahead too. A supplied selection always fits in one full batch.
	if (resourceIds && result.rows.length > resourceIds.length)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	for (const row of result.rows) {
		if (
			row.tenant_id !== tenantId ||
			(directMembershipOnly && (row.subject_type !== actor.type || row.subject_id !== actor.id))
		)
			throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return candidatePage(result.rows, limit, context.resourceSqlType, progress);
}

function candidatePage(
	rows: readonly SqlRow[],
	limit: number,
	resourceSqlType: "text" | "uuid",
	progress?: KeyScan["progress"],
): AccessibleCandidatePage {
	const ids = rows.map((row) => candidateCursor(row.resource_id, resourceSqlType));
	// A complete read stays in one snapshot. The extra row that proved there was
	// another batch must reappear as its first ID, even if the driver reports exhaustion.
	if (progress) {
		if (progress.expectedFirst !== undefined && ids[0] !== progress.expectedFirst)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		const next = ids[limit];
		if (next !== undefined) progress.expectedFirst = next;
	}
	const pageIds = ids.slice(0, limit);
	const exhausted = ids.length <= limit;
	const nextCursor = pageIds.at(-1);
	return Object.freeze({
		candidates: Object.freeze(
			pageIds.map((resourceId) => Object.freeze({ resourceId, cursor: resourceId })),
		),
		...(!exhausted && nextCursor ? { nextCursor } : {}),
		exhausted,
	});
}

/**
 * Private SQL-attested evaluation view. PostgreSQL microseconds must not be rounded
 * into JS milliseconds and then re-filtered: that could silently remove a live deny.
 * Only this internal entry point removes expiry, after exact SQL live selection.
 */
export async function readAuthorizationAccessInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	protectedResourceRow?: SqlRow,
): Promise<
	| { readonly storage: SharingAccessSnapshot; readonly evaluation: SharingAccessSnapshot }
	| undefined
> {
	const storage = await readAccessRows(
		context,
		transaction,
		input,
		TRANSACTION_TIME,
		protectedResourceRow,
	);
	if (!storage) return undefined;
	const memberships = storage.memberships.map(
		({ expiresAt: _expiresAt, expiryRemainderMicros: _micros, ...membership }) =>
			Object.freeze(membership),
	);
	return Object.freeze({
		storage,
		evaluation: Object.freeze({ ...storage, memberships: Object.freeze(memberships) }),
	});
}

/**
 * C2 (internal; not a package export): the ACTIVE-ENROLLED protected decision read. The input must
 * carry the evaluating hierarchy runtime; `protectedResourceRow` is the row the protected writer
 * already locked (the managed-load row for a managed update). The result is the inherited
 * evidence-bearing snapshot of this transaction carrying the transaction-time exact membership-row
 * evidence that `sameAuthorizationMemberships` and `sealAuthorizationAccess` consume. Evaluation
 * uses the SAME snapshot (its inherited evidence is what Core projects); an expiry-stripped copy
 * would lose that evidence. A flat tenant is refused (`postgresReadMode` needs the runtime and an
 * enrolled tenant): this entry never serves a flat read.
 */
export async function readEnrolledAuthorizationAccessInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	protectedResourceRow?: SqlRow,
): Promise<
	| { readonly storage: SharingAccessSnapshot; readonly evaluation: SharingAccessSnapshot }
	| undefined
> {
	if (input.hierarchy === undefined) throw new HierarchyUnavailableError("enrolled");
	const storage = await readAccessRows(
		context,
		transaction,
		input,
		TRANSACTION_TIME,
		protectedResourceRow,
	);
	if (!storage) return undefined;
	if (!inheritedEvidence(storage)) throw new HierarchyUnavailableError("enrolled");
	return Object.freeze({ storage, evaluation: storage });
}

/**
 * Enrolled protected evidence using the target row the writer already locked. `lockedTarget` is
 * that transaction's target row (the managed-load row when the operation loaded one).
 * `lockedAncestors` is only a length bound: those rows are not substituted for the hierarchy
 * read. This entry does not call `resourceRow` and does not open a transaction.
 */
export async function readLockedProtectedEvidence(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ReadAccessInput,
	lockedTarget: SqlRow,
	managedRow?: SqlRow,
	lockedAncestors?: readonly SqlRow[],
): Promise<
	| { readonly storage: SharingAccessSnapshot; readonly evaluation: SharingAccessSnapshot }
	| undefined
> {
	if (!lockedTarget || typeof lockedTarget !== "object")
		throw new HierarchyUnavailableError("corrupt");
	if (lockedAncestors !== undefined && lockedAncestors.length > 32)
		throw new HierarchyUnavailableError("corrupt");
	return readEnrolledAuthorizationAccessInTransaction(
		context,
		transaction,
		input,
		managedRow ?? lockedTarget,
	);
}

/** The most resources one named-query hydration reads: one candidate batch. */
export const MAX_QUERY_HYDRATION = 200;

/**
 * Named-query hydration: the authoritative snapshots of up to `MAX_QUERY_HYDRATION` candidates,
 * read through the page's own transaction (never a nested or separate one) in three statements.
 * Strict where `readAccessBatch` is lenient: every requested ID must have exactly one resource row
 * of this tenant that maps to it and exactly one decodable owner row, and every membership of the
 * requesting principals must decode, or the whole call throws `ConsistencyUnavailableError`, so a
 * candidate is never silently dropped. Memberships are selected live at the page's captured
 * `evaluatedAt` by SQL, then returned without `expiresAt`, so the module's clock cannot re-judge
 * them at a rounded instant. Text keys compare under `COLLATE "C"` to prevent a wider
 * match, and native UUID keys stay UUIDs. Driver output must match each requested ID exactly.
 */
export async function readQueryAccessBatchInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: {
		readonly tenantId: string;
		readonly resourceIds: readonly string[];
		readonly principals: readonly ResourceRef[];
		readonly evaluatedAt: string;
		readonly hierarchy?: HierarchyReadRuntime;
	},
): Promise<readonly SharingAccessSnapshot[]> {
	const unavailable = (): never => {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	};
	const { descriptor, resourceSelection, resourceTable, tenantColumn, idColumn } = context;
	const tenantKey = pageKey(context.tenantSqlType);
	const resourceKey = pageKey(context.resourceSqlType);
	const ids = input.resourceIds;
	const principals = captureRequestingPrincipals(input.principals);
	if (
		!tenantKey.canonical(input.tenantId) ||
		ids.length < 1 ||
		ids.length > MAX_QUERY_HYDRATION ||
		new Set(ids).size !== ids.length ||
		!ids.every(resourceKey.canonical) ||
		!principals
	)
		unavailable();
	// R6: a flat page/query never serves a tenant whose hierarchy enrollment has started; an
	// enrolled one (page path with the evaluating runtime) is served from the hierarchy, every
	// requested resource at this read point, or the whole page is unavailable.
	const mode = await postgresReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context);
	const idsParameter = Object.freeze([...ids]);
	const wanted = new Set(ids);
	const inherited = new Map<string, InheritedRead>();
	if (mode.kind === "inherited") {
		// Both live for this one attempt: a retry or another page opens its own.
		let session: InheritedReadSession | undefined;
		let presentIds: ReadonlySet<string> | undefined;
		// Read on the first target that reaches its existence check, so a tenant-level refusal still
		// comes first and issues no application-table statement.
		const readPresentIds = async (): Promise<ReadonlySet<string>> => {
			const rows = await transaction.query<SqlRow>(
				`SELECT ${tenantColumn} AS tenant_id, ${idColumn} AS resource_id FROM ${resourceTable} WHERE ${tenantKey.column(tenantColumn)} = ${tenantKey.scalar(1)} AND ${resourceKey.column(idColumn)} = ANY(${resourceKey.array(2)})`,
				values(input.tenantId, idsParameter),
			);
			const decoded = new Set<string>();
			for (const { tenant_id: tenant, resource_id: id } of rows.rows) {
				if (
					tenant !== input.tenantId ||
					typeof id !== "string" ||
					!wanted.has(id) ||
					decoded.has(id)
				)
					return unavailable();
				decoded.add(id);
			}
			return decoded;
		};
		const openSession = (tables: HierarchyControlTableNames) => {
			session ??= postgresInheritedReadSession(transaction, tables, context.tenantSqlType);
			return session;
		};
		for (const id of ids) {
			// The page's actor is its first requesting principal (the subject). B2: physical
			// existence first — an absent id gets the page's ordinary (flat) absent-row handling
			// below; an extant id with no link row is `corrupt`.
			const read = await postgresInheritedTargetRead(
				context,
				transaction,
				mode,
				input.tenantId,
				id,
				inheritedActor(input.principals.slice(0, 1)),
				async () => {
					presentIds ??= await readPresentIds();
					return presentIds.has(id);
				},
				undefined,
				openSession,
			);
			if (!isInheritedTargetMissing(read)) inherited.set(id, read);
		}
	}
	const resourceRows = await transaction.query<ResourceRow>(
		`SELECT ${resourceSelection} FROM ${resourceTable} WHERE ${tenantKey.column(tenantColumn)} = ${tenantKey.scalar(1)} AND ${resourceKey.column(idColumn)} = ANY(${resourceKey.array(2)})`,
		values(input.tenantId, idsParameter),
	);
	const ownerRows = await transaction.query<SqlRow>(
		`SELECT * FROM ${context.ownerTable} WHERE tenant_id = ${tenantKey.scalar(1)} AND resource_id = ANY(${resourceKey.array(2)})`,
		values(input.tenantId, idsParameter),
	);
	const expanded = await expandPostgresLineagePrincipals(
		context,
		transaction,
		input.tenantId,
		principals as readonly ResourceRef[],
	);
	const [types, subjectIds] = principalArrays(expanded);
	const membershipRows = await transaction.query<SqlRow>(
		`SELECT * FROM ${context.memberTable} AS membership WHERE tenant_id = ${tenantKey.scalar(1)} AND resource_id = ANY(${resourceKey.array(2)}) AND ${principalPairSql("membership", "$3", "$4")} AND (membership.expires_at IS NULL OR membership.expires_at > CAST($5 AS timestamptz)) ORDER BY resource_id, subject_type, subject_id`,
		values(input.tenantId, idsParameter, types, subjectIds, input.evaluatedAt),
	);
	const resources = new Map<string, ResourceRow>();
	for (const row of resourceRows.rows) {
		const id = row[descriptor.idColumn];
		if (
			row[descriptor.tenantColumn] !== input.tenantId ||
			typeof id !== "string" ||
			!wanted.has(id) ||
			resources.has(id)
		)
			unavailable();
		resources.set(id as string, row);
	}
	const owners = new Map<string, SqlRow>();
	for (const row of ownerRows.rows) {
		const id = row.resource_id;
		if (
			row.tenant_id !== input.tenantId ||
			typeof id !== "string" ||
			!wanted.has(id) ||
			owners.has(id)
		)
			unavailable();
		owners.set(id as string, row);
	}
	// One ordinal per distinct (type, id) pair. Nested maps keep the pair exact: no joined key.
	const ordinals = new Map<string, Map<string, number>>();
	let nextOrdinal = 0;
	for (const { type, id } of expanded) {
		const byId = ordinals.get(type) ?? new Map<string, number>();
		ordinals.set(type, byId);
		if (!byId.has(id)) byId.set(id, nextOrdinal++);
	}
	const memberships = new Map<string, SharingMembership[]>();
	const seenByResource = new Map<string, Set<number>>();
	for (const row of membershipRows.rows) {
		const id = row.resource_id;
		const membership = membershipFrom(row);
		const ordinal = membership && ordinals.get(membership.subject.type)?.get(membership.subject.id);
		const seen = seenByResource.get(id as string) ?? new Set<number>();
		// The evaluator skips unrelated subjects. Verify the projection before it can
		// silently discard a deny returned under a different subject.
		if (
			row.tenant_id !== input.tenantId ||
			typeof id !== "string" ||
			!wanted.has(id) ||
			!membership ||
			ordinal === undefined ||
			seen.has(ordinal)
		)
			return unavailable();
		seen.add(ordinal);
		seenByResource.set(id, seen);
		const { expiresAt: _expiresAt, expiryRemainderMicros: _micros, ...evaluation } = membership;
		const list = memberships.get(id) ?? [];
		list.push(Object.freeze(evaluation));
		memberships.set(id, list);
	}
	return Object.freeze(
		ids.map((id) => {
			const resource = resources.get(id);
			const ownerRow = owners.get(id);
			const ownership = ownerRow ? ownershipFrom(ownerRow) : undefined;
			const validated = resource ? validatedSnapshot(context, resource, id) : undefined;
			if (!resource || !ownerRow || !ownership || !validated) return unavailable();
			const flat = Object.freeze({
				tenantId: input.tenantId,
				resourceId: id,
				resource: validated.resource,
				resourceVersion: validated.resourceVersion,
				sharingRevision: validated.sharingRevision,
				ownership,
				memberships: Object.freeze(memberships.get(id) ?? []),
				...incarnationFrom(ownerRow),
			});
			if (mode.kind !== "inherited") return flat;
			const read = inherited.get(id);
			if (!read) return unavailable();
			return inheritedSnapshot(flat, read, mode.hierarchy);
		}),
	);
}

/** Compare full, exact SQL rows to catch callback changes, including sub-millisecond expiry rewrites. */
export function sameAuthorizationMemberships(
	before: SharingAccessSnapshot,
	after: SharingAccessSnapshot,
): boolean {
	const initial = authorizationEvidence.get(before);
	const current = authorizationEvidence.get(after);
	return !!initial && !!current && JSON.stringify(initial.rows) === JSON.stringify(current.rows);
}

/** Exact initial expiry/lifetime seal; one advancing timestamp governs every dependency. */
export async function sealAuthorizationAccess(
	transaction: ParameterizedSqlExecutor,
	initial: SharingAccessSnapshot,
	maxLifetimeMs: number,
	identityExpiries: readonly string[] = [],
): Promise<string> {
	return sealAuthorizationAccessBatch(transaction, [initial], maxLifetimeMs, identityExpiries);
}

/** All resources and exact identity expiries are tested against ONE final advancing timestamp. */
export async function sealAuthorizationAccessBatch(
	transaction: ParameterizedSqlExecutor,
	initial: readonly SharingAccessSnapshot[],
	maxLifetimeMs: number,
	identityExpiries: readonly string[],
): Promise<string> {
	const evidence = initial.map((snapshot) => authorizationEvidence.get(snapshot));
	if (
		initial.length < 1 ||
		initial.length > 32 ||
		evidence.some((item) => !item) ||
		!Number.isSafeInteger(maxLifetimeMs) ||
		maxLifetimeMs < 1 ||
		maxLifetimeMs > 60_000
	)
		throw new TypeError("Invalid protected-write seal input");
	const result = await transaction.query<SqlRow>(
		`
WITH seal AS MATERIALIZED (SELECT clock_timestamp() AS at)
SELECT seal.at AS sealed_at,
 seal.at < transaction_timestamp() + ($2 * interval '1 millisecond') AS within_lifetime,
 NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS expiry(at) WHERE expiry.at::timestamptz <= seal.at) AS unexpired
FROM seal`,
		values(
			[...evidence.flatMap((item) => item?.expiries ?? []), ...identityExpiries],
			maxLifetimeMs,
		),
	);
	const row = result.rows[0];
	if (
		result.rows.length !== 1 ||
		row?.within_lifetime !== true ||
		row.unexpired !== true ||
		!(row.sealed_at instanceof Date) ||
		!Number.isFinite(row.sealed_at.getTime())
	) {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return row.sealed_at.toISOString();
}

/**
 * `lookupMutationIdempotency`: the idempotency row read after the read-only flat probe, with no
 * writer barrier, no graph admission and no other statement that can write. A tenant ID that is not
 * valid for the tenant column holds no row and answers `missing` without a transaction. A valid
 * tenant is always probed, as on SQLite, so a tenant whose hierarchy enrollment has started is
 * refused (`HierarchyUnavailableError`, reason `enrolled`) whatever the resource ID; a resource ID
 * that is not valid for its column then answers `missing`. An alias spelling of an enrolled tenant
 * (a non-canonical form of a uuid tenant ID) is refused by the probe with reason
 * `profile_mismatch`.
 */
export async function lookupMutationIdempotency(
	context: PostgresAdapterContext,
	input: ReadMutationIdempotencyInput,
): Promise<ReadMutationIdempotencyResult> {
	requireBoundInvocation(context);
	if (!validPostgresId(input.tenantId, context.tenantSqlType)) return { status: "missing" };
	const resourceValid = validPostgresId(input.resourceId, context.resourceSqlType);
	return confirmedOuterRead(context, () =>
		withReceiptRetry(context, async (transaction) => {
			await flatReadProbe(context, transaction, input.tenantId);
			await assertBoundGraphAbsent(context, transaction, input.tenantId);
			if (!resourceValid) return { status: "missing" as const };
			const replay = await readIdempotency(context, transaction, input);
			await verifyBoundReplay(context, transaction, input, replay);
			return replay;
		}),
	);
}

/**
 * `SharingAdapter.readCommandPreviewFacts`: the exact target's stored direct row (expired rows
 * included) and/or one invitation's lifecycle state, with the resource's version, revision and
 * incarnation, in one serializable read after the read-only flat probe. Writes nothing. A
 * governed command answers `undefined`: its gate runs only inside a writer transaction, so a
 * preview has no authoritative flat route. Liveness is the write path's own timestamptz
 * comparison (`liveMembershipSql` at `expiryClock`), microsecond precision included.
 */
export async function readCommandPreviewFacts(
	context: PostgresAdapterContext,
	input: SharingCommandPreviewFactsInput,
): Promise<SharingCommandPreviewFacts | null | undefined> {
	requireBoundInvocation(context);
	if (context.options.governanceGate && governanceCommandKind(input.mutationKind) !== undefined)
		return undefined;
	if (
		!validPostgresId(input.tenantId, context.tenantSqlType) ||
		!validPostgresId(input.resourceId, context.resourceSqlType)
	)
		return undefined;
	const {
		ownerTable,
		memberTable,
		invitationTable,
		resourceSelection,
		resourceTable,
		tenantColumn,
		idColumn,
	} = context;
	return confirmedOuterRead(context, () =>
		withBoundSerializableRetry(
			context,
			async (transaction) => {
				await verifyRead(context, transaction, input.tenantId);
				// The resource row is evidence like every other row here: a result whose
				// `rowCount` disagrees with its rows, or that carries more than the one
				// resource, cannot be established (`undefined`), never a usable row taken
				// from the front or an absent resource. Only a consistent empty result is
				// the changed evidence `null` stands for.
				const resourceResult = await transaction.query<ResourceRow>(
					`SELECT ${resourceSelection} FROM ${resourceTable} WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 LIMIT 2`,
					values(input.tenantId, input.resourceId),
				);
				if (
					resourceResult.rowCount !== resourceResult.rows.length ||
					resourceResult.rows.length > 1
				)
					return undefined;
				const resource = resourceResult.rows[0];
				if (!resource) return null;
				const owner = await transaction.query<SqlRow>(
					`SELECT * FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
					values(input.tenantId, input.resourceId),
				);
				const resourceId = asString(resource[context.descriptor.idColumn]);
				if (!resourceId) return undefined;
				const validated = validatedSnapshot(context, resource, resourceId);
				if (!validated) return undefined;
				// A resource with no sharing owner at all (deleted and reinserted under the same
				// ID without initializing sharing) is changed evidence: `null`, which the preview
				// answers as a conflict. A malformed or duplicate owner row — and any result
				// whose `rowCount` disagrees with its rows — is evidence that cannot be
				// established: `undefined`, answered as unavailable. `single` alone would read
				// an inconsistent result as absent, so the count is checked first.
				if (owner.rowCount !== owner.rows.length) return undefined;
				if (owner.rows.length === 0) return null;
				const ownerRow = single(owner);
				const ownership = ownerRow ? ownershipFrom(ownerRow) : undefined;
				if (!ownership) return undefined;
				let membership: SharingCommandPreviewFacts["membership"];
				if (input.subject) {
					const rows = await transaction.query<SqlRow>(
						`SELECT membership.*, (date_part('microseconds', membership.expires_at)::int % 1000) AS expiry_remainder_micros, ${liveMembershipSql("membership", "$5")} AS rolebook_live FROM ${memberTable} AS membership WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						values(
							input.tenantId,
							input.resourceId,
							input.subject.type,
							input.subject.id,
							expiryClock(context),
						),
					);
					if (rows.rowCount !== rows.rows.length || rows.rows.length > 1) return undefined;
					const row = single(rows);
					if (!row) {
						membership = Object.freeze({ stored: null, live: false });
					} else {
						const stored = membershipFrom(row);
						if (!stored || typeof row.rolebook_live !== "boolean") return undefined;
						membership = Object.freeze({ stored, live: row.rolebook_live });
					}
				}
				let invitation: SharingCommandPreviewFacts["invitation"];
				if (input.invitationId) {
					const rows = await transaction.query<SqlRow>(
						`SELECT consumed_at, revoked_at FROM ${invitationTable} WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3`,
						values(input.tenantId, input.resourceId, input.invitationId),
					);
					if (rows.rowCount !== rows.rows.length || rows.rows.length > 1) return undefined;
					const row = single(rows);
					invitation = Object.freeze({
						status: !row
							? ("missing" as const)
							: row.consumed_at != null
								? ("consumed" as const)
								: row.revoked_at != null
									? ("revoked" as const)
									: ("pending" as const),
					});
				}
				let proposedExpiryLive: boolean | undefined;
				if (input.proposedExpiresAt !== undefined) {
					if (
						!(input.proposedExpiresAt instanceof Date) ||
						!Number.isFinite(input.proposedExpiresAt.getTime())
					)
						return undefined;
					// Judged in SQL at timestamptz (microsecond) precision against the same
					// `expiryNowSql` instant the write path compares stored expiries with.
					const proposed = await transaction.query<SqlRow>(
						`SELECT ($1::timestamptz > ${expiryNowSql("$2")}) AS proposed_live`,
						values(input.proposedExpiresAt, expiryClock(context)),
					);
					if (proposed.rowCount !== proposed.rows.length || proposed.rows.length !== 1)
						return undefined;
					const live = proposed.rows[0]?.proposed_live;
					if (typeof live !== "boolean") return undefined;
					proposedExpiryLive = live;
				}
				return Object.freeze({
					resourceVersion: validated.resourceVersion,
					sharingRevision: validated.sharingRevision,
					...incarnationFrom(ownerRow as SqlRow),
					...(membership ? { membership } : {}),
					...(invitation ? { invitation } : {}),
					...(proposedExpiryLive === undefined ? {} : { proposedExpiryLive }),
				});
			},
			context.options.serializableRetry,
		),
	);
}

/**
 * `SharingAdapter.countRoleUsage`: for each role label, the tenant's live memberships and open
 * invitations (neither consumed, revoked nor expired) on this resource type, counted in one
 * serializable read. Reads only rows of `input.tenantId`. Only direct rows on this type's own
 * tables are counted, never inherited decisions, so a hierarchy-enrolled tenant is counted the same
 * way as a flat one.
 */
export async function countRoleUsage(
	context: PostgresAdapterContext,
	input: { readonly tenantId: string; readonly roles: readonly string[] },
): Promise<readonly RoleUsageCount[]> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	const roles = [...new Set(input.roles)];
	const empty = () =>
		Object.freeze(roles.map((role) => Object.freeze({ role, memberships: 0, invitations: 0 })));
	if (roles.length === 0 || !validPostgresId(input.tenantId, context.tenantSqlType)) return empty();
	const { memberTable, invitationTable } = context;
	return withSerializableRetry(
		context.sql,
		async (transaction) => {
			const now = expiryClock(context);
			const members = await transaction.query<SqlRow>(
				`SELECT membership.role AS role, count(*)::text AS used FROM ${memberTable} AS membership WHERE membership.tenant_id = $1 AND membership.role = ANY($2::text[]) AND ${liveMembershipSql("membership", "$3")} GROUP BY membership.role`,
				values(input.tenantId, roles, now),
			);
			const invitations = await transaction.query<SqlRow>(
				`SELECT invitation.role AS role, count(*)::text AS used FROM ${invitationTable} AS invitation WHERE invitation.tenant_id = $1 AND invitation.role = ANY($2::text[]) AND invitation.consumed_at IS NULL AND invitation.revoked_at IS NULL AND invitation.expires_at > COALESCE($3::timestamptz, clock_timestamp()) GROUP BY invitation.role`,
				values(input.tenantId, roles, now),
			);
			const count = (rows: readonly SqlRow[], role: string) =>
				Number(rows.find((row) => row.role === role)?.used ?? 0);
			return Object.freeze(
				roles.map((role) =>
					Object.freeze({
						role,
						memberships: count(members.rows, role),
						invitations: count(invitations.rows, role),
					}),
				),
			);
		},
		context.options.serializableRetry,
	);
}
