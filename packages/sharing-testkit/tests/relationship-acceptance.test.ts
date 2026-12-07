import { describe, expect, test } from "bun:test";
/**
 * ROLEBOOK-71 acceptance fixtures (N71-R5, N71-A2, N71-A4) for the relationship contract
 * (`docs/SECURITY_MODEL.md`).
 *
 * Three kinds of statement are kept apart throughout:
 *
 * - LOCAL EVIDENCE. A case whose every required capability is local is answered by the real Core
 *   (the built `@rolebook/core` package) or the real `@rolebook/sharing` memory adapter, and its
 *   hand-authored expectation must hold.
 * - DELEGATED. A case whose remaining capabilities name owner tests. This runner checks the
 *   fixture shape only. It does not call Core on the stated principals, and that call would not
 *   be the owner proof.
 * - DESIRED OUTCOME. A case that needs a capability no package provides is pending. Its
 *   expectation is cross-checked against the small independent shape checkers, and whatever today's
 *   packages can already answer about it is still asserted using the real Core. It is listed as
 *   `todo` with the missing capability ids and never counted as passed.
 *
 * Nothing here is a second authorization evaluator. The shape checkers read no rule or assignment.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import {
	CAPABILITIES,
	caseDisposition,
	isLive,
	unimplementedCapabilities,
} from "../prototypes/relationship-acceptance/capabilities.js";
import {
	checkChain,
	checkGrammar,
	type ShapeRef,
} from "../prototypes/relationship-acceptance/chain-shape.js";
import {
	chainOnCore,
	checkOnCore,
	compileOnCore,
	coreInput,
	observedDecision,
} from "../prototypes/relationship-acceptance/core-evidence.js";
import {
	ACCEPTANCE_PATH,
	type AcceptanceCase,
	AcceptanceFixtureError,
	acceptanceReport,
	basePolicyName,
	type DecisionCheck,
	type ExpandedAssignment,
	expandAssignments,
	type FixturePolicy,
	loadAcceptanceFixture,
	mentionsRecursive,
	parseRef,
	type PreflightSubject,
	RECURSIVE_ANCESTRY,
	readAcceptanceFixture,
	refText,
	resolvePolicy,
} from "../prototypes/relationship-acceptance/fixture.js";
import {
	FIVE_HOP_CASE_ID,
	FOUR_HOP_CASE_ID,
} from "../prototypes/relationship-acceptance/lineage-hop-cases.js";
import {
	checkLineage,
	type LineageVerdict,
} from "../prototypes/relationship-acceptance/lineage-shape.js";
import { runSharingCase } from "../prototypes/relationship-acceptance/sharing-lab.js";
import { readCorpus } from "../prototypes/relationship/corpus.js";

const fixture = readAcceptanceFixture();
const report = acceptanceReport(fixture);
const recursiveLive = isLive(RECURSIVE_ANCESTRY);
const MAX_ASSIGNMENTS = 256;

/**
 * The reviewed pending set: every case that states a desired outcome, with exactly the capability
 * ids it waits for. A case cannot go live, or stop being run, without this list changing.
 */
const REVIEWED_PENDING: Readonly<Record<string, readonly string[]>> = {
	"a71-recovery-typed-binding-keeps-inherited-deny": ["sharing.inheritance/1"],
	"a71-recovery-nested-binding-keeps-inherited-deny": ["sharing.inheritance/1"],
	"a71-invitation-pending-on-folder-contributes-nothing": ["sharing.inheritance/1"],
	"a71-invitation-accepted-on-folder-inherits": ["sharing.inheritance/1"],
	"a71-caps-16-ancestors-4-hops-256-assignments": ["sharing.inheritance/1"],
	"a71-caps-16-ancestors-4-hops-257-assignments": ["sharing.inheritance/1"],
	"a71-preflight-typed-finite-universe-is-advisory": ["sharing.move-preflight/1"],
	"a71-preflight-nested-deny-left-behind": ["sharing.move-preflight/1"],
	"a71-expiry-valid-until-is-earliest-live-expiry": ["sharing.dependency-validity/1"],
};
/**
 * 27 cases were live before core.recursive-ancestry/1. These 24, which needed that capability
 * alone, now run on the real Core as evidence. Cases that also need a Sharing capability stay
 * pending above, with only their Sharing capabilities missing.
 */
const CORE_ONLY_NOW_LIVE: readonly string[] = [
	"a71-grammar-recursive-true-with-parent",
	"a71-grammar-recursive-root-type",
	"a71-grammar-recursive-false-refused",
	"a71-grammar-recursive-string-refused",
	"a71-grammar-self-parent-with-flag-refused",
	"a71-chain-nested-one-folder",
	"a71-chain-nested-two-folders",
	"a71-chain-nested-folder-target",
	"a71-chain-nested-16-ancestors",
	"a71-chain-nested-17-ancestors",
	"a71-chain-nested-self-cycle",
	"a71-chain-nested-repeated-folder",
	"a71-chain-nested-stops-at-folder",
	"a71-chain-nested-interleaved-type",
	"a71-chain-nested-undeclared-ancestor-type",
	"a71-chain-nested-non-recursive-type-repeated",
	"a71-chain-nested-same-id-across-types",
	"a71-chain-forest-root-folder",
	"a71-chain-forest-single-folder",
	"a71-nested-inherited-allow-from-grandparent",
	"a71-nested-inherited-deny-beats-direct-allow",
	"a71-nested-self-scope-does-not-reach-descendants",
	"a71-nested-folder-rule-reaches-subfolder",
	"a71-fields-nested-inherited-allow-and-deny",
];
const REVIEWED_LOCAL_COUNT = 27 + CORE_ONLY_NOW_LIVE.length;
const DELEGATED_CASES = [FOUR_HOP_CASE_ID, FIVE_HOP_CASE_ID] as const;

/**
 * The capabilities this runner can prove once they are marked live: it then runs the real Core on
 * every case that needs them. Any other capability marked live would turn cases green that nothing
 * here executes, so that is refused until the runner is extended.
 */
const PROVABLE_HERE: ReadonlySet<string> = new Set([RECURSIVE_ANCESTRY]);

function casesOf<K extends AcceptanceCase["kind"]>(
	kind: K,
): Extract<AcceptanceCase, { kind: K }>[] {
	return fixture.cases.filter(
		(entry): entry is Extract<AcceptanceCase, { kind: K }> => entry.kind === kind,
	);
}

function title(entry: AcceptanceCase): string {
	const disposition = caseDisposition(entry.requires);
	if (disposition === "local") return `${entry.id} [live]`;
	if (disposition === "delegated") return `${entry.id} [delegated]`;
	const missing = unimplementedCapabilities(entry.requires);
	return `${entry.id} [evidence only; pending ${missing.join(" + ")}]`;
}

/**
 * The real Core for a fixture policy. While the extension is not live, a policy that spells
 * `recursive` must be refused by today's Core, and `undefined` says Core cannot answer the case.
 */
function corePolicy(raw: FixturePolicy): RolebookPolicy | undefined {
	const compiled = compileOnCore(raw);
	if (mentionsRecursive(raw) && !recursiveLive) {
		expect(compiled).toMatchObject({ ok: false, code: "MALFORMED_RESOURCE" });
		return undefined;
	}
	if (!compiled.ok) throw new Error(`Core refused a policy it must accept: ${compiled.message}`);
	return compiled.policy;
}

function chainsUpTo(alphabet: readonly ShapeRef[], length: number): ShapeRef[][] {
	const all: ShapeRef[][] = [[]];
	let level: ShapeRef[][] = [[]];
	for (let size = 1; size <= length; size += 1) {
		level = level.flatMap((chain) => alphabet.map((ref) => [...chain, ref]));
		all.push(...level);
	}
	return all;
}

/** The refusal a resolver owes before Core is asked, from the stated lineage and assignments. */
function refusalBeforeCore(
	lineage: LineageVerdict | undefined,
	assignments: readonly ExpandedAssignment[],
): string | undefined {
	if (lineage !== undefined && !lineage.ok) return lineage.reason;
	return assignments.length > MAX_ASSIGNMENTS ? "assignment_cap" : undefined;
}

test("the resolver assignment cap matches Core before deduplicating identical rows", () => {
	const authorizer = createAuthorizer(
		definePolicy({
			resources: { folder: { actions: ["read"] } },
			roles: {
				reader: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
			},
		}),
	);
	const subject = { type: "user", id: "alice" };
	const resource = { type: "folder", id: "f" };
	const row = { subject, role: "reader" as const, scope: { resource, appliesTo: "self" as const } };
	for (const count of [256, 257]) {
		const assignments = Array.from({ length: count }, () => row);
		expect(refusalBeforeCore(undefined, assignments)).toBe(
			count === 256 ? undefined : "assignment_cap",
		);
		expect(
			authorizer.check({
				subject,
				assignments,
				permission: "folder:read",
				resource: trustedResource(resource),
			}).code,
		).toBe(count === 256 ? "ALLOWED" : "INVALID_ASSIGNMENT");
	}
});

function lineageOf(check: DecisionCheck): LineageVerdict | undefined {
	return check.lineage === undefined
		? undefined
		: checkLineage(
				check.lineage.direct.map(parseRef),
				check.lineage.parents.map(({ child, parent }) => ({
					child: parseRef(child),
					parent: parseRef(parent),
				})),
			);
}

describe("the acceptance fixture is closed, bounded and honest about what is live", () => {
	test("local, delegated, and pending cases are exactly the reviewed sets", () => {
		expect(Object.fromEntries(report.pending.map(({ id, missing }) => [id, missing]))).toEqual(
			REVIEWED_PENDING,
		);
		expect(report.delegated).toEqual([...DELEGATED_CASES]);
		expect(report.local).toHaveLength(REVIEWED_LOCAL_COUNT);
		expect(REVIEWED_LOCAL_COUNT).toBe(51);
		expect(report.pending).toHaveLength(9);
		for (const id of CORE_ONLY_NOW_LIVE) {
			expect(report.local).toContain(id);
			expect(fixture.cases.find((entry) => entry.id === id)?.requires).toEqual([
				RECURSIVE_ANCESTRY,
			]);
		}
		expect(report.local.length + report.delegated.length + report.pending.length).toBe(
			fixture.cases.length,
		);
		expect(fixture.cases).toHaveLength(62);
		for (const id of report.local) {
			const requires = fixture.cases.find((entry) => entry.id === id)?.requires;
			if (CORE_ONLY_NOW_LIVE.includes(id)) continue;
			expect({ id, requires }).toEqual({ id, requires: [] });
		}
		expect(
			CAPABILITIES.filter((capability) => capability.status === "local").map(({ id }) => id),
		).toEqual([RECURSIVE_ANCESTRY]);
	});

	test("no capability is marked local that this runner cannot prove", () => {
		for (const capability of CAPABILITIES) {
			if (capability.status === "local") expect(PROVABLE_HERE.has(capability.id)).toBe(true);
			if (capability.status === "pending") {
				expect(capability).not.toHaveProperty("cases");
				expect(capability).not.toHaveProperty("ownerTests");
			}
		}
	});

	test("group-lineage is delegated to the two owner tests and mixed cases stay pending", () => {
		const capability = CAPABILITIES.find((entry) => entry.id === "sharing.group-lineage/1");
		if (capability?.status !== "delegated") throw new Error("group-lineage is not delegated");
		const groupOnly = fixture.cases
			.filter(
				(entry) =>
					entry.requires.includes(capability.id) && caseDisposition(entry.requires) === "delegated",
			)
			.map((entry) => entry.id);
		expect(capability.cases).toEqual([...DELEGATED_CASES]);
		expect(groupOnly).toEqual([...DELEGATED_CASES]);
		expect(report.delegated).toEqual([...DELEGATED_CASES]);
		for (const id of DELEGATED_CASES) {
			expect(report.local).not.toContain(id);
			expect(report.pending.map((entry) => entry.id)).not.toContain(id);
		}
		const mixed = [
			"a71-caps-16-ancestors-4-hops-256-assignments",
			"a71-caps-16-ancestors-4-hops-257-assignments",
		];
		for (const id of mixed) {
			const entry = fixture.cases.find((candidate) => candidate.id === id);
			expect(entry?.requires).toEqual([
				RECURSIVE_ANCESTRY,
				"sharing.inheritance/1",
				"sharing.group-lineage/1",
			]);
			expect(report.delegated).not.toContain(id);
			expect(report.pending.find((pending) => pending.id === id)?.missing).toEqual([
				"sharing.inheritance/1",
			]);
		}
		expect(capability.ownerTests).toEqual([
			"packages/teams/tests/lineage-hops.integration.test.ts",
			"packages/teams/tests/lineage-hops.postgres.integration.test.ts",
		]);
		const root = join(import.meta.dir, "../../..");
		for (const relative of capability.ownerTests)
			expect({ relative, present: existsSync(join(root, relative)) }).toEqual({
				relative,
				present: true,
			});
	});

	test("the loader refuses unknown fields, unknown capabilities, hidden recursion and oversize", () => {
		type Loose = { cases: Record<string, unknown>[] };
		const document = (): Loose => JSON.parse(readFileSync(ACCEPTANCE_PATH, "utf8")) as Loose;
		const first = (candidate: Loose, wanted: (entry: Record<string, unknown>) => boolean) => {
			const found = candidate.cases.find(wanted);
			if (found === undefined) throw new Error("The fixture lacks a case this test needs.");
			return found;
		};

		const unknownField = document();
		first(unknownField, () => true).surprise = true;
		expect(() => loadAcceptanceFixture(unknownField)).toThrow(AcceptanceFixtureError);

		const unknownCapability = document();
		first(unknownCapability, (entry) => entry.kind === "chain").requires = ["core.made-up/1"];
		expect(() => loadAcceptanceFixture(unknownCapability)).toThrow("unknown capability");

		const hiddenRecursion = document();
		first(hiddenRecursion, (entry) => entry.policy === "nested-folders").requires = [];
		expect(() => loadAcceptanceFixture(hiddenRecursion)).toThrow(
			`must require ${RECURSIVE_ANCESTRY}`,
		);

		const claimedRecursion = document();
		first(claimedRecursion, (entry) => entry.id === "a71-chain-flat-complete").requires = [
			RECURSIVE_ANCESTRY,
		];
		expect(() => loadAcceptanceFixture(claimedRecursion)).toThrow("never mentions recursive");

		const oversize = document();
		first(oversize, () => true).derivation = "x".repeat(2_000);
		expect(() => loadAcceptanceFixture(oversize)).toThrow("is longer than");
	});
});

describe("capability sentinel: what today's Core makes of the fixture policies", () => {
	test("non-recursive policies compile; recursive ones are refused until the extension is live", () => {
		const recursive: string[] = [];
		for (const name of Object.keys(fixture.policies)) {
			const raw = resolvePolicy(fixture, name);
			const compiled = compileOnCore(raw);
			if (!mentionsRecursive(raw)) {
				expect({ name, ok: compiled.ok }).toEqual({ name, ok: true });
				continue;
			}
			recursive.push(name);
			if (recursiveLive) expect({ name, ok: compiled.ok }).toEqual({ name, ok: true });
			else
				expect({ name, ...compiled }).toMatchObject({
					name,
					ok: false,
					code: "MALFORMED_RESOURCE",
				});
		}
		expect(recursive).toEqual(["nested-folders", "folder-forest"]);
	});

	test("a derived policy differs from its base by the flag alone", () => {
		const base = resolvePolicy(fixture, "flat-org");
		const nested = resolvePolicy(fixture, "nested-folders");
		const { folder, ...otherResources } = nested.resources;
		const { folder: baseFolder, ...otherBaseResources } = base.resources;
		if (!folder || !baseFolder) throw new Error("Fixture folder definitions missing");
		expect(folder).toEqual({ ...baseFolder, recursive: true });
		expect(otherResources).toEqual(otherBaseResources);
		expect(nested.roles).toEqual(base.roles);
	});
});

describe("policy grammar (contract 2.1)", () => {
	for (const entry of casesOf("policy")) {
		test(title(entry), () => {
			const expected = entry.expected;
			// The hand-authored outcome and the independent grammar checker agree.
			expect(checkGrammar(entry.policy.resources)).toEqual(
				expected.outcome === "accepted" ? { ok: true } : { ok: false, message: expected.message },
			);
			const compiled = compileOnCore(entry.policy);
			if (mentionsRecursive(entry.policy) && !recursiveLive) {
				// Today's Core refuses the key itself, whatever its value: not evidence for the rule.
				expect(compiled).toMatchObject({ ok: false, code: "MALFORMED_RESOURCE" });
				return;
			}
			if (expected.outcome === "accepted") {
				expect(compiled.ok).toBe(true);
				return;
			}
			expect(compiled).toMatchObject({ ok: false, code: expected.code });
			expect(compiled.ok ? "" : compiled.message).toContain(expected.message);
		});
	}
});

describe("ancestor chains (contract 2.2 to 2.4)", () => {
	for (const entry of casesOf("chain")) {
		test(title(entry), () => {
			const raw = resolvePolicy(fixture, entry.policy);
			const ref = parseRef(entry.resource);
			const ancestors = entry.ancestors.map(parseRef);
			const verdict = checkChain(raw.resources, ref, ancestors);
			// The hand-authored outcome and the independent chain checker agree.
			expect(verdict).toEqual(
				entry.expected.outcome === "valid"
					? { ok: true }
					: { ok: false, code: entry.expected.code, reason: entry.expected.reason },
			);
			const policy = corePolicy(raw);
			if (policy === undefined) return;
			expect(chainOnCore(policy, raw, ref, ancestors)).toEqual(verdict);
		});
	}

	// The flag is what legalizes a same-type hop. The same chain under the base policy, which
	// today's Core compiles, is judged by the real Core, and the checker must agree with it.
	for (const entry of casesOf("chain")) {
		const base = basePolicyName(fixture, entry.policy);
		if (base === undefined) continue;
		test(`${entry.id} without the flag, on the real Core`, () => {
			const raw = resolvePolicy(fixture, base);
			const compiled = compileOnCore(raw);
			if (!compiled.ok) throw new Error(compiled.message);
			const ref = parseRef(entry.resource);
			const ancestors = entry.ancestors.map(parseRef);
			const onCore = chainOnCore(compiled.policy, raw, ref, ancestors);
			expect<unknown>(checkChain(raw.resources, ref, ancestors)).toEqual(onCore);
			const levels = [ref, ...ancestors];
			const sameTypeHop = levels.some(
				(level, index) => index > 0 && levels[index - 1]?.type === level.type,
			);
			if (sameTypeHop) expect(onCore.ok).toBe(false);
		});
	}
});

describe("flat compatibility (contract 2.4): without the flag the chain rule is today's Core", () => {
	for (const name of Object.keys(fixture.policies)) {
		const raw = resolvePolicy(fixture, name);
		if (mentionsRecursive(raw)) continue;
		test(`${name}: every chain of up to four ancestors over its types and one undeclared type`, () => {
			const compiled = compileOnCore(raw);
			if (!compiled.ok) throw new Error(compiled.message);
			const alphabet = [...Object.keys(raw.resources), "ghost"].map((type) => ({ type, id: "x" }));
			const chains = chainsUpTo(alphabet, 4);
			let compared = 0;
			for (const ref of alphabet) {
				for (const ancestors of chains) {
					const onCore = JSON.stringify(chainOnCore(compiled.policy, raw, ref, ancestors));
					const independent = JSON.stringify(checkChain(raw.resources, ref, ancestors));
					if (onCore !== independent)
						throw new Error(
							`${refText(ref)} under [${ancestors.map(refText).join(", ")}]: Core says ${onCore}, the checker says ${independent}`,
						);
					compared += 1;
				}
			}
			expect(compared).toBe(alphabet.length * chains.length);
			expect(chains.some((chain) => chain.length === 4)).toBe(true);
		});
	}
});

describe("decisions on stated Core input (contract 2.5, 5.2 to 5.4, Q2, Q5, Q8, Q14)", () => {
	for (const entry of casesOf("decision")) {
		test(title(entry), () => {
			const raw = resolvePolicy(fixture, entry.policy);
			const resource = parseRef(entry.resource);
			const ancestors = entry.ancestors.map(parseRef);
			// A decision case states a chain the contract accepts; refusals are chain cases.
			expect(checkChain(raw.resources, resource, ancestors)).toEqual({ ok: true });
			const assignments = expandAssignments(entry.assignments);
			const policy = corePolicy(raw);
			for (const [index, check] of entry.checks.entries()) {
				const lineage = lineageOf(check);
				const refusal = refusalBeforeCore(lineage, assignments);
				if ("unavailable" in check.expected) {
					expect({ index, refusal }).toEqual({ index, refusal: check.expected.unavailable });
					continue;
				}
				expect({ index, refusal }).toEqual({ index, refusal: undefined });
				// Stated principals are the lineage's closure, in canonical order.
				if (lineage?.ok) expect(check.principals ?? []).toEqual(lineage.principals.map(refText));
				// Delegated cases stop at the shape check. Core on these stated principals is not the
				// owner proof; the Teams adapter tests are.
				if (caseDisposition(entry.requires) === "delegated") continue;
				if (policy === undefined) continue;
				const decision = checkOnCore(policy, {
					subject: parseRef(check.subject),
					principals: (check.principals ?? []).map(parseRef),
					assignments,
					resource,
					ancestors,
					permission: check.permission,
					...(check.field === undefined ? {} : { field: check.field }),
				});
				expect({ index, ...observedDecision(decision, check.expected) }).toEqual({
					index,
					...check.expected,
				});
			}
		});
	}
});

describe("move preflight (Q13): exact for a finite universe, silent outside it", () => {
	const gained = (subjects: readonly PreflightSubject[]) =>
		subjects
			.filter((subject) => subject.before !== "ALLOWED" && subject.after === "ALLOWED")
			.map((subject) => subject.subject);

	for (const entry of casesOf("preflight")) {
		test(title(entry), () => {
			const raw = resolvePolicy(fixture, entry.policy);
			const resource = parseRef(entry.resource);
			const before = entry.before.map(parseRef);
			const after = entry.after.map(parseRef);
			expect(checkChain(raw.resources, resource, before)).toEqual({ ok: true });
			expect(checkChain(raw.resources, resource, after)).toEqual({ ok: true });
			// The stated report is exactly the universe subjects whose stated decisions widen.
			expect(entry.expected.widened).toEqual(gained(entry.universe));
			// Someone outside the universe widens too, and the report does not and cannot say so.
			expect(gained(entry.outsideUniverse).length).toBeGreaterThan(0);
			for (const outside of entry.outsideUniverse)
				expect(entry.expected.widened).not.toContain(outside.subject);
			const policy = corePolicy(raw);
			if (policy === undefined) return;
			const assignments = expandAssignments(entry.assignments);
			for (const stated of [...entry.universe, ...entry.outsideUniverse]) {
				const decide = (ancestors: readonly ShapeRef[]) =>
					checkOnCore(policy, {
						subject: parseRef(stated.subject),
						principals: (stated.principals ?? []).map(parseRef),
						assignments,
						resource,
						ancestors,
						permission: entry.permission,
					}).code;
				expect({ subject: stated.subject, before: decide(before), after: decide(after) }).toEqual({
					subject: stated.subject,
					before: stated.before,
					after: stated.after,
				});
			}
		});
	}
});

describe("lifecycle on the real @rolebook/sharing memory adapter (contract 5.1, 5.2, 5.4)", () => {
	for (const entry of casesOf("sharing")) {
		test(title(entry), async () => {
			const observations = await runSharingCase(fixture, entry);
			for (const { step, op, observed, expected } of observations)
				expect({ step, op, observed }).toEqual({ step, op, observed: expected });

			const evidence = entry.evidence;
			if (evidence === undefined) return;
			// The stated validUntil is the earliest expiry among the rows live at the start that
			// the actor or one of its groups holds.
			const start = Date.parse(entry.start);
			const holders = new Set([
				evidence.actor,
				...(entry.groups ?? [])
					.filter((membership) => membership.subject === evidence.actor)
					.flatMap((membership) => membership.groups),
			]);
			const expiries = entry.seed.memberships
				.filter((membership) => holders.has(membership.subject))
				.flatMap((membership) =>
					membership.expiresAt === undefined ? [] : [Date.parse(membership.expiresAt)],
				)
				.filter((expiry) => expiry > start);
			const validUntil = Date.parse(evidence.validUntil);
			expect(Math.min(...expiries)).toBe(validUntil);
			// And the real module shows why: with no write, what it answers the actor differs
			// across that instant.
			const answers = observations.filter(
				(observation) => observation.op === "authorize" && observation.actor === evidence.actor,
			);
			const lastBefore = answers.filter((answer) => Date.parse(answer.at) < validUntil).at(-1);
			const firstAfter = answers.find((answer) => Date.parse(answer.at) >= validUntil);
			if (lastBefore === undefined || firstAfter === undefined)
				throw new Error("The case must check its actor on both sides of validUntil.");
			expect(firstAfter.observed).not.toEqual(lastBefore.observed);
		});
	}
});

describe("the research corpus is preserved and linked, not rewritten (N71-R5)", () => {
	const corpus = readCorpus();

	test("the v1 research corpus still holds its 82 cases", () => {
		expect(corpus.cases).toHaveLength(82);
	});

	for (const entry of fixture.cases) {
		const researchId = entry.research;
		if (researchId === undefined) continue;
		test(`${entry.id} and research case ${researchId}`, () => {
			const research = corpus.cases.find((candidate) => candidate.id === researchId);
			if (research === undefined) throw new Error(`Unknown research case ${researchId}.`);
			const recorded = research.expectedCoreInput;
			if (recorded === undefined) {
				// Research approach A still reports the shape as unsupported for the unextended Core.
				expect(research.expected).toEqual({
					outcome: "unsupported",
					reason: "unsupported_core_ancestry",
				});
				return;
			}
			const check = entry.kind === "decision" ? entry.checks[0] : undefined;
			if (entry.kind !== "decision" || check === undefined || "unavailable" in check.expected)
				throw new Error("A flat-compatibility link needs a decided check.");
			// Byte-for-byte the flat input the research corpus recorded, and the same decision
			// from the real Core under the research case's own policy.
			expect(
				coreInput({
					subject: parseRef(check.subject),
					principals: (check.principals ?? []).map(parseRef),
					assignments: expandAssignments(entry.assignments),
					resource: parseRef(entry.resource),
					ancestors: entry.ancestors.map(parseRef),
					permission: check.permission,
				}),
			).toEqual(recorded);
			expect(research.request.permission).toBe(check.permission);
			expect(research.expected).toEqual({
				outcome: "decision",
				allowed: check.expected.code === "ALLOWED",
				code: check.expected.code,
			});
			const decision = createAuthorizer(research.policy).check({
				...recorded.bind,
				permission: check.permission,
				resource: recorded.resource,
			});
			expect(decision.code).toBe(check.expected.code);
		});
	}
});

describe("pending: desired outcomes that no real package produces yet", () => {
	for (const { id, missing } of report.pending) test.todo(`${id} needs ${missing.join(" + ")}`);
});
