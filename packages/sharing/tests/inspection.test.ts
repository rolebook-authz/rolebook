import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	canonicalPolicyJson,
	createAuthorizer,
	type DecisionExplanation,
	definePolicy,
	type ResourceRef,
} from "@rolebook/core";
import { createSharing, type InspectionResult, policyDigest } from "../src/index.js";
import {
	type InspectionFacts,
	inspectionEnvelope,
	MAX_INSPECTION_ENVELOPE_BYTES,
} from "../src/inspection-envelope.js";
import type { InspectionSeam } from "../src/inspection.js";
import { computeEffectivePolicyDigest } from "../src/internal/transaction-runtime.js";
import {
	auditor,
	blocked,
	carol,
	deeplyFrozen,
	design,
	editor,
	ghost,
	HOUR,
	keysOf,
	manager,
	missing,
	otherTenant,
	owner,
	policy,
	project,
	SECRETS,
	START,
	setupInspection,
	stranger,
	tenantId,
	viewer,
} from "./inspection-fixture.js";

const denied = { ok: false, code: "NOT_FOUND_OR_DENIED" } as const;
const unavailable = { ok: false, code: "INSPECTION_UNAVAILABLE" } as const;
const targetUnavailable = { ok: false, code: "TARGET_UNAVAILABLE" } as const;

function explained(result: InspectionResult) {
	if (!result.ok) throw new Error(`expected an explanation, got ${result.code}`);
	return result.explanation;
}

/** Wrap Core's authorizer factory, counting every bound check and explain. */
function countingAuthorizer(counts: { check: number; explain: number }): Partial<InspectionSeam> {
	return {
		createAuthorizer: ((policyValue, options) => {
			const real = createAuthorizer(policyValue, options);
			return Object.freeze({
				...real,
				bind: (input: Parameters<typeof real.bind>[0]) => {
					const bound = real.bind(input);
					return Object.freeze({
						...bound,
						check: (request: Parameters<typeof bound.check>[0]) => {
							counts.check += 1;
							return bound.check(request);
						},
						explain: (
							request: Parameters<typeof bound.explain>[0],
							explainOptions?: Parameters<typeof bound.explain>[1],
						) => {
							counts.explain += 1;
							return bound.explain(request, explainOptions);
						},
					});
				},
			});
		}) as InspectionSeam["createAuthorizer"],
	};
}

describe("TenantSharing.explain: enabling and the result envelope", () => {
	test("is disabled without configuration, before the input is touched", async () => {
		const lab = setupInspection({ inspection: false });
		expect(lab.sharing.inspectionEnabled).toBe(false);
		let touched = 0;
		const input = new Proxy(
			{},
			{
				get() {
					touched += 1;
					return undefined;
				},
				ownKeys() {
					touched += 1;
					return [];
				},
				getPrototypeOf() {
					touched += 1;
					return Object.prototype;
				},
			},
		);
		const result = await lab.explainAs(owner, input);
		expect(result).toEqual({ ok: false, code: "INSPECTION_DISABLED" });
		expect(Object.isFrozen(result)).toBe(true);
		expect(touched).toBe(0);
		expect(lab.resolved).toEqual([]);
		expect(lab.reads.count).toBe(0);
	});

	test("reports inspectionEnabled true, fixed for the instance", () => {
		const lab = setupInspection();
		expect(lab.sharing.inspectionEnabled).toBe(true);
		expect(Object.isFrozen(lab.sharing)).toBe(true);
	});

	test("rejects a missing or non-callable hook at construction", () => {
		const lab = setupInspection({ inspection: false });
		const append = async () => {};
		const acquire = async () => ({ allowed: false as const });
		const invalid: unknown[] = [
			null,
			"enabled",
			{},
			{ audit: { append } },
			{ limiter: { acquire } },
			{ audit: null, limiter: { acquire } },
			{ audit: { append: "append" }, limiter: { acquire } },
			{ audit: { append }, limiter: { acquire: 1 } },
			{ audit: { append }, limiter: 5 },
		];
		for (const inspection of invalid) {
			expect(() =>
				createSharing({ ...lab.sharingOptions, inspection } as Parameters<typeof createSharing>[0]),
			).toThrow(TypeError);
		}
		// Hooks may be methods on a class instance, and functions may carry them.
		class Sink {
			async append() {}
		}
		const limiter = Object.assign(() => {}, { acquire });
		const sharing = createSharing({
			...lab.sharingOptions,
			inspection: { audit: new Sink(), limiter },
		});
		expect(sharing.inspectionEnabled).toBe(true);
	});

	test("explains a target decision in the exact, deeply frozen envelope", async () => {
		const lab = setupInspection();
		const result = await lab.explainAs(owner, {
			resource: project,
			action: "read",
			subject: viewer,
		});
		expect(deeplyFrozen(result)).toBe(true);
		const envelope = explained(result);
		expect(Object.keys(result).sort()).toEqual(["code", "explanation", "ok"]);
		expect(result.code).toBe("EXPLAINED");
		expect(Object.keys(envelope).sort()).toEqual(
			[
				"action",
				"capture",
				"decision",
				"evaluatedAt",
				"inspectionId",
				"mode",
				"policyDigest",
				"redactionVersion",
				"resource",
				"schema",
				"sharingRevision",
				"target",
				"version",
			].sort(),
		);
		expect(envelope.schema).toBe("rolebook-inspection");
		expect(envelope.version).toBe(1);
		expect(envelope.inspectionId).toMatch(/^[0-9a-f]{32}$/);
		expect(envelope.mode).toBe("current-state");
		expect(envelope.evaluatedAt).toBe(START);
		expect(envelope.resource).toEqual(project);
		expect(envelope.target).toEqual(viewer);
		expect(envelope.action).toBe("read");
		expect(typeof envelope.sharingRevision).toBe("string");
		expect(envelope.policyDigest).toBe(computeEffectivePolicyDigest(lab.definition.policy));
		expect(envelope.policyDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(envelope.redactionVersion).toBe(1);
		expect(envelope.capture).toEqual({ consistency: "captured-inputs" });
		expect(envelope.decision).toMatchObject({
			allowed: true,
			code: "ALLOWED",
			permission: "project:read",
			matched: { effect: "allow", role: "project_viewer", permission: "project:read" },
			traceTruncated: false,
			conditionTraceTruncated: false,
		});
		const second = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		);
		expect(second.inspectionId).not.toBe(envelope.inspectionId);
	});

	test("projects allowed, code, and matched exactly as the ordinary decision for the target", async () => {
		const lab = setupInspection();
		const cases: readonly { subject: ResourceRef; action: string }[] = [
			{ subject: viewer, action: "read" },
			{ subject: blocked, action: "read" },
			{ subject: editor, action: "update" },
			{ subject: owner, action: "update" },
			{ subject: carol, action: "read" },
		];
		for (const { subject, action } of cases) {
			const ordinary = await lab.tenant(subject).authorize({ resource: project, action } as never);
			const decision = explained(
				await lab.explainAs(owner, { resource: project, action, subject }),
			).decision;
			expect(decision.allowed).toBe(ordinary.allowed);
			expect(decision.code).toBe(ordinary.decision?.code as never);
			expect(decision.matched).toEqual(ordinary.decision?.matched as never);
		}
	});

	test("an explicit deny and a missing grant stay explained decisions", async () => {
		const lab = setupInspection();
		const deny = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: blocked }),
		).decision;
		expect(deny).toMatchObject({
			allowed: false,
			code: "EXPLICIT_DENY",
			matched: { effect: "deny", role: "project_blocked" },
		});
		const none = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: stranger }),
		).decision;
		expect(none.allowed).toBe(false);
		expect(none.code).toBe("NOT_GRANTED");
		expect("matched" in none).toBe(false);
		expect(none.trace).toEqual([]);
	});

	test("evaluates the target exactly once and checks the inspector exactly once", async () => {
		const counts = { check: 0, explain: 0 };
		const lab = setupInspection({ seam: countingAuthorizer(counts) });
		const result = await lab.explainAs(owner, {
			resource: project,
			action: "update",
			subject: editor,
			field: "title",
		});
		expect(result.ok).toBe(true);
		expect(counts).toEqual({ check: 1, explain: 1 });
		expect(lab.reads.count).toBe(1);
		expect(lab.resolved).toEqual([owner, editor]);
	});

	test("carries the condition trace detail and omits every free-text reason", async () => {
		const lab = setupInspection();
		const decision = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		).decision;
		expect(decision.trace).toHaveLength(1);
		const [entry] = decision.trace;
		expect(Object.keys(entry ?? {}).sort()).toEqual(
			["details", "effect", "outcome", "permission", "role"].sort(),
		);
		expect(entry?.details.condition).toMatchObject({
			status: "evaluated",
			result: true,
			truncated: false,
			tree: {
				kind: "logical",
				operator: "all",
				path: "/where",
				skippedChildren: 0,
				childrenTruncated: false,
			},
		});
		expect(entry?.details.ruleId).toEqual(expect.any(String));
		expect(entry?.details.reasonCode).toBe("MATCHED");
		const keys = keysOf(decision);
		for (const forbidden of ["reason", "where", "value", "fields", "attributes", "context"]) {
			expect(keys.has(forbidden)).toBe(false);
		}
	});

	test("redacts every literal, attribute, field pattern, email, and assignment", async () => {
		const lab = setupInspection();
		const results = [
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
			await lab.explainAs(owner, {
				resource: project,
				action: "update",
				subject: editor,
				field: "body.text",
			}),
			await lab.explainAs(owner, { resource: project, action: "read", subject: carol }),
		];
		const wire = JSON.stringify([results, lab.audits.map((record) => record.event)]);
		for (const secret of Object.values(SECRETS)) expect(wire).not.toContain(secret);
		expect(wire).not.toContain("orgscope");
		expect(wire).not.toContain("draft");
		expect(wire).not.toContain("assignments");
	});

	test("explains a concrete field with the configured action permission", async () => {
		const lab = setupInspection();
		const title = explained(
			await lab.explainAs(owner, {
				resource: project,
				action: "update",
				subject: editor,
				field: "title",
			}),
		);
		expect(title.field).toBe("title");
		expect(title.decision).toMatchObject({
			allowed: true,
			code: "ALLOWED",
			permission: "project:update",
		});
		// A valid field no allow rule covers is an explained denial, not a request error.
		const secret = explained(
			await lab.explainAs(owner, {
				resource: project,
				action: "update",
				subject: editor,
				field: "owner",
			}),
		);
		expect(secret.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		const reasons = secret.decision.trace.map((entry) => entry.details.reasonCode);
		expect(reasons).toContain("FIELD_MISMATCH");
	});

	test("reports group attribution through via", async () => {
		const lab = setupInspection();
		const decision = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: carol }),
		).decision;
		expect(decision.matched).toEqual({
			effect: "allow",
			role: "project_viewer",
			permission: "project:read",
			via: design,
		});
		expect(decision.trace[0]?.via).toEqual(design);
	});
});

describe("TenantSharing.explain: authorization and disclosure", () => {
	test("defaults the target to the bound actor and reuses the inspector principal", async () => {
		const lab = setupInspection();
		const omitted = explained(await lab.explainAs(owner, { resource: project, action: "read" }));
		expect(omitted.target).toEqual(owner);
		expect(lab.resolved).toEqual([owner]);
		const same = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: { ...owner } }),
		);
		expect(same.target).toEqual(owner);
		expect(lab.resolved).toEqual([owner, owner]);
		expect(lab.audits.map((record) => record.event.target)).toEqual([owner, owner]);
	});

	test("never resolves the target before the inspector is authorized", async () => {
		const lab = setupInspection();
		const outcomes = [
			await lab.explainAs(stranger, { resource: project, action: "read", subject: viewer }),
			await lab.explainAs(viewer, { resource: project, action: "read", subject: owner }),
			await lab.explainAs(owner, { resource: missing, action: "read", subject: viewer }),
			await lab.explainAs(ghost, { resource: project, action: "read", subject: viewer }),
		];
		for (const outcome of outcomes) expect(outcome).toEqual(denied);
		expect(lab.resolved).toEqual([stranger, viewer, owner, ghost]);
		expect(lab.audits).toEqual([]);
	});

	test("missing, wrong-tenant, ineligible, and denied answers are identical", async () => {
		const lab = setupInspection();
		const answers = [
			await lab.explainAs(owner, { resource: missing, action: "read" }),
			await lab.explainAs(owner, {
				resource: { type: "project", id: "project-b" },
				action: "read",
			}),
			await lab.tenant(owner, otherTenant).explain({ resource: project, action: "read" }),
			await lab.explainAs(ghost, { resource: project, action: "read" }),
			await lab.explainAs(stranger, { resource: project, action: "read" }),
			await lab.explainAs(blocked, { resource: project, action: "read" }),
		];
		for (const answer of answers) {
			expect(answer).toEqual(denied);
			expect(Object.keys(answer)).toEqual(["ok", "code"]);
			expect(answer).toBe(answers[0] as InspectionResult);
		}
	});

	test("checks the configured inspect permission once, without a members fallback", async () => {
		const explicit = setupInspection({ inspect: "project:inspect" });
		expect(
			(await explicit.explainAs(auditor, { resource: project, action: "read", subject: viewer }))
				.ok,
		).toBe(true);
		expect(
			await explicit.explainAs(manager, { resource: project, action: "read", subject: viewer }),
		).toEqual(denied);
		const fallback = setupInspection();
		expect(
			(await fallback.explainAs(manager, { resource: project, action: "read", subject: viewer }))
				.ok,
		).toBe(true);
		expect(
			await fallback.explainAs(auditor, { resource: project, action: "read", subject: viewer }),
		).toEqual(denied);
	});

	test("an absent or ineligible target is TARGET_UNAVAILABLE and audited", async () => {
		const lab = setupInspection();
		lab.overrides.set("user:absent", () => undefined);
		expect(
			await lab.explainAs(owner, { resource: project, action: "read", subject: ghost }),
		).toEqual(targetUnavailable);
		expect(
			await lab.explainAs(owner, {
				resource: project,
				action: "read",
				subject: { type: "user", id: "absent" },
			}),
		).toEqual(targetUnavailable);
		expect(lab.audits.map((record) => record.event.outcome)).toEqual([
			"target_unavailable",
			"target_unavailable",
		]);
		for (const { event } of lab.audits) {
			expect("allowed" in event).toBe(false);
			expect("decisionCode" in event).toBe(false);
		}
		expect(lab.audits[0]?.event.target).toEqual(ghost);
	});

	test("a malformed, foreign, group, or failing target is INSPECTION_UNAVAILABLE", async () => {
		const lab = setupInspection();
		const wrong =
			(overrides: Record<string, unknown>) => (input: { readonly subject: ResourceRef }) => ({
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
				...overrides,
			});
		lab.overrides.set("user:t1", wrong({ subject: { type: "user", id: "someone-else" } }));
		lab.overrides.set("user:t2", wrong({ tenantScope: { type: "workspace", id: otherTenant } }));
		lab.overrides.set("user:t3", wrong({ group: true }));
		lab.overrides.set("user:t4", () => {
			throw new Error("directory offline: secret detail");
		});
		lab.overrides.set("user:t5", wrong({ assignments: "everything" }));
		lab.overrides.set("user:t6", wrong({ eligible: "yes" }));
		lab.overrides.set("user:t7", () => 42);
		lab.overrides.set("user:t8", wrong({ tenantScope: null }));
		lab.overrides.set("user:t9", wrong({ subject: null }));
		lab.overrides.set("user:t10", wrong({ groups: "design" }));
		lab.overrides.set(
			"user:t11",
			wrong({
				subject: { type: "user", id: "t11", attributes: { nested: { deeper: new Map() } } },
			}),
		);
		lab.overrides.set(
			"user:t12",
			() =>
				new Proxy(
					{},
					{
						get() {
							throw new Error("trap");
						},
					},
				),
		);
		for (let index = 1; index <= 12; index += 1) {
			expect(
				await lab.explainAs(owner, {
					resource: project,
					action: "read",
					subject: { type: "user", id: `t${index}` },
				}),
			).toEqual(unavailable);
		}
		expect(
			await lab.explainAs(owner, { resource: project, action: "read", subject: design }),
		).toEqual(unavailable);
		expect(lab.audits).toHaveLength(13);
		expect(new Set(lab.audits.map((record) => record.event.outcome))).toEqual(
			new Set(["unavailable"]),
		);
	});

	test("an invalid Core target binding is unavailable, never a fabricated denial", async () => {
		const lab = setupInspection();
		lab.overrides.set("user:rogue", (input) => ({
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [
				{
					subject: input.subject,
					role: "no_such_role",
					scope: { resource: project, appliesTo: "self" },
				},
			],
		}));
		expect(
			await lab.explainAs(owner, {
				resource: project,
				action: "read",
				subject: { type: "user", id: "rogue" },
			}),
		).toEqual(unavailable);
		expect(lab.audits[0]?.event.outcome).toBe("unavailable");
	});

	test("an inspector the provider cannot resolve cleanly is unavailable, not denied", async () => {
		const lab = setupInspection();
		lab.overrides.set("user:owner", () => {
			throw new Error("directory offline");
		});
		expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(unavailable);
		lab.overrides.set("user:owner", (input) => ({
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: otherTenant },
			assignments: [],
		}));
		expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(unavailable);
		expect(lab.audits).toEqual([]);
		expect(lab.reads.count).toBe(0);
	});

	test("an inspector whose own membership cannot be bound gets the private denial; as a target it is a fault", async () => {
		// A stored membership whose role label the runtime no longer maps, as a retired custom role
		// leaves behind: `bindPrincipal` refuses to bind its holder.
		const lab = setupInspection({
			withAdapter: (memory) => ({
				...memory,
				async readAccess(input) {
					const state = await memory.readAccess(input);
					return (
						state && {
							...state,
							memberships: [
								...state.memberships,
								{
									subject: stranger,
									role: "retired_label",
									createdAt: new Date(0),
									createdBy: owner,
								},
							],
						}
					);
				},
			}),
		});
		const existing = await lab.explainAs(stranger, { resource: project, action: "read" });
		const absent = await lab.explainAs(stranger, { resource: missing, action: "read" });
		expect(existing).toEqual(denied);
		expect(existing).toBe(absent);
		expect(JSON.stringify(existing)).toBe(JSON.stringify(absent));
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([stranger, stranger]);
		const asTarget = await lab.explainAs(owner, {
			resource: project,
			action: "read",
			subject: stranger,
		});
		expect(asTarget).toEqual(unavailable);
		expect(lab.audits.map((record) => record.event.outcome)).toEqual(["unavailable"]);
	});

	test("an inspector with faulty assignments gets the same denial whether or not the resource exists", async () => {
		const lab = setupInspection();
		const rogue = { type: "user", id: "rogue" };
		lab.overrides.set("user:rogue", (input) => ({
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [
				{
					subject: input.subject,
					role: "no_such_role",
					scope: { resource: project, appliesTo: "self" },
				},
			],
		}));
		const existing = await lab.explainAs(rogue, {
			resource: project,
			action: "read",
			subject: viewer,
		});
		const absent = await lab.explainAs(rogue, {
			resource: missing,
			action: "read",
			subject: viewer,
		});
		expect(existing).toEqual(denied);
		expect(JSON.stringify(existing)).toBe(JSON.stringify(absent));
		expect(existing).toBe(absent);
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([rogue, rogue]);
	});

	test("a malformed bound context is denied before any hook runs", async () => {
		const lab = setupInspection();
		const result = await lab.sharing
			.forTenant({ tenantId: "", actor: owner })
			.explain({ resource: project, action: "read" });
		expect(result).toEqual(denied);
		expect(lab.limits).toEqual([]);
	});

	test("resource storage faults and undecodable state are unavailable, never truncated", async () => {
		const badStates: ((state: Record<string, unknown>) => unknown)[] = [
			() => {
				throw new Error("storage offline");
			},
			(state) => ({ ...state, memberships: "all of them" }),
			(state) => ({
				...state,
				memberships: [
					{
						subject: viewer,
						role: "viewer",
						createdAt: new Date(0),
						createdBy: owner,
						expiresAt: "soon",
					},
				],
			}),
			(state) => ({ ...state, memberships: [null] }),
			(state) => ({
				...state,
				memberships: [{ subject: viewer, role: 7, createdAt: new Date(0), createdBy: owner }],
			}),
			(state) => ({
				...state,
				memberships: Object.defineProperty([], 0, { get: () => ({}), enumerable: true }),
			}),
			(state) => ({ ...state, ownership: null }),
			(state) => ({ ...state, ownership: { subject: owner, createdAt: "then", createdBy: owner } }),
			(state) => ({ ...state, sharingRevision: 7 }),
			(state) => ({ ...state, incarnationId: 7 }),
			(state) => ({ ...state, resource: null }),
			(state) => ({ ...state, resource: { ref: project } }),
		];
		for (const transform of badStates) {
			const lab = setupInspection({
				withAdapter: (memory) => ({
					...memory,
					async readAccess(input) {
						const state = await memory.readAccess(input);
						return transform({ ...state }) as never;
					},
				}),
			});
			expect(
				await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
			).toEqual(unavailable);
			expect(lab.audits).toEqual([]);
		}
		// State for another resource or tenant is the private denial, exactly as for other reads.
		const elsewhere = setupInspection({
			withAdapter: (memory) => ({
				...memory,
				async readAccess(input) {
					const state = await memory.readAccess(input);
					return state && { ...state, tenantId: otherTenant };
				},
			}),
		});
		expect(await elsewhere.explainAs(owner, { resource: project, action: "read" })).toEqual(denied);
	});
});

describe("TenantSharing.explain: captured inputs", () => {
	test("samples the clock once and decides both bindings' expiry at that instant", async () => {
		let reads = 0;
		const clock = {
			now: () => {
				reads += 1;
				// The first reading is before both expiries; any later one is after them.
				return new Date(reads === 1 ? START : START + 2 * HOUR);
			},
		};
		const expiresAt = new Date(START + HOUR);
		const lab = setupInspection({
			clock,
			inspect: "project:inspect",
			memberships: [
				{ subject: auditor, role: "auditor", expiresAt },
				{ subject: viewer, role: "viewer", expiresAt },
			],
		});
		const envelope = explained(
			await lab.explainAs(auditor, { resource: project, action: "read", subject: viewer }),
		);
		expect(reads).toBe(1);
		expect(envelope.evaluatedAt).toBe(START);
		expect(envelope.decision.allowed).toBe(true);
		expect(lab.audits[0]?.event.evaluatedAt).toBe(START);
	});

	test("an unusable clock reading is unavailable", async () => {
		const clocks = [
			{ now: () => new Date(Number.NaN) },
			{ now: () => new Date(-1) },
			{ now: () => START as unknown as Date },
			{
				now: () => {
					throw new Error("clock");
				},
			},
		];
		for (const clock of clocks) {
			const lab = setupInspection({ clock });
			expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(
				unavailable,
			);
			expect(lab.audits).toEqual([]);
		}
	});

	test("changes to the input after the call do not reach the inspection", async () => {
		const lab = setupInspection();
		const resource: { type: string; id: string } = { type: "project", id: project.id };
		const subject = { type: "user", id: "viewer" };
		const input = { resource, action: "read", subject };
		const pending = lab.explainAs(owner, input);
		resource.id = "project-missing";
		subject.id = "blocked";
		input.action = "update";
		const envelope = explained(await pending);
		expect(envelope.resource).toEqual(project);
		expect(envelope.target).toEqual(viewer);
		expect(envelope.action).toBe("read");
		expect(envelope.decision.code).toBe("ALLOWED");
	});

	test("changes to provider output after capture do not reach the evaluation", async () => {
		let state:
			| { memberships: unknown[]; resource: { attributes: Record<string, unknown> } }
			| undefined;
		let inspector:
			| { assignments: unknown[]; subject: { attributes?: Record<string, unknown> } }
			| undefined;
		const lab = setupInspection({
			withAdapter: (memory) => ({
				...memory,
				async readAccess(input) {
					const read = await memory.readAccess(input);
					if (!read) return read;
					state = {
						...read,
						memberships: [...read.memberships],
						resource: { ...read.resource, attributes: { ...read.resource.attributes } },
					};
					// The inspector's own object changes after it was resolved.
					inspector?.assignments.push({
						subject: owner,
						role: "project_blocked",
						scope: { resource: project, appliesTo: "self" },
					});
					return state as never;
				},
			}),
		});
		lab.overrides.set("user:owner", (input) => {
			inspector = {
				eligible: true,
				subject: { ...input.subject },
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
			} as never;
			return inspector;
		});
		lab.overrides.set("user:viewer", (input) => {
			// Resolving the target mutates the resource state captured before it.
			state?.memberships.push({
				subject: viewer,
				role: "blocked",
				createdAt: new Date(0),
				createdBy: owner,
			});
			if (state) state.resource.attributes.archived = true;
			return {
				eligible: true,
				subject: { ...input.subject, attributes: { department: SECRETS.department } },
				tenantScope: { type: "workspace", id: tenantId },
				assignments: [],
			};
		});
		const envelope = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		);
		expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		// The reused inspector principal is the frozen copy, not the provider's mutated object.
		const self = explained(await lab.explainAs(owner, { resource: project, action: "read" }));
		expect(self.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(inspector?.assignments).toHaveLength(1);
	});

	test("the inspector's subject attributes are frozen when captured, before the resource read", async () => {
		const dual = { type: "user", id: "dual" };
		const attributes: Record<string, unknown> = { department: SECRETS.department };
		let mutated = 0;
		const lab = setupInspection({
			withAdapter: (memory) => ({
				...memory,
				async readAccess(input) {
					// After the inspector was resolved and captured, before any binding.
					attributes.department = "elsewhere";
					mutated += 1;
					return memory.readAccess(input);
				},
			}),
		});
		lab.overrides.set("user:dual", (input) => {
			attributes.department = SECRETS.department;
			return {
				eligible: true,
				subject: { ...input.subject, attributes },
				tenantScope: { type: "workspace", id: tenantId },
				assignments: ["project_steward", "project_viewer"].map((role) => ({
					subject: input.subject,
					role,
					scope: { resource: project, appliesTo: "self" },
				})),
			};
		});
		// The target is the inspector, so the reused principal carries the condition attribute.
		const envelope = explained(await lab.explainAs(dual, { resource: project, action: "read" }));
		expect(mutated).toBe(1);
		expect(envelope.decision).toMatchObject({
			allowed: true,
			code: "ALLOWED",
			matched: { role: "project_viewer" },
		});
	});

	test("the target's subject attributes are read once, when captured", async () => {
		// A target resolved after the resource read is bound right after its capture, so the only
		// way a later read can differ is a value that changes per read; the binding must see the
		// captured one.
		let reads = 0;
		const attributes = new Proxy(
			{ department: SECRETS.department },
			{
				getOwnPropertyDescriptor(target, key) {
					const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
					if (key !== "department" || !descriptor) return descriptor;
					reads += 1;
					return { ...descriptor, value: reads === 1 ? SECRETS.department : "elsewhere" };
				},
			},
		);
		const lab = setupInspection();
		lab.overrides.set("user:viewer", (input) => ({
			eligible: true,
			subject: { ...input.subject, attributes },
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [],
		}));
		const envelope = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		);
		expect(reads).toBeGreaterThanOrEqual(1);
		expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
	});

	test("a later call sees a revocation; the label never claims a transaction", async () => {
		const lab = setupInspection();
		const before = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		);
		expect(before.decision.allowed).toBe(true);
		expect(before.capture.consistency).toBe("captured-inputs");
		const revoked = await lab.tenant(owner).execute({
			kind: "revokeMember",
			resource: project,
			subject: viewer,
			idempotencyKey: "revoke-1",
		} as never);
		expect(revoked.ok).toBe(true);
		const after = explained(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		);
		expect(after.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		expect(after.sharingRevision).not.toBe(before.sharingRevision);
	});
});

describe("TenantSharing.explain: evaluator containment", () => {
	function faultySeam(
		mode:
			| "check-fault"
			| "explain-fault"
			| "options-rejected"
			| "invalid-code"
			| "huge"
			| "throw-bind"
			| "throw-check"
			| "throw-explain"
			| "unknown-node"
			| "gate-code"
			| "gate-code-denied"
			| "gate-allowed-false"
			| "gate-denied-true"
			| "gate-unknown-role",
	): Partial<InspectionSeam> {
		return {
			createAuthorizer: ((policyValue, options) => {
				const real = createAuthorizer(policyValue, options);
				const report = () =>
					options?.onInternalError?.(new Error("evaluator regression"), { permission: "x" });
				return Object.freeze({
					...real,
					bind: (input: Parameters<typeof real.bind>[0]) => {
						if (mode === "throw-bind") throw new Error("bind");
						const bound = real.bind(input);
						return Object.freeze({
							...bound,
							check: (request: Parameters<typeof bound.check>[0]) => {
								if (mode === "throw-check") throw new Error("check");
								const decision = bound.check(request);
								if (mode === "check-fault") report();
								if (mode === "gate-code") return { ...decision, code: "MAYBE" as never };
								if (mode === "gate-code-denied") {
									return { ...decision, code: "MAYBE" as never, allowed: false };
								}
								if (mode === "gate-allowed-false") return { ...decision, allowed: false };
								if (mode === "gate-denied-true") {
									return { ...decision, code: "NOT_GRANTED", allowed: true };
								}
								if (mode === "gate-unknown-role") {
									return { ...decision, code: "UNKNOWN_ROLE", allowed: false };
								}
								return decision;
							},
							explain: (
								request: Parameters<typeof bound.explain>[0],
								explainOptions?: Parameters<typeof bound.explain>[1],
							): DecisionExplanation => {
								if (mode === "throw-explain") throw new Error("explain");
								const explanation = bound.explain(request, explainOptions);
								if (mode === "explain-fault") report();
								if (mode === "options-rejected") return { ...explanation, optionsRejected: true };
								if (mode === "invalid-code")
									return { ...explanation, code: "INVALID_REQUEST", allowed: false };
								if (mode === "unknown-node") {
									return {
										...explanation,
										trace: explanation.trace.map((entry) => ({
											...entry,
											details: {
												ruleId: entry.details?.ruleId ?? "r",
												reasonCode: "MATCHED",
												condition: {
													status: "evaluated",
													result: true,
													truncated: false,
													tree: { kind: "mystery" },
												},
											},
										})),
									} as never;
								}
								if (mode === "huge") {
									const role = "r".repeat(4_000);
									const [first] = explanation.trace;
									return {
										...explanation,
										trace: Array.from({ length: 600 }, () => ({ ...first, role })) as never,
									};
								}
								return explanation;
							},
						});
					},
				});
			}) as InspectionSeam["createAuthorizer"],
		};
	}

	test("a Core internal fault during the target evaluation forces unavailable", async () => {
		const lab = setupInspection({ seam: faultySeam("explain-fault") });
		const result = await lab.explainAs(owner, {
			resource: project,
			action: "read",
			subject: viewer,
		});
		expect(result).toEqual(unavailable);
		expect(lab.audits.map((record) => record.event.outcome)).toEqual(["unavailable"]);
		expect(JSON.stringify(lab.audits)).not.toContain("trace");
	});

	test("a Core internal fault during the inspector check is unavailable without audit", async () => {
		const lab = setupInspection({ seam: faultySeam("check-fault") });
		expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(unavailable);
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([owner]);
	});

	test("rejected options, an invalid code, or an unknown trace shape are unavailable", async () => {
		for (const mode of [
			"options-rejected",
			"invalid-code",
			"unknown-node",
			"throw-explain",
		] as const) {
			const lab = setupInspection({ seam: faultySeam(mode) });
			expect(
				await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
			).toEqual(unavailable);
			expect(lab.audits.map((record) => record.event.outcome)).toEqual(["unavailable"]);
		}
	});

	test("an inspector gate outside Core's contract is unavailable; a valid non-allow is denied", async () => {
		// ALLOWED with allowed false, a non-ALLOWED code with allowed true, and a code outside the
		// DecisionCode union are faults. Every valid non-allow code is the private denial.
		for (const mode of ["gate-code", "gate-allowed-false", "gate-denied-true"] as const) {
			const lab = setupInspection({ seam: faultySeam(mode) });
			expect(
				await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
			).toEqual(unavailable);
			expect(lab.audits).toEqual([]);
			expect(lab.resolved).toEqual([owner]);
		}
		const lab = setupInspection({ seam: faultySeam("gate-unknown-role") });
		expect(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		).toEqual(denied);
		expect(lab.resolved).toEqual([owner]);
	});

	test("an inspector gate code outside the DecisionCode union is unavailable even when denied", async () => {
		// `allowed: false` would otherwise read as an ordinary denial; only the union check catches it.
		const lab = setupInspection({ seam: faultySeam("gate-code-denied") });
		const result = await lab.explainAs(owner, {
			resource: project,
			action: "read",
			subject: viewer,
		});
		expect(result).toEqual(unavailable);
		expect(result).not.toEqual(denied);
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([owner]);
	});

	test("an evaluator that throws while binding or checking is unavailable without audit", async () => {
		for (const mode of ["throw-bind", "throw-check"] as const) {
			const lab = setupInspection({ seam: faultySeam(mode) });
			expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(
				unavailable,
			);
			expect(lab.audits).toEqual([]);
		}
	});

	test("an envelope over 2 MiB is unavailable with no partial trace", async () => {
		const lab = setupInspection({ seam: faultySeam("huge") });
		expect(
			await lab.explainAs(owner, { resource: project, action: "read", subject: viewer }),
		).toEqual(unavailable);
		expect(lab.audits.map((record) => record.event.outcome)).toEqual(["unavailable"]);
	});

	test("an authorizer factory that throws is unavailable", async () => {
		const lab = setupInspection({
			seam: {
				createAuthorizer: (() => {
					throw new Error("compile");
				}) as InspectionSeam["createAuthorizer"],
			},
		});
		expect(await lab.explainAs(owner, { resource: project, action: "read" })).toEqual(unavailable);
	});
});

describe("computeEffectivePolicyDigest", () => {
	test("is SHA-256 of the canonical policy JSON, shared with policyDigest", () => {
		const expected = createHash("sha256").update(canonicalPolicyJson(policy), "utf8").digest("hex");
		expect(computeEffectivePolicyDigest(policy)).toBe(expected);
		expect(policyDigest(policy)).toBe(`sha256:${expected}`);
	});

	test("ignores the version label and changes with the semantics", () => {
		const relabeled = definePolicy({ ...policy, version: "v-relabeled" } as never);
		expect(computeEffectivePolicyDigest(relabeled)).toBe(computeEffectivePolicyDigest(policy));
		const changed = definePolicy({
			resources: policy.resources,
			roles: { ...policy.roles, extra_role: { scope: "project", rules: [] } },
		} as never);
		expect(computeEffectivePolicyDigest(changed)).not.toBe(computeEffectivePolicyDigest(policy));
	});

	test("is not a root export", async () => {
		const root = (await import("../src/index.js")) as Record<string, unknown>;
		expect(root.computeEffectivePolicyDigest).toBeUndefined();
	});
});

describe("ordinary operations are unchanged by inspection", () => {
	test("authorize, permissions, and describeAccess answer alike with and without it", async () => {
		const enabled = setupInspection();
		const disabled = setupInspection({ inspection: false });
		for (const subject of [owner, viewer, blocked, stranger, ghost]) {
			const a = enabled.tenant(subject);
			const b = disabled.tenant(subject);
			expect(await a.authorize({ resource: project, action: "read" } as never)).toEqual(
				await b.authorize({ resource: project, action: "read" } as never),
			);
			expect(await a.permissions({ resource: project } as never)).toEqual(
				await b.permissions({ resource: project } as never),
			);
			const describedA = await a.describeAccess({ resource: project } as never);
			const describedB = await b.describeAccess({ resource: project } as never);
			expect(describedA.ok).toBe(describedB.ok);
		}
		expect(enabled.limits).toEqual([]);
		expect(enabled.audits).toEqual([]);
		// The fixture's directory never matches invitation recipients.
		expect(await enabled.identity.matchesInvitationRecipient({} as never)).toBe(false);
	});
});

describe("the 2 MiB serialization ceiling", () => {
	const facts: InspectionFacts = Object.freeze({
		inspectionId: "0".repeat(32),
		tenantId,
		actor: owner,
		request: Object.freeze({ resource: project, action: "read", target: viewer }),
		evaluatedAt: START,
		sharingRevision: "1",
		policyVersion: undefined,
		policyDigest: "f".repeat(64),
	});
	const decisionWithRole = (role: string) =>
		Object.freeze({
			allowed: false,
			code: "NOT_GRANTED" as const,
			permission: "project:read",
			trace: Object.freeze([
				Object.freeze({
					outcome: "not_matched" as const,
					effect: "allow" as const,
					role,
					permission: "project:read",
					details: Object.freeze({
						ruleId: "r:0",
						reasonCode: "PERMISSION_MISMATCH" as const,
						condition: Object.freeze({ status: "absent" as const }),
					}),
				}),
			]),
			traceTruncated: false,
			conditionTraceTruncated: false,
		});

	test("applies to the whole EXPLAINED result, inclusive at exactly 2 MiB", () => {
		expect(MAX_INSPECTION_ENVELOPE_BYTES).toBe(2 * 1024 * 1024);
		const base = inspectionEnvelope(facts, decisionWithRole(""));
		if (!base) throw new Error("expected an envelope");
		const baseBytes = Buffer.byteLength(
			JSON.stringify({ ok: true, code: "EXPLAINED", explanation: base }),
			"utf8",
		);
		const fits = MAX_INSPECTION_ENVELOPE_BYTES - baseBytes;
		expect(inspectionEnvelope(facts, decisionWithRole("r".repeat(fits)))).toBeDefined();
		expect(inspectionEnvelope(facts, decisionWithRole("r".repeat(fits + 1)))).toBeUndefined();
	});
});

test("enrolled inspection and audit use the local principal and audit before disclosure", async () => {
	const { attachInheritedEvidence, registerHierarchyReadEntry } =
		await import("../src/hierarchy-runtime.js");
	const fixture = setupInspection();
	const config = fixture.definition.resources.project;
	const state = await fixture.memory.readAccess({
		tenantId,
		resourceId: project.id,
		requiredEligibleSubjects: [],
	});
	if (!state) throw new Error("Missing fixture resource");
	const local = {
		eligible: true,
		subject: owner,
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
	};
	const snapshot = attachInheritedEvidence({ ...state }, {
		readPoint: {
			evaluatedAt: new Date(START).toISOString(),
			inheritingTypes: new Set(["project"]),
		},
		principal: local,
		snapshot: { chain: [{ ref: project, linkRevision: "1" }], owner, memberships: [] },
		runtime: { configurations: () => config },
	} as never);
	registerHierarchyReadEntry(config.adapter, {
		storageClaimable: () => true,
		claimStorage: () => {},
		storageToken: () => fixture.memory,
		async read(input) {
			if (input.audit?.authorized(snapshot))
				return { kind: "inherited", state: snapshot, auditPage: { events: [], exhausted: true } };
			return {
				kind: "inherited",
				state: snapshot,
				...(input.inspection?.authorized(snapshot) ? { targetState: snapshot } : {}),
			};
		},
	});
	expect(
		await fixture.explainAs(owner, { resource: project, subject: owner, action: "read" }),
	).toMatchObject({ ok: true });
	expect(fixture.audits).toHaveLength(1);
	expect(await fixture.tenant(owner).auditHistory({ resource: project, limit: 1 })).toMatchObject({
		ok: true,
	});
	expect(fixture.resolved).toEqual([]);
});

test("enrolled inspection pins evaluation to the snapshot readPoint clock and rejects malformed readPoints", async () => {
	const { attachInheritedEvidence, registerHierarchyReadEntry } =
		await import("../src/hierarchy-runtime.js");
	const fixture = setupInspection({
		clock: { now: () => new Date(START + 2 * HOUR) },
		memberships: [{ subject: viewer, role: "viewer", expiresAt: new Date(START + HOUR) }],
	});
	const config = fixture.definition.resources.project;
	const state = await fixture.memory.readAccess({
		tenantId,
		resourceId: project.id,
		requiredEligibleSubjects: [],
	});
	if (!state) throw new Error("Missing fixture resource");
	const ownerPrincipal = {
		eligible: true,
		subject: owner,
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
	};
	const viewerPrincipal = {
		eligible: true,
		subject: { ...viewer, attributes: { department: SECRETS.department } },
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
	};
	let evaluatedAt = new Date(START).toISOString();
	const memberships = [
		{ scope: project, subject: viewer, role: "viewer", expiresAt: new Date(START + HOUR) },
	];
	registerHierarchyReadEntry(config.adapter, {
		storageClaimable: () => true,
		claimStorage: () => {},
		storageToken: () => fixture.memory,
		async read(input) {
			const actorSnapshot = attachInheritedEvidence({ ...state }, {
				readPoint: { evaluatedAt, inheritingTypes: new Set(["project"]) },
				principal: ownerPrincipal,
				snapshot: { chain: [{ ref: project, linkRevision: "1" }], owner, memberships },
				runtime: { configurations: () => config },
			} as never);
			const targetSnapshot = attachInheritedEvidence({ ...state }, {
				readPoint: { evaluatedAt, inheritingTypes: new Set(["project"]) },
				principal: viewerPrincipal,
				snapshot: { chain: [{ ref: project, linkRevision: "1" }], owner, memberships },
				runtime: { configurations: () => config },
			} as never);
			return {
				kind: "inherited",
				state: actorSnapshot,
				...(input.inspection?.authorized(actorSnapshot) ? { targetState: targetSnapshot } : {}),
			};
		},
	});
	const result = await fixture.explainAs(owner, {
		resource: project,
		subject: viewer,
		action: "read",
	});
	expect(explained(result).decision.code).toBe("ALLOWED");
	expect(fixture.audits).toHaveLength(1);

	evaluatedAt = "not-a-timestamp";
	expect(
		await fixture.explainAs(owner, { resource: project, subject: viewer, action: "read" }),
	).toEqual(unavailable);
	expect(fixture.audits).toHaveLength(1);
});

describe("strict authorize evidence", () => {
	test("captures the trusted context and omits malformed resource identity", async () => {
		const events: import("@rolebook/core").DecisionEvent[] = [];
		const sharing = createSharing({
			...setupInspection().sharingOptions,
			decisionAudit: {
				mode: "strict",
				sink: {
					append: (event) => {
						events.push(event);
					},
				},
			},
		});
		expect(
			await sharing
				.forTenant({ tenantId: "", actor: owner })
				.authorize({ resource: project, action: "read" }),
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		expect(events).toHaveLength(0);
		const tenant = sharing.forTenant({ tenantId, actor: owner });
		const decision = await tenant.authorize({ resource: project, action: "read" });
		expect(events[0]).toMatchObject({
			tenantId,
			actor: owner,
			operation: "read",
			resource: project,
			code: decision.code,
			guarantee: "strict",
		});
		await tenant.authorize({ resource: null as never, action: "read" });
		expect(events[1]?.resource).toBeUndefined();
		expect(events[1]?.code).toBe("NOT_FOUND_OR_DENIED");
	});
	test("releases a decision when the sink has already acknowledged the append", async () => {
		const sharing = createSharing({
			...setupInspection().sharingOptions,
			decisionAudit: {
				mode: "strict",
				deadlineMs: 5,
				sink: {
					append() {
						Bun.sleepSync(10);
					},
				},
			},
		});
		const decision = await sharing
			.forTenant({ tenantId, actor: owner })
			.authorize({ resource: project, action: "read" });
		expect(decision.code).toBe("ALLOWED");
		expect(sharing.decisionAuditMetrics?.errorCount).toBe(0);
	});
	test("fails closed and aborts the sink when its deadline expires", async () => {
		let signal: AbortSignal | undefined;
		const sharing = createSharing({
			...setupInspection().sharingOptions,
			decisionAudit: {
				mode: "strict",
				deadlineMs: 5,
				sink: {
					append: (_event, options) => {
						signal = options.signal;
						return new Promise(() => {});
					},
				},
			},
		});
		await expect(
			sharing
				.forTenant({ tenantId, actor: owner })
				.authorize({ resource: project, action: "read" }),
		).rejects.toMatchObject({ name: "AuditUnavailableError" });
		expect(signal?.aborted).toBe(true);
	});
});

test("strict authorize rejects oversized opted-in attributes before the sink", async () => {
	let calls = 0;
	const sharing = createSharing({
		...setupInspection().sharingOptions,
		decisionAudit: {
			mode: "strict",
			sink: {
				append() {
					calls++;
				},
			},
			allowlistedAttributes: () => ({ note: "é".repeat(4096) }),
		},
	});
	await expect(
		sharing.forTenant({ tenantId, actor: owner }).authorize({ resource: project, action: "read" }),
	).rejects.toMatchObject({ name: "AuditUnavailableError" });
	expect(calls).toBe(0);
	expect(sharing.decisionAuditMetrics?.errorCount).toBe(1);
});
