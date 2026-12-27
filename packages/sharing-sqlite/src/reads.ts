import type { ResourceRef } from "@rolebook/core";
import type {
	AccessibleCandidatePage,
	AuditEventPage,
	SharingAccessSnapshot,
	SharingAdapter,
	SharingAuditEvent,
	SharingCommandPreviewFacts,
	SharingCommandPreviewFactsInput,
	SharingInvitation,
	SharingMembership,
	SharingOwnership,
} from "@rolebook/sharing";
import {
	captureMemberRoleHint,
	captureRequestingPrincipals,
	ConsistencyUnavailableError,
	MAX_ACCESS_BATCH_SIZE,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	MAX_PENDING_INVITATIONS,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
	validOpaqueId,
} from "@rolebook/sharing";
// Namespace imports: an absent export is an absent property, not a link error that would stop
// the whole adapter loading under an older Sharing peer.
import * as sharingExports from "@rolebook/sharing";
import type { RoleUsageCount } from "@rolebook/sharing";
import {
	attachGraphSnapshotDecision,
	governanceCommandKind,
	type HierarchyEnteredRead,
	type HierarchyReadEntry,
	type HierarchyReadRuntime,
	HierarchyUnavailableError,
	type InheritedRead,
	type InheritedReadSession,
	isInheritedTargetMissing,
	type GraphSnapshotDecision,
	markUnqualifiedGraphSnapshot,
	type MembershipReadTarget,
	membershipReadTarget,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as sharingRuntimeExports from "@rolebook/sharing/internal/transaction-runtime";
import {
	InvalidSqliteAuditCursorError,
	InvalidSqliteCursorError,
	SqliteSharingRowError,
} from "./errors.js";
import {
	confirmAfterGraphCorruption,
	expandSqliteLineagePrincipals,
	expandSqliteLineageRead,
	observeSqliteGroupGraph,
} from "./group-graph-fence.js";
import {
	confirmAfterInheritedCorruption,
	inheritedActor,
	inheritedSnapshot,
	sqliteInheritedTargetRead,
	sqliteReadMode,
	sqliteTenantEnrolled,
	validateSqliteQueryAdmission,
} from "./hierarchy-reads.js";
import { flatReadProbe, sqliteInheritedReadSession } from "./hierarchy-store.js";
import { storageInheriting } from "./inherited-flat-refusal.js";
import {
	assertBoundFlatGraph,
	bindBoundAuditScope,
	isBoundAdapter,
	readAndClearBoundScope,
	refuseUnsupportedBoundRoute,
	requireBoundInvocation,
	verifyBoundReplay,
	verifyBoundTransaction,
} from "./membership-bridge.js";
import {
	asString,
	auditEventFrom,
	first,
	invitationFrom,
	membershipFrom,
	ownershipFrom,
	type ResourceRow,
	single,
	values,
} from "./rows.js";
import { sharingColumnList, sharingTables } from "./schema.js";
import {
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withDeferredRetry,
	withReceiptRetry,
} from "./sql.js";
import {
	expiryNow,
	jsonArray,
	principalFilter,
	readIdempotency,
	resourceRow,
	resourceSelectList,
	type SqliteAdapterContext,
	validatedSnapshot,
} from "./statements.js";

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
async function verifyFlatRead(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
) {
	if (!isBoundAdapter(context)) return;
	await flatReadProbe(context, tx, tenantId);
	await assertBoundFlatGraph(context, tx, tenantId);
	await verifyBoundTransaction(context, tx, "read");
}

async function verifyEmptyRead(context: SqliteAdapterContext, tenantId: string) {
	if (isBoundAdapter(context))
		await withDeferredRetry(
			context.sql,
			(tx) => verifyFlatRead(context, tx, tenantId),
			context.options.busyRetry,
		);
}

export async function previewEnrolled(
	context: SqliteAdapterContext,
	tenantId: string,
): Promise<boolean> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "previewEnrolled");
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			context.sql,
			(tx) => sqliteTenantEnrolled(context, tx, tenantId),
			context.options.busyRetry,
		),
	);
}

type ReadAccessInput = Parameters<SharingAdapter["readAccess"]>[0];
type ReadAccessBatchInput = Parameters<SharingAdapter["readAccessBatch"]>[0];
type ReadInvitationInput = Parameters<SharingAdapter["readInvitation"]>[0];
type ListCandidatesInput = Parameters<SharingAdapter["listCandidates"]>[0];
type ListPendingInvitationsInput = Parameters<SharingAdapter["listPendingInvitations"]>[0];
type ListAuditEventsInput = Parameters<SharingAdapter["listAuditEvents"]>[0];

/** SQL predicate over the member table: the membership has no expiry or has not reached it. */
const LIVE_MEMBERSHIP = "(membership.expires_at IS NULL OR membership.expires_at > ?)";

function validCursor(cursor: unknown): cursor is string {
	return typeof cursor === "string" && cursor.length > 0 && cursor.length <= MAX_OPAQUE_ID_LENGTH;
}

/**
 * A page cursor must round-trip through `listCandidates()`. Reject malformed database output
 * rather than skipping its position or returning a continuation the next request cannot use.
 */
function candidateCursor(value: unknown): string {
	if (!validCursor(value)) {
		throw new TypeError("SQLite candidate resource ID cannot be issued as a cursor");
	}
	return value;
}

/**
 * The longest stored form of a 128-unit ID. In UTF-8 a unit takes at most three bytes (a BMP
 * character is one unit in up to three bytes; a supplementary character is two units in four); in
 * UTF-16 every unit takes two.
 */
const MAX_ID_BYTES = 3 * MAX_OPAQUE_ID_LENGTH;
/** The numbers 1..384, one per byte position of the longest ID worth counting. */
const BYTE_POSITIONS = `rolebook_byte(position) AS (SELECT 1 UNION ALL SELECT position + 1 FROM rolebook_byte WHERE position < ${MAX_ID_BYTES})`;

/**
 * SQL expression: the UTF-16 code units of the text in `column`. SQLite's `length()` counts
 * characters and its byte length depends on the database encoding, so neither is the unit count.
 * In a UTF-8 database the units are derived from the UTF-8 bytes: every byte that is not a
 * continuation byte (`80`–`bf`) starts a code point, and every four-byte lead byte (`f0`–`f7`)
 * starts a supplementary character worth two units. `hex()` renders the bytes and the
 * `rolebook_byte` positions read each byte's high nibble in place, so no substring match can
 * straddle two bytes. In a UTF-16 database every unit is exactly two bytes. Requires the
 * `rolebook_byte` CTE in the statement's `WITH RECURSIVE` clause.
 *
 * Exported for tests only; it is not part of the package API.
 */
export function utf16UnitCountSql(column: string): string {
	const bytes = `length(CAST(${column} AS BLOB))`;
	const utf8 = `(${bytes} + (SELECT total(CASE substr(rolebook_hex.digits, 2 * position - 1, 1) WHEN '8' THEN -1 WHEN '9' THEN -1 WHEN 'A' THEN -1 WHEN 'B' THEN -1 WHEN 'F' THEN 1 ELSE 0 END) FROM (SELECT hex(${column}) AS digits) AS rolebook_hex JOIN rolebook_byte ON position <= ${bytes}))`;
	return `(CASE WHEN (SELECT encoding FROM pragma_encoding) = 'UTF-8' THEN ${utf8} ELSE ${bytes} / 2 END)`;
}

/**
 * SQL predicate: the value in `column` is a valid opaque ID, measured in UTF-16 code units like
 * `validOpaqueId`. Only TEXT values qualify: a non-STRICT application table may hold an integer
 * or blob in a TEXT column, and neither can be issued as a cursor. Two byte bounds settle most
 * IDs without the exact count: a unit takes at least one byte and at most three.
 */
function representableTextIdSql(column: string): string {
	const bytes = `length(CAST(${column} AS BLOB))`;
	return `typeof(${column}) = 'text' AND ${bytes} BETWEEN 1 AND ${MAX_ID_BYTES} AND (${bytes} <= ${MAX_OPAQUE_ID_LENGTH} OR ${utf16UnitCountSql(column)} <= ${MAX_OPAQUE_ID_LENGTH})`;
}

/** The owner row's incarnation identifier as a snapshot carries it: non-empty text, or absent. */
function snapshotIncarnation(row: SqlRow): { readonly incarnationId?: string } {
	const value = row.incarnation_id;
	return typeof value === "string" && value.length > 0 ? { incarnationId: value } : {};
}

/**
 * One snapshot. A projected read expands the graph closure before memberships are filtered.
 * An unprojected read proves the current graph profile and returns the resource's memberships
 * without inventing an actor. Quarantine, profile mismatch and corruption are typed
 * unavailability. Strict pages and named queries use their own checked transaction.
 */
export async function readAccess(
	context: SqliteAdapterContext,
	input: ReadAccessInput,
): Promise<SharingAccessSnapshot | undefined> {
	requireBoundInvocation(context);
	const { options, sql } = context;
	const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
	if (requestingPrincipals === null) {
		await verifyEmptyRead(context, input.tenantId);
		return undefined;
	}
	const member = requestedReadTarget(input, requestingPrincipals);
	// A deferred transaction reads one snapshot; writers are serialized by BEGIN IMMEDIATE, so the
	// fence, resource, owner, and memberships are observed at a single commit point.
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			sql,
			(transaction) =>
				readAccessInTransaction(context, transaction, input, expiryNow(context), {
					requestingPrincipals,
					inspect: member,
				}),
			options.busyRetry,
		),
	);
}

/**
 * ROLEBOOK-111: what Sharing marked this `readAccess` input to inspect. A member counts only when
 * it is one of the requested principals; it joins the membership-row selection alone. `"all"`
 * counts only on an unprojected read; the actor is still qualified from the directory. Either is
 * attested on the snapshot's graph decision (see `readAccessInTransaction`).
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
 * The authoritative decision read Sharing enters with the RAW actor (see the PostgreSQL twin):
 * ONE deferred transaction routes the tenant and, when enrolled, serves the inherited read in
 * order (admission/policy/runtime/receipt, local identity, memberships, resource). `flat`
 * resolves no identity and decides nothing; an enrolled tenant without the runtime or the
 * internal configuration is `HIERARCHY_UNAVAILABLE (enrolled)` before any generic identity call.
 */
export async function enteredDecisionRead(
	context: SqliteAdapterContext,
	input: Parameters<HierarchyReadEntry["read"]>[0],
): Promise<HierarchyEnteredRead> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "enteredDecisionRead");
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			context.sql,
			async (transaction) => {
				const mode = await sqliteReadMode(context, transaction, input.tenantId, input.hierarchy);
				if (mode.kind === "flat") return FLAT_ROUTE;
				const read: ReadAccessInput = {
					tenantId: input.tenantId,
					resourceId: input.resourceId,
					requiredEligibleSubjects: [Object.freeze({ type: input.actor.type, id: input.actor.id })],
					hierarchy: mode.hierarchy,
				};
				if (input.members === "all") describeReads.add(read);
				const instant = expiryNow(context);
				const load = (request: ReadAccessInput) =>
					readAccessInTransaction(context, transaction, request, instant);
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
						context,
						{
							tenantId: input.tenantId,
							resourceId: input.resourceId,
							incarnationId: state.incarnationId,
							limit,
							...(cursor === undefined ? {} : { cursor }),
						},
						transaction,
					);
					return { kind: "inherited" as const, state, auditPage };
				}
				return Object.freeze({ kind: "inherited" as const, state });
			},
			context.options.busyRetry,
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
 * ROLEBOOK-111: the graph decision for an unprojected write read. The membership read stays
 * unprojected; only the actor (`requiredEligibleSubjects[0]`, the subject Sharing resolved) is
 * qualified from the directory, and the decision attests `"all"`. A flat or absent graph has no
 * decision. A missing actor fails closed in the expansion (`lineage_invalid`).
 */
async function qualifyUnprojectedActor(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadAccessInput,
): Promise<GraphSnapshotDecision | undefined> {
	const actor =
		input.requiredEligibleSubjects.length === 1 ? input.requiredEligibleSubjects[0] : undefined;
	const principals = actor ? [Object.freeze({ type: actor.type, id: actor.id })] : [];
	return (await expandSqliteLineageRead(context, transaction, input.tenantId, principals, "all"))
		.decision;
}

/** Transaction-local canonical snapshot reader; caller owns its checked write transaction. */
export async function readAccessInTransaction(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadAccessInput,
	at: number,
	selection: {
		requestingPrincipals?: readonly ResourceRef[] | undefined;
		resourceOverride?: SqlRow | undefined;
		/**
		 * The changed/revoked member (enrolled writers, and the flat `changeRole`/`revokeMember` read):
		 * its own TARGET row joins the membership selection. It is never lineage and never one of the
		 * snapshot decision's groups, so it does not join the actor's principals. `"all"`: an unprojected
		 * write read whose actor is still qualified. The graph decision attests either as `inspected`.
		 */
		inspect?: MembershipReadTarget | undefined;
	} = {},
): Promise<SharingAccessSnapshot | undefined> {
	requireBoundInvocation(context);
	const { options, ownerTable, memberTable } = context;
	const { resourceOverride, inspect } = selection;
	let requestingPrincipals =
		"requestingPrincipals" in selection
			? selection.requestingPrincipals
			: captureRequestingPrincipals(input.requestingPrincipals);
	if (requestingPrincipals === null) return undefined;
	const enrolledMember = inspect === "all" ? undefined : inspect;
	const describing = describeReads.has(input) && inspect === undefined;
	// R6: a flat read never serves a tenant whose hierarchy enrollment has started; an enrolled one
	// is served from the registered hierarchy at this read point (decision reads with the runtime).
	const mode = await sqliteReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context, "inherited");
	const read =
		mode.kind === "inherited"
			? await sqliteInheritedTargetRead(
					context,
					transaction,
					mode,
					input.tenantId,
					input.resourceId,
					new Date(at).toISOString(),
					inheritedActor(input.requiredEligibleSubjects),
					// B2: physical existence in this same snapshot, always classified with the target link.
					async () =>
						(resourceOverride ??
							(await resourceRow(context, transaction, input.tenantId, input.resourceId))) !==
						undefined,
					undefined,
					describing ? "all" : undefined,
				)
			: undefined;
	// A physically absent target (after tenant health and the actor's identity): ordinary not-found.
	if (read !== undefined && isInheritedTargetMissing(read)) return undefined;
	const inherited = read;
	// Locally ineligible: the closed denial, decided only after admission, policy, runtime and
	// receipt were validated by the inherited read.
	if (inherited !== undefined && inherited.identity === undefined) return undefined;
	if (inherited?.identity !== undefined) {
		if (!describing) {
			// The complete local projection's transaction-local eligible state is the ONLY identity
			// authority of an inherited read: the generic `lockEligibleSubjects` callback is never
			// called. Target memberships are selected by the LOCAL principal set (a describe read keeps
			// every target membership; its decision still uses the inherited evidence alone).
			const local = inherited.identity.principal;
			const principals = [local.subject, ...(local.groups ?? [])];
			// The member's own TARGET row (planner input only; projection uses the inherited evidence).
			if (
				enrolledMember &&
				!principals.some(
					(principal) =>
						principal.type === enrolledMember.type && principal.id === enrolledMember.id,
				)
			)
				principals.push({ type: enrolledMember.type, id: enrolledMember.id });
			requestingPrincipals = Object.freeze(principals);
		}
	} else if (isBoundAdapter(context)) {
		await assertBoundFlatGraph(context, transaction, input.tenantId);
		await verifyBoundTransaction(context, transaction, "read");
	} else if (
		(await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.tenantId,
			subjects: input.requiredEligibleSubjects,
		})) !== true
	)
		return undefined;
	let graphDecision: Awaited<ReturnType<typeof expandSqliteLineageRead>>["decision"];
	let graphUnqualified = false;
	if (requestingPrincipals && requestingPrincipals.length > 0) {
		const expanded = await expandSqliteLineageRead(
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
		// Mark a graph-backed snapshot so Sharing never falls back to stale hints if a wrapper
		// dropped the `"all"` read mark.
		graphUnqualified =
			(await observeSqliteGroupGraph(context, transaction, input.tenantId)).kind === "nested";
	}
	const resource =
		resourceOverride ?? (await resourceRow(context, transaction, input.tenantId, input.resourceId));
	const owner = await transaction.query<SqlRow>(
		`SELECT ${sharingColumnList("owner")} FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
		values(input.tenantId, input.resourceId),
	);
	const projection = requestingPrincipals
		? principalFilter("membership", requestingPrincipals)
		: undefined;
	// A describe read keeps expired target rows: the description judges every expiry at the inherited
	// read point's one instant, as it judges the chain's rows.
	const memberships = describing
		? await transaction.query<SqlRow>(
				`SELECT ${sharingColumnList("member")} FROM ${memberTable} AS membership WHERE tenant_id = ? AND resource_id = ?${projection ? ` AND ${projection.sql}` : ""} ORDER BY subject_type, subject_id`,
				values(input.tenantId, input.resourceId, ...(projection?.values ?? [])),
			)
		: await transaction.query<SqlRow>(
				`SELECT ${sharingColumnList("member")} FROM ${memberTable} AS membership WHERE tenant_id = ? AND resource_id = ? AND ${LIVE_MEMBERSHIP}${projection ? ` AND ${projection.sql}` : ""} ORDER BY subject_type, subject_id`,
				values(input.tenantId, input.resourceId, at, ...(projection?.values ?? [])),
			);
	const ownerRow = single(owner);
	const ownership = ownerRow ? ownershipFrom(ownerRow) : undefined;
	if (!resource || !ownerRow || !ownership) return undefined;
	const validated = validatedSnapshot(context, resource, input.resourceId);
	if (!validated) return undefined;
	const parsedMemberships = memberships.rows.map(membershipFrom);
	if (parsedMemberships.some((member) => !member)) return undefined;
	const snapshot = Object.freeze({
		tenantId: input.tenantId,
		resourceId: input.resourceId,
		resource: validated.resource,
		resourceVersion: validated.resourceVersion,
		sharingRevision: validated.sharingRevision,
		...snapshotIncarnation(ownerRow),
		ownership,
		memberships: Object.freeze(parsedMemberships as SharingMembership[]),
	});
	const served =
		inherited !== undefined && mode.kind === "inherited"
			? inheritedSnapshot(snapshot, inherited, mode.hierarchy)
			: snapshot;
	if (graphDecision) attachGraphSnapshotDecision(served, graphDecision);
	else if (graphUnqualified) markUnqualifiedGraphSnapshot(served);
	return served;
}

/**
 * Index owner rows by resource. A resource with a duplicate or undecodable owner row is excluded,
 * so only that resource reads as absent. A row whose resource cannot be identified cannot be
 * scoped to one resource, so it fails the whole batch closed (`undefined`).
 */
function ownershipsByResource(
	rows: readonly SqlRow[],
): ReadonlyMap<string, { readonly ownership: SharingOwnership; readonly row: SqlRow }> | undefined {
	const owners = new Map<string, { readonly ownership: SharingOwnership; readonly row: SqlRow }>();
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
		owners.set(resourceId, { ownership, row });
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
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadAccessBatchInput,
	resourceIds: readonly string[],
	requestingPrincipals: readonly ResourceRef[] | undefined,
): Promise<readonly SharingAccessSnapshot[]> {
	const { options, descriptor, resourceTable, tenantColumn, idColumn, ownerTable, memberTable } =
		context;
	// R6: an enrolled tenant is served from the registered hierarchy, every requested resource at
	// this one read point, or the whole batch is unavailable.
	const mode = await sqliteReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context, "inherited");
	if (isBoundAdapter(context)) {
		await assertBoundFlatGraph(context, transaction, input.tenantId);
		await verifyBoundTransaction(context, transaction, "read");
	}
	const instant = new Date(expiryNow(context)).toISOString();
	// B2: physical existence first. A physically absent id (after tenant health and identity) is left
	// out exactly as a flat batch leaves it out; an extant id with an absent link is `corrupt`.
	const inherited = new Map<string, InheritedRead>();
	let ineligible = false;
	if (mode.kind === "inherited")
		for (const resourceId of resourceIds) {
			const read = await sqliteInheritedTargetRead(
				context,
				transaction,
				mode,
				input.tenantId,
				resourceId,
				instant,
				inheritedActor(input.requiredEligibleSubjects),
				async () =>
					(await resourceRow(context, transaction, input.tenantId, resourceId)) !== undefined,
			);
			if (read.identity === undefined) ineligible = true;
			if (!isInheritedTargetMissing(read)) inherited.set(resourceId, read);
		}
	if (ineligible) return Object.freeze([]);
	// Flat batches keep the adapter's eligibility fence; an inherited batch is decided by the
	// complete local projection alone (never the generic callback).
	if (
		mode.kind === "flat" &&
		!isBoundAdapter(context) &&
		(await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.tenantId,
			subjects: input.requiredEligibleSubjects,
		})) !== true
	)
		return Object.freeze([]);
	let batchPrincipals = requestingPrincipals;
	let batchDecision: Awaited<ReturnType<typeof expandSqliteLineageRead>>["decision"];
	let batchUnqualified = false;
	if (batchPrincipals && batchPrincipals.length > 0) {
		const expanded = await expandSqliteLineageRead(
			context,
			transaction,
			input.tenantId,
			batchPrincipals,
		);
		batchPrincipals = expanded.principals;
		batchDecision = expanded.decision;
	} else if (mode.kind === "flat") {
		batchUnqualified =
			(await observeSqliteGroupGraph(context, transaction, input.tenantId)).kind === "nested";
	}
	const ids = jsonArray(resourceIds);
	const selection = await resourceSelectList(context, transaction);
	const resourceRows = await transaction.query<ResourceRow>(
		`SELECT ${selection} FROM ${resourceTable} WHERE ${tenantColumn} = ? AND ${idColumn} IN (SELECT value FROM json_each(?))`,
		values(input.tenantId, ids),
	);
	const ownerRows = await transaction.query<SqlRow>(
		`SELECT ${sharingColumnList("owner")} FROM ${ownerTable} WHERE tenant_id = ? AND resource_id IN (SELECT value FROM json_each(?))`,
		values(input.tenantId, ids),
	);
	const projection = batchPrincipals ? principalFilter("membership", batchPrincipals) : undefined;
	const membershipRows = await transaction.query<SqlRow>(
		`SELECT ${sharingColumnList("member")} FROM ${memberTable} AS membership WHERE tenant_id = ? AND resource_id IN (SELECT value FROM json_each(?)) AND ${LIVE_MEMBERSHIP}${projection ? ` AND ${projection.sql}` : ""} ORDER BY resource_id, subject_type, subject_id`,
		values(input.tenantId, ids, expiryNow(context), ...(projection?.values ?? [])),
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
				...snapshotIncarnation(owner.row),
				ownership: owner.ownership,
				memberships: Object.freeze(memberships.get(resourceId) ?? []),
			}),
		);
	}
	const finished =
		mode.kind === "inherited"
			? snapshots.length !== inherited.size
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
	context: SqliteAdapterContext,
	input: ReadAccessBatchInput,
): Promise<readonly SharingAccessSnapshot[]> {
	requireBoundInvocation(context);
	const { options, sql } = context;
	if (input.resourceIds.length > MAX_ACCESS_BATCH_SIZE) {
		throw new RangeError(`resourceIds must contain at most ${MAX_ACCESS_BATCH_SIZE} entries`);
	}
	const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
	const resourceIds = [...new Set(input.resourceIds)];
	if (requestingPrincipals === null || resourceIds.length === 0) {
		await verifyEmptyRead(context, input.tenantId);
		return Object.freeze([]);
	}
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			sql,
			(transaction) =>
				readAccessBatchInTransaction(
					context,
					transaction,
					input,
					resourceIds,
					requestingPrincipals,
				),
			options.busyRetry,
		),
	);
}

/** The invitation row on the caller's writer transaction (enrolled writers). */
export async function readInvitationInTransaction(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadInvitationInput,
): Promise<SharingInvitation | undefined> {
	requireBoundInvocation(context);
	await verifyFlatRead(context, transaction, input.tenantId);
	const row = first(
		await transaction.query<SqlRow>(
			`SELECT ${sharingColumnList("invitation")} FROM ${context.invitationTable} WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ?`,
			values(input.tenantId, input.resourceId, input.invitationId),
		),
	);
	return row ? invitationFrom(row) : undefined;
}

export async function readInvitation(
	context: SqliteAdapterContext,
	input: ReadInvitationInput,
): Promise<SharingInvitation | undefined> {
	requireBoundInvocation(context);
	if (isBoundAdapter(context))
		return withDeferredRetry(
			context.sql,
			(tx) => readInvitationInTransaction(context, tx, input),
			context.options.busyRetry,
		);
	const { sql, invitationTable } = context;
	const row = first(
		await sql.query<SqlRow>(
			`SELECT ${sharingColumnList("invitation")} FROM ${invitationTable} WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ?`,
			values(input.tenantId, input.resourceId, input.invitationId),
		),
	);
	return row ? invitationFrom(row) : undefined;
}

/**
 * Every invitation of the resource that is neither consumed nor revoked, oldest first by
 * `(created_at, invitation_id)`. Expired invitations are included: the sharing module filters
 * them with its own clock. One row that does not decode throws `SqliteSharingRowError`, never a
 * partial or empty list, so a caller cannot read "no pending invitations" while some are still
 * acceptable. With `incarnationId`, the owner row is read in the same deferred snapshot and the
 * answer is `undefined` unless the key's live incarnation is that one, so a deletion and
 * re-creation after authorization cannot show the new resource's invitations. The primary key
 * `(tenant_id, resource_id, invitation_id)` serves the scan.
 */
export async function listPendingInvitations(
	context: SqliteAdapterContext,
	input: ListPendingInvitationsInput,
): Promise<readonly SharingInvitation[] | undefined> {
	requireBoundInvocation(context);
	const { options, sql, invitationTable } = context;
	const rows = await withDeferredRetry(
		sql,
		async (transaction) => {
			await verifyFlatRead(context, transaction, input.tenantId);
			if (
				input.incarnationId !== undefined &&
				(await liveIncarnation(context, transaction, input.tenantId, input.resourceId)) !==
					input.incarnationId
			)
				return undefined;
			return (
				await transaction.query<SqlRow>(
					`SELECT ${sharingColumnList("invitation")} FROM ${invitationTable}
WHERE tenant_id = ? AND resource_id = ? AND consumed_at IS NULL AND revoked_at IS NULL
ORDER BY created_at, invitation_id${input.bounded ? ` LIMIT ${MAX_PENDING_INVITATIONS + 1}` : ""}`,
					values(input.tenantId, input.resourceId),
				)
			).rows;
		},
		options.busyRetry,
	);
	if (!rows || (input.bounded && rows.length > MAX_PENDING_INVITATIONS)) return undefined;
	const invitations = rows.map(invitationFrom);
	if (invitations.some((invitation) => !invitation))
		throw new SqliteSharingRowError(
			sharingTables(context.descriptor).invitation,
			"a pending invitation row does not decode",
		);
	return Object.freeze(invitations as SharingInvitation[]);
}

/**
 * The live owner row's incarnation identifier in the caller's read snapshot: `undefined` when the
 * key has no owner row, and `SqliteSharingRowError` for an owner row without one, which the
 * migration backfill rules out and the next writing transaction repairs.
 */
async function liveIncarnation(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<string | undefined> {
	const owner = first(
		await transaction.query<SqlRow>(
			`SELECT incarnation_id FROM ${context.ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
			values(tenantId, resourceId),
		),
	);
	if (!owner) return undefined;
	const incarnationId = owner.incarnation_id;
	if (typeof incarnationId !== "string" || incarnationId.length === 0)
		throw new SqliteSharingRowError(
			sharingTables(context.descriptor).owner,
			"the owner row has no incarnation identifier; rerun applyResourceSharingMigrations()",
		);
	return incarnationId;
}

/** A decoded audit cursor: the last event's stored `occurred_at` integer and its event ID. */
interface AuditPosition {
	readonly occurredAt: number;
	readonly eventId: string;
}

/**
 * An audit event ID as the read path accepts it: a non-empty string of at most
 * `MAX_AUDIT_EVENT_ID_LENGTH` UTF-16 units. Writes are held to the stricter `validAuditEventId`. Wider than an opaque ID so that a lifecycle event ID
 * written before IDs were bounded at write time still reads and pages.
 */
function listedAuditEventId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_AUDIT_EVENT_ID_LENGTH;
}

/**
 * Open an audit cursor strictly, before SQLite sees it: a non-empty string of at most
 * `MAX_AUDIT_CURSOR_LENGTH` characters holding a JSON two-element array of a safe integer and an
 * event ID of at most `MAX_AUDIT_EVENT_ID_LENGTH` units. Anything else throws
 * `InvalidSqliteAuditCursorError`.
 */
function parseAuditCursor(cursor: unknown): AuditPosition {
	if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_AUDIT_CURSOR_LENGTH)
		throw new InvalidSqliteAuditCursorError();
	let parsed: unknown;
	try {
		parsed = JSON.parse(cursor);
	} catch {
		throw new InvalidSqliteAuditCursorError();
	}
	if (!Array.isArray(parsed) || parsed.length !== 2) throw new InvalidSqliteAuditCursorError();
	const [occurredAt, eventId] = parsed as readonly unknown[];
	if (!Number.isSafeInteger(occurredAt) || !listedAuditEventId(eventId))
		throw new InvalidSqliteAuditCursorError();
	return Object.freeze({ occurredAt: occurredAt as number, eventId });
}

/**
 * The stored `occurred_at` as an exact safe integer, or `undefined` when it is not one. A driver
 * in a safe-integer mode returns a bigint, which converts only inside the safe range.
 */
function storedInteger(value: unknown): number | undefined {
	const number =
		typeof value === "bigint" &&
		value >= BigInt(Number.MIN_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
			? Number(value)
			: value;
	return Number.isSafeInteger(number) ? (number as number) : undefined;
}

/**
 * The cursor for the position after `row`, in this adapter's exact representation: the stored
 * `occurred_at` integer and the event ID, as JSON. `undefined` when the row cannot name a
 * position that `parseAuditCursor` would accept back.
 */
function auditCursorAfter(row: SqlRow): string | undefined {
	const occurredAt = storedInteger(row.occurred_at);
	const eventId = row.event_id;
	if (occurredAt === undefined || !listedAuditEventId(eventId)) return undefined;
	const cursor = JSON.stringify([occurredAt, eventId]);
	return cursor.length <= MAX_AUDIT_CURSOR_LENGTH ? cursor : undefined;
}

const EMPTY_AUDIT_PAGE: AuditEventPage = Object.freeze({
	events: Object.freeze([]),
	exhausted: true,
});

/**
 * The resource's audit events in its current incarnation, newest first by
 * `(occurred_at, event_id)` descending, a total order because `(tenant_id, resource_id, event_id)`
 * is the table's primary key. The incarnation is the live owner row's `incarnation_id`: only rows
 * stamped with it are listed, so a deleted and re-created resource, a resource re-created after a
 * move away, and a resource moved in over an earlier occupant each start from their own history,
 * whatever the timestamps. No owner row means an empty exhausted page; an owner row without an
 * identifier is a schema error (`SqliteSharingRowError`), which the migration backfill rules out.
 * One extra row is read to decide `exhausted`. A cursor must name an event of this incarnation:
 * one that parses but names nothing there, such as a position issued for another tenant or for an
 * earlier incarnation, is refused rather than read as a place in this history. A page row that
 * does not decode, or a continuation cursor that cannot be represented within
 * `MAX_AUDIT_CURSOR_LENGTH`, throws `SqliteSharingRowError` rather than end the history early.
 * The `(tenant_id, resource_id, incarnation_id, occurred_at DESC)` index serves the page.
 */
export async function listAuditEvents(
	context: SqliteAdapterContext,
	input: ListAuditEventsInput,
	existingTransaction?: ParameterizedSqliteExecutor,
): Promise<AuditEventPage | undefined> {
	requireBoundInvocation(context);
	const { options, sql, auditTable, descriptor } = context;
	let scope: ReturnType<typeof readAndClearBoundScope>;
	let liveIncarnationId: string | undefined;
	const { limit } = input;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_PAGE_LIMIT) {
		throw new RangeError(`limit must be an integer from 1 to ${MAX_AUDIT_PAGE_LIMIT}`);
	}
	const position = input.cursor === undefined ? undefined : parseAuditCursor(input.cursor);
	const tables = sharingTables(descriptor);
	const key = values(input.tenantId, input.resourceId);
	// One snapshot: the live incarnation, the cursor's event, and the page are read at a single
	// commit point, so a concurrent delete or re-creation cannot split them.
	const query = async (
		transaction: ParameterizedSqliteExecutor,
	): Promise<readonly SqlRow[] | "no_incarnation" | "unnamed" | "other_incarnation"> => {
		if (isBoundAdapter(context)) {
			await verifyFlatRead(context, transaction, input.tenantId);
			scope = readAndClearBoundScope(transaction);
		}
		const incarnationId = await liveIncarnation(
			context,
			transaction,
			input.tenantId,
			input.resourceId,
		);
		liveIncarnationId = incarnationId;
		if (input.incarnationId !== undefined && incarnationId !== input.incarnationId)
			return "other_incarnation";
		if (incarnationId === undefined) return position ? "unnamed" : "no_incarnation";
		if (position) {
			const named = await transaction.query<SqlRow>(
				`SELECT 1 AS named FROM ${auditTable} WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ? AND event_id = ? AND occurred_at = ?`,
				values(...key, incarnationId, position.eventId, position.occurredAt),
			);
			if (!first(named)) return "unnamed";
		}
		// The range bound in front of the exact keyset predicate lets the index bound the scan.
		const after = position
			? " AND occurred_at <= ? AND (occurred_at < ? OR (occurred_at = ? AND event_id < ? COLLATE BINARY))"
			: "";
		return (
			await transaction.query<SqlRow>(
				`SELECT ${sharingColumnList("audit")} FROM ${auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?${after}
ORDER BY occurred_at DESC, event_id COLLATE BINARY DESC LIMIT ?`,
				values(
					...key,
					incarnationId,
					...(position
						? values(
								position.occurredAt,
								position.occurredAt,
								position.occurredAt,
								position.eventId,
							)
						: []),
					limit + 1,
				),
			)
		).rows;
	};
	const rows = existingTransaction
		? await query(existingTransaction)
		: await withDeferredRetry(sql, query, options.busyRetry);
	if (rows === "other_incarnation") return undefined;
	if (rows === "no_incarnation") return isBoundAdapter(context) ? undefined : EMPTY_AUDIT_PAGE;
	if (rows === "unnamed")
		throw new InvalidSqliteAuditCursorError(
			"audit cursor does not name an event of this resource's current incarnation",
		);
	const pageRows = rows.slice(0, limit);
	const events = pageRows.map((row) => auditEventFrom(row, descriptor.resourceType));
	if (events.some((event) => !event))
		throw new SqliteSharingRowError(tables.audit, "an audit row does not decode");
	const exhausted = rows.length <= limit;
	const nextCursor = exhausted ? undefined : auditCursorAfter(pageRows[limit - 1] as SqlRow);
	if (!exhausted && nextCursor === undefined)
		throw new SqliteSharingRowError(
			tables.audit,
			`an audit row cannot be issued as a cursor of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
		);
	const page = Object.freeze({
		events: Object.freeze(events as SharingAuditEvent[]),
		...(nextCursor === undefined ? {} : { nextCursor }),
		exhausted,
	});
	if (isBoundAdapter(context)) bindBoundAuditScope(page, scope, liveIncarnationId);
	return page;
}

/**
 * Owner inventory needs `@rolebook/sharing` 2.0 or later. Under an older peer these exports are
 * absent, so the adapter leaves `readOwnerInventory` out rather than answer for a contract that
 * peer does not have. All three must be present; a partial set counts as absent.
 */
const ownerInventoryRuntime = (() => {
	const { OwnerInventoryUnavailableError } = sharingExports as Partial<typeof sharingExports>;
	const { captureOwnerRead, storedOwnerRows } = sharingRuntimeExports as Partial<
		typeof sharingRuntimeExports
	>;
	if (
		typeof OwnerInventoryUnavailableError !== "function" ||
		typeof captureOwnerRead !== "function" ||
		typeof storedOwnerRows !== "function"
	)
		return undefined;
	return Object.freeze({ OwnerInventoryUnavailableError, captureOwnerRead, storedOwnerRows });
})();

/** Whether the installed `@rolebook/sharing` peer has the owner inventory contract. */
export const ownerInventorySupported: boolean = ownerInventoryRuntime !== undefined;

/** Read the owner side first. A hidden or missing application row must fail the page. */
export async function readOwnerInventory(
	context: SqliteAdapterContext,
	input: Parameters<NonNullable<SharingAdapter["readOwnerInventory"]>>[0],
) {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "readOwnerInventory");
	if (!ownerInventoryRuntime)
		throw new TypeError("owner inventory requires @rolebook/sharing 2.0 or later");
	const { OwnerInventoryUnavailableError, captureOwnerRead, storedOwnerRows } =
		ownerInventoryRuntime;
	const { tenantId, owner, type, limit, after } = captureOwnerRead(input);
	if (type !== context.descriptor.resourceType || context.groupSubjectTypes.has(owner.type))
		throw new TypeError("Invalid resource or owner type for owner inventory");
	const { ownerTable, resourceTable, idColumn, tenantColumn, revisionColumn } = context;
	return withDeferredRetry(
		context.sql,
		async (tx) => {
			await flatReadProbe(context, tx, tenantId);
			const encoding = (await tx.query<SqlRow>("SELECT encoding FROM pragma_encoding")).rows[0];
			if (encoding?.encoding !== "UTF-8") throw new OwnerInventoryUnavailableError("invalid_page");
			const result = await tx.query<SqlRow>(
				`SELECT o.tenant_id, o.resource_id, o.subject_type, o.subject_id, o.incarnation_id,
       hex(o.resource_id) AS key_bytes, hex(o.incarnation_id) AS incarnation_bytes,
       CASE WHEN typeof(r.${revisionColumn}) = 'integer' THEN CAST(r.${revisionColumn} AS TEXT) END AS sharing_revision
FROM ${ownerTable} AS o
LEFT JOIN ${resourceTable} AS r ON o.tenant_id COLLATE BINARY = r.${tenantColumn} AND o.resource_id COLLATE BINARY = r.${idColumn}
WHERE o.tenant_id COLLATE BINARY = ? AND o.subject_type COLLATE BINARY = ? AND o.subject_id COLLATE BINARY = ?
  ${after === undefined ? "" : "AND o.resource_id COLLATE BINARY > ?"}
ORDER BY o.resource_id COLLATE BINARY ASC LIMIT ?`,
				values(tenantId, owner.type, owner.id, ...(after === undefined ? [] : [after]), limit + 1),
			);
			const rows = storedOwnerRows(type, result);
			// A native driver can truncate at a NUL or replace invalid text. A different ID
			// would resume at the wrong position or identify a different incarnation.
			for (const row of result.rows) {
				for (const [value, bytes] of [
					[row.resource_id, row.key_bytes],
					[row.incarnation_id, row.incarnation_bytes],
				]) {
					if (
						typeof bytes !== "string" ||
						typeof value !== "string" ||
						Buffer.from(value).toString("hex").toUpperCase() !== bytes
					)
						throw new OwnerInventoryUnavailableError("invalid_page");
				}
			}
			return { rows, exhausted: rows.length <= limit };
		},
		context.options.busyRetry,
	);
}

/**
 * Advisory and other raw candidate lists. Graph expansion and the membership filter share one
 * snapshot. A strict page calls {@link listCandidatesInTransaction} on its own transaction.
 * Sampled preview evaluation after the list is still per resource.
 */
export async function listCandidates(
	context: SqliteAdapterContext,
	input: ListCandidatesInput,
): Promise<AccessibleCandidatePage> {
	requireBoundInvocation(context);
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			context.sql,
			(transaction) => listCandidatesInTransaction(context, input, transaction),
			context.options.busyRetry,
		),
	);
}

export async function listCandidatesInTransaction(
	context: SqliteAdapterContext,
	input: ListCandidatesInput,
	sql: ParameterizedSqliteExecutor = context.sql,
	source?: "strict-page",
): Promise<AccessibleCandidatePage> {
	requireBoundInvocation(context);
	if (source !== "strict-page") await verifyFlatRead(context, sql, input.tenantId);
	const { resourceTable, tenantColumn, idColumn, ownerTable, memberTable } = context;
	if (input.resourceIds.length > MAX_CANDIDATE_HINT_SIZE) {
		throw new RangeError(`resourceIds must contain at most ${MAX_CANDIDATE_HINT_SIZE} entries`);
	}
	const limit = input.limit;
	const cursor = input.cursor;
	if (cursor !== undefined && !validCursor(cursor)) throw new InvalidSqliteCursorError();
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
	const principals = await expandSqliteLineagePrincipals(
		context,
		sql,
		input.tenantId,
		capturedPrincipals,
	);
	// Every representable ID is non-empty text, and all non-empty text sorts after ''.
	const after = cursor ?? "";
	// Filter IDs the lookahead row included, so one unrepresentable application ID cannot block
	// later valid pages. Ordering and the cursor comparison use BINARY collation explicitly.
	const page = `WHERE resource_id > ? COLLATE BINARY AND ${representableTextIdSql("resource_id")}
ORDER BY resource_id COLLATE BINARY ASC LIMIT ?`;
	let result: Awaited<ReturnType<typeof sql.query<SqlRow>>>;
	// Enrolled tenant with the evaluating runtime: inherited access is not membership-driven, so
	// scan every tenant resource; flat tenants keep their plan.
	// With the evaluating runtime, the route is always proved first. Without it, storage claimed as
	// inheriting still proves the route before any candidate (the all-tenant plan included), so a
	// flat tenant answers by type; other storage keeps its earlier plan and statement count.
	let inherited = false;
	if (input.hierarchy !== undefined) {
		inherited =
			(await sqliteReadMode(context, sql, input.tenantId, input.hierarchy)).kind === "inherited";
		if (!inherited && (input.refuseFlat || storageInheriting(context.options)))
			throw new HierarchyUnavailableError("not_enrolled");
		if (inherited)
			await validateSqliteQueryAdmission(
				context,
				sql,
				input.tenantId,
				input.hierarchy,
				new Date(expiryNow(context)).toISOString(),
			);
	} else if (storageInheriting(context.options))
		await sqliteTenantEnrolled(context, sql, input.tenantId);
	const includeAll = input.includeAllTenantResources || inherited;
	if (includeAll) {
		result = await sql.query<SqlRow>(
			`WITH RECURSIVE ${BYTE_POSITIONS}
SELECT resource_id FROM (
  SELECT ${idColumn} AS resource_id FROM ${resourceTable} AS candidate WHERE ${tenantColumn} = ? AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = candidate.${tenantColumn} AND ownership.resource_id = candidate.${idColumn})
) AS candidates
${page}`,
			values(input.tenantId, after, limit + 1),
		);
	} else {
		// Owner and member rows are matched on exact (type, id) principal pairs. UNION returns each
		// resource once however many principals reach it, and the cursor filter, BINARY ordering,
		// and limit apply to the union as a whole, so one cursor advances through every branch.
		// Memberships whose role cannot grant the action (memberRoles) are left out, and the hinted-ID
		// branch (like the tenant-wide one) keeps only resources with an ownership row: an application
		// row Sharing never initialized is not a Sharing resource (every read skips it), so it is never a
		// candidate, and a strict page never treats it as missing examined data. These are pre-filters:
		// Rolebook confirms every candidate.
		const owned = principalFilter("ownership", principals);
		const shared = principalFilter("membership", principals);
		const roleFilter =
			memberRoles === undefined ? "" : " AND membership.role IN (SELECT value FROM json_each(?))";
		result = await sql.query<SqlRow>(
			`WITH RECURSIVE ${BYTE_POSITIONS}
SELECT resource_id FROM (
  SELECT resource_id FROM ${ownerTable} AS ownership WHERE tenant_id = ? AND ${owned.sql}
  UNION
  SELECT resource_id FROM ${memberTable} AS membership WHERE tenant_id = ? AND ${shared.sql}${roleFilter}
  UNION
  SELECT ${idColumn} AS resource_id FROM ${resourceTable} AS hinted WHERE ${tenantColumn} = ? AND ${idColumn} IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = hinted.${tenantColumn} AND ownership.resource_id = hinted.${idColumn})
) AS candidates
${page}`,
			values(
				input.tenantId,
				...owned.values,
				input.tenantId,
				...shared.values,
				...(memberRoles === undefined ? [] : [jsonArray(memberRoles)]),
				input.tenantId,
				jsonArray(input.resourceIds),
				after,
				limit + 1,
			),
		);
	}
	const ids = result.rows.map((row) => candidateCursor(row.resource_id));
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

/** All protected membership timestamps must use the exact INTEGER-millisecond schema. */
export async function readAuthorizationAccessInTransaction(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadAccessInput,
	at: number,
	resourceOverride?: SqlRow,
) {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "readAuthorizationAccessInTransaction");
	const expiries = (
		await transaction.query(
			`SELECT expires_at, typeof(expires_at) AS expiry_type FROM ${context.memberTable} WHERE tenant_id = ? AND resource_id = ?`,
			[input.tenantId, input.resourceId],
		)
	).rows;
	for (const row of expiries)
		if (
			row.expires_at !== null &&
			(row.expiry_type !== "integer" ||
				typeof row.expires_at !== "number" ||
				!Number.isSafeInteger(row.expires_at))
		)
			throw new TypeError("Membership expiry must be an exact integer millisecond timestamp");
	const storage = await readAccessInTransaction(context, transaction, input, at, {
		resourceOverride,
	});
	return storage ? { storage, evaluation: storage } : undefined;
}

/**
 * Enrolled protected evidence using the target row the writer already holds in this immediate
 * transaction. `lockedTarget` answers physical existence. `lockedAncestors` is only a length
 * bound: those rows are not substituted for the hierarchy read. This entry does not call
 * `resourceRow` and does not open a transaction.
 */
export async function readLockedProtectedEvidence(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ReadAccessInput,
	at: number,
	lockedTarget: SqlRow,
	managedRow?: SqlRow,
	lockedAncestors?: readonly SqlRow[],
) {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "readLockedProtectedEvidence");
	if (!lockedTarget || typeof lockedTarget !== "object")
		throw new HierarchyUnavailableError("corrupt");
	if (input.hierarchy === undefined) throw new HierarchyUnavailableError("enrolled");
	if (lockedAncestors !== undefined && lockedAncestors.length > 32)
		throw new HierarchyUnavailableError("corrupt");
	return readAuthorizationAccessInTransaction(
		context,
		transaction,
		input,
		at,
		managedRow ?? lockedTarget,
	);
}
export function sameAuthorizationMemberships(
	before: SharingAccessSnapshot,
	after: SharingAccessSnapshot,
): boolean {
	return JSON.stringify(before.memberships) === JSON.stringify(after.memberships);
}

/** The most resources one named-query hydration reads: one candidate batch. */
export const MAX_QUERY_HYDRATION = 200;

/**
 * Named-query hydration: the authoritative snapshots of up to `MAX_QUERY_HYDRATION` candidates,
 * read through the page's own lease transaction in three statements. Strict where
 * `readAccessBatch` is lenient: every requested ID must have exactly one resource row of this
 * tenant that maps to it and exactly one decodable owner row, and every live membership of the
 * requesting principals must decode with an exact INTEGER millisecond expiry, or the whole call
 * throws `ConsistencyUnavailableError`, so a candidate is never silently dropped. Memberships are
 * selected live at the page's captured `evaluatedAt` by SQL and returned without `expiresAt`, so
 * no other clock can re-judge them. Every key comparison uses `COLLATE BINARY`, so a column
 * collation can never widen a match.
 */
export async function readQueryAccessBatchInTransaction(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: {
		readonly tenantId: string;
		readonly resourceIds: readonly string[];
		readonly principals: readonly ResourceRef[];
		readonly evaluatedAt: string;
		readonly hierarchy?: HierarchyReadRuntime;
		/** The strict page session's own read-point label (shared by every hydrated item). */
		readonly readPointLabel?: string;
	},
): Promise<readonly SharingAccessSnapshot[]> {
	requireBoundInvocation(context);
	const unavailable = (): never => {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	};
	const { descriptor, resourceTable, tenantColumn, idColumn, ownerTable, memberTable } = context;
	const ids = input.resourceIds;
	const principals = captureRequestingPrincipals(input.principals);
	const at = typeof input.evaluatedAt === "string" ? Date.parse(input.evaluatedAt) : Number.NaN;
	if (
		!validOpaqueId(input.tenantId) ||
		!Array.isArray(ids) ||
		ids.length < 1 ||
		ids.length > MAX_QUERY_HYDRATION ||
		new Set(ids).size !== ids.length ||
		!ids.every((id) => validOpaqueId(id)) ||
		!principals ||
		!Number.isSafeInteger(at) ||
		new Date(at).toISOString() !== input.evaluatedAt
	)
		unavailable();
	// R6: a flat page/query never serves an enrolled tenant; with the evaluating runtime it is served
	// from the hierarchy at the page's own instant, every requested resource or nothing.
	const mode = await sqliteReadMode(context, transaction, input.tenantId, input.hierarchy);
	if (mode.kind !== "flat") refuseUnsupportedBoundRoute(context, "inherited");
	const idsParameter = jsonArray(ids);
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
				`SELECT ${tenantColumn} AS tenant_id, ${idColumn} AS resource_id FROM ${resourceTable} WHERE ${tenantColumn} COLLATE BINARY = ? AND ${idColumn} COLLATE BINARY IN (SELECT value FROM json_each(?))`,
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
		const openSession = () => {
			session ??= sqliteInheritedReadSession(
				transaction,
				context.writerBarrier,
				input.evaluatedAt,
				input.readPointLabel ?? mode.readPointLabel,
			);
			return session;
		};
		for (const id of ids) {
			// B2: physical existence first — an absent id gets the page's ordinary (flat) absent-row
			// handling below; an extant id with no link row is `corrupt`.
			const read = await sqliteInheritedTargetRead(
				context,
				transaction,
				mode,
				input.tenantId,
				id,
				input.evaluatedAt,
				inheritedActor(input.principals.slice(0, 1)),
				async () => {
					presentIds ??= await readPresentIds();
					return presentIds.has(id);
				},
				input.readPointLabel,
				undefined,
				openSession,
			);
			if (!isInheritedTargetMissing(read)) inherited.set(id, read);
		}
	}
	const selection = await resourceSelectList(context, transaction);
	const resourceRows = await transaction.query<ResourceRow>(
		`SELECT ${selection} FROM ${resourceTable} WHERE ${tenantColumn} COLLATE BINARY = ? AND ${idColumn} COLLATE BINARY IN (SELECT value FROM json_each(?))`,
		values(input.tenantId, idsParameter),
	);
	const ownerRows = await transaction.query<SqlRow>(
		`SELECT ${sharingColumnList("owner")} FROM ${ownerTable} WHERE tenant_id COLLATE BINARY = ? AND resource_id COLLATE BINARY IN (SELECT value FROM json_each(?))`,
		values(input.tenantId, idsParameter),
	);
	const boundPrincipals = principals ?? unavailable();
	const projection = principalFilter(
		"membership",
		await expandSqliteLineagePrincipals(context, transaction, input.tenantId, boundPrincipals),
	);
	const membershipRows = await transaction.query<SqlRow>(
		`SELECT ${sharingColumnList("member")}, typeof(membership.expires_at) AS rolebook_expiry_type FROM ${memberTable} AS membership WHERE membership.tenant_id COLLATE BINARY = ? AND membership.resource_id COLLATE BINARY IN (SELECT value FROM json_each(?)) AND ${LIVE_MEMBERSHIP} AND ${projection.sql} ORDER BY membership.resource_id, membership.subject_type, membership.subject_id`,
		values(input.tenantId, idsParameter, at, ...projection.values),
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
	const memberships = new Map<string, SharingMembership[]>();
	for (const row of membershipRows.rows) {
		const id = row.resource_id;
		const expiry = row.expires_at;
		// SQLite orders every TEXT or BLOB after every number, so such an expiry would read as live:
		// only NULL and an exact safe INTEGER are this schema's expiries.
		const exactExpiry =
			row.rolebook_expiry_type === "null"
				? expiry === null
				: row.rolebook_expiry_type === "integer" &&
					typeof expiry === "number" &&
					Number.isSafeInteger(expiry) &&
					expiry > at;
		const { rolebook_expiry_type: _type, ...stored } = row;
		const membership = membershipFrom(stored);
		if (
			row.tenant_id !== input.tenantId ||
			typeof id !== "string" ||
			!wanted.has(id) ||
			!exactExpiry ||
			!membership
		)
			unavailable();
		const { expiresAt: _expiresAt, ...evaluation } = membership as SharingMembership;
		const list = memberships.get(id as string) ?? [];
		list.push(Object.freeze(evaluation));
		memberships.set(id as string, list);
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
				...snapshotIncarnation(ownerRow),
				ownership,
				memberships: Object.freeze(memberships.get(id) ?? []),
			});
			if (mode.kind !== "inherited") return flat;
			const read = inherited.get(id);
			if (!read) return unavailable();
			return inheritedSnapshot(flat, read, mode.hierarchy);
		}),
	);
}

/**
 * `lookupMutationIdempotency`: the idempotency row read in one deferred transaction, after the
 * read-only flat probe. It takes no write lock, needs no writable connection, and inserts nothing,
 * not even the hierarchy barrier row of a tenant that has none. A tenant whose hierarchy enrollment
 * has started is refused by the probe (`HierarchyUnavailableError`, reason `enrolled`).
 */
export async function lookupMutationIdempotency(
	context: SqliteAdapterContext,
	input: Parameters<SharingAdapter["readMutationIdempotency"]>[0],
): Promise<Awaited<ReturnType<SharingAdapter["readMutationIdempotency"]>>> {
	const bound = requireBoundInvocation(context) !== undefined;
	return confirmedOuterRead(context, () =>
		withReceiptRetry(
			context.sql,
			"deferred",
			async (transaction) => {
				await flatReadProbe(context, transaction, input.tenantId);
				await assertBoundFlatGraph(context, transaction, input.tenantId);
				const replay = await readIdempotency(context, transaction, input);
				await verifyBoundReplay(context, transaction, input, replay, "lookup");
				return replay;
			},
			context.options.busyRetry,
			bound,
		),
	);
}

/**
 * `SharingAdapter.readCommandPreviewFacts`: the exact target's stored direct row (expired rows
 * included) and/or one invitation's lifecycle state, with the resource's version, revision and
 * incarnation, in one deferred transaction after the read-only flat probe. Writes nothing. A
 * governed command answers `undefined`: its gate runs only inside a writer transaction, so a
 * preview has no authoritative flat route. Liveness uses the write path's own comparison
 * (`LIVE_MEMBERSHIP` at `expiryNow`).
 */
export async function readCommandPreviewFacts(
	context: SqliteAdapterContext,
	input: SharingCommandPreviewFactsInput,
): Promise<SharingCommandPreviewFacts | null | undefined> {
	requireBoundInvocation(context);
	if (context.options.governanceGate && governanceCommandKind(input.mutationKind) !== undefined)
		return undefined;
	const { ownerTable, memberTable, invitationTable, resourceTable, tenantColumn, idColumn } =
		context;
	return confirmedOuterRead(context, () =>
		withDeferredRetry(
			context.sql,
			async (transaction) => {
				await flatReadProbe(context, transaction, input.tenantId);
				await assertBoundFlatGraph(context, transaction, input.tenantId);
				await verifyBoundTransaction(context, transaction, "read");
				// Preview only: the shared `resourceRow` read takes the first row, but preview
				// evidence must fail closed on a duplicate application resource row (a table
				// whose key the application did not constrain), exactly as the PostgreSQL
				// facts read does. Only a consistent empty result is the changed evidence
				// `null` stands for; more than one row cannot be established (`undefined`).
				const selection = await resourceSelectList(context, transaction);
				const resources = await transaction.query<ResourceRow>(
					`SELECT ${selection} FROM ${resourceTable} WHERE ${tenantColumn} = ? AND ${idColumn} = ? LIMIT 2`,
					values(input.tenantId, input.resourceId),
				);
				if (resources.rows.length > 1) return undefined;
				const resource = resources.rows[0];
				if (!resource) return null;
				const owner = await transaction.query<SqlRow>(
					`SELECT ${sharingColumnList("owner")} FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
					values(input.tenantId, input.resourceId),
				);
				const validated = validatedSnapshot(context, resource, input.resourceId);
				if (!validated) return undefined;
				// A resource with no sharing owner at all (deleted and reinserted under the same
				// ID without initializing sharing) is changed evidence: `null`, which the preview
				// answers as a conflict. A malformed or duplicate owner row is evidence that
				// cannot be established: `undefined`, answered as unavailable.
				if (owner.rows.length === 0) return null;
				const ownerRow = single(owner);
				if (!ownerRow || !ownershipFrom(ownerRow)) return undefined;
				const proposedMs =
					input.proposedExpiresAt === undefined
						? undefined
						: input.proposedExpiresAt instanceof Date
							? input.proposedExpiresAt.getTime()
							: Number.NaN;
				if (proposedMs !== undefined && !Number.isFinite(proposedMs)) return undefined;
				let membership: SharingCommandPreviewFacts["membership"];
				if (input.subject) {
					const rows = await transaction.query<SqlRow>(
						`SELECT ${sharingColumnList("member")}, ${LIVE_MEMBERSHIP} AS rolebook_live FROM ${memberTable} AS membership WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?`,
						values(
							expiryNow(context),
							input.tenantId,
							input.resourceId,
							input.subject.type,
							input.subject.id,
						),
					);
					const row = single(rows);
					if (rows.rows.length > 1) return undefined;
					if (!row) {
						membership = Object.freeze({ stored: null, live: false });
					} else {
						const stored = membershipFrom(row);
						if (!stored) return undefined;
						membership = Object.freeze({ stored, live: Number(row.rolebook_live) === 1 });
					}
				}
				let invitation: SharingCommandPreviewFacts["invitation"];
				if (input.invitationId) {
					const rows = await transaction.query<SqlRow>(
						`SELECT consumed_at, revoked_at FROM ${invitationTable} WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ?`,
						values(input.tenantId, input.resourceId, input.invitationId),
					);
					const row = single(rows);
					if (rows.rows.length > 1) return undefined;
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
				return Object.freeze({
					resourceVersion: validated.resourceVersion,
					sharingRevision: validated.sharingRevision,
					...snapshotIncarnation(ownerRow),
					...(membership ? { membership } : {}),
					...(invitation ? { invitation } : {}),
					// The write path compares a stored expiry against `expiryNow` (`LIVE_MEMBERSHIP`);
					// the proposed instant is judged the same way, at this read.
					...(proposedMs === undefined
						? {}
						: { proposedExpiryLive: proposedMs > expiryNow(context) }),
				});
			},
			context.options.busyRetry,
		),
	);
}

/**
 * `SharingAdapter.countRoleUsage`: for each role label, the tenant's live memberships and open
 * invitations (neither consumed, revoked nor expired) on this resource type, counted in one
 * deferred read. Reads only rows of `input.tenantId`. Only direct rows on this type's own tables
 * are counted, never inherited decisions, so a hierarchy-enrolled tenant is counted the same way as
 * a flat one.
 */
export async function countRoleUsage(
	context: SqliteAdapterContext,
	input: { readonly tenantId: string; readonly roles: readonly string[] },
): Promise<readonly RoleUsageCount[]> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "countRoleUsage");
	const roles = [...new Set(input.roles)];
	if (roles.length === 0) return Object.freeze([]);
	const { memberTable, invitationTable } = context;
	const rolesParameter = JSON.stringify(roles);
	return withDeferredRetry(
		context.sql,
		async (transaction) => {
			const at = expiryNow(context);
			const members = await transaction.query<SqlRow>(
				`SELECT membership.role AS role, count(*) AS used FROM ${memberTable} AS membership WHERE membership.tenant_id COLLATE BINARY = ? AND membership.role COLLATE BINARY IN (SELECT value FROM json_each(?)) AND ${LIVE_MEMBERSHIP} GROUP BY membership.role`,
				values(input.tenantId, rolesParameter, at),
			);
			const invitations = await transaction.query<SqlRow>(
				`SELECT invitation.role AS role, count(*) AS used FROM ${invitationTable} AS invitation WHERE invitation.tenant_id COLLATE BINARY = ? AND invitation.role COLLATE BINARY IN (SELECT value FROM json_each(?)) AND invitation.consumed_at IS NULL AND invitation.revoked_at IS NULL AND invitation.expires_at > ? GROUP BY invitation.role`,
				values(input.tenantId, rolesParameter, at),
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
		context.options.busyRetry,
	);
}
