// Package httpserver demonstrates remote Sharing enforcement, not local policy evaluation.
package httpserver

import (
	rolebook "github.com/rolebook-authz/rolebook/sdks/go"
	"net/http"
	"time"
)

// Authenticate verifies the host session and returns its own Sharing bearer token.
// An empty token means unauthenticated. Never derive authority from unverified
// actor/tenant headers or substitute a privileged service-account credential.
type Authenticate func(*http.Request) string

// RequireRead protects a project's read route. Mount after routing has populated
// projectID (net/http PathValue, or a chi URLParam closure). No chi dependency is needed.
func RequireRead(baseURL string, authenticate Authenticate, projectID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token := authenticate(r)
			if token == "" {
				http.Error(w, "Authentication required", http.StatusUnauthorized)
				return
			}
			client, err := rolebook.NewClient(rolebook.Options{BaseURL: baseURL, Headers: http.Header{"Authorization": {"Bearer " + token}}, Timeout: 3 * time.Second})
			if err != nil {
				http.Error(w, "Authorization service unavailable", http.StatusServiceUnavailable)
				return
			}
			// Only the ID is selected by the URL. Sharing loads authoritative tenant-scoped
			// resource facts. Neither resource type nor action comes from request headers.
			decision, err := client.Authorize(r.Context(), rolebook.Ref{Type: "project", ID: projectID(r)}, "read")
			if err != nil {
				http.Error(w, "Authorization service unavailable", http.StatusServiceUnavailable)
				return
			}
			if !decision.Allowed || decision.Code != "ALLOWED" {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
