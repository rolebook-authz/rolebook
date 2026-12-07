/**
 * The effect seal clock is a fresh protected reading after the staged effect.
 * A later, equal, missing, or regressed reading rolls the transaction back
 * and writes no receipt. The resolver void stays on its own fresh clock.
 */
import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	governanceFoundationRequiredGuards,
	readGovernanceFoundationClock,
	type GovernanceFoundationOutcomeLedger,
	type GovernanceFoundationRequest,
	type GovernanceFoundationSealEvidence,
} from "../src/governance-foundation-state.js";
import { governanceBindFlatSessionProof } from "../src/governance-inheritance-proof.js";
import {
	createGovernanceFactAuthority,
	type GovernanceFactSourceQuery,
} from "../src/governance-session-facts.js";
import { createGovernanceRequestId } from "../src/governance.js";
import {
	type GovernanceAttachment,
	type GovernanceBinding,
	type GovernanceCommand,
	type GovernanceRuleSnapshot,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
} from "../src/index.js";
import {
	type GovernanceDirectGate,
	type GovernanceSession,
} from "../src/internal/transaction-runtime.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const project = { type: "project", id: "project-a" } as const;
const CLAIM = 5_000;
const PRE = 5_100;
const POST = 5_400;
const TTL = 1_000;
const DEADLINE = CLAIM + TTL;
const RULE: GovernanceRuleSnapshot = {
	policyRevision: "policy-1",
	tenantRoleRevision: "roles-1",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

const identity = {
	async resolvePrincipal(input: { tenantId: string; subject: { type: string; id: string } }) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

const createdAuthority = createGovernanceFactAuthority({ identity: "absent", resource: "absent" });
if (createdAuthority === "unavailable") throw new Error("fact authority");
const modeledAuthority = createdAuthority;

function modeledFactSources(query: GovernanceFactSourceQuery) {
	const boundRoles: string[] = [];
	if (query.command === "transferOwnership") boundRoles.push("project_owner");
	for (const sharingRole of query.sharingRoles) {
		const policyRole = sharingRole === "viewer" ? "project_viewer" : undefined;
		if (policyRole === undefined) return "unavailable" as const;
		boundRoles.push(policyRole);
	}
	if (boundRoles.length === 0) return "unavailable" as const;
	return {
		policy,
		authority: modeledAuthority,
		managementPermission: "project:manage",
		boundRoles,
	};
}

function sealFor(
	request: GovernanceFoundationRequest,
	now: number,
	expiries?: readonly number[],
): GovernanceFoundationSealEvidence {
	if (request.state === "open") governanceBindFlatSessionProof(request);
	const parties = request.decisions.map((decision) => {
		const approver = { type: decision.approver.type, id: decision.approver.id };
		const names = governanceFoundationRequiredGuards(request.payload.command, "approver") ?? [];
		const guards: Record<string, string> = {};
		for (const name of names) guards[name] = approver.id === carol.id ? "ALLOWED" : "NOT_GRANTED";
		return {
			approver,
			closure: [approver],
			eligibility: "eligible" as const,
			guards,
		};
	});
	const pair = request.policyRolePair;
	return {
		now: readGovernanceFoundationClock(() => now),
		...(expiries === undefined ? {} : { expiries }),
		policy: {
			pair: {
				policyRevision: pair.policyRevision,
				tenantRoleRevision: pair.tenantRoleRevision,
				governanceRuleId: pair.governanceRuleId,
				governanceRuleRevision: pair.governanceRuleRevision,
			},
			threshold: request.threshold,
		},
		current: {
			incarnation: request.payload.resource.incarnation,
			prior: structuredClone(request.payload.prior),
		},
		target: { eligibility: "eligible", kind: "user" },
		parties,
	};
}

type ClockStep = number | "unavailable";
type Trace = { op: "now" | "effect" | "save"; at?: ClockStep; state?: string };

function attached(client: {
	readonly governance?: {
		request: (command: GovernanceCommand) => Promise<{ readonly status: string }>;
		approve: (requestId: string) => Promise<{ readonly status: string }>;
		apply: (requestId: string) => Promise<{ readonly status: string }>;
		resolve: (requestId: string) => Promise<{ readonly status: string }>;
	};
}) {
	const governance = client.governance;
	if (governance === undefined) throw new Error("governance is not attached");
	return governance;
}

function harness(
	reliedExpiries?: readonly number[],
	options: { readonly terminal?: boolean } = {},
) {
	const gate: GovernanceDirectGate = { beforeMutation: () => "required" };
	const binding: GovernanceBinding = { executor: {}, identity };
	const memory = createMemorySharingAdapter({
		governanceGate: gate,
		governanceBinding: binding,
	});
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project),
		owner,
	});
	let committed = new Map<
		string,
		{ request: GovernanceFoundationRequest; ledger: GovernanceFoundationOutcomeLedger }
	>();
	let effects = 0;
	const trace: Trace[] = [];
	/** The resource as the locked view reads it: live, gone, or unreadable. */
	const resource = { state: "live" as "live" | "absent" | "unreadable" };
	const clock = {
		phase: "stable" as "stable" | "effect",
		pre: PRE,
		post: POST as ClockStep,
		sealAt: PRE,
		entered: false,
	};
	const readClock = (): ClockStep => {
		if (clock.phase === "stable") return CLAIM;
		return clock.entered ? clock.post : clock.pre;
	};
	const attachment: GovernanceAttachment = {
		binding,
		gate,
		requestTtlMs: TTL,
		async run(context, work) {
			const draft = new Map(committed);
			let staged = false;
			const session: GovernanceSession = {
				async now() {
					const at = readClock();
					if (clock.phase === "effect") trace.push({ op: "now", at });
					return at;
				},
				async restoreEpoch() {
					return "epoch-1";
				},
				async governingRule() {
					return RULE;
				},
				async callerEligibility() {
					return "eligible";
				},
				async callerClosure() {
					return [{ type: context.actor.type, id: context.actor.id }];
				},
				async ownerTransferGuards() {
					return "unavailable";
				},
				async load(requestId) {
					const held = draft.get(requestId);
					return held ? { request: held.request, ledger: held.ledger } : "absent";
				},
				async save(request, ledger) {
					if (clock.phase === "effect") trace.push({ op: "save", state: request.state });
					draft.set(request.requestId, { request, ledger });
					return "ok";
				},
				async commitEffect(_request, _approvers, expiries) {
					expect(expiries).toEqual(reliedExpiries);
					clock.entered = true;
					trace.push({ op: "effect" });
					staged = true;
					return "applied";
				},
				async sealEvidence(request) {
					if (resource.state !== "live") return "unavailable";
					return sealFor(request, clock.sealAt, reliedExpiries);
				},
				...(options.terminal
					? {
							async terminalEvidence(request: GovernanceFoundationRequest) {
								if (resource.state === "unreadable") return "unavailable" as const;
								const evidence = sealFor(request, clock.sealAt, reliedExpiries);
								return resource.state === "absent"
									? { ...evidence, current: "absent" as const }
									: evidence;
							},
						}
					: {}),
				async factSources(query) {
					return modeledFactSources(query);
				},
			};
			const outcome = await work(session);
			if (outcome.commit) {
				committed = draft;
				if (staged) effects += 1;
			}
			return outcome.result;
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter: memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
		governance: attachment,
	});
	const tenant = (actor: { readonly type: string; readonly id: string }) =>
		sharing.forTenant({ tenantId, actor });
	return {
		owner: tenant(owner),
		carol: tenant(carol),
		mint: (actor: { readonly type: string; readonly id: string }) =>
			createGovernanceRequestId({ tenantId, actor }),
		trace,
		clock,
		resource,
		effects: () => effects,
		held: (id: string) => {
			const row = committed.get(id);
			if (!row) throw new Error("missing request");
			return row;
		},
	};
}

function grant(requestId: string, expiresAt: number | null = null): GovernanceCommand {
	return {
		kind: "grantRole",
		requestId,
		resource: { type: "project", id: project.id, incarnation: "inc-1" },
		target: { type: "user", id: viewer.id },
		role: "viewer",
		expiresAt,
		prior: { kind: "absent" },
	};
}

async function approved(expiresAt: number | null = null) {
	const box = harness();
	const id = box.mint(owner);
	expect(await attached(box.owner).request(grant(id, expiresAt))).toEqual({ status: "PENDING" });
	expect(await attached(box.carol).approve(id)).toEqual({ status: "PENDING" });
	box.trace.length = 0;
	box.clock.phase = "effect";
	return { box, id };
}

test("a stepped protected clock seals the receipt at the post-effect time", async () => {
	const { box, id } = await approved();
	expect(await attached(box.owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(box.trace).toEqual([
		{ op: "now", at: PRE },
		{ op: "effect" },
		{ op: "now", at: POST },
		{ op: "save", state: "applied" },
	]);
	expect(box.effects()).toBe(1);
	const held = box.held(id);
	expect(held.request.state).toBe("applied");
	expect(held.ledger).toMatchObject([{ kind: "receipt" }]);
	box.trace.length = 0;
	box.clock.entered = false;
	box.clock.pre = DEADLINE;
	box.clock.post = DEADLINE;
	expect(await attached(box.owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(box.trace).toEqual([]);
	expect(box.effects()).toBe(1);
	expect(await attached(box.owner).resolve(id)).toEqual({ status: "APPLIED" });
	expect(box.effects()).toBe(1);
	expect(box.trace).toEqual([{ op: "now", at: DEADLINE }]);
});

test("deadline equality, a later clock, regression, or a missing clock rolls the effect back", async () => {
	for (const post of [DEADLINE, DEADLINE + 1, PRE - 1, "unavailable"] as const) {
		const { box, id } = await approved();
		box.clock.post = post;
		expect(await attached(box.owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
		expect(box.trace).toEqual([{ op: "now", at: PRE }, { op: "effect" }, { op: "now", at: post }]);
		expect(box.effects()).toBe(0);
		expect(box.held(id).request.state).toBe("open");
		expect(box.held(id).ledger).toHaveLength(0);
	}
});

test("an expired pre-effect clock voids through the resolver and does not stage an effect", async () => {
	const box = harness();
	const id = box.mint(owner);
	expect(await attached(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	box.trace.length = 0;
	box.clock.phase = "effect";
	box.clock.pre = DEADLINE;
	box.clock.sealAt = DEADLINE;
	expect(await attached(box.owner).apply(id)).toEqual({ status: "VOID" });
	expect(box.trace).toEqual([
		{ op: "now", at: DEADLINE },
		{ op: "save", state: "void" },
	]);
	expect(box.effects()).toBe(0);
	expect(box.held(id).ledger).toMatchObject([{ kind: "void" }]);
	box.trace.length = 0;
	expect(await attached(box.owner).resolve(id)).toEqual({ status: "VOID" });
	expect(box.effects()).toBe(0);
	expect(box.trace).toEqual([{ op: "now", at: DEADLINE }]);
});

test("the same fresh instant before the deadline is a valid seal time", async () => {
	const { box, id } = await approved();
	box.clock.post = PRE;
	expect(await attached(box.owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(box.trace).toEqual([
		{ op: "now", at: PRE },
		{ op: "effect" },
		{ op: "now", at: PRE },
		{ op: "save", state: "applied" },
	]);
	expect(box.effects()).toBe(1);
});

test("a relied authority expiry at receipt equality rolls back, while no unrelated expiry is sent", async () => {
	const expiry = POST;
	const box = harness([expiry]);
	const id = box.mint(owner);
	expect(await attached(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	expect(await attached(box.carol).approve(id)).toEqual({ status: "PENDING" });
	box.clock.phase = "effect";
	expect(await attached(box.owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(box.effects()).toBe(0);
	expect(box.held(id).request.state).toBe("open");
	// A separate harness with no evidence dependency is the unrelated-membership control.
	const unrelated = await approved();
	expect(await attached(unrelated.box.owner).apply(unrelated.id)).toEqual({ status: "APPLIED" });
});

test("a membership expiry that is not in the future is refused at request time and stores nothing", async () => {
	for (const expiresAt of [0, CLAIM - 1, CLAIM]) {
		const box = harness();
		const id = box.mint(owner);
		expect(await attached(box.owner).request(grant(id, expiresAt))).toEqual({ status: "REFUSED" });
		expect(() => box.held(id)).toThrow("missing request");
	}
});

test("a membership expiry passed by apply is refused terminally before any effect is staged", async () => {
	for (const expiresAt of [CLAIM + 1, PRE]) {
		const { box, id } = await approved(expiresAt);
		expect(await attached(box.owner).apply(id)).toEqual({ status: "REFUSED" });
		expect(box.trace).toEqual([
			{ op: "now", at: PRE },
			{ op: "save", state: "refused" },
		]);
		expect(box.effects()).toBe(0);
		expect(box.held(id).request).toMatchObject({ state: "refused", refusal: "INVALID_REQUEST" });
		expect(box.held(id).ledger).toHaveLength(0);
		expect(await attached(box.owner).apply(id)).toEqual({ status: "REFUSED" });
		expect(box.effects()).toBe(0);
	}
});

test("a membership expiry passed at the receipt instant rolls the staged effect back", async () => {
	for (const expiresAt of [PRE + 1, POST]) {
		const { box, id } = await approved(expiresAt);
		expect(await attached(box.owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
		expect(box.trace).toEqual([{ op: "now", at: PRE }, { op: "effect" }, { op: "now", at: POST }]);
		expect(box.effects()).toBe(0);
		expect(box.held(id).request.state).toBe("open");
		expect(box.held(id).ledger).toHaveLength(0);
	}
});

test("a grant applied before its membership expiry replays APPLIED after it passes", async () => {
	const { box, id } = await approved(POST + 1);
	expect(await attached(box.owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(box.effects()).toBe(1);
	box.trace.length = 0;
	box.clock.entered = false;
	box.clock.pre = POST + 1;
	box.clock.post = POST + 1;
	expect(await attached(box.owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(box.trace).toEqual([]);
	expect(box.effects()).toBe(1);
	expect(box.held(id).ledger).toMatchObject([{ kind: "receipt" }]);
});

test("a resource with no live incarnation is refused as a stale one, and nobody stands on it", async () => {
	const box = harness(undefined, { terminal: true });
	const id = box.mint(owner);
	expect(await attached(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	// Unreadable is not absent: a decider whose standing cannot be read stays retryable.
	box.resource.state = "unreadable";
	expect(await attached(box.carol).approve(id)).toEqual({ status: "UNAVAILABLE" });
	expect(await attached(box.owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(box.held(id).request.state).toBe("open");
	// Gone: a decider is answered as one without standing, and the request closes as a stale one.
	box.resource.state = "absent";
	expect(await attached(box.carol).approve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(box.held(id).request.decisions).toHaveLength(0);
	expect(await attached(box.owner).apply(id)).toEqual({ status: "REFUSED" });
	expect(box.held(id).request).toMatchObject({
		state: "refused",
		refusal: "INCARNATION_MISMATCH",
	});
	expect(box.effects()).toBe(0);
});
