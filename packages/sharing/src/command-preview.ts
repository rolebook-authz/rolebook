/**
 * `previewCommand`: a read-only dry run of one sharing command. It answers whether the actor may
 * make the change (the same gates `execute` runs, in the same order, with the same refusal codes)
 * and, when it may, the target's Core decision on every configured action before and after the
 * change. Nothing is written or recorded: no idempotency record is read or claimed, no invitation
 * is consumed, no audit event is created, no invitation token or ID is allocated, and the
 * adapter's `applyMutation` is never reached.
 *
 * A preview describes a FRESH command on the state it actually observed; execution remains the
 * authority at commit and the preview makes no promise about a later state. After the ordinary
 * gates, a pure transition decision (`decidePreviewTransition`) judges the stored member or
 * invitation state exactly as the adapter's write would: a live member cannot be granted again,
 * a missing member cannot be changed or revoked, an expired stored row can be granted over,
 * changed or revoked, and only a pending invitation can be revoked. First-party adapters supply
 * that stored state through `readCommandPreviewFacts`, bound to the authorized resource version,
 * sharing revision and incarnation; changed evidence is `CONFLICT`. A legacy adapter without the
 * hook keeps every gate refusal and answers `PREVIEW_UNAVAILABLE` where its snapshots cannot
 * distinguish the stored states (a missing row from an expired one, any `revokeInvitation`).
 * Before answering, the preview re-reads both the target's effective rows (direct and group
 * grants its decisions rest on) and the actor's authorized snapshot and requires the same
 * evidence, so an expiry that crosses between its reads is a `CONFLICT`, never a preview
 * assembled from two instants. The closing bracket also revalidates the actor's effective
 * identity-based authorization (the same gate evaluator on a fresh actor resolution) and,
 * for an eligible target, the target's identity evidence AS CORE CONSUMES IT: each side's
 * principal is qualified against its own snapshot (graph-derived groups and facts), each
 * observation's Core binding is first validated on the RAW evidence — before any
 * normalization or deduplication — on both the observed state and the simulated-after
 * state, through the existing binding path with a real `bound.check` (so Core's raw
 * 256-assignment bound, own/accessor shapes and lazy unknown-role/scope errors all count,
 * a grant adding the crossing assignment included), and the compared evidence is
 * (before-usable, after-usable, canonical qualified evidence): the full subject including
 * `subject.attributes` under Core's supported-value semantics, with ordering/duplication
 * and still-live expiry instants ignored and any one dead or invalid assignment/fact end
 * making the whole binding unusable exactly as `buildAssignments` fails it closed.
 * Adding or dropping a sole dead/invalid input therefore conflicts in both directions,
 * an observation Core rejects on both sides maps to the one unusable token (two such
 * observations are equal, their decisions all-denied), and reordered effectively
 * identical evidence never conflicts. A fact's `subject` and non-null `group`
 * references are captured exactly once in every shape — own or inherited,
 * enumerable or not, value or getter — and encode by observable string
 * `type`/`id` alone, extra reference keys unread; an omitted or `undefined`
 * group encodes as absent, while a defined group reference or a steady `null`
 * stays evidence, and a malformed required reference is unencodable; evidence that cannot even be read
 * (a throwing provider getter) is unencodable on the same terms. Evidence at least one side
 * of which Core can use but which has no canonical encoding is a third case —
 * incomparable: equal to nothing, another incomparable observation included — so it
 * is refused `CONFLICT` at the opening observation, before the closing reads, and
 * keeps answering `CONFLICT` for as long as the input stays unencodable; it is never
 * equated with a both-rejected binding. Each side is judged at its own snapshot's evaluator
 * instant (an inherited read point's `evaluatedAt` where applicable), and the closing
 * side's actual and simulated-after raw binding checks and its evidence token all share
 * the one closing observation time. Each gate's clock is pinned to immutable epoch
 * milliseconds when authorization observes it (an inherited read point's
 * `evaluatedAt` where the snapshot carries one) and hands out only detached `Date`
 * values, exactly as the shared execute path pins its attempt clock, so a clock
 * provider mutating its returned `Date` in place during preparation cannot move the
 * instant any preview decision refers to. Everything the success answer rests on is captured
 * or computed synchronously when its observation is made: each gate's minimal immutable
 * evidence (resource versions, owner, projected row tuples and the projected member's
 * copied row, and the qualified actor's copied live-end deadlines on that gate's
 * evaluator basis) is captured inside the gate itself, when authorization observes them
 * and before the synchronous authorization or any preparation await, and the opening target
 * snapshot evidence, evidence tokens and before/after decisions are captured or computed
 * before the closing awaits — so in-place mutation of provider-owned fact arrays,
 * assignments or subject attributes, or of adapter snapshot data, during a gate's
 * preparation or during the closing reads cannot rewrite any observation, and closing
 * comparisons run capture to capture, never against a rewritable adapter object.
 * Finally, every success path re-checks the gate-live expiries of BOTH observations —
 * the opening and closing gates' captured actor ends, and the target's where there is
 * one — each against its own snapshot's evaluator basis, synchronously after its last
 * awaited closing read with no extra I/O and no `await` before answering, so an expiry
 * crossing during the closing preparation or the closing reads — a shortened closing
 * end included — is still `CONFLICT`; ends already dead at their observation and
 * persistent clock skew never count. An absolute
 * proposed expiry is shown live or expired only as the adapter itself judges it
 * (`proposedExpiryLive`); without that judgment the preview answers `PREVIEW_UNAVAILABLE`
 * instead of trusting the application clock under skew. A facts hook written before that
 * judgment existed may simply omit the property: the unavailable answer is then deferred
 * until after every refusal and conflict that can be established without it, so an old
 * hook still yields (for example) `MEMBER_ALREADY_EXISTS`, a missing-row refusal, target
 * ineligibility, or `CONFLICT` exactly as a current hook would. A hook that supplies the
 * property with any non-boolean value — its own `undefined` included — has answered
 * malformedly and is `PREVIEW_UNAVAILABLE` at once, never deferred.
 * `acceptInvitation` is never previewed: it keeps its existing `INVALID_COMMAND` refusal.
 *
 * One deliberate exception to "adapter evidence is never compared with the application
 * clock": on a legacy adapter WITHOUT the facts hook there is no adapter live judgment to
 * trust, so a target row present in the authorized snapshot but already expired by the
 * sharing clock is treated conservatively as stale evidence and answers `CONFLICT`
 * (pre-existing behavior, kept). With the hook, stored-row liveness is always the
 * adapter's own judgment, compared only with the adapter's other judgments.
 *
 * Retained expiry versus effective access: a role change that omits its expiry retains the
 * stored row's expiry (the write does the same). The after state's direct `role` follows the
 * adapter's live judgment of that retained row; the effective `allowed` decisions are Core
 * decisions evaluated at the captured authorization instant on the application (sharing)
 * clock, with adapter-judged-expired rows (retained or newly proposed) contributing no
 * assignment. The two clocks are never conflated: adapter evidence is only ever compared
 * with adapter evidence — the one exception being the legacy hookless stale-row
 * `CONFLICT` above, which decides only whether a hookless preview may answer at all,
 * never any `role` or `allowed` value — and identity expiries only with the application
 * clock that governs them. The closing bracket costs extra reads — one full gate re-evaluation (actor and,
 * in preparation, target identity resolutions plus the actor-projected snapshot), one
 * target identity resolution with its target-projected snapshot, and one facts re-read —
 * all read-only.
 */
import type { ResourceRef } from "@rolebook/core";
import {
	actionPermission,
	bindPrincipal,
	canonicalOutcome,
	evaluate,
	principalFor,
	qualifySnapshotPrincipal,
	readState,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import {
	captureSharingCommand,
	memberSubjectOf,
	ownDataRecord,
	parseRecipientSubject,
	type CapturedSharingCommand,
} from "./commands.js";
import { membershipEnd } from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import {
	previewMutationAuthorization,
	type PreviewGateCapture,
	sealEffectiveState,
} from "./execution.js";
import {
	createFactExpiryObservation,
	observedFactExpiries,
	sealPrincipalFactExpiries,
} from "./fact-expiry-seal.js";
import { inheritedEvidence } from "./hierarchy-runtime.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import {
	boundInvocationActive,
	type MembershipParticipant,
	refuseBoundRoute,
	sealBoundPlan,
} from "./membership-bridge.js";
import { boundCommandPlan, boundInvitationParties } from "./mutations.js";
import { sameRef } from "./refs.js";
import type { SharingRuntimeView } from "./sharing.js";
import type {
	SharingAccessSnapshot,
	SharingCommandPreviewFacts,
	SharingMembership,
	SharingResourceConfiguration,
	TenantContext,
	TenantPrincipal,
} from "./types.js";

/** One side of a previewed change: the target's direct role and its decision on every action. */
export interface SharingCommandPreviewState {
	/** The target's direct role on the resource, the ownership role for the owner, or `null`. */
	readonly role: string | null;
	/** Configured action label → whether Core allows it to the target. */
	readonly allowed: Readonly<Record<string, boolean>>;
}

export type SharingCommandPreviewWarning =
	| "KEEPS_ACCESS_THROUGH_TEAM"
	| "LOSES_OWNERSHIP"
	| "NO_ACCESS_CHANGE";

export type SharingCommandPreviewResult =
	| {
			readonly ok: true;
			/** Whose access the change affects: the member, the new owner, or `null` for invitations. */
			readonly subject: ResourceRef | null;
			readonly before: SharingCommandPreviewState;
			readonly after: SharingCommandPreviewState;
			readonly warnings: readonly SharingCommandPreviewWarning[];
	  }
	| { readonly ok: false; readonly code: string };

const PREVIEW_IDEMPOTENCY_KEY = "rolebook-command-preview";
const EMPTY_STATE: SharingCommandPreviewState = Object.freeze({
	role: null,
	allowed: Object.freeze({}),
});

/**
 * The target's stored direct row as the transition decision sees it. `"no-live-row"` is the
 * legacy unknown: an ordinary snapshot filters expired rows out, so missing and expired look
 * alike there.
 */
export type PreviewStoredMembership = "missing" | "live" | "expired" | "no-live-row";

export type PreviewTransitionDecision =
	| { readonly kind: "applied" }
	| { readonly kind: "refused"; readonly code: string }
	| { readonly kind: "unavailable" };

/**
 * The pure member/invitation transition a fresh command would take on the stored state, with the
 * write's own refusal codes. Owner handling precedes every missing-row answer, as at write time.
 * The adapters keep their atomic write-side checks; this decision only mirrors them read-only.
 */
export function decidePreviewTransition(input: {
	readonly command: CapturedSharingCommand["kind"];
	readonly targetIsOwner: boolean;
	readonly stored: PreviewStoredMembership;
	readonly invitation: "missing" | "pending" | "consumed" | "revoked" | "unknown";
}): PreviewTransitionDecision {
	const refused = (code: string): PreviewTransitionDecision =>
		Object.freeze({ kind: "refused" as const, code });
	const applied: PreviewTransitionDecision = Object.freeze({ kind: "applied" as const });
	const unavailable: PreviewTransitionDecision = Object.freeze({ kind: "unavailable" as const });
	switch (input.command) {
		case "grantRole":
			if (input.targetIsOwner) return refused("OWNER_TRANSFER_REQUIRED");
			// Missing and expired rows have the same grant outcome, so the legacy unknown applies too.
			return input.stored === "live" ? refused("MEMBER_ALREADY_EXISTS") : applied;
		case "leave":
			if (input.targetIsOwner) return refused("OWNER_TRANSFER_REQUIRED");
			return input.stored === "live" ? applied : refused("NOT_FOUND_OR_DENIED");
		case "changeRole":
		case "revokeMember":
			if (input.targetIsOwner) return refused("OWNER_TRANSFER_REQUIRED");
			if (input.stored === "live" || input.stored === "expired") return applied;
			return input.stored === "missing" ? refused("NOT_FOUND_OR_DENIED") : unavailable;
		case "revokeInvitation":
			if (input.invitation === "pending") return applied;
			return input.invitation === "unknown" ? unavailable : refused("INVITATION_UNAVAILABLE");
		default:
			return applied;
	}
}

/** Capture a command for preview. A command without an idempotency key is given a fixed one. */
export function capturePreviewCommand(value: unknown): ReturnType<typeof captureSharingCommand> {
	// Capture before supplying a key so spreading cannot erase a non-enumerable subject or
	// run accessors on the caller's command.
	const source = ownDataRecord(value);
	return captureSharingCommand(
		source && !Object.hasOwn(source, "idempotencyKey")
			? { ...source, idempotencyKey: PREVIEW_IDEMPOTENCY_KEY }
			: source,
	);
}

function directRole(
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	subject: ResourceRef,
	now: number,
): string | null {
	if (sameRef(state.ownership.subject, subject)) return configuration.ownershipRole;
	const membership = state.memberships.find((entry) => sameRef(entry.subject, subject));
	// An expired row grants nothing, so it reports no role (the change-an-expired-member case).
	return membership && membershipEnd(membership) > now ? membership.role : null;
}

/**
 * Whether two reads describe the same stored direct row: same role and same precise expiry
 * end (`membershipEnd` keeps the sub-millisecond remainder SQL adapters store). This compares
 * adapter evidence with adapter evidence, never with the application clock, so a persistent
 * app/adapter clock skew is not mistaken for a change between reads.
 */
function sameStoredRow(a: SharingMembership, b: SharingMembership): boolean {
	return a.role === b.role && membershipEnd(a) === membershipEnd(b);
}

/** The absolute expiry a grant or role change would write, when it carries one. */
function proposedExpiryOf(command: CapturedSharingCommand): number | undefined {
	return (command.kind === "grantRole" || command.kind === "changeRole") &&
		typeof command.expiresAt === "number"
		? command.expiresAt
		: undefined;
}

/**
 * The evidence of one snapshot a preview decision can rest on, copied synchronously when
 * the snapshot is observed: its versions, its owner, and one copied tuple per membership
 * row (subject type/id, role, precise expiry end as a number). Providers and adapters own
 * the objects they return and may mutate them in place during later reads; comparing
 * against this frozen capture instead of the returned object keeps later mutation from
 * rewriting what the opening observation was. Rows are adapter-filtered to live ones, so
 * an expiry that crosses between reads changes the set without moving any revision.
 */
interface SnapshotEvidenceCapture {
	readonly resourceVersion: string;
	readonly sharingRevision: string;
	readonly incarnationId: string | undefined;
	readonly owner: ResourceRef;
	readonly rows: readonly (readonly [string, string, string, number])[];
}

function captureSnapshotEvidence(state: SharingAccessSnapshot): SnapshotEvidenceCapture {
	return Object.freeze({
		resourceVersion: state.resourceVersion,
		sharingRevision: state.sharingRevision,
		incarnationId: state.incarnationId,
		owner: Object.freeze({ type: state.ownership.subject.type, id: state.ownership.subject.id }),
		rows: Object.freeze(
			state.memberships.map((row) =>
				Object.freeze([row.subject.type, row.subject.id, row.role, membershipEnd(row)] as const),
			),
		),
	});
}

/** Whether `state` still carries exactly the captured snapshot evidence. */
function sameCapturedSnapshotEvidence(
	capture: SnapshotEvidenceCapture,
	state: SharingAccessSnapshot,
): boolean {
	return (
		capture.resourceVersion === state.resourceVersion &&
		capture.sharingRevision === state.sharingRevision &&
		capture.incarnationId === state.incarnationId &&
		sameRef(capture.owner, state.ownership.subject) &&
		capture.rows.length === state.memberships.length &&
		capture.rows.every(([type, id, role, end]) => {
			const other = state.memberships.find(
				(entry) => entry.subject.type === type && entry.subject.id === id,
			);
			return other !== undefined && other.role === role && membershipEnd(other) === end;
		})
	);
}

/** A frozen copy of one membership row, detached from the provider-owned original. */
function copyMembership(row: SharingMembership): SharingMembership {
	return Object.freeze({
		subject: Object.freeze({ type: row.subject.type, id: row.subject.id }),
		role: row.role,
		createdAt: new Date(row.createdAt.getTime()),
		createdBy: Object.freeze({ type: row.createdBy.type, id: row.createdBy.id }),
		...(row.expiresAt === undefined ? {} : { expiresAt: new Date(row.expiresAt.getTime()) }),
		...(row.expiryRemainderMicros === undefined
			? {}
			: { expiryRemainderMicros: row.expiryRemainderMicros }),
	});
}

/**
 * Stable JSON for one evidence value, under Core's supported-value semantics: `null`,
 * booleans, finite numbers (`-0` as `0`), strings, arrays and plain objects with sorted
 * keys. Anything Core's snapshot would reject — non-finite numbers, bigints, functions,
 * symbols, `undefined`, non-plain objects such as dates, cycles, or nesting past a bounded
 * depth — has no stable form and answers `undefined`, never a guessed encoding that could
 * alias a supported value (`JSON.stringify` alone would encode `NaN` as `null`).
 */
function stableEvidence(value: unknown, seen = new Set<object>(), depth = 0): string | undefined {
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return JSON.stringify(value);
	if (typeof value === "number")
		return Number.isFinite(value) ? JSON.stringify(Object.is(value, -0) ? 0 : value) : undefined;
	if (typeof value !== "object" || depth > 32 || seen.has(value)) return undefined;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const parts: string[] = [];
			for (const entry of value) {
				const part = stableEvidence(entry, seen, depth + 1);
				if (part === undefined) return undefined;
				parts.push(part);
			}
			return `[${parts.join(",")}]`;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		const record = value as Readonly<Record<string, unknown>>;
		const parts: string[] = [];
		for (const key of Object.keys(record).sort()) {
			const part = stableEvidence(record[key], seen, depth + 1);
			if (part === undefined) return undefined;
			parts.push(`${JSON.stringify(key)}:${part}`);
		}
		return `{${parts.join(",")}}`;
	} catch {
		return undefined;
	} finally {
		seen.delete(value);
	}
}

/**
 * Every exclusive end a principal attests: assignment ends (non-null) and
 * fact expiries — the fact ends from the principal's seal lookup, never
 * another read of an original fact's `expiresAt`. `undefined` (the whole
 * answer) is a fact with no seal observation: a missing required
 * observation, which the binding refuses and the encoder cannot encode.
 */
function principalExpiries(principal: TenantPrincipal): readonly unknown[] | undefined {
	const factEnds = observedFactExpiries(principal);
	if (factEnds === undefined) return undefined;
	return [
		...(principal.assignmentExpiries ?? [])
			.filter((end) => end !== null)
			.map((end) => end as number),
		...factEnds,
	].filter((end) => end !== undefined);
}

/**
 * The evidence token of an observation Core rejects on BOTH the observed and the
 * simulated-after state. `buildAssignments` fails the whole binding closed when ANY
 * attested assignment or fact end is invalid or at/before the evaluator instant — it
 * never drops the dead input and decides from the rest — and Core's snapshot rejects
 * unsupported assignment shapes the same way. Two such observations therefore support
 * exactly the same (all-denied) decisions, whichever input poisoned each, and compare
 * equal here. This token is only ever assigned from the raw Core usability verdicts:
 * evidence that merely cannot be canonically encoded is never mapped onto it (see
 * `observationEvidence`), because a usable binding's decisions are not all-denied.
 */
const UNUSABLE_BINDING = "\u0000unusable-binding";

/**
 * One fact reference reduced to the only evidence a reference carries: its
 * observable string `type` and `id`, each read exactly once — an own or
 * inherited value, enumerable or not, a data value or a getter. No other key
 * of the reference object is read, enumerated or compared. `undefined` is a
 * malformed required reference: not an object, or a component that is not a
 * string. A throwing component getter propagates to the caller's enclosing
 * guard, which answers the same `undefined`.
 */
function factRef(value: unknown): { readonly type: string; readonly id: string } | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const candidate = value as { readonly type?: unknown; readonly id?: unknown };
	const type = candidate.type;
	const id = candidate.id;
	return typeof type === "string" && typeof id === "string" ? { type, id } : undefined;
}

/**
 * One principal's identity evidence exactly as Core consumes it at the evaluator `instant`,
 * canonically encoded for comparison between the opening and closing sides of the bracket,
 * or `undefined` when the evidence has no canonical encoding. The caller passes each
 * principal already qualified against its OWN snapshot (`qualifySnapshotPrincipal`), so
 * graph-derived groups and facts are the snapshot's, not stale identity hints. Compared:
 * the full subject including `subject.attributes` (Core spreads them into the `subject.*`
 * fact root), the group flag, groups, assignments and authorization facts. Ordering and
 * duplication are not evidence (lists are sorted and deduplicated), and neither is the
 * exact end of a still-live expiry — only liveness at the instant is — so reordered or
 * otherwise effectively identical evidence never conflicts. Only the application
 * evaluator instant judges these ends; adapter evidence is never compared with it, so a
 * persistent app/adapter clock skew cannot conflict here.
 *
 * A fact's required `subject` reference and its observable group are captured
 * exactly once, however they are spelled — own or inherited, enumerable or
 * not, data value or getter — and encoded by their observable string
 * `type`/`id` alone: each component is read once, and any other key on a
 * reference object (a label, a note, a throwing accessor) is never read at
 * all, so unused reference extras cannot change, poison or be counted as
 * evidence. The fact's own remaining values and extensions stay evidence, as
 * does the principal subject's `attributes` above. An omitted group and an
 * observable `group: undefined` both encode as an absent group — Core's
 * binding reads nothing beyond a fact's expiry, and an explicit `undefined`
 * is how providers spell omission — while a defined group reference or a
 * steady `null` stays distinct evidence. A required reference that cannot be
 * read or is malformed (missing, not an object, or a non-string `type`/`id`)
 * has no encoding. Everything else the encoder cannot represent or cannot
 * read (a dead or invalid end beside a usable verdict, an `undefined`-valued
 * or non-plain subject, assignment or fact value, a cycle, a throwing
 * provider getter) likewise answers `undefined`: usable-but-unencodable
 * evidence, which the caller treats as incomparable, never as equal to a
 * rejected binding or to another unencodable one.
 */
function coreConsumedEvidence(principal: TenantPrincipal, instant: number): string | undefined {
	// Any fault while reading provider-owned evidence — a throwing getter on
	// a fact, its `group`, or any other compared field — makes the evidence
	// unreadable, hence unencodable: the caller treats it as incomparable
	// (`CONFLICT` for a usable binding), never propagates it as a throw. This
	// encoder only runs for a binding at least one side of which Core can
	// use; a both-rejected observation short-circuits before it (see
	// `observationEvidence`), so unreadable evidence Core rejects outright
	// is never read here at all.
	try {
		const ends = principalExpiries(principal);
		if (ends === undefined) return undefined;
		if (ends.some((end) => !validEpochMs(end) || !(end > instant))) return undefined;
		const subject = stableEvidence(principal.subject);
		if (subject === undefined) return undefined;
		const assignments: string[] = [];
		for (const assignment of principal.assignments) {
			const part = stableEvidence(assignment);
			if (part === undefined) return undefined;
			if (!assignments.includes(part)) assignments.push(part);
		}
		const facts: string[] = [];
		for (const source of principal.authorizationFacts ?? []) {
			// Copy into our own record first: provider getters run exactly
			// once, here, with the original fact object as receiver, and
			// everything below reads only the copy's data values. Reading
			// `source.subject` and `source.group` directly reads each
			// OBSERVABLE reference exactly once in every shape — an own
			// enumerable accessor, an own non-enumerable value, or an
			// inherited one — where a spread alone would silently drop the
			// last two and equate different evidence. The remaining own
			// enumerable values and extensions carry over as-is, read once
			// per key from the original object — EXCEPT `expiresAt`, which
			// is skipped by key alone, without invoking its getter (or
			// reading its value) ever again: the end evidence is the seal
			// observation judged above, and a destructuring that named the
			// property would still run its getter one more time. Each
			// reference is then put back only as its observable string
			// `type`/`id`, each component read once here; every other
			// reference key is ignored unread. An omitted group and an
			// observable `undefined` both stay absent from the copy; a
			// steady `null` group stays distinct evidence.
			const factSubject: unknown = source.subject;
			const group: unknown = source.group;
			const subjectRef = factRef(factSubject);
			if (subjectRef === undefined) return undefined;
			// A null-prototype dictionary, so EVERY own enumerable extension
			// key is preserved as an own data property of the copy —
			// `__proto__` included, whose assignment on an ordinary object
			// would silently set the copy's prototype instead of carrying
			// the extension (losing a string value entirely, and making a
			// plain-object value the prototype `stableEvidence` rejects).
			const copied: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
			for (const key of Object.keys(source)) {
				if (key === "expiresAt" || key === "group" || key === "subject") continue;
				copied[key] = (source as unknown as Record<string, unknown>)[key];
			}
			copied.subject = subjectRef;
			if (group === null) {
				copied.group = null;
			} else if (group !== undefined) {
				const groupRef = factRef(group);
				if (groupRef === undefined) return undefined;
				copied.group = groupRef;
			}
			const part = stableEvidence(copied);
			if (part === undefined) return undefined;
			if (!facts.includes(part)) facts.push(part);
		}
		const ref = (entry: ResourceRef) => `${entry.type}\u0000${entry.id}`;
		const groups = [...new Set((principal.groups ?? []).map(ref))].sort();
		return stableEvidence({
			subject,
			group: principal.group === true,
			groups,
			assignments: assignments.sort(),
			facts: facts.sort(),
		});
	} catch {
		return undefined;
	}
}

/**
 * The instant Core evaluates `state` at: an inherited read point's `evaluatedAt` where the
 * snapshot carries one (as `buildAssignments` uses it), else the supplied application-clock
 * reading.
 */
function evaluatorInstant(state: SharingAccessSnapshot, applicationNow: number): number {
	const inherited = inheritedEvidence(state);
	return inherited ? Date.parse(inherited.readPoint.evaluatedAt) : applicationNow;
}

/**
 * Whether Core can use this principal's binding on `state` at all, judged by the existing
 * public binding path (`bindPrincipal`, Core's `bind` since the `^1.0.0` peer floor)
 * BEFORE any normalization or deduplication of the evidence: the raw assignment
 * collection Core snapshots — its count against Core's 256 bound, duplicate entries
 * included, own/accessor property shapes included — must bind, and a real `bound.check`
 * on one configured permission (the first configured action, or `management.members`
 * when the action set is empty) must reach a canonical decision, which is what settles
 * lazy assignment errors (unknown roles, scope mismatches) that `bind` alone defers.
 * A fault while reading provider-owned evidence is a rejected binding, never a guess.
 */
function bindingUsable(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): boolean {
	try {
		const binding = bindPrincipal(access, configuration, state, principal);
		if (!binding) return false;
		const permission = Object.values(configuration.actions)[0] ?? configuration.management.members;
		return (
			canonicalOutcome(binding.bound.check({ permission, resource: state.resource })) !== undefined
		);
	} catch (error) {
		if (error instanceof HierarchyUnavailableError) throw error;
		return false;
	}
}

/**
 * One observation's comparable evidence: whether Core can use the binding on the
 * observed state (`beforeUsable`) and on the simulated-after state (`afterUsable`) —
 * a grant adds an assignment, so the after side can cross Core's raw bound while the
 * before side still binds — plus, when at least one side is usable, the canonical
 * qualified evidence (`coreConsumedEvidence`), so the comparison keeps evidence beyond
 * mere decision vectors and requires matching usability bits AND matching canonical
 * evidence. Three cases, never conflated:
 *
 * - Core rejects both sides: the single unusable token. Two differently rejected
 *   observations support exactly the same all-denied decisions, however each was
 *   poisoned, and compare equal — their evidence is never encoded at all.
 * - At least one side usable and the evidence encodes: the bits-plus-evidence token.
 * - At least one side usable but the evidence cannot be encoded: `token: null`,
 *   incomparable. It is equal to nothing — not to a usable token, not to the
 *   unusable token, and not to another incomparable observation, even an identical
 *   one — so a preview resting on it answers `CONFLICT`, persistently, for as long
 *   as the input stays unencodable. (A usable binding can carry live decisions, so
 *   equating it with a rejected binding, or with different unencodable evidence
 *   whose decisions were never compared, would mix observations.)
 */
function observationEvidence(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	after: SharingAccessSnapshot,
	principal: TenantPrincipal,
	instant: number,
): {
	readonly token: string | null;
	readonly beforeUsable: boolean;
	readonly afterUsable: boolean;
} {
	const beforeUsable = bindingUsable(access, configuration, state, principal);
	const afterUsable = bindingUsable(access, configuration, after, principal);
	if (!beforeUsable && !afterUsable)
		return Object.freeze({ token: UNUSABLE_BINDING, beforeUsable, afterUsable });
	const evidence = coreConsumedEvidence(principal, instant);
	const token =
		evidence === undefined
			? null
			: `${beforeUsable ? "1" : "0"}${afterUsable ? "1" : "0"}\u0000${evidence}`;
	return Object.freeze({ token, beforeUsable, afterUsable });
}

/**
 * The attested ends that were valid and still live at `instant` — the
 * gate-live expiries, judged from the observation's seal lookup. A fact
 * with no seal observation contributes no live end; its binding is
 * refused outright, so no liveness rests on it.
 */
function gateLiveExpiries(principal: TenantPrincipal, instant: number): readonly number[] {
	return (principalExpiries(principal) ?? []).filter(
		(end): end is number => validEpochMs(end) && end > instant,
	);
}

/**
 * One observation's gate-live ends with the evaluator basis of ITS OWN snapshot: the
 * inherited read point's `evaluatedAt` when that snapshot carries one (ends live there
 * stay live for that binding), else no fixed instant and the final check's clock
 * reading governs. Copied synchronously when the observation is made.
 */
interface GateLiveEntry {
	readonly ends: readonly number[];
	readonly evaluatedAt: number | undefined;
}

function gateLiveEntry(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	applicationNow: number,
): GateLiveEntry {
	const instant = evaluatorInstant(state, applicationNow);
	return Object.freeze({
		ends: gateLiveExpiries(principal, instant),
		evaluatedAt: inheritedEvidence(state) ? instant : undefined,
	});
}

/**
 * The principal Core actually consumes on `state`: an inherited
 * snapshot's evidence principal where it carries one, else the
 * presented one — the same substitution `bindPrincipal` makes, with
 * `bindPrincipal`'s guard run FIRST: an inherited snapshot is evaluated
 * only with the local principal resolved at its read point for the SAME
 * subject the caller presented, so a presented/effective subject
 * mismatch is `identity_unavailable`, thrown exactly as `bindPrincipal`
 * throws it, before any effective subject, assignments or facts are
 * substituted for the presented ones. Substituting first would make the
 * later binding compare the effective principal with itself and mask
 * the mismatch. Its evidence, binding and gate-live ends are the
 * observation's.
 */
function effectivePrincipalOf(
	state: SharingAccessSnapshot,
	presented: TenantPrincipal,
): TenantPrincipal {
	const inherited = inheritedEvidence(state);
	if (!inherited) return presented;
	assertPresentedMatchesInherited(state, presented);
	return inherited.principal;
}

/**
 * `bindPrincipal`'s presented-versus-inherited subject guard, runnable
 * on its own before an observation seals or substitutes any effective
 * data: a mismatch throws `identity_unavailable` exactly as there.
 */
function assertPresentedMatchesInherited(
	state: SharingAccessSnapshot,
	presented: TenantPrincipal,
): void {
	const inherited = inheritedEvidence(state);
	if (inherited && !sameRef(inherited.principal.subject, presented.subject))
		throw new HierarchyUnavailableError("identity_unavailable");
}

/** The final-check entry of one gate, from its authorization-time capture alone. */
function gateCaptureLiveEntry(capture: PreviewGateCapture): GateLiveEntry {
	return Object.freeze({
		ends: [...capture.actorLiveEnds, ...(capture.recipientLiveEnds ?? [])],
		evaluatedAt: capture.evaluatedAt,
	});
}

/**
 * Whether two gates observed the same authorized snapshot evidence, capture to
 * capture: versions, owner and the projected row tuples. Neither side re-reads a
 * returned snapshot object, so in-place drift during either gate's preparation —
 * a changed version, owner or projected row on an unchanged sharing revision —
 * compares as the change it is.
 */
function sameGateCaptures(a: PreviewGateCapture, b: PreviewGateCapture): boolean {
	return (
		a.resourceVersion === b.resourceVersion &&
		a.sharingRevision === b.sharingRevision &&
		a.incarnationId === b.incarnationId &&
		sameRef(a.owner, b.owner) &&
		a.rows.length === b.rows.length &&
		a.rows.every(([type, id, role, end]) =>
			b.rows.some(
				([otherType, otherId, otherRole, otherEnd]) =>
					otherType === type && otherId === id && otherRole === role && otherEnd === end,
			),
		)
	);
}

/**
 * Whether any gate-live end has crossed by `final`. Ends already dead or invalid at the
 * gate are not in the list and never count, and nothing here is compared with an adapter
 * clock, so only a genuine crossing of evidence the gate relied on reports true.
 */
function expiriesCrossed(ends: readonly number[], final: number): boolean {
	return ends.some((end) => !(end > final));
}

/**
 * The snapshot as it would read once `command` committed, at `now`. `storedExisting` is the
 * target's stored row when the snapshot itself left it out (an expired row), so a role change
 * that omits its expiry retains the stored one exactly as the write does.
 */
function appliedSnapshot(
	state: SharingAccessSnapshot,
	command: CapturedSharingCommand,
	actor: ResourceRef,
	now: Date,
	storedExisting?: SharingMembership,
): SharingAccessSnapshot {
	const others = (subject: ResourceRef) =>
		state.memberships.filter((membership) => !sameRef(membership.subject, subject));
	const membership = (
		subject: ResourceRef,
		role: string,
		expiresAt: number | null | undefined,
		existing?: SharingMembership,
	): SharingMembership => {
		const expiry =
			expiresAt === undefined
				? existing?.expiresAt
				: expiresAt === null
					? undefined
					: new Date(expiresAt);
		return {
			subject,
			role,
			createdAt: existing?.createdAt ?? now,
			createdBy: existing?.createdBy ?? actor,
			...(expiry === undefined ? {} : { expiresAt: expiry }),
			...(expiresAt === undefined && existing?.expiryRemainderMicros !== undefined
				? { expiryRemainderMicros: existing.expiryRemainderMicros }
				: {}),
		};
	};
	switch (command.kind) {
		case "grantRole":
			return {
				...state,
				memberships: [
					...others(command.subject),
					membership(command.subject, command.role, command.expiresAt ?? null),
				],
			};
		case "changeRole": {
			const existing =
				state.memberships.find((entry) => sameRef(entry.subject, command.subject)) ??
				(storedExisting && sameRef(storedExisting.subject, command.subject)
					? storedExisting
					: undefined);
			return {
				...state,
				memberships: [
					...others(command.subject),
					membership(command.subject, command.role, command.expiresAt, existing),
				],
			};
		}
		case "leave":
			return { ...state, memberships: others(actor) };
		case "revokeMember":
			return { ...state, memberships: others(command.subject) };
		case "transferOwnership": {
			const former = state.ownership.subject;
			// A transfer to the current owner is the write's no-op, whatever role it names for them.
			if (sameRef(former, command.to)) return state;
			// The state holds only the target's membership; the former owner keeps no other role.
			const memberships = state.memberships.filter(
				(entry) => !sameRef(entry.subject, command.to) && !sameRef(entry.subject, former),
			);
			return {
				...state,
				ownership: { subject: command.to, createdAt: now, createdBy: actor },
				memberships:
					command.formerOwnerRole === undefined
						? memberships
						: [...memberships, membership(former, command.formerOwnerRole, null)],
			};
		}
		default:
			return state;
	}
}

/**
 * The simulated-after snapshot decisions rest on: `appliedSnapshot`, with the subject's
 * row omitted when the adapter already judges it expired (a retained stored expiry, or
 * an absolute proposed expiry judged not live), exactly as the adapter's next read
 * would omit it.
 */
function previewAfterSnapshot(
	state: SharingAccessSnapshot,
	command: CapturedSharingCommand,
	actor: ResourceRef,
	now: Date,
	storedExisting: SharingMembership | undefined,
	subject: ResourceRef,
	omitSubjectRow: boolean,
): SharingAccessSnapshot {
	const applied = appliedSnapshot(state, command, actor, now, storedExisting);
	return omitSubjectRow
		? {
				...applied,
				memberships: applied.memberships.filter((entry) => !sameRef(entry.subject, subject)),
			}
		: applied;
}

function decisions(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: Parameters<typeof evaluate>[3],
): Readonly<Record<string, boolean>> {
	const allowed: Record<string, boolean> = {};
	for (const action of Object.keys(configuration.actions)) {
		const permission = actionPermission(configuration, action);
		// An evaluator fault never reads as allowed.
		allowed[action] =
			permission !== undefined &&
			canonicalOutcome(evaluate(access, configuration, state, principal, permission)) === true;
	}
	return Object.freeze(allowed);
}

/** Every configured action denied: the decisions of a subject with no live principal. */
function deniedDecisions(
	configuration: SharingResourceConfiguration,
): Readonly<Record<string, boolean>> {
	const allowed: Record<string, boolean> = {};
	for (const action of Object.keys(configuration.actions)) allowed[action] = false;
	return Object.freeze(allowed);
}

function timestamp(value: unknown): number | undefined {
	try {
		const time = Date.prototype.getTime.call(value);
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Validate the adapter's stored membership evidence and copy it. `undefined` is evidence that
 * does not decode, which the preview answers as unavailable rather than guessing from it.
 */
function captureStoredMembership(
	raw: unknown,
	subject: ResourceRef,
): { readonly stored: SharingMembership | null; readonly live: boolean } | undefined {
	const record = ownDataRecord(raw);
	if (!record || typeof record.live !== "boolean" || !Object.hasOwn(record, "stored"))
		return undefined;
	if (record.stored === null)
		return record.live === false ? { stored: null, live: false } : undefined;
	const source = ownDataRecord(record.stored);
	const storedSubject = parseRecipientSubject(source?.subject);
	const createdAt = timestamp(source?.createdAt);
	const createdBy = parseRecipientSubject(source?.createdBy);
	const expiresAt = source?.expiresAt === undefined ? undefined : timestamp(source.expiresAt);
	const remainder = source?.expiryRemainderMicros;
	if (
		!storedSubject ||
		!sameRef(storedSubject, subject) ||
		typeof source?.role !== "string" ||
		source.role.length === 0 ||
		createdAt === undefined ||
		!createdBy ||
		(source?.expiresAt !== undefined && expiresAt === undefined) ||
		(remainder !== undefined &&
			(typeof remainder !== "number" ||
				!Number.isInteger(remainder) ||
				remainder < 0 ||
				remainder > 999))
	)
		return undefined;
	return {
		stored: Object.freeze({
			subject: storedSubject,
			role: source.role,
			createdAt: new Date(createdAt),
			createdBy,
			...(expiresAt === undefined ? {} : { expiresAt: new Date(expiresAt) }),
			...(remainder === undefined ? {} : { expiryRemainderMicros: remainder }),
		}),
		live: record.live,
	};
}

/**
 * Validate one `readCommandPreviewFacts` answer and bind it to the authorized snapshot.
 * `"conflict"` is evidence of another resource version, sharing revision or incarnation;
 * `"unavailable"` is evidence that cannot be established or does not decode.
 */
function captureFacts(
	raw: SharingCommandPreviewFacts | null | undefined,
	authorized: {
		readonly resourceVersion: string;
		readonly sharingRevision: string;
		readonly incarnationId: string | undefined;
	},
	command: CapturedSharingCommand,
	member: ResourceRef | undefined,
):
	| {
			readonly kind: "facts";
			readonly stored: PreviewStoredMembership;
			readonly existing?: SharingMembership;
			readonly existingLiveRole: string | null;
			readonly invitation: "missing" | "pending" | "consumed" | "revoked" | "unknown";
			readonly proposedExpiryLive?: boolean;
			/** The hook supplied no proposed-expiry judgment (written before it existed). */
			readonly proposedExpiryOmitted?: true;
	  }
	| { readonly kind: "conflict" }
	| { readonly kind: "unavailable" } {
	if (raw === null) return { kind: "conflict" };
	const unavailable = Object.freeze({ kind: "unavailable" as const });
	const record = ownDataRecord(raw);
	if (!record) return unavailable;
	if (
		typeof record.resourceVersion !== "string" ||
		typeof record.sharingRevision !== "string" ||
		(record.incarnationId !== undefined && typeof record.incarnationId !== "string")
	)
		return unavailable;
	if (
		record.resourceVersion !== authorized.resourceVersion ||
		record.sharingRevision !== authorized.sharingRevision ||
		(authorized.incarnationId !== undefined && record.incarnationId !== authorized.incarnationId)
	)
		return Object.freeze({ kind: "conflict" as const });
	let stored: PreviewStoredMembership = "no-live-row";
	let existing: SharingMembership | undefined;
	let existingLiveRole: string | null = null;
	if (member !== undefined) {
		const captured = captureStoredMembership(record.membership, member);
		if (!captured) return unavailable;
		stored = captured.stored === null ? "missing" : captured.live ? "live" : "expired";
		existing = captured.stored ?? undefined;
		existingLiveRole = captured.live && captured.stored ? captured.stored.role : null;
	}
	let invitation: "missing" | "pending" | "consumed" | "revoked" | "unknown" = "unknown";
	if (command.kind === "revokeInvitation") {
		const status = ownDataRecord(record.invitation)?.status;
		if (
			status !== "missing" &&
			status !== "pending" &&
			status !== "consumed" &&
			status !== "revoked"
		)
			return unavailable;
		invitation = status;
	}
	// An absolute proposed expiry is judged by the adapter or not at all. A hook written
	// before the judgment existed simply omits it (the property is absent): that is not
	// malformed evidence, so the facts still stand and the preview defers its
	// `PREVIEW_UNAVAILABLE` until after every refusal and conflict it can establish without
	// the judgment. A hook that supplies the property at all — its own `undefined` included
	// — has answered, and any non-boolean answer is malformed evidence, unavailable at once
	// and never deferred.
	let proposedExpiryLive: boolean | undefined;
	let proposedExpiryOmitted = false;
	if (proposedExpiryOf(command) !== undefined) {
		if (!Object.hasOwn(record, "proposedExpiryLive")) proposedExpiryOmitted = true;
		else if (typeof record.proposedExpiryLive !== "boolean") return unavailable;
		else proposedExpiryLive = record.proposedExpiryLive;
	}
	return Object.freeze({
		kind: "facts" as const,
		stored,
		...(existing ? { existing } : {}),
		existingLiveRole,
		invitation,
		...(proposedExpiryLive === undefined ? {} : { proposedExpiryLive }),
		...(proposedExpiryOmitted ? { proposedExpiryOmitted: true as const } : {}),
	});
}

/** Read-only dry run of `command` for `context.actor`. Never writes. */
export async function previewCommand(
	runtime: SharingRuntimeView | (() => Promise<SharingRuntimeView>),
	context: TenantContext,
	input: unknown,
): Promise<SharingCommandPreviewResult> {
	try {
		// As for execute, capture before a versioned runtime can yield to provider callbacks.
		const captured = capturePreviewCommand(input);
		if (!captured.ok) return captured;
		return await previewCaptured(
			typeof runtime === "function" ? await runtime() : runtime,
			context,
			captured.command,
		);
	} catch (error) {
		return previewFailure(error);
	}
}

/** An enrolled tenant has no flat preview route: report unavailable, never simulate flat. */
function previewFailure(error: unknown): SharingCommandPreviewResult {
	if (error instanceof HierarchyUnavailableError && error.reason === "enrolled")
		return Object.freeze({ ok: false as const, code: "PREVIEW_UNAVAILABLE" });
	throw error;
}

/** `previewCommand` for a command already captured by `capturePreviewCommand` (bound entry). */
export async function previewCapturedCommand(
	runtime: SharingRuntimeView,
	context: TenantContext,
	command: CapturedSharingCommand,
): Promise<SharingCommandPreviewResult> {
	try {
		return await previewCaptured(runtime, context, command);
	} catch (error) {
		return previewFailure(error);
	}
}

/**
 * The preview's bound participant vector once the gate authorized: the command's own vector, the
 * observed former owner of a transfer, and a revoked invitation's stored issuer and subject
 * recipient (inactive witnesses). Email recipients are refused; a stored row without well-formed
 * parties fails closed.
 */
async function boundPreviewPlan(
	configuration: SharingResourceConfiguration,
	context: TenantContext,
	command: CapturedSharingCommand,
	owner: ResourceRef,
): Promise<{
	readonly operation: string;
	readonly participants: readonly MembershipParticipant[];
	readonly invitationId?: string;
}> {
	const opening = boundCommandPlan(command, context.actor);
	const participants: MembershipParticipant[] = [...opening.participants];
	const party = (role: MembershipParticipant["role"], subject: ResourceRef, positive: boolean) =>
		Object.freeze({
			role,
			subject: Object.freeze({ type: subject.type, id: subject.id }),
			positive,
		});
	if (command.kind === "transferOwnership") participants.push(party("formerOwner", owner, true));
	if (command.kind === "revokeInvitation") {
		const invitation = await configuration.adapter.readInvitation({
			tenantId: context.tenantId,
			resourceId: command.resource.id,
			invitationId: command.invitationId,
		});
		if (invitation !== undefined) {
			const { issuer, recipient } = boundInvitationParties(invitation, command.invitationId);
			participants.push(party("issuer", issuer, false), party("recipient", recipient, false));
		}
	}
	return Object.freeze({
		...opening,
		operation: "previewCommand",
		participants: Object.freeze(participants),
	});
}

async function previewCaptured(
	runtime: SharingRuntimeView,
	context: TenantContext,
	command: CapturedSharingCommand,
): Promise<SharingCommandPreviewResult> {
	const access = runtime.access;
	const refused = (code: string): SharingCommandPreviewResult =>
		Object.freeze({ ok: false as const, code });
	const configuration = resourceConfiguration(access.resources, command.resource.type);
	if (!configuration) return refused("NOT_FOUND_OR_DENIED");
	// Membership-bound runtimes: the command-specific vector the read-only gates verify, and email
	// invitations stay closed. Nothing is reserved, written or minted.
	if (command.kind === "issueInvitation" && command.recipient.type === "email")
		refuseBoundRoute("emailInvitation");
	sealBoundPlan({ operation: "previewCommand", ...boundCommandPlan(command, context.actor) });
	const gate = await previewMutationAuthorization(
		access,
		context,
		command,
		configuration,
		runtime.execution.prepareMutation,
	);
	if (!gate.authorized) return refused(gate.code);
	// Everything taken from the gate observation comes from its capture, taken
	// inside the gate synchronously when authorization observed the snapshot and
	// the qualified actor — before the synchronous authorization and the gate's preparation
	// awaits. The returned snapshot and principal objects are adapter/provider
	// property and are never re-read here: the gate instant, the owner, the
	// subject's projected row (the gate projects the grant target and the transfer
	// recipient in; snapshots omit rows the adapter judged expired at that read,
	// so presence is the adapter's live judgment at authorization), the snapshot
	// evidence the closing bracket compares against, and the actor's gate-live
	// ends on this gate's evaluator basis all come from the capture alone.
	const gateCapture = gate.capture;
	// Membership-bound: the parties the authorized gate observed are sealed before any facts read,
	// and sealed again at the closing bracket, where a rebound party is a terminal pin mismatch.
	const bound = boundInvocationActive();
	if (bound)
		sealBoundPlan(await boundPreviewPlan(configuration, context, command, gateCapture.owner));
	const now = new Date(gateCapture.instant);
	const member = memberSubjectOf(command, context.actor);
	const subject = command.kind === "transferOwnership" ? command.to : (member ?? null);
	const adapter = configuration.adapter;
	const readFacts = adapter.readCommandPreviewFacts;
	const subjectIsOwner = subject !== null && sameRef(gateCapture.owner, subject);
	const targetIsOwner = subjectIsOwner && command.kind !== "transferOwnership";
	const gateRowCopy = subject === null ? undefined : gateCapture.memberRow;
	const openingActorLive = gateCaptureLiveEntry(gateCapture);
	// Stored-state evidence: the adapter hook when present, the legacy snapshot matrix otherwise.
	let stored: PreviewStoredMembership = "no-live-row";
	let invitation: "missing" | "pending" | "consumed" | "revoked" | "unknown" = "unknown";
	let storedExisting: SharingMembership | undefined;
	let storedLiveRole: string | null = null;
	let proposedExpiryLive: boolean | undefined;
	let proposedExpiryOmitted = false;
	const proposedExpiry = proposedExpiryOf(command);
	/**
	 * The closing bracket of the preview's reads, on adapters with and without the facts
	 * hook alike: re-run the gate itself on fresh resolutions and require the actor to
	 * still be authorized on the same snapshot evidence the first gate authorized. The
	 * evaluator is the existing one unchanged, so mutable identity assignments, assignment
	 * and authorization-fact expiries, groups and every other authorization fact are
	 * rejudged exactly as execution would judge them — and because authorization is
	 * re-evaluated rather than raw evidence compared, ordering alone, inputs already dead
	 * at the gate, and a persistent app/adapter clock skew (identity ends are judged with
	 * the application clock, stored rows only against stored rows) never conflict. Any
	 * refusal here means the observation changed since the authorized gate, so callers
	 * answer `CONFLICT`, never the closing gate's own refusal code.
	 */
	const actorAuthorizationUnchanged = async (): Promise<GateLiveEntry | undefined> => {
		const closing = await previewMutationAuthorization(
			access,
			context,
			command,
			configuration,
			runtime.execution.prepareMutation,
		);
		// Capture to capture: the closing gate took its own capture when its
		// authorization observed its snapshot and qualified actor, before its
		// preparation awaits, so neither side of this comparison re-reads a
		// rewritable adapter object. The closing entry below carries that same
		// capture's live ends on the closing gate's evaluator basis: a closing
		// actor end shortened (still live) since the opening gate, crossed during
		// the closing preparation or the remaining reads, is caught by the final
		// check from this entry alone.
		if (!closing.authorized) return undefined;
		if (bound)
			sealBoundPlan(await boundPreviewPlan(configuration, context, command, closing.capture.owner));
		if (!sameGateCaptures(gateCapture, closing.capture)) return undefined;
		return gateCaptureLiveEntry(closing.capture);
	};
	/**
	 * The final synchronous time check every success path runs after its LAST awaited
	 * closing read: no I/O, one application-clock reading, and no `await` between it and
	 * the returned answer. It judges the gate-live ends of BOTH observations — the
	 * opening and closing gates' CAPTURED actor ends (copied when each authorization
	 * observed them, before its preparation awaits) and the opening/closing target
	 * ends — each against its own snapshot's evaluator basis (an inherited
	 * `evaluatedAt` where that snapshot carries one, else the final reading). It
	 * catches an end that was live at its observation and crossed DURING the closing
	 * preparation or the later closing reads — after the evidence comparisons
	 * already ran, a shortened closing end included — while ends already dead or
	 * invalid at their observation and persistent app/adapter skew never count.
	 */
	const gateLiveCrossed = (entries: readonly GateLiveEntry[]): boolean => {
		const final = access.clock.now().getTime();
		return entries.some((entry) => expiriesCrossed(entry.ends, entry.evaluatedAt ?? final));
	};
	const factsInput =
		typeof readFacts === "function"
			? {
					tenantId: context.tenantId,
					resourceId: command.resource.id,
					resourceVersion: gateCapture.resourceVersion,
					sharingRevision: gateCapture.sharingRevision,
					...(gateCapture.incarnationId === undefined
						? {}
						: { incarnationId: gateCapture.incarnationId }),
					mutationKind: command.kind === "leave" ? "revokeMember" : command.kind,
					...(member === undefined ? {} : { subject: member }),
					...(command.kind === "revokeInvitation" ? { invitationId: command.invitationId } : {}),
					...(proposedExpiry === undefined ? {} : { proposedExpiresAt: new Date(proposedExpiry) }),
				}
			: undefined;
	/**
	 * Re-read the adapter facts at the closing bracket and require every judgment the
	 * preview rested on — stored row, its liveness, invitation status, and the proposed
	 * expiry's liveness — to still hold. `"changed"` is any flip or conflict on the second
	 * read; `"unavailable"` is evidence that no longer decodes.
	 */
	const factsUnchanged = async (): Promise<"same" | "changed" | "unavailable"> => {
		if (typeof readFacts !== "function" || factsInput === undefined) return "same";
		const again = captureFacts(
			await readFacts.call(adapter, factsInput),
			gateCapture,
			command,
			member,
		);
		if (again.kind === "unavailable") return "unavailable";
		if (again.kind === "conflict") return "changed";
		const sameExisting =
			storedExisting === undefined && again.existing === undefined
				? true
				: storedExisting !== undefined &&
					again.existing !== undefined &&
					sameStoredRow(storedExisting, again.existing);
		return again.stored === stored &&
			again.invitation === invitation &&
			again.proposedExpiryLive === proposedExpiryLive &&
			(again.proposedExpiryOmitted === true) === proposedExpiryOmitted &&
			sameExisting
			? "same"
			: "changed";
	};
	if (typeof readFacts === "function" && factsInput !== undefined) {
		const facts = captureFacts(
			await readFacts.call(adapter, factsInput),
			gateCapture,
			command,
			member,
		);
		if (facts.kind === "conflict") return refused("CONFLICT");
		if (facts.kind === "unavailable") return refused("PREVIEW_UNAVAILABLE");
		// Bind the facts to the authorized snapshot with the adapter's own judgments on both
		// sides: a row the adapter read as live at authorization must be the same stored row
		// the facts call live, and a row absent there must not be live now. A flip between the
		// reads is a genuine change (an expiry crosses without moving the revision). The
		// application clock is never compared with the adapter's `live`: where the two clocks
		// persistently disagree, the adapter's write-time semantics decide, exactly as the
		// write itself would judge the row.
		if (!subjectIsOwner && member !== undefined) {
			if (facts.stored === "live") {
				if (!gateRowCopy || !facts.existing || !sameStoredRow(gateRowCopy, facts.existing))
					return refused("CONFLICT");
			} else if (gateRowCopy) return refused("CONFLICT");
		}
		stored = facts.stored;
		invitation = facts.invitation;
		storedExisting = facts.existing;
		storedLiveRole = facts.existingLiveRole;
		proposedExpiryLive = facts.proposedExpiryLive;
		proposedExpiryOmitted = facts.proposedExpiryOmitted === true;
	} else if (member !== undefined || command.kind === "transferOwnership") {
		// The gate read the authorized snapshot with this target projected in, so its row (or
		// absence) is the legacy evidence, seen at the same read point as the actor's
		// authority and without consulting the target's identity. No live row stays ambiguous
		// between missing and expired. A legacy adapter supplies no write-time live judgment
		// of its own, so a row already expired by the sharing clock in that snapshot is stale
		// evidence rather than a state the preview may decide from. This conservative
		// no-hook stale-row `CONFLICT` is the one deliberate exception to never comparing
		// adapter evidence with the application clock (see the module comment): with no
		// adapter judgment available, a possibly-mixed observation must not decide. It can
		// over-refuse under a skewed adapter that still considers the row live; adapters
		// that implement the hook never take this branch.
		if (!subjectIsOwner && gateRowCopy && membershipEnd(gateRowCopy) <= now.getTime())
			return refused("CONFLICT");
		if (member !== undefined) {
			stored = gateRowCopy ? "live" : "no-live-row";
			storedExisting = gateRowCopy;
			storedLiveRole = gateRowCopy?.role ?? null;
		}
		// Legacy `revokeInvitation` keeps `invitation: "unknown"` and answers unavailable.
	}
	if (subject !== null && command.kind !== "grantRole") {
		const transition = decidePreviewTransition({
			command: command.kind,
			// `transferOwnership` to the owner is a no-op, never the member-command owner refusal.
			targetIsOwner,
			stored,
			invitation,
		});
		if (transition.kind === "refused") return refused(transition.code);
		if (transition.kind === "unavailable") return refused("PREVIEW_UNAVAILABLE");
	}
	if (subject === null) {
		const transition = decidePreviewTransition({
			command: command.kind,
			targetIsOwner: false,
			stored,
			invitation,
		});
		if (transition.kind === "refused") return refused(transition.code);
		if (transition.kind === "unavailable") return refused("PREVIEW_UNAVAILABLE");
		const closingActorLive = await actorAuthorizationUnchanged();
		if (!closingActorLive) return refused("CONFLICT");
		const factsAgain = await factsUnchanged();
		if (factsAgain === "changed") return refused("CONFLICT");
		if (factsAgain === "unavailable") return refused("PREVIEW_UNAVAILABLE");
		// Synchronous, after the last awaited closing read: an opening or closing
		// gate-live actor or invitation recipient expiry that crossed during those reads leaves no single
		// instant behind this answer.
		if (gateLiveCrossed([openingActorLive, closingActorLive])) return refused("CONFLICT");
		return Object.freeze({
			ok: true as const,
			subject: null,
			before: EMPTY_STATE,
			after: EMPTY_STATE,
			warnings: Object.freeze(["NO_ACCESS_CHANGE" as const]),
		});
	}
	const subjectKind = command.kind === "leave" ? "actor" : "target";
	const resolved = await principalFor(gate.access, context, subject, subjectKind);
	if (!resolved) {
		// Revoking a member needs no eligible target at write time either: an inactive subject's
		// live row can still be cleaned up. Its decisions are denied before and after, exactly as
		// `authorize` answers for a subject with no tenant principal, while the direct role
		// exists before the revocation and is gone after it. The missing-row refusal above has
		// already run, before this identity lookup. Success still completes every closing
		// check — the actor's revalidated authorization, the adapter facts — and confirms the
		// target is still ineligible, so an eligibility that arrived (or any evidence that
		// changed) between the reads is a conflict, never a cleanup preview of a live member.
		if (command.kind === "revokeMember") {
			const closingActorLive = await actorAuthorizationUnchanged();
			if (!closingActorLive) return refused("CONFLICT");
			const factsAgain = await factsUnchanged();
			if (factsAgain === "changed") return refused("CONFLICT");
			if (factsAgain === "unavailable") return refused("PREVIEW_UNAVAILABLE");
			if (await principalFor(gate.access, context, subject, "target")) return refused("CONFLICT");
			// Synchronous, after the last awaited closing read (see `gateLiveCrossed`).
			if (gateLiveCrossed([openingActorLive, closingActorLive])) return refused("CONFLICT");
			const denied = deniedDecisions(configuration);
			return Object.freeze({
				ok: true as const,
				subject,
				before: Object.freeze({ role: storedLiveRole, allowed: denied }),
				after: Object.freeze({ role: null, allowed: denied }),
				warnings: Object.freeze([]),
			});
		}
		// Every subject command left here — grant, role change, ownership transfer — had
		// its target's eligibility established by the gate's preparation, so an eligible
		// principal missing now was lost after preparation: the observation changed, and
		// the answer is `CONFLICT`, never a fresh refusal code. An initially ineligible
		// target never reaches this lookup: preparation itself already refused it with
		// the ordinary `NOT_TENANT_MEMBER`.
		return refused("CONFLICT");
	}
	const state = await readState(context, command.resource, configuration, resolved, subject);
	// The target's view must be of the very state the gate authorized (judged against
	// the gate evidence captured at authorization, not the possibly since-mutated
	// gate snapshot object).
	if (
		!state ||
		state.resourceVersion !== gateCapture.resourceVersion ||
		state.sharingRevision !== gateCapture.sharingRevision ||
		state.incarnationId !== gateCapture.incarnationId
	)
		return refused("CONFLICT");
	// Capture this opening target observation synchronously, before any closing await:
	// its snapshot evidence, the target principal qualified against THIS snapshot
	// (graph-derived groups and facts included), and its gate-live ends with this
	// snapshot's evaluator basis. The evidence token and the before/after decisions
	// are computed from exactly this observation below, still synchronously.
	const openingCapture = captureSnapshotEvidence(state);
	// Seal the opening observation's expiries before anything judges them:
	// the presented principal qualified against this snapshot, and — on an
	// inherited snapshot — the effective evidence principal Core actually
	// consumes, sealed on a detached copy of the snapshot. The gate-live
	// ends, both raw binding checks, the evidence token, and the
	// before/after decisions below all judge this one seal lookup's
	// observation of each original fact object's `expiresAt`, never a
	// later re-read; every other use keeps the original snapshot evidence
	// captured above.
	const openingQualified = qualifySnapshotPrincipal(resolved, state);
	// The presented target must be the subject this snapshot's inherited
	// evidence was resolved for, checked before any effective data is
	// sealed or substituted (see `effectivePrincipalOf`).
	assertPresentedMatchesInherited(state, openingQualified);
	const openingSeal = sealPrincipalFactExpiries(openingQualified, createFactExpiryObservation());
	const openingState = sealEffectiveState(state, openingQualified, openingSeal).state;
	const openingPrincipal = effectivePrincipalOf(openingState, openingSeal.principal);
	const openingInstant = evaluatorInstant(state, now.getTime());
	const openingTargetLive = gateLiveEntry(openingPrincipal, openingState, now.getTime());
	// The target-projected read must still show the direct row the gate authorized on: same
	// row, or no row on both sides. An expiry that crossed between the two adapter reads (the
	// actor's authority and a duplicate membership lapsing together, or a transfer
	// recipient's membership lapsing) flips presence without moving the revision, and is a
	// conflict rather than a preview assembled from two different instants.
	const targetRow = state.memberships.find((entry) => sameRef(entry.subject, subject));
	const targetRowCopy = targetRow ? copyMembership(targetRow) : undefined;
	if (!subjectIsOwner) {
		if ((gateRowCopy === undefined) !== (targetRowCopy === undefined)) return refused("CONFLICT");
		if (gateRowCopy && targetRowCopy && !sameStoredRow(gateRowCopy, targetRowCopy))
			return refused("CONFLICT");
	}
	if (command.kind === "grantRole") {
		// `stored` was decided from the authorized snapshot (legacy) or the adapter's facts,
		// never from this second read alone.
		const transition = decidePreviewTransition({
			command: command.kind,
			targetIsOwner,
			stored,
			invitation,
		});
		if (transition.kind === "refused") return refused(transition.code);
		if (transition.kind === "unavailable") return refused("PREVIEW_UNAVAILABLE");
	}
	// Everything the success answer rests on is computed NOW, synchronously, from the
	// opening observation — before the first closing await, so no provider or adapter
	// mutation during the closing reads can rewrite it: the simulated-after snapshot,
	// the Core-usability evidence of the before AND after bindings, and the before/
	// after preview states themselves. A side Core rejects keeps all-denied decisions
	// without being re-evaluated. The direct roles follow the adapter judgments
	// captured above (see `previewAfterSnapshot`): a retained expiry keeps the stored
	// row's live judgment for the new role, and an adapter-judged-expired retained or
	// proposed row contributes no role or assignment.
	const retainedExpired =
		typeof readFacts === "function" &&
		command.kind === "changeRole" &&
		command.expiresAt === undefined &&
		stored === "expired";
	const proposedExpired = proposedExpiry !== undefined && proposedExpiryLive === false;
	const openingAfter = previewAfterSnapshot(
		openingState,
		command,
		context.actor,
		now,
		storedExisting,
		subject,
		retainedExpired || proposedExpired,
	);
	const openingEvidence = observationEvidence(
		gate.access,
		configuration,
		openingState,
		openingAfter,
		openingPrincipal,
		openingInstant,
	);
	// Usable but unencodable opening evidence is incomparable with anything the
	// closing bracket could read, so it is refused here — synchronously, before
	// the first closing await, and after every independent earlier refusal above
	// (gate, facts, stored-state transition, snapshot and row checks). As a
	// conflict establishable without the proposed-expiry judgment, it precedes
	// the deferred `PREVIEW_UNAVAILABLE` below; while the input stays
	// unencodable every preview of it answers this same `CONFLICT`.
	if (openingEvidence.token === null) return refused("CONFLICT");
	const openingDenied = deniedDecisions(configuration);
	const before: SharingCommandPreviewState = Object.freeze({
		// The before role is the adapter's live judgment captured at authorization
		// (the facts `live` for a member, snapshot presence otherwise).
		role: subjectIsOwner
			? configuration.ownershipRole
			: member !== undefined && typeof readFacts === "function"
				? storedLiveRole
				: (targetRowCopy?.role ?? null),
		allowed: openingEvidence.beforeUsable
			? decisions(gate.access, configuration, openingState, openingPrincipal)
			: openingDenied,
	});
	const afterState: SharingCommandPreviewState = Object.freeze({
		role:
			typeof readFacts === "function" &&
			command.kind === "changeRole" &&
			command.expiresAt === undefined &&
			stored === "live"
				? command.role
				: directRole(configuration, openingAfter, subject, now.getTime()),
		allowed: openingEvidence.afterUsable
			? decisions(gate.access, configuration, openingAfter, openingPrincipal)
			: openingDenied,
	});
	const selfTransfer =
		command.kind === "transferOwnership" && sameRef(openingCapture.owner, command.to);
	const warnings: SharingCommandPreviewWarning[] = [];
	if (selfTransfer) warnings.push("NO_ACCESS_CHANGE");
	if (afterState.role === null && Object.values(afterState.allowed).some(Boolean))
		warnings.push("KEEPS_ACCESS_THROUGH_TEAM");
	if (
		command.kind === "transferOwnership" &&
		!selfTransfer &&
		command.formerOwnerRole === undefined
	)
		warnings.push("LOSES_OWNERSHIP");
	const frozenWarnings = Object.freeze(warnings);
	// Close the bracket around every read above: the target's effective rows (its direct
	// row and every group row its decisions rest on) must still read the same, and the
	// actor's authorized evidence must still read the same. Comparing only the direct row
	// misses a grouped expiry — actor and target-group grants lapsing together leave the
	// direct row and both revisions untouched while no single instant supports the preview.
	// The target's eligibility and Core-consumed identity evidence are revalidated at
	// closing time too: preparation established eligibility for grant/change/transfer, and
	// the first resolution established it for every other subject command, so a principal
	// missing or materially changed now means no single observation supports the
	// before/after decisions computed above. The closing target read uses that fresh
	// principal, so a group joined in between is projected and compared; the fresh
	// principal is then qualified against the CLOSING snapshot and its evidence —
	// before/after Core usability on the raw evidence plus the canonical qualified
	// evidence, at the closing snapshot's evaluator instant — must equal the opening
	// side's. Reordered/effectively identical evidence and two observations Core
	// rejects on both sides are equal (see `observationEvidence`); anything else is
	// `CONFLICT`.
	const freshTarget = await principalFor(gate.access, context, subject, subjectKind);
	if (!freshTarget) return refused("CONFLICT");
	const targetAgain = await readState(
		context,
		command.resource,
		configuration,
		freshTarget,
		subject,
	);
	if (!targetAgain || !sameCapturedSnapshotEvidence(openingCapture, targetAgain))
		return refused("CONFLICT");
	// The closing observation, captured synchronously from its own snapshot: its
	// qualified principal's gate-live ends (for the final check) and its evidence
	// token over ITS OWN simulated-after snapshot. Usable↔unusable flips on either
	// side, and any canonical evidence change on a usable side, conflict; two
	// observations Core rejects on both sides are the one unusable token. ONE
	// closing observation time — the closing snapshot's evaluator instant (an
	// inherited read point's `evaluatedAt` where it carries one, else one clock
	// reading taken here) — governs all of it: the gate-live ends, the raw Core
	// binding checks on the actual and simulated-after states (through an access
	// whose clock is pinned to that instant, exactly as the opening side binds on
	// its gate-pinned access), and the evidence token. The opening decisions keep
	// their own earlier basis; nothing closing is judged on the opening gate's
	// pinned clock.
	// The closing side seals its own distinct observation the same way —
	// presented and effective principals, its own lookup, never the
	// opening side's.
	const closingQualified = qualifySnapshotPrincipal(freshTarget, targetAgain);
	// As at the opening: the closing presented target is checked against
	// its own snapshot's inherited subject before any effective closing
	// data is sealed or substituted.
	assertPresentedMatchesInherited(targetAgain, closingQualified);
	const closingSeal = sealPrincipalFactExpiries(closingQualified, createFactExpiryObservation());
	const closingState = sealEffectiveState(targetAgain, closingQualified, closingSeal).state;
	const closingPrincipal = effectivePrincipalOf(closingState, closingSeal.principal);
	const closingInstant = evaluatorInstant(targetAgain, access.clock.now().getTime());
	const closingTargetLive = gateLiveEntry(closingPrincipal, closingState, closingInstant);
	const closingAccess: SharingAccess = {
		...gate.access,
		clock: { now: () => new Date(closingInstant) },
	};
	const closingEvidence = observationEvidence(
		closingAccess,
		configuration,
		closingState,
		previewAfterSnapshot(
			closingState,
			command,
			context.actor,
			now,
			storedExisting,
			subject,
			retainedExpired || proposedExpired,
		),
		closingPrincipal,
		closingInstant,
	);
	// An incomparable closing observation equals nothing, the (comparable)
	// opening token included — the explicit `null` check keeps two incomparable
	// sentinels from ever comparing equal to each other.
	if (closingEvidence.token === null || closingEvidence.token !== openingEvidence.token)
		return refused("CONFLICT");
	const closingActorLive = await actorAuthorizationUnchanged();
	if (!closingActorLive) return refused("CONFLICT");
	const factsAgain = await factsUnchanged();
	if (factsAgain === "changed") return refused("CONFLICT");
	if (factsAgain === "unavailable") return refused("PREVIEW_UNAVAILABLE");
	// Synchronous, after the last awaited closing read: an opening or closing
	// gate-live actor or target expiry that crossed during those reads leaves no
	// single instant behind this answer. This conflict precedes the deferred
	// unavailable below, which is established without it.
	if (gateLiveCrossed([openingActorLive, openingTargetLive, closingTargetLive, closingActorLive]))
		return refused("CONFLICT");
	// An absolute proposed expiry needs the adapter's judgment: without the hook there is
	// none, and reporting the new row live or expired from the application clock is exactly
	// the false-live preview a skewed adapter clock produces against an executed twin. A
	// hook that merely omits the judgment reaches the same answer here — after the gate,
	// the transition decision, target eligibility and every closing conflict check above,
	// which never needed it. (A present non-boolean judgment never got this far.)
	if (proposedExpiry !== undefined && proposedExpiryLive === undefined)
		return refused("PREVIEW_UNAVAILABLE");
	// The before/after states and warnings were computed synchronously from the
	// opening observation, before the closing reads; answering with them here keeps
	// any in-place mutation during those reads out of the result.
	return Object.freeze({
		ok: true as const,
		subject,
		before,
		after: afterState,
		warnings: frozenWarnings,
	});
}
