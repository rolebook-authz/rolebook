package rolebook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type decisionCorpus struct {
	MediaType string `json:"mediaType"`
	Client    struct {
		Token     string `json:"token"`
		TimeoutMs int    `json:"timeoutMs"`
	} `json:"client"`
	Vectors       []decisionVector `json:"vectors"`
	InvalidInputs []struct {
		Name      string        `json:"name"`
		Operation string        `json:"operation"`
		ScopeID   string        `json:"scopeId"`
		Input     decisionInput `json:"input"`
	} `json:"invalidInputs"`
}

type decisionInputCheck struct {
	Subject  Ref    `json:"subject"`
	Resource Ref    `json:"resource"`
	Action   string `json:"action"`
	Field    string `json:"field"`
}

type decisionInput struct {
	Check  *decisionInputCheck `json:"check"`
	Checks []struct {
		ID    string             `json:"id"`
		Check decisionInputCheck `json:"check"`
	} `json:"checks"`
}

type decisionExpected struct {
	Outcome       string `json:"outcome"`
	Code          string `json:"code"`
	Error         string `json:"error"`
	Status        int    `json:"status"`
	RequestID     string `json:"requestId"`
	ObservedAtMs  *int64 `json:"observedAtMs"`
	EvaluatedAtMs *int64 `json:"evaluatedAtMs"`
	Results       []struct {
		ID      string `json:"id"`
		Outcome string `json:"outcome"`
		Code    string `json:"code"`
		Error   string `json:"error"`
	} `json:"results"`
}

type decisionVector struct {
	Name            string        `json:"name"`
	Operation       string        `json:"operation"`
	ScopeID         string        `json:"scopeId"`
	Input           decisionInput `json:"input"`
	ExpectedRequest struct {
		Method string `json:"method"`
		Path   string `json:"path"`
		Body   any    `json:"body"`
	} `json:"expectedRequest"`
	Response struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
		Body    string            `json:"body"`
		DelayMs int               `json:"delayMs"`
	} `json:"response"`
	Expected decisionExpected `json:"expected"`
	Enforce  json.RawMessage  `json:"enforce"`
}

func loadDecisionCorpus(t *testing.T) decisionCorpus {
	t.Helper()
	raw, err := os.ReadFile("../conformance/decision-service-v1.json")
	if err != nil {
		t.Fatalf("read corpus: %v", err)
	}
	var corpus decisionCorpus
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatalf("decode corpus: %v", err)
	}
	if corpus.MediaType != DecisionMediaType || len(corpus.Vectors) == 0 {
		t.Fatalf("unexpected corpus header")
	}
	return corpus
}

func (c decisionInputCheck) request() CheckRequest {
	return CheckRequest{Subject: c.Subject, Resource: c.Resource, Action: c.Action, Field: c.Field}
}

func (in decisionInput) batch() []BatchCheck {
	checks := make([]BatchCheck, 0, len(in.Checks))
	for _, item := range in.Checks {
		checks = append(checks, BatchCheck{ID: item.ID, Check: item.Check.request()})
	}
	return checks
}

func decisionStub(t *testing.T, corpus decisionCorpus, vector decisionVector, hits *atomic.Int32) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != vector.ExpectedRequest.Method || r.URL.Path != vector.ExpectedRequest.Path || r.URL.RawQuery != "" {
			t.Errorf("%s: request %s %s", vector.Name, r.Method, r.URL.String())
		}
		if got := r.Header.Values("Authorization"); len(got) != 1 || got[0] != "Bearer "+corpus.Client.Token {
			t.Errorf("%s: Authorization %q", vector.Name, got)
		}
		if got := r.Header.Values("Content-Type"); len(got) != 1 || got[0] != DecisionMediaType {
			t.Errorf("%s: Content-Type %q", vector.Name, got)
		}
		if got := r.Header.Values("Accept"); len(got) != 1 || got[0] != DecisionMediaType {
			t.Errorf("%s: Accept %q", vector.Name, got)
		}
		if r.Header.Get("Cookie") != "" {
			t.Errorf("%s: cookie sent", vector.Name)
		}
		raw, _ := io.ReadAll(r.Body)
		var body any
		if err := json.Unmarshal(raw, &body); err != nil || !reflect.DeepEqual(body, vector.ExpectedRequest.Body) {
			t.Errorf("%s: body %s", vector.Name, raw)
		}
		if vector.Response.DelayMs > 0 {
			select {
			case <-time.After(time.Duration(vector.Response.DelayMs) * time.Millisecond):
			case <-r.Context().Done():
				return
			}
		}
		for name, value := range vector.Response.Headers {
			w.Header().Set(name, value)
		}
		w.WriteHeader(vector.Response.Status)
		_, _ = io.WriteString(w, vector.Response.Body)
	}))
}

func newTestDecisionClient(t *testing.T, base, token string, timeoutMs int) *DecisionClient {
	t.Helper()
	client, err := NewDecisionClient(DecisionOptions{BaseURL: base, Token: token,
		Timeout: time.Duration(timeoutMs) * time.Millisecond})
	if err != nil {
		t.Fatalf("NewDecisionClient: %v", err)
	}
	return client
}

func outcomeName(outcome Outcome) string {
	switch outcome.(type) {
	case Allowed:
		return "allowed"
	case Denied:
		return "denied"
	case NoDecision:
		return "no_decision"
	case Unavailable:
		return "unavailable"
	}
	return fmt.Sprintf("unknown %T", outcome)
}

func verdict(err error) string {
	if err == nil {
		return "permit"
	}
	if !errors.Is(err, ErrDecisionRefused) {
		return "bad refusal: " + err.Error()
	}
	return "refuse"
}

func assertDecisionOutcome(t *testing.T, name string, outcome Outcome, expected decisionExpected) {
	t.Helper()
	if got := outcomeName(outcome); got != expected.Outcome {
		t.Fatalf("%s: outcome %s (%#v), want %s", name, got, outcome, expected.Outcome)
	}
	switch o := outcome.(type) {
	case Allowed:
		if o.Code != expected.Code || o.RequestID != expected.RequestID {
			t.Errorf("%s: allowed %+v", name, o)
		}
		if expected.ObservedAtMs != nil && o.Consistency.ObservedAtMs != *expected.ObservedAtMs {
			t.Errorf("%s: observedAtMs %d", name, o.Consistency.ObservedAtMs)
		}
		if expected.EvaluatedAtMs != nil && o.Consistency.EvaluatedAtMs != *expected.EvaluatedAtMs {
			t.Errorf("%s: evaluatedAtMs %d", name, o.Consistency.EvaluatedAtMs)
		}
		if o.Policy.ModelID == "" || len(o.Policy.Digest) != 64 {
			t.Errorf("%s: policy %+v", name, o.Policy)
		}
	case Denied:
		if o.Code != expected.Code || o.RequestID != expected.RequestID {
			t.Errorf("%s: denied %+v", name, o)
		}
	case NoDecision:
		if o.ErrorCode != expected.Error || o.Status != expected.Status || o.RequestID != expected.RequestID {
			t.Errorf("%s: no decision %+v", name, o)
		}
	case Unavailable:
		var transport *TransportError
		var protocol *ProtocolError
		if !errors.As(o.Cause, &transport) && !errors.As(o.Cause, &protocol) {
			t.Errorf("%s: unavailable cause %v", name, o.Cause)
		}
	}
}

func TestDecisionConformanceVectors(t *testing.T) {
	corpus := loadDecisionCorpus(t)
	for _, vector := range corpus.Vectors {
		t.Run(vector.Name, func(t *testing.T) {
			var hits atomic.Int32
			server := decisionStub(t, corpus, vector, &hits)
			defer server.Close()
			client := newTestDecisionClient(t, server.URL, corpus.Client.Token, corpus.Client.TimeoutMs)
			switch vector.Operation {
			case "check":
				if vector.Input.Check == nil {
					t.Fatal("vector has no check")
				}
				outcome, err := client.Check(context.Background(), vector.ScopeID, vector.Input.Check.request())
				if err != nil {
					t.Fatalf("Check: %v", err)
				}
				assertDecisionOutcome(t, vector.Name, outcome, vector.Expected)
				var want string
				if err := json.Unmarshal(vector.Enforce, &want); err != nil {
					t.Fatal(err)
				}
				if got := verdict(Enforce(outcome)); got != want {
					t.Errorf("enforce %s, want %s", got, want)
				}
			case "checkBatch":
				checks := vector.Input.batch()
				batch, err := client.CheckBatch(context.Background(), vector.ScopeID, checks)
				if err != nil {
					t.Fatalf("CheckBatch: %v", err)
				}
				assertDecisionBatch(t, vector, batch)
				var want map[string]string
				if err := json.Unmarshal(vector.Enforce, &want); err != nil {
					t.Fatal(err)
				}
				all := "permit"
				for _, check := range checks {
					if want[check.ID] != "permit" {
						all = "refuse"
					}
					if got := verdict(batch.EnforceItem(check.ID)); got != want[check.ID] {
						t.Errorf("enforce %s: %s, want %s", check.ID, got, want[check.ID])
					}
				}
				if got := verdict(batch.EnforceAll()); got != all {
					t.Errorf("enforce all %s, want %s", got, all)
				}
				if batch.EnforceItem("not-requested") == nil {
					t.Error("unknown id permitted")
				}
			default:
				t.Fatalf("unknown operation %q", vector.Operation)
			}
			if hits.Load() != 1 {
				t.Errorf("requests %d, want exactly 1", hits.Load())
			}
		})
	}
}

func assertDecisionBatch(t *testing.T, vector decisionVector, batch BatchOutcome) {
	t.Helper()
	expected := vector.Expected
	if expected.Outcome != "batch" {
		if batch.Results != nil {
			t.Fatalf("whole outcome expected, got results %+v", batch.Results)
		}
		assertDecisionOutcome(t, vector.Name, batch.Whole, expected)
		return
	}
	if batch.Whole != nil || batch.RequestID != expected.RequestID || len(batch.Results) != len(expected.Results) {
		t.Fatalf("batch %#v", batch)
	}
	for index, want := range expected.Results {
		got := batch.Results[index]
		if got.ID != want.ID || outcomeName(got.Outcome) != want.Outcome {
			t.Errorf("result %d: %#v, want %+v", index, got, want)
			continue
		}
		switch o := got.Outcome.(type) {
		case Allowed:
			if o.Code != want.Code || o.RequestID != expected.RequestID {
				t.Errorf("result %d: %+v", index, o)
			}
		case Denied:
			if o.Code != want.Code {
				t.Errorf("result %d: %+v", index, o)
			}
		case NoDecision:
			if o.ErrorCode != want.Error || o.Status != 0 {
				t.Errorf("result %d: %+v", index, o)
			}
		}
	}
}

func TestDecisionInvalidInputsAreRefusedLocally(t *testing.T) {
	corpus := loadDecisionCorpus(t)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer server.Close()
	client, err := NewDecisionClient(DecisionOptions{BaseURL: server.URL, TokenProvider: func(context.Context) (string, error) {
		t.Error("invalid input resolved credentials")
		return corpus.Client.Token, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(corpus.InvalidInputs) == 0 {
		t.Fatal("corpus has no invalid inputs")
	}
	for _, input := range corpus.InvalidInputs {
		var err error
		switch input.Operation {
		case "check":
			_, err = client.Check(context.Background(), input.ScopeID, input.Input.Check.request())
		case "checkBatch":
			_, err = client.CheckBatch(context.Background(), input.ScopeID, input.Input.batch())
		default:
			t.Fatalf("%s: unknown operation", input.Name)
		}
		if !errors.Is(err, ErrInvalidRequest) {
			t.Errorf("%s: err %v, want ErrInvalidRequest", input.Name, err)
		}
	}
	valid := CheckRequest{Subject: Ref{"user", "alice"}, Resource: Ref{"project", "p1"}, Action: "read"}
	for name, check := range map[string]CheckRequest{
		"empty subject id":   {Subject: Ref{"user", ""}, Resource: valid.Resource, Action: "read"},
		"empty resource":     {Subject: valid.Subject, Action: "read"},
		"empty action":       {Subject: valid.Subject, Resource: valid.Resource},
		"invalid UTF-8 id":   {Subject: Ref{"user", "\xff"}, Resource: valid.Resource, Action: "read"},
		"unsafe action name": {Subject: valid.Subject, Resource: valid.Resource, Action: "__proto__"},
		"bad field":          {Subject: valid.Subject, Resource: valid.Resource, Action: "read", Field: "a..b"},
		"long id":            {Subject: Ref{"user", strings.Repeat("x", 129)}, Resource: valid.Resource, Action: "read"},
	} {
		if _, err := client.Check(context.Background(), "acme", check); !errors.Is(err, ErrInvalidRequest) {
			t.Errorf("%s: err %v", name, err)
		}
	}
	if _, err := client.Check(nil, "acme", valid); !errors.Is(err, ErrInvalidRequest) {
		t.Errorf("nil context: err %v", err)
	}
	if hits.Load() != 0 {
		t.Errorf("invalid input sent %d requests", hits.Load())
	}
}

func decisionAllowedBody(requestID string) string {
	return `{"kind":"decision","allowed":true,"code":"ALLOWED","policy":{"modelId":"m","policyGeneration":"g","digest":"` +
		strings.Repeat("a", 64) + `"},"consistency":{"kind":"captured_inputs","observedAtMs":1,"evaluatedAtMs":2},"requestId":"` + requestID + `"}`
}

func writeDecisionAllowed(w http.ResponseWriter) {
	id := strings.Repeat("b", 32)
	w.Header().Set("Content-Type", DecisionMediaType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Request-Id", id)
	_, _ = io.WriteString(w, decisionAllowedBody(id))
}

var aliceReadsP1 = CheckRequest{Subject: Ref{"user", "alice"}, Resource: Ref{"project", "p1"}, Action: "read"}

func expectUnavailable(t *testing.T, outcome Outcome) Unavailable {
	t.Helper()
	unavailable, ok := outcome.(Unavailable)
	if !ok {
		t.Fatalf("outcome %#v, want Unavailable", outcome)
	}
	if Enforce(outcome) == nil {
		t.Fatal("Unavailable was permitted")
	}
	return unavailable
}

func TestDecisionRedirectIsNotFollowed(t *testing.T) {
	var followed atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/elsewhere", func(w http.ResponseWriter, _ *http.Request) {
		followed.Add(1)
		writeDecisionAllowed(w)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	callerClient := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return nil }}
	client, err := NewDecisionClient(DecisionOptions{BaseURL: server.URL, Token: "t", HTTPClient: callerClient})
	if err != nil {
		t.Fatal(err)
	}
	outcome, err := client.Check(context.Background(), "acme", aliceReadsP1)
	if err != nil {
		t.Fatal(err)
	}
	expectUnavailable(t, outcome)
	if followed.Load() != 0 {
		t.Fatal("redirect was followed")
	}
	if callerClient.CheckRedirect == nil {
		t.Fatal("caller's client was modified")
	}
}

func TestDecisionOversizeResponseIsUnavailable(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { writeDecisionAllowed(w) }))
	defer server.Close()
	client, err := NewDecisionClient(DecisionOptions{BaseURL: server.URL, Token: "t", MaxResponseBytes: 64})
	if err != nil {
		t.Fatal(err)
	}
	outcome, _ := client.Check(context.Background(), "acme", aliceReadsP1)
	var protocol *ProtocolError
	if cause := expectUnavailable(t, outcome).Cause; !errors.As(cause, &protocol) {
		t.Fatalf("cause %v", cause)
	}
	// The same response within the default limit is an allow.
	client = newTestDecisionClient(t, server.URL, "t", 2000)
	outcome, _ = client.Check(context.Background(), "acme", aliceReadsP1)
	if Enforce(outcome) != nil {
		t.Fatalf("outcome %#v", outcome)
	}
}

func TestDecisionTokenProviderFailuresAreUnavailable(t *testing.T) {
	var hits atomic.Int32
	var seen atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		seen.Store(r.Header.Get("Authorization"))
		writeDecisionAllowed(w)
	}))
	defer server.Close()
	providerErr := errors.New("vault sealed")
	for name, provider := range map[string]func(context.Context) (string, error){
		"error":         func(context.Context) (string, error) { return "", providerErr },
		"empty":         func(context.Context) (string, error) { return "", nil },
		"bad grammar":   func(context.Context) (string, error) { return "a b", nil },
		"header inject": func(context.Context) (string, error) { return "t\r\nX-Evil: 1", nil },
		"too long":      func(context.Context) (string, error) { return strings.Repeat("a", 8192), nil },
	} {
		client, err := NewDecisionClient(DecisionOptions{BaseURL: server.URL, TokenProvider: provider})
		if err != nil {
			t.Fatal(err)
		}
		outcome, err := client.Check(context.Background(), "acme", aliceReadsP1)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		cause := expectUnavailable(t, outcome).Cause
		if name == "error" && !errors.Is(Enforce(outcome), providerErr) {
			t.Errorf("provider error not carried: %v", cause)
		}
		batch, err := client.CheckBatch(context.Background(), "acme", []BatchCheck{{ID: "a", Check: aliceReadsP1}})
		if err != nil || batch.EnforceAll() == nil || batch.EnforceItem("a") == nil {
			t.Errorf("%s: batch %#v %v", name, batch, err)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("sent %d requests after provider failure", hits.Load())
	}
	client, err := NewDecisionClient(DecisionOptions{BaseURL: server.URL,
		TokenProvider: func(context.Context) (string, error) { return "fresh.token~1==", nil }})
	if err != nil {
		t.Fatal(err)
	}
	outcome, _ := client.Check(context.Background(), "acme", aliceReadsP1)
	if Enforce(outcome) != nil || seen.Load() != "Bearer fresh.token~1==" {
		t.Fatalf("outcome %#v, header %v", outcome, seen.Load())
	}
}

func TestDecisionCancelledContextIsUnavailable(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		writeDecisionAllowed(w)
	}))
	defer server.Close()
	client := newTestDecisionClient(t, server.URL, "t", 2000)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	outcome, err := client.Check(ctx, "acme", aliceReadsP1)
	if err != nil {
		t.Fatal(err)
	}
	expectUnavailable(t, outcome)
	if hits.Load() != 0 {
		t.Fatal("cancelled call was sent")
	}
}

func TestDecisionStrictResponseParsing(t *testing.T) {
	id := strings.Repeat("c", 32)
	header := http.Header{"Content-Type": {DecisionMediaType}, "Cache-Control": {"no-store"}, "X-Request-Id": {id}}
	allowed := decisionAllowedBody(id)
	if Enforce(parseDecisionSingle(200, header, []byte(allowed))) != nil {
		t.Fatal("baseline allow refused")
	}
	for name, body := range map[string]string{
		"duplicate key":   strings.Replace(allowed, `"allowed":true`, `"allowed":false,"allowed":true`, 1),
		"trailing data":   allowed + "{}",
		"float timestamp": strings.Replace(allowed, `"observedAtMs":1`, `"observedAtMs":1.0`, 1),
		"exp timestamp":   strings.Replace(allowed, `"observedAtMs":1`, `"observedAtMs":1e0`, 1),
		"negative":        strings.Replace(allowed, `"observedAtMs":1`, `"observedAtMs":-1`, 1),
		"lone surrogate":  strings.Replace(allowed, `"modelId":"m"`, `"modelId":"\ud800"`, 1),
		"non-ascii model": strings.Replace(allowed, `"modelId":"m"`, `"modelId":"é"`, 1),
		"null policy":     strings.Replace(allowed, `"policy":{`, `"policy":null,"x":{`, 1),
	} {
		if _, ok := parseDecisionSingle(200, header, []byte(body)).(Unavailable); !ok {
			t.Errorf("%s: accepted", name)
		}
	}
	repeated := header.Clone()
	repeated.Add("Cache-Control", "no-store")
	if _, ok := parseDecisionSingle(200, repeated, []byte(allowed)).(Unavailable); !ok {
		t.Error("repeated header accepted")
	}
	encoded := header.Clone()
	encoded.Set("Content-Encoding", "gzip")
	if _, ok := parseDecisionSingle(200, encoded, []byte(allowed)).(Unavailable); !ok {
		t.Error("encoded response accepted")
	}
	deep := strings.Repeat("[", 40) + strings.Repeat("]", 40)
	if _, err := decodeStrictDecisionJSON([]byte(deep)); err == nil {
		t.Error("deep nesting accepted")
	}
}

func TestDecisionEnforceIsFailClosed(t *testing.T) {
	for name, outcome := range map[string]Outcome{
		"nil":         nil,
		"denied":      Denied{Code: "NOT_GRANTED"},
		"no decision": NoDecision{ErrorCode: "forbidden", Status: 403},
		"unavailable": Unavailable{},
	} {
		err := Enforce(outcome)
		var refused *DecisionRefusedError
		if !errors.Is(err, ErrDecisionRefused) || !errors.As(err, &refused) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if Enforce(Allowed{Code: "ALLOWED"}) != nil {
		t.Error("allowed refused")
	}
	var zero BatchOutcome
	if zero.EnforceAll() == nil || zero.EnforceItem("a") == nil {
		t.Error("zero batch permitted")
	}
}

func TestDecisionOptionsValidationAndRedaction(t *testing.T) {
	for name, options := range map[string]DecisionOptions{
		"no credential":  {BaseURL: "https://decisions.example"},
		"two credential": {BaseURL: "https://decisions.example", Token: "t", TokenProvider: func(context.Context) (string, error) { return "t", nil }},
		"bad token":      {BaseURL: "https://decisions.example", Token: "a b"},
		"relative url":   {BaseURL: "/v1", Token: "t"},
		"query":          {BaseURL: "https://decisions.example/?x=1", Token: "t"},
		"userinfo":       {BaseURL: "https://u:p@decisions.example", Token: "t"},
		"negative":       {BaseURL: "https://decisions.example", Token: "t", Timeout: -1},
	} {
		if _, err := NewDecisionClient(options); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	secret := "super-secret-token"
	options := DecisionOptions{BaseURL: "https://decisions.example", Token: secret}
	client, err := NewDecisionClient(options)
	if err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logs, nil))
	logger.Info("x", "options", options, "client", client, "value", *client)
	rendered := fmt.Sprintf("%v %+v %#v %v %+v %#v %s", options, options, options, client, client, client, logs.String())
	if strings.Contains(rendered, secret) {
		t.Fatalf("credential leaked: %s", rendered)
	}
}

func TestDecisionExpiredTokenProviderDoesNotReachTransport(t *testing.T) {
	client, err := NewDecisionClient(DecisionOptions{
		BaseURL: "https://example.test", Timeout: 20 * time.Millisecond,
		TokenProvider: func(ctx context.Context) (string, error) {
			<-ctx.Done()
			return "valid", nil
		},
		HTTPClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			t.Error("sent a request after the credential deadline")
			return nil, context.DeadlineExceeded
		})},
	})
	if err != nil {
		t.Fatal(err)
	}
	outcome, err := client.Check(context.Background(), "acme", aliceReadsP1)
	if err != nil || !errors.Is(expectUnavailable(t, outcome).Cause, context.DeadlineExceeded) {
		t.Fatal(outcome, err)
	}
}
