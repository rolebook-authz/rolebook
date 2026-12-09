"""Typed wire results. Timestamps stay RFC 3339 strings, keys match the HTTP API."""

from typing import Any, Dict, List, Literal, TypedDict, Union


class ResourceRef(TypedDict):
    type: str
    id: str


class SubjectRecipient(TypedDict):
    type: Literal["subject"]
    subject: ResourceRef


class EmailRecipient(TypedDict):
    type: Literal["email"]
    email: str


InvitationRecipient = Union[SubjectRecipient, EmailRecipient]


class AuthorizationDecision(TypedDict):
    allowed: bool
    code: Literal["ALLOWED", "NOT_FOUND_OR_DENIED", "FORBIDDEN"]


class Decision(TypedDict):
    allowed: bool


class ResourcePermissions(TypedDict):
    resource: ResourceRef
    sharingRevision: str
    allowed: Dict[str, bool]
    decisions: Dict[str, Decision]


class Denied(TypedDict):
    ok: Literal[False]
    code: Literal["NOT_FOUND_OR_DENIED"]


class Evaluated(TypedDict):
    ok: Literal[True]
    code: Literal["EVALUATED"]
    permissions: ResourcePermissions


PermissionsResult = Union[Evaluated, Denied]


class Ownership(TypedDict):
    subject: ResourceRef
    createdAt: str
    createdBy: ResourceRef


class _MemberRequired(Ownership):
    role: str


class AccessMember(_MemberRequired, total=False):
    expiresAt: str


# Pending invitations have recipient rather than subject.
class _PendingRequired(TypedDict):
    id: str
    recipient: InvitationRecipient
    role: str
    expiresAt: str
    createdAt: str
    createdBy: ResourceRef


class PendingInvitation(_PendingRequired, total=False):
    membershipExpiresAt: str


class _AccessRequired(TypedDict):
    resource: ResourceRef
    sharingRevision: str
    owner: Ownership
    members: List[AccessMember]


class AccessDescription(_AccessRequired, total=False):
    invitations: List[PendingInvitation]


class Described(TypedDict):
    ok: Literal[True]
    code: Literal["DESCRIBED"]
    access: AccessDescription


DescribeAccessResult = Union[Described, Denied]


# Only `describe_access_details` carries `roleUnavailable`: present only as literal True.
class DetailedAccessMember(_MemberRequired, total=False):
    roleUnavailable: Literal[True]
    expiresAt: str


class DetailedPendingInvitation(_PendingRequired, total=False):
    roleUnavailable: Literal[True]
    membershipExpiresAt: str


class _DetailedAccessRequired(TypedDict):
    resource: ResourceRef
    sharingRevision: str
    owner: Ownership
    members: List[DetailedAccessMember]


class DetailedAccessDescription(_DetailedAccessRequired, total=False):
    invitations: List[DetailedPendingInvitation]


# The wire key is `from`, a Python keyword, so the row uses the functional syntax.
_InheritedMemberRequired = TypedDict(
    "_InheritedMemberRequired",
    {
        "from": ResourceRef,
        "depth": int,
        "subject": ResourceRef,
        "role": str,
    },
)


class InheritedAccessMember(_InheritedMemberRequired, total=False):
    roleUnavailable: Literal[True]
    expiresAt: str


class DetailedAccess(TypedDict):
    direct: DetailedAccessDescription
    inherited: List[InheritedAccessMember]


class DescribedDetails(TypedDict):
    ok: Literal[True]
    code: Literal["DESCRIBED"]
    access: DetailedAccess


DescribeAccessDetailsResult = Union[DescribedDetails, Denied]


class AccessibleResource(TypedDict):
    resource: ResourceRef


class _AccessibleRequired(TypedDict):
    resources: List[AccessibleResource]
    exhausted: bool


class AccessiblePage(_AccessibleRequired, total=False):
    nextCursor: str


class _AuditRequired(TypedDict):
    id: str
    tenantId: str
    resourceType: str
    resourceId: str
    actor: ResourceRef
    action: str
    occurredAt: str


class AuditEvent(_AuditRequired, total=False):
    subject: ResourceRef
    invitationId: str
    fromTenantId: str
    toTenantId: str


class _AuditPageRequired(TypedDict):
    resource: ResourceRef
    events: List[AuditEvent]
    exhausted: bool


class AuditPage(_AuditPageRequired, total=False):
    nextCursor: str


class Listed(TypedDict):
    ok: Literal[True]
    code: Literal["LISTED"]
    page: AuditPage


AuditHistoryResult = Union[Listed, Denied]


class IssuedInvitation(TypedDict):
    id: str
    token: str


class _AppliedRequired(TypedDict):
    ok: Literal[True]
    code: Literal["APPLIED"]
    sharingRevision: str


class Applied(_AppliedRequired, total=False):
    invitation: IssuedInvitation


class AlreadyApplied(TypedDict):
    ok: Literal[True]
    code: Literal["ALREADY_APPLIED"]
    sharingRevision: str


class MutationDenied(TypedDict):
    ok: Literal[False]
    code: Literal[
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
        "SHARING_REVISION_CHANGED",
        "POLICY_GENERATION_CHANGED",
        "TENANT_ROLES_CHANGED",
        "POLICY_UNAVAILABLE",
        "GOVERNANCE_REQUIRED",
        "HIERARCHY_UNAVAILABLE",
        "DELEGATION_UNAVAILABLE",
        "INHERITED_SCOPE_UNSUPPORTED",
    ]


MutationResult = Union[Applied, AlreadyApplied, MutationDenied]


class _MatchedRequired(TypedDict):
    effect: Literal["allow", "deny"]
    role: str
    permission: str


class MatchedRule(_MatchedRequired, total=False):
    via: ResourceRef


class TraceDetails(TypedDict):
    ruleId: str
    reasonCode: Literal[
        "PERMISSION_MISMATCH",
        "FIELD_MISMATCH",
        "CONDITION_FALSE",
        "CONDITION_UNKNOWN_ALLOW",
        "CONDITION_UNKNOWN_DENY",
        "MATCHED",
    ]
    # Core's structured condition record, unchanged: status, and result, tree and truncated.
    condition: Dict[str, Any]


class _TraceEntryRequired(TypedDict):
    outcome: Literal["matched", "not_matched"]
    effect: Literal["allow", "deny"]
    role: str
    permission: str
    details: TraceDetails


class InspectionTraceEntry(_TraceEntryRequired, total=False):
    via: ResourceRef


class _DecisionRequired(TypedDict):
    allowed: bool
    code: Literal["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]
    permission: str
    trace: List[InspectionTraceEntry]
    traceTruncated: bool
    conditionTraceTruncated: bool


class InspectionDecision(_DecisionRequired, total=False):
    matched: MatchedRule


class InspectionCapture(TypedDict):
    consistency: Literal["captured-inputs"]


_EnvelopeRequired = TypedDict(
    "_EnvelopeRequired",
    {
        "schema": Literal["rolebook-inspection"],
        "version": Literal[1],
        "inspectionId": str,
        "mode": Literal["current-state"],
        "evaluatedAt": int,
        "resource": ResourceRef,
        "target": ResourceRef,
        "action": str,
        "sharingRevision": str,
        "policyDigest": str,
        "redactionVersion": Literal[1],
        "capture": InspectionCapture,
        "decision": InspectionDecision,
    },
)


class InspectionEnvelope(_EnvelopeRequired, total=False):
    field: str
    policyVersion: str


class Explained(TypedDict):
    ok: Literal[True]
    code: Literal["EXPLAINED"]
    explanation: InspectionEnvelope


class InspectionRefused(TypedDict):
    ok: Literal[False]
    code: Literal[
        "INVALID_REQUEST", "NOT_FOUND_OR_DENIED", "RATE_LIMITED", "INSPECTION_UNAVAILABLE"
    ]


# What explain() returns: the explanation, or one of the four fixed failures the server sends with
# HTTP 400, 404, 429 and 503. Every other response raises the usual exception.
HttpInspectionResult = Union[Explained, InspectionRefused]
