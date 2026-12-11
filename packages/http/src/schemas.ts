import { delegationSchemas } from "./delegation-schemas.js";
import { MAX_DESCRIBED_INHERITED_ROWS } from "./operations.js";
import {
	WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
	WIRE_ERROR_CODES,
	WIRE_HIERARCHY_UNAVAILABLE_REASONS,
	WIRE_MUTATION_FAILURE_CODES,
} from "./wire.js";

function ref(name: string) {
	return { $ref: `#/components/schemas/${name}` };
}

const opaqueId = { type: "string", minLength: 1, maxLength: 128 };

const limit = { type: "integer", minimum: 1, maximum: 100 };

const kind = (value: string) => ({ type: "string", const: value });

const booleanConst = (value: boolean) => ({ type: "boolean", const: value });

const stringConst = (value: string) => ({ type: "string", const: value });

/** Exactly the library's command failure codes; see `WIRE_MUTATION_FAILURE_CODES`. */
const failureCodes = [...WIRE_MUTATION_FAILURE_CODES];

const auditActions = [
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
];

/** Core's `ConditionTraceLeaf` operators: every `ValueOperator`, and `exists`. */
const leafOperators = [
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
	"exists",
];

/** Core's `RuleTraceReasonCode`. */
const ruleTraceReasonCodes = [
	"PERMISSION_MISMATCH",
	"FIELD_MISMATCH",
	"CONDITION_FALSE",
	"CONDITION_UNKNOWN_ALLOW",
	"CONDITION_UNKNOWN_DENY",
	"MATCHED",
];

/** Core's `ConditionTraceReasonCode`. */
const conditionTraceReasonCodes = [
	"SATISFIED",
	"UNSATISFIED",
	"MISSING_FACT",
	"MISSING_OPERAND_FACT",
	"UNSUPPORTED_OPERANDS",
];

/** `Number.MAX_SAFE_INTEGER`, the bound of the integer counts and instants in an inspection. */
const maxSafeInteger = 9_007_199_254_740_991;

/**
 * One explained target decision. `allowed`, `code`, and `matched` agree: an allow names the allow
 * rule that decided it, an explicit deny names the deny rule, and `NOT_GRANTED` names none. Any
 * other Core code is never an explained decision.
 */
function inspectionDecision(
	allowed: boolean,
	code: "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED",
	matched: "allow" | "deny" | undefined,
) {
	return {
		type: "object",
		additionalProperties: false,
		required: [
			"allowed",
			"code",
			"permission",
			...(matched === undefined ? [] : ["matched"]),
			"trace",
			"traceTruncated",
			"conditionTraceTruncated",
		],
		properties: {
			allowed: booleanConst(allowed),
			code: stringConst(code),
			permission: { type: "string" },
			...(matched === undefined
				? {}
				: {
						matched: {
							type: "object",
							additionalProperties: false,
							required: ["effect", "role", "permission"],
							properties: {
								effect: stringConst(matched),
								role: { type: "string" },
								permission: { type: "string" },
								via: ref("Ref"),
							},
						},
					}),
			trace: { type: "array", items: ref("InspectionTraceEntry") },
			traceTruncated: { type: "boolean" },
			conditionTraceTruncated: { type: "boolean" },
		},
	};
}

/** The one fixed error body `sharing.explain` sends with a given failure status. */
function inspectionError(code: string, message: string) {
	return {
		type: "object",
		additionalProperties: false,
		required: ["error"],
		properties: {
			error: {
				type: "object",
				additionalProperties: false,
				required: ["code", "message"],
				properties: {
					code: stringConst(code),
					message: stringConst(message),
				},
			},
		},
	};
}

const invitationIssued = {
	type: "object",
	additionalProperties: false,
	required: ["id", "token"],
	properties: {
		id: { type: "string" },
		token: { type: "string" },
	},
};

export const SCHEMAS = {
	...delegationSchemas,
	Ref: {
		type: "object",
		additionalProperties: false,
		required: ["type", "id"],
		properties: {
			type: opaqueId,
			id: opaqueId,
		},
	},
	DateTime: {
		type: "string",
		format: "date-time",
		description: "RFC 3339 from Date.prototype.toISOString(), e.g. 2025-01-01T00:00:00.000Z",
	},
	IdempotencyKey: {
		...opaqueId,
		description: "One key per user intent, reused when retrying that intent.",
	},
	InvitationRecipient: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["type", "subject"],
				properties: {
					type: stringConst("subject"),
					subject: ref("Ref"),
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["type", "email"],
				properties: {
					type: stringConst("email"),
					email: { type: "string", minLength: 1, maxLength: 320 },
				},
			},
		],
	},
	GrantRoleCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "subject", "role", "idempotencyKey"],
		properties: {
			kind: kind("grantRole"),
			resource: ref("Ref"),
			subject: ref("Ref"),
			role: opaqueId,
			idempotencyKey: ref("IdempotencyKey"),
			expiresAt: ref("DateTime"),
		},
	},
	ChangeRoleCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "subject", "role", "idempotencyKey"],
		properties: {
			kind: kind("changeRole"),
			resource: ref("Ref"),
			subject: ref("Ref"),
			role: opaqueId,
			idempotencyKey: ref("IdempotencyKey"),
			expiresAt: {
				description: "absent keeps, null clears",
				oneOf: [ref("DateTime"), { type: "null" }],
			},
		},
	},
	LeaveCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "idempotencyKey"],
		properties: {
			kind: kind("leave"),
			resource: ref("Ref"),
			idempotencyKey: ref("IdempotencyKey"),
		},
	},
	RevokeMemberCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "subject", "idempotencyKey"],
		properties: {
			kind: kind("revokeMember"),
			resource: ref("Ref"),
			subject: ref("Ref"),
			idempotencyKey: ref("IdempotencyKey"),
		},
	},
	TransferOwnershipCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "to", "idempotencyKey"],
		properties: {
			kind: kind("transferOwnership"),
			resource: ref("Ref"),
			to: ref("Ref"),
			idempotencyKey: ref("IdempotencyKey"),
			formerOwnerRole: opaqueId,
		},
	},
	IssueInvitationCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "recipient", "role", "expiresAt", "idempotencyKey"],
		properties: {
			kind: kind("issueInvitation"),
			resource: ref("Ref"),
			recipient: ref("InvitationRecipient"),
			role: opaqueId,
			expiresAt: ref("DateTime"),
			idempotencyKey: ref("IdempotencyKey"),
			membershipExpiresAt: ref("DateTime"),
		},
	},
	AcceptInvitationCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "token", "idempotencyKey"],
		properties: {
			kind: kind("acceptInvitation"),
			resource: ref("Ref"),
			token: { type: "string", minLength: 1, maxLength: 512 },
			idempotencyKey: ref("IdempotencyKey"),
		},
	},
	RevokeInvitationCommand: {
		type: "object",
		additionalProperties: false,
		required: ["kind", "resource", "invitationId", "idempotencyKey"],
		properties: {
			kind: kind("revokeInvitation"),
			resource: ref("Ref"),
			invitationId: opaqueId,
			idempotencyKey: ref("IdempotencyKey"),
		},
	},
	Command: {
		oneOf: [
			ref("GrantRoleCommand"),
			ref("ChangeRoleCommand"),
			ref("LeaveCommand"),
			ref("RevokeMemberCommand"),
			ref("TransferOwnershipCommand"),
			ref("IssueInvitationCommand"),
			ref("AcceptInvitationCommand"),
			ref("RevokeInvitationCommand"),
		],
		discriminator: { propertyName: "kind" },
	},
	AuthorizeRequest: {
		type: "object",
		additionalProperties: false,
		required: ["resource", "action"],
		properties: {
			resource: ref("Ref"),
			action: { type: "string" },
		},
	},
	ResourceRequest: {
		type: "object",
		additionalProperties: false,
		required: ["resource"],
		properties: {
			resource: ref("Ref"),
		},
	},
	ListAccessibleRequest: {
		type: "object",
		additionalProperties: false,
		required: ["type", "action", "limit"],
		properties: {
			type: { type: "string" },
			action: { type: "string" },
			limit,
			cursor: { type: "string" },
		},
	},
	AuditHistoryRequest: {
		type: "object",
		additionalProperties: false,
		required: ["resource", "limit"],
		properties: {
			resource: ref("Ref"),
			limit,
			cursor: { type: "string" },
		},
	},
	ExecuteRequest: {
		type: "object",
		additionalProperties: false,
		required: ["command"],
		properties: {
			command: ref("Command"),
		},
	},
	ExecuteIfUnchangedRequest: {
		type: "object",
		additionalProperties: false,
		required: ["command", "expectedSharingRevision"],
		description:
			"The command applies only while the resource's sharing revision is expectedSharingRevision, checked in the same commit as the write; otherwise the result is SHARING_REVISION_CHANGED and nothing changes. A retry whose idempotency key already committed answers ALREADY_APPLIED. A server without this operation, or whose sharing runtime does not declare conditionalExecution, answers 404 UNKNOWN_OPERATION and applies nothing.",
		properties: {
			command: ref("Command"),
			expectedSharingRevision: {
				...opaqueId,
				description:
					"The sharingRevision the caller last read, from describeAccess or permissions.",
			},
		},
	},
	ExplainRequest: {
		type: "object",
		additionalProperties: false,
		required: ["resource", "action"],
		properties: {
			resource: ref("Ref"),
			action: { type: "string" },
			subject: ref("Ref"),
			field: { type: "string" },
		},
	},
	Denied: {
		type: "object",
		additionalProperties: false,
		required: ["ok", "code"],
		properties: {
			ok: booleanConst(false),
			code: stringConst("NOT_FOUND_OR_DENIED"),
		},
	},
	AuthorizeResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["allowed", "code"],
				properties: {
					allowed: booleanConst(true),
					code: stringConst("ALLOWED"),
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["allowed", "code"],
				properties: {
					allowed: booleanConst(false),
					code: { type: "string", enum: ["NOT_FOUND_OR_DENIED", "FORBIDDEN"] },
				},
			},
		],
	},
	PermissionsResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "permissions"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("EVALUATED"),
					permissions: {
						type: "object",
						additionalProperties: false,
						required: ["resource", "sharingRevision", "allowed", "decisions"],
						properties: {
							resource: ref("Ref"),
							sharingRevision: { type: "string" },
							allowed: {
								type: "object",
								additionalProperties: { type: "boolean" },
							},
							decisions: {
								type: "object",
								additionalProperties: {
									type: "object",
									additionalProperties: false,
									required: ["allowed"],
									properties: {
										allowed: { type: "boolean" },
									},
								},
							},
						},
					},
				},
			},
			ref("Denied"),
		],
	},
	Ownership: {
		type: "object",
		additionalProperties: false,
		required: ["subject", "createdAt", "createdBy"],
		properties: {
			subject: ref("Ref"),
			createdAt: ref("DateTime"),
			createdBy: ref("Ref"),
		},
	},
	AccessMember: {
		type: "object",
		additionalProperties: false,
		required: ["subject", "role", "createdAt", "createdBy"],
		properties: {
			subject: ref("Ref"),
			role: opaqueId,
			createdAt: ref("DateTime"),
			createdBy: ref("Ref"),
			expiresAt: ref("DateTime"),
		},
	},
	PendingInvitation: {
		type: "object",
		additionalProperties: false,
		required: ["id", "recipient", "role", "expiresAt", "createdAt", "createdBy"],
		properties: {
			id: opaqueId,
			recipient: ref("InvitationRecipient"),
			role: opaqueId,
			expiresAt: ref("DateTime"),
			membershipExpiresAt: ref("DateTime"),
			createdAt: ref("DateTime"),
			createdBy: ref("Ref"),
		},
	},
	// The direct rows of `sharing.describeAccessDetails` only: like `AccessMember` and
	// `PendingInvitation`, plus the literal `roleUnavailable: true` a row whose role the current
	// policy no longer offers may carry. The two older describe operations keep their original
	// closed schemas above and never carry the flag.
	DetailedAccessMember: {
		type: "object",
		additionalProperties: false,
		required: ["subject", "role", "createdAt", "createdBy"],
		properties: {
			subject: ref("Ref"),
			role: opaqueId,
			roleUnavailable: booleanConst(true),
			createdAt: ref("DateTime"),
			createdBy: ref("Ref"),
			expiresAt: ref("DateTime"),
		},
	},
	DetailedPendingInvitation: {
		type: "object",
		additionalProperties: false,
		required: ["id", "recipient", "role", "expiresAt", "createdAt", "createdBy"],
		properties: {
			id: opaqueId,
			recipient: ref("InvitationRecipient"),
			role: opaqueId,
			roleUnavailable: booleanConst(true),
			expiresAt: ref("DateTime"),
			membershipExpiresAt: ref("DateTime"),
			createdAt: ref("DateTime"),
			createdBy: ref("Ref"),
		},
	},
	DescribeAccessResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "access"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("DESCRIBED"),
					access: {
						type: "object",
						additionalProperties: false,
						required: ["resource", "sharingRevision", "owner", "members"],
						properties: {
							resource: ref("Ref"),
							sharingRevision: { type: "string" },
							owner: ref("Ownership"),
							members: { type: "array", items: ref("AccessMember") },
							invitations: { type: "array", items: ref("PendingInvitation") },
						},
					},
				},
			},
			ref("Denied"),
		],
	},
	DescribeInheritedAccessResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "access"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("DESCRIBED"),
					access: {
						type: "object",
						additionalProperties: false,
						required: ["direct", "inherited"],
						properties: {
							direct: {
								type: "object",
								additionalProperties: false,
								required: ["resource", "sharingRevision", "owner", "members"],
								properties: {
									resource: ref("Ref"),
									sharingRevision: { type: "string" },
									owner: ref("Ownership"),
									members: { type: "array", items: ref("AccessMember") },
									invitations: { type: "array", items: ref("PendingInvitation") },
								},
							},
							inherited: {
								type: "array",
								maxItems: MAX_DESCRIBED_INHERITED_ROWS,
								items: {
									type: "object",
									additionalProperties: false,
									required: ["from", "depth", "subject", "role"],
									properties: {
										from: ref("Ref"),
										depth: { type: "integer", minimum: 1, maximum: 16 },
										subject: ref("Ref"),
										role: opaqueId,
										roleUnavailable: booleanConst(true),
										expiresAt: ref("DateTime"),
									},
								},
							},
						},
					},
				},
			},
			ref("Denied"),
		],
	},
	DescribeAccessDetailsResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "access"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("DESCRIBED"),
					access: {
						type: "object",
						additionalProperties: false,
						required: ["direct", "inherited"],
						properties: {
							direct: {
								type: "object",
								additionalProperties: false,
								required: ["resource", "sharingRevision", "owner", "members"],
								properties: {
									resource: ref("Ref"),
									sharingRevision: { type: "string" },
									owner: ref("Ownership"),
									members: { type: "array", items: ref("DetailedAccessMember") },
									invitations: { type: "array", items: ref("DetailedPendingInvitation") },
								},
							},
							inherited: {
								type: "array",
								maxItems: MAX_DESCRIBED_INHERITED_ROWS,
								items: {
									type: "object",
									additionalProperties: false,
									required: ["from", "depth", "subject", "role"],
									properties: {
										from: ref("Ref"),
										depth: { type: "integer", minimum: 1, maximum: 16 },
										subject: ref("Ref"),
										role: opaqueId,
										roleUnavailable: booleanConst(true),
										expiresAt: ref("DateTime"),
									},
								},
							},
						},
					},
				},
			},
			ref("Denied"),
		],
	},
	ListAccessibleResult: {
		type: "object",
		additionalProperties: false,
		required: ["resources", "exhausted"],
		properties: {
			resources: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					required: ["resource"],
					properties: {
						resource: ref("Ref"),
					},
				},
			},
			nextCursor: { type: "string" },
			exhausted: { type: "boolean" },
		},
	},
	AuditEvent: {
		type: "object",
		additionalProperties: false,
		required: ["id", "tenantId", "resourceType", "resourceId", "actor", "action", "occurredAt"],
		properties: {
			id: { type: "string" },
			tenantId: { type: "string" },
			resourceType: { type: "string" },
			resourceId: { type: "string" },
			actor: ref("Ref"),
			action: { type: "string", enum: auditActions },
			subject: ref("Ref"),
			invitationId: { type: "string" },
			fromTenantId: { type: "string" },
			toTenantId: { type: "string" },
			occurredAt: ref("DateTime"),
		},
	},
	AuditHistoryResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "page"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("LISTED"),
					page: {
						type: "object",
						additionalProperties: false,
						required: ["resource", "events", "exhausted"],
						properties: {
							resource: ref("Ref"),
							events: { type: "array", items: ref("AuditEvent") },
							nextCursor: { type: "string" },
							exhausted: { type: "boolean" },
						},
					},
				},
			},
			ref("Denied"),
		],
	},
	ExecuteResult: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "sharingRevision"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("APPLIED"),
					sharingRevision: { type: "string" },
					invitation: invitationIssued,
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code", "sharingRevision"],
				properties: {
					ok: booleanConst(true),
					code: stringConst("ALREADY_APPLIED"),
					sharingRevision: { type: "string" },
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["ok", "code"],
				properties: {
					ok: booleanConst(false),
					code: { type: "string", enum: failureCodes },
				},
			},
		],
	},
	ExplainResult: {
		type: "object",
		additionalProperties: false,
		required: ["ok", "code", "explanation"],
		properties: {
			ok: booleanConst(true),
			code: stringConst("EXPLAINED"),
			explanation: ref("InspectionEnvelope"),
		},
	},
	InspectionEnvelope: {
		type: "object",
		additionalProperties: false,
		required: [
			"schema",
			"version",
			"inspectionId",
			"mode",
			"evaluatedAt",
			"resource",
			"target",
			"action",
			"sharingRevision",
			"policyDigest",
			"redactionVersion",
			"capture",
			"decision",
		],
		properties: {
			schema: stringConst("rolebook-inspection"),
			version: { type: "integer", const: 1 },
			inspectionId: { type: "string", minLength: 32, maxLength: 32 },
			mode: stringConst("current-state"),
			evaluatedAt: { type: "integer", minimum: 0, maximum: maxSafeInteger },
			resource: ref("Ref"),
			target: ref("Ref"),
			action: { type: "string" },
			field: { type: "string", minLength: 1, maxLength: 512 },
			sharingRevision: { type: "string" },
			policyVersion: { type: "string" },
			policyDigest: { type: "string", minLength: 64, maxLength: 64 },
			redactionVersion: { type: "integer", const: 1 },
			capture: {
				type: "object",
				additionalProperties: false,
				required: ["consistency"],
				properties: {
					consistency: stringConst("captured-inputs"),
				},
			},
			decision: ref("InspectionDecision"),
		},
	},
	InspectionDecision: {
		oneOf: [
			inspectionDecision(true, "ALLOWED", "allow"),
			inspectionDecision(false, "EXPLICIT_DENY", "deny"),
			inspectionDecision(false, "NOT_GRANTED", undefined),
		],
	},
	InspectionTraceEntry: {
		type: "object",
		additionalProperties: false,
		required: ["outcome", "effect", "role", "permission", "details"],
		properties: {
			outcome: { type: "string", enum: ["matched", "not_matched"] },
			effect: { type: "string", enum: ["allow", "deny"] },
			role: { type: "string" },
			permission: { type: "string" },
			via: ref("Ref"),
			details: {
				type: "object",
				additionalProperties: false,
				required: ["ruleId", "reasonCode", "condition"],
				properties: {
					ruleId: { type: "string" },
					reasonCode: { type: "string", enum: ruleTraceReasonCodes },
					condition: ref("InspectionRuleCondition"),
				},
			},
		},
	},
	InspectionRuleCondition: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["status"],
				properties: {
					status: stringConst("absent"),
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["status", "reasonCode"],
				properties: {
					status: stringConst("not_evaluated"),
					reasonCode: { type: "string", enum: ["PERMISSION_MISMATCH", "FIELD_MISMATCH"] },
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: ["status", "result", "truncated"],
				properties: {
					status: stringConst("evaluated"),
					result: ref("InspectionConditionResult"),
					tree: ref("InspectionConditionNode"),
					truncated: { type: "boolean" },
				},
			},
		],
	},
	InspectionConditionResult: {
		oneOf: [{ type: "boolean" }, stringConst("unknown")],
	},
	InspectionConditionNode: {
		oneOf: [
			{
				type: "object",
				additionalProperties: false,
				required: ["kind", "path", "operator", "fact", "result", "reasonCode"],
				properties: {
					kind: stringConst("leaf"),
					path: { type: "string" },
					operator: { type: "string", enum: leafOperators },
					fact: { type: "string" },
					operandFact: { type: "string" },
					operandEvaluated: { type: "boolean" },
					result: ref("InspectionConditionResult"),
					reasonCode: { type: "string", enum: conditionTraceReasonCodes },
				},
			},
			{
				type: "object",
				additionalProperties: false,
				required: [
					"kind",
					"path",
					"operator",
					"result",
					"children",
					"skippedChildren",
					"childrenTruncated",
				],
				properties: {
					kind: stringConst("logical"),
					path: { type: "string" },
					operator: { type: "string", enum: ["all", "any", "none", "not"] },
					result: ref("InspectionConditionResult"),
					children: { type: "array", items: ref("InspectionConditionNode") },
					skippedChildren: { type: "integer", minimum: 0, maximum: maxSafeInteger },
					childrenTruncated: { type: "boolean" },
				},
			},
		],
	},
	Error: {
		type: "object",
		additionalProperties: false,
		required: ["error"],
		properties: {
			// Exactly one shape: an ordinary error (any code but the two unavailabilities, never a
			// reason), a listing unavailability, or a tenant-level hierarchy unavailability; each
			// unavailability always carries its own allowlisted reason.
			error: {
				oneOf: [
					{
						type: "object",
						additionalProperties: false,
						required: ["code", "message"],
						properties: {
							code: {
								type: "string",
								enum: WIRE_ERROR_CODES.filter(
									(code) =>
										code !== "ACCESS_LISTING_UNAVAILABLE" && code !== "HIERARCHY_UNAVAILABLE",
								),
							},
							message: { type: "string" },
							issues: {
								type: "array",
								items: {
									type: "object",
									additionalProperties: false,
									required: ["path", "message"],
									properties: {
										path: { type: "string" },
										message: { type: "string" },
									},
								},
							},
						},
					},
					{
						type: "object",
						additionalProperties: false,
						required: ["code", "message", "reason"],
						properties: {
							code: { type: "string", const: "ACCESS_LISTING_UNAVAILABLE" },
							message: { type: "string" },
							reason: { type: "string", enum: WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS },
						},
					},
					{
						type: "object",
						additionalProperties: false,
						required: ["code", "message", "reason"],
						properties: {
							code: { type: "string", const: "HIERARCHY_UNAVAILABLE" },
							message: { type: "string" },
							reason: { type: "string", enum: WIRE_HIERARCHY_UNAVAILABLE_REASONS },
						},
					},
				],
			},
		},
	},
	ExplainInvalidRequest: inspectionError("INVALID_REQUEST", "Invalid request"),
	ExplainNotFoundOrDenied: inspectionError("NOT_FOUND_OR_DENIED", "Not found or denied"),
	ExplainRateLimited: inspectionError("RATE_LIMITED", "Rate limited"),
	ExplainUnavailable: inspectionError("INSPECTION_UNAVAILABLE", "Inspection unavailable"),
} as const;
