package rolebook

import (
	"context"
	"encoding/json"
)

type Profile string

const (
	ProfileCheck           Profile = "check"
	ProfileProtectedUpdate Profile = "protected.update"
	ProfileManagedUpdate   Profile = "managed.update"
	ProfileManagedUpdates  Profile = "managed.updates"
	ProfileManagedDelete   Profile = "managed.delete"
	ProfileManagedMove     Profile = "managed.move"
)

type AnchorScope string

const (
	AnchorScopeSelf        AnchorScope = "self"
	AnchorScopeDescendants AnchorScope = "descendants"
)

type GrantMode string

const (
	GrantModeCheck GrantMode = "check"
	GrantModeWrite GrantMode = "write"
)

type WitnessVersion string

const (
	WitnessVersionRolebookDelegationWitnessV1 WitnessVersion = "rolebook/delegation-witness/v1"
)

type GrantStatus string

const (
	GrantStatusActive    GrantStatus = "active"
	GrantStatusScheduled GrantStatus = "scheduled"
	GrantStatusExpired   GrantStatus = "expired"
	GrantStatusRevoked   GrantStatus = "revoked"
)

type GrantRole string

const (
	GrantRoleRepresentedSubject GrantRole = "representedSubject"
	GrantRoleIssuer             GrantRole = "issuer"
)

type DelegatedCheckCode string

const (
	DelegatedAllowed     DelegatedCheckCode = "ALLOWED"
	DelegatedRefused     DelegatedCheckCode = "REFUSED"
	DelegatedUnavailable DelegatedCheckCode = "UNAVAILABLE"
)

type GrantWriteCode string

const (
	GrantApplied        GrantWriteCode = "APPLIED"
	GrantAlreadyApplied GrantWriteCode = "ALREADY_APPLIED"
	GrantConflict       GrantWriteCode = "CONFLICT"
	GrantRefused        GrantWriteCode = "REFUSED"
	GrantInvalidRequest GrantWriteCode = "INVALID_REQUEST"
	GrantUnavailable    GrantWriteCode = "UNAVAILABLE"
)

type AttemptStatus string

const (
	AttemptReceipt     AttemptStatus = "receipt"
	AttemptVoid        AttemptStatus = "void"
	AttemptConflict    AttemptStatus = "conflict"
	AttemptUnknown     AttemptStatus = "unknown"
	AttemptUnavailable AttemptStatus = "unavailable"
)

type GrantSelector struct {
	GrantID            string `json:"grantId"`
	RepresentedSubject Ref    `json:"representedSubject"`
	Audience           string `json:"audience"`
}

type GrantFields struct {
	ResourceWide bool     `json:"resourceWide"`
	Exact        []string `json:"exact,omitempty"`
}

// MarshalJSON preserves an explicitly empty field set and omits an unspecified one.
func (fields GrantFields) MarshalJSON() ([]byte, error) {
	var exact *[]string
	if fields.Exact != nil {
		exact = &fields.Exact
	}
	return json.Marshal(struct {
		ResourceWide bool      `json:"resourceWide"`
		Exact        *[]string `json:"exact,omitempty"`
	}{fields.ResourceWide, exact})
}

type GrantOperation struct {
	Profile    Profile     `json:"profile"`
	Permission string      `json:"permission"`
	Fields     GrantFields `json:"fields"`
}

type GrantAnchor struct {
	Resource      Ref         `json:"resource"`
	IncarnationID string      `json:"incarnationId"`
	AppliesTo     AnchorScope `json:"appliesTo"`
}

type GrantBounds struct {
	Operations []GrantOperation `json:"operations"`
	Modes      []GrantMode      `json:"modes"`
	Anchors    []GrantAnchor    `json:"anchors"`
	NotBefore  int64            `json:"notBefore"`
	ExpiresAt  int64            `json:"expiresAt"`
}

type GrantChainEntry struct {
	ID          string `json:"id"`
	Incarnation string `json:"incarnation"`
	Revision    int64  `json:"revision"`
	ExpiresAt   int64  `json:"expiresAt"`
}

type GrantWitness struct {
	Schema         WitnessVersion    `json:"schema"`
	Chain          []GrantChainEntry `json:"chain"`
	ChainExpiresAt int64             `json:"chainExpiresAt"`
}

type GrantSummary struct {
	ID                 string      `json:"id"`
	RepresentedSubject Ref         `json:"representedSubject"`
	Issuer             Ref         `json:"issuer"`
	Delegate           Ref         `json:"delegate"`
	Revision           int64       `json:"revision"`
	ExpiresAt          int64       `json:"expiresAt"`
	Status             GrantStatus `json:"status"`
}

type DelegatedCheckRequest struct {
	Dispatch   GrantSelector `json:"dispatch"`
	Permission string        `json:"permission"`
	Resource   Ref           `json:"resource"`
	Field      *string       `json:"field,omitempty"`
}

type DelegatedIssueRootRequest struct {
	Delegate       Ref         `json:"delegate"`
	Audience       string      `json:"audience"`
	Bounds         GrantBounds `json:"bounds"`
	MaxOnwardHops  int64       `json:"maxOnwardHops"`
	IdempotencyKey string      `json:"idempotencyKey"`
}

type DelegatedIssueChildRequest struct {
	ParentGrantID  string      `json:"parentGrantId"`
	Delegate       Ref         `json:"delegate"`
	Bounds         GrantBounds `json:"bounds"`
	IdempotencyKey string      `json:"idempotencyKey"`
}

type DelegatedNarrowRequest struct {
	GrantID          string       `json:"grantId"`
	ExpectedRevision int64        `json:"expectedRevision"`
	Bounds           *GrantBounds `json:"bounds,omitempty"`
	MaxOnwardHops    *int64       `json:"maxOnwardHops,omitempty"`
}

type DelegatedRevokeRequest struct {
	GrantID string `json:"grantId"`
}

type DelegatedListGrantsRequest struct {
	Role           GrantRole `json:"role"`
	Limit          int64     `json:"limit"`
	IncludeRevoked *bool     `json:"includeRevoked,omitempty"`
	IncludeExpired *bool     `json:"includeExpired,omitempty"`
	Cursor         *string   `json:"cursor,omitempty"`
}

type DelegatedResolveOutcomeRequest struct {
	AttemptHandle string          `json:"attemptHandle"`
	Intent        json.RawMessage `json:"intent"`
}

type DelegatedCheckResult struct {
	Code    DelegatedCheckCode `json:"code"`
	Witness *GrantWitness      `json:"witness"`
}
type GrantWriteResult struct {
	OK      bool           `json:"ok"`
	Code    GrantWriteCode `json:"code"`
	GrantID string         `json:"grantId"`
}
type GrantListResult struct {
	OK         bool           `json:"ok"`
	Code       GrantWriteCode `json:"code"`
	Grants     []GrantSummary `json:"grants"`
	NextCursor string         `json:"nextCursor"`
}
type AttemptResult struct {
	Status  AttemptStatus   `json:"status"`
	Receipt json.RawMessage `json:"receipt"`
}

func (c *Client) DelegatedCheck(ctx context.Context, request DelegatedCheckRequest) (DelegatedCheckResult, error) {
	var out DelegatedCheckResult
	err := c.call(ctx, "sharing.delegated.check", request, &out)
	return out, err
}
func (c *Client) DelegatedIssueRoot(ctx context.Context, request DelegatedIssueRootRequest) (GrantWriteResult, error) {
	var out GrantWriteResult
	err := c.call(ctx, "sharing.delegated.issueRoot", request, &out)
	return out, err
}
func (c *Client) DelegatedIssueChild(ctx context.Context, request DelegatedIssueChildRequest) (GrantWriteResult, error) {
	var out GrantWriteResult
	err := c.call(ctx, "sharing.delegated.issueChild", request, &out)
	return out, err
}
func (c *Client) DelegatedNarrow(ctx context.Context, request DelegatedNarrowRequest) (GrantWriteResult, error) {
	var out GrantWriteResult
	err := c.call(ctx, "sharing.delegated.narrow", request, &out)
	return out, err
}
func (c *Client) DelegatedRevoke(ctx context.Context, request DelegatedRevokeRequest) (GrantWriteResult, error) {
	var out GrantWriteResult
	err := c.call(ctx, "sharing.delegated.revoke", request, &out)
	return out, err
}
func (c *Client) DelegatedListGrants(ctx context.Context, request DelegatedListGrantsRequest) (GrantListResult, error) {
	var out GrantListResult
	err := c.call(ctx, "sharing.delegated.listGrants", request, &out)
	return out, err
}
func (c *Client) DelegatedResolveOutcome(ctx context.Context, request DelegatedResolveOutcomeRequest) (AttemptResult, error) {
	var out AttemptResult
	err := c.call(ctx, "sharing.delegated.resolveOutcome", request, &out)
	return out, err
}
