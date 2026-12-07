package rolebook

// Client for the Rolebook decision service (rolebook/decision-service/v1). The service runs
// Rolebook Core, the only evaluator; this client only sends checks and classifies answers.
//
// A remote Allowed is an observation at the decision point. It never fences a later SQL write:
// a protected write still needs its own transactional check inside the same transaction.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

// DecisionMediaType is the request and response media type of the decision service.
const DecisionMediaType = "application/vnd.rolebook.decision-service.v1+json"

const (
	decisionContract        = "rolebook/decision-service/v1"
	decisionSemanticProfile = "rolebook/core-v4"
	decisionScalarProfile   = "rolebook/scalars-p1/v1"
	maxDecisionBatch        = 100
	maxDecisionAuthHeader   = 8192
	maxSafeInteger          = 1<<53 - 1
	maxDecisionJSONDepth    = 32
)

var (
	decisionScopeID   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	decisionItemID    = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	decisionSafeName  = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._-]{0,127}$`)
	decisionToken     = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)
	decisionRequestID = regexp.MustCompile(`^[0-9a-f]{32}$`)
	decisionDigest    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	decisionASCII     = regexp.MustCompile(`^[\x20-\x7e]{1,128}$`)
	decisionInteger   = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,15})$`)
)

// decisionStatusByError is the closed status table of the v1 contract.
var decisionStatusByError = map[string]int{
	"route_not_found":                 404,
	"method_not_allowed":              405,
	"unauthenticated":                 401,
	"forbidden":                       403,
	"subject_or_resource_unavailable": 403,
	"request_too_large":               413,
	"unsupported_media":               415,
	"malformed_input":                 400,
	"unsupported_profile":             400,
	"unsupported_model":               400,
	"unsupported_freshness":           400,
	"scope_busy":                      429,
	"service_busy":                    503,
	"authentication_unavailable":      503,
	"authority_unavailable":           503,
	"authority_invalid":               503,
	"configuration_changed":           503,
	"clock_unavailable":               503,
	"deadline_exceeded":               504,
	"internal_fault":                  500,
}

// decisionItemErrors are the only no-decision errors a batch item may carry.
var decisionItemErrors = map[string]bool{
	"subject_or_resource_unavailable": true,
	"authority_unavailable":           true,
	"authority_invalid":               true,
	"scope_busy":                      true,
	"deadline_exceeded":               true,
	"internal_fault":                  true,
}

// DecisionOptions configures a DecisionClient. Exactly one of Token and TokenProvider is set.
type DecisionOptions struct {
	// BaseURL is the absolute HTTP(S) URL the /v1/scopes/... routes are appended to.
	BaseURL string
	// Token is a static bearer credential sent as "Authorization: Bearer <Token>".
	Token string
	// TokenProvider returns the bearer credential for each call. An error or an invalid token
	// becomes an Unavailable outcome and nothing is sent.
	TokenProvider func(context.Context) (string, error)
	// HTTPClient is copied; its transport is reused. Redirects are never followed and its cookie
	// jar is not used.
	HTTPClient *http.Client
	// Timeout bounds each call, including the token provider (default 2 seconds). There is one
	// attempt per call and no retry.
	Timeout time.Duration
	// MaxResponseBytes caps a response body (default 1 MiB). A larger body is Unavailable.
	MaxResponseBytes int64
}

// DecisionClient sends checks to the decision service. It is safe for concurrent use.
type DecisionClient struct {
	base     string
	token    string
	provider func(context.Context) (string, error)
	http     *http.Client
	timeout  time.Duration
	maxBytes int64
}

// String, GoString and LogValue keep credentials and transport configuration out of logs.
func (DecisionOptions) String() string         { return "rolebook.DecisionOptions" }
func (DecisionOptions) GoString() string       { return "rolebook.DecisionOptions" }
func (o DecisionOptions) LogValue() slog.Value { return slog.StringValue(o.String()) }

func (DecisionClient) String() string         { return "rolebook.DecisionClient" }
func (DecisionClient) GoString() string       { return "rolebook.DecisionClient" }
func (c DecisionClient) LogValue() slog.Value { return slog.StringValue(c.String()) }

// NewDecisionClient validates the options. It does no network I/O.
func NewDecisionClient(o DecisionOptions) (*DecisionClient, error) {
	u, err := url.Parse(o.BaseURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("rolebook: BaseURL must be an absolute HTTP(S) URL without credentials, query, or fragment")
	}
	if (o.Token == "") == (o.TokenProvider == nil) {
		return nil, errors.New("rolebook: set exactly one of Token and TokenProvider")
	}
	if o.Token != "" && !validDecisionToken(o.Token) {
		return nil, errors.New("rolebook: Token is not a valid bearer credential")
	}
	if o.Timeout < 0 || o.MaxResponseBytes < 0 || o.MaxResponseBytes > 64<<20 {
		return nil, errors.New("rolebook: invalid timeout or response limit")
	}
	if o.Timeout == 0 {
		o.Timeout = 2 * time.Second
	}
	if o.MaxResponseBytes == 0 {
		o.MaxResponseBytes = 1 << 20
	}
	client := http.Client{}
	if o.HTTPClient != nil {
		client = *o.HTTPClient
	}
	client.Timeout = o.Timeout
	client.Jar = nil
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &DecisionClient{base: strings.TrimRight(o.BaseURL, "/"), token: o.Token,
		provider: o.TokenProvider, http: &client, timeout: o.Timeout, maxBytes: o.MaxResponseBytes}, nil
}

func validDecisionToken(token string) bool {
	return len("Bearer ")+len(token) <= maxDecisionAuthHeader && decisionToken.MatchString(token)
}

// CheckRequest is one Core check. Field is omitted from the request when empty.
type CheckRequest struct {
	Subject  Ref
	Resource Ref
	Action   string
	Field    string
}

// BatchCheck is one item of CheckBatch. IDs are unique and match [A-Za-z0-9._-]{1,64}.
type BatchCheck struct {
	ID    string
	Check CheckRequest
}

// DecisionPolicy identifies the policy a completed decision was evaluated under.
type DecisionPolicy struct {
	ModelID          string
	PolicyGeneration string
	Digest           string
}

// DecisionConsistency reports when the authority was observed and when Core evaluated it, in
// milliseconds since the Unix epoch. It is evidence, not an ordering token or a write fence.
type DecisionConsistency struct {
	ObservedAtMs  int64
	EvaluatedAtMs int64
}

// Outcome is the result of one check: Allowed, Denied, NoDecision or Unavailable. Only Allowed
// permits; pass every outcome through Enforce.
//
// A remote Allowed is an observation at the decision point. It never fences a later SQL write:
// a protected write still needs its own transactional check.
type Outcome interface{ decisionOutcome() }

// Allowed is a completed decision with code ALLOWED. In a batch, RequestID is the batch's.
type Allowed struct {
	Code        string // always "ALLOWED"
	RequestID   string
	Policy      DecisionPolicy
	Consistency DecisionConsistency
}

// Denied is a completed decision with code EXPLICIT_DENY or NOT_GRANTED.
type Denied struct {
	Code        string
	RequestID   string
	Policy      DecisionPolicy
	Consistency DecisionConsistency
}

// NoDecision is a well-formed answer in which the service made no decision. Status is the HTTP
// status, or 0 for a batch item. RequestID is empty only for the documented 500 internal_fault
// without a request id (and is the batch's for an item).
type NoDecision struct {
	ErrorCode string
	Status    int
	RequestID string
}

// Unavailable means the client could not prove a decision: transport failure, timeout, redirect,
// token provider failure, or a response that violates the contract. It is never a deny and never
// an allow. Cause is a *TransportError or *ProtocolError, or the token provider's error.
type Unavailable struct{ Cause error }

func (Allowed) decisionOutcome()     {}
func (Denied) decisionOutcome()      {}
func (NoDecision) decisionOutcome()  {}
func (Unavailable) decisionOutcome() {}

// ErrDecisionRefused matches (with errors.Is) every error returned by Enforce.
var ErrDecisionRefused = errors.New("rolebook: decision does not permit the operation")

// DecisionRefusedError is returned by Enforce for every outcome other than Allowed.
type DecisionRefusedError struct{ Outcome Outcome }

func (e *DecisionRefusedError) Error() string {
	switch o := e.Outcome.(type) {
	case Denied:
		return "rolebook: decision denied (" + o.Code + ")"
	case NoDecision:
		return "rolebook: no decision (" + o.ErrorCode + ")"
	case Unavailable:
		return "rolebook: decision unavailable"
	default:
		return ErrDecisionRefused.Error()
	}
}
func (e *DecisionRefusedError) Is(target error) bool { return target == ErrDecisionRefused }
func (e *DecisionRefusedError) Unwrap() error {
	if o, ok := e.Outcome.(Unavailable); ok {
		return o.Cause
	}
	return nil
}

// Enforce is fail-closed: it returns nil only for Allowed and a *DecisionRefusedError otherwise,
// including for nil. A nil result is an observation at the decision point; it never fences a
// later SQL write, so a protected write still needs its own transactional check.
func Enforce(outcome Outcome) error {
	if _, ok := outcome.(Allowed); ok {
		return nil
	}
	return &DecisionRefusedError{outcome}
}

// BatchResult is one item of a batch, in request order.
type BatchResult struct {
	ID      string
	Outcome Outcome // Allowed, Denied or NoDecision
}

// BatchOutcome is the result of CheckBatch. Either Whole is set (a NoDecision or Unavailable for
// the entire envelope) and Results is nil, or Whole is nil and Results holds exactly the requested
// ids in input order. The zero value refuses everything.
type BatchOutcome struct {
	Whole     Outcome
	RequestID string
	Results   []BatchResult
}

// Item returns the outcome for id. A whole-envelope outcome applies to every id.
func (b BatchOutcome) Item(id string) (Outcome, bool) {
	if b.Whole != nil {
		return b.Whole, true
	}
	for _, result := range b.Results {
		if result.ID == id {
			return result.Outcome, true
		}
	}
	return nil, false
}

// EnforceItem applies Enforce to one item; an unknown id is refused.
func (b BatchOutcome) EnforceItem(id string) error {
	outcome, _ := b.Item(id)
	return Enforce(outcome)
}

// EnforceAll returns nil only if the batch has results and every item is Allowed.
func (b BatchOutcome) EnforceAll() error {
	if b.Whole != nil || len(b.Results) == 0 {
		return Enforce(b.Whole)
	}
	for _, result := range b.Results {
		if err := Enforce(result.Outcome); err != nil {
			return err
		}
	}
	return nil
}

type decisionRef struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}
type decisionCheckWire struct {
	Subject  decisionRef `json:"subject"`
	Resource decisionRef `json:"resource"`
	Action   string      `json:"action"`
	Field    string      `json:"field,omitempty"`
}
type decisionKind struct {
	Kind string `json:"kind"`
}
type decisionBatchItemWire struct {
	ID    string            `json:"id"`
	Check decisionCheckWire `json:"check"`
}
type decisionEnvelope struct {
	Contract        string                  `json:"contract"`
	SemanticProfile string                  `json:"semanticProfile"`
	ScalarProfile   string                  `json:"scalarProfile"`
	Model           decisionKind            `json:"model"`
	Freshness       decisionKind            `json:"freshness"`
	Check           *decisionCheckWire      `json:"check,omitempty"`
	Checks          []decisionBatchItemWire `json:"checks,omitempty"`
}

func newDecisionEnvelope() decisionEnvelope {
	return decisionEnvelope{Contract: decisionContract, SemanticProfile: decisionSemanticProfile,
		ScalarProfile: decisionScalarProfile, Model: decisionKind{"current"}, Freshness: decisionKind{"captured_inputs"}}
}

func invalidDecisionInput(detail string) error {
	return fmt.Errorf("%w: %s", ErrInvalidRequest, detail)
}

func validDecisionRef(ref Ref) bool {
	return validDecisionSafeName(ref.Type) && ref.ID != "" && utf8.ValidString(ref.ID) &&
		len(utf16.Encode([]rune(ref.ID))) <= 128
}

func validDecisionSafeName(name string) bool {
	return decisionSafeName.MatchString(name) && name != "__proto__" && name != "prototype" && name != "constructor"
}

func validDecisionField(field string) bool {
	if len(field) > 512 {
		return false
	}
	segments := strings.Split(field, ".")
	if len(segments) > 16 {
		return false
	}
	for _, segment := range segments {
		if !validDecisionSafeName(segment) {
			return false
		}
	}
	return true
}

func decisionCheckToWire(check CheckRequest) (decisionCheckWire, error) {
	if !validDecisionRef(check.Subject) {
		return decisionCheckWire{}, invalidDecisionInput("subject is not a valid ref")
	}
	if !validDecisionRef(check.Resource) {
		return decisionCheckWire{}, invalidDecisionInput("resource is not a valid ref")
	}
	if !validDecisionSafeName(check.Action) {
		return decisionCheckWire{}, invalidDecisionInput("action is not a valid name")
	}
	if check.Field != "" && !validDecisionField(check.Field) {
		return decisionCheckWire{}, invalidDecisionInput("field is not a valid field path")
	}
	return decisionCheckWire{
		Subject:  decisionRef{check.Subject.Type, check.Subject.ID},
		Resource: decisionRef{check.Resource.Type, check.Resource.ID},
		Action:   check.Action, Field: check.Field,
	}, nil
}

func encodeDecisionEnvelope(envelope decisionEnvelope) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(envelope); err != nil {
		return nil, invalidDecisionInput("request cannot be encoded")
	}
	return bytes.TrimRight(buffer.Bytes(), "\n"), nil
}

// Check sends one check to POST {base}/v1/scopes/{scopeID}/decisions:check.
//
// The error is non-nil only for invalid local input (matching ErrInvalidRequest), refused before
// any network I/O. Every network, timeout, redirect or protocol failure is an Unavailable outcome.
// A remote Allowed never fences a later SQL write; protected writes need their own transactional
// check.
func (c *DecisionClient) Check(ctx context.Context, scopeID string, check CheckRequest) (Outcome, error) {
	if ctx == nil {
		return nil, invalidDecisionInput("context is required")
	}
	if !decisionScopeID.MatchString(scopeID) {
		return nil, invalidDecisionInput("scope id does not match the scope grammar")
	}
	wire, err := decisionCheckToWire(check)
	if err != nil {
		return nil, err
	}
	envelope := newDecisionEnvelope()
	envelope.Check = &wire
	data, err := encodeDecisionEnvelope(envelope)
	if err != nil {
		return nil, err
	}
	status, header, raw, failure := c.post(ctx, scopeID, "decisions:check", data)
	if failure != nil {
		return failure, nil
	}
	return parseDecisionSingle(status, header, raw), nil
}

// CheckBatch sends 1..100 checks to POST {base}/v1/scopes/{scopeID}/decisions:checkBatch.
//
// The error is non-nil only for invalid local input (matching ErrInvalidRequest), refused before
// any network I/O. A response whose items are not exactly the requested ids in input order is an
// Unavailable outcome for the whole batch.
func (c *DecisionClient) CheckBatch(ctx context.Context, scopeID string, checks []BatchCheck) (BatchOutcome, error) {
	if ctx == nil {
		return BatchOutcome{}, invalidDecisionInput("context is required")
	}
	if !decisionScopeID.MatchString(scopeID) {
		return BatchOutcome{}, invalidDecisionInput("scope id does not match the scope grammar")
	}
	if len(checks) < 1 || len(checks) > maxDecisionBatch {
		return BatchOutcome{}, invalidDecisionInput("a batch has 1..100 checks")
	}
	envelope := newDecisionEnvelope()
	ids := make([]string, len(checks))
	seen := make(map[string]bool, len(checks))
	for index, item := range checks {
		if !decisionItemID.MatchString(item.ID) || seen[item.ID] {
			return BatchOutcome{}, invalidDecisionInput("batch ids must be unique and match [A-Za-z0-9._-]{1,64}")
		}
		seen[item.ID] = true
		ids[index] = item.ID
		wire, err := decisionCheckToWire(item.Check)
		if err != nil {
			return BatchOutcome{}, err
		}
		envelope.Checks = append(envelope.Checks, decisionBatchItemWire{ID: item.ID, Check: wire})
	}
	data, err := encodeDecisionEnvelope(envelope)
	if err != nil {
		return BatchOutcome{}, err
	}
	status, header, raw, failure := c.post(ctx, scopeID, "decisions:checkBatch", data)
	if failure != nil {
		return BatchOutcome{Whole: failure}, nil
	}
	return parseDecisionBatch(status, header, raw, ids), nil
}

// post performs the single attempt. A non-nil Unavailable means no response is usable.
func (c *DecisionClient) post(ctx context.Context, scopeID, operation string, data []byte) (int, http.Header, []byte, Outcome) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return 0, nil, nil, Unavailable{&TransportError{err}}
	}
	token := c.token
	if c.provider != nil {
		provided, err := c.provider(ctx)
		if err != nil {
			return 0, nil, nil, Unavailable{err}
		}
		if !validDecisionToken(provided) {
			return 0, nil, nil, Unavailable{&ProtocolError{"token provider returned an invalid bearer credential"}}
		}
		token = provided
	}
	// A plain io.Reader leaves GetBody nil, so the transport cannot silently replay the POST.
	request, err := http.NewRequestWithContext(ctx, http.MethodPost,
		c.base+"/v1/scopes/"+scopeID+"/"+operation, struct{ io.Reader }{bytes.NewReader(data)})
	if err != nil {
		return 0, nil, nil, Unavailable{&TransportError{err}}
	}
	request.ContentLength = int64(len(data))
	request.GetBody = nil
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", DecisionMediaType)
	request.Header.Set("Accept", DecisionMediaType)
	request.Header.Set("Accept-Encoding", "identity")
	response, err := c.http.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return 0, nil, nil, Unavailable{&TransportError{ctx.Err()}}
		}
		return 0, nil, nil, Unavailable{&TransportError{err}}
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return 0, nil, nil, Unavailable{&ProtocolError{"redirect refused"}}
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, c.maxBytes+1))
	if int64(len(raw)) > c.maxBytes {
		return 0, nil, nil, Unavailable{&ProtocolError{"response exceeds limit"}}
	}
	if err != nil {
		if ctx.Err() != nil {
			return 0, nil, nil, Unavailable{&TransportError{ctx.Err()}}
		}
		return 0, nil, nil, Unavailable{&TransportError{err}}
	}
	return response.StatusCode, response.Header, raw, nil
}

func protocolUnavailable(detail string) Unavailable {
	return Unavailable{&ProtocolError{detail}}
}

// decisionHeader returns the single value of a header; a repeated header is a violation.
func decisionHeader(header http.Header, name string) (string, bool, error) {
	values := header.Values(name)
	switch len(values) {
	case 0:
		return "", false, nil
	case 1:
		return values[0], true, nil
	default:
		return "", false, errors.New("repeated " + name)
	}
}

type decisionWireEnvelope struct {
	record    map[string]any
	requestID string
}

func decodeDecisionEnvelope(status int, header http.Header, raw []byte) (decisionWireEnvelope, error) {
	media, ok, err := decisionHeader(header, "Content-Type")
	if err != nil || !ok || !strings.EqualFold(media, DecisionMediaType) {
		return decisionWireEnvelope{}, errors.New("unknown contract or media type")
	}
	if encoding, ok, err := decisionHeader(header, "Content-Encoding"); err != nil || (ok && !strings.EqualFold(encoding, "identity")) {
		return decisionWireEnvelope{}, errors.New("encoded response")
	}
	if cache, ok, err := decisionHeader(header, "Cache-Control"); err != nil || !ok || cache != "no-store" {
		return decisionWireEnvelope{}, errors.New("response is cacheable")
	}
	value, err := decodeStrictDecisionJSON(raw)
	if err != nil {
		return decisionWireEnvelope{}, err
	}
	record, ok := value.(map[string]any)
	if !ok {
		return decisionWireEnvelope{}, errors.New("body is not an object")
	}
	headerID, hasHeaderID, err := decisionHeader(header, "X-Request-Id")
	if err != nil {
		return decisionWireEnvelope{}, err
	}
	bodyID, hasBodyID := record["requestId"]
	if !hasBodyID {
		// The single documented exception: no request id could be generated.
		if status != 500 || record["error"] != "internal_fault" || hasHeaderID {
			return decisionWireEnvelope{}, errors.New("missing requestId")
		}
		return decisionWireEnvelope{record: record}, nil
	}
	id, ok := bodyID.(string)
	if !ok || !decisionRequestID.MatchString(id) {
		return decisionWireEnvelope{}, errors.New("bad requestId")
	}
	if !hasHeaderID || headerID != id {
		return decisionWireEnvelope{}, errors.New("X-Request-Id disagrees with body")
	}
	return decisionWireEnvelope{record: record, requestID: id}, nil
}

func closedDecisionObject(value any, keys ...string) (map[string]any, error) {
	record, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("not an object")
	}
	if len(record) != len(keys) {
		return nil, errors.New("unexpected members")
	}
	for _, key := range keys {
		if _, ok := record[key]; !ok {
			return nil, errors.New("unexpected members")
		}
	}
	return record, nil
}

func decisionTimestamp(value any) (int64, error) {
	number, ok := value.(json.Number)
	if !ok || !decisionInteger.MatchString(string(number)) {
		return 0, errors.New("not an integer")
	}
	parsed, err := strconv.ParseInt(string(number), 10, 64)
	if err != nil || parsed > maxSafeInteger {
		return 0, errors.New("not a safe integer")
	}
	return parsed, nil
}

func decisionASCIIValue(value any) (string, error) {
	text, ok := value.(string)
	if !ok || !decisionASCII.MatchString(text) {
		return "", errors.New("not ASCII")
	}
	return text, nil
}

// parseDecisionValue parses a completed decision; requestID is set by the caller.
func parseDecisionValue(value any, extra ...string) (Outcome, error) {
	record, err := closedDecisionObject(value, append([]string{"kind", "allowed", "code", "policy", "consistency"}, extra...)...)
	if err != nil {
		return nil, err
	}
	allowed, ok := record["allowed"].(bool)
	if !ok {
		return nil, errors.New("allowed is not boolean")
	}
	code, _ := record["code"].(string)
	if code != "ALLOWED" && code != "EXPLICIT_DENY" && code != "NOT_GRANTED" {
		return nil, errors.New("unknown decision code")
	}
	if allowed != (code == "ALLOWED") {
		return nil, errors.New("allowed contradicts code")
	}
	policyRecord, err := closedDecisionObject(record["policy"], "modelId", "policyGeneration", "digest")
	if err != nil {
		return nil, err
	}
	digest, ok := policyRecord["digest"].(string)
	if !ok || !decisionDigest.MatchString(digest) {
		return nil, errors.New("bad digest")
	}
	modelID, err := decisionASCIIValue(policyRecord["modelId"])
	if err != nil {
		return nil, err
	}
	generation, err := decisionASCIIValue(policyRecord["policyGeneration"])
	if err != nil {
		return nil, err
	}
	consistencyRecord, err := closedDecisionObject(record["consistency"], "kind", "observedAtMs", "evaluatedAtMs")
	if err != nil {
		return nil, err
	}
	if consistencyRecord["kind"] != "captured_inputs" {
		return nil, errors.New("unknown consistency")
	}
	observed, err := decisionTimestamp(consistencyRecord["observedAtMs"])
	if err != nil {
		return nil, err
	}
	evaluated, err := decisionTimestamp(consistencyRecord["evaluatedAtMs"])
	if err != nil {
		return nil, err
	}
	if observed > evaluated {
		return nil, errors.New("observed after evaluated")
	}
	policy := DecisionPolicy{ModelID: modelID, PolicyGeneration: generation, Digest: digest}
	consistency := DecisionConsistency{ObservedAtMs: observed, EvaluatedAtMs: evaluated}
	if allowed {
		return Allowed{Code: code, Policy: policy, Consistency: consistency}, nil
	}
	return Denied{Code: code, Policy: policy, Consistency: consistency}, nil
}

func withDecisionRequestID(outcome Outcome, requestID string) Outcome {
	switch o := outcome.(type) {
	case Allowed:
		o.RequestID = requestID
		return o
	case Denied:
		o.RequestID = requestID
		return o
	case NoDecision:
		o.RequestID = requestID
		return o
	}
	return outcome
}

func parseDecisionNoDecision(record map[string]any, extra ...string) (string, error) {
	if _, err := closedDecisionObject(record, append([]string{"kind", "error"}, extra...)...); err != nil {
		return "", err
	}
	code, _ := record["error"].(string)
	if _, ok := decisionStatusByError[code]; !ok {
		return "", errors.New("unknown error code")
	}
	return code, nil
}

func parseWholeNoDecision(envelope decisionWireEnvelope, status int) Outcome {
	var extra []string
	if envelope.requestID != "" {
		extra = []string{"requestId"}
	}
	code, err := parseDecisionNoDecision(envelope.record, extra...)
	if err != nil {
		return protocolUnavailable(err.Error())
	}
	if decisionStatusByError[code] != status {
		return protocolUnavailable("status disagrees with error")
	}
	return NoDecision{ErrorCode: code, Status: status, RequestID: envelope.requestID}
}

func parseDecisionSingle(status int, header http.Header, raw []byte) Outcome {
	envelope, err := decodeDecisionEnvelope(status, header, raw)
	if err != nil {
		return protocolUnavailable(err.Error())
	}
	switch envelope.record["kind"] {
	case "decision":
		if status != 200 || envelope.requestID == "" {
			return protocolUnavailable("decision with non-200 status")
		}
		outcome, err := parseDecisionValue(envelope.record, "requestId")
		if err != nil {
			return protocolUnavailable(err.Error())
		}
		return withDecisionRequestID(outcome, envelope.requestID)
	case "no_decision":
		return parseWholeNoDecision(envelope, status)
	}
	return protocolUnavailable("unknown response kind")
}

func parseDecisionBatch(status int, header http.Header, raw []byte, ids []string) BatchOutcome {
	envelope, err := decodeDecisionEnvelope(status, header, raw)
	if err != nil {
		return BatchOutcome{Whole: protocolUnavailable(err.Error())}
	}
	if envelope.record["kind"] == "no_decision" {
		whole := parseWholeNoDecision(envelope, status)
		if _, ok := whole.(NoDecision); ok {
			return BatchOutcome{Whole: whole, RequestID: envelope.requestID}
		}
		return BatchOutcome{Whole: whole}
	}
	results, err := parseDecisionBatchResults(envelope, status, ids)
	if err != nil {
		return BatchOutcome{Whole: protocolUnavailable(err.Error())}
	}
	return BatchOutcome{RequestID: envelope.requestID, Results: results}
}

func parseDecisionBatchResults(envelope decisionWireEnvelope, status int, ids []string) ([]BatchResult, error) {
	if envelope.record["kind"] != "batch" || status != 200 || envelope.requestID == "" {
		return nil, errors.New("unknown batch response")
	}
	batch, err := closedDecisionObject(envelope.record, "kind", "requestId", "results")
	if err != nil {
		return nil, err
	}
	entries, ok := batch["results"].([]any)
	if !ok || len(entries) < 1 || len(entries) > maxDecisionBatch {
		return nil, errors.New("bad results")
	}
	if len(entries) != len(ids) {
		return nil, errors.New("results do not match the requested ids")
	}
	results := make([]BatchResult, len(entries))
	for index, entry := range entries {
		outer, err := closedDecisionObject(entry, "id", "result")
		if err != nil {
			return nil, fmt.Errorf("results[%d]: %w", index, err)
		}
		id, ok := outer["id"].(string)
		if !ok || id != ids[index] {
			// Requested ids are unique and valid, so an exact positional match also proves the
			// response's ids are valid, unique, complete and in input order.
			return nil, fmt.Errorf("results[%d]: id is not the requested id", index)
		}
		inner, ok := outer["result"].(map[string]any)
		if !ok {
			return nil, fmt.Errorf("results[%d]: bad result", index)
		}
		var outcome Outcome
		switch inner["kind"] {
		case "decision":
			outcome, err = parseDecisionValue(inner)
			if err != nil {
				return nil, fmt.Errorf("results[%d]: %w", index, err)
			}
		case "no_decision":
			code, err := parseDecisionNoDecision(inner)
			if err != nil {
				return nil, fmt.Errorf("results[%d]: %w", index, err)
			}
			if !decisionItemErrors[code] {
				return nil, fmt.Errorf("results[%d]: error is not an item error", index)
			}
			outcome = NoDecision{ErrorCode: code}
		default:
			return nil, fmt.Errorf("results[%d]: unknown result kind", index)
		}
		results[index] = BatchResult{ID: id, Outcome: withDecisionRequestID(outcome, envelope.requestID)}
	}
	return results, nil
}

// decodeStrictDecisionJSON decodes one JSON value into map[string]any, []any, json.Number,
// string, bool or nil. It refuses invalid UTF-8, lone surrogate escapes, duplicate keys, nesting
// deeper than 32 and trailing data: anything encoding/json would otherwise accept by rewriting or
// by letting the last duplicate win.
func decodeStrictDecisionJSON(raw []byte) (any, error) {
	if !utf8.Valid(raw) || hasLoneSurrogateEscape(raw) {
		return nil, errors.New("body is not JSON")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	value, err := decodeStrictDecisionValue(decoder, 1)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("body is not JSON")
	}
	return value, nil
}

func decodeStrictDecisionValue(decoder *json.Decoder, depth int) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, errors.New("body is not JSON")
	}
	delimiter, ok := token.(json.Delim)
	if !ok {
		return token, nil
	}
	if depth > maxDecisionJSONDepth {
		return nil, errors.New("body nests too deeply")
	}
	switch delimiter {
	case '{':
		record := map[string]any{}
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return nil, errors.New("body is not JSON")
			}
			key, ok := keyToken.(string)
			if !ok {
				return nil, errors.New("body is not JSON")
			}
			if _, duplicate := record[key]; duplicate {
				return nil, errors.New("duplicate key")
			}
			value, err := decodeStrictDecisionValue(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			record[key] = value
		}
		if _, err := decoder.Token(); err != nil {
			return nil, errors.New("body is not JSON")
		}
		return record, nil
	case '[':
		list := []any{}
		for decoder.More() {
			value, err := decodeStrictDecisionValue(decoder, depth+1)
			if err != nil {
				return nil, err
			}
			list = append(list, value)
		}
		if _, err := decoder.Token(); err != nil {
			return nil, errors.New("body is not JSON")
		}
		return list, nil
	}
	return nil, errors.New("body is not JSON")
}
