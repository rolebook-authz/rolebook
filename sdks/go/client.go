package rolebook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"time"
	"unicode/utf16"
)

type Options struct {
	BaseURL string
	Headers http.Header
	// HeaderProvider runs once per operation and replaces only the Headers it supplies.
	// Keep static credentials out of per-user clients and return an error for missing credentials.
	HeaderProvider   func(context.Context) (http.Header, error)
	HTTPClient       *http.Client
	Timeout          time.Duration // default 10 seconds per attempt
	MaxAttempts      int           // default 1; opt in to retries with 2..5
	MaxResponseBytes int64         // default 4 MiB
}
type Client struct {
	base     string
	headers  http.Header
	provider func(context.Context) (http.Header, error)
	http     *http.Client
	jar      http.CookieJar
	attempts int
	maxBytes int64
}

// String, GoString and LogValue keep credentials and transport configuration out of logs.
func (Options) String() string         { return "rolebook.Options" }
func (Options) GoString() string       { return "rolebook.Options" }
func (o Options) LogValue() slog.Value { return slog.StringValue(o.String()) }

func (Client) String() string         { return "rolebook.Client" }
func (Client) GoString() string       { return "rolebook.Client" }
func (c Client) LogValue() slog.Value { return slog.StringValue(c.String()) }

type HTTPError struct {
	Status  int
	Code    string
	Message string
	Issues  []Issue
}
type Issue struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

func (e *HTTPError) Error() string { return fmt.Sprintf("rolebook: HTTP %d (%s)", e.Status, e.Code) }

// AccessListingUnavailableError reports that sharing.listAccessible could not read one consistent
// page (HTTP 503 ACCESS_LISTING_UNAVAILABLE). Reason is the server's allowlisted cause; no page,
// partial page or weaker page was returned.
type AccessListingUnavailableError struct {
	Status  int
	Reason  string
	Message string
}

func (e *AccessListingUnavailableError) Error() string {
	return fmt.Sprintf("rolebook: HTTP %d (ACCESS_LISTING_UNAVAILABLE: %s)", e.Status, e.Reason)
}

type AuditUnavailableError struct {
	Status  int
	Message string
}

func (e *AuditUnavailableError) Error() string {
	return fmt.Sprintf("rolebook: HTTP %d (AUDIT_UNAVAILABLE)", e.Status)
}

// HierarchyUnavailableError reports that the tenant's hierarchy state cannot be used (HTTP 503
// HIERARCHY_UNAVAILABLE). Any sharing operation may return it. Reason is the server's allowlisted
// cause; nothing was decided, listed or applied. A mutation's ordinary domain refusal is a returned
// MutationResult instead.
type HierarchyUnavailableError struct {
	Status  int
	Reason  string
	Message string
}

func (e *HierarchyUnavailableError) Error() string {
	return fmt.Sprintf("rolebook: HTTP %d (HIERARCHY_UNAVAILABLE: %s)", e.Status, e.Reason)
}

type TransportError struct{ Err error }

func (e *TransportError) Error() string {
	return "rolebook: transport failure (mutation outcome may be unknown)"
}
func (e *TransportError) Unwrap() error { return e.Err }

// ErrInvalidRequest reports a request that does not match the HTTP contract, for example a string
// that is not valid UTF-8, an empty or over-long identifier, or a limit outside 1..100. It is
// returned before credentials are resolved or any request is sent.
var ErrInvalidRequest = errors.New("rolebook: request does not match the HTTP contract")

type ProtocolError struct{ Detail string }

func (e *ProtocolError) Error() string { return "rolebook: invalid response: " + e.Detail }

func validatedBaseURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || strings.ContainsAny(raw, "?#") {
		return "", errors.New("rolebook: BaseURL must be an absolute HTTP(S) URL without credentials, query, or fragment")
	}
	return strings.TrimRight(u.String(), "/"), nil
}

// Only the SDK may retry a POST. A rewindable body lets http.Transport silently
// replay a request with an idempotency header on a reused connection.
func newPost(ctx context.Context, endpoint string, data []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, struct{ io.Reader }{bytes.NewReader(data)})
	if err != nil {
		return nil, err
	}
	req.ContentLength = int64(len(data))
	req.GetBody = nil
	return req, nil
}

func NewClient(o Options) (*Client, error) {
	base, err := validatedBaseURL(o.BaseURL)
	if err != nil {
		return nil, err
	}
	if o.Timeout < 0 || o.MaxAttempts < 0 || o.MaxAttempts > 5 || o.MaxResponseBytes < 0 || o.MaxResponseBytes > 64<<20 {
		return nil, errors.New("rolebook: invalid timeout, attempts, or response limit")
	}
	if o.Timeout == 0 {
		o.Timeout = 10 * time.Second
	}
	if o.MaxAttempts == 0 {
		o.MaxAttempts = 1
	}
	if o.MaxResponseBytes == 0 {
		o.MaxResponseBytes = 4 << 20
	}
	client := http.Client{}
	if o.HTTPClient != nil {
		client = *o.HTTPClient
	}
	client.Timeout = o.Timeout
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	// Manage the jar ourselves so a response cannot change cookie authentication on a retry.
	jar := client.Jar
	client.Jar = nil
	headers := make(http.Header)
	for key, values := range o.Headers {
		for _, value := range values {
			headers.Add(key, value)
		}
	}
	if err := validateHeaders(headers); err != nil {
		return nil, err
	}
	return &Client{base: base, headers: headers,
		provider: o.HeaderProvider, http: &client, jar: jar,
		attempts: o.MaxAttempts, maxBytes: o.MaxResponseBytes}, nil
}

// inspectionFailures maps the statuses sharing.explain answers with a fixed failure body to the
// schema that body must match exactly and the result code it becomes. No other status or body is
// ever an inspection result.
var inspectionFailures = map[int]struct {
	schema string
	code   string
}{
	400: {"ExplainInvalidRequest", "INVALID_REQUEST"},
	404: {"ExplainNotFoundOrDenied", "NOT_FOUND_OR_DENIED"},
	429: {"ExplainRateLimited", "RATE_LIMITED"},
	503: {"ExplainUnavailable", "INSPECTION_UNAVAILABLE"},
}

func (c *Client) call(ctx context.Context, op string, input any, out any) error {
	return c.callWith(ctx, operations, op, input, out)
}

// callWith is call with an explicit operation table. An operation that is not listed, or whose
// request or response schema does not exist, is refused before credentials are resolved or any
// request is sent.
func (c *Client) callWith(ctx context.Context, table map[string]operationSchemas, op string, input any, out any) error {
	if ctx == nil {
		return errors.New("rolebook: context is required")
	}
	if err := ctx.Err(); err != nil {
		return &TransportError{err}
	}
	operation, ok := lookupOperation(table, op)
	if !ok {
		return ErrInvalidRequest
	}
	data, err := encodeRequest(operation.request, input)
	if err != nil {
		return err
	}
	headers := c.headers.Clone()
	if headers == nil {
		headers = make(http.Header)
	}
	if c.provider != nil {
		h, e := c.provider(ctx)
		if e != nil {
			return e
		}
		for k, v := range h {
			headers[http.CanonicalHeaderKey(k)] = append([]string(nil), v...)
		}
	}
	headers.Set("Content-Type", "application/json")
	headers.Set("Accept", "application/json")
	if c.jar != nil {
		snapshot, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/v1/"+op, nil)
		if err != nil {
			return err
		}
		snapshot.Header = headers
		for _, cookie := range c.jar.Cookies(snapshot.URL) {
			snapshot.AddCookie(cookie)
		}
	}
	if err := validateHeaders(headers); err != nil {
		return err
	}
	// Non-idempotent operations are never retried: sharing.explain could append a second audit
	// event, and sharing.delegated.narrow could replay a revision change after a lost response.
	attempts := c.attempts
	if op == "sharing.explain" || op == "sharing.delegated.narrow" {
		attempts = 1
	}
	for attempt := 0; attempt < attempts; attempt++ {
		if attempt > 0 {
			timer := time.NewTimer(time.Duration(250*(1<<(attempt-1))+rand.Intn(100)) * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return &TransportError{ctx.Err()}
			case <-timer.C:
			}
		}
		req, e := newPost(ctx, c.base+"/v1/"+op, data)
		if e != nil {
			return e
		}
		req.Header = headers.Clone()
		response, e := c.http.Do(req)
		if e != nil {
			if ctx.Err() != nil {
				return &TransportError{ctx.Err()}
			}
			if attempt+1 < attempts {
				continue
			}
			return &TransportError{e}
		}
		if c.jar != nil {
			// Preserve normal jar updates for the next operation, while this operation keeps its snapshot.
			c.jar.SetCookies(req.URL, response.Cookies())
		}
		raw, readErr := io.ReadAll(io.LimitReader(response.Body, c.maxBytes+1))
		response.Body.Close()
		if int64(len(raw)) > c.maxBytes {
			return &ProtocolError{"response exceeds limit"}
		}
		if readErr != nil {
			if attempt+1 < attempts {
				continue
			}
			return &TransportError{readErr}
		}
		status := response.StatusCode
		if attempt+1 < attempts && (status == 500 || status == 502 || status == 503 || status == 504) {
			continue
		}
		// Every schema below is checked against this one tree.
		value, parseErr := parseResponse(raw)
		if status != 200 {
			if op == "sharing.explain" {
				if failure, ok := inspectionFailures[status]; ok && parseErr == nil && matchResponse(failure.schema, value) == nil {
					if explainOut, ok := out.(*ExplainResult); ok {
						*explainOut = ExplainResult{OK: false, Code: failure.code}
						return nil
					}
				}
			}
			var payload struct {
				Error struct {
					Code    string  `json:"code"`
					Message string  `json:"message"`
					Issues  []Issue `json:"issues"`
					Reason  *string `json:"reason"`
				} `json:"error"`
			}
			if parseErr != nil || matchResponse("Error", value) != nil || json.Unmarshal(raw, &payload) != nil {
				return &HTTPError{Status: status, Code: "UNEXPECTED_RESPONSE"}
			}
			// A reason belongs to the two unavailabilities and only to them.
			reasoned := payload.Error.Code == "ACCESS_LISTING_UNAVAILABLE" || payload.Error.Code == "HIERARCHY_UNAVAILABLE"
			if reasoned != (payload.Error.Reason != nil) {
				return &HTTPError{Status: status, Code: "UNEXPECTED_RESPONSE"}
			}
			if status == 503 && payload.Error.Code == "AUDIT_UNAVAILABLE" {
				return &AuditUnavailableError{status, payload.Error.Message}
			}
			if payload.Error.Code == "HIERARCHY_UNAVAILABLE" {
				// The hierarchy unavailability is only ever an HTTP 503, from any operation.
				if status != 503 {
					return &HTTPError{Status: status, Code: "UNEXPECTED_RESPONSE"}
				}
				return &HierarchyUnavailableError{status, *payload.Error.Reason, payload.Error.Message}
			}
			if status == 503 && op == "sharing.listAccessible" && payload.Error.Reason != nil {
				return &AccessListingUnavailableError{status, *payload.Error.Reason, payload.Error.Message}
			}
			return &HTTPError{status, payload.Error.Code, payload.Error.Message, payload.Error.Issues}
		}
		if parseErr != nil {
			return parseErr
		}
		if err := matchResponse(operation.response, value); err != nil {
			return err
		}
		if err := json.Unmarshal(raw, out); err != nil {
			return &ProtocolError{"response types do not match contract"}
		}
		return nil
	}
	return &TransportError{errors.New("attempts exhausted")}
}

func validateHeaders(headers http.Header) error {
	for name, values := range headers {
		if name == "" {
			return errors.New("rolebook: invalid HTTP header name")
		}
		for _, char := range name {
			if !((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
				(char >= '0' && char <= '9') || strings.ContainsRune("!#$%&'*+-.^_`|~", char)) {
				return errors.New("rolebook: invalid HTTP header name")
			}
		}
		for _, value := range values {
			for _, char := range []byte(value) {
				if (char < 32 && char != '\t') || char == 127 {
					return errors.New("rolebook: invalid HTTP header value")
				}
			}
		}
	}
	return nil
}
func (c *Client) Authorize(ctx context.Context, resource Ref, action string) (Decision, error) {
	var out Decision
	err := c.call(ctx, "sharing.authorize", map[string]any{"resource": resource, "action": action}, &out)
	return out, err
}
func (c *Client) Permissions(ctx context.Context, resource Ref) (PermissionsResult, error) {
	var out PermissionsResult
	if err := c.call(ctx, "sharing.permissions", map[string]any{"resource": resource}, &out); err != nil {
		return PermissionsResult{}, err
	}
	if !out.OK {
		return out, nil
	}
	p := out.Permissions
	if p == nil || p.Resource != resource || len(p.Allowed) != len(p.Decisions) {
		return PermissionsResult{}, &ProtocolError{"permissions resource or action set mismatch"}
	}
	anyAllowed := false
	for action, allowed := range p.Allowed {
		decision, ok := p.Decisions[action]
		if !ok || decision.Allowed != allowed {
			return PermissionsResult{}, &ProtocolError{"permissions disagree with decisions"}
		}
		anyAllowed = anyAllowed || allowed
	}
	if !anyAllowed {
		return PermissionsResult{}, &ProtocolError{"evaluated permissions must allow an action"}
	}
	return out, nil
}
func (c *Client) DescribeAccess(ctx context.Context, resource Ref) (AccessResult, error) {
	var out AccessResult
	err := c.call(ctx, "sharing.describeAccess", map[string]any{"resource": resource}, &out)
	return out, err
}

// DescribeAccessDetails reads the direct description and the inherited rows in one answer;
// direct members and pending invitations may carry RoleUnavailable. A server that predates the
// operation answers UNKNOWN_OPERATION.
func (c *Client) DescribeAccessDetails(ctx context.Context, resource Ref) (AccessDetailsResult, error) {
	var out AccessDetailsResult
	err := c.call(ctx, "sharing.describeAccessDetails", map[string]any{"resource": resource}, &out)
	return out, err
}
func (c *Client) ListAccessible(ctx context.Context, input ListRequest) (AccessiblePage, error) {
	var out AccessiblePage
	err := c.call(ctx, "sharing.listAccessible", input, &out)
	return out, err
}
func (c *Client) AuditHistory(ctx context.Context, input AuditRequest) (AuditResult, error) {
	var out AuditResult
	err := c.call(ctx, "sharing.auditHistory", input, &out)
	return out, err
}

// Explain runs a privileged current-state inspection of why input.Subject (default: the
// authenticated actor) is or is not allowed input.Action on input.Resource, optionally on
// input.Field.
//
// Returns ExplainResult with OK=true on HTTP 200 matching ExplainResult, or OK=false with
// INVALID_REQUEST, NOT_FOUND_OR_DENIED, RATE_LIMITED, or INSPECTION_UNAVAILABLE for exactly the
// fixed bodies the server sends with HTTP 400, 404, 429, and 503. Every other response returns an
// error. Explain is never retried, whatever Options.MaxAttempts is. The result is never a
// permission.
func (c *Client) Explain(ctx context.Context, input ExplainRequest) (ExplainResult, error) {
	var out ExplainResult
	if err := c.call(ctx, "sharing.explain", input, &out); err != nil {
		return ExplainResult{}, err
	}
	return out, nil
}
func (c *Client) Execute(ctx context.Context, input Command) (MutationResult, error) {
	return c.execute(ctx, input, nil)
}

// ExecuteIfUnchanged applies the command only at the given sharing revision.
func (c *Client) ExecuteIfUnchanged(ctx context.Context, input Command, expectedSharingRevision string) (MutationResult, error) {
	return c.execute(ctx, input, &expectedSharingRevision)
}

func (c *Client) execute(ctx context.Context, input Command, revision *string) (MutationResult, error) {
	var out MutationResult
	if input == nil {
		return out, errors.New("rolebook: command is required")
	}
	// Typed nil pointers implement Command too; reject them before invoking value receiver methods.
	switch v := input.(type) {
	case *GrantRoleInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *ChangeRoleInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *LeaveInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *RevokeMemberInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *TransferOwnershipInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *IssueInvitationInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *AcceptInvitationInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	case *RevokeInvitationInput:
		if v == nil {
			return out, errors.New("rolebook: nil command")
		}
	}
	kind, key, value := input.command()
	// Check before marshaling: encoding/json silently replaces invalid UTF-8 with U+FFFD.
	if !validUTF8(reflect.ValueOf(value)) {
		return out, ErrInvalidRequest
	}
	if key == "" || len(utf16.Encode([]rune(key))) > 128 {
		return out, errors.New("rolebook: caller-owned idempotency key must contain 1..128 UTF-16 units")
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return out, err
	}
	var command map[string]json.RawMessage
	if err = json.Unmarshal(raw, &command); err != nil {
		return out, err
	}
	command["kind"], _ = json.Marshal(kind)
	// Normalize all request dates to the wire's UTC millisecond precision before the retry snapshot.
	for _, name := range []string{"expiresAt", "membershipExpiresAt"} {
		if raw, ok := command[name]; ok && string(raw) != "null" {
			var value time.Time
			if err = json.Unmarshal(raw, &value); err != nil {
				return out, err
			}
			command[name], err = timestamp(value)
			if err != nil {
				return out, err
			}
		}
	}
	operation := "sharing.execute"
	body := map[string]any{"command": command}
	if revision != nil {
		operation = "sharing.executeIfUnchanged"
		body["expectedSharingRevision"] = *revision
	}
	err = c.call(ctx, operation, body, &out)
	if err == nil && out.Invitation != nil && (kind != "issueInvitation" || out.Code != "APPLIED") {
		return MutationResult{}, &ProtocolError{"unexpected invitation token"}
	}
	if err == nil && kind == "issueInvitation" && out.OK && out.Code == "APPLIED" && out.Invitation == nil {
		return MutationResult{}, &ProtocolError{"missing invitation token"}
	}
	return out, err
}
func (c *Client) GrantRole(ctx context.Context, input GrantRoleInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) ChangeRole(ctx context.Context, input ChangeRoleInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) RevokeMember(ctx context.Context, input RevokeMemberInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) TransferOwnership(ctx context.Context, input TransferOwnershipInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) IssueInvitation(ctx context.Context, input IssueInvitationInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) AcceptInvitation(ctx context.Context, input AcceptInvitationInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
func (c *Client) RevokeInvitation(ctx context.Context, input RevokeInvitationInput) (MutationResult, error) {
	return c.Execute(ctx, input)
}
