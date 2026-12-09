package rolebook

import (
	"encoding/json"
	"testing"
)

const accessDetailsDirect = `"resource":{"type":"project","id":"p"},"sharingRevision":"1","owner":{"subject":{"type":"user","id":"owner"},"createdBy":{"type":"user","id":"owner"},"createdAt":"2025-01-01T00:00:00.000Z"},"members":[]`

// roundTripDetails decodes through AccessDetailsResult and reserializes, returning the
// reserialized `direct` object so tests can assert field presence (Go's time formatting
// makes byte equality the wrong comparison).
func roundTripDetails(t *testing.T, raw string) map[string]any {
	t.Helper()
	var result AccessDetailsResult
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	out, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var generic map[string]any
	if err := json.Unmarshal(out, &generic); err != nil {
		t.Fatalf("reserialized output is not JSON: %v", err)
	}
	access, ok := generic["access"].(map[string]any)
	if !ok {
		t.Fatalf("reserialized output has no access object: %s", out)
	}
	direct, ok := access["direct"].(map[string]any)
	if !ok {
		t.Fatalf("reserialized output has no direct object: %s", out)
	}
	return direct
}

func TestAccessDetailsPreservesEmptyInvitations(t *testing.T) {
	raw := `{"ok":true,"code":"DESCRIBED","access":{"direct":{` + accessDetailsDirect + `,"invitations":[]},"inherited":[]}}`
	direct := roundTripDetails(t, raw)
	invitations, present := direct["invitations"]
	if !present {
		t.Fatalf("explicitly empty invitations dropped on round trip: %v", direct)
	}
	if list, ok := invitations.([]any); !ok || len(list) != 0 {
		t.Fatalf("invitations reserialized as %v, want []", invitations)
	}
}

func TestAccessDetailsPreservesOmittedInvitations(t *testing.T) {
	raw := `{"ok":true,"code":"DESCRIBED","access":{"direct":{` + accessDetailsDirect + `},"inherited":[]}}`
	direct := roundTripDetails(t, raw)
	if _, present := direct["invitations"]; present {
		t.Fatalf("omitted invitations reserialized as present: %v", direct)
	}
}
