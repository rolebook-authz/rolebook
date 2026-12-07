package rolebook

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

type explainWireFixture struct {
	FixedBodies map[string]struct {
		Status int    `json:"status"`
		Text   string `json:"text"`
	} `json:"fixedBodies"`
	Explained map[string]json.RawMessage `json:"explained"`
	DeepCases struct {
		Sample               string         `json:"sample"`
		TreePath             []any          `json:"treePath"`
		Leaf                 map[string]any `json:"leaf"`
		LogicalWrapper       map[string]any `json:"logicalWrapper"`
		CoreMaximumLevels    int            `json:"coreMaximumLevels"`
		CoreMaximumJsonDepth int            `json:"coreMaximumJsonDepth"`
		HostileLevels        int            `json:"hostileLevels"`
		ParserLevels         int            `json:"parserLevels"`
	} `json:"deepCases"`
	Cases []struct {
		Name      string          `json:"name"`
		Status    int             `json:"status"`
		RawBody   *string         `json:"rawBody"`
		Body      json.RawMessage `json:"body"`
		Explained string          `json:"explained"`
		Patch     []struct {
			Path  []any `json:"path"`
			Value any   `json:"value"`
		} `json:"patch"`
		Expect struct {
			Kind      string `json:"kind"`
			Explained string `json:"explained"`
			Result    *struct {
				OK   bool   `json:"ok"`
				Code string `json:"code"`
			} `json:"result"`
			Status int    `json:"status"`
			Code   string `json:"code"`
		} `json:"expect"`
	} `json:"cases"`
}

func loadExplainFixture(t *testing.T) explainWireFixture {
	t.Helper()
	raw, err := os.ReadFile("../../packages/http/tests/fixtures/explain-wire.json")
	if os.IsNotExist(err) {
		t.Skip("server wire fixture is not in installed module")
	}
	if err != nil {
		t.Fatal(err)
	}
	var fixture explainWireFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	return fixture
}

func deepCopyJSON(t *testing.T, v any) any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func setAtPath(t *testing.T, root any, path []any, value any) {
	t.Helper()
	cur := root
	for i := 0; i < len(path)-1; i++ {
		switch seg := path[i].(type) {
		case string:
			cur = cur.(map[string]any)[seg]
		case float64:
			cur = cur.([]any)[int(seg)]
		default:
			t.Fatalf("unexpected path segment %T", seg)
		}
	}
	last := path[len(path)-1]
	switch seg := last.(type) {
	case string:
		cur.(map[string]any)[seg] = value
	case float64:
		cur.([]any)[int(seg)] = value
	default:
		t.Fatalf("unexpected path segment %T", seg)
	}
}

func nestedExplainTree(t *testing.T, fixture explainWireFixture, levels int) any {
	t.Helper()
	node := deepCopyJSON(t, fixture.DeepCases.Leaf)
	for i := 0; i < levels; i++ {
		wrapper := deepCopyJSON(t, fixture.DeepCases.LogicalWrapper).(map[string]any)
		wrapper["children"] = []any{node}
		node = wrapper
	}
	return node
}

func explainedWithTree(t *testing.T, fixture explainWireFixture, levels int) []byte {
	t.Helper()
	var root any
	if err := json.Unmarshal(fixture.Explained[fixture.DeepCases.Sample], &root); err != nil {
		t.Fatal(err)
	}
	setAtPath(t, root, fixture.DeepCases.TreePath, nestedExplainTree(t, fixture, levels))
	raw, err := json.Marshal(root)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestExplainEveryCanonicalWireCase(t *testing.T) {
	fixture := loadExplainFixture(t)
	if len(fixture.Cases) <= 40 {
		t.Fatalf("expected >40 wire cases, got %d", len(fixture.Cases))
	}
	project := Ref{"project", "project_1"}
	viewer := Ref{"user", "viewer"}

	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			var body string
			switch {
			case tc.RawBody != nil:
				body = *tc.RawBody
			case len(tc.Body) > 0:
				body = string(tc.Body)
			default:
				var value any
				if err := json.Unmarshal(fixture.Explained[tc.Explained], &value); err != nil {
					t.Fatal(err)
				}
				for _, patch := range tc.Patch {
					setAtPath(t, value, patch.Path, patch.Value)
				}
				raw, err := json.Marshal(value)
				if err != nil {
					t.Fatal(err)
				}
				body = string(raw)
			}

			c := testClient(t, func(*http.Request) (*http.Response, error) {
				return response(tc.Status, body), nil
			}, 1)
			got, err := c.Explain(context.Background(), ExplainRequest{
				Resource: project,
				Action:   "read",
				Subject:  &viewer,
			})

			switch tc.Expect.Kind {
			case "result":
				if err != nil {
					t.Fatalf("expected result, got error %v", err)
				}
				if tc.Expect.Explained != "" {
					var want ExplainResult
					if err := json.Unmarshal(fixture.Explained[tc.Expect.Explained], &want); err != nil {
						t.Fatal(err)
					}
					if !reflect.DeepEqual(got, want) {
						t.Fatalf("result mismatch:\ngot:  %#v\nwant: %#v", got, want)
					}
					reencoded, err := json.Marshal(got)
					if err != nil {
						t.Fatalf("failed to re-marshal ExplainResult: %v", err)
					}
					if err := validate("sharing.explain", reencoded); err != nil {
						t.Fatalf("re-marshaled ExplainResult failed wire schema validation: %v\njson: %s", err, string(reencoded))
					}
				} else if tc.Expect.Result != nil {
					want := ExplainResult{OK: tc.Expect.Result.OK, Code: tc.Expect.Result.Code}
					if !reflect.DeepEqual(got, want) {
						t.Fatalf("failure result mismatch:\ngot:  %#v\nwant: %#v", got, want)
					}
				} else {
					t.Fatal("case missing expected result")
				}
			case "error":
				if err == nil {
					t.Fatalf("expected error, got result %#v", got)
				}
				if got.OK || got.Explanation != nil {
					t.Fatalf("error case returned populated result: %#v", got)
				}
				if tc.Expect.Status == 200 {
					var pe *ProtocolError
					if !errors.As(err, &pe) {
						t.Fatalf("expected *ProtocolError, got %T: %v", err, err)
					}
				} else {
					var he *HTTPError
					if !errors.As(err, &he) {
						t.Fatalf("expected *HTTPError, got %T: %v", err, err)
					}
					if he.Status != tc.Expect.Status || he.Code != tc.Expect.Code {
						t.Fatalf("got HTTP %d (%s), want HTTP %d (%s)", he.Status, he.Code, tc.Expect.Status, tc.Expect.Code)
					}
				}
			default:
				t.Fatalf("unknown expect kind %q", tc.Expect.Kind)
			}
		})
	}
}

func TestExplainRequestIsExactlyTheInput(t *testing.T) {
	notFound := `{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}`
	var requests []struct {
		method string
		url    string
		body   map[string]any
	}
	c := testClient(t, func(r *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(r.Body)
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatal(err)
		}
		requests = append(requests, struct {
			method string
			url    string
			body   map[string]any
		}{r.Method, r.URL.String(), decoded})
		return response(404, notFound), nil
	}, 1)

	project := Ref{"project", "project_1"}
	viewer := Ref{"user", "viewer"}
	metaField := "metadata.title"
	emptyField := ""
	res, err := c.Explain(context.Background(), ExplainRequest{
		Resource: project,
		Action:   "read",
		Subject:  &viewer,
		Field:    &metaField,
	})
	if err != nil || res.OK || res.Code != "NOT_FOUND_OR_DENIED" {
		t.Fatal(res, err)
	}
	res, err = c.Explain(context.Background(), ExplainRequest{
		Resource: project,
		Action:   "read",
	})
	if err != nil || res.OK || res.Code != "NOT_FOUND_OR_DENIED" {
		t.Fatal(res, err)
	}
	res, err = c.Explain(context.Background(), ExplainRequest{
		Resource: project,
		Action:   "read",
		Field:    &emptyField,
	})
	if err != nil || res.OK || res.Code != "NOT_FOUND_OR_DENIED" {
		t.Fatal(res, err)
	}
	if len(requests) != 3 {
		t.Fatal(len(requests))
	}
	if requests[0].method != http.MethodPost || requests[0].url != "https://example.test/api/v1/sharing.explain" {
		t.Fatal(requests[0])
	}
	wantFull := map[string]any{
		"resource": map[string]any{"type": "project", "id": "project_1"},
		"action":   "read",
		"subject":  map[string]any{"type": "user", "id": "viewer"},
		"field":    "metadata.title",
	}
	if !reflect.DeepEqual(requests[0].body, wantFull) {
		t.Fatalf("got %#v, want %#v", requests[0].body, wantFull)
	}
	wantMinimal := map[string]any{
		"resource": map[string]any{"type": "project", "id": "project_1"},
		"action":   "read",
	}
	if !reflect.DeepEqual(requests[1].body, wantMinimal) {
		t.Fatalf("got %#v, want %#v", requests[1].body, wantMinimal)
	}
	wantEmptyField := map[string]any{
		"resource": map[string]any{"type": "project", "id": "project_1"},
		"action":   "read",
		"field":    "",
	}
	if !reflect.DeepEqual(requests[2].body, wantEmptyField) {
		t.Fatalf("got %#v, want %#v", requests[2].body, wantEmptyField)
	}
}

func TestExplainInvalidRequestsFailBeforeTransport(t *testing.T) {
	calls, providers := 0, 0
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		calls++
		return nil, errors.New("must not send")
	}, 3)
	c.provider = func(context.Context) (http.Header, error) {
		providers++
		return nil, nil
	}
	project := Ref{"project", "project_1"}
	long := strings.Repeat("😀", 65)
	emptySubject := Ref{"user", ""}
	longSubject := Ref{"user", long}
	badUTF8Subject := Ref{"user", "v\xff"}
	badUTF8Field := "meta\xff"
	cases := map[string]ExplainRequest{
		"empty resource":         {Resource: Ref{}, Action: "read"},
		"long resource id":       {Resource: Ref{"project", long}, Action: "read"},
		"invalid UTF-8 resource": {Resource: Ref{"project", "p\xff"}, Action: "read"},
		"invalid UTF-8 action":   {Resource: project, Action: "re\xc3ad"},
		"surrogate half action":  {Resource: project, Action: "\xed\xa0\x80"},
		"empty subject id":       {Resource: project, Action: "read", Subject: &emptySubject},
		"long subject id":        {Resource: project, Action: "read", Subject: &longSubject},
		"invalid UTF-8 subject":  {Resource: project, Action: "read", Subject: &badUTF8Subject},
		"invalid UTF-8 field":    {Resource: project, Action: "read", Field: &badUTF8Field},
	}
	for name, req := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := c.Explain(context.Background(), req)
			var transport *TransportError
			if !errors.Is(err, ErrInvalidRequest) || errors.As(err, &transport) {
				t.Fatalf("expected ErrInvalidRequest, got %v", err)
			}
		})
	}
	if calls != 0 || providers != 0 {
		t.Fatalf("invalid explain requests reached credentials or transport: calls=%d providers=%d", calls, providers)
	}
}

func TestExplainNeverRetried(t *testing.T) {
	unavailable := `{"error":{"code":"INSPECTION_UNAVAILABLE","message":"Inspection unavailable"}}`
	notFound := `{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}`
	project := Ref{"project", "project_1"}

	calls := 0
	var next func() (*http.Response, error)
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		calls++
		return next()
	}, 5)

	// 1. Fixed 503 INSPECTION_UNAVAILABLE returns result after 1 attempt.
	next = func() (*http.Response, error) {
		if calls == 1 {
			return response(503, unavailable), nil
		}
		return response(404, notFound), nil
	}
	res, err := c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	if err != nil || res.OK || res.Code != "INSPECTION_UNAVAILABLE" || calls != 1 {
		t.Fatalf("503 explain retried or misclassified: res=%#v err=%v calls=%d", res, err, calls)
	}

	// 2. Non-fixed 502 returns HTTPError after 1 attempt.
	next = func() (*http.Response, error) {
		return response(502, "bad gateway"), nil
	}
	_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) || httpErr.Status != 502 || httpErr.Code != "UNEXPECTED_RESPONSE" || calls != 2 {
		t.Fatalf("502 explain retried or misclassified: err=%v calls=%d", err, calls)
	}

	// 3. Transport error is not retried.
	next = func() (*http.Response, error) {
		return nil, errors.New("network down")
	}
	_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	var transportErr *TransportError
	if !errors.As(err, &transportErr) || calls != 3 {
		t.Fatalf("transport explain retried or misclassified: err=%v calls=%d", err, calls)
	}

	// 4. Other operations still retry as configured.
	next = func() (*http.Response, error) {
		if calls == 4 {
			return response(503, "{}"), nil
		}
		return response(200, `{"allowed":true,"code":"ALLOWED"}`), nil
	}
	decision, err := c.Authorize(context.Background(), project, "read")
	if err != nil || !decision.Allowed || calls != 5 {
		t.Fatalf("authorize retry broken: decision=%#v err=%v calls=%d", decision, err, calls)
	}
}

func TestExplainDeepNestingAndRecursionBounds(t *testing.T) {
	fixture := loadExplainFixture(t)
	project := Ref{"project", "project_1"}

	// Core maximum condition depth (16 logical levels, JSON depth 40) is accepted.
	maxValidRaw := explainedWithTree(t, fixture, fixture.DeepCases.CoreMaximumLevels)
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(200, string(maxValidRaw)), nil
	}, 1)
	res, err := c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	if err != nil || !res.OK || res.Code != "EXPLAINED" || res.Explanation == nil {
		t.Fatalf("core max depth rejected: res=%#v err=%v", res, err)
	}
	// Verify all 16 nested logical wrappers + leaf decoded intact.
	node := res.Explanation.Decision.Trace[0].Details.Condition.Tree
	depth := 0
	for node != nil && node.Kind == "logical" {
		depth++
		if len(node.Children) != 1 {
			t.Fatalf("expected 1 child at level %d, got %d", depth, len(node.Children))
		}
		node = &node.Children[0]
	}
	if depth != fixture.DeepCases.CoreMaximumLevels || node == nil || node.Kind != "leaf" {
		t.Fatalf("decoded tree depth=%d leaf=%#v", depth, node)
	}

	// Hostile condition tree (200 logical levels) is rejected with ProtocolError.
	hostileRaw := explainedWithTree(t, fixture, fixture.DeepCases.HostileLevels)
	c = testClient(t, func(*http.Request) (*http.Response, error) {
		return response(200, string(hostileRaw)), nil
	}, 1)
	_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	var pe *ProtocolError
	if !errors.As(err, &pe) {
		t.Fatalf("hostile tree was not a ProtocolError: %v", err)
	}

	// Deep error bodies keep their HTTP status with UNEXPECTED_RESPONSE.
	deepErrRaw, err := json.Marshal(map[string]any{"error": nestedExplainTree(t, fixture, fixture.DeepCases.HostileLevels)})
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []int{400, 404, 429, 500, 503} {
		c = testClient(t, func(*http.Request) (*http.Response, error) {
			return response(status, string(deepErrRaw)), nil
		}, 1)
		_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
		var he *HTTPError
		if !errors.As(err, &he) || he.Status != status || he.Code != "UNEXPECTED_RESPONSE" {
			t.Fatalf("status %d deep error: got %v", status, err)
		}
	}

	// Parser-level extreme nesting (100,000 levels) is rejected safely without stack overflow.
	levels := fixture.DeepCases.ParserLevels
	deepArrays := strings.Repeat("[", levels) + strings.Repeat("]", levels)
	c = testClient(t, func(*http.Request) (*http.Response, error) {
		return response(200, deepArrays), nil
	}, 1)
	_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	if !errors.As(err, &pe) {
		t.Fatalf("100k nested arrays 200: got %v", err)
	}
	c = testClient(t, func(*http.Request) (*http.Response, error) {
		return response(404, deepArrays), nil
	}, 1)
	_, err = c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	var he *HTTPError
	if !errors.As(err, &he) || he.Status != 404 || he.Code != "UNEXPECTED_RESPONSE" {
		t.Fatalf("100k nested arrays 404: got %v", err)
	}

	// Direct matches() rejects deep tree beyond maxValidationDepth.
	if matches(schemas["InspectionConditionNode"], nestedExplainTree(t, fixture, fixture.DeepCases.HostileLevels)) {
		t.Fatal("matches accepted hostile tree")
	}
	if !matches(schemas["InspectionConditionNode"], nestedExplainTree(t, fixture, fixture.DeepCases.CoreMaximumLevels)) {
		t.Fatal("matches rejected core maximum tree")
	}
}

func TestExplainResponseSizeLimitAndLoneSurrogates(t *testing.T) {
	fixture := loadExplainFixture(t)
	project := Ref{"project", "project_1"}

	// Oversized response returns ProtocolError even on 404.
	c := testClient(t, func(*http.Request) (*http.Response, error) {
		return response(404, fixture.FixedBodies["NOT_FOUND_OR_DENIED"].Text), nil
	}, 1)
	c.maxBytes = 16
	_, err := c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"})
	var pe *ProtocolError
	if !errors.As(err, &pe) {
		t.Fatalf("expected *ProtocolError for oversized response, got %v", err)
	}

	// Lone surrogate inside an otherwise-valid string field is rejected.
	var compact []byte
	var tmp any
	if err := json.Unmarshal(fixture.Explained["allowed"], &tmp); err != nil {
		t.Fatal(err)
	}
	compact, err = json.Marshal(tmp)
	if err != nil {
		t.Fatal(err)
	}
	allowedRaw := string(compact)
	withLoneHigh := strings.Replace(allowedRaw, `"sharingRevision":"1"`, `"sharingRevision":"\ud800"`, 1)
	withLoneLow := strings.Replace(allowedRaw, `"sharingRevision":"1"`, `"sharingRevision":"\udc00"`, 1)
	withValidPair := strings.Replace(allowedRaw, `"sharingRevision":"1"`, `"sharingRevision":"\ud83d\ude00"`, 1)
	withEscapedBackslash := strings.Replace(allowedRaw, `"sharingRevision":"1"`, `"sharingRevision":"\\ud800"`, 1)
	if withLoneHigh == allowedRaw || withLoneLow == allowedRaw || withValidPair == allowedRaw || withEscapedBackslash == allowedRaw {
		t.Fatal("failed to substitute sharingRevision in fixture")
	}

	for _, bad := range []string{withLoneHigh, withLoneLow} {
		c := testClient(t, func(*http.Request) (*http.Response, error) {
			return response(200, bad), nil
		}, 1)
		if _, err := c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"}); !errors.As(err, &pe) {
			t.Fatalf("accepted lone surrogate escape: %v", err)
		}
	}
	for _, good := range []string{withValidPair, withEscapedBackslash} {
		c := testClient(t, func(*http.Request) (*http.Response, error) {
			return response(200, good), nil
		}, 1)
		if res, err := c.Explain(context.Background(), ExplainRequest{Resource: project, Action: "read"}); err != nil || !res.OK {
			t.Fatalf("rejected valid escape: res=%#v err=%v", res, err)
		}
	}
}

func TestInspectionConditionResultJSON(t *testing.T) {
	for _, tc := range []struct {
		raw      string
		want     InspectionConditionResult
		wantJSON string
	}{
		{"true", ConditionTrue, "true"},
		{"false", ConditionFalse, "false"},
		{`"unknown"`, ConditionUnknown, `"unknown"`},
		{`"unk\u006eown"`, ConditionUnknown, `"unknown"`},
	} {
		var got InspectionConditionResult
		if err := json.Unmarshal([]byte(tc.raw), &got); err != nil || got != tc.want {
			t.Fatalf("unmarshal %s: got %q err %v", tc.raw, got, err)
		}
		out, err := json.Marshal(got)
		if err != nil || string(out) != tc.wantJSON {
			t.Fatalf("marshal %q: got %s err %v", got, string(out), err)
		}
	}
	for _, bad := range []string{`"true"`, `"maybe"`, `1`, `null`} {
		var got InspectionConditionResult
		if err := json.Unmarshal([]byte(bad), &got); err == nil {
			t.Fatalf("unmarshal %s succeeded: %q", bad, got)
		}
	}
	if _, err := json.Marshal(InspectionConditionResult("maybe")); err == nil {
		t.Fatal("marshaled invalid InspectionConditionResult")
	}

	// Logical nodes with nil Children and zero SkippedChildren/ChildrenTruncated preserve required fields.
	logical := InspectionConditionNode{
		Kind:              "logical",
		Path:              "$.all",
		Operator:          "all",
		Result:            ConditionTrue,
		Children:          nil,
		SkippedChildren:   0,
		ChildrenTruncated: false,
	}
	raw, err := json.Marshal(logical)
	if err != nil {
		t.Fatalf("marshal logical node: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if !matches(schemas["InspectionConditionNode"], decoded) {
		t.Fatalf("marshaled logical node failed wire schema: %s", string(raw))
	}

	// Explicitly empty operandFact and policyVersion survive round-trip JSON while nil stays omitted.
	empty := ""
	leafWithEmpty := InspectionConditionNode{
		Kind:        "leaf",
		Path:        "$.eq",
		Operator:    "equals",
		Fact:        "subject.id",
		OperandFact: &empty,
		Result:      ConditionTrue,
		ReasonCode:  "SATISFIED",
	}
	leafRaw, err := json.Marshal(leafWithEmpty)
	if err != nil {
		t.Fatalf("marshal leaf with empty operandFact: %v", err)
	}
	var leafMap map[string]any
	if err := json.Unmarshal(leafRaw, &leafMap); err != nil {
		t.Fatal(err)
	}
	if v, present := leafMap["operandFact"]; !present || v != "" {
		t.Fatalf("empty operandFact dropped on marshal: %s", string(leafRaw))
	}
	var leafDecoded InspectionConditionNode
	if err := json.Unmarshal(leafRaw, &leafDecoded); err != nil || leafDecoded.OperandFact == nil || *leafDecoded.OperandFact != "" {
		t.Fatalf("empty operandFact lost on unmarshal: %#v err=%v", leafDecoded, err)
	}
	leafWithNil := leafWithEmpty
	leafWithNil.OperandFact = nil
	leafNilRaw, err := json.Marshal(leafWithNil)
	if err != nil {
		t.Fatal(err)
	}
	var leafNilMap map[string]any
	if err := json.Unmarshal(leafNilRaw, &leafNilMap); err != nil {
		t.Fatal(err)
	}
	if _, present := leafNilMap["operandFact"]; present {
		t.Fatalf("nil operandFact unexpectedly marshaled: %s", string(leafNilRaw))
	}

	envWithEmpty := InspectionEnvelope{PolicyVersion: &empty}
	envRaw, err := json.Marshal(envWithEmpty)
	if err != nil {
		t.Fatal(err)
	}
	var envMap map[string]any
	if err := json.Unmarshal(envRaw, &envMap); err != nil {
		t.Fatal(err)
	}
	if v, present := envMap["policyVersion"]; !present || v != "" {
		t.Fatalf("empty policyVersion dropped on marshal: %s", string(envRaw))
	}
	var envDecoded InspectionEnvelope
	if err := json.Unmarshal(envRaw, &envDecoded); err != nil || envDecoded.PolicyVersion == nil || *envDecoded.PolicyVersion != "" {
		t.Fatalf("empty policyVersion lost on unmarshal: %#v err=%v", envDecoded, err)
	}
	envNilRaw, err := json.Marshal(InspectionEnvelope{})
	if err != nil {
		t.Fatal(err)
	}
	var envNilMap map[string]any
	if err := json.Unmarshal(envNilRaw, &envNilMap); err != nil {
		t.Fatal(err)
	}
	if _, present := envNilMap["policyVersion"]; present {
		t.Fatalf("nil policyVersion unexpectedly marshaled: %s", string(envNilRaw))
	}
}

func TestExplainTransportNeverReplaysEvenWithIdempotencyHeaders(t *testing.T) {
	// 1. Verify GetBody is nil on the constructed sharing.explain request.
	var sawGetBody bool
	mockClient := testClient(t, func(r *http.Request) (*http.Response, error) {
		sawGetBody = r.GetBody != nil
		return response(404, `{"error":{"code":"NOT_FOUND_OR_DENIED","message":"Not found or denied"}}`), nil
	}, 5)
	if _, err := mockClient.Explain(context.Background(), ExplainRequest{
		Resource: Ref{"project", "project_1"},
		Action:   "read",
	}); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if sawGetBody {
		t.Fatal("sharing.explain request set GetBody, allowing http.Transport replay")
	}

	// 2. Real net/http.Transport test: warm a keep-alive connection, then hijack and drop it on
	// sharing.explain while Idempotency-Key and X-Idempotency-Key headers are attached.
	var explainHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v1/sharing.authorize") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"allowed":true,"code":"ALLOWED"}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/v1/sharing.explain") {
			explainHits.Add(1)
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
	project := Ref{"project", "project_1"}
	if _, err := c.Authorize(context.Background(), project, "read"); err != nil {
		t.Fatalf("warm keep-alive failed: %v", err)
	}
	res, err := c.Explain(context.Background(), ExplainRequest{
		Resource: project,
		Action:   "read",
	})
	var transportErr *TransportError
	if !errors.As(err, &transportErr) {
		t.Fatalf("expected *TransportError, got res=%#v err=%v", res, err)
	}
	if res != (ExplainResult{}) {
		t.Fatalf("expected zero ExplainResult on error, got %#v", res)
	}
	if hits := explainHits.Load(); hits != 1 {
		t.Fatalf("http.Transport replayed sharing.explain: server saw %d hits, want 1", hits)
	}
}
