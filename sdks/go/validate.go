package rolebook

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"io"
	"math"
	"reflect"
	"regexp"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

// responseSchemas is a snapshot of packages/http/openapi.json components/schemas.
// Its equality to the server contract is checked by TestSchemaMatchesServer.
//
//go:embed response-schema.json
var responseSchemas []byte
var schemas = func() map[string]any {
	var s map[string]any
	if err := json.Unmarshal(responseSchemas, &s); err != nil {
		panic(err)
	}
	return s
}()

// operationSchemas names the request schema and the HTTP 200 response schema of one operation.
type operationSchemas struct{ request, response string }

// operations is the only list of Sharing operations this client can call. It is never written
// after initialization and holds schema names only, never request, response or tenant state.
var operations = map[string]operationSchemas{
	"sharing.delegated.check":          {"DelegatedCheckRequest", "DelegatedCheckResult"},
	"sharing.delegated.issueRoot":      {"DelegatedIssueRootRequest", "GrantWriteResult"},
	"sharing.delegated.issueChild":     {"DelegatedIssueChildRequest", "GrantWriteResult"},
	"sharing.delegated.narrow":         {"DelegatedNarrowRequest", "GrantWriteResult"},
	"sharing.delegated.revoke":         {"DelegatedRevokeRequest", "GrantWriteResult"},
	"sharing.delegated.listGrants":     {"DelegatedListGrantsRequest", "GrantListResult"},
	"sharing.delegated.resolveOutcome": {"DelegatedResolveOutcomeRequest", "AttemptResult"},

	"sharing.authorize":             {"AuthorizeRequest", "AuthorizeResult"},
	"sharing.permissions":           {"ResourceRequest", "PermissionsResult"},
	"sharing.describeAccess":        {"ResourceRequest", "DescribeAccessResult"},
	"sharing.describeAccessDetails": {"ResourceRequest", "DescribeAccessDetailsResult"},
	"sharing.listAccessible":        {"ListAccessibleRequest", "ListAccessibleResult"},
	"sharing.auditHistory":          {"AuditHistoryRequest", "AuditHistoryResult"},
	"sharing.execute":               {"ExecuteRequest", "ExecuteResult"},
	"sharing.executeIfUnchanged":    {"ExecuteIfUnchangedRequest", "ExecuteResult"},
	"sharing.explain":               {"ExplainRequest", "ExplainResult"},
}

// lookupOperation returns the operation's schemas only when the operation is listed and both of
// its schemas exist.
func lookupOperation(table map[string]operationSchemas, op string) (operationSchemas, bool) {
	entry, listed := table[op]
	_, request := schemas[entry.request]
	_, response := schemas[entry.response]
	return entry, listed && request && response
}

const maxValidationDepth = 256

// encodeRequest serializes input after checking it against the named schema, the same request contract as the
// Python and Rust SDKs. Invalid UTF-8 is rejected before encoding/json can replace it with U+FFFD.
func encodeRequest(schema string, input any) ([]byte, error) {
	if !validUTF8(reflect.ValueOf(input)) {
		return nil, ErrInvalidRequest
	}
	data, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	var value any
	if hasLoneSurrogateEscape(data) || json.Unmarshal(data, &value) != nil || !matches(schemas[schema], value) {
		return nil, ErrInvalidRequest
	}
	return data, nil
}

// validUTF8 reports whether every string reachable through exported fields, map keys and values,
// slices and pointers is valid UTF-8, which also excludes encoded UTF-16 surrogate halves.
func validUTF8(v reflect.Value) bool {
	switch v.Kind() {
	case reflect.String:
		return utf8.ValidString(v.String())
	case reflect.Pointer, reflect.Interface:
		return v.IsNil() || validUTF8(v.Elem())
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			if v.Type().Field(i).IsExported() && !validUTF8(v.Field(i)) {
				return false
			}
		}
	case reflect.Map:
		for iter := v.MapRange(); iter.Next(); {
			if !validUTF8(iter.Key()) || !validUTF8(iter.Value()) {
				return false
			}
		}
	case reflect.Slice, reflect.Array:
		if v.Type().Elem().Kind() == reflect.Uint8 {
			// Byte slices such as json.RawMessage are already-encoded JSON.
			return v.Kind() != reflect.Slice || utf8.Valid(v.Bytes())
		}
		for i := 0; i < v.Len(); i++ {
			if !validUTF8(v.Index(i)) {
				return false
			}
		}
	}
	return true
}

// wireDate is the server decoder's RFC 3339 profile, shared with the Python and Rust SDKs: an
// upper-case T, no fraction or one to three fractional digits, and Z or a +hh:mm/-hh:mm offset.
var wireDate = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$`)

// parseResponse decodes one JSON value into the map[string]any, []any, float64, string, bool or
// nil tree encoding/json would build. It refuses what encoding/json accepts by rewriting or by
// letting the last duplicate win: invalid UTF-8, lone surrogate escapes and duplicate keys. It
// also refuses excessive nesting and trailing data.
func parseResponse(raw []byte) (any, error) {
	if !utf8.Valid(raw) || hasLoneSurrogateEscape(raw) {
		return nil, &ProtocolError{"invalid JSON, duplicate keys, or excessive nesting"}
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	value, ok := strictValue(decoder, 1)
	if !ok {
		return nil, &ProtocolError{"invalid JSON, duplicate keys, or excessive nesting"}
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, &ProtocolError{"trailing JSON data"}
	}
	return value, nil
}

// matchResponse checks a tree from parseResponse against the named schema.
func matchResponse(name string, value any) error {
	if !matches(schemas[name], value) {
		return &ProtocolError{"response does not match " + name}
	}
	return nil
}

func parseHex4(b []byte) (uint16, bool) {
	if len(b) < 4 {
		return 0, false
	}
	var v uint16
	for i := 0; i < 4; i++ {
		c := b[i]
		v <<= 4
		switch {
		case c >= '0' && c <= '9':
			v |= uint16(c - '0')
		case c >= 'a' && c <= 'f':
			v |= uint16(c - 'a' + 10)
		case c >= 'A' && c <= 'F':
			v |= uint16(c - 'A' + 10)
		default:
			return 0, false
		}
	}
	return v, true
}

// encoding/json replaces unpaired UTF-16 surrogate escapes with U+FFFD instead of failing.
// Reject them here so responses match the strict UTF-8 / well-formed string rule of the other SDKs.
func hasLoneSurrogateEscape(raw []byte) bool {
	inString := false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if !inString {
			if c == '"' {
				inString = true
			}
			continue
		}
		if c == '"' {
			inString = false
			continue
		}
		if c == '\\' {
			if i+1 >= len(raw) {
				return true
			}
			if raw[i+1] == 'u' {
				code, ok := parseHex4(raw[i+2:])
				if !ok {
					return true
				}
				i += 5
				if code >= 0xDC00 && code <= 0xDFFF {
					return true
				}
				if code >= 0xD800 && code <= 0xDBFF {
					if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
						return true
					}
					low, ok := parseHex4(raw[i+3:])
					if !ok || low < 0xDC00 || low > 0xDFFF {
						return true
					}
					i += 6
				}
			} else {
				i++
			}
		}
	}
	return false
}

// strictValue rejects duplicate keys while it builds the tree: JSON's last-key-wins behavior must
// not turn a contradictory authorization response into an allow. Arrays and objects may nest at
// most 64 levels, the top-level value counting as one, the limit of @rolebook/http's
// parseStrictJson.
func strictValue(decoder *json.Decoder, depth int) (any, bool) {
	token, err := decoder.Token()
	if err != nil {
		return nil, false
	}
	delimiter, container := token.(json.Delim)
	if !container {
		return token, true
	}
	if depth > 64 {
		return nil, false
	}
	switch delimiter {
	case '{':
		object := map[string]any{}
		for decoder.More() {
			token, err := decoder.Token()
			if err != nil {
				return nil, false
			}
			key, ok := token.(string)
			if !ok {
				return nil, false
			}
			// Test presence, not the value: an earlier null is stored as nil.
			if _, exists := object[key]; exists {
				return nil, false
			}
			value, ok := strictValue(decoder, depth+1)
			if !ok {
				return nil, false
			}
			object[key] = value
		}
		end, err := decoder.Token()
		return object, err == nil && end == json.Delim('}')
	case '[':
		array := []any{}
		for decoder.More() {
			value, ok := strictValue(decoder, depth+1)
			if !ok {
				return nil, false
			}
			array = append(array, value)
		}
		end, err := decoder.Token()
		return array, err == nil && end == json.Delim(']')
	}
	return nil, false
}
func matches(rawSchema, value any) bool {
	return matchesDepth(rawSchema, value, 0)
}
func matchesDepth(rawSchema, value any, depth int) bool {
	if depth > maxValidationDepth {
		return false
	}
	s, ok := rawSchema.(map[string]any)
	if !ok {
		return false
	}
	if len(s) == 0 {
		return true
	}
	if ref, ok := s["$ref"].(string); ok {
		const prefix = "#/components/schemas/"
		if len(ref) < len(prefix) || ref[:len(prefix)] != prefix {
			return false
		}
		return matchesDepth(schemas[ref[len(prefix):]], value, depth+1)
	}
	if options, ok := s["oneOf"].([]any); ok {
		count := 0
		for _, option := range options {
			if matchesDepth(option, value, depth+1) {
				count++
			}
		}
		return count == 1
	}
	if constant, exists := s["const"]; exists && !reflect.DeepEqual(value, constant) {
		return false
	}
	if options, ok := s["enum"].([]any); ok {
		found := false
		for _, option := range options {
			if reflect.DeepEqual(value, option) {
				found = true
			}
		}
		if !found {
			return false
		}
	}
	switch s["type"] {
	case "object":
		obj, ok := value.(map[string]any)
		if !ok {
			return false
		}
		if min, exists := s["minProperties"].(float64); exists && float64(len(obj)) < min {
			return false
		}
		if required, ok := s["required"].([]any); ok {
			for _, key := range required {
				if _, exists := obj[key.(string)]; !exists {
					return false
				}
			}
		}
		props, _ := s["properties"].(map[string]any)
		for key, val := range obj {
			if field, exists := props[key]; exists {
				if !matchesDepth(field, val, depth+1) {
					return false
				}
			} else if extra, exists := s["additionalProperties"]; exists {
				if allow, ok := extra.(bool); ok {
					if !allow {
						return false
					}
				} else if !matchesDepth(extra, val, depth+1) {
					return false
				}
			}
		}
	case "array":
		items, ok := value.([]any)
		if !ok {
			return false
		}
		if min, ok := s["minItems"].(float64); ok && float64(len(items)) < min {
			return false
		}
		if max, ok := s["maxItems"].(float64); ok && float64(len(items)) > max {
			return false
		}
		for _, item := range items {
			if !matchesDepth(s["items"], item, depth+1) {
				return false
			}
		}
	case "string":
		str, ok := value.(string)
		if !ok {
			return false
		}
		length := float64(len(utf16.Encode([]rune(str))))
		if min, ok := s["minLength"].(float64); ok && length < min {
			return false
		}
		if max, ok := s["maxLength"].(float64); ok && length > max {
			return false
		}
		if s["format"] == "date-time" {
			if !wireDate.MatchString(str) {
				return false
			}
			if _, err := time.Parse(time.RFC3339Nano, str); err != nil {
				return false
			}
		}
	case "integer":
		number, ok := value.(float64)
		if !ok || number != math.Trunc(number) {
			return false
		}
		if min, ok := s["minimum"].(float64); ok && number < min {
			return false
		}
		if max, ok := s["maximum"].(float64); ok && number > max {
			return false
		}
	case "boolean":
		if _, ok := value.(bool); !ok {
			return false
		}
	case "null":
		if value != nil {
			return false
		}
	}
	return true
}
