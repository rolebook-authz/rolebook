// Package rolebook is a typed client for the Rolebook Sharing HTTP API.
package rolebook

import (
	"bytes"
	"encoding/json"
	"fmt"
	"time"
)

type Ref struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}
type Decision struct {
	Allowed bool   `json:"allowed"`
	Code    string `json:"code"`
}
type FieldDecision struct {
	Allowed bool `json:"allowed"`
}
type ResourcePermissions struct {
	Resource        Ref                      `json:"resource"`
	SharingRevision string                   `json:"sharingRevision"`
	Allowed         map[string]bool          `json:"allowed"`
	Decisions       map[string]FieldDecision `json:"decisions"`
}
type PermissionsResult struct {
	OK          bool                 `json:"ok"`
	Code        string               `json:"code"`
	Permissions *ResourcePermissions `json:"permissions,omitempty"`
}
type Ownership struct {
	Subject   Ref       `json:"subject"`
	CreatedAt time.Time `json:"createdAt"`
	CreatedBy Ref       `json:"createdBy"`
}
type Member struct {
	Subject   Ref        `json:"subject"`
	Role      string     `json:"role"`
	CreatedAt time.Time  `json:"createdAt"`
	CreatedBy Ref        `json:"createdBy"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
}
type Recipient struct {
	Type    string `json:"type"`
	Subject *Ref   `json:"subject,omitempty"`
	Email   string `json:"email,omitempty"`
}

func SubjectRecipient(subject Ref) Recipient { return Recipient{Type: "subject", Subject: &subject} }
func EmailRecipient(email string) Recipient  { return Recipient{Type: "email", Email: email} }

type PendingInvitation struct {
	ID                  string     `json:"id"`
	Recipient           Recipient  `json:"recipient"`
	Role                string     `json:"role"`
	ExpiresAt           time.Time  `json:"expiresAt"`
	MembershipExpiresAt *time.Time `json:"membershipExpiresAt,omitempty"`
	CreatedAt           time.Time  `json:"createdAt"`
	CreatedBy           Ref        `json:"createdBy"`
}
type AccessDescription struct {
	Resource        Ref                 `json:"resource"`
	SharingRevision string              `json:"sharingRevision"`
	Owner           Ownership           `json:"owner"`
	Members         []Member            `json:"members"`
	Invitations     []PendingInvitation `json:"invitations,omitempty"`
}
type AccessResult struct {
	OK     bool               `json:"ok"`
	Code   string             `json:"code"`
	Access *AccessDescription `json:"access,omitempty"`
}

// DetailedMember is one direct member of DescribeAccessDetails. RoleUnavailable is set only
// when the stored role is no longer offered; it is absent otherwise.
type DetailedMember struct {
	Subject         Ref        `json:"subject"`
	Role            string     `json:"role"`
	RoleUnavailable bool       `json:"roleUnavailable,omitempty"`
	CreatedAt       time.Time  `json:"createdAt"`
	CreatedBy       Ref        `json:"createdBy"`
	ExpiresAt       *time.Time `json:"expiresAt,omitempty"`
}

// DetailedPendingInvitation is one pending invitation of DescribeAccessDetails.
type DetailedPendingInvitation struct {
	ID                  string     `json:"id"`
	Recipient           Recipient  `json:"recipient"`
	Role                string     `json:"role"`
	RoleUnavailable     bool       `json:"roleUnavailable,omitempty"`
	ExpiresAt           time.Time  `json:"expiresAt"`
	MembershipExpiresAt *time.Time `json:"membershipExpiresAt,omitempty"`
	CreatedAt           time.Time  `json:"createdAt"`
	CreatedBy           Ref        `json:"createdBy"`
}
type DetailedAccessDescription struct {
	Resource        Ref                         `json:"resource"`
	SharingRevision string                      `json:"sharingRevision"`
	Owner           Ownership                   `json:"owner"`
	Members         []DetailedMember            `json:"members"`
	Invitations     []DetailedPendingInvitation `json:"invitations,omitempty"`
}

// MarshalJSON preserves an explicitly reported empty invitation list (`[]`) and omits an
// unspecified one: `omitempty` alone would drop both, erasing the distinction the wire
// carries between a description that reports no invitations and one that reports an
// invitation list known to be empty.
func (d DetailedAccessDescription) MarshalJSON() ([]byte, error) {
	var invitations *[]DetailedPendingInvitation
	if d.Invitations != nil {
		invitations = &d.Invitations
	}
	return json.Marshal(struct {
		Resource        Ref                          `json:"resource"`
		SharingRevision string                       `json:"sharingRevision"`
		Owner           Ownership                    `json:"owner"`
		Members         []DetailedMember             `json:"members"`
		Invitations     *[]DetailedPendingInvitation `json:"invitations,omitempty"`
	}{d.Resource, d.SharingRevision, d.Owner, d.Members, invitations})
}

// InheritedMember is one live ancestor membership that applies to the resource.
type InheritedMember struct {
	From            Ref        `json:"from"`
	Depth           int        `json:"depth"`
	Subject         Ref        `json:"subject"`
	Role            string     `json:"role"`
	RoleUnavailable bool       `json:"roleUnavailable,omitempty"`
	ExpiresAt       *time.Time `json:"expiresAt,omitempty"`
}
type AccessDetails struct {
	Direct    *DetailedAccessDescription `json:"direct"`
	Inherited []InheritedMember          `json:"inherited"`
}
type AccessDetailsResult struct {
	OK     bool           `json:"ok"`
	Code   string         `json:"code"`
	Access *AccessDetails `json:"access,omitempty"`
}
type AccessibleResource struct {
	Resource Ref `json:"resource"`
}
type AccessiblePage struct {
	Resources  []AccessibleResource `json:"resources"`
	NextCursor string               `json:"nextCursor,omitempty"`
	Exhausted  bool                 `json:"exhausted"`
}
type ListRequest struct {
	Type   string `json:"type"`
	Action string `json:"action"`
	Limit  int    `json:"limit"`
	Cursor string `json:"cursor,omitempty"`
}
type AuditRequest struct {
	Resource Ref    `json:"resource"`
	Limit    int    `json:"limit"`
	Cursor   string `json:"cursor,omitempty"`
}
type AuditEvent struct {
	ID           string    `json:"id"`
	TenantID     string    `json:"tenantId"`
	ResourceType string    `json:"resourceType"`
	ResourceID   string    `json:"resourceId"`
	Actor        Ref       `json:"actor"`
	Action       string    `json:"action"`
	Subject      *Ref      `json:"subject,omitempty"`
	InvitationID string    `json:"invitationId,omitempty"`
	FromTenantID string    `json:"fromTenantId,omitempty"`
	ToTenantID   string    `json:"toTenantId,omitempty"`
	OccurredAt   time.Time `json:"occurredAt"`
}
type AuditPage struct {
	Resource   Ref          `json:"resource"`
	Events     []AuditEvent `json:"events"`
	NextCursor string       `json:"nextCursor,omitempty"`
	Exhausted  bool         `json:"exhausted"`
}
type AuditResult struct {
	OK   bool       `json:"ok"`
	Code string     `json:"code"`
	Page *AuditPage `json:"page,omitempty"`
}
type IssuedInvitation struct {
	ID    string `json:"id"`
	Token string `json:"token"`
}
type MutationResult struct {
	OK              bool              `json:"ok"`
	Code            string            `json:"code"`
	SharingRevision string            `json:"sharingRevision,omitempty"`
	Invitation      *IssuedInvitation `json:"invitation,omitempty"`
}

// ExplainRequest is the input to Client.Explain (sharing.explain).
// Subject defaults to the authenticated actor when nil. Field is omitted when nil; a non-nil
// pointer (including a pointer to "") is serialized as supplied.
type ExplainRequest struct {
	Resource Ref     `json:"resource"`
	Action   string  `json:"action"`
	Subject  *Ref    `json:"subject,omitempty"`
	Field    *string `json:"field,omitempty"`
}

// InspectionConditionResult is the evaluated outcome of a condition: "true", "false", or "unknown".
type InspectionConditionResult string

const (
	ConditionTrue    InspectionConditionResult = "true"
	ConditionFalse   InspectionConditionResult = "false"
	ConditionUnknown InspectionConditionResult = "unknown"
)

func (r *InspectionConditionResult) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	switch string(trimmed) {
	case "true":
		*r = ConditionTrue
		return nil
	case "false":
		*r = ConditionFalse
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil && s == "unknown" {
		*r = ConditionUnknown
		return nil
	}
	return fmt.Errorf("invalid condition result")
}

func (r InspectionConditionResult) MarshalJSON() ([]byte, error) {
	switch r {
	case ConditionTrue:
		return []byte("true"), nil
	case ConditionFalse:
		return []byte("false"), nil
	case ConditionUnknown:
		return []byte(`"unknown"`), nil
	default:
		return nil, fmt.Errorf("invalid condition result: %q", string(r))
	}
}

type InspectionConditionNode struct {
	Kind              string                    `json:"kind"`
	Path              string                    `json:"path"`
	Operator          string                    `json:"operator"`
	Result            InspectionConditionResult `json:"result"`
	Fact              string                    `json:"fact,omitempty"`
	OperandFact       *string                   `json:"operandFact,omitempty"`
	OperandEvaluated  *bool                     `json:"operandEvaluated,omitempty"`
	ReasonCode        string                    `json:"reasonCode,omitempty"`
	Children          []InspectionConditionNode `json:"children,omitempty"`
	SkippedChildren   int64                     `json:"skippedChildren,omitempty"`
	ChildrenTruncated bool                      `json:"childrenTruncated,omitempty"`
}

func (n InspectionConditionNode) MarshalJSON() ([]byte, error) {
	switch n.Kind {
	case "leaf":
		return json.Marshal(struct {
			Kind             string                    `json:"kind"`
			Path             string                    `json:"path"`
			Operator         string                    `json:"operator"`
			Fact             string                    `json:"fact"`
			OperandFact      *string                   `json:"operandFact,omitempty"`
			OperandEvaluated *bool                     `json:"operandEvaluated,omitempty"`
			Result           InspectionConditionResult `json:"result"`
			ReasonCode       string                    `json:"reasonCode"`
		}{
			Kind:             n.Kind,
			Path:             n.Path,
			Operator:         n.Operator,
			Fact:             n.Fact,
			OperandFact:      n.OperandFact,
			OperandEvaluated: n.OperandEvaluated,
			Result:           n.Result,
			ReasonCode:       n.ReasonCode,
		})
	case "logical":
		children := n.Children
		if children == nil {
			children = []InspectionConditionNode{}
		}
		return json.Marshal(struct {
			Kind              string                    `json:"kind"`
			Path              string                    `json:"path"`
			Operator          string                    `json:"operator"`
			Result            InspectionConditionResult `json:"result"`
			Children          []InspectionConditionNode `json:"children"`
			SkippedChildren   int64                     `json:"skippedChildren"`
			ChildrenTruncated bool                      `json:"childrenTruncated"`
		}{
			Kind:              n.Kind,
			Path:              n.Path,
			Operator:          n.Operator,
			Result:            n.Result,
			Children:          children,
			SkippedChildren:   n.SkippedChildren,
			ChildrenTruncated: n.ChildrenTruncated,
		})
	default:
		return nil, fmt.Errorf("invalid inspection condition node kind: %q", n.Kind)
	}
}

type InspectionRuleCondition struct {
	Status     string                    `json:"status"`
	ReasonCode string                    `json:"reasonCode,omitempty"`
	Result     InspectionConditionResult `json:"result,omitempty"`
	Tree       *InspectionConditionNode  `json:"tree,omitempty"`
	Truncated  bool                      `json:"truncated,omitempty"`
}

func (c InspectionRuleCondition) MarshalJSON() ([]byte, error) {
	switch c.Status {
	case "absent":
		return json.Marshal(struct {
			Status string `json:"status"`
		}{
			Status: c.Status,
		})
	case "not_evaluated":
		return json.Marshal(struct {
			Status     string `json:"status"`
			ReasonCode string `json:"reasonCode"`
		}{
			Status:     c.Status,
			ReasonCode: c.ReasonCode,
		})
	case "evaluated":
		return json.Marshal(struct {
			Status    string                    `json:"status"`
			Result    InspectionConditionResult `json:"result"`
			Tree      *InspectionConditionNode  `json:"tree,omitempty"`
			Truncated bool                      `json:"truncated"`
		}{
			Status:    c.Status,
			Result:    c.Result,
			Tree:      c.Tree,
			Truncated: c.Truncated,
		})
	default:
		return nil, fmt.Errorf("invalid inspection rule condition status: %q", c.Status)
	}
}

type InspectionTraceDetails struct {
	RuleID     string                  `json:"ruleId"`
	ReasonCode string                  `json:"reasonCode"`
	Condition  InspectionRuleCondition `json:"condition"`
}

type InspectionTraceEntry struct {
	Outcome    string                 `json:"outcome"`
	Effect     string                 `json:"effect"`
	Role       string                 `json:"role"`
	Permission string                 `json:"permission"`
	Via        *Ref                   `json:"via,omitempty"`
	Details    InspectionTraceDetails `json:"details"`
}

type MatchedRule struct {
	Effect     string `json:"effect"`
	Role       string `json:"role"`
	Permission string `json:"permission"`
	Via        *Ref   `json:"via,omitempty"`
}

type InspectionDecision struct {
	Allowed                 bool                   `json:"allowed"`
	Code                    string                 `json:"code"`
	Permission              string                 `json:"permission"`
	Matched                 *MatchedRule           `json:"matched,omitempty"`
	Trace                   []InspectionTraceEntry `json:"trace"`
	TraceTruncated          bool                   `json:"traceTruncated"`
	ConditionTraceTruncated bool                   `json:"conditionTraceTruncated"`
}

type InspectionCapture struct {
	Consistency string `json:"consistency"`
}

type InspectionEnvelope struct {
	Schema           string             `json:"schema"`
	Version          int                `json:"version"`
	InspectionID     string             `json:"inspectionId"`
	Mode             string             `json:"mode"`
	EvaluatedAt      int64              `json:"evaluatedAt"`
	Resource         Ref                `json:"resource"`
	Target           Ref                `json:"target"`
	Action           string             `json:"action"`
	Field            string             `json:"field,omitempty"`
	SharingRevision  string             `json:"sharingRevision"`
	PolicyVersion    *string            `json:"policyVersion,omitempty"`
	PolicyDigest     string             `json:"policyDigest"`
	RedactionVersion int                `json:"redactionVersion"`
	Capture          InspectionCapture  `json:"capture"`
	Decision         InspectionDecision `json:"decision"`
}

// ExplainResult is the HTTP inspection result: OK=true with Explanation, or OK=false with
// INVALID_REQUEST, NOT_FOUND_OR_DENIED, RATE_LIMITED, or INSPECTION_UNAVAILABLE.
type ExplainResult struct {
	OK          bool                `json:"ok"`
	Code        string              `json:"code"`
	Explanation *InspectionEnvelope `json:"explanation,omitempty"`
}

// ExpiryUpdate distinguishes omission (nil pointer), clear (ClearExpiry), and set (SetExpiry).
type ExpiryUpdate struct{ value *time.Time }

func ClearExpiry() *ExpiryUpdate              { return &ExpiryUpdate{} }
func SetExpiry(value time.Time) *ExpiryUpdate { return &ExpiryUpdate{value: &value} }
func (e ExpiryUpdate) MarshalJSON() ([]byte, error) {
	if e.value == nil {
		return []byte("null"), nil
	}
	return timestamp(*e.value)
}
func timestamp(t time.Time) ([]byte, error) {
	if t.Year() < 0 || t.Year() > 9999 {
		return nil, fmt.Errorf("timestamp year outside RFC 3339 range")
	}
	return json.Marshal(t.UTC().Format("2006-01-02T15:04:05.000Z"))
}

// Command is closed to the supported mutation request types.
type Command interface{ command() (string, string, any) }
type MutationInput struct {
	Resource       Ref    `json:"resource"`
	IdempotencyKey string `json:"idempotencyKey"`
}

// LeaveInput removes the authenticated actor's own direct membership.
type LeaveInput struct{ MutationInput }

type GrantRoleInput struct {
	MutationInput
	Subject   Ref        `json:"subject"`
	Role      string     `json:"role"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
}
type ChangeRoleInput struct {
	MutationInput
	Subject   Ref           `json:"subject"`
	Role      string        `json:"role"`
	ExpiresAt *ExpiryUpdate `json:"expiresAt,omitempty"`
}
type RevokeMemberInput struct {
	MutationInput
	Subject Ref `json:"subject"`
}
type TransferOwnershipInput struct {
	MutationInput
	To              Ref    `json:"to"`
	FormerOwnerRole string `json:"formerOwnerRole,omitempty"`
}
type IssueInvitationInput struct {
	MutationInput
	Recipient           Recipient  `json:"recipient"`
	Role                string     `json:"role"`
	ExpiresAt           time.Time  `json:"expiresAt"`
	MembershipExpiresAt *time.Time `json:"membershipExpiresAt,omitempty"`
}
type AcceptInvitationInput struct {
	MutationInput
	Token string `json:"token"`
}
type RevokeInvitationInput struct {
	MutationInput
	InvitationID string `json:"invitationId"`
}

func (v LeaveInput) command() (string, string, any)      { return "leave", v.IdempotencyKey, v }
func (v GrantRoleInput) command() (string, string, any)  { return "grantRole", v.IdempotencyKey, v }
func (v ChangeRoleInput) command() (string, string, any) { return "changeRole", v.IdempotencyKey, v }
func (v RevokeMemberInput) command() (string, string, any) {
	return "revokeMember", v.IdempotencyKey, v
}
func (v TransferOwnershipInput) command() (string, string, any) {
	return "transferOwnership", v.IdempotencyKey, v
}
func (v IssueInvitationInput) command() (string, string, any) {
	return "issueInvitation", v.IdempotencyKey, v
}
func (v AcceptInvitationInput) command() (string, string, any) {
	return "acceptInvitation", v.IdempotencyKey, v
}
func (v RevokeInvitationInput) command() (string, string, any) {
	return "revokeInvitation", v.IdempotencyKey, v
}
