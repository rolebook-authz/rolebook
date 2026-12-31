package rolebook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func integrationClient(t *testing.T, name, actor string, attempts int) *Client {
	t.Helper()
	base := os.Getenv("ROLEBOOK_TEST_URL")
	if base == "" {
		t.Skip("set ROLEBOOK_TEST_URL using sdks/tests/run.py")
	}
	c, err := NewClient(Options{BaseURL: base + "/go-" + name, Headers: http.Header{"Authorization": {"Bearer token-" + actor}}, MaxAttempts: attempts})
	if err != nil {
		t.Fatal(err)
	}
	return c
}
func requireApplied(t *testing.T, r MutationResult, e error) {
	t.Helper()
	if e != nil || !r.OK || r.Code != "APPLIED" {
		t.Fatalf("mutation result %+v error %v", r, e)
	}
}
func TestIntegrationSharingWorkflow(t *testing.T) {
	ctx := context.Background()
	c := integrationClient(t, "workflow", "owner", 1)
	resource := Ref{"project", "project_2"}
	viewer := Ref{"user", "viewer"}
	invitee := Ref{"user", "invitee"}
	base := func(key string) MutationInput { return MutationInput{resource, key} }
	d, e := c.Authorize(ctx, resource, "read")
	if e != nil || !d.Allowed {
		t.Fatal(d, e)
	}
	r, e := c.GrantRole(ctx, GrantRoleInput{MutationInput: base("grant"), Subject: viewer, Role: "viewer"})
	requireApplied(t, r, e)
	r, e = c.ChangeRole(ctx, ChangeRoleInput{MutationInput: base("change"), Subject: viewer, Role: "editor", ExpiresAt: ClearExpiry()})
	requireApplied(t, r, e)
	permissions, e := c.Permissions(ctx, resource)
	if e != nil || !permissions.OK || !permissions.Permissions.Allowed["read"] {
		t.Fatal(permissions, e)
	}
	access, e := c.DescribeAccess(ctx, resource)
	if e != nil || !access.OK || len(access.Access.Members) != 1 {
		t.Fatal(access, e)
	}
	details, e := c.DescribeAccessDetails(ctx, resource)
	if e != nil || !details.OK || details.Access == nil || len(details.Access.Inherited) != 0 || details.Access.Direct.SharingRevision != access.Access.SharingRevision {
		t.Fatal(details, e)
	}
	page, e := c.ListAccessible(ctx, ListRequest{Type: "project", Action: "read", Limit: 10})
	if e != nil || len(page.Resources) < 1 {
		t.Fatal(page, e)
	}
	audit, e := c.AuditHistory(ctx, AuditRequest{Resource: resource, Limit: 10})
	if e != nil || !audit.OK || len(audit.Page.Events) < 2 {
		t.Fatal(audit, e)
	}
	expiry := time.Date(2025, 1, 2, 0, 0, 0, 0, time.UTC)
	r, e = c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base("invite"), Recipient: SubjectRecipient(invitee), Role: "viewer", ExpiresAt: expiry})
	requireApplied(t, r, e)
	secret := r.Invitation.Token
	replay, e := c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base("invite"), Recipient: SubjectRecipient(invitee), Role: "viewer", ExpiresAt: expiry})
	if e != nil || replay.Code != "ALREADY_APPLIED" || replay.Invitation != nil {
		t.Fatal("invitation replay", e)
	}
	recipient := integrationClient(t, "workflow", "invitee", 1)
	r, e = recipient.AcceptInvitation(ctx, AcceptInvitationInput{MutationInput: base("accept"), Token: secret})
	requireApplied(t, r, e)
	r, e = c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base("invite-second"), Recipient: SubjectRecipient(Ref{"user", "editor"}), Role: "viewer", ExpiresAt: expiry})
	requireApplied(t, r, e)
	r, e = c.RevokeInvitation(ctx, RevokeInvitationInput{MutationInput: base("revoke-invitation"), InvitationID: r.Invitation.ID})
	requireApplied(t, r, e)
	r, e = c.TransferOwnership(ctx, TransferOwnershipInput{MutationInput: base("transfer"), To: invitee, FormerOwnerRole: "viewer"})
	requireApplied(t, r, e)
	r, e = recipient.RevokeMember(ctx, RevokeMemberInput{MutationInput: base("revoke"), Subject: viewer})
	requireApplied(t, r, e)
	denied := integrationClient(t, "workflow", "outsider", 1)
	d, e = denied.Authorize(ctx, resource, "read")
	if e != nil || d.Allowed {
		t.Fatal(d, e)
	}
}
func TestIntegrationLostMutationResponse(t *testing.T) {
	c := integrationClient(t, "lost-grant", "owner", 2)
	r, e := c.GrantRole(context.Background(), GrantRoleInput{MutationInput: MutationInput{Ref{"project", "project_2"}, "saved-key"}, Subject: Ref{"user", "viewer"}, Role: "viewer"})
	if e != nil || r.Code != "ALREADY_APPLIED" {
		t.Fatal(r, e)
	}
}

func TestIntegrationLostInvitationResponse(t *testing.T) {
	c := integrationClient(t, "lost-invite", "owner", 2)
	result, err := c.IssueInvitation(context.Background(), IssueInvitationInput{
		MutationInput: MutationInput{Ref{"project", "project_2"}, "saved-invitation-key"},
		Recipient:     SubjectRecipient(Ref{"user", "invitee"}), Role: "viewer", ExpiresAt: time.Date(2025, 1, 2, 0, 0, 0, 0, time.UTC),
	})
	if err != nil || result.Code != "ALREADY_APPLIED" || result.Invitation != nil {
		t.Fatal("lost invitation response did not replay without a secret", err)
	}
}

func TestIntegrationTransportBoundaries(t *testing.T) {
	for _, scenario := range []string{"redirect", "malformed", "unavailable"} {
		t.Run(scenario, func(t *testing.T) {
			c := integrationClient(t, "boundary-"+scenario, "owner", 3)
			decision, err := c.Authorize(context.Background(), Ref{"project", "project_2"}, "read")
			if err == nil || decision.Allowed {
				t.Fatal("boundary did not fail closed", decision, err)
			}
			var httpErr *HTTPError
			var protocolErr *ProtocolError
			switch scenario {
			case "redirect":
				if !errors.As(err, &httpErr) || httpErr.Status != 307 {
					t.Fatal(err)
				}
			case "malformed":
				if !errors.As(err, &protocolErr) {
					t.Fatal(err)
				}
			case "unavailable":
				if !errors.As(err, &httpErr) || httpErr.Status != 503 {
					t.Fatal(err)
				}
			}
			res, e := http.Get(os.Getenv("ROLEBOOK_TEST_URL") + "/_stats")
			if e != nil {
				t.Fatal(e)
			}
			defer res.Body.Close()
			var stats map[string]struct {
				Count  int      `json:"count"`
				Hashes []string `json:"hashes"`
			}
			if e = json.NewDecoder(res.Body).Decode(&stats); e != nil {
				t.Fatal(e)
			}
			expected := 1
			if scenario == "unavailable" {
				expected = 3
			}
			sample := stats["go-boundary-"+scenario]
			if sample.Count != expected {
				t.Fatal("wrong attempt count", sample.Count)
			}
			for _, hash := range sample.Hashes {
				if hash != sample.Hashes[0] {
					t.Fatal("retry request changed")
				}
			}
			if _, exists := stats["redirect-target"]; exists {
				t.Fatal("redirect was followed")
			}
		})
	}
}

func TestIntegrationListingUnavailabilityIsTyped(t *testing.T) {
	c := integrationClient(t, "nopages", "owner", 1)
	_, err := c.ListAccessible(context.Background(), ListRequest{Type: "project", Action: "read", Limit: 10})
	var unavailable *AccessListingUnavailableError
	if !errors.As(err, &unavailable) || unavailable.Status != 503 || unavailable.Reason != "capability_missing" {
		t.Fatal("listing unavailability was not typed", err)
	}
	page, err := integrationClient(t, "pages", "owner", 1).ListAccessible(context.Background(), ListRequest{Type: "project", Action: "read", Limit: 10})
	if err != nil || !page.Exhausted {
		t.Fatal("strict listing page failed", err)
	}
}

func TestIntegrationExplainAgainstRealHandler(t *testing.T) {
	ctx := context.Background()
	project := Ref{"project", "project_1"}
	viewer := Ref{"user", "viewer"}
	outsider := Ref{"user", "outsider"}

	c := integrationClient(t, "inspect-explain", "owner", 1)
	res, err := c.Explain(ctx, ExplainRequest{Resource: project, Action: "read", Subject: &viewer})
	if err != nil || !res.OK || res.Code != "EXPLAINED" || res.Explanation == nil {
		t.Fatalf("explain failed: %#v %v", res, err)
	}
	if res.Explanation.Target != viewer || res.Explanation.Decision.Code != "ALLOWED" || !res.Explanation.Decision.Allowed {
		t.Fatalf("unexpected explanation: %#v", res.Explanation)
	}

	hidden := ExplainResult{OK: false, Code: "NOT_FOUND_OR_DENIED"}
	// Denied inspector, unavailable target, and disabled instance answer alike.
	editorRes, err := integrationClient(t, "inspect-explain", "editor", 1).Explain(ctx, ExplainRequest{Resource: project, Action: "read"})
	if err != nil || editorRes != hidden {
		t.Fatalf("denied inspector: %#v %v", editorRes, err)
	}
	outsiderRes, err := c.Explain(ctx, ExplainRequest{Resource: project, Action: "read", Subject: &outsider})
	if err != nil || outsiderRes != hidden {
		t.Fatalf("unavailable target: %#v %v", outsiderRes, err)
	}
	disabledRes, err := integrationClient(t, "explain-disabled", "owner", 1).Explain(ctx, ExplainRequest{Resource: project, Action: "read"})
	if err != nil || disabledRes != hidden {
		t.Fatalf("disabled instance: %#v %v", disabledRes, err)
	}

	invalidRes, err := c.Explain(ctx, ExplainRequest{Resource: project, Action: "delete"})
	if err != nil || invalidRes != (ExplainResult{OK: false, Code: "INVALID_REQUEST"}) {
		t.Fatalf("invalid action: %#v %v", invalidRes, err)
	}
	limitedRes, err := integrationClient(t, "inspect-limited-explain", "owner", 1).Explain(ctx, ExplainRequest{Resource: project, Action: "read"})
	if err != nil || limitedRes != (ExplainResult{OK: false, Code: "RATE_LIMITED"}) {
		t.Fatalf("rate limited: %#v %v", limitedRes, err)
	}
	failingName := "inspect-auditfail-explain"
	unavailRes, err := integrationClient(t, failingName, "owner", 3).Explain(ctx, ExplainRequest{Resource: project, Action: "read"})
	if err != nil || unavailRes != (ExplainResult{OK: false, Code: "INSPECTION_UNAVAILABLE"}) {
		t.Fatalf("audit failure: %#v %v", unavailRes, err)
	}

	emptyField := ""
	emptyFieldRes, err := c.Explain(ctx, ExplainRequest{Resource: project, Action: "read", Field: &emptyField})
	if err != nil || emptyFieldRes != (ExplainResult{OK: false, Code: "INVALID_REQUEST"}) {
		t.Fatalf("empty field: %#v %v", emptyFieldRes, err)
	}
	hugeField := strings.Repeat("a", 9000)
	_, err = c.Explain(ctx, ExplainRequest{Resource: project, Action: "read", Field: &hugeField})
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 413 || httpErr.Code != "PAYLOAD_TOO_LARGE" {
		t.Fatalf("large body: got %v", err)
	}
	_, err = integrationClient(t, "inspect-explain", "invalid", 1).Explain(ctx, ExplainRequest{Resource: project, Action: "read"})
	if !errors.As(err, &httpErr) || httpErr.Status != 401 {
		t.Fatalf("unauthenticated: got %v", err)
	}

	resp, err := http.Get(os.Getenv("ROLEBOOK_TEST_URL") + "/_stats")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var stats map[string]struct {
		Count int `json:"count"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&stats); err != nil {
		t.Fatal(err)
	}
	if stats["go-"+failingName].Count != 1 {
		t.Fatalf("503 explain was retried: count=%d", stats["go-"+failingName].Count)
	}
}

func TestConditionalReplayAfterRevisionChanges(t *testing.T) {
	ctx := context.Background()
	c := integrationClient(t, "conditional", "owner", 1)
	resource := Ref{"project", "project_2"}
	snapshot, err := c.Permissions(ctx, resource)
	if err != nil || !snapshot.OK {
		t.Fatal(snapshot, err)
	}
	revision := snapshot.Permissions.SharingRevision
	cmd := GrantRoleInput{MutationInput: MutationInput{resource, "grant"}, Subject: Ref{"user", "viewer"}, Role: "viewer"}
	applied, err := c.ExecuteIfUnchanged(ctx, cmd, revision)
	requireApplied(t, applied, err)
	replay, err := c.ExecuteIfUnchanged(ctx, cmd, revision)
	if err != nil || replay.Code != "ALREADY_APPLIED" || replay.SharingRevision != applied.SharingRevision || applied.SharingRevision == revision {
		t.Fatal(replay, err)
	}
	cmd.Subject.ID = "invitee"
	cmd.IdempotencyKey = "new"
	stale, err := c.ExecuteIfUnchanged(ctx, cmd, revision)
	if err != nil || stale.OK || stale.Code != "SHARING_REVISION_CHANGED" {
		t.Fatal(stale, err)
	}
}

func TestIntegrationLeave(t *testing.T) {
	ctx := context.Background()
	resource := Ref{"project", "project_1"}
	for _, name := range []string{"leave", "conditional-leave"} {
		t.Run(name, func(t *testing.T) {
			c := integrationClient(t, name, "viewer", 1)
			snapshot, err := c.Permissions(ctx, resource)
			if err != nil || !snapshot.OK {
				t.Fatal(snapshot, err)
			}
			leave := func(key string) (MutationResult, error) {
				cmd := LeaveInput{MutationInput{resource, key}}
				if name == "conditional-leave" {
					return c.ExecuteIfUnchanged(ctx, cmd, snapshot.Permissions.SharingRevision)
				}
				return c.Execute(ctx, cmd)
			}
			applied, err := leave("saved")
			requireApplied(t, applied, err)
			replay, err := leave("saved")
			if err != nil || replay.Code != "ALREADY_APPLIED" || replay.SharingRevision != applied.SharingRevision {
				t.Fatal(replay, err)
			}
			denied, err := c.Execute(ctx, LeaveInput{MutationInput{resource, "fresh"}})
			if err != nil || denied.OK || denied.Code != "NOT_FOUND_OR_DENIED" {
				t.Fatal(denied, err)
			}
		})
	}
}
