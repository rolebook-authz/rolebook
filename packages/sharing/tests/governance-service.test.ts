/**
 * ROLEBOOK-74 public façade and the memory adapter's in-transaction direct gate.
 * PostgreSQL and SQLite call the same helper after idempotency replay and before any
 * effect write; this file does not open a database.
 *
 * The test session is the production `GovernanceSession` contract. Seal evidence is
 * supplied by that session. The façade does not invent an allow.
 */
import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	applyGovernanceFoundationSealDecision,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	governanceFoundationExecutionKey,
	governanceFoundationRequiredGuards,
	governanceFoundationTransferInitiation,
	readGovernanceFoundationClock,
	type GovernanceFoundationOutcomeLedger,
	type GovernanceFoundationRequest,
	type GovernanceFoundationSealEvidence,
} from "../src/governance-foundation-state.js";
import { GOVERNANCE_FOUNDATION_LIMITS } from "../src/governance-foundation-types.js";
import { governanceBindFlatSessionProof } from "../src/governance-inheritance-proof.js";
import {
	createGovernanceFactAuthority,
	type GovernanceFactSourceQuery,
} from "../src/governance-session-facts.js";
import { createGovernanceRequestId } from "../src/governance.js";
import {
	GOVERNANCE_PUBLIC_STATUSES,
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
	type GovernanceDirectAnswer,
	type GovernanceDirectCommand,
	type GovernanceDirectGate,
	type GovernanceSession,
	refuseGovernedDirectMutation,
	sameGovernanceBinding,
} from "../src/internal/transaction-runtime.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const stranger = { type: "user", id: "stranger" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const project = { type: "project", id: "project-a" } as const;

function mint(
	actor: { readonly type: string; readonly id: string } = owner,
	tenant = tenantId,
): string {
	return createGovernanceRequestId({ tenantId: tenant, actor });
}

const forOwner = () => mint(owner);
const forCarol = () => mint(carol);
const forStranger = () => mint(stranger);
const NOW = 1_000_000;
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

const modeledAuthority = createGovernanceFactAuthority({ identity: "absent", resource: "absent" });
if (modeledAuthority === "unavailable") throw new Error("fact authority");
const absentFacts = modeledAuthority;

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
		authority: absentFacts,
		managementPermission: "project:manage",
		boundRoles,
	};
}

type GateMode = "clear" | "required" | "unavailable" | "throw" | "garbage" | "later";
type Eligibility = "eligible" | "ineligible" | "unavailable";

function requireGovernance(client: {
	readonly governance?: {
		request: (command: GovernanceCommand) => Promise<{ readonly status: string }>;
		approve: (requestId: string) => Promise<{ readonly status: string }>;
		reject: (requestId: string) => Promise<{ readonly status: string }>;
		cancel: (requestId: string) => Promise<{ readonly status: string }>;
		apply: (requestId: string) => Promise<{ readonly status: string }>;
		resolve: (requestId: string) => Promise<{ readonly status: string }>;
	};
}) {
	const governance = client.governance;
	if (governance === undefined) throw new Error("governance is not attached");
	return governance;
}

function grant(requestId: string, role = "viewer"): GovernanceCommand {
	return {
		kind: "grantRole",
		requestId,
		resource: { type: "project", id: project.id, incarnation: "inc-1" },
		target: { type: "user", id: viewer.id },
		role,
		expiresAt: null,
		prior: { kind: "absent" },
	};
}

function transfer(requestId: string): GovernanceCommand {
	return {
		kind: "transferOwnership",
		requestId,
		resource: { type: "project", id: project.id, incarnation: "inc-1" },
		target: { type: "user", id: viewer.id },
		formerOwner: { mode: "none" },
		prior: {
			kind: "ownership",
			owner: { type: "user", id: owner.id },
			ownershipRevision: "rev-1",
		},
	};
}

function sealFor(
	request: GovernanceFoundationRequest,
	now: number,
	admits: (approverId: string) => boolean = (approverId) => approverId === carol.id,
): GovernanceFoundationSealEvidence {
	governanceBindFlatSessionProof(request);
	const mode = governanceFoundationTransferInitiation(request);
	const witnessed =
		request.payload.command === "transferOwnership" ? request.payload.prior.owner : undefined;
	const parties = request.decisions.map((decision) => {
		const approver = { type: decision.approver.type, id: decision.approver.id };
		const sponsor =
			mode === "owner_sponsor" &&
			witnessed !== undefined &&
			witnessed.type === approver.type &&
			witnessed.id === approver.id;
		const names =
			governanceFoundationRequiredGuards(
				request.payload.command,
				sponsor ? "sponsor" : "approver",
			) ?? [];
		const allowed = admits(approver.id);
		const guards: Record<string, string> = {};
		for (const name of names) guards[name] = allowed ? "ALLOWED" : "NOT_GRANTED";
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
		...(request.payload.command === "revokeMember"
			? {
					revokedRole: {
						role: request.payload.prior.role,
						policyRolePair: {
							policyRevision: pair.policyRevision,
							tenantRoleRevision: pair.tenantRoleRevision,
							governanceRuleId: pair.governanceRuleId,
							governanceRuleRevision: pair.governanceRuleRevision,
						},
						closure: [{ role: request.payload.prior.role, effects: ["allow"] }],
					},
				}
			: {}),
		...(mode === "owner_consent"
			? {
					owner: {
						eligibility: "eligible" as const,
						guards: {
							"management.ownership": "ALLOWED",
							"ownership.post_state": "ALLOWED",
						},
					},
				}
			: {}),
		parties,
	};
}
function createStore(binding: GovernanceBinding, gate: GovernanceDirectGate) {
	let committed = new Map<
		string,
		{ request: GovernanceFoundationRequest; ledger: GovernanceFoundationOutcomeLedger }
	>();
	let effects = 0;
	const controls = {
		eligibility: new Map<string, Eligibility>(),
		qualified: new Set<string>([carol.id]),
		rule: RULE as GovernanceRuleSnapshot | "clear" | "unavailable",
		now: NOW as number | "unavailable",
		epoch: "epoch-1" as string | "pending" | "unavailable",
		guards: {
			eligibility: "eligible" as Eligibility,
			guards: {
				"management.ownership": "ALLOWED",
				"ownership.post_state": "ALLOWED",
			},
		} as
			| { readonly eligibility: Eligibility; readonly guards: Record<string, string> }
			| "unavailable",
		guardReads: 0,
		ruleReads: 0,
		evidenceReads: 0,
		effectReads: 0,
		saves: 0,
		seal: "ready" as "ready" | "unavailable",
		effect: "applied" as "applied" | "unavailable" | "conflict",
		throwOnLoad: false,
		inspected: [] as [string, string][],
		effects: () => effects,
		held: (id: string) => committed.get(id),
		plant(
			request: GovernanceFoundationRequest,
			ledger: GovernanceFoundationOutcomeLedger = EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
		) {
			committed.set(request.requestId, { request, ledger });
		},
	};
	const attachment: GovernanceAttachment = {
		binding,
		gate,
		requestTtlMs: 60_000,
		async run(context, work) {
			const draft = new Map(committed);
			let staged = false;
			const session: GovernanceSession = {
				async now() {
					return controls.now;
				},
				async restoreEpoch() {
					return controls.epoch;
				},
				async governingRule() {
					controls.ruleReads += 1;
					return controls.rule;
				},
				async callerEligibility() {
					return controls.eligibility.get(context.actor.id) ?? "eligible";
				},
				async callerClosure() {
					return [{ type: context.actor.type, id: context.actor.id }];
				},
				async ownerTransferGuards() {
					controls.guardReads += 1;
					return controls.guards;
				},
				async load(requestId) {
					if (controls.throwOnLoad) throw new Error("unreadable");
					const held = draft.get(requestId);
					return held ? { request: held.request, ledger: held.ledger } : "absent";
				},
				async save(request, ledger) {
					controls.saves += 1;
					const existing = draft.get(request.requestId);
					if (existing && existing.request.payloadDigest !== request.payloadDigest)
						return "conflict";
					draft.set(request.requestId, { request, ledger });
					return "ok";
				},
				async commitEffect() {
					controls.effectReads += 1;
					if (controls.effect === "applied") staged = true;
					return controls.effect;
				},
				async sealEvidence(request) {
					controls.evidenceReads += 1;
					if (controls.seal === "unavailable" || controls.now === "unavailable")
						return "unavailable";
					return sealFor(request, controls.now, (approverId) => controls.qualified.has(approverId));
				},
				async factSources(query) {
					return modeledFactSources(query);
				},
				async scanRequestIds() {
					return { requestIds: [...draft.keys()].sort(), exhausted: true };
				},
				async governanceInspect(resource, permission) {
					controls.inspected.push([resource.id, permission]);
					return "denied";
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
	return { attachment, controls };
}

function harness(attach = true, allowLeave = false) {
	const calls: GovernanceDirectCommand[] = [];
	let sawTransaction = false;
	let mode: GateMode = "required";
	const gate: GovernanceDirectGate = {
		beforeMutation(transaction, command) {
			sawTransaction = transaction !== null && typeof transaction === "object";
			calls.push(command);
			if (mode === "throw") throw new Error("gate down");
			if (mode === "garbage") return "sideways" as GovernanceDirectAnswer;
			if (mode === "later") return Promise.resolve("required" as const);
			return mode;
		},
	};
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
	const { attachment, controls } = createStore(binding, gate);
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					allowLeave,
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
						governanceInspect: "project:manage",
					},
					adapter: memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
		...(attach ? { governance: attachment } : {}),
	});
	const tenant = (actor: { readonly type: string; readonly id: string }) =>
		sharing.forTenant({ tenantId, actor });
	return {
		calls,
		sawTransaction: () => sawTransaction,
		setMode: (next: GateMode) => {
			mode = next;
		},
		controls,
		tenant,
		owner: tenant(owner),
		carol: tenant(carol),
		stranger: tenant(stranger),
	};
}

test("public statuses are the eight fixed strings", () => {
	expect([...GOVERNANCE_PUBLIC_STATUSES]).toEqual([
		"PENDING",
		"APPROVED",
		"REJECTED",
		"APPLIED",
		"VOID",
		"REFUSED",
		"UNAVAILABLE",
		"UNKNOWN_REQUEST",
	]);
	expect(sameGovernanceBinding({ executor: {}, identity }, { executor: {}, identity })).toBe(false);
});

test("the direct gate stays synchronous unless the gate itself returns a promise", async () => {
	const input = {
		tenantId,
		resourceId: project.id,
		mutation: { kind: "grantRole" },
	};
	const refused = refuseGovernedDirectMutation(
		{
			beforeMutation() {
				return "required";
			},
		},
		{ tx: 1 },
		input,
	);
	expect(refused).toEqual({ status: "invalid", reason: "governance_required" });
	expect(refused).not.toBeInstanceOf(Promise);
	expect(
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					return "clear";
				},
			},
			{},
			input,
		),
	).toBeUndefined();
	expect(
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					throw new Error("down");
				},
			},
			{},
			input,
		),
	).toEqual({ status: "invalid", reason: "governance_required" });
	const calls: string[] = [];
	expect(
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					calls.push("asked");
					return "required";
				},
			},
			{},
			{ ...input, mutation: { kind: "issueInvitation" } },
		),
	).toBeUndefined();
	expect(calls).toEqual([]);
	const pending = refuseGovernedDirectMutation(
		{
			beforeMutation() {
				return Promise.reject(new Error("down"));
			},
		},
		{},
		input,
	);
	expect(pending).toBeInstanceOf(Promise);
	expect(await pending).toEqual({ status: "invalid", reason: "governance_required" });
});

test("a governed direct command refuses inside the adapter and writes nothing", async () => {
	const { owner, calls, sawTransaction, setMode } = harness(false);
	expect(owner.governance).toBeUndefined();
	for (const command of [
		{
			kind: "grantRole" as const,
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "g-1",
		},
		{
			kind: "changeRole" as const,
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "c-1",
		},
		{ kind: "revokeMember" as const, resource: project, subject: viewer, idempotencyKey: "r-1" },
		{ kind: "transferOwnership" as const, resource: project, to: viewer, idempotencyKey: "t-1" },
	] as const) {
		expect(await owner.execute(command)).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
	}
	expect(calls.map((call) => call.kind)).toEqual([
		"grantRole",
		"changeRole",
		"revokeMember",
		"transferOwnership",
	]);
	expect(calls[0]).toEqual({ tenantId, resourceId: project.id, kind: "grantRole" });
	expect(sawTransaction()).toBe(true);
	const invited = await owner.execute({
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "subject", subject: viewer },
		role: "viewer",
		expiresAt: new Date(Date.now() + 60_000),
		idempotencyKey: "invite-1",
	});
	expect(invited).toMatchObject({ ok: true, code: "APPLIED" });
	expect(calls).toHaveLength(4);
	setMode("clear");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "g-1",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
});

test("leave observes removal governance and replays after losing access", async () => {
	const { owner, calls, setMode, tenant } = harness(false, true);
	setMode("clear");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant",
		}),
	).toMatchObject({ ok: true });
	const member = tenant(viewer);
	const leave = { kind: "leave", resource: project, idempotencyKey: "leave" } as const;
	setMode("required");
	expect(await member.execute(leave)).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
	expect(calls.at(-1)).toEqual({ tenantId, resourceId: project.id, kind: "revokeMember" });
	setMode("clear");
	expect(await member.execute(leave)).toMatchObject({ ok: true, code: "APPLIED" });
	setMode("required");
	expect(await member.execute(leave)).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
	expect(calls).toHaveLength(3);
});

test("replay answers before the gate, and a throwing or unreadable gate refuses", async () => {
	const { owner, calls, setMode } = harness(false);
	setMode("clear");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	expect(calls).toHaveLength(1);
	setMode("required");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		}),
	).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
	expect(calls).toHaveLength(1);
	setMode("throw");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: carol,
			role: "viewer",
			idempotencyKey: "grant-carol",
		}),
	).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
	setMode("garbage");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: stranger,
			role: "viewer",
			idempotencyKey: "grant-stranger",
		}),
	).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
	setMode("later");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: { type: "user", id: "later" },
			role: "viewer",
			idempotencyKey: "grant-later",
		}),
	).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
	setMode("clear");
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: carol,
			role: "viewer",
			idempotencyKey: "grant-carol",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
});

test("a mismatched attachment fails construction", () => {
	const gate: GovernanceDirectGate = { beforeMutation: () => "clear" };
	const other: GovernanceDirectGate = { beforeMutation: () => "clear" };
	const binding: GovernanceBinding = { executor: {}, identity };
	const memory = createMemorySharingAdapter({ governanceGate: gate, governanceBinding: binding });
	const resources = {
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
	} as const;
	const definition = defineSharing({ policy, resources });
	const base = {
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
	};
	const run = async () => {
		throw new Error("attachment ran");
	};
	expect(() =>
		createSharing({ ...base, governance: { binding, gate: other, requestTtlMs: 60_000, run } }),
	).toThrow(TypeError);
	expect(() =>
		createSharing({
			...base,
			governance: {
				binding: { executor: {}, identity: {} },
				gate,
				requestTtlMs: 60_000,
				run,
			},
		}),
	).toThrow(TypeError);
	expect(() =>
		createSharing({ ...base, governance: { binding, gate, requestTtlMs: 0, run } }),
	).toThrow(TypeError);
});

test("request, privacy, cancel and digest conflict are status-only", async () => {
	const {
		owner: ownerSharing,
		carol: carolSharing,
		stranger: strangerSharing,
		controls,
	} = harness();
	const id = forOwner();
	const pending = await requireGovernance(ownerSharing).request(grant(id));
	expect(pending).toEqual({ status: "PENDING" });
	expect(Object.keys(pending)).toEqual(["status"]);
	expect(JSON.stringify(pending)).toBe('{"status":"PENDING"}');
	expect(await requireGovernance(ownerSharing).request(grant(id))).toEqual({
		status: "PENDING",
	});
	expect(await requireGovernance(ownerSharing).request(grant(id, "editor"))).toEqual({
		status: "REFUSED",
	});
	expect(await requireGovernance(ownerSharing).resolve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(strangerSharing).resolve(id)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	controls.eligibility.set(stranger.id, "ineligible");
	expect(await requireGovernance(strangerSharing).resolve(id)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	controls.eligibility.set(owner.id, "unavailable");
	expect(await requireGovernance(ownerSharing).resolve(id)).toEqual({ status: "UNAVAILABLE" });
	controls.eligibility.delete(owner.id);
	expect(await requireGovernance(ownerSharing).approve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carolSharing).approve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carolSharing).approve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carolSharing).cancel(id)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(ownerSharing).resolve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(ownerSharing).cancel(id)).toEqual({ status: "REFUSED" });
	expect(await requireGovernance(ownerSharing).resolve(id)).toEqual({ status: "REFUSED" });
	expect(await requireGovernance(carolSharing).resolve(id)).toEqual({ status: "REFUSED" });
	controls.rule = "clear";
	expect(await requireGovernance(ownerSharing).request(grant(forOwner()))).toEqual({
		status: "REFUSED",
	});
	controls.rule = "unavailable";
	expect(await requireGovernance(ownerSharing).request(grant(forOwner()))).toEqual({
		status: "UNAVAILABLE",
	});
	controls.rule = RULE;
	controls.now = "unavailable";
	expect(await requireGovernance(ownerSharing).request(grant(forOwner()))).toEqual({
		status: "UNAVAILABLE",
	});
	controls.now = NOW;
	controls.epoch = "pending";
	expect(await requireGovernance(ownerSharing).request(grant(forOwner()))).toEqual({
		status: "UNAVAILABLE",
	});
	controls.epoch = "epoch-1";
	controls.eligibility.set(owner.id, "ineligible");
	expect(await requireGovernance(ownerSharing).request(grant(forOwner()))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	controls.eligibility.delete(owner.id);
	expect(
		await requireGovernance(ownerSharing).request({ ...grant(forOwner()), requestId: "" }),
	).toEqual({
		status: "REFUSED",
	});
	controls.throwOnLoad = true;
	expect(await requireGovernance(ownerSharing).resolve(id)).toEqual({ status: "UNAVAILABLE" });
});

test("owner consent is payload-bound and does not fall back to sponsor mode", async () => {
	const { owner, carol, controls } = harness();
	const id = forOwner();
	const reads = () => controls.guardReads;
	expect(await requireGovernance(owner).request(transfer(forOwner()))).toEqual({
		status: "PENDING",
	});
	expect(reads()).toBe(1);
	expect(await requireGovernance(carol).request(transfer(forCarol()))).toEqual({
		status: "PENDING",
	});
	expect(reads()).toBe(1);
	controls.guards = "unavailable";
	expect(await requireGovernance(owner).request(transfer(id))).toEqual({
		status: "UNAVAILABLE",
	});
	expect(await requireGovernance(owner).resolve(id)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
});

test("apply reports APPLIED only after the effect and the receipt commit together", async () => {
	const { owner, carol, stranger, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "PENDING" });
	expect(controls.effects()).toBe(0);
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
	controls.seal = "unavailable";
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effects()).toBe(0);
	expect(await requireGovernance(owner).resolve(id)).toEqual({ status: "PENDING" });
	controls.seal = "ready";
	controls.effect = "unavailable";
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effects()).toBe(0);
	expect(await requireGovernance(owner).resolve(id)).toEqual({ status: "PENDING" });
	controls.effect = "applied";
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(controls.effects()).toBe(1);
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "APPLIED" });
	expect(controls.effects()).toBe(1);
	expect(await requireGovernance(owner).resolve(id)).toEqual({ status: "APPLIED" });
	expect(await requireGovernance(carol).resolve(id)).toEqual({ status: "APPLIED" });
	expect(await requireGovernance(stranger).resolve(id)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(
		await owner.execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "direct-after-facade",
		}),
	).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
});

test("a qualified rejection seals without an effect", async () => {
	const { owner, carol, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carol).reject(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "REJECTED" });
	expect(controls.effects()).toBe(0);
	expect(await requireGovernance(owner).resolve(id)).toEqual({ status: "REJECTED" });
});

test("malformed resource and prior are terminal REFUSED", async () => {
	const { owner: ownerSharing, controls } = harness();
	const governance = requireGovernance(ownerSharing);
	controls.epoch = "unavailable";
	const before = controls.ruleReads;
	expect(
		await governance.request({
			...grant(forOwner()),
			resource: undefined,
		} as unknown as GovernanceCommand),
	).toEqual({ status: "REFUSED" });
	expect(
		await governance.request({
			...grant(forOwner()),
			prior: undefined,
		} as unknown as GovernanceCommand),
	).toEqual({ status: "REFUSED" });
	expect(
		await governance.request({
			...grant(forOwner()),
			resource: { type: 1, id: project.id, incarnation: "inc-1" },
		} as unknown as GovernanceCommand),
	).toEqual({ status: "REFUSED" });
	expect(controls.ruleReads).toBe(before);
	controls.eligibility.set(owner.id, "ineligible");
	expect(
		await governance.request({
			...grant(forOwner()),
			resource: undefined,
		} as unknown as GovernanceCommand),
	).toEqual({ status: "UNKNOWN_REQUEST" });
	controls.eligibility.set(owner.id, "unavailable");
	expect(
		await governance.request({
			...grant(forOwner()),
			prior: undefined,
		} as unknown as GovernanceCommand),
	).toEqual({ status: "UNAVAILABLE" });
	expect(controls.ruleReads).toBe(before);
});

test("duplicate ids do not disclose another caller request", async () => {
	const { owner, stranger } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(stranger).request(grant(id, "editor"))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(stranger).request(grant(id))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(owner).resolve(id)).toEqual({ status: "PENDING" });
});

test("unknown external ids cannot approve or exhaust decisions", async () => {
	const { owner, carol, stranger, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({ status: "PENDING" });
	const saves = controls.saves;
	expect(await requireGovernance(stranger).approve("missing-req")).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(stranger).approve("")).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(stranger).reject("x".repeat(200))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(stranger).cancel("")).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(stranger).apply("")).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(stranger).resolve("")).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(controls.saves).toBe(saves);
	expect(controls.evidenceReads).toBe(0);
	expect(controls.effectReads).toBe(0);
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
});

test("execution key is domain-separated from the caller request id", async () => {
	const { owner, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({ status: "PENDING" });
	const stored = controls.held(id);
	if (!stored || stored.request.execution === null) throw new Error("execution missing");
	expect(stored.request.execution.executionKey).toBe(
		governanceFoundationExecutionKey(tenantId, id),
	);
	expect(stored.request.execution.executionKey).not.toBe(id);
	expect(stored.request.execution.attempt).toBe(0);
});

test("a receipt stored under the request id is not already applied", async () => {
	const { owner, carol, controls } = harness();
	const id = forOwner();
	const governance = requireGovernance(owner);
	expect(await governance.request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
	const stored = controls.held(id);
	if (!stored || stored.request.execution === null) throw new Error("request missing");
	expect(stored.request.execution.executionKey).not.toBe(id);
	controls.plant(stored.request, [
		{
			tenantId,
			executionKey: id,
			attempt: 0,
			kind: "receipt",
			requestId: id,
			payloadDigest: stored.request.payloadDigest,
		},
	]);
	expect(await governance.apply(id)).toEqual({ status: "APPLIED" });
	expect(controls.effectReads).toBe(1);
	const applied = controls.held(id);
	if (!applied || applied.request.execution === null) throw new Error("execution missing");
	const executionKey = applied.request.execution.executionKey;
	expect(
		applied.ledger.some((row) => row.executionKey === executionKey && row.kind === "receipt"),
	).toBe(true);
});

test("a conflicting effect does not record a receipt", async () => {
	const { owner, carol, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({
		status: "PENDING",
	});
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
	controls.effect = "conflict";
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effectReads).toBe(1);
	expect(controls.effects()).toBe(0);
	const stored = controls.held(id);
	if (!stored) throw new Error("request missing");
	expect(stored.request.state).toBe("open");
	expect(stored.ledger).toHaveLength(0);
});

test("a sealed request reacquires evidence before the effect", async () => {
	const { owner, carol, controls } = harness();
	const id = forOwner();
	const governance = requireGovernance(owner);
	expect(await governance.request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
	const stored = controls.held(id);
	if (!stored || stored.request.execution === null) throw new Error("request missing");
	const decision = evaluateGovernanceFoundationSeal(stored.request, sealFor(stored.request, NOW));
	const sealed = applyGovernanceFoundationSealDecision(
		stored.request,
		decision,
		stored.request.revision,
	);
	if (!sealed.ok) throw new Error("seal refused");
	expect(sealed.request.execution).toEqual(stored.request.execution);
	controls.plant(sealed.request, stored.ledger);
	controls.seal = "unavailable";
	const reads = controls.evidenceReads;
	expect(await governance.apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.evidenceReads).toBe(reads + 1);
	expect(controls.effectReads).toBe(0);
	controls.seal = "ready";
	expect(await governance.apply(id)).toEqual({ status: "APPLIED" });
	expect(controls.effectReads).toBe(1);
});

test("attempt clock does not move backwards", async () => {
	const { owner, carol, stranger, controls } = harness();
	const id = forOwner();
	expect(await requireGovernance(owner).request(grant(id))).toEqual({
		status: "PENDING",
	});
	expect(await requireGovernance(carol).approve(id)).toEqual({ status: "PENDING" });
	controls.now = NOW - 1;
	const saves = controls.saves;
	expect(await requireGovernance(stranger).approve(id)).toEqual({
		status: "UNAVAILABLE",
	});
	expect(controls.saves).toBe(saves);
	expect(await requireGovernance(owner).apply(id)).toEqual({ status: "UNAVAILABLE" });
	expect(controls.effectReads).toBe(0);
});

test("generated ids are namespaced and cannot be preclaimed", async () => {
	const box = harness();
	const ownerId = forOwner();
	const carolId = forCarol();
	const strangerId = forStranger();
	const otherTenant = mint(owner, "workspace-b");
	expect(ownerId).toMatch(/^gov1\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
	expect(ownerId.length).toBeLessThanOrEqual(128);
	expect(ownerId).not.toContain(tenantId);
	expect(ownerId).not.toContain(owner.id);
	expect(ownerId).not.toContain(owner.type);
	expect(forOwner()).not.toBe(ownerId);
	const saves = box.controls.saves;
	const reads = box.controls.ruleReads;
	expect(await requireGovernance(box.owner).request(grant("short-id"))).toEqual({
		status: "REFUSED",
	});
	expect(await requireGovernance(box.owner).request(grant(carolId))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.carol).request(grant(ownerId))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.stranger).request(grant(strangerId))).toEqual({
		status: "PENDING",
	});
	expect(await requireGovernance(box.owner).request(grant(otherTenant))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(box.controls.held(ownerId)).toBeUndefined();
	expect(box.controls.held(carolId)).toBeUndefined();
	expect(box.controls.held(otherTenant)).toBeUndefined();
	expect(box.controls.held(strangerId)?.request.requester).toEqual(stranger);
	expect(box.controls.saves).toBe(saves + 1);
	expect(box.controls.ruleReads).toBe(reads + 1);
	expect(await requireGovernance(box.owner).request(grant(ownerId))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.owner).request(grant(ownerId))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.owner).request(grant(ownerId, "editor"))).toEqual({
		status: "REFUSED",
	});
	expect(await requireGovernance(box.carol).request(grant(ownerId))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.carol).request(grant(ownerId, "editor"))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.owner).resolve(ownerId)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.carol).resolve(ownerId)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	box.controls.eligibility.set(owner.id, "ineligible");
	const hidden = forOwner();
	expect(await requireGovernance(box.owner).request(grant(hidden))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.owner).request(grant("still-short"))).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(box.controls.held(hidden)).toBeUndefined();
});

test("an outsider cannot prove or exhaust a real request", async () => {
	const box = harness();
	const id = forOwner();
	const absent = forOwner();
	expect(await requireGovernance(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	const saves = box.controls.saves;
	for (const method of ["approve", "reject"] as const) {
		expect(await requireGovernance(box.stranger)[method](id)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await requireGovernance(box.stranger)[method](absent)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
	}
	expect(await requireGovernance(box.stranger).approve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.stranger).reject(absent)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(box.controls.saves).toBe(saves);
	expect(box.controls.held(id)?.request.decisions).toHaveLength(0);
	expect(box.controls.held(absent)).toBeUndefined();
	expect(await requireGovernance(box.stranger).resolve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.stranger).resolve(absent)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.owner).resolve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.carol).reject(id)).toEqual({ status: "PENDING" });
	expect(box.controls.held(id)?.request.decisions).toHaveLength(1);
	expect(box.controls.held(id)?.request.state).toBe("open");
	expect(await requireGovernance(box.owner).apply(id)).toEqual({ status: "REJECTED" });
	expect(box.controls.effects()).toBe(0);
});

test("the first qualified approver below quorum is recorded", async () => {
	const box = harness();
	box.controls.rule = { ...RULE, threshold: 2 };
	const id = forOwner();
	expect(await requireGovernance(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.carol).approve(id)).toEqual({ status: "PENDING" });
	const stored = box.controls.held(id);
	if (!stored) throw new Error("request missing");
	expect(stored.request.state).toBe("open");
	expect(stored.request.decisions).toHaveLength(1);
	expect(stored.request.decisions[0]?.approver).toEqual(carol);
	expect(await requireGovernance(box.carol).resolve(id)).toEqual({ status: "PENDING" });
	expect(await requireGovernance(box.owner).apply(id)).toEqual({ status: "PENDING" });
	expect(box.controls.effects()).toBe(0);
	const saves = box.controls.saves;
	expect(await requireGovernance(box.stranger).approve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.stranger).reject(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(box.controls.saves).toBe(saves);
	expect(box.controls.held(id)?.request.decisions).toHaveLength(1);
});

test("a full decision list does not identify itself to an outsider", async () => {
	const box = harness();
	const id = forOwner();
	const absent = forStranger();
	expect(await requireGovernance(box.owner).request(grant(id))).toEqual({ status: "PENDING" });
	for (let index = 0; index < GOVERNANCE_FOUNDATION_LIMITS.maxDecisions; index += 1) {
		const actor = { type: "user", id: `approver-${index}` };
		box.controls.qualified.add(actor.id);
		expect(await requireGovernance(box.tenant(actor)).approve(id)).toEqual({ status: "PENDING" });
	}
	expect(box.controls.held(id)?.request.decisions).toHaveLength(
		GOVERNANCE_FOUNDATION_LIMITS.maxDecisions,
	);
	const extra = { type: "user", id: "approver-extra" };
	box.controls.qualified.add(extra.id);
	const saves = box.controls.saves;
	expect(await requireGovernance(box.tenant(extra)).approve(id)).toEqual({ status: "REFUSED" });
	expect(await requireGovernance(box.tenant(extra)).reject(id)).toEqual({ status: "REFUSED" });
	expect(await requireGovernance(box.stranger).approve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.stranger).reject(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.stranger).approve(absent)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(await requireGovernance(box.stranger).reject(absent)).toEqual({
		status: "UNKNOWN_REQUEST",
	});
	expect(box.controls.saves).toBe(saves);
	expect(box.controls.held(id)?.request.decisions).toHaveLength(
		GOVERNANCE_FOUNDATION_LIMITS.maxDecisions,
	);
	expect(box.controls.held(absent)).toBeUndefined();
	expect(await requireGovernance(box.stranger).resolve(id)).toEqual({ status: "UNKNOWN_REQUEST" });
	expect(await requireGovernance(box.owner).resolve(id)).toEqual({ status: "PENDING" });
});

test("only the owning adapter predicate propagates a gate failure", async () => {
	const input = {
		tenantId,
		resourceId: project.id,
		mutation: { kind: "grantRole" as const },
	};
	const coded = Object.assign(new Error("coded"), { code: "40001" });
	expect(
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					throw coded;
				},
			},
			{},
			input,
		),
	).toEqual({ status: "invalid", reason: "governance_required" });
	expect(
		await refuseGovernedDirectMutation(
			{
				beforeMutation() {
					return Promise.reject(coded);
				},
			},
			{},
			input,
			() => false,
		),
	).toEqual({ status: "invalid", reason: "governance_required" });
	const retryable = (error: unknown) => error === coded;
	expect(() =>
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					throw coded;
				},
			},
			{},
			input,
			retryable,
		),
	).toThrow(coded);
	await expect(
		refuseGovernedDirectMutation(
			{
				beforeMutation() {
					return Promise.reject(coded);
				},
			},
			{},
			input,
			retryable,
		),
	).rejects.toBe(coded);
});

test("createSharing wires listRequests with the type's explicit governanceInspect permission", async () => {
	const { owner: ownerSharing, stranger: strangerSharing, controls } = harness();
	const list = (client: typeof ownerSharing) => {
		const governance = client.governance;
		if (governance === undefined) throw new Error("governance is not attached");
		return governance.listRequests();
	};
	const id = forOwner();
	expect(await requireGovernance(ownerSharing).request(grant(id))).toEqual({ status: "PENDING" });
	const own = await list(ownerSharing);
	expect(own).toMatchObject({ status: "OK", exhausted: true });
	expect(own.status === "OK" ? own.items.map((item) => item.requestId) : []).toEqual([id]);
	expect(await list(strangerSharing)).toEqual({
		status: "OK",
		items: [],
		nextCursor: null,
		exhausted: true,
	});
	expect(controls.inspected).toEqual([[project.id, "project:manage"]]);
});
