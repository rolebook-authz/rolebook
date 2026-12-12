/**
 * Merge cases 3 to 11: every packaged broken example runs beside its correct control against an
 * independent reference (`reference.ts`). The control must pass; the mutant must report the
 * finding the example exists for, on the named operation, and exactly the findings it documents.
 */
import { describe, expect, test } from "bun:test";
import * as collapsePresence from "../fixtures/broken/collapse-presence.ts";
import * as countJoinDuplicates from "../fixtures/broken/count-join-duplicates.ts";
import * as dropFieldDeny from "../fixtures/broken/drop-field-deny.ts";
import * as dropTenant from "../fixtures/broken/drop-tenant.ts";
import * as ignoreInvalidAssignment from "../fixtures/broken/ignore-invalid-assignment.ts";
import * as lostInheritance from "../fixtures/broken/lost-inheritance.ts";
import * as skipLookahead from "../fixtures/broken/skip-lookahead.ts";
import * as staleAuthority from "../fixtures/broken/stale-authority.ts";
import * as swapOwnerActor from "../fixtures/broken/swap-owner-actor.ts";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryFinding,
	type QueryOracle,
	type QueryReport,
} from "../src/index.js";
import {
	collapsePresenceOracle,
	countJoinDuplicatesOracle,
	dropFieldDenyOracle,
	dropTenantOracle,
	ignoreInvalidAssignmentOracle,
	lostInheritanceOracle,
	skipLookaheadOracle,
	staleAuthorityOracle,
	swapOwnerActorOracle,
} from "./reference.js";

interface Example {
	readonly size: number;
	readonly maxPages: number;
	readonly expected: readonly QueryFinding[];
}

function run(
	example: Example,
	oracle: QueryOracle,
	candidate: QueryCandidate,
): Promise<QueryReport> {
	return compareAuthorizedList({
		oracle,
		candidate,
		size: example.size,
		maxPages: example.maxPages,
	});
}

const PASSED = { passed: true, findings: [] };

/** Runs the control and the mutant; returns the mutant's findings after the shared assertions. */
async function mutantBesideControl(
	example: Example,
	oracle: () => QueryOracle,
	control: QueryCandidate,
	mutant: QueryCandidate,
): Promise<readonly QueryFinding[]> {
	expect(await run(example, oracle(), control)).toEqual(PASSED);
	const report = await run(example, oracle(), mutant);
	expect(report.passed).toBe(false);
	expect(report.findings).toEqual([...example.expected]);
	return report.findings;
}

describe("broken examples beside their controls", () => {
	test("drop-tenant (merge case 3): UNEXPECTED_KEY on page", async () => {
		const findings = await mutantBesideControl(
			dropTenant.example,
			dropTenantOracle,
			dropTenant.control(),
			dropTenant.broken(),
		);
		// The foreign-only key and the colliding key with the opposite owner both surface.
		expect(findings).toContainEqual({ code: "UNEXPECTED_KEY", operation: "page", key: "t-9" });
		expect(findings).toContainEqual({ code: "UNEXPECTED_KEY", operation: "page", key: "t-2" });
	});

	test("swap-owner-actor (merge case 4): UNEXPECTED_KEY and MISSING_KEY", async () => {
		const findings = await mutantBesideControl(
			swapOwnerActor.example,
			swapOwnerActorOracle,
			swapOwnerActor.control(),
			swapOwnerActor.broken(),
		);
		// `t-3` (owner and creator) and `t-4` (neither) are listed alike by both columns.
		expect(findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "t-2" },
			{ code: "MISSING_KEY", operation: "page", key: "t-1" },
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "t-2" },
			{ code: "MISSING_KEY", operation: "pageWithTotal", key: "t-1" },
		]);
	});

	test("collapse-presence (merge case 5): MISSING_KEY", async () => {
		const findings = await mutantBesideControl(
			collapsePresence.example,
			collapsePresenceOracle,
			collapsePresence.control(),
			collapsePresence.broken(),
		);
		expect(findings).toContainEqual({ code: "MISSING_KEY", operation: "page", key: "t-1" });
	});

	test("drop-field-deny (merge case 6): UNEXPECTED_KEY", async () => {
		const findings = await mutantBesideControl(
			dropFieldDeny.example,
			dropFieldDenyOracle,
			dropFieldDeny.control(),
			dropFieldDeny.broken(),
		);
		// The resource-wide deny on `d-3` still applies: only the field-restricted deny is dropped.
		expect(findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "d-2" },
			{ code: "TOTAL", operation: "count" },
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-2" },
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("lost-inheritance (merge case 7): MISSING_KEY", async () => {
		const findings = await mutantBesideControl(
			lostInheritance.example,
			lostInheritanceOracle,
			lostInheritance.control(),
			lostInheritance.broken(),
		);
		expect(findings).toContainEqual({ code: "MISSING_KEY", operation: "page", key: "d-1" });
	});

	for (const tenant of ["acme", "empty"] as const) {
		test(`ignore-invalid-assignment (merge case 8), ${tenant} universe: FALSE_SUCCESS on all three`, async () => {
			const oracle = () => ignoreInvalidAssignmentOracle(tenant);
			expect((await oracle().keys()).length).toBe(tenant === "acme" ? 2 : 0);
			const mutant = ignoreInvalidAssignment.broken(tenant);
			// The mutant answers with an empty success on all three operations.
			expect(await mutant.page(10, null)).toEqual({ keys: [], state: "end", cursor: null });
			expect(await mutant.count()).toBe(0n);
			expect(await mutant.pageWithTotal(10, null)).toEqual({
				page: { keys: [], state: "end", cursor: null },
				total: 0n,
			});
			const findings = await mutantBesideControl(
				ignoreInvalidAssignment.example,
				oracle,
				ignoreInvalidAssignment.control(tenant),
				mutant,
			);
			expect(findings).toEqual([
				{ code: "FALSE_SUCCESS", operation: "page" },
				{ code: "FALSE_SUCCESS", operation: "count" },
				{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
			]);
		});
	}

	test("ignore-invalid-assignment (merge case 8), granted sibling: the control lists, a refusing list fails", async () => {
		const example = ignoreInvalidAssignment.example;
		const acme = () => ignoreInvalidAssignmentOracle("acme", "granted");
		expect(await run(example, acme(), ignoreInvalidAssignment.control("acme", "granted"))).toEqual(
			PASSED,
		);
		expect(await run(example, acme(), ignoreInvalidAssignment.broken("acme", "granted"))).toEqual(
			PASSED,
		);
		expect(
			await run(
				example,
				ignoreInvalidAssignmentOracle("empty", "granted"),
				ignoreInvalidAssignment.control("empty", "granted"),
			),
		).toEqual(PASSED);
		const refuses = () =>
			Promise.reject(Object.assign(new Error("refused"), { code: "AUTHORITY_INVALID" }));
		const alwaysRefusing: QueryCandidate = {
			page: refuses,
			count: refuses,
			pageWithTotal: refuses,
		};
		expect(await run(example, acme(), alwaysRefusing)).toEqual({
			passed: false,
			findings: [
				{ code: "UNEXPECTED_FAILURE", operation: "page" },
				{ code: "UNEXPECTED_FAILURE", operation: "count" },
				{ code: "UNEXPECTED_FAILURE", operation: "pageWithTotal" },
			],
		});
	});

	test("skip-lookahead (merge case 9): MISSING_KEY on traversal", async () => {
		const findings = await mutantBesideControl(
			skipLookahead.example,
			skipLookaheadOracle,
			skipLookahead.control(),
			skipLookahead.broken(),
		);
		// `d-3` is the first candidate of the second page; it shares the title "b" with `d-2`, the
		// last key of the first page, so only the key tie-break orders them.
		expect(findings).toEqual([
			{ code: "MISSING_KEY", operation: "page", key: "d-3" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("skip-lookahead (merge case 9): passes when every row fits on one page", async () => {
		// With one page there is no resume cursor: the mutant's only fault is the cursor, not a
		// dropped row.
		const onePage = { size: 10, maxPages: 10, expected: [] };
		expect(await run(onePage, skipLookaheadOracle(), skipLookahead.control())).toEqual(PASSED);
		expect(await run(onePage, skipLookaheadOracle(), skipLookahead.broken())).toEqual(PASSED);
	});

	test("count-join-duplicates (merge case 10): TOTAL for both total operations", async () => {
		const example = { ...countJoinDuplicates.example, expected: countJoinDuplicates.expectedCount };
		const findings = await mutantBesideControl(
			example,
			countJoinDuplicatesOracle,
			countJoinDuplicates.control(),
			countJoinDuplicates.brokenCount(),
		);
		expect(findings).toEqual([
			{ code: "TOTAL", operation: "count" },
			{ code: "TOTAL", operation: "pageWithTotal" },
		]);
		// The raw totals name the fault: the control counts `d-1` and `d-2` once each (2), the
		// mutant counts `d-1` once per matching share (3). A count that also dropped the principal
		// filter would include `d-3`'s share with an unrelated user (4), a different fault.
		const control = countJoinDuplicates.control();
		const mutant = countJoinDuplicates.brokenCount();
		expect(await control.count()).toBe(2n);
		expect((await control.pageWithTotal(1, null)).total).toBe(2n);
		expect((await control.pageWithTotal(10, null)).total).toBe(2n);
		expect(await mutant.count()).toBe(3n);
		expect((await mutant.pageWithTotal(1, null)).total).toBe(3n);
		expect((await mutant.pageWithTotal(10, null)).total).toBe(3n);
	});

	test("count-join-duplicates (merge case 10): DUPLICATE when the page also joins", async () => {
		const findings = await mutantBesideControl(
			countJoinDuplicates.example,
			countJoinDuplicatesOracle,
			countJoinDuplicates.control(),
			countJoinDuplicates.broken(),
		);
		expect(findings).toEqual([
			{ code: "DUPLICATE", operation: "page", key: "d-1" },
			{ code: "TOTAL", operation: "count" },
			{ code: "DUPLICATE", operation: "pageWithTotal", key: "d-1" },
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("stale-authority (merge case 11): the second comparison reports UNEXPECTED_KEY", async () => {
		const example = staleAuthority.example;
		const clock: { revision: staleAuthority.Revision } = { revision: "granted" };
		const oracle = staleAuthorityOracle(clock);
		const control = staleAuthority.control(clock);
		const mutant = staleAuthority.broken(clock);

		expect(await run(example, oracle, control)).toEqual(PASSED);
		expect(await run(example, oracle, mutant)).toEqual(PASSED);
		// The enumeration holds every row of the tenant, including `d-3` outside the granted project.
		expect(await oracle.keys()).toEqual(["d-1", "d-2", "d-3"]);

		// Reset the immutable fixture to its next revision: the sole assignment is revoked.
		clock.revision = "revoked";

		expect(await run(example, oracle, control)).toEqual(PASSED);
		const report = await run(example, oracle, mutant);
		expect(report.passed).toBe(false);
		expect(report.findings).toEqual([...example.expected]);
		expect(report.findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "d-1" },
			{ code: "UNEXPECTED_KEY", operation: "page", key: "d-2" },
			{ code: "TOTAL", operation: "count" },
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-1" },
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "d-2" },
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});
});
