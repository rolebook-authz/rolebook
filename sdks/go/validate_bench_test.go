package rolebook

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const benchAt = `"2025-01-01T00:00:00.000Z"`

func benchDetails(rows int) string {
	members := make([]string, rows)
	inherited := make([]string, rows)
	for i := range members {
		members[i] = fmt.Sprintf(`{"subject":{"type":"user","id":"user_%d"},"role":"editor","createdAt":%s,"createdBy":{"type":"user","id":"owner"}}`, i, benchAt)
		inherited[i] = fmt.Sprintf(`{"from":{"type":"folder","id":"folder_1"},"depth":1,"subject":{"type":"user","id":"user_%d"},"role":"viewer"}`, i)
	}
	return `{"ok":true,"code":"DESCRIBED","access":{"direct":{"resource":{"type":"project","id":"1"},"sharingRevision":"7","owner":{"subject":{"type":"user","id":"owner"},"createdAt":` + benchAt + `,"createdBy":{"type":"user","id":"owner"}},"members":[` +
		strings.Join(members, ",") + `],"invitations":[]},"inherited":[` + strings.Join(inherited, ",") + `]}}`
}

func benchAudit(rows int) string {
	events := make([]string, rows)
	for i := range events {
		events[i] = fmt.Sprintf(`{"id":"event_%d","tenantId":"tenant","resourceType":"project","resourceId":"1","actor":{"type":"user","id":"owner"},"action":"member.granted","subject":{"type":"user","id":"user_%d"},"occurredAt":%s}`, i, i, benchAt)
	}
	return `{"ok":true,"code":"LISTED","page":{"resource":{"type":"project","id":"1"},"events":[` + strings.Join(events, ",") + `],"exhausted":true}}`
}

func benchClient(b *testing.B, status int, body string) *Client {
	b.Helper()
	c, err := NewClient(Options{BaseURL: "https://example.test/api", HTTPClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return response(status, body), nil
	})}})
	if err != nil {
		b.Fatal(err)
	}
	return c
}

func BenchmarkAuthorize(b *testing.B) {
	c := benchClient(b, 200, `{"allowed":true,"code":"ALLOWED"}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if out, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read"); err != nil || !out.Allowed {
			b.Fatal(out, err)
		}
	}
}

func BenchmarkDescribeAccessDetailsLarge(b *testing.B) {
	body := benchDetails(500)
	c := benchClient(b, 200, body)
	b.SetBytes(int64(len(body)))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if out, err := c.DescribeAccessDetails(context.Background(), Ref{"project", "1"}); err != nil || !out.OK {
			b.Fatal(err)
		}
	}
}

func BenchmarkAuditHistory(b *testing.B) {
	body := benchAudit(100)
	c := benchClient(b, 200, body)
	b.SetBytes(int64(len(body)))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if out, err := c.AuditHistory(context.Background(), AuditRequest{Resource: Ref{"project", "1"}, Limit: 100}); err != nil || !out.OK {
			b.Fatal(err)
		}
	}
}

// The body matches no fixed inspection failure, so it is checked against that schema and Error.
func BenchmarkExplainErrorFallthrough(b *testing.B) {
	c := benchClient(b, 400, `{"error":{"code":"INVALID_REQUEST","message":"invalid body","issues":[{"path":"field","message":"required"}]}}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_, err := c.Explain(context.Background(), ExplainRequest{Resource: Ref{"project", "1"}, Action: "read"})
		var failure *HTTPError
		if !errors.As(err, &failure) || failure.Code != "INVALID_REQUEST" {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidate(b *testing.B) {
	raw := []byte(`{"allowed":true,"code":"ALLOWED"}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if err := validate("sharing.authorize", raw); err != nil {
			b.Fatal(err)
		}
	}
}
