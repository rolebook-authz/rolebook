package rolebook

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestClientLogRedaction(t *testing.T) {
	secret := "Bearer private"
	headers := http.Header{"Authorization": {secret}}
	options := Options{BaseURL: "https://example.test/api", Headers: headers}
	client := Client{base: options.BaseURL, headers: headers}
	for _, rendered := range []string{
		fmt.Sprintf("%v", client),
		fmt.Sprintf("%+v", client),
		fmt.Sprintf("%#v", client),
		fmt.Sprintf("%v", &client),
		fmt.Sprintf("%+v", &client),
		fmt.Sprintf("%#v", &client),
		client.LogValue().String(),
		slog.AnyValue(client).Resolve().String(),
		slog.AnyValue(&client).Resolve().String(),
		fmt.Sprintf("%v", options),
		fmt.Sprintf("%+v", options),
		fmt.Sprintf("%#v", options),
		fmt.Sprintf("%v", &options),
		fmt.Sprintf("%+v", &options),
		fmt.Sprintf("%#v", &options),
		options.LogValue().String(),
		slog.AnyValue(options).Resolve().String(),
		slog.AnyValue(&options).Resolve().String(),
	} {
		if strings.Contains(rendered, secret) || strings.Contains(rendered, "private") {
			t.Fatalf("formatting exposed credential: %s", rendered)
		}
	}
	if fmt.Sprintf("%#v", client) != "rolebook.Client" ||
		fmt.Sprintf("%#v", &client) != "rolebook.Client" ||
		slog.AnyValue(client).Resolve().String() != "rolebook.Client" ||
		slog.AnyValue(&client).Resolve().String() != "rolebook.Client" {
		t.Fatalf("unexpected Client formatting: %#v / %#v", client, &client)
	}
	if fmt.Sprintf("%#v", options) != "rolebook.Options" ||
		fmt.Sprintf("%#v", &options) != "rolebook.Options" ||
		slog.AnyValue(options).Resolve().String() != "rolebook.Options" ||
		slog.AnyValue(&options).Resolve().String() != "rolebook.Options" {
		t.Fatalf("unexpected Options formatting: %#v / %#v", options, &options)
	}
}

func TestRawRequestSurrogates(t *testing.T) {
	for _, escaped := range []string{`\udc00`, `\ud800`, `\ud800\ud800`, `\ud800\udc00`} {
		input := json.RawMessage(`{"resource":{"type":"document","id":"` + escaped + `"},"action":"read"}`)
		_, err := encodeRequest("AuthorizeRequest", input)
		if (err == nil) != (escaped == `\ud800\udc00`) {
			t.Fatalf("unexpected validation for %s: %v", escaped, err)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func response(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}
}
func testClient(t *testing.T, f roundTripFunc, attempts int) *Client {
	t.Helper()
	c, e := NewClient(Options{BaseURL: "https://example.test/api", HTTPClient: &http.Client{Transport: f}, MaxAttempts: attempts})
	if e != nil {
		t.Fatal(e)
	}
	return c
}
func TestSchemaMatchesServer(t *testing.T) {
	raw, e := os.ReadFile("../../packages/http/openapi.json")
	if os.IsNotExist(e) {
		t.Skip("server source is not in installed module")
	}
	if e != nil {
		t.Fatal(e)
	}
	var doc struct {
		Components struct {
			Schemas map[string]any `json:"schemas"`
		} `json:"components"`
	}
	if e = json.Unmarshal(raw, &doc); e != nil {
		t.Fatal(e)
	}
	if !reflect.DeepEqual(doc.Components.Schemas, schemas) {
		t.Fatal("response-schema.json differs from server OpenAPI; refresh snapshot")
	}
}
func TestDecisionAndInvalidSuccess(t *testing.T) {
	for _, body := range []string{`null`, `{}`, `{"allowed":false,"allowed":true,"code":"ALLOWED"}`, `{"allowed":true}`, `{"allowed":"true","code":"ALLOWED"}`, `{"allowed":true,"code":"FORBIDDEN"}`, `{"allowed":null,"code":"ALLOWED"}`, `{"allowed":true,"code":"ALLOWED"} trailing`} {
		t.Run(body, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, body), nil }, 1)
			d, e := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
			var invalid *ProtocolError
			if !errors.As(e, &invalid) || d.Allowed {
				t.Fatalf("unsafe result %#v %v", d, e)
			}
		})
	}
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(200, `{"allowed":false,"code":"FORBIDDEN"}`), nil
	}, 1)
	d, e := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
	if e != nil || d.Allowed || d.Code != "FORBIDDEN" {
		t.Fatal(d, e)
	}
}
func TestDescribeAccessDetails(t *testing.T) {
	at := `"2025-01-01T00:00:00.000Z"`
	owner := `{"subject":{"type":"user","id":"owner"},"createdAt":` + at + `,"createdBy":{"type":"user","id":"owner"}}`
	details := `{"ok":true,"code":"DESCRIBED","access":{"direct":{"resource":{"type":"project","id":"1"},"sharingRevision":"7","owner":` + owner + `,"members":[{"subject":{"type":"user","id":"editor"},"role":"editor","createdAt":` + at + `,"createdBy":{"type":"user","id":"owner"}},{"subject":{"type":"user","id":"viewer"},"role":"legacy","roleUnavailable":true,"createdAt":` + at + `,"createdBy":{"type":"user","id":"owner"},"expiresAt":` + at + `}],"invitations":[{"id":"inv_1","recipient":{"type":"email","email":"a@example.test"},"role":"legacy","roleUnavailable":true,"expiresAt":` + at + `,"createdAt":` + at + `,"createdBy":{"type":"user","id":"owner"}}]},"inherited":[{"from":{"type":"folder","id":"folder_1"},"depth":1,"subject":{"type":"user","id":"editor"},"role":"viewer"}]}}`
	var path string
	c := testClient(t, func(r *http.Request) (*http.Response, error) {
		path = r.URL.Path
		return response(200, details), nil
	}, 1)
	out, e := c.DescribeAccessDetails(context.Background(), Ref{"project", "1"})
	if e != nil || !out.OK || out.Access == nil || out.Access.Direct == nil {
		t.Fatal(out, e)
	}
	if !strings.HasSuffix(path, "/sharing.describeAccessDetails") {
		t.Fatal("unexpected operation path", path)
	}
	members := out.Access.Direct.Members
	if members[0].RoleUnavailable || !members[1].RoleUnavailable || members[1].ExpiresAt == nil {
		t.Fatal("roleUnavailable not decoded", members)
	}
	if !out.Access.Direct.Invitations[0].RoleUnavailable || len(out.Access.Inherited) != 1 {
		t.Fatal("details not decoded", out.Access)
	}
	// A denial is a result; a flat description has an empty inherited list.
	for body, ok := range map[string]bool{
		`{"ok":false,"code":"NOT_FOUND_OR_DENIED"}`: false,
		`{"ok":true,"code":"DESCRIBED","access":{"direct":{"resource":{"type":"project","id":"1"},"sharingRevision":"7","owner":` + owner + `,"members":[]},"inherited":[]}}`: true,
	} {
		c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, body), nil }, 1)
		out, e := c.DescribeAccessDetails(context.Background(), Ref{"project", "1"})
		if e != nil || out.OK != ok {
			t.Fatal(body, out, e)
		}
	}
	// roleUnavailable: false is not valid, and the flag is never valid on the older operation.
	dirty := strings.Replace(details, `"role":"editor"`, `"role":"editor","roleUnavailable":false`, 1)
	c = testClient(t, func(*http.Request) (*http.Response, error) { return response(200, dirty), nil }, 1)
	if _, e := c.DescribeAccessDetails(context.Background(), Ref{"project", "1"}); e == nil {
		t.Fatal("roleUnavailable false must fail closed")
	}
	legacy := `{"ok":true,"code":"DESCRIBED","access":{"resource":{"type":"project","id":"1"},"sharingRevision":"7","owner":` + owner + `,"members":[{"subject":{"type":"user","id":"viewer"},"role":"legacy","roleUnavailable":true,"createdAt":` + at + `,"createdBy":{"type":"user","id":"owner"}}]}}`
	c = testClient(t, func(*http.Request) (*http.Response, error) { return response(200, legacy), nil }, 1)
	if _, e := c.DescribeAccess(context.Background(), Ref{"project", "1"}); e == nil {
		t.Fatal("a direct flag must fail the older operation's closed schema")
	}
	// An older server's 404 surfaces as UNKNOWN_OPERATION.
	c = testClient(t, func(*http.Request) (*http.Response, error) {
		return response(404, `{"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation"}}`), nil
	}, 1)
	_, e = c.DescribeAccessDetails(context.Background(), Ref{"project", "1"})
	var httpErr *HTTPError
	if !errors.As(e, &httpErr) || httpErr.Status != 404 || httpErr.Code != "UNKNOWN_OPERATION" {
		t.Fatal("expected UNKNOWN_OPERATION", e)
	}
}
func TestRetryCapturesHeadersBodyAndKey(t *testing.T) {
	calls, headers := 0, 0
	var bodies []string
	var auth []string
	c := testClient(t, func(r *http.Request) (*http.Response, error) {
		calls++
		b, _ := io.ReadAll(r.Body)
		bodies = append(bodies, string(b))
		auth = append(auth, r.Header.Get("Authorization"))
		if calls == 1 {
			return response(502, "gateway"), nil
		}
		return response(200, `{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"2"}`), nil
	}, 2)
	c.provider = func(context.Context) (http.Header, error) {
		headers++
		return http.Header{"Authorization": {"Bearer captured"}}, nil
	}
	result, e := c.GrantRole(context.Background(), GrantRoleInput{MutationInput: MutationInput{Ref{"project", "1"}, "saved-intent"}, Subject: Ref{"user", "bob"}, Role: "viewer"})
	if e != nil || result.Code != "ALREADY_APPLIED" || headers != 1 || calls != 2 || bodies[0] != bodies[1] || auth[0] != auth[1] {
		t.Fatal(result, e, calls, headers, bodies, auth)
	}
}
func TestNoRetryDefaultOrDomainRefusals(t *testing.T) {
	for _, status := range []int{200, 401, 500} {
		calls := 0
		c := testClient(t, func(*http.Request) (*http.Response, error) {
			calls++
			if status == 200 {
				return response(200, `{"ok":false,"code":"CONFLICT"}`), nil
			}
			return response(status, `{"error":{"code":"INTERNAL","message":"private detail"}}`), nil
		}, 1)
		_, e := c.RevokeMember(context.Background(), RevokeMemberInput{MutationInput: MutationInput{Ref{"project", "1"}, "key"}, Subject: Ref{"user", "bob"}})
		if calls != 1 {
			t.Fatal(calls)
		}
		if status == 200 && e != nil {
			t.Fatal(e)
		}
		if status != 200 {
			var he *HTTPError
			if !errors.As(e, &he) || strings.Contains(e.Error(), "private detail") {
				t.Fatal(e)
			}
		}
	}
}
func TestCallerKeyRequiredAndTypedNil(t *testing.T) {
	c := testClient(t, func(*http.Request) (*http.Response, error) { t.Fatal("must not send"); return nil, nil }, 3)
	if _, e := c.GrantRole(context.Background(), GrantRoleInput{}); e == nil {
		t.Fatal("accepted empty key")
	}
	for _, input := range []Command{(*GrantRoleInput)(nil), (*LeaveInput)(nil)} {
		if _, e := c.Execute(context.Background(), input); e == nil {
			t.Fatal("accepted nil")
		}
	}
}
func TestExpiryAndAllMutationKinds(t *testing.T) {
	var commands []map[string]any
	c := testClient(t, func(r *http.Request) (*http.Response, error) {
		var b struct {
			Command map[string]any `json:"command"`
		}
		json.NewDecoder(r.Body).Decode(&b)
		commands = append(commands, b.Command)
		return response(200, `{"ok":false,"code":"FORBIDDEN"}`), nil
	}, 1)
	base := MutationInput{Ref{"project", "1"}, "intent"}
	subject := Ref{"user", "bob"}
	date := time.Date(2026, 11, 8, 1, 2, 3, 123456789, time.FixedZone("offset", 3600))
	inputs := []Command{
		GrantRoleInput{base, subject, "viewer", &date},
		ChangeRoleInput{base, subject, "viewer", nil},
		ChangeRoleInput{base, subject, "viewer", ClearExpiry()},
		ChangeRoleInput{base, subject, "viewer", SetExpiry(date)},
		RevokeMemberInput{base, subject},
		TransferOwnershipInput{base, subject, "viewer"},
		IssueInvitationInput{base, SubjectRecipient(subject), "viewer", date, &date},
		AcceptInvitationInput{base, "secret"},
		RevokeInvitationInput{base, "invitation"},
		LeaveInput{base},
	}
	for _, input := range inputs {
		if _, e := c.Execute(context.Background(), input); e != nil {
			t.Fatal(e)
		}
	}
	if commands[0]["expiresAt"] != "2026-11-08T00:02:03.123Z" {
		t.Fatal(commands[0])
	}
	if _, ok := commands[1]["expiresAt"]; ok {
		t.Fatal("omission lost")
	}
	if v, ok := commands[2]["expiresAt"]; !ok || v != nil {
		t.Fatal("null lost")
	}
	if commands[3]["expiresAt"] != commands[0]["expiresAt"] {
		t.Fatal("set expiry changed")
	}
	if commands[6]["membershipExpiresAt"] != commands[0]["expiresAt"] {
		t.Fatal("membership expiry changed")
	}
}
func TestLimitsCancellationAndRedirects(t *testing.T) {
	c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, strings.Repeat("x", 11)), nil }, 3)
	c.maxBytes = 10
	_, e := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
	var pe *ProtocolError
	if !errors.As(e, &pe) {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, e = c.Authorize(ctx, Ref{"project", "1"}, "read")
	var cancelled *TransportError
	if !errors.As(e, &cancelled) {
		t.Fatal("cancel ignored")
	}
	original := &http.Client{Timeout: time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return nil }}
	copied, e := NewClient(Options{BaseURL: "https://example.test", HTTPClient: original})
	if e != nil {
		t.Fatal(e)
	}
	if original.Timeout != time.Minute || original.CheckRedirect(nil, nil) != nil || copied.http.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("mutated caller client or permits redirects")
	}
}
func TestInvitationReplayAndMissingSecret(t *testing.T) {
	for _, body := range []string{`{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"2","invitation":{"id":"i","token":"secret"}}`, `{"ok":true,"code":"APPLIED","sharingRevision":"2"}`} {
		c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, body), nil }, 1)
		result, e := c.IssueInvitation(context.Background(), IssueInvitationInput{MutationInput: MutationInput{Ref{"project", "1"}, "key"}, Recipient: EmailRecipient("bob@example.com"), Role: "viewer", ExpiresAt: time.Now()})
		if e == nil || result.Invitation != nil {
			t.Fatal(result, e)
		}
	}
}

func TestCancellationInterruptsBackoff(t *testing.T) {
	calls := 0
	c := testClient(t, func(*http.Request) (*http.Response, error) { calls++; return nil, errors.New("offline") }, 3)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := c.Authorize(ctx, Ref{"project", "1"}, "read")
	if !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatal(err, calls)
	}
}
func TestDomainRefusalNotRetriedWhenEnabled(t *testing.T) {
	calls := 0
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		calls++
		return response(200, `{"ok":false,"code":"CONFLICT"}`), nil
	}, 3)
	result, err := c.RevokeMember(context.Background(), RevokeMemberInput{MutationInput: MutationInput{Ref{"project", "1"}, "key"}, Subject: Ref{"user", "viewer"}})
	if err != nil || result.OK || calls != 1 {
		t.Fatal(result, err, calls)
	}
}
func TestInvalidOptions(t *testing.T) {
	for _, base := range []string{
		"/relative", "ftp://example.test", "https://user:secret@example.test",
		"https://example.test?x=1", "https://example.test#fragment",
		"https://example.test#", "https://example.test?", "https://example.test/v1/scopes/alpha/decisions:check#",
	} {
		if _, err := NewDecisionClient(DecisionOptions{BaseURL: base, Token: "token"}); err == nil {
			t.Fatal("decision client accepted", base)
		}
		if _, err := NewClient(Options{BaseURL: base}); err == nil {
			t.Fatal("accepted", base)
		}
	}
	if _, err := NewClient(Options{BaseURL: "https://example.test", MaxResponseBytes: 1 << 62}); err == nil {
		t.Fatal("accepted unbounded response limit")
	}
}

// The Python, Go and Rust SDKs share one documented default response limit.
func TestDefaultResponseLimitIsFourMiB(t *testing.T) {
	c, err := NewClient(Options{BaseURL: "https://example.test"})
	if err != nil || c.maxBytes != 4<<20 {
		t.Fatal(err, c)
	}
}

func TestCookieAuthenticationIsCapturedAcrossRetries(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	endpoint, _ := url.Parse("https://example.test/api/v1/sharing.authorize")
	jar.SetCookies(endpoint, []*http.Cookie{{Name: "session", Value: "initial", Path: "/"}})
	var cookies []string
	original := &http.Client{Jar: jar, Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		cookies = append(cookies, req.Header.Get("Cookie"))
		if len(cookies) == 1 {
			res := response(502, "gateway")
			res.Header.Add("Set-Cookie", "session=changed; Path=/; Secure")
			return res, nil
		}
		return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
	})}
	c, err := NewClient(Options{BaseURL: "https://example.test/api", HTTPClient: original, MaxAttempts: 2, Headers: http.Header{"Cookie": {"explicit=kept"}}})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, err = c.Authorize(context.Background(), Ref{"project", "1"}, "read"); err != nil {
			t.Fatal(err)
		}
	}
	if len(cookies) != 3 || cookies[0] != "explicit=kept; session=initial" || cookies[1] != cookies[0] || cookies[2] != "explicit=kept; session=changed" {
		t.Fatalf("cookie snapshot or persistence failed: %#v", cookies)
	}
	if original.Jar != jar {
		t.Fatal("caller jar replaced")
	}
}

func TestHTTPErrorBodiesAreValidated(t *testing.T) {
	for _, body := range []string{
		`{"error":{"code":"UNKNOWN","message":"private"}}`,
		`{"error":{"code":"INTERNAL","code":"CSRF","message":"private"}}`,
		`{"error":{"code":"INTERNAL"}}`,
		`{"error":{"code":"INTERNAL","message":"private","issues":[{"path":"field"}]}}`,
		`{"error":{"code":"INTERNAL","message":"private","issues":null}}`,
		`<html>gateway failure</html>`,
	} {
		t.Run(body, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(401, body), nil }, 1)
			_, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
			var httpErr *HTTPError
			if !errors.As(err, &httpErr) || httpErr.Status != 401 || httpErr.Code != "UNEXPECTED_RESPONSE" || httpErr.Message != "" || httpErr.Issues != nil {
				t.Fatalf("malformed error body was trusted: %#v", httpErr)
			}
		})
	}
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(400, `{"error":{"code":"INVALID_REQUEST","message":"invalid body","issues":[{"path":"field","message":"required"}]}}`), nil
	}, 1)
	_, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 400 || httpErr.Code != "INVALID_REQUEST" || httpErr.Message != "invalid body" || len(httpErr.Issues) != 1 || httpErr.Issues[0].Path != "field" {
		t.Fatal(httpErr)
	}
}

func TestListingUnavailabilityIsTypedAndMalformedEnvelopesStayClosed(t *testing.T) {
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(503, `{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"Access listing unavailable","reason":"changed"}}`), nil
	}, 1)
	_, err := c.ListAccessible(context.Background(), ListRequest{Type: "project", Action: "read", Limit: 10})
	var unavailable *AccessListingUnavailableError
	if !errors.As(err, &unavailable) || unavailable.Status != 503 || unavailable.Reason != "changed" {
		t.Fatalf("listing unavailability was not typed: %#v", err)
	}
	for _, body := range []string{
		`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x"}}`,
		`{"error":{"code":"ACCESS_LISTING_UNAVAILABLE","message":"x","reason":"later"}}`,
		`{"error":{"code":"INTERNAL","message":"x","reason":"changed"}}`,
	} {
		t.Run(body, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(503, body), nil }, 1)
			_, err := c.ListAccessible(context.Background(), ListRequest{Type: "project", Action: "read", Limit: 10})
			var httpErr *HTTPError
			if !errors.As(err, &httpErr) || httpErr.Status != 503 || httpErr.Code != "UNEXPECTED_RESPONSE" {
				t.Fatalf("malformed listing unavailability was trusted: %#v", err)
			}
		})
	}
}

func hierarchyCalls() map[string]func(*Client) error {
	ctx := context.Background()
	return map[string]func(*Client) error{
		"authorize": func(c *Client) error {
			_, err := c.Authorize(ctx, Ref{"project", "1"}, "read")
			return err
		},
		"listAccessible": func(c *Client) error {
			_, err := c.ListAccessible(ctx, ListRequest{Type: "project", Action: "read", Limit: 10})
			return err
		},
		"grantRole": func(c *Client) error {
			_, err := c.GrantRole(ctx, GrantRoleInput{MutationInput: MutationInput{Ref{"project", "1"}, "k"}, Subject: Ref{"user", "bob"}, Role: "viewer"})
			return err
		},
	}
}

func TestHierarchyUnavailabilityIsTypedOnEveryOperation(t *testing.T) {
	body := `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"Hierarchy unavailable","reason":"quarantined"}}`
	for name, call := range hierarchyCalls() {
		t.Run(name, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(503, body), nil }, 1)
			err := call(c)
			var unavailable *HierarchyUnavailableError
			if !errors.As(err, &unavailable) || unavailable.Status != 503 || unavailable.Reason != "quarantined" || unavailable.Message != "Hierarchy unavailable" {
				t.Fatalf("hierarchy unavailability was not typed: %#v", err)
			}
			var listing *AccessListingUnavailableError
			var httpErr *HTTPError
			if errors.As(err, &listing) || errors.As(err, &httpErr) {
				t.Fatalf("hierarchy unavailability has another type: %#v", err)
			}
			if strings.Contains(err.Error(), "Hierarchy unavailable") {
				t.Fatalf("server message leaked into the error string: %q", err.Error())
			}
		})
	}
}

func TestHierarchyUnavailabilityKeepsTheExistingRetry(t *testing.T) {
	calls := 0
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return response(503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"budget_exhausted"}}`), nil
		}
		return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
	}, 2)
	d, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
	if err != nil || !d.Allowed || calls != 2 {
		t.Fatalf("retry changed: %#v %v %d", d, err, calls)
	}
}

func TestMalformedHierarchyEnvelopesStayClosed(t *testing.T) {
	cases := []struct {
		status int
		body   string
	}{
		{503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x"}}`},
		{503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"later"}}`},
		{503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"changed"}}`},
		{503, `{"error":{"code":"INTERNAL","message":"x","reason":"quarantined"}}`},
		{503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"quarantined","issues":[]}}`},
		{503, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"quarantined"},"extra":true}`},
		{500, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"corrupt"}}`},
		{400, `{"error":{"code":"HIERARCHY_UNAVAILABLE","message":"x","reason":"corrupt"}}`},
	}
	for _, tc := range cases {
		for name, call := range hierarchyCalls() {
			t.Run(name+" "+tc.body, func(t *testing.T) {
				c := testClient(t, func(*http.Request) (*http.Response, error) { return response(tc.status, tc.body), nil }, 1)
				err := call(c)
				var unavailable *HierarchyUnavailableError
				var httpErr *HTTPError
				if errors.As(err, &unavailable) || !errors.As(err, &httpErr) || httpErr.Status != tc.status || httpErr.Code != "UNEXPECTED_RESPONSE" {
					t.Fatalf("malformed hierarchy unavailability was trusted: %#v", err)
				}
			})
		}
	}
}

func TestHierarchyDomainRefusalsAreResultsNotErrors(t *testing.T) {
	for _, code := range []string{"HIERARCHY_UNAVAILABLE", "DELEGATION_UNAVAILABLE", "INHERITED_SCOPE_UNSUPPORTED", "POLICY_GENERATION_CHANGED", "TENANT_ROLES_CHANGED", "POLICY_UNAVAILABLE", "SHARING_REVISION_CHANGED"} {
		t.Run(code, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) {
				return response(200, `{"ok":false,"code":"`+code+`"}`), nil
			}, 1)
			result, err := c.GrantRole(context.Background(), GrantRoleInput{MutationInput: MutationInput{Ref{"project", "1"}, "k"}, Subject: Ref{"user", "bob"}, Role: "viewer"})
			if err != nil || result.OK || result.Code != code || result.SharingRevision != "" || result.Invitation != nil {
				t.Fatalf("domain refusal was not an ordinary result: %#v %v", result, err)
			}
		})
	}
	for _, body := range []string{`{"ok":false,"code":"HIERARCHY_UNAVAILABLE","reason":"quarantined"}`, `{"ok":false,"code":"SOMETHING_ELSE"}`} {
		t.Run(body, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, body), nil }, 1)
			_, err := c.GrantRole(context.Background(), GrantRoleInput{MutationInput: MutationInput{Ref{"project", "1"}, "k"}, Subject: Ref{"user", "bob"}, Role: "viewer"})
			var invalid *ProtocolError
			if !errors.As(err, &invalid) {
				t.Fatalf("off-contract refusal was accepted: %v", err)
			}
		})
	}
}

func TestInvalidHeadersFailBeforeSending(t *testing.T) {
	for _, headers := range []http.Header{{"Authorization": {"Bearer secret\r\nInjected: value"}}, {"Bad Header": {"value"}}, {"X-Value": {"bad\x00value"}}} {
		if _, err := NewClient(Options{BaseURL: "https://example.test", Headers: headers}); err == nil {
			t.Fatal("accepted invalid configured headers")
		}
		calls, providers := 0, 0
		c := testClient(t, func(*http.Request) (*http.Response, error) { calls++; return nil, errors.New("must not send") }, 3)
		c.provider = func(context.Context) (http.Header, error) { providers++; return headers, nil }
		_, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
		var transport *TransportError
		if err == nil || errors.As(err, &transport) || calls != 0 || providers != 1 {
			t.Fatal("configuration failure was retried or misclassified", err, calls, providers)
		}
	}
}

// Requests are checked against the same contract as the Python and Rust SDKs before any I/O.
// encoding/json would otherwise rewrite invalid UTF-8 to U+FFFD and ask about a different ID.
func TestInvalidRequestsFailBeforeSending(t *testing.T) {
	calls, providers := 0, 0
	c := testClient(t, func(*http.Request) (*http.Response, error) { calls++; return nil, errors.New("must not send") }, 3)
	c.provider = func(context.Context) (http.Header, error) { providers++; return nil, nil }
	ctx := context.Background()
	base := MutationInput{Ref{"project", "1"}, "key"}
	subject := Ref{"user", "bob"}
	long := strings.Repeat("😀", 65) // 130 UTF-16 code units
	checks := map[string]func() error{
		"invalid UTF-8 id":     func() error { _, e := c.Authorize(ctx, Ref{"project", "p\xff1"}, "read"); return e },
		"invalid UTF-8 action": func() error { _, e := c.Authorize(ctx, Ref{"project", "1"}, "re\xc3ad"); return e },
		"surrogate half id":    func() error { _, e := c.Authorize(ctx, Ref{"project", "\xed\xa0\x80"}, "read"); return e },
		"empty ref":            func() error { _, e := c.Authorize(ctx, Ref{}, "read"); return e },
		"long ref id":          func() error { _, e := c.Permissions(ctx, Ref{"project", long}); return e },
		"long ref type":        func() error { _, e := c.DescribeAccess(ctx, Ref{long, "1"}); return e },
		"zero list limit": func() error {
			_, e := c.ListAccessible(ctx, ListRequest{Type: "project", Action: "read"})
			return e
		},
		"large list limit": func() error {
			_, e := c.ListAccessible(ctx, ListRequest{Type: "project", Action: "read", Limit: 101})
			return e
		},
		"invalid UTF-8 cursor": func() error {
			_, e := c.ListAccessible(ctx, ListRequest{Type: "project", Action: "read", Limit: 1, Cursor: "\xff"})
			return e
		},
		"zero audit limit": func() error { _, e := c.AuditHistory(ctx, AuditRequest{Resource: Ref{"project", "1"}}); return e },
		"invalid UTF-8 subject": func() error {
			_, e := c.GrantRole(ctx, GrantRoleInput{MutationInput: base, Subject: Ref{"user", "b\xffob"}, Role: "viewer"})
			return e
		},
		"empty role": func() error {
			_, e := c.GrantRole(ctx, GrantRoleInput{MutationInput: base, Subject: subject})
			return e
		},
		"long role": func() error {
			_, e := c.ChangeRole(ctx, ChangeRoleInput{MutationInput: base, Subject: subject, Role: long})
			return e
		},
		"invalid UTF-8 key": func() error {
			_, e := c.RevokeMember(ctx, RevokeMemberInput{MutationInput{Ref{"project", "1"}, "k\xffey"}, subject})
			return e
		},
		"empty mutation resource": func() error {
			_, e := c.RevokeMember(ctx, RevokeMemberInput{MutationInput{Ref{}, "key"}, subject})
			return e
		},
		"empty email": func() error {
			_, e := c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base, Recipient: EmailRecipient(""), Role: "viewer", ExpiresAt: time.Now()})
			return e
		},
		"invalid UTF-8 email": func() error {
			_, e := c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base, Recipient: EmailRecipient("b\xff@example.com"), Role: "viewer", ExpiresAt: time.Now()})
			return e
		},
		"subject recipient without ref": func() error {
			_, e := c.IssueInvitation(ctx, IssueInvitationInput{MutationInput: base, Recipient: Recipient{Type: "subject"}, Role: "viewer", ExpiresAt: time.Now()})
			return e
		},
		"invalid UTF-8 token": func() error { _, e := c.AcceptInvitation(ctx, AcceptInvitationInput{base, "tok\xffen"}); return e },
		"empty invitation id": func() error { _, e := c.RevokeInvitation(ctx, RevokeInvitationInput{base, ""}); return e },
	}
	for name, check := range checks {
		t.Run(name, func(t *testing.T) {
			err := check()
			var transport *TransportError
			if !errors.Is(err, ErrInvalidRequest) || errors.As(err, &transport) {
				t.Fatalf("invalid request was not rejected locally: %v", err)
			}
		})
	}
	if calls != 0 || providers != 0 {
		t.Fatalf("invalid requests reached credentials or the network: calls=%d providers=%d", calls, providers)
	}
}

// Wire dates match the server decoder and the Python and Rust SDKs: RFC 3339 with an upper-case
// T and Z or a numeric offset, and no fraction or one to three fractional digits.
func TestDateTimeFormatMatchesOtherSDKs(t *testing.T) {
	schema := schemas["DateTime"]
	for _, value := range []string{"2025-01-02T00:00:00Z", "2025-01-02T00:00:00.1Z", "2025-01-02T00:00:00.12Z", "2025-01-02T00:00:00.123Z", "2025-01-02T03:04:05.123+01:00", "2025-01-02T03:04:05-05:30"} {
		if !matches(schema, value) {
			t.Error("rejected valid date", value)
		}
	}
	for _, value := range []string{"2025-01-02T00:00:00.1234Z", "2025-01-02T00:00:00.123456789Z", "2025-01-02T00:00:00.Z", "2025-01-02t00:00:00Z", "2025-01-02T00:00:00z", "2025-01-02 00:00:00Z", "2025-01-02T00:00:00", "2025-01-02T00:00:60Z", "2025-02-30T00:00:00Z", "2025-01-02T00:00:00+0100", "+12025-01-02T00:00:00Z", " 2025-01-02T00:00:00Z"} {
		if matches(schema, value) {
			t.Error("accepted invalid date", value)
		}
	}
}

// Arrays and objects may nest 64 levels, the top-level value counting as one, as in
// @rolebook/http's parseStrictJson and the Python SDK, whether or not the innermost one is empty.
func TestResponseNestingBoundIs64Levels(t *testing.T) {
	shapes := []func(int) string{
		func(n int) string { return strings.Repeat("[", n) + strings.Repeat("]", n) },
		func(n int) string { return strings.Repeat(`{"a":`, n-1) + "{}" + strings.Repeat("}", n-1) },
		func(n int) string { return strings.Repeat("[", n) + "0" + strings.Repeat("]", n) },
		func(n int) string { return strings.Repeat(`{"a":`, n) + "0" + strings.Repeat("}", n) },
	}
	nesting := "rolebook: invalid response: invalid JSON, duplicate keys, or excessive nesting"
	for _, shape := range shapes {
		if err := validateSchema("AuthorizeResult", []byte(shape(64))); err == nil || err.Error() == nesting {
			t.Errorf("64 levels: got %v, want a schema mismatch", err)
		}
		if err := validateSchema("AuthorizeResult", []byte(shape(65))); err == nil || err.Error() != nesting {
			t.Errorf("65 levels: got %v, want the nesting error", err)
		}
	}
}

func TestExecuteIfUnchanged(t *testing.T) {
	cmd := RevokeMemberInput{MutationInput{Ref{"project", "1"}, "k"}, Ref{"user", "bob"}}
	for _, tc := range []struct {
		status               int
		revision, code, body string
	}{
		{200, "0", "APPLIED", `{"ok":true,"code":"APPLIED","sharingRevision":"13"}`},
		{200, "12", "ALREADY_APPLIED", `{"ok":true,"code":"ALREADY_APPLIED","sharingRevision":"13"}`},
		{200, "r1", "SHARING_REVISION_CHANGED", `{"ok":false,"code":"SHARING_REVISION_CHANGED"}`},
		{404, "rev-abc_1", "UNKNOWN_OPERATION", `{"error":{"code":"UNKNOWN_OPERATION","message":"Unavailable"}}`},
		{200, "0042", "unexpected invitation", `{"ok":true,"code":"APPLIED","sharingRevision":"13","invitation":{"id":"i","token":"secret"}}`},
	} {
		t.Run(tc.code, func(t *testing.T) {
			calls := 0
			c := testClient(t, func(r *http.Request) (*http.Response, error) {
				calls++
				var body map[string]any
				want := map[string]any{
					"expectedSharingRevision": tc.revision,
					"command": map[string]any{
						"kind": "revokeMember", "idempotencyKey": "k",
						"resource": map[string]any{"type": "project", "id": "1"},
						"subject":  map[string]any{"type": "user", "id": "bob"},
					},
				}
				if r.URL.Path != "/api/v1/sharing.executeIfUnchanged" || json.NewDecoder(r.Body).Decode(&body) != nil || !reflect.DeepEqual(body, want) {
					t.Fatalf("unexpected request %s %#v", r.URL.Path, body)
				}
				return response(tc.status, tc.body), nil
			}, 3)
			for _, revision := range []string{"", strings.Repeat("1", 129), strings.Repeat("😀", 65), "\xff"} {
				if _, err := c.ExecuteIfUnchanged(context.Background(), cmd, revision); !errors.Is(err, ErrInvalidRequest) {
					t.Fatal(revision, err)
				}
			}
			if calls != 0 {
				t.Fatalf("sent %d invalid requests", calls)
			}
			result, err := c.ExecuteIfUnchanged(context.Background(), cmd, tc.revision)
			if tc.status == 404 {
				var failure *HTTPError
				if !errors.As(err, &failure) || failure.Status != 404 || failure.Code != tc.code {
					t.Fatal(err)
				}
			} else if tc.code == "unexpected invitation" {
				var failure *ProtocolError
				if !errors.As(err, &failure) {
					t.Fatal(err)
				}
			} else {
				success := tc.code != "SHARING_REVISION_CHANGED"
				if err != nil || result.Code != tc.code || result.OK != success || (success && result.SharingRevision != "13") {
					t.Fatal(result, err)
				}
			}
			if calls != 1 {
				t.Fatalf("sent %d requests", calls)
			}
		})
	}
}

func TestAuditUnavailable(t *testing.T) {
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(503, `{"error":{"code":"AUDIT_UNAVAILABLE","message":"Decision audit unavailable"}}`), nil
	}, 1)
	var unavailable *AuditUnavailableError
	if err := hierarchyCalls()["authorize"](c); !errors.As(err, &unavailable) || unavailable.Status != 503 {
		t.Fatalf("expected audit failure: %v", err)
	}
}

func TestDelegatedWire(t *testing.T) {
	raw, err := os.ReadFile("../../packages/http/tests/fixtures/delegated-wire.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases map[string]struct {
		Request   json.RawMessage
		Responses []json.RawMessage
	}
	if err = json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for name, entry := range cases {
		t.Run(name, func(t *testing.T) {
			type example struct {
				status   int
				answer   json.RawMessage
				protocol bool
			}
			var examples []example
			if name == "narrow" {
				examples = append(examples, example{503, json.RawMessage(`{}`), false})
			}
			for _, answer := range entry.Responses {
				examples = append(examples, example{200, answer, false})
			}
			malformed := map[string]any{}
			json.Unmarshal(entry.Responses[0], &malformed)
			malformed["unexpected"] = true
			bad, _ := json.Marshal(malformed)
			examples = append(examples, example{200, bad, true}, example{404, json.RawMessage(`{"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation"}}`), false}, example{404, json.RawMessage(`{"error":{"code":"UNKNOWN_OPERATION","message":"Unknown operation","extra":1}}`), true})
			for _, e := range examples {
				calls := 0
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls++
					if r.URL.Path != "/v1/sharing.delegated."+name {
						t.Error(r.URL.Path)
					}
					var got, want any
					json.NewDecoder(r.Body).Decode(&got)
					json.Unmarshal(entry.Request, &want)
					if !reflect.DeepEqual(got, want) {
						t.Error("wrong request")
					}
					w.WriteHeader(e.status)
					w.Write(e.answer)
				}))
				client, err := NewClient(Options{BaseURL: server.URL, MaxAttempts: 3})
				if err != nil {
					t.Fatal(err)
				}
				method := reflect.ValueOf(client).MethodByName("Delegated" + strings.ToUpper(name[:1]) + name[1:])
				arg := reflect.New(method.Type().In(1))
				if err := json.Unmarshal(entry.Request, arg.Interface()); err != nil {
					t.Fatal(err)
				}
				result := method.Call([]reflect.Value{reflect.ValueOf(context.Background()), arg.Elem()})
				server.Close()
				if calls != 1 {
					t.Fatalf("got %d calls", calls)
				}
				if result[1].IsNil() {
					actual, err := json.Marshal(result[0].Interface())
					if err != nil {
						t.Fatal(err)
					}
					var got, want map[string]any
					json.Unmarshal(actual, &got)
					json.Unmarshal(e.answer, &want)
					for key, value := range want {
						if !reflect.DeepEqual(got[key], value) {
							t.Errorf("field %s: got %v, want %v", key, got[key], value)
						}
					}
				}
				got, _ := result[1].Interface().(error)
				var protocol *ProtocolError
				var remote *HTTPError
				if e.status == 503 {
					if !errors.As(got, &remote) || remote.Status != 503 {
						t.Fatal(got)
					}
				} else if e.protocol && e.status == 404 {
					if !errors.As(got, &remote) || remote.Code != "UNEXPECTED_RESPONSE" {
						t.Fatal(got)
					}
				} else if e.protocol {
					if !errors.As(got, &protocol) {
						t.Fatalf("expected protocol error, got %v", got)
					}
				} else if e.status == 404 {
					if !errors.As(got, &remote) || remote.Code != "UNKNOWN_OPERATION" {
						t.Fatal(got)
					}
				} else if got != nil {
					t.Fatal(got)
				}
			}
		})
	}
}

func TestResourceWideGrantOmitsUnspecifiedExactFields(t *testing.T) {
	data, err := json.Marshal(GrantFields{ResourceWide: true})
	if err != nil || string(data) != `{"resourceWide":true}` {
		t.Fatalf("unexpected fields: %s (%v)", data, err)
	}
	var value any
	if err := json.Unmarshal(data, &value); err != nil || !matches(schemas["GrantFields"], value) {
		t.Fatal("invalid grant fields")
	}
}

func TestDelegatedNarrowTransportNeverReplaysEvenWithIdempotencyHeaders(t *testing.T) {
	hops := int64(0)
	req := DelegatedNarrowRequest{
		GrantID:          "grant_1",
		ExpectedRevision: 1,
		MaxOnwardHops:    &hops,
	}

	var sawGetBody bool
	mockClient := testClient(t, func(r *http.Request) (*http.Response, error) {
		sawGetBody = r.GetBody != nil
		return response(200, `{"ok":true,"code":"APPLIED","grantId":"grant_1"}`), nil
	}, 5)
	if _, err := mockClient.DelegatedNarrow(context.Background(), req); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if sawGetBody {
		t.Fatal("sharing.delegated.narrow request set GetBody, allowing http.Transport replay")
	}

	var narrowHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/sharing.authorize") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"allowed":true,"code":"ALLOWED"}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/v1/sharing.delegated.narrow") {
			narrowHits.Add(1)
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	c, err := NewClient(Options{
		BaseURL:     srv.URL,
		HTTPClient:  srv.Client(),
		MaxAttempts: 5,
		Headers: http.Header{
			"Idempotency-Key":   {"idem-key-1"},
			"X-Idempotency-Key": {"idem-key-1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Authorize(context.Background(), Ref{"document", "doc_1"}, "read"); err != nil {
		t.Fatalf("warm keep-alive failed: %v", err)
	}
	res, err := c.DelegatedNarrow(context.Background(), req)
	var transportErr *TransportError
	if !errors.As(err, &transportErr) {
		t.Fatalf("expected *TransportError, got res=%#v err=%v", res, err)
	}
	if res != (GrantWriteResult{}) {
		t.Fatalf("expected zero GrantWriteResult on error, got %#v", res)
	}
	if hits := narrowHits.Load(); hits != 1 {
		t.Fatalf("expected exactly 1 narrow attempt on dropped keep-alive connection, got %d", hits)
	}
}

func TestPermissionsRejectsInconsistentEvaluation(t *testing.T) {
	resource := Ref{"project", "p1"}
	for name, change := range map[string]func(*ResourcePermissions){
		"type": func(p *ResourcePermissions) { p.Resource.Type = "folder" },
		"id":   func(p *ResourcePermissions) { p.Resource.ID = "p2" },
		"wrong key": func(p *ResourcePermissions) {
			delete(p.Allowed, "edit")
			p.Allowed["write"] = false
		},
		"extra decision": func(p *ResourcePermissions) { delete(p.Allowed, "edit") },
		"wrong value":    func(p *ResourcePermissions) { p.Allowed["edit"] = true },
		"all false": func(p *ResourcePermissions) {
			p.Allowed["read"] = false
			p.Decisions["read"] = FieldDecision{Allowed: false}
		},
	} {
		t.Run(name, func(t *testing.T) {
			p := &ResourcePermissions{
				Resource: resource, SharingRevision: "1",
				Allowed:   map[string]bool{"read": true, "edit": false},
				Decisions: map[string]FieldDecision{"read": {Allowed: true}, "edit": {Allowed: false}},
			}
			change(p)
			body, err := json.Marshal(PermissionsResult{OK: true, Code: "EVALUATED", Permissions: p})
			if err != nil {
				t.Fatal(err)
			}
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(200, string(body)), nil }, 1)
			result, err := c.Permissions(context.Background(), resource)
			var protocol *ProtocolError
			if !errors.As(err, &protocol) || result.OK || result.Permissions != nil {
				t.Fatal(result, err)
			}
		})
	}
}

func TestHeaderProviderOverlaysStaticHeadersPerOperation(t *testing.T) {
	var supplied http.Header
	var got http.Header
	client, err := NewClient(Options{
		BaseURL:        "https://example.test",
		Headers:        http.Header{"Authorization": {"Bearer static"}, "X-Mode": {"static"}},
		HeaderProvider: func(context.Context) (http.Header, error) { return supplied, nil },
		HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			got = r.Header
			return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
		})},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"override", "static"} {
		supplied = http.Header{}
		if mode == "override" {
			supplied.Set("X-Mode", mode)
		}
		if _, err := client.Authorize(context.Background(), Ref{"project", "p1"}, "read"); err != nil {
			t.Fatal(err)
		}
		if got.Get("Authorization") != "Bearer static" || !reflect.DeepEqual(got.Values("X-Mode"), []string{mode}) {
			t.Fatal(got)
		}
	}
}

func TestTransportCannotReplayWithinAnAttempt(t *testing.T) {
	for _, attempts := range []int{1, 2} {
		t.Run(fmt.Sprint(attempts), func(t *testing.T) {
			var hits atomic.Int32
			var warmAddr string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				if r.URL.Path == "/v1/sharing.authorize" {
					warmAddr = r.RemoteAddr
					_, _ = io.WriteString(w, `{"allowed":true,"code":"ALLOWED"}`)
					return
				}
				if hits.Add(1) == 1 && r.RemoteAddr != warmAddr {
					t.Error("first attempt did not reuse the warm connection")
				}
				if r.Header.Get("Idempotency-Key") != "saved" {
					t.Error("missing idempotency header")
				}
				panic(http.ErrAbortHandler)
			}))
			defer srv.Close()
			c, err := NewClient(Options{BaseURL: srv.URL, HTTPClient: srv.Client(), MaxAttempts: attempts,
				Headers: http.Header{"Idempotency-Key": {"saved"}}})
			if err != nil {
				t.Fatal(err)
			}
			resource := Ref{"project", "p1"}
			if _, err := c.Authorize(context.Background(), resource, "read"); err != nil {
				t.Fatal(err)
			}
			_, err = c.Permissions(context.Background(), resource)
			var transport *TransportError
			if !errors.As(err, &transport) || int(hits.Load()) != attempts {
				t.Fatalf("got %d requests and %v, want %d requests and transport failure", hits.Load(), err, attempts)
			}
		})
	}
}
