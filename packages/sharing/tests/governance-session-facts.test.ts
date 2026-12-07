import { expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	GOVERNANCE_FACT_REGISTRY_VERSION,
	GOVERNANCE_SESSION_FACT_REGISTRY,
	GOVERNANCE_SESSION_INDEPENDENT_WITNESS,
	classifyGovernanceFactPath,
	createGovernanceFactAuthority,
	governanceCommandFactProof,
	governanceSessionFactGate,
	governanceSessionFreeAttributes,
	sessionFactFree,
	type GovernanceFactAuthority,
	type GovernanceOperationTuple,
} from "../src/governance-session-facts.js";

const readTuple: GovernanceOperationTuple = { type: "project", action: "read" };

function fence(input: {
	readonly identity: "complete" | "incomplete" | "absent";
	readonly resource: "complete" | "incomplete" | "absent";
	readonly durableContext?: readonly string[];
	readonly resourceAttributes?: Readonly<Record<string, unknown>>;
	readonly tenantId?: string;
	readonly sharingRevision?: string;
}): GovernanceFactAuthority {
	const created = createGovernanceFactAuthority(input);
	if (created === "unavailable") throw new Error("fence");
	return created;
}

const absent = fence({ identity: "absent", resource: "absent" });
const fenced = fence({
	identity: "complete",
	resource: "complete",
	durableContext: ["tenant", "sharing"],
	resourceAttributes: { status: "active" },
	tenantId: "tenant-1",
	sharingRevision: "rev-1",
});

function structural(where: unknown): RolebookPolicy {
	return {
		resources: { project: { actions: ["read", "delete"] } },
		roles: {
			project_owner: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read", where }],
			},
		},
	} as unknown as RolebookPolicy;
}

function structuralRoles(roles: Record<string, unknown>): RolebookPolicy {
	return {
		resources: { project: { actions: ["read", "delete"] } },
		roles,
	} as unknown as RolebookPolicy;
}

function allowed(
	checked: RolebookPolicy,
	subjectId: string,
	attributes: Readonly<Record<string, unknown>>,
	context: {
		readonly tenant: { readonly id: string };
		readonly sharing: { readonly revision: string };
	},
): boolean {
	const bound = createAuthorizer(checked).bind({
		subject: { type: "user", id: subjectId },
		assignments: [
			{
				subject: { type: "user", id: subjectId },
				role: "project_owner",
				scope: {
					resource: { type: "project", id: "project-1" },
					appliesTo: "self",
				},
			},
		],
		context: {
			tenant: { id: context.tenant.id },
			sharing: { revision: context.sharing.revision },
		},
	} as never);
	const resource = trustedResource({ type: "project", id: "project-1" }, [], { ...attributes });
	return bound.check({ permission: "project:read", resource }).allowed;
}

function policy(roles: Record<string, unknown>): RolebookPolicy {
	return definePolicy({
		resources: { project: { actions: ["read", "delete"] } },
		roles,
	} as Parameters<typeof definePolicy>[0]);
}

function allow(where: unknown) {
	return policy({
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read", where }],
		},
	});
}

test("registry version is frozen into the witness and the factory", () => {
	expect(Object.isFrozen(GOVERNANCE_SESSION_FACT_REGISTRY)).toBe(true);
	expect(Object.isFrozen(GOVERNANCE_SESSION_INDEPENDENT_WITNESS)).toBe(true);
	expect(Object.isFrozen(GOVERNANCE_SESSION_FACT_REGISTRY.unsupportedPrefixes)).toBe(true);
	expect(GOVERNANCE_SESSION_FACT_REGISTRY.version).toBe(GOVERNANCE_FACT_REGISTRY_VERSION);
	expect(GOVERNANCE_SESSION_INDEPENDENT_WITNESS).toEqual({
		session: false,
		exists: false,
		registryVersion: GOVERNANCE_FACT_REGISTRY_VERSION,
	});
	expect([...GOVERNANCE_SESSION_FACT_REGISTRY.roots]).toEqual([
		"subject",
		"resource",
		"context",
		"session",
		"request",
	]);
	expect(
		createGovernanceFactAuthority({
			identity: "complete",
			resource: "complete",
			durableContext: ["caller"],
		}),
	).toBe("unavailable");
	expect(
		createGovernanceFactAuthority({
			identity: "complete",
			resource: "complete",
			durableContext: ["tenant", "tenant"],
		}),
	).toBe("unavailable");
	expect(
		createGovernanceFactAuthority({
			identity: "complete",
			resource: "complete",
			durableContext: ["tenant"],
		}),
	).toBe("unavailable");
	expect(
		createGovernanceFactAuthority({
			identity: "absent",
			resource: "absent",
			resourceAttributes: { status: "active" },
		}),
	).toBe("unavailable");
	const forged = {
		version: GOVERNANCE_FACT_REGISTRY_VERSION,
		identity: "complete" as const,
		resource: "complete" as const,
		durableContext: ["tenant", "sharing"],
		resourceAttributes: { status: "active" },
		context: {
			tenant: { id: "tenant-1" },
			sharing: { revision: "rev-1" },
		},
	};
	expect(
		sessionFactFree(
			policy({
				project_owner: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			}),
			[readTuple],
			forged,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			policy({
				project_owner: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			}),
			[],
			fenced,
		),
	).toBe("unavailable");
});

test("unconditional allow and deny stay available", () => {
	const open = policy({
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:read" }],
		},
	});
	expect(sessionFactFree(open, [readTuple], absent)).toBe("ok");
	expect(
		governanceSessionFactGate(open, ["project_owner", "project_blocked"], [readTuple], absent),
	).toBe("ok");
	expect(governanceSessionFactGate(open, ["missing_role"], [readTuple], absent)).toBe(
		"unavailable",
	);
	expect(
		governanceCommandFactProof({
			policy: open,
			authority: absent,
			managementPermission: "project:manage",
			boundRoles: ["project_owner"],
		}),
	).toBe("ok");
	expect(
		governanceCommandFactProof({
			policy: open,
			authority: absent,
			managementPermission: "project:*",
			boundRoles: ["project_owner"],
		}),
	).toBe("unavailable");
});

test("field limits still need an unconditional allow", () => {
	const limited = policy({
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read", fields: ["id"] }],
		},
	});
	expect(governanceSessionFactGate(limited, ["project_owner"], [readTuple], absent)).toBe(
		"unavailable",
	);
	expect(governanceSessionFactGate(limited, ["project_owner"], [readTuple], absent, [])).toBe("ok");
	expect(
		governanceSessionFactGate(
			limited,
			["project_owner"],
			[readTuple],
			absent,
			null as unknown as readonly string[],
		),
	).toBe("unavailable");
	const paired = policy({
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:read", fields: ["id"] },
			],
		},
	});
	expect(governanceSessionFactGate(paired, ["project_owner"], [readTuple], absent)).toBe("ok");
});

test("session paths fail in allow and deny under exists false, not, none and nested nodes", () => {
	expect(() => allow({ fact: "session.active", operator: "exists", value: false })).toThrow();
	expect(
		sessionFactFree(
			structural({ fact: "session.active", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "context.session.active", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	const denyBesideAllow = policy({
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{
					effect: "deny",
					permission: "project:read",
					where: { fact: "context.session.active", operator: "exists", value: false },
				},
			],
		},
	});
	expect(sessionFactFree(denyBesideAllow, [readTuple], fenced)).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ not: { fact: "context.session.active", operator: "exists", value: false } }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(() =>
		allow({ none: [{ fact: "request.actor", operator: "exists", value: false }] }),
	).toThrow();
	expect(
		sessionFactFree(
			structural({ none: [{ fact: "request.actor", operator: "exists", value: false }] }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ none: [{ fact: "context.session.actor", operator: "exists", value: false }] }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({
				all: [
					{ fact: "resource.status", operator: "equals", value: "active" },
					{
						any: [
							{
								not: {
									none: [{ fact: "context.session.active", operator: "exists", value: false }],
								},
							},
						],
					},
				],
			}),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
});

test("inherited closures and fact-reference operands are walked", () => {
	const inherited = policy({
		base: {
			scope: "project",
			rules: [
				{
					effect: "deny",
					permission: "project:read",
					where: { fact: "context.session.active", operator: "exists", value: false },
				},
			],
		},
		child: {
			scope: "project",
			inherits: ["base"],
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	});
	expect(sessionFactFree(inherited, [readTuple], fenced)).toBe("unavailable");
	const rawInherited = structuralRoles({
		base: {
			scope: "project",
			rules: [
				{
					effect: "deny",
					permission: "project:read",
					where: { fact: "session.active", operator: "exists", value: false },
				},
			],
		},
		child: {
			scope: "project",
			inherits: ["base"],
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	});
	expect(sessionFactFree(rawInherited, [readTuple], fenced)).toBe("unavailable");
	const inheritedOtherAction = policy({
		base: {
			scope: "project",
			rules: [
				{
					effect: "deny",
					permission: "project:delete",
					where: { fact: "context.session.active", operator: "exists", value: false },
				},
			],
		},
		child: {
			scope: "project",
			inherits: ["base"],
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	});
	expect(sessionFactFree(inheritedOtherAction, [readTuple], fenced)).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({
				fact: "resource.status",
				operator: "equals",
				value: { fact: "context.session.subject" },
			}),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({
				not: { fact: "subject.id", operator: "equals", value: { fact: "context.session.actor" } },
			}),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(() =>
		allow({
			fact: "resource.status",
			operator: "equals",
			value: { fact: "session.subject" },
		}),
	).toThrow();
	expect(
		sessionFactFree(
			structural({
				fact: "resource.id",
				operator: "equal",
				value: { fact: "session.subject" },
			}),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(() =>
		allow({
			not: { fact: "subject.id", operator: "equals", value: { fact: "request.actor" } },
		}),
	).toThrow();
	expect(
		sessionFactFree(
			structural({
				not: { fact: "subject.id", operator: "equal", value: { fact: "request.actor" } },
			}),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
});

test("unknown roots, unregistered prefixes and ambiguous paths fail", () => {
	expect(classifyGovernanceFactPath("environment.region").kind).toBe("unknown");
	expect(classifyGovernanceFactPath("context.caller.id").kind).toBe("unregistered");
	expect(classifyGovernanceFactPath("resource.session.id").kind).toBe("ambiguous");
	expect(classifyGovernanceFactPath("subject.request.id").kind).toBe("ambiguous");
	expect(classifyGovernanceFactPath("context.session.active").kind).toBe("session");
	expect(classifyGovernanceFactPath("context.request.id").kind).toBe("request");
	expect(classifyGovernanceFactPath("context.tenant.id")).toEqual({
		kind: "durable-context",
		name: "tenant",
	});
	expect(classifyGovernanceFactPath("context.tenant.extra")).toEqual({
		kind: "durable-context",
		name: "tenant",
	});
	expect(classifyGovernanceFactPath("subject.email").kind).toBe("identity");
	expect(classifyGovernanceFactPath("subject.id").kind).toBe("identity");
	expect(() => allow({ fact: "environment.region", operator: "equals", value: "eu" })).toThrow();
	expect(
		sessionFactFree(
			structural({ fact: "environment.region", operator: "equal", value: "eu" }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "context.caller.active", operator: "equals", value: true }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "resource.session.id", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(() => allow({ fact: "request.user", operator: "exists", value: false })).toThrow();
	expect(
		sessionFactFree(
			structural({ fact: "request.user", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(() => allow({ fact: "subject.id", operator: "equal", value: "user-1" })).toThrow();
	const malformed = {
		resources: { project: { actions: ["read", "delete"] } },
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: { all: { fact: "session.active" }, fact: "resource.id" },
					},
				],
			},
		},
	};
	expect(() => definePolicy(malformed as unknown as Parameters<typeof definePolicy>[0])).toThrow();
	expect(sessionFactFree(malformed as unknown as RolebookPolicy, [readTuple], fenced)).toBe(
		"unavailable",
	);
});

test("fenced identity, resource and named durable context paths pass", () => {
	const controlled = allow({
		all: [
			{ fact: "subject.type", operator: "equals", value: "user" },
			{ fact: "subject.id", operator: "equals", value: "user-1" },
			{ fact: "resource.status", operator: "equals", value: "active" },
			{ fact: "context.tenant.id", operator: "equals", value: "tenant-1" },
			{ fact: "context.sharing.revision", operator: "equals", value: "rev-1" },
		],
	});
	expect(sessionFactFree(controlled, [readTuple], fenced)).toBe("ok");
	expect(
		governanceCommandFactProof({
			policy: controlled,
			authority: fenced,
			managementPermission: "project:read",
			boundRoles: ["project_owner"],
		}),
	).toBe("ok");
	const tenant = fenced.context.tenant;
	const sharing = fenced.context.sharing;
	if (tenant === undefined || sharing === undefined) throw new Error("context");
	expect(tenant).toEqual({ id: "tenant-1" });
	expect(sharing).toEqual({ revision: "rev-1" });
	expect(fenced.resourceAttributes).toEqual({ status: "active" });
	const boundContext = { tenant: { id: tenant.id }, sharing: { revision: sharing.revision } };
	expect(allowed(controlled, "user-1", fenced.resourceAttributes, boundContext)).toBe(true);
	expect(
		allowed(controlled, "user-1", fenced.resourceAttributes, {
			tenant: { id: tenant.id },
			sharing: { revision: "other" },
		}),
	).toBe(false);
	expect(allowed(controlled, "other", fenced.resourceAttributes, boundContext)).toBe(false);
	expect(allowed(controlled, "user-1", { status: "paused" }, boundContext)).toBe(false);
	expect(
		sessionFactFree(
			allow({ fact: "context.tenant.extra", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "context.sharing.other", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "subject.email", operator: "equals", value: "a@b.c" }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			allow({ fact: "resource.region", operator: "exists", value: false }),
			[readTuple],
			fenced,
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			controlled,
			[readTuple],
			fence({
				identity: "incomplete",
				resource: "complete",
				durableContext: ["tenant", "sharing"],
				resourceAttributes: { status: "active" },
				tenantId: "tenant-1",
				sharingRevision: "rev-1",
			}),
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			controlled,
			[readTuple],
			fence({
				identity: "complete",
				resource: "absent",
				durableContext: ["tenant", "sharing"],
				tenantId: "tenant-1",
				sharingRevision: "rev-1",
			}),
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			controlled,
			[readTuple],
			fence({
				identity: "complete",
				resource: "complete",
				durableContext: ["tenant"],
				resourceAttributes: { status: "active" },
				tenantId: "tenant-1",
			}),
		),
	).toBe("unavailable");
	expect(
		sessionFactFree(
			controlled,
			[readTuple],
			fence({
				identity: "complete",
				resource: "complete",
				durableContext: ["tenant", "sharing"],
				resourceAttributes: {},
				tenantId: "tenant-1",
				sharingRevision: "rev-1",
			}),
		),
	).toBe("unavailable");
	const unrelated = policy({
		reader: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		deleter: {
			scope: "project",
			rules: [
				{
					effect: "deny",
					permission: "project:delete",
					where: { fact: "context.session.active", operator: "exists", value: false },
				},
			],
		},
	});
	expect(sessionFactFree(unrelated, [readTuple], absent)).toBe("ok");
});

test("resource attributes do not carry session or request keys", () => {
	expect(
		governanceSessionFreeAttributes({
			status: "active",
			session: { active: true },
			request: { id: "r" },
			eligible: true,
			allowed: true,
			authorized: true,
			"context.session.active": true,
		}),
	).toEqual({ status: "active" });
	const stripped = createGovernanceFactAuthority({
		identity: "absent",
		resource: "complete",
		resourceAttributes: {
			status: "active",
			session: { active: true },
			request: { id: "r" },
			eligible: true,
			allowed: true,
			authorized: true,
		},
	});
	if (stripped === "unavailable") throw new Error("strip");
	expect(stripped.resourceAttributes).toEqual({ status: "active" });
	expect(
		sessionFactFree(
			allow({ fact: "resource.status", operator: "equals", value: "active" }),
			[readTuple],
			stripped,
		),
	).toBe("ok");
	expect(
		sessionFactFree(
			allow({ fact: "resource.eligible", operator: "exists", value: false }),
			[readTuple],
			stripped,
		),
	).toBe("unavailable");
});

test("Core missing fact with exists false evaluates true", () => {
	const checked = definePolicy({
		resources: { project: { actions: ["read"] } },
		roles: {
			reader: {
				scope: "project",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: { fact: "resource.absentFlag", operator: "exists", value: false },
					},
				],
			},
		},
	});
	const bound = createAuthorizer(checked).bind({
		subject: { type: "user", id: "user-1" },
		assignments: [
			{
				subject: { type: "user", id: "user-1" },
				role: "reader",
				scope: {
					resource: { type: "project", id: "project-1" },
					appliesTo: "self",
				},
			},
		],
	});
	const resource = trustedResource({ type: "project", id: "project-1" }, [], {});
	const decision = bound.check({ permission: "project:read", resource });
	expect(decision.allowed).toBe(true);
});

test("request phase admits resource and sharing-revision paths without a live resource witness while keeping forbidden classes fail-closed", () => {
	const requestAuthority = createGovernanceFactAuthority({
		identity: "complete",
		resource: "absent",
		durableContext: ["tenant"],
		tenantId: "tenant-1",
	});
	if (requestAuthority === "unavailable") throw new Error("requestAuthority");
	const resourceDependent = allow({
		all: [
			{ fact: "context.tenant.id", operator: "equals", value: "tenant-1" },
			{ fact: "context.sharing.revision", operator: "exists", value: true },
			{ fact: "resource.visibility", operator: "equals", value: "private" },
		],
	});
	// Seal phase fails closed without concrete resource attributes and live sharing revision.
	expect(
		governanceCommandFactProof({
			policy: resourceDependent,
			authority: requestAuthority,
			managementPermission: "project:read",
			boundRoles: ["project_owner"],
		}),
	).toBe("unavailable");
	// Request phase admits the registered sharing revision leaf and valid resource paths without
	// consulting whether the target resource exists.
	expect(
		governanceCommandFactProof(
			{
				policy: resourceDependent,
				authority: requestAuthority,
				managementPermission: "project:read",
				boundRoles: ["project_owner"],
			},
			"request",
		),
	).toBe("ok");
	// Forbidden, unregistered, dropped-attribute, and ambiguous paths stay fail-closed in request phase too.
	for (const rejected of [
		allow({ fact: "context.sharing.other", operator: "exists", value: true }),
		allow({ fact: "context.tenant.other", operator: "exists", value: true }),
		allow({ fact: "context.session.active", operator: "exists", value: true }),
		allow({ fact: "resource.session.id", operator: "exists", value: true }),
		allow({ fact: "resource.eligible", operator: "exists", value: true }),
		allow({ fact: "resource.allowed", operator: "exists", value: true }),
		allow({ fact: "resource.authorized", operator: "exists", value: true }),
		allow({ fact: "subject.email", operator: "exists", value: true }),
	]) {
		expect(
			governanceCommandFactProof(
				{
					policy: rejected,
					authority: requestAuthority,
					managementPermission: "project:read",
					boundRoles: ["project_owner"],
				},
				"request",
			),
		).toBe("unavailable");
	}
});
