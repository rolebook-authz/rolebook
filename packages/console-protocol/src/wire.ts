import type {
	WireAccessDescription,
	WireAuditEvent,
	WireMutationFailureCode,
	WireRef,
} from "@rolebook/http";
import { z } from "zod";

type ParsedWire<T> = T extends readonly (infer U)[]
	? ParsedWire<U>[]
	: T extends object
		? {
				[K in keyof T]:
					| ParsedWire<T[K]>
					| (Record<string, never> extends Pick<T, K> ? undefined : never);
			}
		: T;
export const OpaqueId = z.string().min(1).max(128);
export const Timestamp = z.iso.datetime({ offset: true });
export const Counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const Hash = z.string().regex(/^[a-f0-9]{64}$/);
export const Ref = z.strictObject({ type: OpaqueId, id: OpaqueId }) satisfies z.ZodType<WireRef>;
export const RefKey = z
	.string()
	.min(3)
	.refine((value) => {
		const at = value.indexOf(":");
		return at > 0 && at <= 128 && value.length - at - 1 > 0 && value.length - at - 1 <= 128;
	});
export const Person = z.strictObject({
	subject: Ref,
	kind: z.enum(["person", "team"]),
	name: z.string(),
	email: z.string().optional(),
	memberCount: Counter.optional(),
});
export type Person = z.infer<typeof Person>;
export const PeopleMap = z.record(RefKey, Person);
export type PeopleMap = z.infer<typeof PeopleMap>;
export const Customer = z.strictObject({
	tenantId: OpaqueId,
	name: z.string(),
	consoleEnabled: z.boolean(),
	peopleCount: Counter.optional(),
	itemCount: Counter.optional(),
});
export type Customer = z.infer<typeof Customer>;
export const Item = z.strictObject({
	resource: Ref,
	name: z.string(),
	path: z.array(z.strictObject({ resource: Ref, name: z.string() })),
	owner: Ref.optional(),
	updatedAt: Timestamp.optional(),
});
export type Item = z.infer<typeof Item>;
const FactPath = z.string().regex(/^(subject|resource|context)\..+$/);
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type PolicyCondition =
	| { fact: string; operator: string; value?: JsonValue | undefined }
	| { all: PolicyCondition[] }
	| { any: PolicyCondition[] }
	| { none: PolicyCondition[] }
	| { not: PolicyCondition };
export const PolicyCondition: z.ZodType<PolicyCondition> = z.lazy(() =>
	z.union([
		z.strictObject({
			fact: FactPath,
			operator: z.enum([
				"equals",
				"notEquals",
				"oneOf",
				"noneOf",
				"contains",
				"containsAll",
				"sizeEquals",
				"startsWith",
				"endsWith",
				"lessThan",
				"lessThanOrEqual",
				"greaterThan",
				"greaterThanOrEqual",
			]),
			value: z.json(),
		}),
		z.strictObject({
			fact: FactPath,
			operator: z.literal("exists"),
			value: z.boolean().optional(),
		}),
		z.strictObject({ all: z.array(PolicyCondition) }),
		z.strictObject({ any: z.array(PolicyCondition) }),
		z.strictObject({ none: z.array(PolicyCondition) }),
		z.strictObject({ not: PolicyCondition }),
	]),
);
export const PolicyRule = z.strictObject({
	effect: z.enum(["allow", "deny"]),
	permission: z.string().min(1),
	where: PolicyCondition.optional(),
	fields: z.array(z.string()).optional(),
});
export type PolicyRule = z.infer<typeof PolicyRule>;
export const SafeName = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,127}$/);
export const RolesDocument = z.strictObject({
	format: z.literal("rolebook.roles/1"),
	roles: z.record(
		SafeName,
		z.strictObject({
			label: z.string().min(1).max(60),
			description: z.string().max(200).optional(),
			scope: z.string().min(1),
			inherits: z.array(z.string()).optional(),
			rules: z.array(PolicyRule),
		}),
	),
});
export type RolesDocument = z.infer<typeof RolesDocument>;
export const CustomRole = z.strictObject({
	label: z.string().regex(/^custom:[a-z][a-z0-9_]{0,39}$/),
	resourceType: OpaqueId,
	name: z.string(),
	description: z.string().optional(),
	template: z.string(),
	rules: z.array(PolicyRule),
	revision: Counter,
	expectedRevision: Counter,
	available: z.boolean(),
});
export type CustomRole = z.infer<typeof CustomRole>;
/**
 * Access guardrails: a `rolebook.guardrails/1` set as `@rolebook/guardrails` defines it, and the
 * document `guardrails.activate` carries. The grammar and limits repeat `defineGuardrails()`, so a
 * malformed set is refused as a frame, with two deliberate differences: an empty `except` list is
 * refused (it is left out), and so is text that is not well-formed Unicode. With those, the
 * SHA-256 of the canonical JSON of a document as sent equals the package's `guardrailsDigest()`
 * without its `sha256:` prefix. A connector still validates and compiles the document with the
 * package itself before it activates anything.
 */
const GuardrailId = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
/** Core Rolebook's grammar for resource and subject type names. */
const GUARDRAIL_TYPE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
/** An attribute or context key: one path segment, no dots. */
const GUARDRAIL_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const UNSAFE_NAMES: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const GUARDRAIL_FIELDS: ReadonlySet<string> = new Set([
	"permission",
	"action",
	"resource.type",
	"resource.id",
	"subject.type",
	"subject.id",
	"principal",
]);
const GUARDRAIL_FIELD_PREFIXES = [
	"resource.attributes.",
	"subject.attributes.",
	"scope.",
	"context.",
] as const;
function isGuardrailField(value: string): boolean {
	if (GUARDRAIL_FIELDS.has(value)) return true;
	const prefix = GUARDRAIL_FIELD_PREFIXES.find((candidate) => value.startsWith(candidate));
	if (prefix === undefined) return false;
	const rest = value.slice(prefix.length);
	// A scope names a resource type; an attribute or context field names one key.
	const grammar = prefix === "scope." ? GUARDRAIL_TYPE_NAME : GUARDRAIL_KEY;
	return grammar.test(rest) && !UNSAFE_NAMES.has(rest);
}
const GuardrailField = z.string().refine(isGuardrailField, "Unknown guardrail field");
/**
 * A string of `min` to `max` UTF-16 code units, which is how `defineGuardrails()` counts (zod's
 * own `min` and `max` count code points), and well-formed Unicode, which the canonical encoding
 * needs: a set with half a surrogate pair in it could be neither hashed nor signed.
 */
const guardrailString = (max: number, min = 0) =>
	z
		.string()
		.refine(
			(value) => value.length >= min && value.length <= max,
			`Must be ${min} to ${max} UTF-16 code units`,
		)
		.refine((value) => value.isWellFormed(), "Must be well-formed Unicode");
/** Text a person reads: not blank, and bounded. */
const guardrailText = (max: number) =>
	guardrailString(max).refine((value) => value.trim().length > 0, "Must not be blank");
const GuardrailScalar = z.union([guardrailString(256), z.number(), z.boolean()]);
/** True when no two entries share an ID. */
const distinctIds = (entries: readonly { readonly id: string }[]) =>
	new Set(entries.map((entry) => entry.id)).size === entries.length;
export const GuardrailCondition = z.discriminatedUnion("operator", [
	z.strictObject({
		field: GuardrailField,
		operator: z.enum(["isAnyOf", "isNoneOf"]),
		values: z.array(GuardrailScalar).min(1).max(64),
	}),
	z.strictObject({
		field: GuardrailField,
		operator: z.enum(["matches", "notMatches"]),
		values: z.array(guardrailString(256, 1)).min(1).max(64),
	}),
	z.strictObject({ field: GuardrailField, operator: z.enum(["exists", "notExists"]) }),
	z.strictObject({
		field: GuardrailField,
		operator: z.enum(["lessThan", "greaterThan"]),
		values: z.tuple([z.number()]),
	}),
]);
export type GuardrailCondition = z.infer<typeof GuardrailCondition>;
const GuardrailConditions = z.array(GuardrailCondition).min(1).max(16);
/** Whole seconds, from one minute to thirty days. */
const GuardrailTtl = z
	.number()
	.int()
	.min(60)
	.max(30 * 24 * 60 * 60);
const GuardrailApprover = z.strictObject({
	type: z
		.string()
		.regex(GUARDRAIL_TYPE_NAME)
		.refine((value) => !UNSAFE_NAMES.has(value), "Reserved name"),
	id: guardrailString(128, 1),
});
export const GuardrailEffect = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("block"), message: guardrailText(256).optional() }),
	z.strictObject({
		type: z.literal("requireApproval"),
		approvers: z
			.array(GuardrailApprover)
			.min(1)
			.max(32)
			// A type name holds no colon, so `type:id` names one approver.
			.refine(
				(approvers) =>
					new Set(approvers.map((approver) => `${approver.type}:${approver.id}`)).size ===
					approvers.length,
				"Repeats an approver",
			),
		requestTtlSeconds: GuardrailTtl,
		grantTtlSeconds: GuardrailTtl,
	}),
	z.strictObject({ type: z.literal("notify"), target: guardrailText(256) }),
]);
export type GuardrailEffect = z.infer<typeof GuardrailEffect>;
export const GuardrailException = z.strictObject({
	id: GuardrailId,
	label: guardrailText(256).optional(),
	enabled: z.boolean(),
	when: GuardrailConditions,
	notify: guardrailText(256).optional(),
});
export type GuardrailException = z.infer<typeof GuardrailException>;
export const GuardrailPolicy = z.strictObject({
	id: GuardrailId,
	name: guardrailText(256),
	description: guardrailText(1024).optional(),
	status: z.enum(["enforced", "monitor", "draft"]),
	revision: Counter.min(1).optional(),
	when: GuardrailConditions,
	effect: GuardrailEffect,
	// A policy without exceptions leaves the key out. `defineGuardrails()` drops an empty list
	// before it digests, so an empty list on the wire would give one set two hashes.
	except: z
		.array(GuardrailException)
		.min(1)
		.max(8)
		.refine(distinctIds, "Repeats an exception ID")
		.optional(),
});
export type GuardrailPolicy = z.infer<typeof GuardrailPolicy>;
export const GuardrailsDocument = z.strictObject({
	format: z.literal("rolebook.guardrails/1"),
	policies: z.array(GuardrailPolicy).max(256).refine(distinctIds, "Repeats a policy ID"),
});
export type GuardrailsDocument = z.infer<typeof GuardrailsDocument>;
export const AppSchema = z.strictObject({
	app: z.strictObject({ name: z.string() }),
	policySource: z.enum(["console", "code"]),
	tenantLabel: z.strictObject({ singular: z.string(), plural: z.string() }),
	policyResources: z.record(
		z.string(),
		z.strictObject({ parent: z.string().optional(), actions: z.array(z.string()) }),
	),
	resourceTypes: z.array(
		z.strictObject({
			type: OpaqueId,
			label: z.string(),
			pluralLabel: z.string(),
			actions: z.array(
				z.strictObject({ key: z.string(), permission: z.string(), label: z.string() }),
			),
			memberRoles: z.array(
				z.strictObject({
					key: z.string(),
					role: z.string(),
					label: z.string(),
					description: z.string().optional(),
				}),
			),
			ownershipRole: z.string(),
			management: z.strictObject({
				members: z.string(),
				invitations: z.string(),
				ownership: z.string(),
				inspect: z.string(),
			}),
		}),
	),
	subjectTypes: z.array(
		z.strictObject({ type: OpaqueId, kind: z.enum(["person", "team"]), label: z.string() }),
	),
	facts: z.array(
		z.strictObject({
			path: z.string(),
			type: z.enum(["string", "number", "boolean", "string[]"]),
			label: z.string(),
			values: z.array(z.string()).optional(),
		}),
	),
	codeRoles: RolesDocument.optional(),
});
export type AppSchema = z.infer<typeof AppSchema>;
export const Recipient = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("subject"), subject: Ref }),
	z.strictObject({ type: z.literal("email"), email: z.email().max(320) }),
]);
export const Change = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("grantRole"),
		resource: Ref,
		subject: Ref,
		role: z.string().min(1),
		expiresAt: Timestamp.optional(),
	}),
	z.strictObject({
		kind: z.literal("changeRole"),
		resource: Ref,
		subject: Ref,
		role: z.string().min(1),
		expiresAt: Timestamp.nullable().optional(),
	}),
	z.strictObject({ kind: z.literal("revokeMember"), resource: Ref, subject: Ref }),
	z.strictObject({
		kind: z.literal("transferOwnership"),
		resource: Ref,
		to: Ref,
		// Present means a role Sharing must apply; an empty value is refused, never read as absent.
		formerOwnerRole: OpaqueId.optional(),
	}),
	z.strictObject({
		kind: z.literal("issueInvitation"),
		resource: Ref,
		recipient: Recipient,
		role: z.string().min(1),
		expiresAt: Timestamp,
		membershipExpiresAt: Timestamp.optional(),
	}),
	z.strictObject({ kind: z.literal("revokeInvitation"), resource: Ref, invitationId: OpaqueId }),
]);
export type Change = z.infer<typeof Change>;
export const MutationFailureCode = z.enum([
	"NOT_FOUND_OR_DENIED",
	"FORBIDDEN",
	"NOT_TENANT_MEMBER",
	"ROLE_NOT_ALLOWED",
	"SELF_PROMOTION",
	"OWNER_TRANSFER_REQUIRED",
	"GROUP_CANNOT_OWN",
	"MEMBER_ALREADY_EXISTS",
	"INVITATION_EXPIRED",
	"INVITATION_RECIPIENT_INVALID",
	"INVITATION_UNAVAILABLE",
	"INVITATION_RECIPIENT_MISMATCH",
	"MEMBERSHIP_EXPIRY_INVALID",
	"CONFLICT",
]) satisfies z.ZodType<WireMutationFailureCode>;
const InvitationOutcome = z.union([
	z.strictObject({ id: OpaqueId, replayed: z.literal(false), delivery: z.literal("sent") }),
	z.strictObject({
		id: OpaqueId,
		replayed: z.literal(false),
		delivery: z.enum(["failed", "not_configured"]),
		token: z.string().min(1),
	}),
	z.strictObject({
		id: OpaqueId,
		replayed: z.literal(true),
		delivery: z.enum(["sent", "failed", "not_configured"]),
	}),
]);
export const ExecuteOutcome = z
	.strictObject({
		mutation: z.union([
			z.strictObject({
				ok: z.literal(true),
				code: z.enum(["APPLIED", "ALREADY_APPLIED"]),
				sharingRevision: z.string().min(1),
			}),
			z.strictObject({ ok: z.literal(false), code: MutationFailureCode }),
		]),
		invitation: InvitationOutcome.optional(),
	})
	.refine((v) => !v.invitation || v.mutation.code === "APPLIED", {
		message: "Invitation requires APPLIED",
	});
export type ExecuteOutcome = z.infer<typeof ExecuteOutcome>;
const AccessMember = z.strictObject({
	subject: Ref,
	role: z.string(),
	createdAt: Timestamp,
	createdBy: Ref,
	expiresAt: Timestamp.optional(),
});
const PendingInvitation = z.strictObject({
	id: OpaqueId,
	recipient: Recipient,
	role: z.string(),
	expiresAt: Timestamp,
	membershipExpiresAt: Timestamp.optional(),
	createdAt: Timestamp,
	createdBy: Ref,
});
export const AccessDescription = z.strictObject({
	resource: Ref,
	sharingRevision: z.string(),
	owner: z.strictObject({ subject: Ref, createdAt: Timestamp, createdBy: Ref }),
	members: z.array(AccessMember),
	invitations: z.array(PendingInvitation).optional(),
}) satisfies z.ZodType<ParsedWire<WireAccessDescription>>;
export const AccessView = z.strictObject({
	access: AccessDescription,
	item: Item,
	people: PeopleMap,
});
export type AccessView = z.infer<typeof AccessView>;
const roleUnavailable = z.literal(true).optional();
export const AccessViewV2 = z.strictObject({
	...AccessView.shape,
	version: z.literal(2),
	access: z.strictObject({
		...AccessDescription.shape,
		members: z.array(z.strictObject({ ...AccessMember.shape, roleUnavailable })),
		invitations: z
			.array(z.strictObject({ ...PendingInvitation.shape, roleUnavailable }))
			.optional(),
		inherited: z.array(
			z.strictObject({
				from: Ref,
				depth: z.number().int().positive(),
				subject: Ref,
				role: z.string(),
				roleUnavailable,
				expiresAt: Timestamp.optional(),
			}),
		),
	}),
});
export type AccessViewV2 = z.infer<typeof AccessViewV2>;
export const Reason = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("owner") }),
	z.strictObject({ kind: z.literal("member"), role: z.string(), expiresAt: Timestamp.optional() }),
	z.strictObject({
		kind: z.literal("team"),
		team: Ref,
		role: z.string(),
		expiresAt: Timestamp.optional(),
	}),
	z.strictObject({ kind: z.literal("workspaceRole"), role: z.string() }),
]);
export type Reason = z.infer<typeof Reason>;
const PersonAccessItem = z.strictObject({
	item: Item,
	allowed: z.record(z.string(), z.boolean()),
	reasons: z.array(Reason),
});
export const PersonAccessPage = z.strictObject({
	person: Person,
	eligible: z.boolean(),
	items: z.array(PersonAccessItem),
	people: PeopleMap,
	nextCursor: z.string().nullable(),
});
export type PersonAccessPage = z.infer<typeof PersonAccessPage>;
export const PersonAccessPageV2 = z.strictObject({
	...PersonAccessPage.shape,
	version: z.literal(2),
	items: z.array(
		z.strictObject({
			...PersonAccessItem.shape,
			reasons: z.array(z.union([Reason, z.strictObject({ kind: z.literal("other") })])),
		}),
	),
});
export type PersonAccessPageV2 = z.infer<typeof PersonAccessPageV2>;
export const MatchedRule = z.strictObject({
	effect: z.enum(["allow", "deny"]),
	role: z.string(),
	permission: z.string(),
	via: Ref.optional(),
	ruleIndex: z.number().int().nonnegative(),
	where: PolicyCondition.optional(),
	fields: z.array(z.string()).optional(),
});
export const Explanation = z.strictObject({
	allowed: z.boolean(),
	code: z.string(),
	reason: z.string(),
	permission: z.string(),
	policyVersion: z.string().optional(),
	matched: MatchedRule.optional(),
	reasons: z.array(Reason),
	trace: z.array(
		z.strictObject({
			outcome: z.enum(["matched", "not_matched"]),
			effect: z.enum(["allow", "deny"]),
			role: z.string(),
			permission: z.string(),
			reason: z.string(),
			via: Ref.optional(),
			ruleIndex: z.number().int().nonnegative(),
			where: PolicyCondition.optional(),
			fields: z.array(z.string()).optional(),
		}),
	),
	traceTruncated: z.boolean(),
});
export type Explanation = z.infer<typeof Explanation>;
const PreviewState = z.strictObject({
	role: z.string().nullable(),
	allowed: z.record(z.string(), z.boolean()),
});
export const ChangePreview = z.strictObject({
	person: Person.nullable(),
	before: PreviewState,
	after: PreviewState,
	otherAccess: z.array(Reason),
	warnings: z.array(
		z.strictObject({
			code: z.enum([
				"KEEPS_ACCESS_THROUGH_TEAM",
				"LOSES_OWNERSHIP",
				"EXPIRY_SOON",
				"IS_TEAM",
				"TEAM_ROLE_HAS_RESTRICTIONS",
			]),
			message: z.string(),
		}),
	),
	people: PeopleMap,
});
export type ChangePreview = z.infer<typeof ChangePreview>;
const ImpactChange = z.strictObject({
	direction: z.enum(["gain", "lose"]),
	permission: z.string(),
	people: Counter,
	items: Counter,
	examples: z
		.array(z.strictObject({ tenantId: OpaqueId, person: Ref, item: Item, via: Ref.optional() }))
		.max(50),
});
export const ImpactReport = z.strictObject({
	scanned: z.strictObject({
		memberships: Counter,
		mappedRolePeople: Counter,
		truncated: z.boolean(),
	}),
	peopleGaining: Counter,
	peopleLosing: Counter,
	changes: z.array(ImpactChange),
	people: z.array(z.strictObject({ tenantId: OpaqueId, map: PeopleMap })),
});
export type ImpactReport = z.infer<typeof ImpactReport>;
/** People are distinct sampled identities. Membership counts may overlap with them and each other. */
export const ImpactReportV2 = z.strictObject({
	...ImpactReport.shape,
	version: z.literal(2),
	scanned: z.strictObject({
		sampledPairs: Counter,
		roleMemberships: Counter,
		truncated: z.boolean(),
	}),
	membershipsGaining: Counter,
	membershipsLosing: Counter,
	changes: z.array(z.strictObject({ ...ImpactChange.shape, memberships: Counter })),
});
export type ImpactReportV2 = z.infer<typeof ImpactReportV2>;
export const TenantRolesResult = z.strictObject({
	tenantId: OpaqueId,
	revision: Counter,
	hash: Hash,
	roles: z.array(z.strictObject({ resourceType: OpaqueId, label: z.string(), revision: Counter })),
});
export type TenantRolesResult = z.infer<typeof TenantRolesResult>;
export const TenantRolesConflict = z.strictObject({
	resourceType: OpaqueId,
	label: z.string(),
	storedRevision: Counter,
});
export type TenantRolesConflict = z.infer<typeof TenantRolesConflict>;
/** Every Sharing audit action. */
const AuditAction = z.enum([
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
export const OutboxEvent = z.strictObject({
	id: OpaqueId,
	tenantId: OpaqueId,
	resourceType: OpaqueId,
	resourceId: OpaqueId,
	actor: Ref,
	action: AuditAction,
	subject: Ref.optional(),
	invitationId: OpaqueId.optional(),
	fromTenantId: OpaqueId.optional(),
	toTenantId: OpaqueId.optional(),
	occurredAt: Timestamp,
	idempotencyKey: OpaqueId.optional(),
}) satisfies z.ZodType<ParsedWire<WireAuditEvent & { idempotencyKey?: string }>>;
export type OutboxEvent = z.infer<typeof OutboxEvent>;
/**
 * One Sharing audit event as `audit.list` returns it. The fields are a closed allow-list, written
 * out rather than derived from `OutboxEvent`, so a field added there never appears here by itself.
 * `id` is the event's stable delivery ID (`accessChangeDeliveryId` in `@rolebook/sharing`), not the
 * stored audit event ID, which is unique only per resource. The pattern checks the format only: the
 * connector must compute the ID.
 */
export const AuditEvent = z.strictObject({
	id: z.string().regex(/^evt_[0-9a-f]{32}$/),
	tenantId: OpaqueId,
	resourceType: OpaqueId,
	resourceId: OpaqueId,
	actor: Ref,
	action: AuditAction,
	subject: Ref.optional(),
	invitationId: OpaqueId.optional(),
	fromTenantId: OpaqueId.optional(),
	toTenantId: OpaqueId.optional(),
	occurredAt: Timestamp,
}) satisfies z.ZodType<ParsedWire<WireAuditEvent>>;
export type AuditEvent = z.infer<typeof AuditEvent>;
