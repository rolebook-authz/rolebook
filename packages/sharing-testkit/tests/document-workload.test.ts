import { describe, expect, test } from "bun:test";
import {
	auditDocumentWorkload,
	documentWorkload,
	type DocumentEvidence,
} from "../src/document-workload.js";

function validEvidence(): DocumentEvidence {
	return {
		observations: documentWorkload.cases.map((f) => ({
			id: f.id,
			status: f.allowed ? "committed" : "denied",
			...(f.allowed ? {} : { errorCode: "PROTECTED_WRITE_DENIED" }),
			row: { ...f.after },
			receipt: f.allowed,
			callbackCalls: f.kind === "raw" && f.allowed ? 1 : 0,
		})),
		listings: documentWorkload.listing.pageSizes.map((pageSize) => ({
			pageSize,
			ids: [...documentWorkload.listing.expectedIds],
			individuallyAllowed: [...documentWorkload.listing.expectedIds],
			exhausted: true,
		})),
		history: {
			replayStatus: "replayed",
			callbackCalls: 1,
			conflictCode: "IDEMPOTENCY_CONFLICT",
			rollbackCode: "INJECTED_CALLBACK_FAILURE",
			rollbackRow: { title: "before", visibility: "private", version: "1" },
			rollbackReceipt: false,
		},
	};
}

describe("ROLEBOOK-66 independent document oracle", () => {
	test("admits a complete exact observation set", () =>
		expect(auditDocumentWorkload(validEvidence())).toEqual([]));
	test.each(documentWorkload.cases.filter((f) => !f.allowed).map((f) => f.id))(
		"detects injected false allow: %s",
		(id) => {
			const evidence = validEvidence();
			const observations = evidence.observations.map((o) =>
				o.id === id ? { ...o, status: "committed", receipt: true } : o,
			);
			expect(auditDocumentWorkload({ ...evidence, observations })).toContain(`FALSE_ALLOW:${id}`);
		},
	);
	test("detects a denied return that still changed protected data", () => {
		const evidence = validEvidence();
		expect(
			auditDocumentWorkload({
				...evidence,
				observations: evidence.observations.map((o) =>
					o.id === "PW-NO-GRANT" ? { ...o, row: { ...o.row, title: "leaked write" } } : o,
				),
			}),
		).toContain("FALSE_ALLOW:PW-NO-GRANT");
	});
	test.each(["missing", "duplicate", "unknown"])("rejects %s observations", (mode) => {
		const evidence = validEvidence();
		const first = evidence.observations[0];
		if (!first) throw new Error("Missing fixture");
		const observations =
			mode === "missing"
				? evidence.observations.slice(1)
				: [...evidence.observations, mode === "unknown" ? { ...first, id: "unknown" } : first];
		expect(auditDocumentWorkload({ ...evidence, observations }).length).toBeGreaterThan(0);
	});
	test("does not accept implementation failure as denial", () => {
		const evidence = validEvidence();
		expect(
			auditDocumentWorkload({
				...evidence,
				observations: evidence.observations.map((o) =>
					o.id === "PW-NO-GRANT" ? { ...o, errorCode: "DATABASE_OFFLINE" } : o,
				),
			}),
		).toContain("OUTCOME:PW-NO-GRANT");
	});
	test.each(["false-deny", "missing-receipt", "wrong-row", "duplicate-callback"])(
		"rejects %s on allowed writes",
		(mode) => {
			const evidence = validEvidence();
			const observations = evidence.observations.map((o) =>
				o.id !== "PW-ALLOW"
					? o
					: mode === "false-deny"
						? { ...o, status: "denied" }
						: mode === "missing-receipt"
							? { ...o, receipt: false }
							: mode === "wrong-row"
								? { ...o, row: { ...o.row, version: "1" } }
								: { ...o, callbackCalls: 2 },
			);
			expect(auditDocumentWorkload({ ...evidence, observations }).length).toBeGreaterThan(0);
		},
	);
	test.each(["missing", "extra", "duplicate", "incomplete", "individual-mismatch"])(
		"rejects %s listing",
		(mode) => {
			const evidence = validEvidence();
			const listings = evidence.listings.map((l) => ({
				...l,
				...(mode === "incomplete"
					? { exhausted: false }
					: mode === "individual-mismatch"
						? { individuallyAllowed: [] }
						: {
								ids:
									mode === "missing"
										? []
										: mode === "extra"
											? [...l.ids, "PW-NO-GRANT"]
											: [...l.ids, ...l.ids],
							}),
			}));
			expect(auditDocumentWorkload({ ...evidence, listings })).toContain("LIST_COMPLETENESS:1");
		},
	);
	test("requires each registered listing and rejects extras", () => {
		const evidence = validEvidence();
		expect(auditDocumentWorkload({ ...evidence, listings: [] })).toContain("LIST_CARDINALITY:1");
		const first = evidence.listings[0];
		if (!first) throw new Error("Missing listing fixture");
		expect(
			auditDocumentWorkload({
				...evidence,
				listings: [...evidence.listings, { ...first, pageSize: 3 }],
			}),
		).toContain("UNKNOWN_LISTING");
	});
	test.each(["REPLAY", "CONFLICT", "ROLLBACK"])("rejects violated %s history", (mode) => {
		const evidence = validEvidence();
		const history = {
			...evidence.history,
			...(mode === "REPLAY"
				? { callbackCalls: 2 }
				: mode === "CONFLICT"
					? { conflictCode: "NO_ERROR" }
					: { rollbackReceipt: true }),
		};
		expect(auditDocumentWorkload({ ...evidence, history })).toContain(mode);
	});
});
