/**
 * ROLEBOOK-30 acceptance tests for `TenantSharing.explain`, written from the frozen specification
 * (main text, R2 normative precision, the applicable R3 statements and the build ruling) without
 * reference to the implementation. Every input is built as plain data and every result is read
 * through local structural types, so the file depends on no new exported type name.
 *
 * The Core parity oracle is Rolebook's own `explain(request, { detail: "conditions" })` over the
 * same policy, binding and resource the specification names; the field oracle is the existing
 * `evaluateLoadedFieldAccess`.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	canonicalPolicyJson,
	createAuthorizer,
	type DecisionExplanation,
	definePolicy,
	type RoleAssignment,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import * as sharingRoot from "../src/index.js";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemoryPolicyStore,
	type MemorySharingAdapter,
	type ResourceSharing,
	type SharingAccessSnapshot,
	type SharingAdapter,
	type SharingClock,
	type SharingDecision,
	type SharingResourceConfigurations,
	sameRef,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TenantSharing,
	type VersionedResourceSharing,
} from "../src/index.js";
import * as runtimeInternal from "../src/internal/transaction-runtime.js";
import { buildRuntime, captureSharingOptions } from "../src/sharing.js";

// ---------------------------------------------------------------------------------------------
// Local structural types. Nothing here names a type the implementation exports.
// ---------------------------------------------------------------------------------------------

type Ref = { readonly type: string; readonly id: string };
type Json = Readonly<Record<string, unknown>>;
interface ErrorResult {
	readonly ok: false;
	readonly code: string;
}
interface TraceEntry {
	readonly outcome: string;
	readonly effect: string;
	readonly role: string;
	readonly permission: string;
	readonly via?: Ref;
	readonly details: {
		readonly ruleId: string;
		readonly reasonCode: string;
		readonly condition: Json;
	};
}
interface InspectionDecisionShape {
	readonly allowed: boolean;
	readonly code: string;
	readonly permission: string;
	readonly matched?: unknown;
	readonly trace: readonly TraceEntry[];
	readonly traceTruncated: boolean;
	readonly conditionTraceTruncated: boolean;
}
interface Envelope {
	readonly schema: string;
	readonly version: number;
	readonly inspectionId: string;
	readonly mode: string;
	readonly evaluatedAt: number;
	readonly resource: Ref;
	readonly target: Ref;
	readonly action: string;
	readonly field?: string;
	readonly sharingRevision: string;
	readonly policyVersion?: string;
	readonly policyDigest: string;
	readonly redactionVersion: number;
	readonly capture: Json;
	readonly decision: InspectionDecisionShape;
}
interface Explained {
	readonly ok: true;
	readonly code: "EXPLAINED";
	readonly explanation: Envelope;
}
type Result = Explained | ErrorResult;
interface Inspector {
	explain(input: unknown): Promise<Result>;
}
interface LimiterInput {
	readonly tenantId: string;
	readonly actor: Ref;
	readonly inspectionId: string;
	readonly signal: AbortSignal;
}
interface AuditCall {
	readonly event: Json;
	readonly options: Json;
	readonly abortedAtCall: boolean;
}
type TenantHandle = TenantSharing<SharingResourceConfigurations> & Inspector;
type Root = ResourceSharing<SharingResourceConfigurations> & {
	readonly inspectionEnabled?: unknown;
};
type Kind = "plain" | "versioned";

const KINDS: readonly Kind[] = ["plain", "versioned"];
const FACTORY: Readonly<Record<Kind, string>> = {
	plain: "createSharing",
	versioned: "createVersionedSharing",
};

// ---------------------------------------------------------------------------------------------
// Fixture: one policy, one catalog, one tenant-scoped identity provider.
// ---------------------------------------------------------------------------------------------

const TENANT_A = "tenant_a";
const TENANT_B = "tenant_b";
const T = Date.parse("2026-03-01T12:00:00.000Z");
const HOUR = 60 * 60 * 1_000;
const RULE_CAP = 64;
const SLOTS = 32;
/** One distinctive value planted everywhere a disclosure could come from. */
const SECRET = "zq7-sentinel-4f1e9c";
const SECRET_EMAIL = `${SECRET}@example.test`;

const user = (id: string): Ref => Object.freeze({ type: "user", id });
const OWNER = user("owner");
const AUDITOR = user("auditor");
const MANAGER = user("manager");
const VIEWER = user("viewer");
const EDITOR = user("editor");
const LOGIC = user("logic");
const SECRETIVE = user("secret");
const WIDE = user("wide");
const BUDGET = user("budget");
const FAULTY = user("faulty");
const GROUPED = user("grouped");
const OUTSIDER = user("outsider");
const GHOST = user("ghost");
const CUSTOMER = user("custom");
const DESIGN: Ref = Object.freeze({ type: "team", id: "design" });
const PROJECT_A: Ref = Object.freeze({ type: "project", id: "project-a" });
const PROJECT_B: Ref = Object.freeze({ type: "project", id: "project-b" });
const MISSING: Ref = Object.freeze({ type: "project", id: "project-missing" });

const flagYes = { fact: "resource.flag", operator: "equals", value: "yes" };
const flagNo = { fact: "resource.flag", operator: "equals", value: "no" };
const missingFact = { fact: "resource.not_present", operator: "equals", value: "yes" };
const allow = (permission: string) => ({ effect: "allow", permission });

/** A fresh, mutable raw policy document. `definePolicy` snapshots it. */
function rawPolicy(
	options: {
		readonly version?: string;
		readonly viewerComments?: boolean;
		readonly extra?: boolean;
	} = {},
): Record<string, unknown> {
	const viewerRules: unknown[] = [allow("project:read")];
	if (options.viewerComments !== false)
		viewerRules.push({ effect: "allow", permission: "project:comment", where: flagYes });
	if (options.extra) viewerRules.push(allow("project:export"));
	return {
		...(options.version === undefined
			? { version: "inspection-v1" }
			: { version: options.version }),
		resources: {
			project: {
				actions: [
					"read",
					"comment",
					"update",
					"export",
					"inspect",
					"manage_members",
					"manage_invitations",
					"transfer_ownership",
				],
			},
		},
		roles: {
			project_owner: { scope: "project", rules: [allow("project:*")] },
			project_auditor: { scope: "project", rules: [allow("project:inspect")] },
			project_manager: {
				scope: "project",
				rules: [allow("project:manage_members"), allow("project:read")],
			},
			project_viewer: { scope: "project", rules: viewerRules },
			project_editor: {
				scope: "project",
				inherits: ["project_viewer"],
				rules: [
					{ effect: "deny", permission: "project:export" },
					{ effect: "allow", permission: "project:update", fields: ["title", "body.*"] },
				],
			},
			project_logic: {
				scope: "project",
				rules: [
					{ effect: "deny", permission: "project:update", where: flagYes },
					{
						effect: "deny",
						permission: "project:comment",
						where: { all: [flagYes, flagNo, flagYes] },
					},
					{ effect: "deny", permission: "project:comment", where: { none: [flagYes] } },
					{ effect: "deny", permission: "project:comment", where: { not: flagYes } },
					{
						effect: "allow",
						permission: "project:comment",
						where: { all: [flagYes, missingFact] },
					},
					{
						effect: "allow",
						permission: "project:comment",
						where: { any: [flagNo, flagYes, flagNo] },
					},
				],
			},
			project_secret: {
				scope: "project",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: {
							all: [
								{ fact: "subject.clearance", operator: "equals", value: SECRET },
								{ fact: "resource.code", operator: "equals", value: SECRET },
								{ fact: "context.tenantId", operator: "notEquals", value: SECRET },
								{ fact: "context.tenantId", operator: "equals", value: TENANT_A },
								{ fact: "context.sharingRevision", operator: "exists" },
								{ fact: "resource.tags", operator: "contains", value: SECRET },
							],
						},
					},
				],
			},
			project_wide: {
				scope: "project",
				rules: [
					...Array.from({ length: RULE_CAP + 6 }, () => ({
						effect: "deny",
						permission: "project:comment",
						where: flagNo,
					})),
					allow("project:comment"),
				],
			},
			project_budget: {
				scope: "project",
				rules: [
					{
						effect: "deny",
						permission: "project:comment",
						where: { any: Array.from({ length: 253 }, () => flagNo) },
					},
					{
						effect: "allow",
						permission: "project:comment",
						where: { all: [flagYes, flagNo, flagYes] },
					},
				],
			},
			project_faulty: {
				scope: "project",
				rules: [allow("project:read"), allow("project:inspect")],
			},
		},
	};
}

const policyOf = (raw: Record<string, unknown>) =>
	definePolicy(raw as never) as unknown as RolebookPolicy;
const POLICY = policyOf(rawPolicy());

const MEMBER_ROLES: Readonly<Record<string, string>> = {
	auditor: "project_auditor",
	manager: "project_manager",
	viewer: "project_viewer",
	editor: "project_editor",
	logic: "project_logic",
	secret: "project_secret",
	wide: "project_wide",
	budget: "project_budget",
	faulty: "project_faulty",
};
const ACTIONS = {
	read: "project:read",
	comment: "project:comment",
	update: "project:update",
	export: "project:export",
};

interface SeedMembership {
	readonly subject: Ref;
	readonly role: string;
	readonly expiresAt?: Date;
}
const DEFAULT_MEMBERSHIPS: readonly SeedMembership[] = [
	{ subject: AUDITOR, role: "auditor" },
	{ subject: MANAGER, role: "manager" },
	{ subject: VIEWER, role: "viewer" },
	{ subject: EDITOR, role: "editor" },
	{ subject: LOGIC, role: "logic" },
	{ subject: SECRETIVE, role: "secret" },
	{ subject: WIDE, role: "wide" },
	{ subject: BUDGET, role: "budget" },
	{ subject: FAULTY, role: "faulty" },
	{ subject: DESIGN, role: "viewer" },
];
const RESOURCE_ATTRIBUTES = { flag: "yes", code: SECRET, tags: [SECRET, "plain"], status: "draft" };

/** The identity provider's answer: eligible in tenants A and B, never for `ghost`. */
function defaultPrincipal(tenantId: string, subject: Ref): TenantPrincipal {
	const ref = Object.freeze({ type: subject.type, id: subject.id });
	const eligible = (tenantId === TENANT_A || tenantId === TENANT_B) && subject.id !== GHOST.id;
	return {
		eligible,
		subject: {
			type: ref.type,
			id: ref.id,
			attributes: { clearance: SECRET, contact: SECRET_EMAIL },
		},
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
		authorizationFacts: [
			{ type: "test.directory", tenantId, subject: ref, values: { token: SECRET } },
		],
		attributes: { email: SECRET_EMAIL, note: SECRET },
		...(subject.id === GROUPED.id ? { groups: [DESIGN] } : {}),
		...(subject.type === "team" ? { group: true } : {}),
	};
}

// ---------------------------------------------------------------------------------------------
// Harness: call-recording fakes for the limiter, audit sink, identity adapter, resource adapter
// and clock, behind replaceable behaviours.
// ---------------------------------------------------------------------------------------------

interface HarnessOptions {
	readonly inspection?: "enabled" | "absent";
	readonly inspect?: "explicit" | "fallback";
	readonly policySource?: Record<string, unknown>;
	readonly memberships?: readonly SeedMembership[];
}

interface Harness {
	readonly kind: Kind;
	readonly memory: MemorySharingAdapter;
	readonly store: MemoryPolicyStore | undefined;
	readonly policy: RolebookPolicy;
	readonly resources: SharingResourceConfigurations;
	readonly sharingOptions: Record<string, unknown>;
	readonly inspection: { readonly audit: Json; readonly limiter: Json };
	root: Root;
	log: string[];
	limiterInputs: LimiterInput[];
	limiterAbortedAtCall: boolean[];
	auditCalls: AuditCall[];
	releaseCalls: number;
	identityCalls: { readonly tenantId: string; readonly subject: Ref }[];
	readAccessCalls: Record<string, unknown>[];
	clockReads: number;
	acquire: (input: LimiterInput) => unknown;
	append: (event: Json, options: Json) => unknown;
	release: () => unknown;
	resolvePrincipal: (input: { readonly tenantId: string; readonly subject: Ref }) => unknown;
	readAccess: (input: Parameters<SharingAdapter["readAccess"]>[0]) => unknown;
	now: () => unknown;
	lease(): { readonly allowed: true; readonly release: () => unknown };
	reset(): void;
	makeRoot(withInspection: boolean): Promise<Root>;
	tenant(actor: Ref, tenantId?: string): TenantHandle;
	explain(actor: Ref, input: unknown, tenantId?: string): Promise<Result>;
}

async function createHarness(kind: Kind, options: HarnessOptions = {}): Promise<Harness> {
	const store = kind === "versioned" ? createMemoryPolicyStore() : undefined;
	// The adapter has its own clock an hour behind, so it never filters a membership the sharing
	// clock's single sample must decide.
	const memory = createMemorySharingAdapter({
		clock: { now: () => new Date(T - HOUR) },
		revalidateAuthorizationFacts: () => true,
		...(store ? { fencePolicy: (input) => store.fence(input) } : {}),
	});
	memory.seed({
		tenantId: TENANT_A,
		resourceId: PROJECT_A.id,
		resource: trustedResource(PROJECT_A, [], RESOURCE_ATTRIBUTES),
		owner: OWNER,
		memberships: options.memberships ?? DEFAULT_MEMBERSHIPS,
	});
	memory.seed({
		tenantId: TENANT_B,
		resourceId: PROJECT_B.id,
		resource: trustedResource(PROJECT_B, [], { flag: "yes" }),
		owner: OWNER,
	});
	const h = {
		kind,
		memory,
		store,
		log: [] as string[],
		limiterInputs: [] as LimiterInput[],
		limiterAbortedAtCall: [] as boolean[],
		auditCalls: [] as AuditCall[],
		releaseCalls: 0,
		identityCalls: [] as { tenantId: string; subject: Ref }[],
		readAccessCalls: [] as Record<string, unknown>[],
		clockReads: 0,
		acquire: async () => h.lease(),
		append: async () => undefined,
		release: () => undefined,
		resolvePrincipal: (input: { readonly tenantId: string; readonly subject: Ref }) =>
			Promise.resolve(defaultPrincipal(input.tenantId, input.subject)),
		readAccess: (input: Parameters<SharingAdapter["readAccess"]>[0]) => memory.readAccess(input),
		now: () => new Date(T),
		lease: () => ({
			allowed: true as const,
			release: () => {
				h.releaseCalls += 1;
				h.log.push("release");
				return h.release();
			},
		}),
		reset() {
			h.log = [];
			h.limiterInputs = [];
			h.limiterAbortedAtCall = [];
			h.auditCalls = [];
			h.releaseCalls = 0;
			h.identityCalls = [];
			h.readAccessCalls = [];
			h.clockReads = 0;
		},
	} as unknown as Harness;
	const adapter: SharingAdapter = {
		...memory,
		readAccess: (input) => {
			h.readAccessCalls.push({ ...input });
			h.log.push("readAccess");
			return h.readAccess(input) as ReturnType<SharingAdapter["readAccess"]>;
		},
		readAccessBatch: (input) => {
			h.log.push("readAccessBatch");
			return memory.readAccessBatch(input);
		},
		listPendingInvitations: (input) => {
			h.log.push("listPendingInvitations");
			return memory.listPendingInvitations(input);
		},
		listAuditEvents: (input) => {
			h.log.push("listAuditEvents");
			return memory.listAuditEvents(input);
		},
		listCandidates: (input) => {
			h.log.push("listCandidates");
			return memory.listCandidates(input);
		},
		readInvitation: (input) => {
			h.log.push("readInvitation");
			return memory.readInvitation(input);
		},
	};
	const identity: TenantIdentityAdapter = {
		resolvePrincipal: (input) => {
			h.identityCalls.push({
				tenantId: input.tenantId,
				subject: { type: input.subject.type, id: input.subject.id },
			});
			h.log.push(`identity:${input.subject.id}`);
			return h.resolvePrincipal(input) as Promise<TenantPrincipal>;
		},
		// Strict listing pages capture the actor synchronously in the memory snapshot's turn.
		capturePagePrincipal: (input) => {
			h.identityCalls.push({
				tenantId: input.tenantId,
				subject: { type: input.subject.type, id: input.subject.id },
			});
			h.log.push(`identity:${input.subject.id}`);
			return {
				principal: defaultPrincipal(input.tenantId, input.subject) as TenantPrincipal,
				expiryDependencies: [],
			};
		},
		matchesInvitationRecipient: async () => {
			h.log.push("matchesInvitationRecipient");
			return false;
		},
	};
	const clock: SharingClock = {
		now: () => {
			h.clockReads += 1;
			if (kind === "plain") h.log.push("clock");
			return h.now() as Date;
		},
	};
	const limiter = {
		acquire: (input: LimiterInput) => {
			h.limiterInputs.push(input);
			h.limiterAbortedAtCall.push(input?.signal?.aborted === true);
			h.log.push("limiter");
			return h.acquire(input);
		},
	};
	const audit = {
		append: (event: Json, auditOptions: Json) => {
			const signal = (auditOptions as { signal?: AbortSignal } | undefined)?.signal;
			h.auditCalls.push({ event, options: auditOptions, abortedAtCall: signal?.aborted === true });
			h.log.push("audit");
			return h.append(event, auditOptions);
		},
	};
	const definition = defineSharing({
		policy: options.policySource ?? rawPolicy(),
		resources: {
			project: {
				memberRoles: MEMBER_ROLES,
				ownershipRole: "project_owner",
				actions: ACTIONS,
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
					...(options.inspect === "fallback" ? {} : { inspect: "project:inspect" }),
				},
				adapter,
			},
		},
	} as never) as unknown as { policy: RolebookPolicy; resources: SharingResourceConfigurations };
	const sharingOptions: Record<string, unknown> = {
		definition,
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
	};
	const inspection = Object.freeze({ audit, limiter });
	const mutable = h as unknown as Record<string, unknown>;
	mutable.policy = definition.policy;
	mutable.resources = definition.resources;
	mutable.sharingOptions = sharingOptions;
	mutable.inspection = inspection;
	h.makeRoot = async (withInspection) => {
		const configured = { ...sharingOptions, ...(withInspection ? { inspection } : {}) };
		if (kind === "plain")
			return createSharing<SharingResourceConfigurations>(configured as never) as Root;
		return (await createVersionedSharing<SharingResourceConfigurations>({
			...configured,
			policyStore: store,
			monotonicNow: () => 0,
			refreshIntervalMs: 1_000,
			maxStalenessMs: 5_000,
		} as never)) as unknown as Root;
	};
	h.tenant = (actor, tenantId = TENANT_A) =>
		h.root.forTenant({ tenantId, actor }) as unknown as TenantHandle;
	h.explain = (actor, input, tenantId = TENANT_A) => h.tenant(actor, tenantId).explain(input);
	h.root = await h.makeRoot(options.inspection !== "absent");
	h.reset();
	return h;
}

// ---------------------------------------------------------------------------------------------
// Assertion helpers.
// ---------------------------------------------------------------------------------------------

const read = (subject?: Ref, extra: Record<string, unknown> = {}) => ({
	resource: { type: PROJECT_A.type, id: PROJECT_A.id },
	action: "read",
	...(subject === undefined ? {} : { subject: { type: subject.type, id: subject.id } }),
	...extra,
});
const ask = (action: string, subject?: Ref, field?: string) => ({
	resource: { type: PROJECT_A.type, id: PROJECT_A.id },
	action,
	...(subject === undefined ? {} : { subject: { type: subject.type, id: subject.id } }),
	...(field === undefined ? {} : { field }),
});

function deferred<V = void>() {
	let resolve!: (value: V) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<V>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

async function flush(rounds = 10): Promise<void> {
	for (let round = 0; round < rounds; round += 1)
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function until(predicate: () => boolean, label: string, maxMs = 2_000): Promise<void> {
	const start = performance.now();
	while (!predicate()) {
		if (performance.now() - start > maxMs) throw new Error(`timed out waiting for ${label}`);
		await new Promise<void>((resolve) => setTimeout(resolve, 1));
	}
}

function sleepUntil(start: number, ms: number): Promise<void> {
	return new Promise<void>((resolve) =>
		setTimeout(resolve, Math.max(0, start + ms - performance.now())),
	);
}

function never<V>(): Promise<V> {
	return new Promise<V>(() => undefined);
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (value === null || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(source)
			.sort()
			.map((key) => [key, sortKeys(source[key])]),
	);
}
const canonical = (value: unknown): string => JSON.stringify(sortKeys(value));

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function walk(value: unknown, visit: (node: object, path: string) => void, path = "$"): void {
	if (value === null || typeof value !== "object") return;
	visit(value, path);
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && "value" in descriptor)
			walk(descriptor.value, visit, `${path}.${String(key)}`);
	}
}

function expectExactKeys(value: unknown, keys: readonly string[]): void {
	expect(value !== null && typeof value === "object").toBe(true);
	expect(
		Reflect.ownKeys(value as object)
			.map(String)
			.sort(),
	).toEqual([...keys].sort());
}

function expectDeepFrozen(value: unknown): void {
	const unfrozen: string[] = [];
	walk(value, (node, path) => {
		if (!Object.isFrozen(node)) unfrozen.push(path);
	});
	expect(unfrozen).toEqual([]);
}

function expectPlainData(value: unknown): void {
	const problems: string[] = [];
	walk(value, (node, path) => {
		for (const key of Reflect.ownKeys(node)) {
			const descriptor = Object.getOwnPropertyDescriptor(node, key);
			if (!descriptor || !("value" in descriptor)) problems.push(`${path}.${String(key)} accessor`);
			else if (descriptor.value === undefined) problems.push(`${path}.${String(key)} undefined`);
		}
	});
	expect(problems).toEqual([]);
}

function deepKeys(value: unknown): Set<string> {
	const keys = new Set<string>();
	walk(value, (node) => {
		for (const key of Reflect.ownKeys(node)) keys.add(String(key));
	});
	return keys;
}

/** Keys that would carry raw policy, provider, context or exception content, or freshness claims. */
const FORBIDDEN_KEYS = [
	"where",
	"fields",
	"value",
	"values",
	"attributes",
	"assignments",
	"context",
	"reason",
	"email",
	"token",
	"tokenDigest",
	"authorizationFacts",
	"facts",
	"memberships",
	"groups",
	"principals",
	"message",
	"cause",
	"stack",
	"snapshot",
	"freshness",
	"authorityMetadata",
	"optionsRejected",
];

function expectError(result: unknown, code: string): void {
	expect(result).toEqual({ ok: false, code });
	expectExactKeys(result, ["ok", "code"]);
	expect(Object.isFrozen(result)).toBe(true);
}

const ENVELOPE_KEYS = [
	"schema",
	"version",
	"inspectionId",
	"mode",
	"evaluatedAt",
	"resource",
	"target",
	"action",
	"sharingRevision",
	"policyDigest",
	"redactionVersion",
	"capture",
	"decision",
];
const VALID_DECISION_CODES = ["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"];

function expectEnvelope(
	result: Result,
	expected: {
		readonly resource: Ref;
		readonly target: Ref;
		readonly action: string;
		readonly field?: string;
	},
): Envelope {
	if (!result.ok) throw new Error(`expected EXPLAINED, got ${result.code}`);
	expectExactKeys(result, ["ok", "code", "explanation"]);
	expect(result.code).toBe("EXPLAINED");
	const envelope = result.explanation;
	expectExactKeys(envelope, [
		...ENVELOPE_KEYS,
		...(expected.field === undefined ? [] : ["field"]),
		...(Object.hasOwn(envelope, "policyVersion") ? ["policyVersion"] : []),
	]);
	expect(envelope.schema).toBe("rolebook-inspection");
	expect(envelope.version).toBe(1);
	expect(envelope.mode).toBe("current-state");
	expect(envelope.redactionVersion).toBe(1);
	expect(envelope.inspectionId).toMatch(/^[0-9a-f]{32}$/);
	expect(Number.isSafeInteger(envelope.evaluatedAt)).toBe(true);
	expect(envelope.evaluatedAt).toBeGreaterThanOrEqual(0);
	expectExactKeys(envelope.resource, ["type", "id"]);
	expect(envelope.resource).toEqual({ type: expected.resource.type, id: expected.resource.id });
	expectExactKeys(envelope.target, ["type", "id"]);
	expect(envelope.target).toEqual({ type: expected.target.type, id: expected.target.id });
	expect(envelope.action).toBe(expected.action);
	if (expected.field !== undefined) expect(envelope.field).toBe(expected.field);
	expect(typeof envelope.sharingRevision).toBe("string");
	if (Object.hasOwn(envelope, "policyVersion"))
		expect(typeof envelope.policyVersion).toBe("string");
	expect(envelope.policyDigest).toMatch(/^[0-9a-f]{64}$/);
	expectExactKeys(envelope.capture, ["consistency"]);
	expect(envelope.capture.consistency).toBe("captured-inputs");
	const decision = envelope.decision;
	expectExactKeys(decision, [
		"allowed",
		"code",
		"permission",
		"trace",
		"traceTruncated",
		"conditionTraceTruncated",
		...(Object.hasOwn(decision, "matched") ? ["matched"] : []),
	]);
	expect(typeof decision.allowed).toBe("boolean");
	expect(VALID_DECISION_CODES).toContain(decision.code);
	expect(decision.allowed).toBe(decision.code === "ALLOWED");
	expect(Object.hasOwn(decision, "matched")).toBe(decision.code !== "NOT_GRANTED");
	expect(typeof decision.permission).toBe("string");
	expect(typeof decision.traceTruncated).toBe("boolean");
	expect(typeof decision.conditionTraceTruncated).toBe("boolean");
	expect(Array.isArray(decision.trace)).toBe(true);
	expect(decision.trace.length).toBeLessThanOrEqual(RULE_CAP);
	for (const entry of decision.trace) {
		expectExactKeys(entry, [
			"outcome",
			"effect",
			"role",
			"permission",
			"details",
			...(Object.hasOwn(entry, "via") ? ["via"] : []),
		]);
		expectExactKeys(entry.details, ["ruleId", "reasonCode", "condition"]);
	}
	expectDeepFrozen(result);
	expectPlainData(result);
	const keys = deepKeys(result);
	for (const key of FORBIDDEN_KEYS) expect(keys.has(key)).toBe(false);
	return envelope;
}

function explained(result: Result): Envelope {
	if (!result.ok) throw new Error(`expected EXPLAINED, got ${result.code}`);
	return result.explanation;
}

/**
 * The binding the specification prescribes for the target: the identity adapter's subject and
 * groups, ownership plus the target's own live memberships over the complete resource state at the
 * fixed clock, and exactly the trusted Sharing context. Explained once by Core with conditions.
 */
async function coreExplanation(
	h: Harness,
	target: Ref,
	permission: string,
	field?: string,
	at = T,
): Promise<DecisionExplanation> {
	const state = await h.memory.readAccess({
		tenantId: TENANT_A,
		resourceId: PROJECT_A.id,
		requiredEligibleSubjects: [],
	});
	if (!state) throw new Error("fixture resource missing");
	const principal = defaultPrincipal(TENANT_A, target);
	const groups = principal.groups ?? [];
	const principals = [target, ...groups];
	const scope = {
		resource: { type: state.resource.ref.type, id: state.resource.ref.id },
		appliesTo: "self" as const,
	};
	const assignments: RoleAssignment[] = [...principal.assignments];
	if (sameRef(state.ownership.subject, target))
		assignments.push({ subject: state.ownership.subject, role: "project_owner", scope });
	for (const membership of state.memberships) {
		if (!principals.some((candidate) => sameRef(candidate, membership.subject))) continue;
		if (membership.expiresAt !== undefined && membership.expiresAt.getTime() <= at) continue;
		const role = MEMBER_ROLES[membership.role];
		if (!role) throw new Error(`fixture role ${membership.role} unmapped`);
		assignments.push({ subject: membership.subject, role, scope });
	}
	return createAuthorizer(h.policy)
		.bind({
			subject: principal.subject,
			...(groups.length === 0 ? {} : { principals: groups }),
			assignments,
			context: { tenantId: state.tenantId, sharingRevision: state.sharingRevision },
		})
		.explain(
			{ permission, resource: state.resource, ...(field === undefined ? {} : { field }) },
			{ detail: "conditions" },
		);
}

/** Core's detailed explanation as the envelope must carry it: `reason` omitted, nothing added. */
function envelopeDecisionFrom(explanation: DecisionExplanation): unknown {
	return {
		allowed: explanation.allowed,
		code: explanation.code,
		permission: explanation.permission,
		...(explanation.matched === undefined ? {} : { matched: explanation.matched }),
		trace: explanation.trace.map(({ reason: _reason, ...entry }) => entry),
		traceTruncated: explanation.traceTruncated,
		conditionTraceTruncated: explanation.conditionTraceTruncated,
	};
}

async function currentState(h: Harness): Promise<SharingAccessSnapshot> {
	const state = await h.memory.readAccess({
		tenantId: TENANT_A,
		resourceId: PROJECT_A.id,
		requiredEligibleSubjects: [],
	});
	if (!state) throw new Error("fixture resource missing");
	return state;
}

function computeDigest(policy: RolebookPolicy): string {
	const helper = (runtimeInternal as unknown as Record<string, unknown>)
		.computeEffectivePolicyDigest;
	if (typeof helper !== "function")
		throw new Error(
			"computeEffectivePolicyDigest is not exported from internal/transaction-runtime",
		);
	return helper(policy) as string;
}

function inspectionEnabled(root: unknown): unknown {
	return (root as { readonly inspectionEnabled?: unknown }).inspectionEnabled;
}

/** Construction either throws synchronously or rejects; both count as rejection. */
async function constructionFails(kind: Kind, inspection: unknown): Promise<boolean> {
	const memory = createMemorySharingAdapter(
		kind === "versioned" ? { fencePolicy: () => "ok" as never } : {},
	);
	const definition = defineSharing({
		policy: POLICY,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read" },
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter: memory,
			},
		},
	} as never);
	const options = {
		definition,
		identity: {
			resolvePrincipal: async () => defaultPrincipal(TENANT_A, OWNER),
			matchesInvitationRecipient: async () => false,
		},
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock: { now: () => new Date(T) },
		inspection,
	};
	try {
		if (kind === "plain") createSharing(options as never);
		else
			await createVersionedSharing({
				...options,
				policyStore: createMemoryPolicyStore(),
				monotonicNow: () => 0,
			} as never);
		return false;
	} catch {
		return true;
	}
}

/**
 * Inject a fault inside Core's own evaluator: the compiled policy's role lookup throws for one
 * policy role name. No Sharing internals are touched; Core reports it as an internal fault and fails
 * closed with an empty trace.
 */
async function withCoreRoleFault<V>(role: string, run: () => Promise<V>): Promise<V> {
	const original = Map.prototype.get;
	Map.prototype.get = function patched(this: Map<unknown, unknown>, key: unknown) {
		if (key === role) throw new Error(`injected evaluator fault ${SECRET}`);
		return original.call(this, key);
	};
	try {
		return await run();
	} finally {
		Map.prototype.get = original;
	}
}

async function collectUnhandled<V>(
	run: () => Promise<V>,
): Promise<{ value: V; unhandled: unknown[] }> {
	const unhandled: unknown[] = [];
	const listener = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", listener);
	try {
		const value = await run();
		await flush(20);
		return { value, unhandled };
	} finally {
		process.off("unhandledRejection", listener);
	}
}

// =============================================================================================
// API and configuration
// =============================================================================================

for (const kind of KINDS) {
	describe(`API and configuration: enabling inspection (${FACTORY[kind]})`, () => {
		// "no inspection config means disabled"
		test("without inspection configuration the root reports inspectionEnabled false", async () => {
			const h = await createHarness(kind, { inspection: "absent" });
			expect(inspectionEnabled(h.root)).toBe(false);
		});

		// "first-party factories always set immutable true iff valid inspection config is installed"
		test("a valid inspection configuration sets inspectionEnabled true and it cannot be changed", async () => {
			const h = await createHarness(kind);
			expect(inspectionEnabled(h.root)).toBe(true);
			Reflect.set(h.root, "inspectionEnabled", false);
			Reflect.defineProperty(h.root, "inspectionEnabled", { value: false });
			expect(inspectionEnabled(h.root)).toBe(true);
			expect(h.limiterInputs).toHaveLength(0);
			expect(h.auditCalls).toHaveLength(0);
		});

		// "library returns INSPECTION_DISABLED before input inspection"
		test("explain without configuration returns exactly INSPECTION_DISABLED for a valid input", async () => {
			const h = await createHarness(kind, { inspection: "absent" });
			const pending = h.tenant(OWNER).explain(read(VIEWER));
			expect(pending).toBeInstanceOf(Promise);
			expectError(await pending, "INSPECTION_DISABLED");
			expect(h.log).toEqual([]);
		});

		// "library returns INSPECTION_DISABLED before input inspection"
		test("a disabled instance reads nothing from a hostile input and calls no hook", async () => {
			const h = await createHarness(kind, { inspection: "absent" });
			const touched: string[] = [];
			const hostile = new Proxy(read(VIEWER), {
				get(_target, key) {
					touched.push(`get:${String(key)}`);
					throw new Error(SECRET);
				},
				ownKeys() {
					touched.push("ownKeys");
					throw new Error(SECRET);
				},
				getOwnPropertyDescriptor(_target, key) {
					touched.push(`descriptor:${String(key)}`);
					throw new Error(SECRET);
				},
				has(_target, key) {
					touched.push(`has:${String(key)}`);
					throw new Error(SECRET);
				},
				getPrototypeOf() {
					touched.push("getPrototypeOf");
					throw new Error(SECRET);
				},
			});
			let getterCalls = 0;
			const accessor = Object.defineProperty({}, "resource", {
				enumerable: true,
				get() {
					getterCalls += 1;
					return PROJECT_A;
				},
			});
			for (const input of [hostile, accessor, undefined, null, 42, { resource: "x" }]) {
				expectError(await h.explain(OWNER, input), "INSPECTION_DISABLED");
			}
			expect(touched).toEqual([]);
			expect(getterCalls).toBe(0);
			expect(h.log).toEqual([]);
			expect(h.identityCalls).toEqual([]);
			expect(h.clockReads).toBe(0);
		});

		// "Constructor rejects missing/noncallable hooks"
		test("the constructor rejects missing or non-callable hooks", async () => {
			const acquire = async () => ({ allowed: false });
			const append = async () => undefined;
			const invalid: readonly unknown[] = [
				{},
				{ audit: { append } },
				{ limiter: { acquire } },
				{ audit: { append }, limiter: {} },
				{ audit: {}, limiter: { acquire } },
				{ audit: { append }, limiter: { acquire: "acquire" } },
				{ audit: { append: 1 }, limiter: { acquire } },
				{ audit: null, limiter: { acquire } },
				{ audit: { append }, limiter: null },
				{ audit: append, limiter: acquire },
			];
			for (const inspection of invalid)
				expect(await constructionFails(kind, inspection)).toBe(true);
			expect(await constructionFails(kind, { audit: { append }, limiter: { acquire } })).toBe(
				false,
			);
		});

		// "TenantSharing.explain(input:{resource,action,subject?,field?}):Promise<InspectionResult>"
		test("explain lives on every forTenant handle and resolves rather than throwing", async () => {
			const h = await createHarness(kind);
			for (const tenantId of [TENANT_A, TENANT_B, "tenant_c"]) {
				const handle = h.tenant(OWNER, tenantId);
				expect(typeof handle.explain).toBe("function");
				const pending = handle.explain(read(VIEWER));
				expect(pending).toBeInstanceOf(Promise);
				await pending;
			}
		});
	});
}

// =============================================================================================
// Exact envelope and safe serialization: request bounds and descriptor-safe capture
// =============================================================================================

function accessorInput(counter: { calls: number }, where: "top" | "resource" | "subject"): unknown {
	const base = read(VIEWER) as Record<string, unknown>;
	const getter = (value: unknown) => ({
		enumerable: true,
		get() {
			counter.calls += 1;
			return value;
		},
	});
	if (where === "top") {
		const { action, ...rest } = base;
		return Object.defineProperty({ ...rest }, "action", getter(action));
	}
	if (where === "resource")
		return {
			...base,
			resource: Object.defineProperty({ type: "project" }, "id", getter("project-a")),
		};
	return { ...base, subject: Object.defineProperty({ type: "user" }, "id", getter("viewer")) };
}

const throwingHandler: ProxyHandler<object> = {
	get() {
		throw new Error(SECRET);
	},
	ownKeys() {
		throw new Error(SECRET);
	},
	getOwnPropertyDescriptor() {
		throw new Error(SECRET);
	},
	getPrototypeOf() {
		throw new Error(SECRET);
	},
	has() {
		throw new Error(SECRET);
	},
};

class InputRecord {
	readonly resource = { type: "project", id: "project-a" };
	readonly action = "read";
}

const MALFORMED: ReadonlyArray<readonly [string, () => unknown]> = [
	["undefined input", () => undefined],
	["null input", () => null],
	["string input", () => "project-a"],
	["number input", () => 7],
	["array input", () => [read(VIEWER)]],
	["empty object", () => ({})],
	["missing resource", () => ({ action: "read" })],
	["missing action", () => ({ resource: { type: "project", id: "project-a" } })],
	["unknown key", () => ({ ...read(VIEWER), extra: true })],
	["caller context", () => read(VIEWER, { context: { tenantId: TENANT_A, note: SECRET } })],
	[
		"caller assignments",
		() =>
			read(VIEWER, {
				assignments: [
					{
						subject: VIEWER,
						role: "project_owner",
						scope: { resource: PROJECT_A, appliesTo: "self" },
					},
				],
			}),
	],
	["caller groups", () => read(VIEWER, { groups: [DESIGN] })],
	["caller principals", () => read(VIEWER, { principals: [DESIGN] })],
	["caller timestamp", () => read(VIEWER, { timestamp: T })],
	["caller evaluatedAt", () => read(VIEWER, { evaluatedAt: T })],
	["caller now", () => read(VIEWER, { now: new Date(T) })],
	["caller revision", () => read(VIEWER, { revision: "1" })],
	["caller sharingRevision", () => read(VIEWER, { sharingRevision: "1" })],
	["caller policy", () => read(VIEWER, { policy: rawPolicy() })],
	["caller policyVersion", () => read(VIEWER, { policyVersion: "inspection-v1" })],
	["caller policyDigest", () => read(VIEWER, { policyDigest: "0".repeat(64) })],
	["caller generation", () => read(VIEWER, { generation: "1" })],
	["caller tenantId", () => read(VIEWER, { tenantId: TENANT_B })],
	["caller actor", () => read(VIEWER, { actor: OWNER })],
	["caller inspectionId", () => read(VIEWER, { inspectionId: "0".repeat(32) })],
	["symbol key", () => ({ ...read(VIEWER), [Symbol("extra")]: 1 })],
	[
		"non-enumerable extra key",
		() => Object.defineProperty(read(VIEWER), "hidden", { value: 1, enumerable: false }),
	],
	[
		"non-enumerable resource",
		() =>
			Object.defineProperty({ action: "read", subject: { ...VIEWER } }, "resource", {
				value: { type: "project", id: "project-a" },
				enumerable: false,
			}),
	],
	["class instance", () => new InputRecord()],
	["inherited properties", () => Object.create(read(VIEWER)) as unknown],
	["Date input", () => new Date(T)],
	["Map input", () => new Map(Object.entries(read(VIEWER)))],
	["proxy whose traps throw", () => new Proxy(read(VIEWER), throwingHandler)],
	[
		"resource proxy whose traps throw",
		() => ({ ...read(VIEWER), resource: new Proxy({}, throwingHandler) }),
	],
	[
		"resource class instance",
		() => ({
			...read(VIEWER),
			resource: new (class Key {
				readonly type = "project";
				readonly id = "project-a";
			})(),
		}),
	],
	[
		"over 8 KiB serialized",
		() => ({ resource: { type: "project", id: "project-a" }, action: "r".repeat(9_000) }),
	],
	[
		"over 32 nodes",
		() => ({
			...read(),
			subject: {
				type: "user",
				id: "viewer",
				...Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`k${index}`, index])),
			},
		}),
	],
	[
		"over depth 4",
		() => ({ ...read(), resource: { type: "project", id: { a: { b: { c: "project-a" } } } } }),
	],
	["resource not an object", () => ({ resource: "project-a", action: "read" })],
	["resource missing id", () => ({ resource: { type: "project" }, action: "read" })],
	["resource empty id", () => ({ resource: { type: "project", id: "" }, action: "read" })],
	[
		"resource id over 128 characters",
		() => ({ resource: { type: "project", id: "p".repeat(129) }, action: "read" }),
	],
	["resource numeric id", () => ({ resource: { type: "project", id: 1 }, action: "read" })],
	[
		"resource extra key",
		() => ({ resource: { ...PROJECT_A, tenantId: TENANT_A }, action: "read" }),
	],
	[
		"unknown resource type",
		() => ({ resource: { type: "folder", id: "project-a" }, action: "read" }),
	],
	[
		"inherited resource type name",
		() => ({ resource: { type: "toString", id: "project-a" }, action: "read" }),
	],
	[
		"prototype resource type name",
		() => ({ resource: { type: "__proto__", id: "project-a" }, action: "read" }),
	],
	["non-string action", () => ({ ...read(), action: 1 })],
	["empty action", () => ({ ...read(), action: "" })],
	["unknown action", () => ({ ...read(), action: "delete" })],
	["permission instead of action label", () => ({ ...read(), action: "project:read" })],
	["management permission name", () => ({ ...read(), action: "manage_members" })],
	["inherited action name", () => ({ ...read(), action: "constructor" })],
	["field empty", () => ask("read", VIEWER, "")],
	["field wildcard", () => ask("read", VIEWER, "*")],
	["field wildcard segment", () => ask("read", VIEWER, "body.*")],
	["field globstar", () => ask("read", VIEWER, "**")],
	["field empty segment", () => ask("read", VIEWER, "body..text")],
	["field trailing dot", () => ask("read", VIEWER, "body.")],
	["field unsafe segment", () => ask("read", VIEWER, "__proto__")],
	["field over 512 characters", () => ask("read", VIEWER, "a".repeat(513))],
	[
		"field over 16 segments",
		() => ask("read", VIEWER, Array.from({ length: 17 }, () => "a").join(".")),
	],
	["field non-string", () => ({ ...read(VIEWER), field: 7 })],
	["field null", () => ({ ...read(VIEWER), field: null })],
	["subject not an object", () => ({ ...read(), subject: "viewer" })],
	["subject null", () => ({ ...read(), subject: null })],
	["subject missing id", () => ({ ...read(), subject: { type: "user" } })],
	["subject empty type", () => ({ ...read(), subject: { type: "", id: "viewer" } })],
	[
		"subject extra key",
		() => ({ ...read(), subject: { ...VIEWER, attributes: { clearance: SECRET } } }),
	],
	["subject carrying groups", () => ({ ...read(), subject: { ...VIEWER, groups: [DESIGN] } })],
	["subject carrying assignments", () => ({ ...read(), subject: { ...VIEWER, assignments: [] } })],
];

for (const kind of KINDS) {
	describe(`Exact envelope and safe serialization: request validation (${FACTORY[kind]})`, () => {
		// "Descriptor-safe own data properties/plain object only; no unknown/symbol/nonenumerable/accessor
		// keys; trap failure invalid request" and "Caller cannot supply context, assignments, groups,
		// timestamp, revision or policy selection"
		for (const [name, build] of MALFORMED) {
			test(`${name} is INVALID_REQUEST with no limiter call, provider read or audit event`, async () => {
				const h = await createHarness(kind);
				const result = await h.explain(OWNER, build());
				expectError(result, "INVALID_REQUEST");
				expect(h.limiterInputs).toHaveLength(0);
				expect(h.identityCalls).toHaveLength(0);
				expect(h.readAccessCalls).toHaveLength(0);
				expect(h.auditCalls).toHaveLength(0);
				expect(h.releaseCalls).toBe(0);
				if (kind === "plain") expect(h.clockReads).toBe(0);
				expect(JSON.stringify(result).includes(SECRET)).toBe(false);
			});
		}

		// "User input is bounded declarative data, not permission to execute callbacks."
		for (const where of ["top", "resource", "subject"] as const) {
			test(`an accessor on the ${where} level is INVALID_REQUEST and is never invoked`, async () => {
				const h = await createHarness(kind);
				const counter = { calls: 0 };
				expectError(await h.explain(OWNER, accessorInput(counter, where)), "INVALID_REQUEST");
				expect(counter.calls).toBe(0);
				expect(h.limiterInputs).toHaveLength(0);
				expect(h.identityCalls).toHaveLength(0);
				expect(h.auditCalls).toHaveLength(0);
			});
		}

		// "Unknown static type/action or malformed field -> INVALID_REQUEST" (valid shapes still pass)
		test("frozen and unfrozen plain inputs with and without subject and field are accepted", async () => {
			const h = await createHarness(kind);
			for (const input of [
				read(VIEWER),
				Object.freeze({
					resource: Object.freeze({ ...PROJECT_A }),
					action: "read",
					subject: VIEWER,
				}),
				read(),
				ask("update", EDITOR, "title"),
				ask("read", VIEWER, "body.text"),
			])
				expect((await h.explain(OWNER, input)).code).toBe("EXPLAINED");
		});

		// "a valid field lacking matching allow is explained denial, not request error"
		test("a well-formed field without a matching allow is an explained denial", async () => {
			const h = await createHarness(kind);
			const envelope = expectEnvelope(
				await h.explain(OWNER, ask("update", EDITOR, "secret_notes")),
				{
					resource: PROJECT_A,
					target: EDITOR,
					action: "update",
					field: "secret_notes",
				},
			);
			expect(envelope.decision.allowed).toBe(false);
			expect(envelope.decision.code).toBe("NOT_GRANTED");
		});

		// "Error precedence: config enabled; descriptor-safe capture/input validation; limiter; ..."
		test("validation precedes the limiter: a refusing limiter is never asked about bad input", async () => {
			const h = await createHarness(kind);
			h.acquire = async () => ({ allowed: false });
			expectError(
				await h.explain(OWNER, { resource: PROJECT_A, action: "delete" }),
				"INVALID_REQUEST",
			);
			expect(h.limiterInputs).toHaveLength(0);
			expectError(await h.explain(OWNER, read(VIEWER)), "RATE_LIMITED");
			expect(h.limiterInputs).toHaveLength(1);
		});
	});
}

// =============================================================================================
// API and configuration: error precedence, private denial and target outcomes
// =============================================================================================

for (const kind of KINDS) {
	describe(`API and configuration: private denial and target outcomes (${FACTORY[kind]})`, () => {
		// "Resource absent/wrong tenant, inspector ineligible or inspector denied all NOT_FOUND_OR_DENIED"
		test("absent, other-tenant, ineligible and denied cases are one identical private denial", async () => {
			const h = await createHarness(kind);
			const cases: ReadonlyArray<readonly [string, Ref, unknown, string]> = [
				[
					"resource absent",
					OWNER,
					{ resource: MISSING, action: "read", subject: VIEWER },
					TENANT_A,
				],
				[
					"resource only in another tenant",
					OWNER,
					{ resource: PROJECT_B, action: "read", subject: VIEWER },
					TENANT_A,
				],
				["resource asked from another tenant", OWNER, read(VIEWER), TENANT_B],
				["inspector ineligible", GHOST, read(VIEWER), TENANT_A],
				["inspector outside every tenant", OWNER, read(VIEWER), "tenant_c"],
				["inspector denied", VIEWER, read(EDITOR), TENANT_A],
				["inspector denied with an ineligible target", VIEWER, read(GHOST), TENANT_A],
				["members manager under an explicit inspect permission", MANAGER, read(VIEWER), TENANT_A],
			];
			const serialized = new Set<string>();
			for (const [name, actor, input, tenantId] of cases) {
				h.reset();
				const result = await h.explain(actor, input, tenantId);
				expectError(result, "NOT_FOUND_OR_DENIED");
				serialized.add(JSON.stringify(result));
				expect({ name, audits: h.auditCalls.length }).toEqual({ name, audits: 0 });
				// No target resolution: only the inspector was ever resolved.
				expect({ name, resolved: h.identityCalls.map((call) => call.subject.id) }).toEqual({
					name,
					resolved: [actor.id],
				});
				await flush();
				expect({ name, releases: h.releaseCalls }).toEqual({ name, releases: 1 });
			}
			expect([...serialized]).toEqual([JSON.stringify({ ok: false, code: "NOT_FOUND_OR_DENIED" })]);
		});

		// "An explicit inspect configuration is used whether or not policy grants it; no second members
		// check on denial"
		test("an explicit inspect permission is the only one checked; members does not stand in", async () => {
			const h = await createHarness(kind, { inspect: "explicit" });
			expectError(await h.explain(MANAGER, read(VIEWER)), "NOT_FOUND_OR_DENIED");
			expect((await h.explain(AUDITOR, read(VIEWER))).code).toBe("EXPLAINED");
		});

		// "`configuration.management.inspect ?? configuration.management.members`"
		test("without an inspect permission the members permission is the inspection permission", async () => {
			const h = await createHarness(kind, { inspect: "fallback" });
			expect((await h.explain(MANAGER, read(VIEWER))).code).toBe("EXPLAINED");
			expectError(await h.explain(AUDITOR, read(VIEWER)), "NOT_FOUND_OR_DENIED");
		});

		// "unavailable/throwing/malformed inspector provider -> unavailable"
		test("a throwing, rejecting or malformed inspector provider is INSPECTION_UNAVAILABLE", async () => {
			const behaviours: ReadonlyArray<readonly [string, () => unknown]> = [
				[
					"throws",
					() => {
						throw new Error(SECRET);
					},
				],
				["rejects", () => Promise.reject(new Error(SECRET))],
				["answers without subject or scope", () => Promise.resolve({ eligible: true })],
				[
					"answers assignments that are not a list",
					() => Promise.resolve({ ...defaultPrincipal(TENANT_A, OWNER), assignments: "all" }),
				],
			];
			for (const [name, behaviour] of behaviours) {
				const h = await createHarness(kind);
				h.resolvePrincipal = behaviour;
				const result = await h.explain(OWNER, read(VIEWER));
				expect({ name, code: result.code }).toEqual({ name, code: "INSPECTION_UNAVAILABLE" });
				expectError(result, "INSPECTION_UNAVAILABLE");
				expect(h.auditCalls).toHaveLength(0);
				expect(h.identityCalls).toHaveLength(1);
			}
		});

		// "Operational loader/limiter/evaluator faults -> INSPECTION_UNAVAILABLE"
		test("a resource loader that throws or rejects is INSPECTION_UNAVAILABLE without audit", async () => {
			for (const behaviour of [
				() => {
					throw new Error(SECRET);
				},
				() => Promise.reject(new Error(SECRET)),
			]) {
				const h = await createHarness(kind);
				h.readAccess = behaviour;
				expectError(await h.explain(OWNER, read(VIEWER)), "INSPECTION_UNAVAILABLE");
				expect(h.auditCalls).toHaveLength(0);
				expect(h.identityCalls.map((call) => call.subject.id)).toEqual([OWNER.id]);
			}
		});

		// "After permission passes, absent/eligible:false target -> TARGET_UNAVAILABLE"
		test("an ineligible or absent target is TARGET_UNAVAILABLE with one target_unavailable audit", async () => {
			for (const [name, behaviour] of [
				["ineligible target", undefined],
				["absent target", () => Promise.resolve(undefined)],
			] as const) {
				const h = await createHarness(kind);
				const target = name === "ineligible target" ? GHOST : VIEWER;
				if (behaviour) {
					h.resolvePrincipal = (input) =>
						input.subject.id === target.id
							? behaviour()
							: Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
				}
				const result = await h.explain(OWNER, read(target));
				expectError(result, "TARGET_UNAVAILABLE");
				expect(h.auditCalls).toHaveLength(1);
				expect(h.auditCalls[0]?.event.outcome).toBe("target_unavailable");
				expect(h.auditCalls[0]?.event.target).toEqual(target);
				await flush();
				expect(h.releaseCalls).toBe(1);
			}
		});

		// "wrong-ref/tenant/group or malformed returned target -> INSPECTION_UNAVAILABLE" and
		// "Invalid Core target binding is unavailable, not fabricated denial"
		test("a wrong, foreign, group, malformed or failing target is INSPECTION_UNAVAILABLE", async () => {
			const scope = { resource: { type: "project", id: "project-a" }, appliesTo: "self" };
			const targets: ReadonlyArray<
				readonly [string, Ref, (input: { tenantId: string; subject: Ref }) => unknown]
			> = [
				[
					"wrong subject",
					VIEWER,
					(input) =>
						Promise.resolve({
							...defaultPrincipal(input.tenantId, input.subject),
							subject: EDITOR,
						}),
				],
				[
					"wrong tenant scope",
					VIEWER,
					(input) =>
						Promise.resolve({
							...defaultPrincipal(input.tenantId, input.subject),
							tenantScope: { type: "workspace", id: TENANT_B },
						}),
				],
				[
					"provider-discovered group",
					DESIGN,
					(input) => Promise.resolve(defaultPrincipal(input.tenantId, input.subject)),
				],
				["malformed principal", VIEWER, () => Promise.resolve({ eligible: true })],
				[
					"throwing provider",
					VIEWER,
					() => {
						throw new Error(SECRET);
					},
				],
				["rejecting provider", VIEWER, () => Promise.reject(new Error(SECRET))],
				[
					"malformed Core assignment",
					VIEWER,
					(input) =>
						Promise.resolve({
							...defaultPrincipal(input.tenantId, input.subject),
							assignments: [
								{
									subject: VIEWER,
									role: "project_viewer",
									scope: { resource: { type: "project" }, appliesTo: "self" },
								},
							],
						}),
				],
				[
					"unknown Core role",
					VIEWER,
					(input) =>
						Promise.resolve({
							...defaultPrincipal(input.tenantId, input.subject),
							assignments: [{ subject: VIEWER, role: "project_ghost", scope }],
						}),
				],
			];
			for (const [name, target, behaviour] of targets) {
				const h = await createHarness(kind);
				h.resolvePrincipal = (input) =>
					input.subject.id === target.id
						? behaviour(input)
						: Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
				const result = await h.explain(OWNER, read(target));
				expect({ name, code: result.code }).toEqual({ name, code: "INSPECTION_UNAVAILABLE" });
				expectError(result, "INSPECTION_UNAVAILABLE");
				expect({ name, audits: h.auditCalls.map((call) => call.event.outcome) }).toEqual({
					name,
					audits: ["unavailable"],
				});
				// "Audit.target is validated requested ResourceRef ... not a successfully resolved target"
				expect(h.auditCalls[0]?.event.target).toEqual(target);
			}
		});

		// "actual valid explicit deny/not-granted remains an explained decision"
		test("explicit deny and not-granted for a valid target are explained, never errors", async () => {
			const h = await createHarness(kind);
			const deny = expectEnvelope(await h.explain(OWNER, ask("export", EDITOR)), {
				resource: PROJECT_A,
				target: EDITOR,
				action: "export",
			});
			expect(deny.decision).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
			const notGranted = expectEnvelope(await h.explain(OWNER, read(OUTSIDER)), {
				resource: PROJECT_A,
				target: OUTSIDER,
				action: "read",
			});
			expect(notGranted.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			expect(h.auditCalls.map((call) => call.event.outcome)).toEqual(["explained", "explained"]);
		});

		// "Runtime internal fault reporter forces unavailable with no partial trace, even if Core returns
		// INVALID_REQUEST"
		test("a Core evaluator fault while evaluating the target is INSPECTION_UNAVAILABLE", async () => {
			const h = await createHarness(kind);
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
			h.reset();
			const result = await withCoreRoleFault("project_faulty", () =>
				h.explain(OWNER, read(FAULTY)),
			);
			expectError(result, "INSPECTION_UNAVAILABLE");
			expect(h.auditCalls.map((call) => call.event.outcome)).toEqual(["unavailable"]);
			expectExactKeys(h.auditCalls[0]?.event, [
				"schema",
				"version",
				"inspectionId",
				"tenantId",
				"actor",
				"resource",
				"target",
				"action",
				"evaluatedAt",
				"outcome",
				"redactionVersion",
				...(Object.hasOwn(h.auditCalls[0]?.event ?? {}, "policyDigest") ? ["policyDigest"] : []),
			]);
		});

		// "invalid Core codes or internal reporter fault -> INSPECTION_UNAVAILABLE" (inspector check)
		test("a Core evaluator fault in the inspector check is unavailable, not a private denial", async () => {
			const h = await createHarness(kind);
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
			h.reset();
			const result = await withCoreRoleFault("project_faulty", () =>
				h.explain(FAULTY, read(VIEWER)),
			);
			expectError(result, "INSPECTION_UNAVAILABLE");
			expect(h.auditCalls).toHaveLength(0);
			expect(h.identityCalls.map((call) => call.subject.id)).toEqual([FAULTY.id]);
		});
	});
}

// =============================================================================================
// R2 resolved inspection precision: operation order and disclosure boundaries
// =============================================================================================

for (const kind of KINDS) {
	describe(`R2 resolved inspection precision: operation order (${FACTORY[kind]})`, () => {
		const withoutClock = (log: readonly string[]) => log.filter((entry) => entry !== "clock");

		// "Operation order: enabled; capture/validate; generate inspectionId; acquire root instance slot;
		// limiter; inspector/resource; fixed clock; permission; target; evaluate; serialize; audit."
		test("stages run limiter, inspector, resource, clock, target, audit, then release", async () => {
			const h = await createHarness(kind);
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
			await flush();
			const expected = [
				"limiter",
				"identity:owner",
				"readAccess",
				"clock",
				"identity:viewer",
				"audit",
				"release",
			];
			if (kind === "plain") expect(h.log).toEqual(expected);
			else expect(withoutClock(h.log)).toEqual(withoutClock(expected));
		});

		// "Resource loads once through existing tenant adapter with projection:false"
		test("the resource is read once, unprojected, with no other adapter read", async () => {
			const h = await createHarness(kind);
			await h.explain(OWNER, read(VIEWER));
			expect(h.readAccessCalls).toHaveLength(1);
			expect(h.readAccessCalls[0]?.tenantId).toBe(TENANT_A);
			expect(h.readAccessCalls[0]?.resourceId).toBe(PROJECT_A.id);
			expect(h.readAccessCalls[0]?.requestingPrincipals).toBeUndefined();
			expect(
				h.log.filter(
					(entry) =>
						entry !== "readAccess" &&
						!entry.startsWith("identity") &&
						!["limiter", "clock", "audit", "release"].includes(entry),
				),
			).toEqual([]);
		});

		// "No target resolver before inspection authorization."
		test("a denied inspector never reaches target resolution, audit or a second check", async () => {
			const h = await createHarness(kind);
			expectError(await h.explain(VIEWER, read(EDITOR)), "NOT_FOUND_OR_DENIED");
			await flush();
			expect(withoutClock(h.log)).toEqual(["limiter", "identity:viewer", "readAccess", "release"]);
		});

		// "limiter ... before resource/target loads"
		test("a limiter refusal is RATE_LIMITED before any identity or resource load", async () => {
			const h = await createHarness(kind);
			h.acquire = async () => ({ allowed: false });
			const result = await h.explain(OWNER, read(VIEWER));
			expectError(result, "RATE_LIMITED");
			expect(withoutClock(h.log)).toEqual(["limiter"]);
			expect(h.releaseCalls).toBe(0);
		});

		// "InspectionLimiter.acquire({tenantId,actor,inspectionId,signal})" and "Limiter actor and audit
		// actor are ResourceRef of authenticated bound inspector"
		test("the limiter receives exactly tenant, bound actor, the envelope's inspectionId and a live signal", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(AUDITOR, read(VIEWER)));
			expect(h.limiterInputs).toHaveLength(1);
			const input = h.limiterInputs[0];
			expectExactKeys(input, ["tenantId", "actor", "inspectionId", "signal"]);
			expect(input?.tenantId).toBe(TENANT_A);
			expect(input?.actor).toEqual(AUDITOR);
			expectExactKeys(input?.actor, ["type", "id"]);
			expect(input?.inspectionId).toBe(envelope.inspectionId);
			expect(input?.signal).toBeInstanceOf(AbortSignal);
			expect(h.limiterAbortedAtCall[0]).toBe(false);
		});

		// "Context exactly current trusted Sharing context tenantId/sharingRevision"
		test("the target is evaluated under exactly the trusted tenant and revision context", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(OWNER, read(SECRETIVE)));
			const expected = await coreExplanation(h, SECRETIVE, "project:read");
			expect(expected.allowed).toBe(true);
			expect(canonical(envelope.decision)).toBe(canonical(envelopeDecisionFrom(expected)));
		});
	});
}

// =============================================================================================
// API and configuration: inspector and target separation
// =============================================================================================

for (const kind of KINDS) {
	describe(`API and configuration: inspector and target separation (${FACTORY[kind]})`, () => {
		// "The inspector check is a separate check over its own binding, not the target parity oracle."
		test("the inspector's broad access does not leak into a narrower target's decision", async () => {
			const h = await createHarness(kind);
			const envelope = expectEnvelope(await h.explain(OWNER, ask("update", VIEWER)), {
				resource: PROJECT_A,
				target: VIEWER,
				action: "update",
			});
			expect(envelope.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			expect(envelope.decision.trace.every((entry) => entry.role === "project_viewer")).toBe(true);
			expect(JSON.stringify(envelope).includes("project_owner")).toBe(false);
		});

		// "Inspector and target are independently resolved"
		test("an inspector without the action can still see that a target has it", async () => {
			const h = await createHarness(kind);
			const envelope = expectEnvelope(await h.explain(AUDITOR, read(VIEWER)), {
				resource: PROJECT_A,
				target: VIEWER,
				action: "read",
			});
			expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
			expect(JSON.stringify(envelope).includes("project_auditor")).toBe(false);
			const own = await h.tenant(AUDITOR).authorize({ resource: PROJECT_A, action: "read" });
			expect(own.allowed).toBe(false);
		});

		// "subject defaults to bound authenticated actor"
		test("an omitted subject inspects the bound actor and resolves identity once", async () => {
			const h = await createHarness(kind);
			const envelope = expectEnvelope(await h.explain(AUDITOR, read()), {
				resource: PROJECT_A,
				target: AUDITOR,
				action: "read",
			});
			expect(envelope.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			expect(h.identityCalls).toEqual([{ tenantId: TENANT_A, subject: AUDITOR }]);
			expect(h.auditCalls[0]?.event.target).toEqual(AUDITOR);
		});

		// "When target selector equals bound actor, reuse frozen inspector principal for target"
		test("a subject equal to the bound actor reuses the inspector principal", async () => {
			const h = await createHarness(kind);
			expectEnvelope(await h.explain(OWNER, read(OWNER)), {
				resource: PROJECT_A,
				target: OWNER,
				action: "read",
			});
			expect(h.identityCalls).toEqual([{ tenantId: TENANT_A, subject: OWNER }]);
		});

		// "otherwise resolve target once"
		test("a different target is resolved exactly once", async () => {
			const h = await createHarness(kind);
			await h.explain(OWNER, read(GROUPED));
			expect(h.identityCalls.map((call) => call.subject.id)).toEqual([OWNER.id, GROUPED.id]);
		});

		// "groups cannot be actors/targets"
		test("a group target found by the provider is INSPECTION_UNAVAILABLE", async () => {
			const h = await createHarness(kind);
			expectError(await h.explain(OWNER, read(DESIGN)), "INSPECTION_UNAVAILABLE");
		});
	});
}

// =============================================================================================
// Acceptance (Clarifications): one clock value
// =============================================================================================

describe("Acceptance and dependencies (Clarifications): one clock value (createSharing)", () => {
	// "capture `.getTime()` once after resource/principal capture and before inspector projection"
	test("the configured clock is read exactly once and evaluatedAt is that sample", async () => {
		const h = await createHarness("plain");
		const envelope = explained(await h.explain(OWNER, read(VIEWER)));
		expect(h.clockReads).toBe(1);
		expect(envelope.evaluatedAt).toBe(T);
		expect(h.auditCalls[0]?.event.evaluatedAt).toBe(T);
	});

	// "Use the same time for inspector/target membership-expiry projection."
	test("one sample decides expiry for both inspector and target even if the clock moves", async () => {
		const h = await createHarness("plain", {
			memberships: [
				{ subject: AUDITOR, role: "auditor", expiresAt: new Date(T + 30_000) },
				{ subject: VIEWER, role: "viewer", expiresAt: new Date(T + 30_000) },
			],
		});
		let reads = 0;
		h.now = () => new Date(reads++ === 0 ? T : T + 60_000);
		const envelope = expectEnvelope(await h.explain(AUDITOR, read(VIEWER)), {
			resource: PROJECT_A,
			target: VIEWER,
			action: "read",
		});
		expect(envelope.decision.allowed).toBe(true);
		expect(envelope.evaluatedAt).toBe(T);
		expect(h.clockReads).toBe(1);
	});

	// "expiry equality at fixed clock" and "A membership at or past this instant grants nothing."
	test("a membership expiring exactly at the sample is expired for inspector and target alike", async () => {
		const memberships = [
			{ subject: AUDITOR, role: "auditor", expiresAt: new Date(T) },
			{ subject: VIEWER, role: "viewer", expiresAt: new Date(T) },
		];
		const h = await createHarness("plain", { memberships });
		expectError(await h.explain(AUDITOR, read(VIEWER)), "NOT_FOUND_OR_DENIED");
		const envelope = explained(await h.explain(OWNER, read(VIEWER)));
		expect(envelope.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		expect(canonical(envelope.decision)).toBe(
			canonical(envelopeDecisionFrom(await coreExplanation(h, VIEWER, "project:read"))),
		);
		const later = await createHarness("plain", {
			memberships: memberships.map((membership) => ({ ...membership, expiresAt: new Date(T + 1) })),
		});
		const live = explained(await later.explain(AUDITOR, read(VIEWER)));
		expect(live.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
	});

	// "validate safe nonnegative milliseconds"
	test("an invalid clock value is INSPECTION_UNAVAILABLE before permission, target or audit", async () => {
		const clocks: ReadonlyArray<readonly [string, () => unknown]> = [
			["NaN date", () => new Date(Number.NaN)],
			["negative instant", () => new Date(-1)],
			["number instead of Date", () => T],
			["undefined", () => undefined],
			[
				"throwing clock",
				() => {
					throw new Error(SECRET);
				},
			],
		];
		for (const [name, now] of clocks) {
			const h = await createHarness("plain");
			h.now = now;
			const result = await h.explain(OWNER, read(VIEWER));
			expect({ name, code: result.code }).toEqual({ name, code: "INSPECTION_UNAVAILABLE" });
			expectError(result, "INSPECTION_UNAVAILABLE");
			expect(h.auditCalls).toHaveLength(0);
			expect(h.identityCalls.map((call) => call.subject.id)).toEqual([OWNER.id]);
		}
	});
});

// =============================================================================================
// API and configuration: capture is immutable
// =============================================================================================

function mutableCopy(state: SharingAccessSnapshot): Record<string, unknown> {
	return {
		...state,
		resource: {
			ref: { ...state.resource.ref },
			ancestors: [...state.resource.ancestors],
			attributes: JSON.parse(JSON.stringify(state.resource.attributes)) as Record<string, unknown>,
		},
		ownership: { ...state.ownership },
		memberships: state.memberships.map((membership) => ({ ...membership })),
	};
}

for (const kind of KINDS) {
	describe(`API and configuration: captured inputs are frozen (${FACTORY[kind]})`, () => {
		// "Freeze runtime/policy, subject/principals/assignments/resource and one clock value before target
		// evaluation" (caller input)
		test("mutating the caller's input after the call starts changes nothing", async () => {
			const h = await createHarness(kind);
			const input = {
				resource: { type: "project", id: "project-a" },
				action: "read",
				subject: { type: "user", id: "viewer" },
			};
			const pending = h.explain(OWNER, input);
			input.resource.id = "project-missing";
			input.action = "update";
			input.subject.id = "owner";
			const envelope = expectEnvelope(await pending, {
				resource: PROJECT_A,
				target: VIEWER,
				action: "read",
			});
			expect(envelope.decision.allowed).toBe(true);
			expect(h.limiterInputs[0]?.actor).toEqual(OWNER);
			expect(h.auditCalls[0]?.event.target).toEqual(VIEWER);
			expect(h.auditCalls[0]?.event.action).toBe("read");
		});

		// "Both bindings use this same frozen full resource state"
		test("mutating the adapter's returned records after capture changes nothing", async () => {
			const h = await createHarness(kind);
			const original = await currentState(h);
			let returned: Record<string, unknown> | undefined;
			h.readAccess = async (input) => {
				const state = await h.memory.readAccess(input);
				returned = state ? mutableCopy(state) : undefined;
				return returned;
			};
			let inspectorPrincipal: Record<string, unknown> | undefined;
			h.resolvePrincipal = (input) => {
				if (input.subject.id === OWNER.id) {
					inspectorPrincipal = { ...defaultPrincipal(input.tenantId, input.subject) };
					return Promise.resolve(inspectorPrincipal);
				}
				// Runs after inspector and resource capture: rewrite everything already returned.
				if (returned) {
					(returned.memberships as unknown[]).length = 0;
					returned.sharingRevision = "999";
					const resource = returned.resource as { attributes: Record<string, unknown> };
					resource.attributes.flag = "no";
					returned.ownership = { subject: VIEWER, createdAt: new Date(T), createdBy: VIEWER };
				}
				if (inspectorPrincipal) {
					inspectorPrincipal.subject = { type: "user", id: "intruder" };
					inspectorPrincipal.eligible = false;
				}
				return Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
			};
			h.append = async () => {
				if (returned) returned.sharingRevision = "1000";
			};
			const envelope = expectEnvelope(await h.explain(OWNER, ask("comment", VIEWER)), {
				resource: PROJECT_A,
				target: VIEWER,
				action: "comment",
			});
			expect(envelope.sharingRevision).toBe(original.sharingRevision);
			expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
			expect(canonical(envelope.decision)).toBe(
				canonical(envelopeDecisionFrom(await coreExplanation(h, VIEWER, "project:comment"))),
			);
			expect(h.auditCalls[0]?.event.actor).toEqual(OWNER);
		});

		// "Freeze runtime/policy ... before target evaluation" (policy source)
		test("mutating the caller's raw policy document after construction changes nothing", async () => {
			const source = rawPolicy();
			const h = await createHarness(kind, { policySource: source });
			h.resolvePrincipal = (input) => {
				const roles = source.roles as Record<string, { rules: unknown[] }>;
				const viewerRole = roles.project_viewer;
				if (viewerRole) {
					viewerRole.rules.length = 0;
					viewerRole.rules.push({ effect: "deny", permission: "project:read" });
				}
				return Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
			};
			const envelope = explained(await h.explain(OWNER, read(VIEWER)));
			expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
			expect(envelope.policyDigest).toBe(computeDigest(POLICY));
			expect((await h.explain(OWNER, read(VIEWER))).ok).toBe(true);
		});
	});
}

describe("API and configuration: one pinned runtime per call (createVersionedSharing)", () => {
	// "Pin runtime selection once, never mix policy generations."
	test("a policy published while the call runs does not change that call's decision or digest", async () => {
		const h = await createHarness("versioned");
		const root = h.root as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
		const before = explained(await h.explain(OWNER, ask("comment", VIEWER)));
		expect(before.decision.allowed).toBe(true);
		const nextPolicy = policyOf(rawPolicy({ viewerComments: false }));
		let published = false;
		h.resolvePrincipal = async (input) => {
			if (input.subject.id === VIEWER.id && !published) {
				published = true;
				const saved = await root.policies.saveDraft({ policy: nextPolicy, actor: OWNER });
				if (!saved.ok) throw new Error(`fixture: ${saved.code}`);
				const activated = await root.policies.publish({
					digest: saved.digest,
					expectedGeneration: root.current().generation,
					actor: OWNER,
				});
				if (!activated.ok) throw new Error(`fixture: ${activated.code}`);
			}
			return defaultPrincipal(input.tenantId, input.subject);
		};
		const during = explained(await h.explain(OWNER, ask("comment", VIEWER)));
		expect(published).toBe(true);
		expect(during.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(during.policyDigest).toBe(before.policyDigest);
		expect(during.policyVersion).toBe(before.policyVersion);
		const after = explained(await h.explain(OWNER, ask("comment", VIEWER)));
		expect(after.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		expect(after.policyDigest).toBe(computeDigest(nextPolicy));
		expect(after.policyDigest).not.toBe(before.policyDigest);
	});
});

// =============================================================================================
// API and configuration: single evaluation and decision parity
// =============================================================================================

const PARITY_CASES: ReadonlyArray<readonly [string, Ref, string, string]> = [
	["allow", VIEWER, "read", "ALLOWED"],
	["inherited allow", EDITOR, "read", "ALLOWED"],
	["allow through a group", GROUPED, "read", "ALLOWED"],
	["owner allow", OWNER, "update", "ALLOWED"],
	["conditional allow", LOGIC, "comment", "ALLOWED"],
	["explicit deny", EDITOR, "export", "EXPLICIT_DENY"],
	["not granted to a member", VIEWER, "update", "NOT_GRANTED"],
	["not granted to an outsider", OUTSIDER, "read", "NOT_GRANTED"],
];
const FIELD_CASES: ReadonlyArray<readonly [string, Ref, string, string, string]> = [
	["field allow", EDITOR, "update", "title", "ALLOWED"],
	["field pattern allow", EDITOR, "update", "body.text", "ALLOWED"],
	["field not granted", EDITOR, "update", "secret_notes", "NOT_GRANTED"],
	["field explicit deny", EDITOR, "export", "title", "EXPLICIT_DENY"],
	["resource-wide rule covers a field", VIEWER, "read", "title", "ALLOWED"],
];

for (const kind of KINDS) {
	describe(`API and configuration: decision parity (${FACTORY[kind]})`, () => {
		// "derive ordinary allowed/code/matched projection from this result" (parity with authorize)
		for (const [name, target, action, code] of PARITY_CASES) {
			test(`${name}: allowed, code, permission and matched agree with authorize`, async () => {
				const h = await createHarness(kind);
				const envelope = expectEnvelope(await h.explain(OWNER, ask(action, target)), {
					resource: PROJECT_A,
					target,
					action,
				});
				const ordinary: SharingDecision = await h
					.tenant(target)
					.authorize({ resource: PROJECT_A, action });
				expect(envelope.decision.code).toBe(code);
				expect(envelope.decision.allowed).toBe(ordinary.allowed);
				expect(envelope.decision.permission).toBe(ACTIONS[action as keyof typeof ACTIONS]);
				if (ordinary.decision) {
					expect(envelope.decision.code).toBe(ordinary.decision.code);
					expect(envelope.decision.permission).toBe(ordinary.decision.permission);
					expect(envelope.decision.matched).toEqual(ordinary.decision.matched);
				} else {
					expect(ordinary.code).toBe("NOT_FOUND_OR_DENIED");
				}
			});
		}

		// "present is canonical existing loaded field-access semantics for configured action permission"
		for (const [name, target, action, field, code] of FIELD_CASES) {
			test(`${name}: the field decision agrees with the existing loaded field access`, async () => {
				const h = await createHarness(kind);
				const envelope = expectEnvelope(await h.explain(OWNER, ask(action, target, field)), {
					resource: PROJECT_A,
					target,
					action,
					field,
				});
				const access = buildRuntime(
					captureSharingOptions(h.sharingOptions as never, h.resources as never),
					h.policy,
					h.resources,
				).access;
				const state = await currentState(h);
				const ordinary = runtimeInternal.evaluateLoadedFieldAccess(
					access,
					{ tenantId: TENANT_A, actor: target },
					{ resource: PROJECT_A, action },
					defaultPrincipal(TENANT_A, target),
					state,
					field,
				);
				expect(envelope.decision.code).toBe(code);
				expect(envelope.decision.allowed).toBe(ordinary.allowed);
				if (ordinary.decision) {
					expect(envelope.decision.code).toBe(ordinary.decision.code);
					expect(envelope.decision.matched).toEqual(ordinary.decision.matched);
				}
			});
		}
	});
}

// =============================================================================================
// Exact envelope and safe serialization: the envelope
// =============================================================================================

for (const kind of KINDS) {
	describe(`Exact envelope and safe serialization: envelope (${FACTORY[kind]})`, () => {
		// "InspectionEnvelope = {schema:"rolebook-inspection",version:1,...}" "Optional keys omitted."
		test("the envelope has exactly the specified keys and values, field omitted when absent", async () => {
			const h = await createHarness(kind);
			const state = await currentState(h);
			const envelope = expectEnvelope(await h.explain(OWNER, read(VIEWER)), {
				resource: PROJECT_A,
				target: VIEWER,
				action: "read",
			});
			expect(Object.hasOwn(envelope, "field")).toBe(false);
			expect(envelope.evaluatedAt).toBe(T);
			expect(envelope.sharingRevision).toBe(state.sharingRevision);
			expect(envelope.policyDigest).toBe(sha256Hex(canonicalPolicyJson(POLICY)));
			expect(envelope.policyDigest).toBe(computeDigest(h.policy));
			expect(envelope.decision.permission).toBe("project:read");
		});

		// "field?:string"
		test("a requested field is echoed in the envelope", async () => {
			const h = await createHarness(kind);
			const envelope = expectEnvelope(await h.explain(OWNER, ask("update", EDITOR, "body.text")), {
				resource: PROJECT_A,
				target: EDITOR,
				action: "update",
				field: "body.text",
			});
			expect(envelope.field).toBe("body.text");
		});

		// "inspectionId cryptographic random128 bits encoded32lowerhex generated server-side per attempt"
		test("every attempt gets a fresh inspectionId", async () => {
			const h = await createHarness(kind);
			const ids = new Set<string>();
			for (let attempt = 0; attempt < 8; attempt += 1)
				ids.add(explained(await h.explain(OWNER, read(VIEWER))).inspectionId);
			expect(ids.size).toBe(8);
			for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
		});

		// "sharingRevision is the existing opaque revision string; no numeric coercion"
		test("an opaque revision beyond the safe integer range is echoed unchanged", async () => {
			const h = await createHarness(kind);
			const revision = "9007199254740993";
			h.readAccess = async (input) => {
				const state = await h.memory.readAccess(input);
				return state ? { ...state, sharingRevision: revision } : undefined;
			};
			const envelope = explained(await h.explain(OWNER, read(VIEWER)));
			expect(envelope.sharingRevision).toBe(revision);
		});

		// "Returned result is immutable." "Deep freeze result."
		test("explained and error results are deeply frozen", async () => {
			const h = await createHarness(kind);
			const result = await h.explain(OWNER, read(VIEWER));
			expectDeepFrozen(result);
			for (const error of [
				await h.explain(OWNER, { resource: PROJECT_A, action: "delete" }),
				await h.explain(VIEWER, read(EDITOR)),
				await h.explain(OWNER, read(GHOST)),
			])
				expectDeepFrozen(error);
		});

		// "Optional policyVersion copied from runtime only."
		test("policyVersion, when present, is the runtime's evaluation policy version", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(OWNER, read(VIEWER)));
			const described = await h.tenant(OWNER).describeAccess({ resource: PROJECT_A });
			if (!described.ok) throw new Error("fixture: owner must describe");
			if (kind === "versioned") expect(envelope.policyVersion).toBe(described.access.policyVersion);
			else if (Object.hasOwn(envelope, "policyVersion"))
				expect(typeof envelope.policyVersion).toBe("string");
		});

		// "InspectionDecision exact allowed:boolean,code:DecisionCode,permission:string,matched?,trace,..."
		test("an allow carries matched; a not-granted decision omits it", async () => {
			const h = await createHarness(kind);
			const allowed = explained(await h.explain(OWNER, read(GROUPED)));
			expect(allowed.decision.matched).toEqual({
				effect: "allow",
				role: "project_viewer",
				permission: "project:read",
				via: DESIGN,
			});
			const denied = explained(await h.explain(OWNER, read(OUTSIDER)));
			expect(Object.hasOwn(denied.decision, "matched")).toBe(false);
			expect(denied.decision.trace).toEqual([]);
		});

		// "No detail/message/cause on error."
		test("every error is exactly ok and code", async () => {
			const h = await createHarness(kind);
			h.append = async () => {
				throw Object.assign(new Error(SECRET), { cause: SECRET });
			};
			const errors = [
				await h.explain(OWNER, { resource: PROJECT_A, action: "delete" }),
				await h.explain(VIEWER, read(EDITOR)),
				await h.explain(OWNER, read(GHOST)),
				await h.explain(OWNER, read(VIEWER)),
			];
			expect(errors.map((error) => error.code)).toEqual([
				"INVALID_REQUEST",
				"NOT_FOUND_OR_DENIED",
				"INSPECTION_UNAVAILABLE",
				"INSPECTION_UNAVAILABLE",
			]);
			for (const error of errors) expectExactKeys(error, ["ok", "code"]);
		});
	});
}

// =============================================================================================
// Exact envelope and safe serialization: redaction
// =============================================================================================

for (const kind of KINDS) {
	describe(`Exact envelope and safe serialization: redaction (${FACTORY[kind]})`, () => {
		// "redaction of unique secret sentinel literals" and "No `where`, literal values, fields-pattern
		// arrays, subject/resource attribute bags, context, assignment list, emails/tokens or exception text"
		test("a planted secret never appears in an envelope, error, limiter input or audit event", async () => {
			const h = await createHarness(kind);
			const issued = await h.tenant(OWNER).execute({
				kind: "issueInvitation",
				resource: PROJECT_A,
				recipient: { type: "email", email: SECRET_EMAIL },
				role: "viewer",
				expiresAt: new Date(T + HOUR),
				idempotencyKey: "invite-secret",
			});
			if (!issued.ok || !issued.invitation) throw new Error("fixture: invitation not issued");
			const token = issued.invitation.token;
			h.reset();
			const secretRead = await h.explain(OWNER, read(SECRETIVE));
			const results = [
				secretRead,
				await h.explain(OWNER, ask("read", SECRETIVE, "title")),
				await h.explain(OWNER, ask("update", EDITOR, "body.text")),
				await h.explain(OWNER, read(GHOST)),
				await h.explain(OWNER, read(VIEWER, { context: { note: SECRET } })),
				await h.explain(VIEWER, read(SECRETIVE)),
			];
			expect(explained(secretRead).decision.allowed).toBe(true);
			const visible = JSON.stringify({
				results,
				audit: h.auditCalls.map((call) => call.event),
				limiter: h.limiterInputs.map(({ signal: _signal, ...rest }) => rest),
			});
			for (const needle of [SECRET, token, "example.test", "@"])
				expect(visible.includes(needle)).toBe(false);
			for (const result of results) {
				const keys = deepKeys(result);
				for (const key of FORBIDDEN_KEYS) expect(keys.has(key)).toBe(false);
			}
			for (const call of h.auditCalls) {
				const keys = deepKeys(call.event);
				for (const key of [...FORBIDDEN_KEYS, "trace", "decision", "details", "condition"])
					expect(keys.has(key)).toBe(false);
			}
		});
	});
}

// =============================================================================================
// R2: condition trace budget is exactly the delivered Core behaviour
// =============================================================================================

interface TraceFeatures {
	statuses: Set<string>;
	results: Set<string>;
	operators: Set<string>;
	reasonCodes: Set<string>;
	childrenTruncated: boolean;
	skippedChildren: boolean;
	partialTree: boolean;
}

function traceFeatures(trace: readonly { readonly details?: unknown }[]): TraceFeatures {
	const features: TraceFeatures = {
		statuses: new Set(),
		results: new Set(),
		operators: new Set(),
		reasonCodes: new Set(),
		childrenTruncated: false,
		skippedChildren: false,
		partialTree: false,
	};
	for (const entry of trace) {
		const details = entry.details as
			| { reasonCode: string; condition: Record<string, unknown> }
			| undefined;
		if (!details) continue;
		features.reasonCodes.add(details.reasonCode);
		const condition = details.condition;
		features.statuses.add(String(condition.status));
		if (condition.status === "evaluated") {
			features.results.add(String(condition.result));
			if (condition.truncated === true && condition.tree !== undefined) features.partialTree = true;
		}
		walk(condition.tree, (node) => {
			const record = node as Record<string, unknown>;
			if (record.kind === "logical") {
				features.operators.add(String(record.operator));
				if (record.childrenTruncated === true) features.childrenTruncated = true;
				if (typeof record.skippedChildren === "number" && record.skippedChildren > 0)
					features.skippedChildren = true;
			}
		});
	}
	return features;
}

const TRACE_CASES: ReadonlyArray<
	readonly [
		string,
		Ref,
		string,
		string | undefined,
		(features: TraceFeatures, core: DecisionExplanation) => void,
	]
> = [
	[
		"absent condition on an unconditional matched rule",
		VIEWER,
		"read",
		undefined,
		(features) => {
			expect(features.statuses.has("absent")).toBe(true);
			expect(features.reasonCodes.has("MATCHED")).toBe(true);
		},
	],
	[
		"logical operators, short-circuit skips, unknown results and not-evaluated rules",
		LOGIC,
		"comment",
		undefined,
		(features) => {
			for (const operator of ["all", "any", "none", "not"])
				expect(features.operators.has(operator)).toBe(true);
			expect(features.results.has("unknown")).toBe(true);
			expect(features.results.has("false")).toBe(true);
			expect(features.results.has("true")).toBe(true);
			expect(features.skippedChildren).toBe(true);
			expect(features.statuses.has("not_evaluated")).toBe(true);
			for (const code of [
				"PERMISSION_MISMATCH",
				"CONDITION_FALSE",
				"CONDITION_UNKNOWN_ALLOW",
				"MATCHED",
			])
				expect(features.reasonCodes.has(code)).toBe(true);
		},
	],
	[
		"field mismatch is not evaluated",
		EDITOR,
		"update",
		"secret_notes",
		(features) => {
			expect(features.reasonCodes.has("FIELD_MISMATCH")).toBe(true);
		},
	],
	[
		"inherited rule names its defining role",
		EDITOR,
		"read",
		undefined,
		(_features, core) => {
			expect(core.trace.some((entry) => entry.role === "project_viewer")).toBe(true);
		},
	],
	[
		"group attribution through via",
		GROUPED,
		"read",
		undefined,
		(_features, core) => {
			expect(core.trace.some((entry) => entry.via?.id === DESIGN.id)).toBe(true);
		},
	],
	[
		"secret literals evaluate without being carried",
		SECRETIVE,
		"read",
		undefined,
		(features) => {
			expect(features.results.has("true")).toBe(true);
		},
	],
	[
		"shared node budget truncates a retained rule's tree",
		BUDGET,
		"comment",
		undefined,
		(features, core) => {
			expect(core.conditionTraceTruncated).toBe(true);
			expect(features.childrenTruncated).toBe(true);
			expect(features.partialTree).toBe(true);
		},
	],
	[
		"rule cap of 64 with traceTruncated",
		WIDE,
		"comment",
		undefined,
		(_features, core) => {
			expect(core.trace).toHaveLength(RULE_CAP);
			expect(core.traceTruncated).toBe(true);
		},
	],
];

for (const kind of KINDS) {
	describe(`R2 resolved inspection precision: Core detailed trace carried unchanged (${FACTORY[kind]})`, () => {
		// "Serialize detailed records returned by that one Core invocation; omit reason only." The
		// fixture assertions check that the case really exercises the named Core behaviour.
		for (const [name, target, action, field, exercises] of TRACE_CASES) {
			test(`${name}: the envelope trace equals Core's explain with conditions minus reason`, async () => {
				const h = await createHarness(kind);
				const permission = ACTIONS[action as keyof typeof ACTIONS];
				const core = await coreExplanation(h, target, permission, field);
				exercises(traceFeatures(core.trace), core);
				const envelope = expectEnvelope(await h.explain(OWNER, ask(action, target, field)), {
					resource: PROJECT_A,
					target,
					action,
					...(field === undefined ? {} : { field }),
				});
				expect(canonical(envelope.decision)).toBe(canonical(envelopeDecisionFrom(core)));
			});
		}

		// "At most64 rules" and "Rule cap64 and condition cap256 are independent."
		test("at most 64 rules are retained and traceTruncated reports the rest", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(OWNER, ask("comment", WIDE)));
			expect(envelope.decision.trace).toHaveLength(RULE_CAP);
			expect(envelope.decision.traceTruncated).toBe(true);
			expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		});

		// "Do not alter authorization based on capture budget."
		test("a truncated condition trace does not change the decision", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(OWNER, ask("comment", BUDGET)));
			const ordinary = await h.tenant(BUDGET).authorize({ resource: PROJECT_A, action: "comment" });
			expect(envelope.decision.conditionTraceTruncated).toBe(true);
			expect(envelope.decision.allowed).toBe(ordinary.allowed);
			expect(envelope.decision.code).toBe(ordinary.decision?.code ?? "NOT_GRANTED");
		});
	});
}

// =============================================================================================
// Audit, limits and failure containment: audit
// =============================================================================================

const AUDIT_BASE_KEYS = [
	"schema",
	"version",
	"inspectionId",
	"tenantId",
	"actor",
	"resource",
	"target",
	"action",
	"evaluatedAt",
	"outcome",
	"redactionVersion",
];

for (const kind of KINDS) {
	describe(`Audit, limits and failure containment: audit sink (${FACTORY[kind]})`, () => {
		// "Exact event {schema:"rolebook-inspection-audit",version:1,...}" "allowed/code appear only for
		// explained; policyDigest only when captured."
		test("an explained attempt appends one exact event sharing the envelope's inspectionId", async () => {
			const h = await createHarness(kind);
			const envelope = explained(await h.explain(AUDITOR, ask("update", EDITOR, "title")));
			expect(h.auditCalls).toHaveLength(1);
			const call = h.auditCalls[0];
			const event = call?.event ?? {};
			expectExactKeys(event, [
				...AUDIT_BASE_KEYS,
				"field",
				"allowed",
				"decisionCode",
				"policyDigest",
			]);
			expect(event).toEqual({
				schema: "rolebook-inspection-audit",
				version: 1,
				inspectionId: envelope.inspectionId,
				tenantId: TENANT_A,
				actor: AUDITOR,
				resource: PROJECT_A,
				target: EDITOR,
				action: "update",
				field: "title",
				evaluatedAt: envelope.evaluatedAt,
				outcome: "explained",
				allowed: envelope.decision.allowed,
				decisionCode: envelope.decision.code,
				policyDigest: envelope.policyDigest,
				redactionVersion: 1,
			});
			expectExactKeys(event.actor, ["type", "id"]);
			expectExactKeys(event.target, ["type", "id"]);
			expectExactKeys(event.resource, ["type", "id"]);
			// "InspectionAuditSink.append(event,{signal})"
			expectExactKeys(call?.options, ["signal"]);
			expect(call?.options.signal).toBeInstanceOf(AbortSignal);
			expect(call?.abortedAtCall).toBe(false);
		});

		// "Append attempted once after inspection authorization succeeds, including target failure"
		test("a target_unavailable attempt appends one event without allowed or decisionCode", async () => {
			const h = await createHarness(kind);
			expectError(await h.explain(OWNER, read(GHOST)), "TARGET_UNAVAILABLE");
			expect(h.auditCalls).toHaveLength(1);
			const event = h.auditCalls[0]?.event ?? {};
			const keys = Object.keys(event);
			expect(keys).not.toContain("allowed");
			expect(keys).not.toContain("decisionCode");
			expect(keys).not.toContain("field");
			expectExactKeys(event, [
				...AUDIT_BASE_KEYS,
				...(keys.includes("policyDigest") ? ["policyDigest"] : []),
			]);
			expect(event).toMatchObject({
				schema: "rolebook-inspection-audit",
				version: 1,
				tenantId: TENANT_A,
				actor: OWNER,
				resource: PROJECT_A,
				target: GHOST,
				action: "read",
				evaluatedAt: T,
				outcome: "target_unavailable",
				redactionVersion: 1,
			});
			expect(String(event.inspectionId)).toMatch(/^[0-9a-f]{32}$/);
			if (keys.includes("policyDigest")) expect(event.policyDigest).toBe(computeDigest(h.policy));
		});

		// "unavailable for other post-permission failures including size/evaluator/provider failures"
		test("an unavailable post-permission attempt appends one unavailable event", async () => {
			const h = await createHarness(kind);
			h.resolvePrincipal = (input) =>
				input.subject.id === VIEWER.id
					? Promise.reject(new Error(SECRET))
					: Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
			expectError(await h.explain(OWNER, ask("update", VIEWER, "title")), "INSPECTION_UNAVAILABLE");
			expect(h.auditCalls).toHaveLength(1);
			const event = h.auditCalls[0]?.event ?? {};
			const keys = Object.keys(event);
			expectExactKeys(event, [
				...AUDIT_BASE_KEYS,
				"field",
				...(keys.includes("policyDigest") ? ["policyDigest"] : []),
			]);
			expect(event).toMatchObject({ outcome: "unavailable", target: VIEWER, field: "title" });
		});

		// "missing/denied resource is handled by host security logs and never requires exposing hidden
		// resource details to sink"
		test("no event for invalid, rate-limited, missing, denied or pre-permission failures", async () => {
			const h = await createHarness(kind);
			await h.explain(OWNER, { resource: PROJECT_A, action: "delete" });
			await h.explain(OWNER, { resource: MISSING, action: "read", subject: VIEWER });
			await h.explain(VIEWER, read(EDITOR));
			await h.explain(GHOST, read(EDITOR));
			h.acquire = async () => ({ allowed: false });
			await h.explain(OWNER, read(VIEWER));
			expect(h.auditCalls).toHaveLength(0);
		});

		// "must durably append ... before detail leaves process" (audit-before-response)
		test("the result does not resolve until the sink acknowledges", async () => {
			const h = await createHarness(kind);
			const ack = deferred();
			h.append = () => ack.promise;
			let settled = false;
			const pending = h.explain(OWNER, read(VIEWER)).then((result) => {
				settled = true;
				return result;
			});
			await until(() => h.auditCalls.length === 1, "the audit append");
			await flush(20);
			expect(settled).toBe(false);
			ack.resolve();
			expect((await pending).code).toBe("EXPLAINED");
		});

		// Audit-before-response also holds for the target_unavailable answer.
		test("TARGET_UNAVAILABLE also waits for the sink acknowledgment", async () => {
			const h = await createHarness(kind);
			const ack = deferred();
			h.append = () => ack.promise;
			let settled = false;
			const pending = h.explain(OWNER, read(GHOST)).then((result) => {
				settled = true;
				return result;
			});
			await until(() => h.auditCalls.length === 1, "the audit append");
			await flush(20);
			expect(settled).toBe(false);
			ack.resolve();
			expectError(await pending, "TARGET_UNAVAILABLE");
		});

		// "If no deadline remains or append fails/throws/times out, return INSPECTION_UNAVAILABLE and no
		// detail." "Never append again for audit failure."
		test("a sink that rejects or throws synchronously gives INSPECTION_UNAVAILABLE and is called once", async () => {
			for (const behaviour of [
				() => Promise.reject(new Error(SECRET)),
				() => {
					throw new Error(SECRET);
				},
			]) {
				for (const input of [read(VIEWER), read(GHOST)]) {
					const h = await createHarness(kind);
					h.append = behaviour;
					expectError(await h.explain(OWNER, input), "INSPECTION_UNAVAILABLE");
					await flush();
					expect(h.auditCalls).toHaveLength(1);
					expect(h.releaseCalls).toBe(1);
				}
			}
		});
	});
}

// =============================================================================================
// Audit, limits and failure containment: limiter, release and slots
// =============================================================================================

for (const kind of KINDS) {
	describe(`Audit, limits and failure containment: limiter and release (${FACTORY[kind]})`, () => {
		// "Limiter return own-data shape exactly {allowed:false} or {allowed:true,release:function};
		// malformed -> unavailable"
		test("a malformed, throwing or rejecting limiter is INSPECTION_UNAVAILABLE before any load", async () => {
			const answers: ReadonlyArray<readonly [string, () => unknown]> = [
				["undefined", async () => undefined],
				["null", async () => null],
				["empty object", async () => ({})],
				["allowed without release", async () => ({ allowed: true })],
				["non-function release", async () => ({ allowed: true, release: "release" })],
				["string allowed", async () => ({ allowed: "false" })],
				["numeric allowed", async () => ({ allowed: 0 })],
				["refusal with an extra key", async () => ({ allowed: false, retryAfter: 5 })],
				[
					"accessor allowed",
					async () => Object.defineProperty({}, "allowed", { enumerable: true, get: () => false }),
				],
				["array", async () => [false]],
				["synchronous non-promise refusal shape mismatch", () => "no"],
				[
					"synchronous throw",
					() => {
						throw new Error(SECRET);
					},
				],
				["rejection", () => Promise.reject(new Error(SECRET))],
			];
			for (const [name, answer] of answers) {
				const h = await createHarness(kind);
				h.acquire = answer;
				const result = await h.explain(OWNER, read(VIEWER));
				expect({ name, code: result.code }).toEqual({ name, code: "INSPECTION_UNAVAILABLE" });
				expectError(result, "INSPECTION_UNAVAILABLE");
				expect({
					name,
					identity: h.identityCalls.length,
					reads: h.readAccessCalls.length,
					audits: h.auditCalls.length,
				}).toEqual({
					name,
					identity: 0,
					reads: 0,
					audits: 0,
				});
			}
		});

		// "release called at most once on settled acquired lease" (each terminal outcome)
		test("release is called exactly once for each outcome after a lease was granted", async () => {
			const outcomes: ReadonlyArray<readonly [string, Ref, unknown, (h: Harness) => void]> = [
				["explained", OWNER, read(VIEWER), () => undefined],
				["private denial", VIEWER, read(EDITOR), () => undefined],
				["target unavailable", OWNER, read(GHOST), () => undefined],
				[
					"inspector provider failure",
					OWNER,
					read(VIEWER),
					(h) => {
						h.resolvePrincipal = () => Promise.reject(new Error(SECRET));
					},
				],
				[
					"audit failure",
					OWNER,
					read(VIEWER),
					(h) => {
						h.append = () => Promise.reject(new Error(SECRET));
					},
				],
			];
			for (const [name, actor, input, arrange] of outcomes) {
				const h = await createHarness(kind);
				arrange(h);
				await h.explain(actor, input);
				await flush();
				expect({ name, releases: h.releaseCalls }).toEqual({ name, releases: 1 });
			}
		});

		// "thrown release logged safely and cannot create success after failure" and "If an audit
		// acknowledged and result finalized before deadline, asynchronous release failure does not retract
		// that result."
		test("a throwing or rejecting release changes no outcome and leaves no unhandled rejection", async () => {
			for (const failing of [
				() => {
					throw new Error(SECRET);
				},
				() => Promise.reject(new Error(SECRET)),
			]) {
				const { value, unhandled } = await collectUnhandled(async () => {
					const h = await createHarness(kind);
					h.release = failing;
					const success = await h.explain(OWNER, read(VIEWER));
					const denial = await h.explain(VIEWER, read(EDITOR));
					const unavailable = await h.explain(OWNER, read(DESIGN));
					await flush();
					return { success, denial, unavailable, releases: h.releaseCalls };
				});
				expect(value.success.code).toBe("EXPLAINED");
				expectError(value.denial, "NOT_FOUND_OR_DENIED");
				expectError(value.unavailable, "INSPECTION_UNAVAILABLE");
				expect(value.releases).toBe(3);
				expect(unhandled).toEqual([]);
			}
		});

		// "No retry of provider/evaluator/audit operation in library."
		test("failed hooks and providers are never retried", async () => {
			const h = await createHarness(kind);
			h.readAccess = () => Promise.reject(new Error(SECRET));
			await h.explain(OWNER, read(VIEWER));
			expect(h.readAccessCalls).toHaveLength(1);
			expect(h.limiterInputs).toHaveLength(1);
		});
	});

	describe(`Audit, limits and failure containment: active-call slots (${FACTORY[kind]})`, () => {
		// "Library additionally limits active calls32 per configured Sharing instance; excess RATE_LIMITED
		// before provider work." "Root slots shared across forTenant handles and policy refresh." "full
		// slot RATE_LIMITED, limiter not called."
		test("32 active calls fill the instance across handles; the 33rd is RATE_LIMITED without the limiter", async () => {
			const h = await createHarness(kind);
			const other = await createHarness(kind);
			const gate = deferred();
			h.acquire = async () => {
				await gate.promise;
				return h.lease();
			};
			const pending = Array.from({ length: SLOTS }, (_, index) =>
				index % 2 === 0
					? h.explain(index % 4 === 0 ? OWNER : AUDITOR, read(VIEWER))
					: h.explain(OWNER, { resource: PROJECT_B, action: "read" }, TENANT_B),
			);
			await until(() => h.limiterInputs.length === SLOTS, "32 limiter calls");
			if (kind === "versioned") {
				const root = h.root as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
				const saved = await root.policies.saveDraft({
					policy: policyOf(rawPolicy({ extra: true })),
					actor: OWNER,
				});
				if (!saved.ok) throw new Error(`fixture: ${saved.code}`);
				const activated = await root.policies.publish({
					digest: saved.digest,
					expectedGeneration: root.current().generation,
					actor: OWNER,
				});
				expect(activated.ok).toBe(true);
			}
			for (const [actor, tenantId] of [
				[MANAGER, TENANT_A],
				[OWNER, TENANT_B],
				[OWNER, TENANT_A],
			] as const) {
				expectError(await h.explain(actor, read(VIEWER), tenantId), "RATE_LIMITED");
			}
			expect(h.limiterInputs).toHaveLength(SLOTS);
			expect(h.identityCalls).toHaveLength(0);
			// Validation still comes first.
			expectError(await h.explain(OWNER, { resource: PROJECT_A }), "INVALID_REQUEST");
			// Another instance has its own slots.
			expect((await other.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
			gate.resolve();
			for (const result of await Promise.all(pending)) expect(result.code).toBe("EXPLAINED");
			await until(() => h.releaseCalls === SLOTS, "32 releases");
			await flush();
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
		});

		// "Retain the internal slot until release settles"
		test("a slot stays occupied until its release settles", async () => {
			const h = await createHarness(kind);
			const releaseGate = deferred();
			h.release = () => releaseGate.promise;
			const pending = Array.from({ length: SLOTS }, () => h.explain(OWNER, read(VIEWER)));
			await until(() => h.releaseCalls === SLOTS, "32 releases");
			expectError(await h.explain(OWNER, read(VIEWER)), "RATE_LIMITED");
			expect(h.limiterInputs).toHaveLength(SLOTS);
			releaseGate.resolve();
			for (const result of await Promise.all(pending)) expect(result.code).toBe("EXPLAINED");
			await flush();
			h.release = () => undefined;
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
		});

		// Slots are returned after refusals and failures, so sequential calls never exhaust them.
		test("refused, denied and failed calls return their slot", async () => {
			const h = await createHarness(kind);
			h.acquire = async () => ({ allowed: false });
			for (let attempt = 0; attempt < SLOTS + 4; attempt += 1)
				expectError(await h.explain(OWNER, read(VIEWER)), "RATE_LIMITED");
			expect(h.limiterInputs).toHaveLength(SLOTS + 4);
			h.acquire = async () => h.lease();
			for (let attempt = 0; attempt < SLOTS + 4; attempt += 1)
				expectError(await h.explain(VIEWER, read(EDITOR)), "NOT_FOUND_OR_DENIED");
			await flush();
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
		});
	});
}

// =============================================================================================
// Audit, limits and failure containment: deadline (real timers)
// =============================================================================================

/**
 * The package has no fake-timer or injected monotonic seam for this feature at this commit, so these
 * scenarios run on real timers. They are launched together so the whole group waits about 6.5 s once.
 */
const LATE_MS = 5_600;
const AFTER_MS = 6_300;
const deadlineScenarios = new Map<string, Promise<Record<string, unknown>>>();

function scenario(name: string): Promise<Record<string, unknown>> {
	const found = deadlineScenarios.get(name);
	if (!found) throw new Error(`scenario ${name} was not launched`);
	return found;
}

describe("Audit, limits and failure containment: deadline (createSharing, real timers)", () => {
	beforeAll(() => {
		const launch = (name: string, run: () => Promise<Record<string, unknown>>) => {
			const promise = run();
			promise.catch(() => undefined);
			deadlineScenarios.set(name, promise);
		};
		launch("limiter never settles", async () => {
			const h = await createHarness("plain");
			let signal: AbortSignal | undefined;
			h.acquire = (input) => {
				signal = input.signal;
				return never();
			};
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			return {
				result,
				elapsed: performance.now() - start,
				aborted: signal?.aborted,
				identity: h.identityCalls.length,
				audits: h.auditCalls.length,
			};
		});
		launch("lease arrives after the deadline", async () => {
			const h = await createHarness("plain");
			h.acquire = () =>
				new Promise((resolve) => {
					setTimeout(() => resolve(h.lease()), LATE_MS);
				});
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			const elapsed = performance.now() - start;
			await sleepUntil(start, AFTER_MS);
			await flush();
			return { result, elapsed, releases: h.releaseCalls, identity: h.identityCalls.length };
		});
		launch("inspector provider settles after the deadline", async () => {
			const h = await createHarness("plain");
			h.resolvePrincipal = (input) =>
				new Promise((resolve) => {
					setTimeout(() => resolve(defaultPrincipal(input.tenantId, input.subject)), LATE_MS);
				});
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			const elapsed = performance.now() - start;
			await sleepUntil(start, AFTER_MS);
			await flush();
			return {
				result,
				elapsed,
				reads: h.readAccessCalls.length,
				identity: h.identityCalls.length,
				audits: h.auditCalls.length,
				releases: h.releaseCalls,
			};
		});
		launch("sink never settles", async () => {
			const h = await createHarness("plain");
			let signal: AbortSignal | undefined;
			h.append = (_event, options) => {
				signal = (options as { signal?: AbortSignal }).signal;
				return never();
			};
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			return {
				result,
				elapsed: performance.now() - start,
				aborted: signal?.aborted,
				audits: h.auditCalls.length,
			};
		});
		launch("sink settles after the deadline", async () => {
			const h = await createHarness("plain");
			h.append = () =>
				new Promise<void>((resolve) => {
					setTimeout(resolve, LATE_MS);
				});
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			const elapsed = performance.now() - start;
			await sleepUntil(start, AFTER_MS);
			await flush();
			return { result, elapsed, audits: h.auditCalls.length, releases: h.releaseCalls };
		});
		launch("synchronous provider blocks past the deadline", async () => {
			// Start after the hook has returned, so the blocked event loop cannot time the hook out.
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			const h = await createHarness("plain");
			h.resolvePrincipal = (input) => {
				const blockedUntil = performance.now() + 5_100;
				while (performance.now() < blockedUntil) {
					// A host callback that blocks the event loop cannot be preempted in-process.
				}
				return Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
			};
			const start = performance.now();
			const result = await h.explain(OWNER, read(VIEWER));
			const elapsed = performance.now() - start;
			await flush();
			return { result, elapsed, reads: h.readAccessCalls.length, audits: h.auditCalls.length };
		});
		launch("32 abandoned limiter calls", async () => {
			const h = await createHarness("plain");
			const settle: (() => void)[] = [];
			h.acquire = () =>
				new Promise((resolve) => {
					settle.push(() => resolve(h.lease()));
				});
			const start = performance.now();
			const first = await Promise.all(
				Array.from({ length: SLOTS }, () => h.explain(OWNER, read(VIEWER))),
			);
			const elapsed = performance.now() - start;
			h.acquire = async () => h.lease();
			const extra = await h.explain(AUDITOR, read(VIEWER));
			const limiterCalls = h.limiterInputs.length;
			for (const resolve of settle) resolve();
			await until(() => h.releaseCalls >= SLOTS, "32 late releases");
			await flush();
			const releases = h.releaseCalls;
			const identityBeforeNext = h.identityCalls.length;
			const next = await h.explain(OWNER, read(VIEWER));
			return {
				codes: [...new Set(first.map((result) => result.code))],
				elapsed,
				extra,
				limiterCalls,
				releases,
				next: next.code,
				identityBeforeNext,
			};
		});
	});

	const within = (elapsed: unknown) => {
		expect(typeof elapsed).toBe("number");
		expect(elapsed as number).toBeGreaterThanOrEqual(4_900);
		expect(elapsed as number).toBeLessThan(7_500);
	};

	// "Deadline includes limiter" and "Abort signal delivered to hooks; no success after deadline."
	test("a limiter that never settles times out at the deadline with its signal aborted", async () => {
		const observed = await scenario("limiter never settles");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		within(observed.elapsed);
		expect(observed.aborted).toBe(true);
		expect(observed.identity).toBe(0);
		expect(observed.audits).toBe(0);
	}, 20_000);

	// "release ... call once even for lease arriving after response deadline" and "Stop launching
	// stages after timeout"
	test("a lease arriving after the deadline is released once and starts no stage", async () => {
		const observed = await scenario("lease arrives after the deadline");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		within(observed.elapsed);
		expect(observed.releases).toBe(1);
		expect(observed.identity).toBe(0);
	}, 20_000);

	// "deadline at any post-validation work stage -> unavailable" and "no new target/evaluation/audit
	// work starts after timeout"
	test("a provider settling after the deadline starts no later stage and the lease is released once", async () => {
		const observed = await scenario("inspector provider settles after the deadline");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		within(observed.elapsed);
		expect(observed.identity).toBe(1);
		expect(observed.reads).toBe(0);
		expect(observed.audits).toBe(0);
		expect(observed.releases).toBe(1);
	}, 20_000);

	// "If no deadline remains or append fails/throws/times out, return INSPECTION_UNAVAILABLE"
	test("a sink that never settles times out at the deadline with its signal aborted", async () => {
		const observed = await scenario("sink never settles");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		within(observed.elapsed);
		expect(observed.aborted).toBe(true);
		expect(observed.audits).toBe(1);
	}, 20_000);

	// "Audit may have committed after timeout; inspectionId permits sink dedup, not caller automatic retry."
	test("a sink acknowledging after the deadline still gives INSPECTION_UNAVAILABLE and one append", async () => {
		const observed = await scenario("sink settles after the deadline");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		within(observed.elapsed);
		expect(observed.audits).toBe(1);
		expect(observed.releases).toBe(1);
	}, 20_000);

	// R3: "check after synchronous bounded capture and every awaited stage ... never ... invoke further
	// stages once elapsed deadline is detected."
	test("a provider that blocks the event loop past the deadline is followed by no further stage", async () => {
		const observed = await scenario("synchronous provider blocks past the deadline");
		expectError(observed.result, "INSPECTION_UNAVAILABLE");
		expect(observed.elapsed as number).toBeGreaterThanOrEqual(5_000);
		expect(observed.reads).toBe(0);
		expect(observed.audits).toBe(0);
	}, 20_000);

	// "If hook ignores abort, its concurrency slot remains occupied until settlement; after32 abandoned
	// operations fail closed rather than unbounded zombies."
	test("32 abandoned calls keep their slots until they settle, then release once each", async () => {
		const observed = await scenario("32 abandoned limiter calls");
		expect(observed.codes).toEqual(["INSPECTION_UNAVAILABLE"]);
		within(observed.elapsed);
		expectError(observed.extra, "RATE_LIMITED");
		expect(observed.limiterCalls).toBe(SLOTS);
		expect(observed.releases).toBe(SLOTS);
		expect(observed.identityBeforeNext).toBe(0);
		expect(observed.next).toBe("EXPLAINED");
	}, 20_000);

	// "Deadline5000ms monotonic"
	test("a wall-clock jump during the call does not trip the monotonic deadline", async () => {
		const h = await createHarness("plain");
		const realNow = Date.now;
		h.resolvePrincipal = (input) => {
			Date.now = () => realNow() + 10 * 60_000;
			return Promise.resolve(defaultPrincipal(input.tenantId, input.subject));
		};
		try {
			expect((await h.explain(OWNER, read(VIEWER))).code).toBe("EXPLAINED");
		} finally {
			Date.now = realNow;
		}
	}, 20_000);
});

// =============================================================================================
// Acceptance and dependencies: read skew and later calls
// =============================================================================================

for (const kind of KINDS) {
	describe(`Acceptance and dependencies: read skew is not transactional (${FACTORY[kind]})`, () => {
		// "Test declared read skew is not labeled transactional; later calls see revocation." "Fresh
		// subsequent calls reload state."
		test("a later call sees a revocation, and the envelope claims only captured inputs", async () => {
			const h = await createHarness(kind);
			const before = explained(await h.explain(OWNER, read(VIEWER)));
			expect(before.decision.allowed).toBe(true);
			const revoked = await h.tenant(OWNER).execute({
				kind: "revokeMember",
				resource: PROJECT_A,
				subject: VIEWER,
				idempotencyKey: "revoke-viewer",
			});
			expect(revoked.ok).toBe(true);
			const after = explained(await h.explain(OWNER, read(VIEWER)));
			expect(after.decision).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			expect(after.sharingRevision).not.toBe(before.sharingRevision);
			for (const envelope of [before, after]) {
				expect(envelope.capture).toEqual({ consistency: "captured-inputs" });
				expect(envelope.mode).toBe("current-state");
			}
		});
	});
}

// =============================================================================================
// Acceptance and dependencies: no ordinary-endpoint regression
// =============================================================================================

const REGRESSION_ACTORS = [OWNER, AUDITOR, MANAGER, VIEWER, EDITOR, GROUPED, OUTSIDER, GHOST];

async function ordinaryAnswers(root: Root): Promise<unknown[]> {
	const answers: unknown[] = [];
	for (const actor of REGRESSION_ACTORS) {
		const tenant = root.forTenant({ tenantId: TENANT_A, actor });
		for (const action of Object.keys(ACTIONS))
			answers.push(await tenant.authorize({ resource: PROJECT_A, action }));
		answers.push(await tenant.authorize({ resource: MISSING, action: "read" }));
		answers.push(await tenant.permissions({ resource: PROJECT_A }));
		answers.push(await tenant.describeAccess({ resource: PROJECT_A }));
		answers.push(await tenant.listAccessible({ type: "project", action: "read", limit: 50 }));
		answers.push(await tenant.auditHistory({ resource: PROJECT_A, limit: 100 }));
	}
	return answers;
}

for (const kind of KINDS) {
	describe(`Acceptance and dependencies: no ordinary-endpoint regression (${FACTORY[kind]})`, () => {
		// "No expansion of ordinary sharing decisions or public errors." "Existing ordinary endpoints do not
		// expose new detail."
		test("ordinary operations answer identically with and without inspection, before and after explain", async () => {
			const h = await createHarness(kind);
			const without = await h.makeRoot(false);
			const granted = await h.tenant(OWNER).execute({
				kind: "grantRole",
				resource: PROJECT_A,
				subject: OUTSIDER,
				role: "viewer",
				idempotencyKey: "grant-outsider",
			});
			expect(granted.ok).toBe(true);
			const withInspection = await ordinaryAnswers(h.root);
			const withoutInspection = await ordinaryAnswers(without);
			expect(withInspection).toEqual(withoutInspection);
			const auditEvents = h.memory.readAudit().length;
			const revision = (await currentState(h)).sharingRevision;
			for (const target of [VIEWER, EDITOR, GHOST, DESIGN, OUTSIDER])
				await h.explain(OWNER, read(target));
			expect(h.memory.readAudit()).toHaveLength(auditEvents);
			expect((await currentState(h)).sharingRevision).toBe(revision);
			expect(await ordinaryAnswers(h.root)).toEqual(withoutInspection);
		});
	});
}

// =============================================================================================
// R2/R3: computeEffectivePolicyDigest
// =============================================================================================

describe("R2/R3: computeEffectivePolicyDigest", () => {
	// "re-export it through existing @rolebook/sharing/internal/transaction-runtime ... This is not a
	// supported root authoring API."
	test("it is exported from the internal transaction-runtime subpath and not from the root", () => {
		expect(
			typeof (runtimeInternal as unknown as Record<string, unknown>).computeEffectivePolicyDigest,
		).toBe("function");
		expect(Object.hasOwn(sharingRoot, "computeEffectivePolicyDigest")).toBe(false);
	});

	// "policyDigest SHA256 UTF8 canonicalPolicyJson,64lowerhex"
	test("it is the lowercase hex SHA-256 of the UTF-8 canonical policy JSON", () => {
		const digest = computeDigest(POLICY);
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		expect(digest).toBe(sha256Hex(canonicalPolicyJson(POLICY)));
	});

	// "canonicalPolicyJson removes version labels. Version-only changes with identical effective
	// semantics retain digest."
	test("a version-only difference keeps the digest and a semantic difference changes it", () => {
		const relabelled = policyOf(rawPolicy({ version: "another-label" }));
		const { version: _version, ...unlabelled } = rawPolicy();
		expect(computeDigest(relabelled)).toBe(computeDigest(POLICY));
		expect(computeDigest(policyOf(unlabelled))).toBe(computeDigest(POLICY));
		expect(computeDigest(policyOf(rawPolicy({ extra: true })))).not.toBe(computeDigest(POLICY));
		expect(computeDigest(policyOf(rawPolicy({ viewerComments: false })))).not.toBe(
			computeDigest(POLICY),
		);
	});

	// "from the actual final Core policy including materialized custom roles ... versioned policy
	// already contains effective custom roles, do not append them twice"
	test("a versioned tenant with custom roles is digested over its effective policy once", async () => {
		const h = await createHarness("versioned", {
			memberships: [...DEFAULT_MEMBERSHIPS, { subject: CUSTOMER, role: "custom:reader" }],
		});
		const root = h.root as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
		const defined = await root.customRoles.define({
			tenantId: TENANT_A,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: "0",
			actor: OWNER,
		});
		expect(defined.ok).toBe(true);
		const envelope = expectEnvelope(await h.explain(OWNER, read(CUSTOMER)), {
			resource: PROJECT_A,
			target: CUSTOMER,
			action: "read",
		});
		expect(envelope.decision.allowed).toBe(true);
		const store = h.store;
		if (!store) throw new Error("fixture: versioned harness without a store");
		const pointer = await store.readActivePointer();
		if (pointer.digest === null) throw new Error("fixture: no active policy");
		const built = runtimeInternal.getVersionedTransactionRuntime(h.root).buildFromStoredState({
			tenantId: TENANT_A,
			pointer,
			version: await store.readVersion({ digest: pointer.digest }),
			tenantRoles: await store.readTenantRoles({ tenantId: TENANT_A }),
			evaluatedAt: new Date(T).toISOString(),
		});
		const effective = built.runtime.access.policy;
		expect(Object.keys(effective.roles).length).toBe(Object.keys(POLICY.roles).length + 1);
		expect(envelope.policyDigest).toBe(computeDigest(effective));
		expect(envelope.policyDigest).toBe(sha256Hex(canonicalPolicyJson(effective)));
		expect(envelope.policyDigest).not.toBe(computeDigest(POLICY));
		const ordinary = await h.tenant(CUSTOMER).authorize({ resource: PROJECT_A, action: "read" });
		expect(envelope.policyVersion).toBe(ordinary.decision?.policyVersion);
	});
});
