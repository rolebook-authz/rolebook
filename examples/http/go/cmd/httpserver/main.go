// Loopback fixture demo only. Replace the session verifier for production.
package main

import (
	"log"
	"net/http"
	"net/url"
	"os"
	"rolebook-sharing-example/httpserver"
	"time"
)

func main() {
	base := os.Getenv("ROLEBOOK_BASE_URL")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Scheme != "http" || parsed.Hostname() != "127.0.0.1" {
		log.Fatal("ROLEBOOK_BASE_URL must point to the loopback SDK fixture")
	}
	sessions := map[string]string{"Bearer demo-owner": "token-owner", "Bearer demo-viewer": "token-viewer"}
	mux := http.NewServeMux()
	mux.Handle("GET /projects/{id}", httpserver.RequireRead(base, func(r *http.Request) string { return sessions[r.Header.Get("Authorization")] }, func(r *http.Request) string { return r.PathValue("id") })(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"protected":true}`))
	})))
	server := http.Server{Addr: "127.0.0.1:8081", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}
