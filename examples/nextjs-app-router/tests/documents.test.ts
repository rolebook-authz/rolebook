/** Who may read which document. `--conditions=react-server` lets Node load `server-only` modules. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { currentSession, type Session, viewerOf } from "../lib/demo-session.ts";
import { readDocument } from "../lib/documents.ts";

function signedIn(): Session {
	const session = currentSession({ ROLEBOOK_LOCAL_DEMO: "1" });
	assert.ok(session);
	return session;
}

describe("the demo session", () => {
	it("exists only after the exact opt-in", () => {
		for (const value of [undefined, "", "0", "true", "1 "])
			assert.equal(currentSession({ ROLEBOOK_LOCAL_DEMO: value }), undefined);
		assert.equal(readDocument(undefined, "atlas"), undefined);
	});

	it("loses its role for any value of the revoke switch", () => {
		for (const value of ["", "1", "0", "true"]) {
			const session = currentSession({ ROLEBOOK_LOCAL_DEMO: "1", ROLEBOOK_DEMO_REVOKED: value });
			assert.deepEqual(session?.assignments, []);
			assert.equal(readDocument(session, "atlas"), undefined);
		}
	});
});

describe("reading a document", () => {
	it("allows the document Maya has a role on, and no other", () => {
		assert.equal(readDocument(signedIn(), "atlas")?.title, "Atlas launch plan");
		for (const id of ["budget", "permits", "missing", "", "__proto__", undefined, ["atlas"]])
			assert.equal(readDocument(signedIn(), id), undefined, JSON.stringify(id));
	});

	it("never crosses tenants, even when both have the same document ID", () => {
		const harbor: Session = { ...signedIn(), tenantId: "harbor" };
		assert.equal(readDocument(harbor, "atlas")?.title, "Harbor atlas");
		assert.equal(readDocument({ ...harbor, assignments: [] }, "atlas"), undefined);
		// A role on another tenant's document does not make it reachable.
		const wide: Session = { ...signedIn(), assignments: [viewerOf("permits")] };
		assert.equal(readDocument(wide, "permits"), undefined);
	});

	it("ignores a role that belongs to somebody else", () => {
		const session: Session = { ...signedIn(), subject: { type: "user", id: "sam" } };
		assert.equal(readDocument(session, "atlas"), undefined);
	});
});

// "Make your first change" in the README.
it("the first change shares Budget, and nothing else", () => {
	const session: Session = {
		...signedIn(),
		assignments: [viewerOf("atlas"), viewerOf("budget")],
	};
	assert.equal(readDocument(session, "atlas")?.title, "Atlas launch plan");
	assert.equal(readDocument(session, "budget")?.title, "Atlas budget");
	for (const id of ["permits", "missing"]) assert.equal(readDocument(session, id), undefined);
});
