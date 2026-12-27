package rolebook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// validate checks a complete HTTP 200 body of one operation, as call does.
func validate(op string, raw []byte) error {
	return validateSchema(operations[op].response, raw)
}

func validateSchema(name string, raw []byte) error {
	value, err := parseResponse(raw)
	if err != nil {
		return err
	}
	return matchResponse(name, value)
}

// referenceParse is the two-pass definition parseResponse must agree with: one token walk that
// only checks, then an ordinary decode into any.
func referenceParse(raw []byte) (any, bool) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if !utf8.Valid(raw) || hasLoneSurrogateEscape(raw) || !referenceUnique(decoder, 1) {
		return nil, false
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, false
	}
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return nil, false
	}
	return value, true
}

func referenceUnique(decoder *json.Decoder, depth int) bool {
	token, err := decoder.Token()
	if err != nil {
		return false
	}
	delimiter, container := token.(json.Delim)
	if !container {
		return true
	}
	if depth > 64 {
		return false
	}
	keys := map[string]bool{}
	for decoder.More() {
		if delimiter == '{' {
			token, err := decoder.Token()
			key, ok := token.(string)
			if err != nil || !ok || keys[key] {
				return false
			}
			keys[key] = true
		}
		if !referenceUnique(decoder, depth+1) {
			return false
		}
	}
	_, err = decoder.Token()
	return err == nil
}

func nested(open, inner, end string, levels int) string {
	return strings.Repeat(open, levels) + inner + strings.Repeat(end, levels)
}

var strictJSONCases = []struct {
	name, raw string
	valid     bool
}{
	{"null", `null`, true},
	{"scalars", ` [true,false,null,"",0,-0,1.5,1e3,9007199254740993] `, true},
	{"empty containers", `{"a":{},"b":[],"c":[[],{}]}`, true},
	{"empty key", `{"":null}`, true},
	{"same key in sibling objects", `[{"a":1},{"a":1},{"b":{"a":1}}]`, true},
	{"keys that differ in case", `{"a":1,"A":2}`, true},
	{"surrogate pair", `"\ud83d\ude00"`, true},
	{"duplicate key", `{"a":1,"a":1}`, false},
	{"duplicate after null", `{"a":null,"a":1}`, false},
	{"escaped duplicate after null", `{"a":null,"\u0061":1}`, false},
	{"escaped duplicate null after null", `{"\u0061":null,"a":null}`, false},
	{"duplicate empty key", `{"":null,"":null}`, false},
	{"nested escaped duplicate", `{"x":[{"allowed":null,"\u0061llowed":true}]}`, false},
	{"invalid UTF-8 value", "\"\xff\"", false},
	{"invalid UTF-8 key", "{\"\xff\":1}", false},
	{"encoded surrogate", "\"\xed\xa0\x80\"", false},
	{"lone high surrogate", `"\ud800"`, false},
	{"lone low surrogate", `{"\udc00":1}`, false},
	{"reversed surrogates", `"\udc00\ud800"`, false},
	{"array depth 64", nested("[", "", "]", 64), true},
	{"array depth 65", nested("[", "", "]", 65), false},
	{"object depth 64", nested(`{"a":`, "0", "}", 64), true},
	{"object depth 65", nested(`{"a":`, "0", "}", 65), false},
	{"largest float", `1.7976931348623157e308`, true},
	{"number overflow", `1e400`, false},
	{"nested number overflow", `{"a":[-1e400]}`, false},
	{"trailing value", `{} {}`, false},
	{"trailing null", `null null`, false},
	{"trailing text", `{} x`, false},
	{"trailing close", `{}}`, false},
	{"empty", ``, false},
	{"blank", ` `, false},
	{"truncated object", `{"a":1`, false},
	{"truncated array", `[1`, false},
	{"trailing comma in object", `{"a":1,}`, false},
	{"trailing comma in array", `[1,]`, false},
	{"leading comma", `[,1]`, false},
	{"missing comma", `[1 2]`, false},
	{"missing colon", `{"a" 1}`, false},
	{"missing value", `{"a":}`, false},
	{"non-string key", `{1:2}`, false},
	{"mismatched close", `[1}`, false},
	{"leading zero", `01`, false},
	{"control character", "\"\n\"", false},
	{"byte order mark", "\ufeff{}", false},
}

func TestParseResponseMatchesTwoPassReference(t *testing.T) {
	for _, tc := range strictJSONCases {
		t.Run(tc.name, func(t *testing.T) {
			want, wantOK := referenceParse([]byte(tc.raw))
			if wantOK != tc.valid {
				t.Fatalf("reference accepted = %v, want %v", wantOK, tc.valid)
			}
			got, err := parseResponse([]byte(tc.raw))
			var protocol *ProtocolError
			if (err == nil) != tc.valid || (err != nil && !errors.As(err, &protocol)) {
				t.Fatalf("got error %v, want valid = %v", err, tc.valid)
			}
			// DeepEqual also tells an empty container from a nil one.
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("got %#v, want %#v", got, want)
			}
		})
	}
}

func FuzzParseResponse(f *testing.F) {
	for _, tc := range strictJSONCases {
		f.Add([]byte(tc.raw))
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		want, wantOK := referenceParse(raw)
		got, err := parseResponse(raw)
		if (err == nil) != wantOK || !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, %v; want %#v, %v", got, err, want, wantOK)
		}
	})
}

// Each body would pass or partly fill the typed result if encoding/json saw it first.
func TestUnsafeResponsesNeverReachTypedResults(t *testing.T) {
	for name, body := range map[string]string{
		"escaped duplicate after null": `{"allowed":null,"\u0061llowed":true,"code":"ALLOWED"}`,
		"invalid UTF-8":                "{\"allowed\":true,\"code\":\"ALLOWED\xff\"}",
		"lone surrogate":               `{"allowed":true,"code":"ALLOWED\ud800"}`,
		"number overflow":              `{"allowed":true,"code":"ALLOWED","x":1e400}`,
		"trailing data":                `{"allowed":true,"code":"ALLOWED"}{}`,
		"excessive nesting":            `{"allowed":true,"code":"ALLOWED","x":` + nested("[", "", "]", 64) + `}`,
		"schema failure":               `{"allowed":true,"code":"ALLOWED","x":1}`,
	} {
		for _, status := range []int{200, 400} {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(status, body), nil }, 1)
			out, err := c.Authorize(context.Background(), Ref{"project", "1"}, "read")
			var protocol *ProtocolError
			var remote *HTTPError
			if out != (Decision{}) {
				t.Errorf("%s: HTTP %d filled the result: %#v", name, status, out)
			}
			if status == 200 && !errors.As(err, &protocol) {
				t.Errorf("%s: got %v, want a protocol error", name, err)
			}
			if status == 400 && (!errors.As(err, &remote) || remote.Code != "UNEXPECTED_RESPONSE") {
				t.Errorf("%s: got %v, want UNEXPECTED_RESPONSE", name, err)
			}
		}
	}
}

func TestTypedDecodeFailureIsProtocolError(t *testing.T) {
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
	}, 1)
	var out struct {
		Allowed string `json:"allowed"`
	}
	input := map[string]any{"resource": Ref{"project", "1"}, "action": "read"}
	err := c.call(context.Background(), "sharing.authorize", input, &out)
	var protocol *ProtocolError
	if !errors.As(err, &protocol) || protocol.Detail != "response types do not match contract" {
		t.Fatalf("got %v, want the typed decode error", err)
	}
}

func TestExplainFailuresFallThroughToError(t *testing.T) {
	for _, tc := range []struct {
		name, body, result, code string
		status                   int
	}{
		{"fixed body", `{"error":{"code":"INVALID_REQUEST","message":"Invalid request"}}`, "INVALID_REQUEST", "", 400},
		{"ordinary error", `{"error":{"code":"INVALID_REQUEST","message":"other"}}`, "", "INVALID_REQUEST", 400},
		{"status without a fixed body", `{"error":{"code":"UNAUTHENTICATED","message":"other"}}`, "", "UNAUTHENTICATED", 401},
		{"neither schema", `{"error":{"code":"RATE_LIMITED","message":"other"}}`, "", "UNEXPECTED_RESPONSE", 429},
		{"escaped duplicate", `{"error":{"code":null,"\u0063ode":"INVALID_REQUEST","message":"Invalid request"}}`, "", "UNEXPECTED_RESPONSE", 400},
		{"trailing data", `{"error":{"code":"INVALID_REQUEST","message":"Invalid request"}} {}`, "", "UNEXPECTED_RESPONSE", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := testClient(t, func(*http.Request) (*http.Response, error) { return response(tc.status, tc.body), nil }, 1)
			out, err := c.Explain(context.Background(), ExplainRequest{Resource: Ref{"project", "1"}, Action: "read"})
			if out.OK || out.Code != tc.result {
				t.Fatalf("got result %#v, want code %q", out, tc.result)
			}
			var remote *HTTPError
			if tc.code == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else if !errors.As(err, &remote) || remote.Status != tc.status || remote.Code != tc.code {
				t.Fatalf("got %v, want HTTP %d %s", err, tc.status, tc.code)
			}
		})
	}
}

// The decision service keeps its own limit and number type.
func TestDecisionParserKeepsItsOwnLimits(t *testing.T) {
	if _, err := decodeStrictDecisionJSON([]byte(nested("[", "", "]", 32))); err != nil {
		t.Errorf("32 levels refused: %v", err)
	}
	if _, err := decodeStrictDecisionJSON([]byte(nested("[", "", "]", 33))); err == nil {
		t.Error("33 levels accepted")
	}
	if value, err := decodeStrictDecisionJSON([]byte(`1.0`)); err != nil || value != json.Number("1.0") {
		t.Errorf("got %#v, %v, want the number as written", value, err)
	}
	if value, err := parseResponse([]byte(`1.0`)); err != nil || value != float64(1) {
		t.Errorf("got %#v, %v, want float64", value, err)
	}
}

func TestOperationsMatchHTTPContract(t *testing.T) {
	raw, err := os.ReadFile("../../packages/http/openapi.json")
	if os.IsNotExist(err) {
		t.Skip("server source is not in installed module")
	}
	if err != nil {
		t.Fatal(err)
	}
	type content struct {
		Content map[string]struct {
			Schema struct {
				Ref string `json:"$ref"`
			} `json:"schema"`
		} `json:"content"`
	}
	var doc struct {
		Paths map[string]struct {
			Post struct {
				RequestBody content            `json:"requestBody"`
				Responses   map[string]content `json:"responses"`
			} `json:"post"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	contract := map[string]operationSchemas{}
	for path, item := range doc.Paths {
		name := func(c content) string {
			return strings.TrimPrefix(c.Content["application/json"].Schema.Ref, "#/components/schemas/")
		}
		contract[strings.TrimPrefix(path, "/v1/")] = operationSchemas{name(item.Post.RequestBody), name(item.Post.Responses["200"])}
	}
	// This SDK has no method for it.
	delete(contract, "sharing.describeInheritedAccess")
	if len(operations) != 16 || !reflect.DeepEqual(operations, contract) {
		t.Fatalf("operations differ from the HTTP contract:\ngot:  %v\nwant: %v", operations, contract)
	}
	for op := range operations {
		if _, ok := lookupOperation(operations, op); !ok {
			t.Errorf("%s: a schema is missing", op)
		}
	}
}

func TestIncompleteOperationsFailBeforeCredentialsAndTransport(t *testing.T) {
	table := map[string]operationSchemas{
		"complete":         {"AuthorizeRequest", "AuthorizeResult"},
		"empty":            {},
		"no request":       {"", "AuthorizeResult"},
		"no response":      {"AuthorizeRequest", ""},
		"unknown request":  {"MissingRequest", "AuthorizeResult"},
		"unknown response": {"AuthorizeRequest", "MissingResult"},
	}
	for _, op := range []string{"complete", "empty", "no request", "no response", "unknown request", "unknown response", "not listed"} {
		t.Run(op, func(t *testing.T) {
			provided, sent := 0, 0
			c, err := NewClient(Options{
				BaseURL:     "https://example.test/api",
				MaxAttempts: 3,
				Timeout:     time.Second,
				HeaderProvider: func(context.Context) (http.Header, error) {
					provided++
					return nil, nil
				},
				HTTPClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
					sent++
					return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
				})},
			})
			if err != nil {
				t.Fatal(err)
			}
			var out Decision
			input := map[string]any{"resource": Ref{"project", "1"}, "action": "read"}
			err = c.callWith(context.Background(), table, op, input, &out)
			if op == "complete" {
				if err != nil || !out.Allowed || provided != 1 || sent != 1 {
					t.Fatalf("control call: %#v, %v, %d provider and %d transport calls", out, err, provided, sent)
				}
				return
			}
			if !errors.Is(err, ErrInvalidRequest) || out != (Decision{}) || provided != 0 || sent != 0 {
				t.Fatalf("got %#v, %v, %d provider and %d transport calls", out, err, provided, sent)
			}
		})
	}
}
