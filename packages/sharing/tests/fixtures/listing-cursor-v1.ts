/**
 * A listing cursor sealed by @rolebook/sharing at commit 3e6b014, before the member-role
 * pre-filter existed. Scenario: 3,000 projects a0000..a2999 in workspace_a, all owned by
 * user:owner. user:alice holds `viewer` on each, except `editor` on a2500 and a2700. alice has
 * no assignments. listAccessible({ type: "project", action: "update", limit: 1 }) scanned
 * a0000..a1999 (MAX_CANDIDATE_SCAN), all denied, and returned an empty, non-exhausted page
 * with this cursor. Its sealed position is "a1999", a viewer row that role narrowing now
 * removes.
 */
export const listingCursorV1 = Object.freeze({
	listingCursorKey: "rbk1_Ner7BhzswCAmpKDi23aiT1wNvMvIeqRj7_k88mlytswcE6I4y",
	scope: Object.freeze({
		tenantId: "workspace_a",
		subject: Object.freeze({ type: "user", id: "alice" }),
		type: "project",
		action: "update",
		permission: "project:update",
	}),
	position: "a1999",
	cursor:
		"AcpWC_-Jas6JkXYHitP70gOjgKEoSdU7H-Zwpgl0lWrrq_DdWT9bwXZNixcCVLSuJoiMAs0zFwjRCrQBgFCPhwh63fZGYyZWmwZguCvtZ0XfWjlYyFuasqtKFM629EkW6RhWCkHfLULQevk42gvfis_TJ8ka-HCjWTJ0oNOUVBL9WpDGcgXdw5L6kMW5xcNMh2CzDIidUQrJOCybzdvO3eic7SBsl1hTQl1yVA3agLQk1Q6BmAN2NDW8GwbGHRvyzNkcGO0fOSSIlBuZSXSRQpZZ8BqHNrUO6DlCvhRXLI0R9H68gIzaLNjG6KWXxoD3mqKZZaalxSFBzassbmywpp4xiW3M4uVkhKUJPWDBY9LIPIt4R8EG9qn_s059ClA_3VoWEQAsGHvANw",
	expectedContinuation: Object.freeze(["a2500", "a2700"]),
});
