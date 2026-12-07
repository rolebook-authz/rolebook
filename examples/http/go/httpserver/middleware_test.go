package httpserver

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestRealSharing(t *testing.T) {
	base := os.Getenv("ROLEBOOK_TEST_URL")
	if base == "" {
		t.Fatal("ROLEBOOK_TEST_URL must point to sdks/tests/server.ts")
	}
	sessions := map[string]string{"Bearer host-owner": "token-owner", "Bearer host-viewer": "token-viewer", "Bearer broken": "invalid"}
	authenticate := func(r *http.Request) string { return sessions[r.Header.Get("Authorization")] }
	for _, tc := range []struct {
		auth, id, scenario string
		status             int
	}{
		{"Bearer host-owner", "project_1", "go-recipe", 200},
		{"Bearer host-viewer", "project_1", "go-recipe", 200},
		{"Bearer host-viewer", "project_2", "go-recipe", 403},
		{"Bearer host-owner", "missing", "go-recipe", 403},
		{"", "project_1", "go-recipe", 401},
		{"Bearer forged", "project_1", "go-recipe", 401},
		{"Bearer broken", "project_1", "go-recipe", 503},
		{"Bearer host-owner", "project_1", "go-recipe-unavailable", 503},
		{"Bearer host-owner", "project_1", "go-recipe-malformed", 503},
	} {
		t.Run(tc.auth+tc.id+tc.scenario, func(t *testing.T) {
			called := false
			mux := http.NewServeMux()
			mux.Handle("GET /projects/{id}", RequireRead(base+"/"+tc.scenario, authenticate, func(r *http.Request) string { return r.PathValue("id") })(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true; w.WriteHeader(200) })))
			req := httptest.NewRequest("GET", "/projects/"+tc.id, nil)
			req.Header.Set("Authorization", tc.auth)
			req.Header.Set("X-Actor-Id", "owner")
			req.Header.Set("X-Tenant-Id", "tenant_b")
			res := httptest.NewRecorder()
			mux.ServeHTTP(res, req)
			if res.Code != tc.status || called != (tc.status == 200) {
				t.Fatalf("status=%d protected=%v", res.Code, called)
			}
		})
	}
}

func TestCancellationReachesUpstream(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	defer upstream.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest("GET", "/projects/project_1", nil).WithContext(ctx)
	handler := RequireRead(upstream.URL, func(*http.Request) string { return "token-owner" }, func(*http.Request) string { return "project_1" })(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("protected handler ran") }))
	done := make(chan struct{})
	go func() { defer close(done); handler.ServeHTTP(httptest.NewRecorder(), req) }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("request did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("request did not cancel")
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("upstream context not cancelled")
	}
}
