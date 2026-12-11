import type { ResourceRef } from "@rolebook/core";
import {
	evaluate,
	principalFor,
	qualifySnapshotPrincipal,
	readState,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import {
	ownDataRecord,
	parseRecipientSubject,
	validAuditEventId,
	validOpaqueId,
} from "./commands.js";
import type { AuditCursorScope } from "./cursors.js";
import { AuditHistoryError, InvalidCandidatePageError } from "./errors.js";
import {
	hierarchyReadEntry,
	hierarchyReadRuntime,
	inheritedEvidence,
} from "./hierarchy-runtime.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import type {
	AuditHistoryEvent,
	AuditHistoryResult,
	ResourceKey,
	SharingAccessSnapshot,
	SharingAuditEvent,
	TenantContext,
} from "./types.js";
import { MAX_AUDIT_CURSOR_LENGTH, MAX_AUDIT_PAGE_LIMIT } from "./types.js";

const DENIED: AuditHistoryResult = Object.freeze({ ok: false, code: "NOT_FOUND_OR_DENIED" });

/** Every action a `SharingAuditEvent` may record; anything else is storage output that does not decode. */
const AUDIT_ACTIONS: ReadonlySet<string> = new Set<SharingAuditEvent["action"]>([
	"member.granted",
	"member.role_changed",
	"member.revoked",
	"member.left",
	"ownership.transferred",
	"invitation.issued",
	"invitation.consumed",
	"invitation.revoked",
	"resource.initialized",
	"resource.deleted",
	"resource.moved",
]);

/** One validated audit page, ready to be sealed and returned. */
interface CapturedAuditPage {
	readonly events: readonly AuditHistoryEvent[];
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

function invalidPage(message: string): InvalidCandidatePageError {
	return new InvalidCandidatePageError(message);
}

/** A stored instant captured once as a primitive timestamp; `undefined` when it is not one. */
function timestamp(value: unknown): number | undefined {
	try {
		const time = Date.prototype.getTime.call(value);
		return Number.isFinite(time) ? time : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The incarnation a list read must stay on: the authorizing snapshot's `incarnationId`, as the
 * input field to pass. An adapter written for an earlier release omits it, and the list then reads
 * the live incarnation (`{}`); anything present that is not an opaque ID is adapter output that
 * does not decode, and `undefined` makes the caller deny.
 */
export function incarnationInput(
	state: SharingAccessSnapshot,
): { readonly incarnationId?: string } | undefined {
	const incarnationId: unknown = state.incarnationId;
	if (incarnationId === undefined) return {};
	return validOpaqueId(incarnationId) ? { incarnationId } : undefined;
}

/** An optional opaque ID: absent stays absent, anything else must be a valid opaque ID. */
function optionalId(value: unknown): string | undefined | null {
	if (value === undefined) return undefined;
	return validOpaqueId(value) ? value : null;
}

/**
 * Validate one adapter audit event for this tenant and resource and copy it without its
 * caller-chosen `idempotencyKey`. `undefined` means the event does not decode or belongs to
 * another tenant or resource, which is an adapter output-contract violation.
 */
function captureAuditEvent(
	value: unknown,
	context: TenantContext,
	resource: ResourceRef,
): AuditHistoryEvent | undefined {
	const source = ownDataRecord(value);
	if (!source) return undefined;
	const id = source.id;
	const action = source.action;
	const actor = parseRecipientSubject(source.actor);
	const subject = source.subject === undefined ? undefined : parseRecipientSubject(source.subject);
	const provenance = optionalId(source.source);
	const planDigest = optionalId(source.planDigest);
	const invitationId = optionalId(source.invitationId);
	const fromTenantId = optionalId(source.fromTenantId);
	const toTenantId = optionalId(source.toTenantId);
	const occurredAt = timestamp(source.occurredAt);
	if (
		!validAuditEventId(id) ||
		source.tenantId !== context.tenantId ||
		source.resourceId !== resource.id ||
		source.resourceType !== resource.type ||
		typeof action !== "string" ||
		!AUDIT_ACTIONS.has(action) ||
		!actor ||
		(action === "member.left" && (subject?.type !== actor.type || subject.id !== actor.id)) ||
		(source.subject !== undefined && !subject) ||
		provenance === null ||
		planDigest === null ||
		invitationId === null ||
		fromTenantId === null ||
		toTenantId === null ||
		occurredAt === undefined
	)
		return undefined;
	return Object.freeze({
		id,
		tenantId: context.tenantId,
		resourceType: resource.type,
		resourceId: resource.id,
		actor,
		action: action as SharingAuditEvent["action"],
		...(subject === undefined ? {} : { subject }),
		...(provenance === undefined ? {} : { source: provenance }),
		...(planDigest === undefined ? {} : { planDigest }),
		...(invitationId === undefined ? {} : { invitationId }),
		...(fromTenantId === undefined ? {} : { fromTenantId }),
		...(toTenantId === undefined ? {} : { toTenantId }),
		occurredAt: new Date(occurredAt),
	});
}

/**
 * Capture adapter output once, without invoking adapter-owned getters or iterators: a dense array
 * of at most `limit` valid events of this tenant and resource, a boolean `exhausted`, and a
 * `nextCursor` of at most `MAX_AUDIT_CURSOR_LENGTH` characters that a non-exhausted page must
 * carry and that must move past the incoming position. Anything else throws
 * `InvalidCandidatePageError`: the adapter is at fault, not the caller.
 */
function captureAuditPage(
	value: unknown,
	context: TenantContext,
	resource: ResourceRef,
	limit: number,
	incoming: string | undefined,
): CapturedAuditPage {
	const page = ownDataRecord(value);
	const exhausted = page?.exhausted;
	const nextCursor = page?.nextCursor;
	const listed = page?.events;
	if (!page || typeof exhausted !== "boolean" || !Array.isArray(listed))
		throw invalidPage("adapter returned an invalid audit event page");
	const length = Object.getOwnPropertyDescriptor(listed, "length")?.value;
	if (!Number.isInteger(length) || length > limit)
		throw invalidPage("adapter returned more audit events than the page limit");
	const events: AuditHistoryEvent[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(listed, String(index));
		const event =
			descriptor && "value" in descriptor && descriptor.enumerable
				? captureAuditEvent(descriptor.value, context, resource)
				: undefined;
		if (!event) throw invalidPage("adapter returned an audit event that does not decode");
		events.push(event);
	}
	if (
		nextCursor !== undefined &&
		(typeof nextCursor !== "string" ||
			nextCursor.length === 0 ||
			nextCursor.length > MAX_AUDIT_CURSOR_LENGTH)
	)
		throw invalidPage("adapter returned an unusable audit continuation cursor");
	if (!exhausted && (nextCursor === undefined || nextCursor === incoming))
		throw invalidPage("a non-exhausted audit event page must provide an advancing cursor");
	return Object.freeze({
		events: Object.freeze(events),
		exhausted,
		...(exhausted || nextCursor === undefined ? {} : { nextCursor }),
	});
}

/**
 * Page a live resource's audit events, newest first, for an actor allowed `management.inspect` on
 * it. Every request-shape check runs on the captured input before any identity or storage
 * callback, in order: limit, resource type, cursor. A request the module cannot answer throws
 * (`AuditHistoryError`, `InvalidCursorError`); an adapter page that breaks its contract throws
 * `InvalidCandidatePageError`. Everything else the actor may not see, including a malformed or
 * deleted resource, is the single `NOT_FOUND_OR_DENIED`. The adapter's raw position reaches the
 * caller only sealed to this tenant, actor, and resource.
 */
export async function auditHistory(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey; readonly limit: number; readonly cursor?: string },
): Promise<AuditHistoryResult> {
	const captured = ownDataRecord(input);
	const limit = captured?.limit;
	const cursor = captured?.cursor;
	const requested = ownDataRecord(captured?.resource);
	if (
		typeof limit !== "number" ||
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > MAX_AUDIT_PAGE_LIMIT
	) {
		throw new AuditHistoryError(
			"INVALID_LIMIT",
			`limit must be an integer from 1 to ${MAX_AUDIT_PAGE_LIMIT}`,
		);
	}
	const configuration = resourceConfiguration(access.resources, requested?.type);
	if (!configuration) {
		throw new AuditHistoryError(
			"UNKNOWN_RESOURCE_TYPE",
			"resource type must be a resource type configured for sharing",
		);
	}
	const tenantId = context.tenantId;
	const actor = parseRecipientSubject(context.actor);
	if (!actor || !validOpaqueId(tenantId)) return DENIED;
	context = Object.freeze({ tenantId, actor });
	const resource = parseRecipientSubject(requested);
	const scope: AuditCursorScope = Object.freeze({
		tenantId: context.tenantId,
		subject: context.actor,
		// A malformed resource ID never had a cursor issued for it, so its cursor cannot open.
		resource: Object.freeze({ type: requested?.type as string, id: resource?.id ?? "" }),
	});
	// The caller's cursor is opened before any callback; one that does not open throws
	// InvalidCursorError, so nothing derived from a foreign or tampered cursor reaches the adapter.
	const position = cursor === undefined ? undefined : access.auditCursors.unseal(cursor, scope);
	if (!resource) return DENIED;
	const inspect = configuration.management.inspect;
	const authorized = (state: SharingAccessSnapshot, principal: Parameters<typeof evaluate>[3]) =>
		inspect !== undefined &&
		evaluate(access, configuration, state, principal, inspect)?.allowed === true;
	const entered = await hierarchyReadEntry(configuration.adapter)?.read({
		tenantId: context.tenantId,
		actor: context.actor,
		resourceId: resource.id,
		hierarchy: hierarchyReadRuntime(access),
		audit: {
			limit,
			...(position === undefined ? {} : { cursor: position }),
			authorized(state) {
				const evidence = inheritedEvidence(state);
				return !!evidence && authorized(state, evidence.principal);
			},
		},
	});
	let listed: unknown;
	if (entered?.kind === "inherited") listed = entered.auditPage;
	else {
		if (configuration.inheritance === "ancestors")
			throw new HierarchyUnavailableError("not_enrolled");
		const resolved = await principalFor(access, context);
		if (!resolved) return DENIED;
		const state = await readState(context, resource, configuration, resolved);
		if (!state || !authorized(state, qualifySnapshotPrincipal(resolved, state))) return DENIED;
		const incarnation = incarnationInput(state);
		if (!incarnation) return DENIED;
		listed = await configuration.adapter.listAuditEvents({
			tenantId: context.tenantId,
			resourceId: resource.id,
			limit,
			...(position === undefined ? {} : { cursor: position }),
			...incarnation,
		});
	}
	if (listed === undefined) return DENIED;
	const page = captureAuditPage(listed, context, resource, limit, position);
	return Object.freeze({
		ok: true,
		code: "LISTED",
		page: Object.freeze({
			resource,
			events: page.events,
			...(page.nextCursor === undefined
				? {}
				: { nextCursor: access.auditCursors.seal(page.nextCursor, scope) }),
			exhausted: page.exhausted,
		}),
	});
}
