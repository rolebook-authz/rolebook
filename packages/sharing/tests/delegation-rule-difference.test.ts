import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	type PolicyRule,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import { type DelegationChange, factDeadlines, temporalCeiling } from "../src/delegation.js";
import { withFactExpiryLookup } from "../src/fact-expiry-seal.js";

const project = Object.freeze({ type: "project", id: "launch" });
const resource = trustedResource(project, [], { status: "draft" });
const manager = Object.freeze({ type: "user", id: "manager" });
const target = Object.freeze({ type: "user", id: "target" });
const locked = { fact: "resource.status", operator: "equals", value: "locked" } as const;

const policy: RolebookPolicy = definePolicy({
	resources: { project: { actions: ["read", "write", "delete", "manage"] } },
	roles: {
		admin: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		coordinator: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:manage" },
				{ effect: "allow", permission: "project:read" },
			],
		},
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		editor: {
			scope: "project",
			inherits: ["viewer"],
			rules: [{ effect: "allow", permission: "project:write" }],
		},
		full: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		frozen: { scope: "project", rules: [{ effect: "deny", permission: "project:write" }] },
		frozen_viewer: { scope: "project", inherits: ["frozen", "viewer"], rules: [] },
		locked_viewer: {
			scope: "project",
			inherits: ["viewer"],
			rules: [{ effect: "deny", permission: "project:write", where: locked }],
		},
		no_manage: { scope: "project", rules: [{ effect: "deny", permission: "project:manage" }] },
	},
});
const authorizer = createAuthorizer(policy);

interface Source {
	readonly role: string;
	readonly end?: number;
	/** Defaults to a group of the manager, so it never is the edited membership. */
	readonly subject?: ResourceRef;
}
type Guard = "allow" | "deny" | "both";

function ceiling(
	input: {
		readonly sources: readonly Source[];
		readonly change: Partial<DelegationChange>;
		readonly actorEnd?: number;
		readonly guard?: Guard;
	},
	policyRead: RolebookPolicy = policy,
) {
	const counts = { binds: 0, management: 0 };
	const membershipEnds = new Map<RoleAssignment, number>();
	const subjects = new Map<string, ResourceRef>([[manager.id, manager]]);
	const assignments = input.sources.map(({ role, end, subject }, index) => {
		const holder = subject ?? { type: "team", id: `source-${index}` };
		subjects.set(holder.id, holder);
		const assignment: RoleAssignment = {
			subject: holder,
			role,
			scope: { resource: project, appliesTo: "self" },
		};
		membershipEnds.set(assignment, end ?? Infinity);
		return assignment;
	});
	const principals = [...subjects.values()];
	const rebind = (live: readonly RoleAssignment[]) => {
		counts.binds += 1;
		const bound = authorizer.bind({
			subject: manager,
			principals: principals.slice(1),
			assignments: live,
		});
		return {
			...bound,
			check: (request: Parameters<typeof bound.check>[0]) => {
				if (request.permission === "project:manage") counts.management += 1;
				return bound.check(request);
			},
		} as typeof bound;
	};
	const allowed = temporalCeiling(
		{ policy: policyRead, bound: rebind(assignments), resource, assignments, principals },
		{
			membershipEnds,
			principalEnd: () => Infinity,
			actorEnd: input.actorEnd ?? Infinity,
			rebind,
		},
		{
			now: 0,
			management: "project:manage",
			target,
			current: undefined,
			currentEnd: 0,
			next: undefined,
			nextEnd: 0,
			...input.change,
		},
		input.guard,
	);
	// The binding of the initial management check is not one of the interval checks.
	counts.binds -= 1;
	return { allowed, ...counts };
}

/**
 * The same change judged one interval at a time. Each call sees a single interval start, so it
 * derives the rule difference afresh and has nothing to reuse.
 */
function intervalByInterval(input: Parameters<typeof ceiling>[0]): boolean {
	const { now = 0, current, currentEnd = 0, next, nextEnd = 0 } = input.change;
	const horizon = Math.max(currentEnd, nextEnd);
	const ends = [
		currentEnd,
		nextEnd,
		input.actorEnd ?? Infinity,
		...input.sources.map((source) => source.end ?? Infinity),
	];
	const starts = [...new Set([now, ...ends.filter((end) => end > now && end < horizon)])].sort(
		(a, b) => a - b,
	);
	return starts.every((start, index) => {
		const end = starts[index + 1] ?? horizon;
		return ceiling({
			...input,
			change: {
				now: start,
				current: start < currentEnd ? current : undefined,
				currentEnd: start < currentEnd ? end : start,
				next: start < nextEnd ? next : undefined,
				nextEnd: start < nextEnd ? end : start,
			},
		}).allowed;
	});
}

describe("the rule difference across expiry intervals", () => {
	/** `role` with one extra deny whose effect is read once each time the difference is derived. */
	function countingDerivations(role: string) {
		const count = { derivations: 0 };
		const probe = {
			get effect() {
				count.derivations += 1;
				return "deny" as const;
			},
			permission: "project:delete",
		} as PolicyRule;
		const original = policy.roles[role];
		if (!original) throw new Error("unknown role");
		const counted = {
			...policy,
			roles: { ...policy.roles, [role]: { ...original, rules: [...original.rules, probe] } },
		} as RolebookPolicy;
		return { count, counted };
	}
	const finite = (count: number): readonly Source[] =>
		Array.from({ length: count }, (_, index) => ({ role: "viewer", end: 100 + index }));
	const permanentUpgrade = {
		current: "viewer",
		currentEnd: Infinity,
		next: "editor",
		nextEnd: Infinity,
	};

	test("64 intervals derive it once and still check authority 64 times", () => {
		const { count, counted } = countingDerivations("editor");
		const result = ceiling(
			{ sources: [{ role: "admin" }, ...finite(63)], change: permanentUpgrade },
			counted,
		);
		expect(result).toEqual({ allowed: true, binds: 64, management: 64 });
		expect(count.derivations).toBe(1);
	});

	test("it is derived again when either role expires, and never carried over to another call", () => {
		const { count, counted } = countingDerivations("editor");
		const input = {
			sources: [{ role: "admin" }, ...finite(20)],
			change: { ...permanentUpgrade, currentEnd: 105, nextEnd: 110 },
		};
		// Live pairs: both roles until 105, then only the next one until 110.
		expect(ceiling(input, counted).allowed).toBe(true);
		expect(count.derivations).toBe(2);
		expect(ceiling(input, counted).allowed).toBe(true);
		expect(count.derivations).toBe(4);
	});

	test("a 65th interval start is refused before any authority check", () => {
		expect(
			ceiling({ sources: [{ role: "admin" }, ...finite(64)], change: permanentUpgrade }),
		).toEqual({ allowed: false, binds: 0, management: 0 });
	});

	test("more than 256 assignments are refused", () => {
		const sources = (count: number) =>
			Array.from({ length: count }, (): Source => ({ role: "admin", subject: manager }));
		expect(ceiling({ sources: sources(256), change: permanentUpgrade }).allowed).toBe(true);
		expect(ceiling({ sources: sources(257), change: permanentUpgrade }).allowed).toBe(false);
	});

	test("a permission the policy cannot resolve is refused when its role is live", () => {
		const broken = {
			...policy,
			roles: {
				...policy.roles,
				editor: { scope: "project", rules: [{ effect: "allow", permission: "gone:read" }] },
			},
		} as RolebookPolicy;
		const sources = [{ role: "admin" }, ...finite(3)];
		expect(ceiling({ sources, change: permanentUpgrade }, broken)).toEqual({
			allowed: false,
			binds: 0,
			management: 0,
		});
		// The deny guard never resolves the allows of the next role.
		expect(ceiling({ sources, change: permanentUpgrade, guard: "deny" }, broken).allowed).toBe(
			true,
		);
	});

	const admin = { role: "admin" };
	const cases: readonly [string, Parameters<typeof ceiling>[0], boolean][] = [
		[
			"authority that ends at the last interval",
			{ sources: [{ role: "admin", end: 500 }, ...finite(5)], change: permanentUpgrade },
			false,
		],
		[
			"authority that lasts exactly as long as the new role",
			{
				sources: [{ role: "admin", end: 500 }, ...finite(5)],
				change: { ...permanentUpgrade, nextEnd: 500, currentEnd: 500 },
			},
			true,
		],
		[
			"management that outlives the covering allow",
			{
				sources: [{ role: "coordinator" }, { role: "admin", end: 102 }, ...finite(5)],
				change: permanentUpgrade,
			},
			false,
		],
		[
			"an actor that expires midway",
			{ sources: [admin, ...finite(5)], actorEnd: 103, change: permanentUpgrade },
			false,
		],
		[
			"a held deny that ends before the grant does",
			{ sources: [admin, { role: "frozen", end: 102 }], change: permanentUpgrade },
			false,
		],
		[
			"a shortened deny while the actor lacks its permission",
			{
				sources: [{ role: "coordinator" }, ...finite(5)],
				change: { current: "frozen_viewer", currentEnd: 300, next: "frozen_viewer", nextEnd: 102 },
			},
			false,
		],
		[
			"a shortened deny covered once another deny expires",
			{
				sources: [admin, { role: "frozen", end: 200 }],
				change: { current: "frozen_viewer", currentEnd: 300, next: "frozen_viewer", nextEnd: 200 },
			},
			true,
		],
		[
			"a shortened deny still covered by another deny",
			{
				sources: [admin, { role: "frozen", end: 201 }],
				change: { current: "frozen_viewer", currentEnd: 300, next: "frozen_viewer", nextEnd: 200 },
			},
			false,
		],
		[
			"a renewal past the end of the target's current role",
			{
				sources: [admin, ...finite(5)],
				change: { current: "editor", currentEnd: 102, next: "editor", nextEnd: 300 },
			},
			true,
		],
		[
			"a renewal the actor covers only until the current role ends",
			{
				sources: [{ role: "coordinator" }, { role: "admin", end: 102 }],
				change: { current: "editor", currentEnd: 102, next: "editor", nextEnd: 300 },
			},
			false,
		],
		[
			"a wildcard the actor covers in full",
			{ sources: [admin, ...finite(5)], change: { ...permanentUpgrade, next: "full" } },
			true,
		],
		[
			"a wildcard with one action the actor lacks",
			{
				sources: [{ role: "coordinator" }, { role: "editor" }, ...finite(5)],
				change: { ...permanentUpgrade, next: "full" },
			},
			false,
		],
		[
			"a conditional deny replaced by an unconditional one",
			{
				sources: [{ role: "coordinator" }, ...finite(5)],
				change: { ...permanentUpgrade, current: "locked_viewer", next: "frozen_viewer" },
			},
			false,
		],
		[
			"the target's own active deny",
			{
				sources: [admin, { role: "no_manage", end: 103, subject: target }, ...finite(5)],
				change: permanentUpgrade,
			},
			false,
		],
		[
			"the edited membership as the only authority",
			{ sources: [{ role: "admin", subject: target }], change: permanentUpgrade },
			false,
		],
		[
			"an expired target role",
			{ sources: [admin], change: { now: 50, current: "viewer", currentEnd: 10, nextEnd: 20 } },
			true,
		],
	];
	test.each(cases)("%s", (_name, input, expected) => {
		expect(ceiling(input).allowed).toBe(expected);
		for (const guard of ["allow", "deny", "both"] as const)
			expect({ guard, allowed: ceiling({ ...input, guard }).allowed }).toEqual({
				guard,
				allowed: intervalByInterval({ ...input, guard }),
			});
	});

	test("each guard judges only its own half of the difference", () => {
		const input = {
			sources: [{ role: "coordinator" }, ...finite(5)],
			change: { ...permanentUpgrade, current: "frozen_viewer", next: "viewer" },
		};
		expect(ceiling({ ...input, guard: "allow" }).allowed).toBe(true);
		expect(ceiling({ ...input, guard: "deny" }).allowed).toBe(false);
		expect(ceiling({ ...input, guard: "both" }).allowed).toBe(false);
	});

	test("every pair of roles and ends agrees with the interval-by-interval answer", () => {
		const roles = [undefined, "viewer", "editor", "full", "frozen_viewer", "locked_viewer"];
		const ends = [101, 103, Infinity];
		const sources: readonly (readonly Source[])[] = [
			[admin, ...finite(5)],
			[{ role: "coordinator" }, { role: "editor", end: 102 }, ...finite(5)],
			[admin, { role: "frozen", end: 102 }, ...finite(5)],
			[admin, { role: "frozen_viewer", end: 102, subject: target }],
		];
		const seen = { true: 0, false: 0 };
		for (const held of sources)
			for (const current of roles)
				for (const next of roles)
					for (const currentEnd of current === undefined ? [0] : ends)
						for (const nextEnd of next === undefined ? [0] : ends)
							for (const guard of ["allow", "deny", "both"] as const) {
								const input = {
									sources: held,
									change: { current, currentEnd, next, nextEnd },
									guard,
								};
								const { allowed } = ceiling(input);
								seen[`${allowed}`] += 1;
								if (allowed !== intervalByInterval(input))
									throw new Error(`answers differ for ${JSON.stringify(input)}`);
							}
		expect(seen.true).toBeGreaterThan(100);
		expect(seen.false).toBeGreaterThan(100);
	});

	test("unusable times are refused", () => {
		const sources = [admin, ...finite(3)];
		for (const change of [{ now: Number.NaN }, { currentEnd: Number.NaN }, { nextEnd: -Infinity }])
			expect(ceiling({ sources, change: { ...permanentUpgrade, ...change } }).allowed).toBe(false);
		expect(ceiling({ sources, change: permanentUpgrade, actorEnd: Number.NaN }).allowed).toBe(
			false,
		);
		expect(
			ceiling({
				sources: [...sources, { role: "viewer", end: Number.NaN }],
				change: permanentUpgrade,
			}).allowed,
		).toBe(false);
	});

	test("a fact whose expiry was never observed gives its holder no usable end", () => {
		const group = { type: "team", id: "design" };
		const fact = { type: "test.member", tenantId: "t", subject: manager, values: {} };
		const principal = {
			eligible: true as const,
			subject: manager,
			tenantScope: { type: "workspace", id: "t" },
			assignments: [],
		};
		const deadlines = factDeadlines(
			// Sealed with an observation that does not include the fact.
			withFactExpiryLookup({ ...principal, authorizationFacts: [{ ...fact, group }] }, new Map()),
		);
		expect(deadlines(group)).toBeNaN();
		expect(deadlines(manager)).toBe(Infinity);
		expect(factDeadlines(principal)(manager)).toBe(Infinity);
		expect(
			ceiling({ sources: [admin], change: permanentUpgrade, actorEnd: deadlines(group) }).allowed,
		).toBe(false);
	});
});
