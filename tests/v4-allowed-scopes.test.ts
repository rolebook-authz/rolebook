import { describe, expect, test } from "bun:test";
import {
	type AllowedScopesResult,
	allowedScopes,
	type BindInput,
	createAuthorizer,
	type DecisionEvent,
	definePolicy,
	PolicyError,
	type ResourceRef,
	type RoleAssignment,
	type TrustedResource,
	trustedResource,
} from "../src";
import type { DecisionObserver } from "../src/decision-telemetry";
import { type CompiledPolicy, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";
import { createAuthorizationLoader } from "../src/middleware/binding";

const user = { type: "user", id: "u1" } as const;
const team = { type: "team", id: "g1" } as const;

function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

/**
 * The soundness contract, executable: when `check` allows `resource`, the pre-filter must keep it.
 * Returns why the resource is kept, or `undefined` when the pre-filter would have dropped it.
 */
function keeps(result: AllowedScopesResult, resource: TrustedResource): string | undefined {
	const chain = [resource.ref, ...resource.ancestors];
	if (result.kind === "invalid" || result.kind === "none") return undefined;
	if (result.kind === "scoped")
		return chain.some((ref) => ref.type === result.scopeType && result.scopeIds.includes(ref.id))
			? "scoped"
			: undefined;
	if (resource.ancestors.some((a) => result.ancestorScopes.some((anc) => sameRef(a, anc))))
		return "ancestor";
	if (chain.some((ref) => ref.type === result.scopeType && result.scopeIds.includes(ref.id)))
		return "target";
	if (
		result.descendantScopes.some(
			(d) =>
				sameRef(resource.ref, d.resource) ||
				(d.appliesTo === "descendants" && resource.ancestors.some((a) => sameRef(a, d.resource))),
		)
	)
		return "descendant";
	return undefined;
}

/** A small deterministic generator, so a failing case can be replayed from its seed. */
function random(seed: number) {
	// Avalanche the seed first: raw small seeds leave xorshift's early outputs near zero.
	let state = Math.imul(seed ^ 0x9e37_79b9, 0x85eb_ca6b);
	state ^= state >>> 13;
	state = Math.imul(state, 0xc2b2_ae35);
	state ^= state >>> 16;
	state = state >>> 0 || 1;
	const next = () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
	return {
		int: (max: number) => Math.floor(next() * max),
		pick: <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)] as T,
		chance: (p: number) => next() < p,
	};
}

const open = { fact: "resource.status", operator: "equals", value: "open" } as const;
const gold = { fact: "subject.tier", operator: "equals", value: "gold" } as const;
const blocked = { fact: "context.blocked", operator: "equals", value: true } as const;
const owner = {
	fact: "subject.id",
	operator: "equals",
	value: { fact: "resource.owner" },
} as const;

const tree = definePolicy({
	resources: {
		org: { actions: ["read"] },
		project: { parent: "org", actions: ["read"] },
		task: { parent: "project", actions: ["read", "update"] },
	},
	roles: {
		orgReader: { scope: "org", rules: [{ effect: "allow", permission: "task:read" }] },
		orgDenier: { scope: "org", rules: [{ effect: "deny", permission: "task:*" }] },
		orgGold: {
			scope: "org",
			rules: [
				{ effect: "allow", permission: "task:*", where: gold },
				{ effect: "allow", permission: "project:read", where: { not: blocked } },
			],
		},
		orgProjects: { scope: "org", rules: [{ effect: "allow", permission: "project:read" }] },
		projectReader: {
			scope: "project",
			rules: [{ effect: "allow", permission: "task:*", fields: ["title", "meta.**"] }],
		},
		projectEditor: {
			scope: "project",
			inherits: ["projectReader"],
			rules: [{ effect: "allow", permission: "task:update" }],
		},
		projectFieldDeny: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "task:read" },
				{ effect: "deny", permission: "task:read", fields: ["secret"] },
			],
		},
		projectOpen: {
			scope: "project",
			rules: [{ effect: "allow", permission: "task:read", where: { any: [open, gold] } }],
		},
		projectOwnerDeny: {
			scope: "project",
			rules: [{ effect: "deny", permission: "task:read", where: owner }],
		},
		projectBlocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "task:*", where: { all: [blocked] } }],
		},
		projectSelf: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "deny", permission: "project:read", where: { none: [gold] } },
			],
		},
		taskReader: { scope: "task", rules: [{ effect: "allow", permission: "task:read" }] },
		taskDenier: { scope: "task", rules: [{ effect: "deny", permission: "task:read" }] },
		taskTyped: {
			scope: "task",
			rules: [
				{
					effect: "allow",
					permission: "task:update",
					where: { fact: "resource.type", operator: "equals", value: "task" },
				},
			],
		},
	},
});

const orgs = ["o1", "o2"];
const projects: Record<string, string> = { p1: "o1", p2: "o1", p3: "o2" };
const tasks: Record<string, string> = { t1: "p1", t2: "p1", t3: "p2", t4: "p3" };

function treeTask(id: string, attributes: Record<string, unknown>): TrustedResource {
	const project = tasks[id] as string;
	return trustedResource(
		{ type: "task", id },
		[
			{ type: "project", id: project },
			{ type: "org", id: projects[project] as string },
		],
		attributes,
	);
}

function treeProject(id: string): TrustedResource {
	return trustedResource({ type: "project", id }, [{ type: "org", id: projects[id] as string }]);
}

const folders = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		folder: { parent: "workspace", recursive: true, actions: ["read"] },
		doc: { parent: "folder", actions: ["read"] },
	},
	roles: {
		wsReader: { scope: "workspace", rules: [{ effect: "allow", permission: "doc:read" }] },
		wsDenier: { scope: "workspace", rules: [{ effect: "deny", permission: "doc:read" }] },
		folderReader: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "doc:read" },
				{ effect: "allow", permission: "folder:read" },
			],
		},
		folderDenier: {
			scope: "folder",
			rules: [
				{ effect: "deny", permission: "doc:read" },
				{ effect: "deny", permission: "folder:read" },
			],
		},
		folderOpen: {
			scope: "folder",
			rules: [{ effect: "allow", permission: "doc:read", where: open }],
		},
		docReader: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] },
		docDenier: { scope: "doc", rules: [{ effect: "deny", permission: "doc:read" }] },
	},
});

// f1 and f4 sit directly under w1; f2 is inside f1 and f3 inside f2.
const folderParents: Record<string, string | undefined> = {
	f1: undefined,
	f2: "f1",
	f3: "f2",
	f4: undefined,
};
const docs: Record<string, string> = { d1: "f1", d2: "f2", d3: "f3", d4: "f4" };

function folderChain(id: string): ResourceRef[] {
	const chain: ResourceRef[] = [];
	for (let current: string | undefined = id; current; current = folderParents[current])
		chain.push({ type: "folder", id: current });
	return [...chain, { type: "workspace", id: "w1" }];
}

function folderDoc(id: string, attributes: Record<string, unknown>): TrustedResource {
	return trustedResource({ type: "doc", id }, folderChain(docs[id] as string), attributes);
}

function folderResource(id: string): TrustedResource {
	const [, ...ancestors] = folderChain(id);
	return trustedResource({ type: "folder", id }, ancestors);
}

function assign(
	role: string,
	type: string,
	id: string,
	appliesTo: "self" | "descendants",
	subject: ResourceRef = user,
): RoleAssignment {
	return { subject, role, scope: { resource: { type, id }, appliesTo } };
}

describe("allowedScopes soundness", () => {
	test("every resource check allows is kept, across a non-recursive tree", () => {
		const authorizer = createAuthorizer(tree);
		const roles = Object.keys(tree.roles);
		const ids: Record<string, string[]> = {
			org: orgs,
			project: Object.keys(projects),
			task: Object.keys(tasks),
		};
		let allowedChecks = 0;
		const kinds = new Set<string>();
		const assignmentCounts = new Set<number>();
		let multiAssignmentSeeds = 0;
		for (let seed = 1; seed <= 400; seed++) {
			const rng = random(seed);
			const assignments: RoleAssignment[] = [];
			for (let index = rng.int(6); index >= 0; index--) {
				const role = rng.pick(roles);
				const scope = tree.roles[role as keyof typeof tree.roles].scope;
				assignments.push(
					assign(
						role,
						scope,
						rng.pick(ids[scope] as string[]),
						rng.chance(0.7) ? "descendants" : "self",
						rng.chance(0.3) ? team : user,
					),
				);
			}
			assignmentCounts.add(assignments.length);
			if (assignments.length > 1) multiAssignmentSeeds++;
			const binding: BindInput = {
				subject: { ...user, attributes: { tier: rng.pick(["gold", "silver"]) } },
				...(rng.chance(0.5) ? { principals: [team] } : {}),
				assignments,
				...(rng.chance(0.5) ? { context: { blocked: rng.chance(0.5) } } : {}),
			};
			const bound = authorizer.bind(binding as BindInput<keyof typeof tree.roles>);
			const taskResources = Object.keys(tasks).map((id) =>
				treeTask(id, { status: rng.pick(["open", "closed"]), owner: rng.pick(["u1", "u2"]) }),
			);
			for (const permission of ["task:read", "task:update"] as const) {
				for (const field of [undefined, "title", "secret", "meta.x"]) {
					for (const scopeType of ["task", "project", "org"] as const) {
						const result = bound.allowedScopes({ permission, scopeType, field });
						expect(result.kind).not.toBe("invalid");
						kinds.add(result.kind);
						for (const resource of taskResources) {
							const request =
								field === undefined ? { permission, resource } : { permission, resource, field };
							if (!bound.check(request).allowed) continue;
							allowedChecks++;
							if (!keeps(result, resource))
								throw new Error(
									`seed ${seed}: ${permission} ${field} ${scopeType} dropped ${resource.ref.id}`,
								);
						}
					}
				}
			}
			for (const scopeType of ["project", "org"] as const) {
				const result = bound.allowedScopes({ permission: "project:read", scopeType });
				for (const id of Object.keys(projects)) {
					const resource = treeProject(id);
					if (!bound.check({ permission: "project:read", resource }).allowed) continue;
					allowedChecks++;
					if (!keeps(result, resource))
						throw new Error(`seed ${seed}: project:read ${scopeType} dropped ${id}`);
				}
			}
		}
		expect(allowedChecks).toBeGreaterThan(1000);
		expect([...kinds].sort()).toEqual(["broad", "none", "scoped"]);
		// Every assignment count from one to six is generated, and most seeds merge several.
		expect([...assignmentCounts].sort()).toEqual([1, 2, 3, 4, 5, 6]);
		expect(multiAssignmentSeeds).toBeGreaterThan(200);
	});

	test("every resource check allows is kept, across recursive folders", () => {
		const authorizer = createAuthorizer(folders);
		const roles = Object.keys(folders.roles);
		const ids: Record<string, string[]> = {
			workspace: ["w1"],
			folder: Object.keys(folderParents),
			doc: Object.keys(docs),
		};
		let allowedChecks = 0;
		let nested = 0;
		for (let seed = 1; seed <= 400; seed++) {
			const rng = random(seed * 7919);
			const assignments: RoleAssignment[] = [];
			for (let index = rng.int(5); index >= 0; index--) {
				const role = rng.pick(roles);
				const scope = folders.roles[role as keyof typeof folders.roles].scope;
				assignments.push(
					assign(
						role,
						scope,
						rng.pick(ids[scope] as string[]),
						rng.chance(0.6) ? "descendants" : "self",
					),
				);
			}
			const bound = authorizer.bind({
				subject: user,
				assignments: assignments as RoleAssignment<keyof typeof folders.roles>[],
			});
			const docResources = Object.keys(docs).map((id) =>
				folderDoc(id, { status: rng.pick(["open", "closed"]) }),
			);
			for (const scopeType of ["doc", "folder", "workspace"] as const) {
				const result = bound.allowedScopes({ permission: "doc:read", scopeType });
				if (result.kind === "broad" && result.includesDescendants) nested++;
				for (const resource of docResources) {
					if (!bound.check({ permission: "doc:read", resource }).allowed) continue;
					allowedChecks++;
					if (!keeps(result, resource))
						throw new Error(`seed ${seed}: doc:read ${scopeType} dropped ${resource.ref.id}`);
				}
			}
			for (const scopeType of ["folder", "workspace"] as const) {
				const result = bound.allowedScopes({ permission: "folder:read", scopeType });
				for (const id of Object.keys(folderParents)) {
					const resource = folderResource(id);
					if (!bound.check({ permission: "folder:read", resource }).allowed) continue;
					allowedChecks++;
					if (!keeps(result, resource))
						throw new Error(`seed ${seed}: folder:read ${scopeType} dropped ${id}`);
				}
			}
		}
		expect(allowedChecks).toBeGreaterThan(500);
		expect(nested).toBeGreaterThan(0);
	});
});

describe("allowedScopes tiers", () => {
	const authorizer = createAuthorizer(tree);
	const bind = (assignments: RoleAssignment[], extra: Partial<BindInput> = {}) =>
		authorizer.bind({
			subject: user,
			...extra,
			assignments: assignments as RoleAssignment<keyof typeof tree.roles>[],
		});

	test("the same inherited rule held at two scopes contributes both", () => {
		const bound = bind([
			assign("projectEditor", "project", "p2", "descendants"),
			assign("projectEditor", "project", "p1", "descendants"),
		]);
		// The editor inherits the reader's field-restricted read.
		const result = bound.allowedScopes({
			permission: "task:read",
			scopeType: "project",
			field: "title",
		});
		expect(result).toEqual({ kind: "scoped", scopeType: "project", scopeIds: ["p1", "p2"] });
		expect(Object.isFrozen(result)).toBe(true);
		if (result.kind !== "scoped") throw new Error(`expected a scoped result, got ${result.kind}`);
		expect(Object.isFrozen(result.scopeIds)).toBe(true);
	});

	test("group principal assignments count, and other subjects' do not", () => {
		const bound = bind(
			[
				assign("projectReader", "project", "p3", "descendants", team),
				assign("projectReader", "project", "p2", "descendants", { type: "user", id: "u2" }),
			],
			{ principals: [team] },
		);
		expect(
			bound.allowedScopes({ permission: "task:read", scopeType: "project", field: "title" }),
		).toEqual({
			kind: "scoped",
			scopeType: "project",
			scopeIds: ["p3"],
		});
	});

	test("ancestor, target, and descendant grants are sorted into their tiers", () => {
		const bound = bind([
			assign("taskReader", "task", "t4", "self"),
			assign("taskReader", "task", "t1", "self"),
			assign("taskReader", "task", "t1", "descendants"),
			assign("orgReader", "org", "o2", "descendants"),
			assign("orgReader", "org", "o1", "descendants"),
			assign("projectReader", "project", "p1", "descendants"),
		]);
		const result = bound.allowedScopes({
			permission: "task:read",
			scopeType: "project",
			field: "title",
		});
		expect(result).toEqual({
			kind: "broad",
			scopeType: "project",
			scopeIds: ["p1"],
			includesDescendants: false,
			ancestorScopes: [
				{ type: "org", id: "o1" },
				{ type: "org", id: "o2" },
			],
			descendantScopes: [
				{ resource: { type: "task", id: "t1" }, appliesTo: "descendants" },
				{ resource: { type: "task", id: "t4" }, appliesTo: "self" },
			],
		});
		if (result.kind !== "broad") throw new Error(`expected a broad result, got ${result.kind}`);
		expect(Object.isFrozen(result.ancestorScopes[0])).toBe(true);
		const atTask = bound.allowedScopes({ permission: "task:read", scopeType: "task" });
		expect(atTask).toMatchObject({ kind: "broad", scopeIds: ["t1", "t4"] });
	});

	test("an assignment above the requested type that covers only itself never applies", () => {
		const bound = bind([assign("orgReader", "org", "o1", "self")]);
		expect(bound.allowedScopes({ permission: "task:read", scopeType: "org" })).toEqual({
			kind: "none",
		});
	});

	test("a deny held at the same resource prunes only what it covers", () => {
		const withContext = (context?: Record<string, unknown>) =>
			bind(
				[
					assign("projectReader", "project", "p1", "descendants"),
					assign("projectBlocked", "project", "p1", "descendants"),
				],
				context === undefined ? {} : { context },
			).allowedScopes({ permission: "task:read", scopeType: "project", field: "title" });
		expect(withContext({ blocked: false })).toEqual({
			kind: "scoped",
			scopeType: "project",
			scopeIds: ["p1"],
		});
		expect(withContext({ blocked: true })).toEqual({ kind: "none" });
		// An unknown deny condition matches at check time, so it prunes here too.
		expect(withContext()).toEqual({ kind: "none" });
		// A deny elsewhere in the chain is left to `check`.
		const elsewhere = bind([
			assign("projectReader", "project", "p1", "descendants"),
			assign("orgDenier", "org", "o1", "descendants"),
		]);
		expect(
			elsewhere.allowedScopes({ permission: "task:read", scopeType: "project", field: "title" }),
		).toEqual(expect.objectContaining({ kind: "scoped", scopeIds: ["p1"] }));
	});

	test("a self deny never prunes a descendants grant at the same resource", () => {
		const recursive = createAuthorizer(folders).bind({
			subject: user,
			assignments: [
				assign("folderReader", "folder", "f1", "descendants"),
				assign("folderDenier", "folder", "f1", "self"),
				assign("folderReader", "folder", "f4", "self"),
				assign("folderDenier", "folder", "f4", "self"),
			] as RoleAssignment<keyof typeof folders.roles>[],
		});
		expect(recursive.allowedScopes({ permission: "doc:read", scopeType: "folder" })).toEqual({
			kind: "broad",
			scopeType: "folder",
			scopeIds: ["f1"],
			includesDescendants: true,
			ancestorScopes: [],
			descendantScopes: [],
		});
	});

	test("a pruned descendants grant leaves a surviving self grant scoped", () => {
		const recursive = createAuthorizer(folders).bind({
			subject: user,
			assignments: [
				assign("folderReader", "folder", "f1", "descendants"),
				assign("folderDenier", "folder", "f1", "descendants"),
				assign("folderReader", "folder", "f2", "self"),
			] as RoleAssignment<keyof typeof folders.roles>[],
		});
		expect(recursive.allowedScopes({ permission: "folder:read", scopeType: "folder" })).toEqual({
			kind: "scoped",
			scopeType: "folder",
			scopeIds: ["f2"],
		});
		const bound = createAuthorizer(folders).bind({
			subject: user,
			assignments: [
				assign("docReader", "doc", "d1", "self"),
				assign("docReader", "doc", "d1", "descendants"),
				assign("docReader", "doc", "d2", "self"),
				assign("docDenier", "doc", "d2", "self"),
			] as RoleAssignment<keyof typeof folders.roles>[],
		});
		expect(bound.allowedScopes({ permission: "doc:read", scopeType: "folder" })).toMatchObject({
			kind: "broad",
			includesDescendants: false,
			descendantScopes: [{ resource: { type: "doc", id: "d1" }, appliesTo: "descendants" }],
		});
	});

	test("conditions on subject, context, and resource type are decided; other resource facts are not", () => {
		const silver = authorizer.bind({
			subject: { ...user, attributes: { tier: "silver" } },
			assignments: [
				assign("orgGold", "org", "o1", "descendants"),
				assign("taskTyped", "task", "t2", "self"),
				assign("projectOpen", "project", "p2", "descendants"),
				assign("projectOwnerDeny", "project", "p2", "descendants"),
			] as RoleAssignment<keyof typeof tree.roles>[],
		});
		expect(silver.allowedScopes({ permission: "task:update", scopeType: "project" })).toEqual({
			kind: "broad",
			scopeType: "project",
			scopeIds: [],
			includesDescendants: false,
			ancestorScopes: [],
			descendantScopes: [{ resource: { type: "task", id: "t2" }, appliesTo: "self" }],
		});
		// The owner deny reads `resource.owner` through its operand, so it never prunes.
		expect(silver.allowedScopes({ permission: "task:read", scopeType: "project" })).toEqual({
			kind: "scoped",
			scopeType: "project",
			scopeIds: ["p2"],
		});
		const goldSubject = authorizer.bind({
			subject: { ...user, attributes: { tier: "gold" } },
			context: { blocked: false },
			assignments: [assign("orgGold", "org", "o1", "descendants")] as RoleAssignment<
				keyof typeof tree.roles
			>[],
		});
		expect(goldSubject.allowedScopes({ permission: "task:update", scopeType: "org" })).toEqual({
			kind: "scoped",
			scopeType: "org",
			scopeIds: ["o1"],
		});
		expect(
			goldSubject.allowedScopes({ permission: "project:read", scopeType: "project" }),
		).toMatchObject({ kind: "broad", ancestorScopes: [{ type: "org", id: "o1" }] });
	});

	test("field-restricted allows and overlapping field denies follow `check`", () => {
		const bound = bind([
			assign("projectReader", "project", "p1", "descendants"),
			assign("projectFieldDeny", "project", "p2", "descendants"),
		]);
		const at = (field?: string) =>
			bound.allowedScopes({ permission: "task:read", scopeType: "project", field });
		expect(at("title")).toMatchObject({ scopeIds: ["p1", "p2"] });
		expect(at("meta.a.b")).toMatchObject({ scopeIds: ["p1", "p2"] });
		expect(at("other")).toMatchObject({ scopeIds: ["p2"] });
		expect(at("secret")).toEqual({ kind: "none" });
		// A resource-wide request overlaps the field deny, and the reader grants only fields.
		expect(at()).toEqual({ kind: "none" });
	});

	test("one-shot and top-level calls agree with a binding", () => {
		const request = {
			subject: user,
			assignments: [assign("projectReader", "project", "p1", "descendants")] as RoleAssignment<
				keyof typeof tree.roles
			>[],
			permission: "task:read" as const,
			scopeType: "project" as const,
			field: "title",
		};
		const expected: AllowedScopesResult = {
			kind: "scoped",
			scopeType: "project",
			scopeIds: ["p1"],
		};
		expect(authorizer.allowedScopes(request)).toEqual(expected);
		expect(allowedScopes(tree, request)).toEqual(expected);
		expect(allowedScopes(tree, { ...request, field: undefined })).toEqual({ kind: "none" });
	});
});

describe("allowedScopes validation", () => {
	const authorizer = createAuthorizer(tree);
	const valid = [assign("projectReader", "project", "p1", "descendants")] as RoleAssignment<
		keyof typeof tree.roles
	>[];
	const bound = authorizer.bind({ subject: user, assignments: valid });
	const ask = (request: unknown) => bound.allowedScopes(request as never);
	const malformed: AllowedScopesResult = {
		kind: "invalid",
		code: "INVALID_REQUEST",
		reason: "The authorization request is malformed.",
	};

	test("a malformed request envelope is INVALID_REQUEST", () => {
		expect(ask(null)).toEqual(malformed);
		expect(ask({ permission: "task:read", scopeType: "project", resource: {} })).toEqual(malformed);
		expect(ask({ permission: "task:*", scopeType: "project" })).toEqual(malformed);
		expect(ask({ permission: "task:read", scopeType: "project", field: "a..b" })).toEqual(
			malformed,
		);
		expect(
			ask(
				Object.defineProperty({ scopeType: "project" }, "permission", {
					enumerable: true,
					get: () => "task:read",
				}),
			),
		).toEqual(malformed);
	});

	test("an undeclared permission or an off-chain scope type is INVALID_REQUEST", () => {
		expect(ask({ permission: "task:delete", scopeType: "project" })).toEqual({
			kind: "invalid",
			code: "INVALID_REQUEST",
			reason: "The requested permission is not declared by this policy.",
		});
		const offChain: AllowedScopesResult = {
			kind: "invalid",
			code: "INVALID_REQUEST",
			reason: "The scope type is not the permission's resource type or one of its ancestors.",
		};
		for (const scopeType of [undefined, 7, "", "folder", "__proto__", "constructor"])
			expect(ask({ permission: "task:read", scopeType })).toEqual(offChain);
		expect(ask({ permission: "project:read", scopeType: "task" })).toEqual(offChain);
	});

	test("binding failures surface their own codes", () => {
		const scopes = { permission: "task:read", scopeType: "project" } as const;
		expect(
			authorizer
				.bind({ subject: { type: "user" } as never, assignments: [] })
				.allowedScopes(scopes),
		).toMatchObject({ kind: "invalid", code: "INVALID_SUBJECT" });
		expect(
			authorizer.bind({ subject: user, assignments: [{}] as never }).allowedScopes(scopes),
		).toMatchObject({ kind: "invalid", code: "INVALID_ASSIGNMENT" });
		expect(
			authorizer.bind({ subject: user, assignments: [], extra: 1 } as never).allowedScopes(scopes),
		).toEqual({
			kind: "invalid",
			code: "INVALID_REQUEST",
			reason: "The authorization binding is malformed.",
		});
		expect(
			authorizer
				.bind({
					subject: user,
					assignments: [assign("orgReader", "project", "p1", "self")],
				} as never)
				.allowedScopes(scopes),
		).toMatchObject({ kind: "invalid", code: "INVALID_ASSIGNMENT" });
	});

	test("a malformed request is reported before an unknown role", () => {
		const unknownRole = authorizer.bind({
			subject: user,
			assignments: [assign("ghost", "project", "p1", "self")] as never,
		});
		expect(
			unknownRole.allowedScopes({ permission: "task:read", scopeType: "folder" as never }),
		).toMatchObject({
			code: "INVALID_REQUEST",
		});
		expect(unknownRole.allowedScopes({ permission: "task:read", scopeType: "project" })).toEqual({
			kind: "invalid",
			code: "UNKNOWN_ROLE",
			reason: "An assignment names an unknown role (assignment 0).",
		});
	});

	test("an inherited Object.prototype.kind cannot bypass assignment checks or rule evaluation", () => {
		const unknownRole = authorizer.bind({
			subject: user,
			assignments: [assign("ghost", "project", "p1", "self")] as never,
		});
		const original = Object.getOwnPropertyDescriptor(Object.prototype, "kind");
		try {
			for (const kind of ["none", "scoped", "broad", "invalid"]) {
				Object.defineProperty(Object.prototype, "kind", {
					configurable: true,
					writable: true,
					value: kind,
				});
				expect(
					unknownRole.allowedScopes({ permission: "task:read", scopeType: "project" }),
				).toEqual({
					kind: "invalid",
					code: "UNKNOWN_ROLE",
					reason: "An assignment names an unknown role (assignment 0).",
				});
				const result = bound.allowedScopes({
					permission: "task:read",
					scopeType: "project",
					field: "title",
				});
				expect(Object.hasOwn(result, "kind")).toBe(true);
				expect(result).toEqual({ kind: "scoped", scopeType: "project", scopeIds: ["p1"] });
				expect(Object.isFrozen(result)).toBe(true);
				if (result.kind !== "scoped")
					throw new Error(`expected a scoped result, got ${result.kind}`);
				expect(Object.isFrozen(result.scopeIds)).toBe(true);
			}
		} finally {
			if (original) Object.defineProperty(Object.prototype, "kind", original);
			else Reflect.deleteProperty(Object.prototype, "kind");
		}
		expect(Object.hasOwn(Object.prototype, "kind")).toBe(false);
	});

	test("one-shot requests accept binding keys and nothing else", () => {
		const base = {
			subject: user,
			assignments: valid,
			permission: "task:read",
			scopeType: "project",
			field: "title",
		};
		expect(authorizer.allowedScopes(base as never)).toMatchObject({ kind: "scoped" });
		expect(authorizer.allowedScopes({ ...base, resource: {} } as never)).toMatchObject({
			code: "INVALID_REQUEST",
		});
		expect(authorizer.allowedScopes(null as never)).toMatchObject({ code: "INVALID_REQUEST" });
		const hostile = new Proxy(
			{},
			{
				ownKeys: () => {
					throw new Error("trap");
				},
			},
		);
		expect(authorizer.allowedScopes(hostile as never)).toMatchObject({ code: "INVALID_REQUEST" });
	});

	test("an invalid policy throws PolicyError from the top-level helper", () => {
		expect(() =>
			allowedScopes(
				{ resources: {}, roles: { r: { scope: "x", rules: [] } } } as never,
				{
					subject: user,
					assignments: [],
					permission: "x:y",
					scopeType: "x",
				} as never,
			),
		).toThrow(PolicyError);
	});
});

describe("allowedScopes faults and telemetry", () => {
	const policy = definePolicy({
		resources: { project: { actions: ["read"] }, task: { parent: "project", actions: ["read"] } },
		roles: {
			reader: { scope: "project", rules: [{ effect: "allow", permission: "task:read" }] },
		},
	});
	const binding = {
		subject: user,
		assignments: [assign("reader", "project", "p1", "descendants")] as RoleAssignment<"reader">[],
	};
	const scopes = { permission: "task:read", scopeType: "project" } as const;
	const scoped: AllowedScopesResult = { kind: "scoped", scopeType: "project", scopeIds: ["p1"] };
	const malformed: AllowedScopesResult = {
		kind: "invalid",
		code: "INVALID_REQUEST",
		reason: "The authorization request is malformed.",
	};

	test("a fault while settling assignment validity fails closed, is reported once, and is not remembered", () => {
		const compiled = compilePolicy(policy);
		const fault = new Error("role lookup regression");
		let failNext = true;
		const flaky = {
			policy: compiled.policy,
			roles: {
				has: (role: string) => {
					if (failNext) {
						failNext = false;
						throw fault;
					}
					return compiled.roles.has(role);
				},
				get: (role: string) => compiled.roles.get(role),
			},
		} as unknown as CompiledPolicy;
		const reported: unknown[] = [];
		const contexts: unknown[] = [];
		const observed: unknown[] = [];
		const observe: DecisionObserver = (...args) => observed.push(args);
		const authorization = createCompiledAuthorizer(
			flaky,
			(error, context) => {
				reported.push(error);
				contexts.push(context);
			},
			observe,
		).bind(binding);

		expect(authorization.allowedScopes(scopes)).toEqual(malformed);
		expect(reported).toEqual([fault]);
		expect(contexts).toEqual([{ permission: "task:read" }]);
		expect(observed).toEqual([]);
		expect(authorization.allowedScopes(scopes)).toEqual(scoped);
		expect(reported).toEqual([fault]);
		expect(observed).toEqual([]);
	});

	test("a fault during rule analysis fails closed, and a throwing reporter cannot escape", () => {
		const compiled = compilePolicy(policy);
		const faulty = {
			policy: compiled.policy,
			roles: {
				has: () => true,
				get: () => {
					throw new Error("rule lookup regression");
				},
			},
		} as unknown as CompiledPolicy;
		const throwing = createCompiledAuthorizer(faulty, () => {
			throw new Error("reporter");
		});
		expect(throwing.bind(binding).allowedScopes(scopes)).toEqual(malformed);
		expect(throwing.allowedScopes({ ...binding, ...scopes })).toEqual(malformed);
		expect(createCompiledAuthorizer(faulty).bind(binding).allowedScopes(scopes)).toEqual(malformed);
	});

	test("decision telemetry never sees a pre-filter", () => {
		const events: DecisionEvent[] = [];
		const authorizer = createAuthorizer(policy, {
			decisionTelemetry: { tenant: "acme", sink: { append: (event) => void events.push(event) } },
		});
		expect(authorizer.bind(binding).allowedScopes(scopes)).toEqual(scoped);
		expect(authorizer.allowedScopes({ ...binding, ...scopes })).toEqual(scoped);
		expect(
			authorizer.bind(binding).allowedScopes({ ...scopes, scopeType: "x" } as never),
		).toMatchObject({
			kind: "invalid",
		});
		expect(events).toEqual([]);
		authorizer.bind(binding).check({
			permission: "task:read",
			resource: trustedResource({ type: "task", id: "t1" }, [{ type: "project", id: "p1" }]),
		});
		expect(events).toHaveLength(1);
	});

	test("middleware authorizations offer allowedScopes, with or without telemetry", async () => {
		const plain = createAuthorizationLoader(
			{ policy, getBinding: () => binding },
			"middleware.hono",
		);
		expect((await plain({}))?.allowedScopes(scopes)).toEqual(scoped);
		const events: DecisionEvent[] = [];
		const observed = createAuthorizationLoader(
			{
				policy,
				getBinding: () => binding,
				decisionTelemetry: { tenant: "acme", sink: { append: (event) => void events.push(event) } },
			},
			"middleware.express",
		);
		expect((await observed({}))?.allowedScopes(scopes)).toEqual(scoped);
		expect(events).toEqual([]);
	});
});
