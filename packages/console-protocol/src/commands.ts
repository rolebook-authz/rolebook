import { z } from "zod";
import { DESIRED_STATE_TTL_MS, MUTATION_TTL_MS, READ_TTL_MS } from "./constants.js";
import {
	AccessView,
	AccessViewV2,
	AuditEvent,
	Change,
	ChangePreview,
	Counter,
	Customer,
	CustomRole,
	ExecuteOutcome,
	Explanation,
	GuardrailsDocument,
	Hash,
	ImpactReport,
	ImpactReportV2,
	Item,
	OpaqueId,
	Person,
	PersonAccessPage,
	PersonAccessPageV2,
	Ref,
	RolesDocument,
	TenantRolesResult,
	Timestamp,
} from "./wire.js";

const page = <T extends z.ZodType>(item: T) =>
	z.strictObject({ items: z.array(item), nextCursor: z.string().nullable() });
const paging = {
	query: z.string().optional(),
	cursor: z.string().optional(),
	limit: z.number().int().min(1).max(100),
};
const tenant = { tenantId: OpaqueId };
const GovernanceStatus = z.enum([
	"PENDING",
	"APPROVED",
	"REJECTED",
	"APPLIED",
	"VOID",
	"REFUSED",
	"UNAVAILABLE",
	"UNKNOWN_REQUEST",
]);
/**
 * A sealed `audit.list` cursor. It carries a time, a resource ID and a stored event ID of up to 256
 * characters, which outgrows the 1,024 characters the other sealed cursors get. The request and
 * result share this schema, so any returned cursor is valid in a subsequent request and can be
 * canonically signed. It must be well-formed Unicode, because the canonical encoding refuses to
 * sign half of a surrogate pair.
 */
const AuditCursor = z
	.string()
	.min(1)
	.max(2048)
	.refine((value) => value.isWellFormed(), "Must be well-formed Unicode");
const AuditEvents = z.array(AuditEvent).max(100);
const describeParams = z.strictObject({ ...tenant, resource: Ref });
const forPersonParams = z.strictObject({
	...tenant,
	subject: Ref,
	type: OpaqueId,
	cursor: z.string().optional(),
	limit: z.number().int().min(1).max(50),
});
const policyPreviewParams = z.strictObject({ document: RolesDocument });
const rolePreviewParams = z.strictObject({ ...tenant, roles: z.array(CustomRole) });
export const commandSchemas = {
	"directory.listCustomers": { params: z.strictObject(paging), result: page(Customer) },
	"directory.getCustomer": {
		params: z.strictObject(tenant),
		result: z.strictObject({ customer: Customer }),
	},
	"directory.searchPeople": {
		params: z.strictObject({
			...tenant,
			query: z.string().min(1).max(100),
			limit: z.number().int().min(1).max(50),
			kinds: z.array(z.enum(["person", "team"])).optional(),
		}),
		result: z.strictObject({ items: z.array(Person) }),
	},
	"directory.getPeople": {
		params: z.strictObject({ ...tenant, subjects: z.array(Ref).min(1).max(50) }),
		result: z.strictObject({ items: z.array(Person) }),
	},
	"directory.listResources": {
		params: z.strictObject({ ...tenant, ...paging, type: OpaqueId }),
		result: page(Item),
	},
	"access.describe": { params: describeParams, result: AccessView },
	"access.describe.v2": { params: describeParams, result: AccessViewV2 },
	"access.forPerson": { params: forPersonParams, result: PersonAccessPage },
	"access.forPerson.v2": { params: forPersonParams, result: PersonAccessPageV2 },
	"access.explain": {
		params: z.strictObject({
			...tenant,
			subject: Ref,
			resource: Ref,
			action: z.string().min(1),
			field: z.string().optional(),
		}),
		result: Explanation,
	},
	"access.previewChange": {
		params: z.strictObject({ ...tenant, change: Change }),
		result: ChangePreview,
	},
	"policy.preview": { params: policyPreviewParams, result: ImpactReport },
	"policy.preview.v2": { params: policyPreviewParams, result: ImpactReportV2 },
	"tenantRoles.preview": { params: rolePreviewParams, result: ImpactReport },
	"tenantRoles.preview.v2": { params: rolePreviewParams, result: ImpactReportV2 },
	"tenantRoles.usage": {
		params: z.strictObject({
			...tenant,
			roles: z.array(z.strictObject({ resourceType: OpaqueId, label: z.string() })),
		}),
		result: z.strictObject({
			usage: z.array(
				z.strictObject({
					resourceType: OpaqueId,
					label: z.string(),
					memberships: Counter,
					invitations: Counter,
				}),
			),
		}),
	},
	// Read-only: the governance requests the console principal may see in one tenant. Appended
	// under the existing `access.read` capability, so `hello` stays readable by older consoles.
	"governance.listRequests": {
		params: z.strictObject({
			...tenant,
			status: z.array(GovernanceStatus).min(1).max(8).optional(),
			resource: Ref.optional(),
			cursor: z.string().max(1024).optional(),
			limit: z.number().int().min(1).max(100),
		}),
		result: z.discriminatedUnion("status", [
			z.strictObject({
				status: z.literal("OK"),
				items: z.array(
					z.strictObject({
						requestId: OpaqueId,
						commandKind: z.enum(["grantRole", "changeRole", "revokeMember", "transferOwnership"]),
						resource: Ref,
						status: GovernanceStatus,
						createdAt: z.number().int().nonnegative(),
						expiresAt: z.number().int().nonnegative(),
						requester: Ref,
						approvalCount: z.number().int().nonnegative(),
						threshold: z.number().int().nonnegative(),
					}),
				),
				nextCursor: z.string().nullable(),
				exhausted: z.boolean(),
			}),
			z.strictObject({ status: z.literal("UNAVAILABLE") }),
		]),
	},
	// Read-only: delegation grants where the console principal is the represented subject or the
	// issuer (`role`), exactly as `DelegationGrantService.listGrants` answers it.
	"delegation.listGrants": {
		params: z.strictObject({
			...tenant,
			role: z.enum(["representedSubject", "issuer"]).optional(),
			includeRevoked: z.boolean().optional(),
			includeExpired: z.boolean().optional(),
			includeInactive: z.boolean().optional(),
			cursor: z.string().max(1024).optional(),
			limit: z.number().int().min(1).max(100),
		}),
		result: z.strictObject({
			grants: z.array(
				z.strictObject({
					id: OpaqueId,
					representedSubject: Ref,
					issuer: Ref,
					delegate: Ref,
					revision: z.number().int().nonnegative(),
					expiresAt: z.number().int().nonnegative(),
					status: z.enum(["revoked", "expired", "scheduled", "active"]),
				}),
			),
			nextCursor: z.string().nullable(),
		}),
	},
	// Read-only: one page of Sharing audit events, read from the application's own database, for one
	// tenant and one resource type in the half-open range `from <= occurredAt < to`. The order is by
	// time, then resource ID, then event ID. The cursor is the connector's own sealed string. An
	// omitted `order` or `limit` parses to its default, while the signature covers the parameters as
	// sent. No command field is trusted to authorize the read: `authorizationId` is a reference the
	// application's own check receives. `exhausted` decides `nextCursor`: the last page has none, and
	// every other page has one, even when it holds no event.
	"audit.list": {
		params: z.strictObject({
			...tenant,
			resourceType: OpaqueId,
			range: z.strictObject({ from: Timestamp, to: Timestamp }),
			order: z.enum(["desc", "asc"]).default("desc"),
			resourceId: OpaqueId.optional(),
			authorizationId: OpaqueId.optional(),
			cursor: AuditCursor.optional(),
			limit: z.number().int().min(1).max(100).default(100),
		}),
		result: z.discriminatedUnion("exhausted", [
			z.strictObject({
				events: AuditEvents,
				nextCursor: z.null(),
				exhausted: z.literal(true),
			}),
			z.strictObject({
				events: AuditEvents,
				nextCursor: AuditCursor,
				exhausted: z.literal(false),
			}),
		]),
	},
	"command.lookup": {
		params: z.strictObject({
			...tenant,
			commandId: OpaqueId,
			resource: Ref,
			executeExpiresAt: Timestamp,
		}),
		result: z.discriminatedUnion("found", [
			z.strictObject({ found: z.literal(false), definitive: z.boolean() }),
			z.strictObject({ found: z.literal(true), sharingRevision: z.string() }),
		]),
	},
	"sharing.execute": {
		params: z.strictObject({ ...tenant, change: Change }),
		result: ExecuteOutcome,
	},
	"policy.activate": {
		params: z.strictObject({ number: Counter, hash: Hash, document: RolesDocument }),
		result: z.strictObject({ number: Counter, hash: Hash }),
	},
	// The whole set replaces the active one, for the whole environment. A set with no policies
	// turns guardrails off. `hash` is the SHA-256 of the canonical JSON of `document` as sent.
	"guardrails.activate": {
		params: z.strictObject({ number: Counter, hash: Hash, document: GuardrailsDocument }),
		result: z.strictObject({ number: Counter, hash: Hash }),
	},
	"tenantRoles.set": {
		params: z.strictObject({
			...tenant,
			revision: Counter,
			hash: Hash,
			roles: z.array(CustomRole),
		}),
		result: TenantRolesResult,
	},
} as const;
export type CommandName = keyof typeof commandSchemas;
export const CommandName = z.enum(Object.keys(commandSchemas) as [CommandName, ...CommandName[]]);
/**
 * A command's parameters after parsing, with defaults filled in. A received frame holds them as they
 * were sent, so a handler parses `frame.params` with `commandSchemas[name].params`; a cast to this
 * type would claim defaults that are not there.
 */
export type CommandParams<N extends CommandName> = z.infer<(typeof commandSchemas)[N]["params"]>;
export type CommandResult<N extends CommandName> = z.infer<(typeof commandSchemas)[N]["result"]>;

/**
 * The longest signed window the console issues for each command: desired state 120 s, changes and
 * previews 60 s, every other read 15 s. A connector refuses a longer window.
 */
export const COMMAND_TTL_MS: Readonly<Record<CommandName, number>> = Object.freeze({
	"directory.listCustomers": READ_TTL_MS,
	"directory.getCustomer": READ_TTL_MS,
	"directory.searchPeople": READ_TTL_MS,
	"directory.getPeople": READ_TTL_MS,
	"directory.listResources": READ_TTL_MS,
	"access.describe": READ_TTL_MS,
	"access.describe.v2": READ_TTL_MS,
	"access.forPerson": READ_TTL_MS,
	"access.forPerson.v2": READ_TTL_MS,
	"access.previewChange": MUTATION_TTL_MS,
	"access.explain": READ_TTL_MS,
	"policy.preview": MUTATION_TTL_MS,
	"policy.preview.v2": MUTATION_TTL_MS,
	"tenantRoles.preview": MUTATION_TTL_MS,
	"tenantRoles.preview.v2": MUTATION_TTL_MS,
	"tenantRoles.usage": READ_TTL_MS,
	"governance.listRequests": READ_TTL_MS,
	"delegation.listGrants": READ_TTL_MS,
	"audit.list": READ_TTL_MS,
	"command.lookup": READ_TTL_MS,
	"sharing.execute": MUTATION_TTL_MS,
	"policy.activate": DESIRED_STATE_TTL_MS,
	"guardrails.activate": DESIRED_STATE_TTL_MS,
	"tenantRoles.set": DESIRED_STATE_TTL_MS,
});

export function commandTtlMs(name: CommandName): number {
	const ttl = COMMAND_TTL_MS[name];
	if (ttl === undefined) throw new TypeError("Unknown command");
	return ttl;
}
/**
 * Refuse a page that does not answer its request. The messages are fixed, because an event or a
 * cursor may hold another tenant's data. A move's `fromTenantId` and `toTenantId`, the range and the
 * order are not compared.
 */
function assertAuditPage(params: unknown, page: CommandResult<"audit.list">): void {
	const request = commandSchemas["audit.list"].params.safeParse(params);
	// Without its request a page cannot be checked, so it is refused rather than returned unchecked.
	if (!request.success) throw new Error("Audit result without an audit.list request");
	const { tenantId, resourceType, resourceId, cursor, limit } = request.data;
	if (page.events.length > limit) throw new Error("Audit page larger than the requested limit");
	// The same cursor again would have a console ask for this page forever.
	if (!page.exhausted && page.nextCursor === cursor)
		throw new Error("Audit page repeats the requested cursor");
	for (const event of page.events)
		if (
			event.tenantId !== tenantId ||
			event.resourceType !== resourceType ||
			(resourceId !== undefined && event.resourceId !== resourceId)
		)
			throw new Error("Audit event outside the requested scope");
}
/**
 * The command context is required to enforce the invitation-only result field, that a
 * `guardrails.activate` success names the set that was asked for, and that an `audit.list` page
 * answers its request. Such a page has no more events than the requested `limit`, does not repeat
 * the requested `cursor`, and has only events of the requested tenant and resource type, and of the
 * requested resource when `resourceId` is set. Otherwise the whole page is refused, as it is when
 * `params` are not `audit.list` parameters.
 */
export function parseCommandResult<N extends CommandName>(
	name: N,
	params: CommandParams<N>,
	value: unknown,
): CommandResult<N> {
	const result = commandSchemas[name].result.parse(value);
	if (
		name === "sharing.execute" &&
		"invitation" in result &&
		result.invitation &&
		"change" in params &&
		params.change.kind !== "issueInvitation"
	)
		throw new Error("Invitation result for non-invitation command");
	// A success means the requested set is the active one. Any other pair is not an answer to this
	// command, and a console must not record it.
	if (
		name === "guardrails.activate" &&
		"number" in result &&
		"number" in params &&
		"hash" in params &&
		(result.number !== params.number || result.hash !== params.hash)
	)
		throw new Error("Guardrails result for another set");
	if (name === "audit.list") assertAuditPage(params, result as CommandResult<"audit.list">);
	return result as CommandResult<N>;
}
