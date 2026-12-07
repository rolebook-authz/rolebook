from typing import Any, List, Literal, TypedDict, Union

from .types import ResourceRef

Profile = Literal[
    "check",
    "protected.update",
    "managed.update",
    "managed.updates",
    "managed.delete",
    "managed.move",
]
AnchorScope = Literal["self", "descendants"]
GrantMode = Literal["check", "write"]
WitnessVersion = Literal["rolebook/delegation-witness/v1"]
GrantStatus = Literal["active", "scheduled", "expired", "revoked"]
GrantRole = Literal["representedSubject", "issuer"]
Allowed = Literal["ALLOWED"]
CheckFailure = Literal["REFUSED", "UNAVAILABLE"]
GrantSuccess = Literal["APPLIED", "ALREADY_APPLIED"]
GrantFailure = Literal["REFUSED", "UNAVAILABLE", "INVALID_REQUEST", "CONFLICT"]
ReceiptStatus = Literal["receipt"]
OtherOutcome = Literal["void", "conflict", "unknown", "unavailable"]


class GrantSelector(TypedDict):
    grantId: str
    representedSubject: ResourceRef
    audience: str


class _GrantFieldsRequired(TypedDict):
    resourceWide: bool


class GrantFields(_GrantFieldsRequired, total=False):
    exact: List[str]


class GrantOperation(TypedDict):
    profile: Profile
    permission: str
    fields: GrantFields


class GrantAnchor(TypedDict):
    resource: ResourceRef
    incarnationId: str
    appliesTo: AnchorScope


class GrantBounds(TypedDict):
    operations: List[GrantOperation]
    modes: List[GrantMode]
    anchors: List[GrantAnchor]
    notBefore: int
    expiresAt: int


class GrantChainEntry(TypedDict):
    id: str
    incarnation: str
    revision: int
    expiresAt: int


class GrantWitness(TypedDict):
    schema: WitnessVersion
    chain: List[GrantChainEntry]
    chainExpiresAt: int


class GrantSummary(TypedDict):
    id: str
    representedSubject: ResourceRef
    issuer: ResourceRef
    delegate: ResourceRef
    revision: int
    expiresAt: int
    status: GrantStatus


class _DelegatedCheckRequestRequired(TypedDict):
    dispatch: GrantSelector
    permission: str
    resource: ResourceRef


class DelegatedCheckRequest(_DelegatedCheckRequestRequired, total=False):
    field: str


class DelegatedIssueRootRequest(TypedDict):
    delegate: ResourceRef
    audience: str
    bounds: GrantBounds
    maxOnwardHops: int
    idempotencyKey: str


class DelegatedIssueChildRequest(TypedDict):
    parentGrantId: str
    delegate: ResourceRef
    bounds: GrantBounds
    idempotencyKey: str


class _DelegatedNarrowRequestRequired(TypedDict):
    grantId: str
    expectedRevision: int


class DelegatedNarrowRequest(_DelegatedNarrowRequestRequired, total=False):
    bounds: GrantBounds
    maxOnwardHops: int


class DelegatedRevokeRequest(TypedDict):
    grantId: str


class _DelegatedListGrantsRequestRequired(TypedDict):
    role: GrantRole
    limit: int


class DelegatedListGrantsRequest(_DelegatedListGrantsRequestRequired, total=False):
    includeRevoked: bool
    includeExpired: bool
    cursor: str


class DelegatedResolveOutcomeRequest(TypedDict):
    attemptHandle: str
    intent: Any


class _DelegatedAllowedRequired(TypedDict):
    code: Allowed


class DelegatedAllowed(_DelegatedAllowedRequired, total=False):
    witness: GrantWitness


class DelegatedDenied(TypedDict):
    code: CheckFailure


class GrantApplied(TypedDict):
    ok: Literal[True]
    code: GrantSuccess
    grantId: str


class GrantRejected(TypedDict):
    ok: Literal[False]
    code: GrantFailure


class _GrantPageRequired(TypedDict):
    ok: Literal[True]
    grants: List[GrantSummary]


class GrantPage(_GrantPageRequired, total=False):
    nextCursor: str


class AttemptReceipt(TypedDict):
    status: ReceiptStatus
    receipt: Any


class AttemptOutcome(TypedDict):
    status: OtherOutcome


DelegatedCheckResult = Union[DelegatedAllowed, DelegatedDenied]
GrantWriteResult = Union[GrantApplied, GrantRejected]
GrantListResult = Union[GrantPage, GrantRejected]
AttemptResult = Union[AttemptReceipt, AttemptOutcome]
