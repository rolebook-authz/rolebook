// Example using the Go SDK. Run from this directory with: go run . check|grant|invite|accept
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	rolebook "github.com/rolebook-authz/rolebook/sdks/go"
	"net/http"
	"os"
	"time"
)

func required(name string) string {
	v := os.Getenv(name)
	if v == "" {
		panic("set " + name)
	}
	return v
}
func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}
func run() (bool, error) {
	if len(os.Args) != 2 {
		return false, errors.New("usage: go run . check|grant|invite|accept")
	}
	client, err := rolebook.NewClient(rolebook.Options{BaseURL: required("ROLEBOOK_BASE_URL"), Headers: http.Header{"Authorization": {"Bearer " + required("ROLEBOOK_TOKEN")}}, MaxAttempts: 3})
	if err != nil {
		return false, err
	}
	ctx := context.Background()
	resource := rolebook.Ref{Type: env("ROLEBOOK_RESOURCE_TYPE", "project"), ID: required("ROLEBOOK_RESOURCE_ID")}
	if os.Args[1] == "check" {
		result, err := client.Authorize(ctx, resource, env("ROLEBOOK_ACTION", "read"))
		if err != nil {
			return false, err
		}
		if err = json.NewEncoder(os.Stdout).Encode(result); err != nil {
			return false, err
		}
		return result.Allowed, nil
	}
	input := rolebook.MutationInput{Resource: resource, IdempotencyKey: required("ROLEBOOK_IDEMPOTENCY_KEY")}
	var result rolebook.MutationResult
	switch os.Args[1] {
	case "grant":
		result, err = client.GrantRole(ctx, rolebook.GrantRoleInput{MutationInput: input, Subject: rolebook.Ref{Type: "user", ID: required("ROLEBOOK_SUBJECT_ID")}, Role: env("ROLEBOOK_ROLE", "viewer")})
	case "invite":
		expiry, e := time.Parse(time.RFC3339Nano, required("ROLEBOOK_INVITATION_EXPIRES_AT"))
		if e != nil {
			return false, e
		}
		result, err = client.IssueInvitation(ctx, rolebook.IssueInvitationInput{MutationInput: input, Recipient: rolebook.SubjectRecipient(rolebook.Ref{Type: "user", ID: required("ROLEBOOK_SUBJECT_ID")}), Role: env("ROLEBOOK_ROLE", "viewer"), ExpiresAt: expiry})
	case "accept":
		raw, e := os.ReadFile(required("ROLEBOOK_INVITATION_FILE"))
		if e != nil {
			return false, e
		}
		var issued rolebook.MutationResult
		if e = json.Unmarshal(raw, &issued); e != nil {
			return false, e
		}
		if issued.Invitation == nil || issued.Invitation.Token == "" {
			return false, errors.New("no invitation token: ALREADY_APPLIED cannot recover it")
		}
		result, err = client.AcceptInvitation(ctx, rolebook.AcceptInvitationInput{MutationInput: input, Token: issued.Invitation.Token})
	default:
		return false, errors.New("unknown operation")
	}
	if err != nil {
		return false, err
	}
	// An applied invitation contains its secret: capture stdout in a private file, not application logs.
	if err = json.NewEncoder(os.Stdout).Encode(result); err != nil {
		return false, err
	}
	return result.OK, nil
}
func main() {
	defer func() {
		if value := recover(); value != nil {
			fmt.Fprintln(os.Stderr, value)
			os.Exit(1)
		}
	}()
	ok, err := run()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
	if err != nil || !ok {
		os.Exit(1)
	}
}
