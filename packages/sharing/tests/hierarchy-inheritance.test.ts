import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
	type ActorAuthorityEvidence,
	classifyInventoryRow,
	delegableScopeProof,
	hierarchyTypeGraph,
	isInheritingScope,
	moveProof,
	projectInheritedAssignments,
	reachingPermissions,
	typeCanLieStrictlyBelow,
} from "../src/internal/transaction-runtime.js";

const policy = definePolicy({
	version: "1",
	resources: {
		admin: { actions: ["root_create"] },
		folder: { actions: ["read", "share", "move"], recursive: true },
		document: { parent: "folder", actions: ["read", "update"] },
		note: { parent: "folder", actions: ["read"] },
	},
	roles: {
		viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		editor: {
			scope: "folder",
			inherits: ["viewer"],
			rules: [{ effect: "allow", permission: "document:update" }],
		},
		manager: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
				{ effect: "allow", permission: "note:read" },
			],
		},
		conditional_editor: {
			scope: "folder",
			rules: [
				{
					effect: "allow",
					permission: "document:update",
					where: { fact: "subject.id", operator: "equals", value: "recipient" },
				},
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "folder:read" },
			],
		},
		blocked: {
			scope: "folder",
			rules: [
				{
					effect: "deny",
					permission: "document:update",
					where: { fact: "subject.id", operator: "equals", value: "x" },
				},
			],
		},
		sharer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:share" }] },
		doc_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "deny", permission: "document:update" },
			],
		},
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		note_owner: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
	},
});
const graph = hierarchyTypeGraph(policy.resources);
const inheriting = new Set(["folder", "document"]);
const f = (id: string) => ({ type: "folder", id });
const actor = { type: "user", id: "actor" };
const team = { type: "team", id: "t" };
const ownershipRoleOf = (type: string) =>
	({ folder: "folder_owner", document: "doc_owner", note: "note_owner" })[type];

function evidence(partial: Partial<ActorAuthorityEvidence>): ActorAuthorityEvidence {
	return {
		principals: [actor, team],
		identityAssignments: [],
		memberships: [],
		ownedTypes: [],
		complete: true,
		...partial,
	};
}

describe("type relations", () => {
	test("strictly-below and inheriting scopes", () => {
		expect(typeCanLieStrictlyBelow(graph, "document", "folder")).toBe(true);
		expect(typeCanLieStrictlyBelow(graph, "folder", "folder")).toBe(true);
		expect(typeCanLieStrictlyBelow(graph, "document", "document")).toBe(false);
		expect(typeCanLieStrictlyBelow(graph, "folder", "document")).toBe(false);
		expect(isInheritingScope(graph, inheriting, "folder")).toBe(true);
		expect(isInheritingScope(graph, inheriting, "document")).toBe(false);
		expect(isInheritingScope(graph, new Set(["document"]), "folder")).toBe(true);
		expect(isInheritingScope(graph, new Set(["note"]), "document")).toBe(false);
	});

	test("reaching permissions expand wildcards and keep only inheriting types below the scope", () => {
		expect(reachingPermissions(policy, graph, inheriting, "editor", "folder")).toEqual([
			"document:read",
			"document:update",
			"folder:read",
		]);
		expect(reachingPermissions(policy, graph, inheriting, "manager", "folder")).toEqual([
			"document:read",
			"document:update",
			"folder:move",
			"folder:read",
			"folder:share",
		]);
		// note does not inherit: note:read never reaches.
		expect(reachingPermissions(policy, graph, new Set(["document"]), "manager", "folder")).toEqual([
			"document:read",
			"document:update",
		]);
		expect(reachingPermissions(policy, graph, inheriting, "missing", "folder")).toBeUndefined();
	});
});

describe("inherited projection (IN-1..IN-5) decided by real Core", () => {
	const configurations = (type: string) =>
		type === "folder"
			? {
					memberRoles: { viewer: "viewer", editor: "editor", blocked: "blocked" },
					ownershipRole: "folder_owner",
				}
			: type === "document"
				? { memberRoles: { blocked: "blocked" }, ownershipRole: "doc_owner" }
				: undefined;
	const chain = [{ type: "document", id: "d" }, f("child"), f("root")];
	const document = trustedResource({ type: "document", id: "d" }, [f("child"), f("root")], {});
	const check = (assignments: readonly unknown[], permission: string, subject = actor) =>
		createAuthorizer(policy)
			.bind({ subject, principals: [team], assignments: assignments as never })
			.check({ permission: permission as never, resource: document });

	test("inventory: only a proven tombstone is clear; an undecodable or unknown label is unavailable", () => {
		const input = {
			policy,
			graph,
			inheritingTypes: inheriting,
			scopeType: "folder",
			role: "custom:gone",
		};
		const known = configurations("folder");
		if (!known) throw new Error("folder configuration");
		expect(
			classifyInventoryRow({
				...input,
				configuration: {
					...known,
					unavailableRoles: new Set(["custom:gone"]),
					retiredRoles: new Set(["custom:gone"]),
				},
			}),
		).toBe("clear");
		// Unavailable but not retired (an undecodable live record): never certified as clear.
		expect(
			classifyInventoryRow({
				...input,
				configuration: { ...known, unavailableRoles: new Set(["custom:gone"]) },
			}),
		).toBe("unavailable");
		expect(classifyInventoryRow({ ...input, configuration: known })).toBe("unavailable");
	});

	test("a retired custom role on the chain grants nothing; the actor's own applicable row is retired_role", () => {
		const retiring = (type: string) => {
			const base = configurations(type);
			return base ? { ...base, unavailableRoles: new Set(["custom:gone"]) } : undefined;
		};
		const project = (subject: { readonly type: string; readonly id: string }) =>
			projectInheritedAssignments({
				chain,
				inheritingTypes: inheriting,
				configurations: retiring,
				principals: [actor],
				subject: actor,
				identityAssignments: [],
				owner: undefined,
				memberships: [
					{ scope: f("root"), subject, role: "custom:gone" },
					{ scope: f("child"), subject: actor, role: "viewer" },
				],
				now: 1_000,
			});
		// Another subject's retired row is valid evidence that grants nothing.
		const others = project({ type: "user", id: "other" });
		expect(others.status).toBe("ok");
		if (others.status === "ok")
			expect(check(others.assignments, "document:read").allowed).toBe(true);
		// The actor's own applicable retired row: the flat path's closed denial, never `unknown_role`.
		expect(project(actor)).toEqual({ status: "unavailable", reason: "retired_role" });
		// Without the retirement the label is unknown evidence, as before.
		expect(
			projectInheritedAssignments({
				chain,
				inheritingTypes: inheriting,
				configurations,
				principals: [actor],
				subject: actor,
				identityAssignments: [],
				owner: undefined,
				memberships: [{ scope: f("root"), subject: actor, role: "custom:gone" }],
				now: 1_000,
			}),
		).toEqual({ status: "unavailable", reason: "unknown_role" });
	});

	test("ancestor memberships become descendants grants with their stored scope; ownership stays self", () => {
		const projected = projectInheritedAssignments({
			chain,
			inheritingTypes: inheriting,
			configurations,
			principals: [actor, team],
			subject: actor,
			identityAssignments: [],
			owner: actor,
			memberships: [
				{ scope: f("root"), subject: team, role: "editor" },
				{ scope: f("child"), subject: { type: "user", id: "other" }, role: "editor" },
			],
			now: 1_000,
		});
		expect(projected.status).toBe("ok");
		if (projected.status !== "ok") return;
		expect(projected.assignments).toEqual([
			{
				subject: actor,
				role: "doc_owner",
				scope: { resource: { type: "document", id: "d" }, appliesTo: "self" },
			},
			{ subject: team, role: "editor", scope: { resource: f("root"), appliesTo: "descendants" } },
		]);
		// The owner's own deny still wins over the inherited allow (Q5): ownership is no bypass.
		expect(check(projected.assignments, "document:update").code).toBe("EXPLICIT_DENY");
		// For a non-owner the inherited grant decides, attributed to the contributing group.
		const nonOwner = projectInheritedAssignments({
			chain,
			inheritingTypes: inheriting,
			configurations,
			principals: [actor, team],
			subject: actor,
			identityAssignments: [],
			owner: { type: "user", id: "someone-else" },
			memberships: [{ scope: f("root"), subject: team, role: "editor" }],
			now: 1_000,
		});
		if (nonOwner.status !== "ok") throw new Error("projection");
		const decision = check(nonOwner.assignments, "document:update");
		expect(decision.allowed).toBe(true);
		expect(decision.matched?.via).toEqual(team);
	});

	test("without the type's opt-in, ancestor memberships are not read (IN-1, Q14 flat input)", () => {
		const projected = projectInheritedAssignments({
			chain,
			inheritingTypes: new Set(["folder"]),
			configurations,
			principals: [actor],
			subject: actor,
			identityAssignments: [],
			owner: undefined,
			memberships: [{ scope: f("root"), subject: actor, role: "editor" }],
			now: 1_000,
		});
		expect(projected).toEqual({ status: "ok", assignments: [] });
	});

	test("one instant: expired ancestor rows are absent; an unusable expiry or unknown label is unavailable", () => {
		const base = {
			chain,
			inheritingTypes: inheriting,
			configurations,
			principals: [actor],
			subject: actor,
			identityAssignments: [],
			owner: undefined,
		};
		expect(
			projectInheritedAssignments({
				...base,
				memberships: [
					{ scope: f("root"), subject: actor, role: "blocked", expiresAt: new Date(1_000) },
				],
				now: 1_000,
			}),
		).toEqual({ status: "ok", assignments: [] });
		expect(
			projectInheritedAssignments({
				...base,
				memberships: [
					{ scope: f("root"), subject: actor, role: "editor", expiresAt: new Date(Number.NaN) },
				],
				now: 1_000,
			}),
		).toEqual({ status: "unavailable", reason: "invalid_expiry" });
		expect(
			projectInheritedAssignments({
				...base,
				memberships: [{ scope: f("root"), subject: actor, role: "custom:gone" }],
				now: 1_000,
			}),
		).toEqual({ status: "unavailable", reason: "unknown_role" });
		expect(
			projectInheritedAssignments({
				...base,
				memberships: [{ scope: f("elsewhere"), subject: actor, role: "editor" }],
				now: 1_000,
			}),
		).toEqual({ status: "unavailable", reason: "incomplete_chain" });
	});

	test("EX-3: a malformed expiry on a non-applicable returned row still fails the whole projection", () => {
		const base = {
			chain,
			configurations,
			principals: [actor],
			subject: actor,
			identityAssignments: [],
			owner: undefined,
			now: 1_000,
		};
		// Another subject's row, and an ancestor row of a non-inheriting target: neither applies,
		// yet both were returned by the read, so their expiry must still be a usable instant.
		expect(
			projectInheritedAssignments({
				...base,
				inheritingTypes: inheriting,
				memberships: [
					{
						scope: f("root"),
						subject: { type: "user", id: "other" },
						role: "editor",
						expiresAt: new Date(Number.NaN),
					},
				],
			}),
		).toEqual({ status: "unavailable", reason: "invalid_expiry" });
		expect(
			projectInheritedAssignments({
				...base,
				inheritingTypes: new Set(["folder"]),
				memberships: [
					{ scope: f("root"), subject: actor, role: "editor", expiresAt: new Date(Number.NaN) },
				],
			}),
		).toEqual({ status: "unavailable", reason: "invalid_expiry" });
		// An extra row for a scope outside the chain is unavailable too, whoever it belongs to.
		expect(
			projectInheritedAssignments({
				...base,
				inheritingTypes: inheriting,
				memberships: [
					{ scope: f("elsewhere"), subject: { type: "user", id: "other" }, role: "editor" },
				],
			}),
		).toEqual({ status: "unavailable", reason: "incomplete_chain" });
	});

	test("more than 256 raw entries is unavailable, never truncated", () => {
		const identityAssignments = Array.from({ length: 256 }, (_, index) => ({
			subject: actor,
			role: "viewer",
			scope: { resource: f(`x${index}`), appliesTo: "self" as const },
		}));
		expect(
			projectInheritedAssignments({
				chain,
				inheritingTypes: inheriting,
				configurations,
				principals: [actor],
				subject: actor,
				identityAssignments,
				owner: undefined,
				memberships: [{ scope: f("root"), subject: actor, role: "viewer" }],
				now: 1_000,
			}),
		).toEqual({ status: "unavailable", reason: "assignment_cap" });
	});
});

describe("DS-2 delegable-scope proof counterexamples", () => {
	const chainOfF = [f("F"), f("root")];
	const prove = (roleName: string, partial: Partial<ActorAuthorityEvidence>) =>
		delegableScopeProof({
			policy,
			graph,
			inheritingTypes: inheriting,
			roleName,
			chainOfF,
			evidence: evidence(partial),
			ownershipRoleOf,
		});
	const member = (scope: { type: string; id: string }, policyRole: string) => ({
		scope,
		subject: actor,
		policyRole,
	});

	test("an unrestricted allow held at or above F passes", () => {
		expect(prove("editor", { memberships: [member(f("root"), "editor")] })).toBe("ok");
		expect(
			prove("editor", {
				identityAssignments: [
					{ subject: team, role: "editor", scope: { resource: f("F"), appliesTo: "descendants" } },
				],
			}),
		).toBe("ok");
	});

	test("ancestor holdings cover the exact reaching term and the target cannot support itself", () => {
		const proveTerm = (
			end: number,
			target: typeof actor,
			scope: ReturnType<typeof f>,
			currentRole?: string,
			sourceEnd = 2000,
		) =>
			delegableScopeProof({
				policy,
				graph,
				inheritingTypes: inheriting,
				roleName: "editor",
				chainOfF,
				evidence: evidence({ memberships: [{ ...member(scope, "editor"), expiresAt: sourceEnd }] }),
				ownershipRoleOf,
				term: {
					end,
					target,
					currentRole,
					currentEnd: currentRole ? Infinity : 0,
					principalEnd: () => Infinity,
				},
			});
		expect(proveTerm(2000, team, f("root"))).toBe("ok");
		expect(proveTerm(Number.NaN, team, f("root"))).toBe("unavailable");
		expect(proveTerm(2000, team, f("root"), undefined, Number.NaN)).toBe("unavailable");
		expect(proveTerm(2001, team, f("root"))).toBe("forbidden");
		expect(proveTerm(Infinity, team, f("root"), "editor")).toBe("ok");
		expect(proveTerm(2000, actor, f("F"))).toBe("forbidden");
	});
	test("a subject-relative conditional allow of the actor never covers (DC-1 counterexample)", () => {
		expect(prove("editor", { memberships: [member(f("root"), "conditional_editor")] })).toBe(
			"forbidden",
		);
	});

	test("an F-scoped self identity assignment cannot stand in for descendants", () => {
		expect(
			prove("editor", {
				identityAssignments: [
					{ subject: actor, role: "editor", scope: { resource: f("F"), appliesTo: "self" } },
				],
			}),
		).toBe("forbidden");
	});

	test("an owner without a grant from above is not exempt; ownership never satisfies step 2", () => {
		expect(prove("editor", { ownedTypes: ["folder"] })).toBe("forbidden");
	});

	test("an allow below F does not reach F's subtree", () => {
		expect(prove("editor", { memberships: [member(f("child-of-F"), "editor")] })).toBe("forbidden");
	});

	test("any actor deny for a reaching permission anywhere refuses, even one the granted role copies", () => {
		expect(
			prove("editor", {
				memberships: [member(f("root"), "editor"), member(f("unrelated"), "blocked")],
			}),
		).toBe("forbidden");
	});

	test("a child ownership-role deny refuses (ownership does not inherit, its deny still applies)", () => {
		expect(
			prove("editor", { memberships: [member(f("root"), "editor")], ownedTypes: ["document"] }),
		).toBe("forbidden");
	});

	test("256+1: over the 255-entry proof budget, or incomplete evidence, is unavailable", () => {
		const identityAssignments = Array.from({ length: 255 }, (_, index) => ({
			subject: actor,
			role: "viewer",
			scope: { resource: f(`x${index}`), appliesTo: "self" as const },
		}));
		expect(
			prove("editor", { identityAssignments, memberships: [member(f("root"), "editor")] }),
		).toBe("unavailable");
		expect(prove("editor", { memberships: [member(f("root"), "editor")], complete: false })).toBe(
			"unavailable",
		);
	});

	test("B1: step 2 uses PRE-state only; post-state memberships drive steps 3 and 4", () => {
		const post = (
			pre: Partial<ActorAuthorityEvidence>,
			postMemberships: ActorAuthorityEvidence["memberships"],
		) =>
			delegableScopeProof({
				policy,
				graph,
				inheritingTypes: inheriting,
				roleName: "editor",
				chainOfF,
				evidence: evidence(pre),
				ownershipRoleOf,
				postMemberships,
			});
		// A post-state allow at F can never prove the hand-out of that very row.
		expect(post({}, [member(f("F"), "editor")])).toBe("forbidden");
		// A genuine pre-state allow passes; a post-state deny (planned/live row) refuses at step 3.
		expect(
			post({ memberships: [member(f("root"), "editor")] }, [member(f("root"), "editor")]),
		).toBe("ok");
		expect(
			post({ memberships: [member(f("root"), "editor")] }, [
				member(f("root"), "editor"),
				member(f("F"), "blocked"),
			]),
		).toBe("forbidden");
		// A pre-state deny REPLACED in the actual post state no longer blocks step 3.
		expect(
			post({ memberships: [member(f("root"), "editor"), member(f("F"), "blocked")] }, [
				member(f("root"), "editor"),
				member(f("F"), "viewer"),
			]),
		).toBe("ok");
		// Step 4 counts the post state.
		const identityAssignments = Array.from({ length: 254 }, (_, index) => ({
			subject: actor,
			role: "viewer",
			scope: { resource: f(`x${index}`), appliesTo: "self" as const },
		}));
		expect(
			post({ identityAssignments, memberships: [member(f("root"), "editor")] }, [
				member(f("root"), "editor"),
				member(f("F"), "viewer"),
			]),
		).toBe("unavailable");
	});

	test("a role with only local permissions needs nothing from above", () => {
		expect(
			delegableScopeProof({
				policy,
				graph,
				inheritingTypes: new Set(["document"]),
				roleName: "sharer",
				chainOfF,
				evidence: evidence({}),
				ownershipRoleOf,
			}),
		).toBe("ok");
	});
});

describe("R6 §4 move proof counterexamples", () => {
	const moved = f("M");
	const prove = (
		partial: Partial<ActorAuthorityEvidence>,
		oldChain = [f("A"), f("root")],
		newChain = [f("B"), f("root")],
		inheritingTypes: ReadonlySet<string> = new Set(["folder", "document", "note"]),
	) =>
		moveProof({
			policy,
			graph,
			inheritingTypes,
			moved,
			oldChain,
			newChain,
			evidence: evidence(partial),
			ownershipRoleOf,
		});
	const manager = (scope: { type: string; id: string }) => ({
		subject: actor,
		role: "manager",
		scope: { resource: scope, appliesTo: "descendants" as const },
	});

	test("a delegated subtree move needs the subject's common allow and complete deny-free evidence for every delegate", () => {
		const input = {
			policy,
			graph,
			moved,
			oldChain: [f("a"), f("root")],
			newChain: [f("b"), f("root")],
			inheritingTypes: inheriting,
			ownershipRoleOf,
			evidence: evidence({ identityAssignments: [manager(f("root"))] }),
		};
		const delegateEvidence = [evidence({})];
		expect(moveProof({ ...input, delegateEvidence }).result).toBe("ok");
		expect(
			moveProof({ ...input, delegateEvidence: [input.evidence], evidence: evidence({}) }).result,
		).toBe("forbidden");
		expect(moveProof({ ...input, delegateEvidence, newChain: [f("other")] }).result).toBe(
			"forbidden",
		);
		for (const party of [
			evidence({ ownedTypes: ["document"] }),
			evidence({ memberships: [{ scope: f("elsewhere"), subject: actor, policyRole: "blocked" }] }),
		]) {
			expect(moveProof({ ...input, delegateEvidence: [...delegateEvidence, party] }).result).toBe(
				"forbidden",
			);
		}
		expect(moveProof({ ...input, delegateEvidence: [evidence({ complete: false })] }).result).toBe(
			"unavailable",
		);
	});

	test("an unrestricted allow of every permission at/below M at a common ancestor passes", () => {
		expect(prove({ identityAssignments: [manager(f("root"))] })).toEqual({
			result: "ok",
			requiresBootstrap: false,
		});
	});

	test("a proxy share action without read is not proof", () => {
		expect(
			prove({ memberships: [{ scope: f("root"), subject: actor, policyRole: "sharer" }] }).result,
		).toBe("forbidden");
	});

	test("an allow on only the old side is not an ancestor of both positions", () => {
		expect(prove({ identityAssignments: [manager(f("A"))] }).result).toBe("forbidden");
	});

	test("conditional actor-only allows never count", () => {
		expect(
			prove({
				identityAssignments: [
					manager(f("root")),
					{
						subject: actor,
						role: "conditional_editor",
						scope: { resource: f("root"), appliesTo: "descendants" },
					},
				],
			}).result,
		).toBe("ok");
		expect(
			prove({
				identityAssignments: [
					{
						subject: actor,
						role: "conditional_editor",
						scope: { resource: f("root"), appliesTo: "descendants" },
					},
				],
			}).result,
		).toBe("forbidden");
	});

	test("an actor-principal deny anywhere refuses (shedding or copying a deny cannot help)", () => {
		expect(
			prove({
				identityAssignments: [manager(f("root"))],
				memberships: [{ scope: f("far"), subject: team, policyRole: "blocked" }],
			}).result,
		).toBe("forbidden");
	});

	test("a descendant type that does not inherit: memberships do not count for its permissions", () => {
		// note:read must come from an identity descendants assignment; the membership cannot provide it.
		expect(
			prove(
				{ memberships: [{ scope: f("root"), subject: actor, policyRole: "manager" }] },
				[f("A"), f("root")],
				[f("B"), f("root")],
				new Set(["folder", "document"]),
			).result,
		).toBe("forbidden");
	});

	test("disjoint trees or a root move require the bootstrap authority too", () => {
		expect(prove({ identityAssignments: [manager(moved)] }, [f("A")], [])).toEqual({
			result: "ok",
			requiresBootstrap: true,
		});
		expect(prove({ identityAssignments: [manager(f("A"))] }, [f("A")], [f("Z")])).toEqual({
			result: "ok",
			requiresBootstrap: true,
		});
		expect(prove({ identityAssignments: [manager(f("Z"))] }, [f("A")], [f("Z")]).result).toBe(
			"forbidden",
		);
	});

	test("lifting an old-ancestor deny held by others is allowed only because the mover already held the allow", () => {
		// The mover's own binding allows everything at/below M from the common ancestor and carries no deny,
		// so anything newly allowed to others after leaving A's deny behind was already allow-able by the mover.
		expect(prove({ identityAssignments: [manager(f("root"))] }).result).toBe("ok");
		expect(
			prove({ identityAssignments: [manager(f("root"))], ownedTypes: ["document"] }).result,
		).toBe("forbidden");
	});

	test("incomplete or over-budget evidence is unavailable", () => {
		expect(prove({ identityAssignments: [manager(f("root"))], complete: false }).result).toBe(
			"unavailable",
		);
	});
});

describe("IN-7 inventory classification", () => {
	const configuration = {
		memberRoles: { viewer: "viewer", sharer: "sharer" },
		ownershipRole: "folder_owner",
	};
	test("a reaching allow on an inheriting scope blocks; local-only and non-inheriting scopes are clear", () => {
		const classify = (role: string, inheritingTypes: ReadonlySet<string>, scopeType = "folder") =>
			classifyInventoryRow({ policy, graph, inheritingTypes, configuration, scopeType, role });
		expect(classify("viewer", inheriting)).toBe("blocking");
		expect(classify("sharer", new Set(["document"]))).toBe("clear");
		expect(classify("sharer", inheriting)).toBe("blocking");
		expect(classify("viewer", inheriting, "document")).toBe("clear");
		expect(classify("custom:unknown", inheriting)).toBe("unavailable");
	});
});
