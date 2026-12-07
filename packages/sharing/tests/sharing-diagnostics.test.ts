import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	trustedResource,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemorySharingAdapter,
	type SharingAdapter,
	type SharingDiagnostics,
	type SharingDiagnosticsOptions,
	type SharingObservation,
	type SharingObserver,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TenantSharing,
} from "../src/index.js";
import { classifySharingResult } from "../src/sharing-diagnostics.js";
import { withPageHooks } from "./page-hooks.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	invitationKey,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const tenantA = "tenant_a";
const turns = async (count = 4) => {
	for (let i = 0; i < count; i++) await new Promise((resolve) => setTimeout(resolve, 1));
};
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((yes) => {
		resolve = yes;
	});
	return { promise, resolve };
}

const CLASSES = new Set([
	"allowed",
	"denied",
	"succeeded",
	"refused",
	"unavailable",
	"page",
	"unknown",
	"rejected",
]);
const OPERATIONS = new Set([
	"authorize",
	"execute",
	"listAccessible",
	"listAccess",
	"describeAccess",
	"permissions",
	"auditHistory",
	"explain",
]);

/** A plain instance over the same policy, resources and identity rule as the versioned lab. */
function plainLab(
	options: {
		readonly diagnostics?: SharingDiagnosticsOptions;
		readonly wrap?: (adapter: SharingAdapter) => SharingAdapter;
		readonly identity?: Partial<TenantIdentityAdapter>;
		readonly retry?: {
			readonly mutationRetries?: number;
			readonly mutationBackoffMs?: (retry: number) => number;
			readonly mutationWait?: (ms: number) => Promise<void>;
		};
	} = {},
) {
	let wall = Date.parse("2025-01-01T00:00:00.000Z");
	let clockReads = 0;
	const clock = {
		now: () => {
			clockReads += 1;
			return new Date(wall);
		},
	};
	const adapter = createMemorySharingAdapter({ clock });
	const eligible = new Set(["owner", "editor", "viewer", "invitee"]);
	const principalOf = (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal => ({
		eligible: input.tenantId === tenantA && eligible.has(input.subject.id),
		subject: input.subject,
		tenantScope: { type: "workspace", id: input.tenantId },
		assignments: [],
	});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return principalOf(input);
		},
		capturePagePrincipal(input) {
			return { principal: principalOf(input), expiryDependencies: [] };
		},
		async matchesInvitationRecipient() {
			return false;
		},
		...options.identity,
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy: contractPolicy("contract-v1"),
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						comment: "project:comment",
						update: "project:update",
						export: "project:export",
					},
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: options.wrap ? options.wrap(adapter) : adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		clock,
		ids: (() => {
			let n = 0;
			return { next: () => `audit-${++n}` };
		})(),
		...options.retry,
		...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
	});
	return {
		sharing,
		adapter,
		clockReads: () => clockReads,
		advance: (ms: number) => {
			wall += ms;
		},
		seed(id = "project_1", memberships: { subject: ResourceRef; role: string }[] = []) {
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner,
				memberships,
			});
		},
		tenant: (actor: ResourceRef = owner) => sharing.forTenant({ tenantId: tenantA, actor }),
	};
}

type Kind = "plain" | "versioned";
async function instance(kind: Kind, diagnostics?: SharingDiagnosticsOptions) {
	if (kind === "plain") {
		const lab = plainLab(diagnostics === undefined ? {} : { diagnostics });
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		return { sharing: lab.sharing, tenant: lab.tenant };
	}
	const lab = await createPolicyLab({
		originalPolicyStore: true,
		...(diagnostics === undefined ? {} : { diagnostics }),
	});
	lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
	return { sharing: lab.sharing, tenant: (actor: ResourceRef = owner) => lab.tenant(actor) };
}

/** Every public operation, returning and rejecting; values with versions stripped for comparison. */
async function script(
	tenant: (actor?: ResourceRef) => TenantSharing<SharingResourceConfigurations>,
) {
	const t = tenant(owner);
	const out: unknown[] = [];
	const settle = async (call: () => Promise<unknown>) => {
		try {
			out.push({ returned: strip(await call()) });
		} catch (error) {
			out.push({ rejected: (error as Error)?.constructor?.name });
		}
	};
	await settle(() => t.authorize({ resource: projectRef, action: "read" }));
	await settle(() => tenant(viewer).authorize({ resource: projectRef, action: "update" }));
	await settle(() =>
		t.execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "editor",
			idempotencyKey: "grant-editor",
		} as never),
	);
	await settle(() =>
		t.execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "nonexistent",
			idempotencyKey: "grant-bad",
		} as never),
	);
	await settle(() => t.listAccessible({ type: "project", action: "read", limit: 10 } as never));
	await settle(() => t.listAccess({ type: "project", limit: 10 } as never));
	await settle(() => t.permissions({ resource: projectRef } as never));
	await settle(() => t.describeAccess({ resource: projectRef } as never));
	await settle(() => t.auditHistory({ resource: projectRef, limit: 5 } as never));
	await settle(() => t.explain({ resource: projectRef, action: "read" } as never));
	await settle(() => t.listAccessible({ type: "project", action: "read", limit: 0 } as never));
	return out;
}
function strip(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, inner) =>
			key === "policyVersion" || key === "decision" || key === "nextCursor" ? undefined : inner,
		),
	);
}

const collector = () => {
	const seen: SharingObservation[] = [];
	const thisValues: unknown[] = [];
	const argumentCounts: number[] = [];
	return {
		seen,
		thisValues,
		argumentCounts,
		observe(this: unknown, ...args: unknown[]) {
			thisValues.push(this);
			argumentCounts.push(args.length);
			seen.push(args[0] as SharingObservation);
		},
	};
};

describe("sharing diagnostics: options", () => {
	const invalid: [string, unknown][] = [
		["null", null],
		["number", 1],
		["array", []],
		["extra key", { observe: () => {}, extra: 1 }],
		["symbol key", { [Symbol("x")]: 1 }],
		["null observe", { observe: null }],
		["non-function observe", { observe: "x" }],
		["null queueLimit", { queueLimit: null }],
		["zero queueLimit", { queueLimit: 0 }],
		["huge queueLimit", { queueLimit: 1025 }],
		["fractional queueLimit", { queueLimit: 1.5 }],
		["zero timeout", { observerTimeoutMs: 0 }],
		["huge timeout", { observerTimeoutMs: 60001 }],
		["non-plain prototype", Object.create({ inherited: true })],
		["non-enumerable", Object.defineProperty({}, "queueLimit", { value: 4, enumerable: false })],
	];
	for (const [name, diagnostics] of invalid)
		test(`rejects ${name} with one fixed TypeError`, () => {
			expect(() => plainLab({ diagnostics: diagnostics as never })).toThrow(
				new TypeError("Invalid sharing diagnostics options"),
			);
		});

	test("an accessor is rejected without being invoked; a throwing proxy is the same error", () => {
		let invoked = 0;
		const accessor = Object.defineProperty({}, "observe", {
			enumerable: true,
			get() {
				invoked += 1;
				return () => {};
			},
		});
		expect(() => plainLab({ diagnostics: accessor as never })).toThrow(TypeError);
		expect(invoked).toBe(0);
		const proxy = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error("private trap detail");
				},
			},
		);
		expect(() => plainLab({ diagnostics: proxy as never })).toThrow(
			new TypeError("Invalid sharing diagnostics options"),
		);
	});

	test("options are captured once; later mutation of the object changes nothing", async () => {
		const first = collector();
		const second = collector();
		const options: { observe: SharingObserver; queueLimit: number } = {
			observe: first.observe,
			queueLimit: 2,
		};
		const lab = plainLab({ diagnostics: options });
		lab.seed();
		options.observe = second.observe;
		options.queueLimit = 1024;
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		await turns();
		expect(first.seen).toHaveLength(1);
		expect(second.seen).toHaveLength(0);
		expect(lab.sharing.diagnostics().observation.queueLimit).toBe(2);
	});

	test("omitted: disabled snapshot, every count zero, results unchanged", async () => {
		const lab = plainLab();
		lab.seed();
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		const snapshot = lab.sharing.diagnostics();
		expect(snapshot.enabled).toBe(false);
		expect(snapshot.operations.authorize.allowed).toBe(0);
		expect(snapshot.observation).toEqual({
			status: "disabled",
			queueLimit: 0,
			queued: 0,
			outstanding: 0,
			completed: 0,
			failed: 0,
			timedOut: 0,
			dropped: 0,
		});
	});

	test("without an observer the instance still counts; defaults are 64 and enabled", async () => {
		const lab = plainLab({ diagnostics: {} });
		lab.seed();
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		const snapshot = lab.sharing.diagnostics();
		expect(snapshot.enabled).toBe(true);
		expect(snapshot.operations.authorize.allowed).toBe(1);
		expect(snapshot.observation.status).toBe("disabled");
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(Object.isFrozen(snapshot.operations.authorize)).toBe(true);
	});

	test("versioned construction applies the same strict capture", async () => {
		await expect(createPolicyLab({ diagnostics: { observe: null } as never })).rejects.toThrow(
			new TypeError("Invalid sharing diagnostics options"),
		);
	});
});

describe("sharing diagnostics: equivalence across observer behaviour", () => {
	const modes: Record<string, () => SharingDiagnosticsOptions | undefined> = {
		absent: () => undefined,
		counting: () => ({}),
		throwing: () => ({
			observe: () => {
				throw new Error("observer failure");
			},
		}),
		rejecting: () => ({ observe: () => Promise.reject(new Error("observer rejection")) }),
		stuck: () => ({ observe: () => new Promise<void>(() => {}), observerTimeoutMs: 1 }),
		throwingThen: () => ({
			observe: () =>
				({
					// oxlint-disable-next-line unicorn/no-thenable -- a hostile thenable is the input under test
					get then() {
						throw new Error("hostile then");
					},
				}) as never,
		}),
	};
	for (const kind of ["plain", "versioned"] as const)
		test(`${kind}: every observer mode returns the same values as no diagnostics`, async () => {
			const baseline = await script((await instance(kind)).tenant as never);
			expect(baseline.length).toBe(11);
			for (const [mode, options] of Object.entries(modes)) {
				const made = await instance(kind, options());
				const results = await script(made.tenant as never);
				expect({ mode, results }).toEqual({ mode, results: baseline });
				await turns();
				const snapshot = made.sharing.diagnostics();
				if (mode === "absent") expect(snapshot.enabled).toBe(false);
				else expect(snapshot.operations.listAccessible.rejected).toBe(1);
			}
		});

	test("plain and versioned produce the same observation stream for the same calls", async () => {
		const streams: Record<string, unknown[]> = {};
		for (const kind of ["plain", "versioned"] as const) {
			const sink = collector();
			const made = await instance(kind, { observe: sink.observe });
			await script(made.tenant as never);
			await turns(30);
			streams[kind] = sink.seen
				.filter((o) => o.type === "operation")
				.map((o) => o.type === "operation" && [o.operation, o.settlement, o.result, o.code]);
			expect(sink.thisValues.every((value) => value === undefined)).toBe(true);
			expect(sink.argumentCounts.every((count) => count === 1)).toBe(true);
		}
		expect(streams.plain).toEqual(streams.versioned);
		expect(streams.plain).toEqual([
			["authorize", "returned", "allowed", "ALLOWED"],
			["authorize", "returned", "denied", "FORBIDDEN"],
			["execute", "returned", "succeeded", "APPLIED"],
			["execute", "returned", "refused", "ROLE_NOT_ALLOWED"],
			["listAccessible", "returned", "page", null],
			["listAccess", "returned", "page", null],
			["permissions", "returned", "succeeded", "EVALUATED"],
			["describeAccess", "returned", "succeeded", "DESCRIBED"],
			["auditHistory", "returned", "succeeded", "LISTED"],
			["explain", "returned", "refused", "INSPECTION_DISABLED"],
			["listAccessible", "rejected", "rejected", null],
		]);
	});

	for (const kind of ["plain", "versioned"] as const)
		test(`${kind}: the caller receives the identical exception object, sync or async`, async () => {
			const sentinel = new Error("identity backend detail");
			const throwing = {
				resolvePrincipal: async () => {
					throw sentinel;
				},
			};
			const sink = collector();
			let tenant: ReturnType<typeof plainLab>["tenant"];
			let sharing: { diagnostics(): SharingDiagnostics };
			if (kind === "plain") {
				const lab = plainLab({ diagnostics: { observe: sink.observe }, identity: throwing });
				lab.seed();
				tenant = lab.tenant;
				sharing = lab.sharing;
			} else {
				const lab = await createPolicyLab({ diagnostics: { observe: sink.observe } });
				lab.seed();
				lab.hooks.onResolvePrincipal = () => {
					throw sentinel;
				};
				tenant = lab.tenant as never;
				sharing = lab.sharing;
			}
			let caught: unknown;
			try {
				await tenant().authorize({ resource: projectRef, action: "read" });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(sentinel);
			await turns();
			expect(sharing.diagnostics().operations.authorize.rejected).toBe(1);
			const text = JSON.stringify(sink.seen);
			expect(text).not.toContain("identity backend detail");
			expect(sink.seen.at(-1)).toMatchObject({ result: "rejected", code: null });
		});

	test("versioned: POLICY_UNAVAILABLE is observed after conversion, as a returned result", async () => {
		const sink = collector();
		const lab = await createPolicyLab({ diagnostics: { observe: sink.observe } });
		lab.seed();
		lab.hooks.readActivePointer = async () => ({ generation: "x", digest: null });
		lab.advance(2_000);
		const result = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "editor",
			idempotencyKey: "k",
		} as never);
		expect(result).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ name: "PolicyUnavailableError" });
		await turns();
		const snapshot = lab.sharing.diagnostics();
		expect(snapshot.operations.execute.unavailable).toBe(1);
		expect(snapshot.operations.execute.rejected).toBe(0);
		expect(snapshot.operations.authorize.rejected).toBe(1);
		expect(snapshot.operations.authorize.denied).toBe(0);
	});
});

describe("sharing diagnostics: redaction and bounded labels", () => {
	test("identifiers, tokens, cursors and decisions never reach observations or snapshots", async () => {
		const sink = collector();
		const secretPolicy = definePolicy({
			resources: { secretdoc: { actions: ["secretread", "secretshare"] } },
			roles: {
				secretowner: {
					scope: "secretdoc",
					rules: [{ effect: "allow", permission: "secretdoc:*" }],
				},
				secretreader: {
					scope: "secretdoc",
					rules: [{ effect: "allow", permission: "secretdoc:secretread" }],
				},
			},
		});
		const adapter = createMemorySharingAdapter();
		const actor = { type: "user", id: "SECRET-actor-id" };
		const tenantId = "SECRET-tenant-id";
		for (let i = 0; i < 3; i++)
			adapter.seed({
				tenantId,
				resourceId: `SECRET-resource-${i}`,
				resource: trustedResource({ type: "secretdoc", id: `SECRET-resource-${i}` }, [], {
					secretAttribute: "SECRET-attribute",
				}),
				owner: actor,
			});
		const principal = (input: { tenantId: string; subject: ResourceRef }): TenantPrincipal => ({
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
			attributes: { email: "SECRET@example.test" },
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy: secretPolicy,
				resources: {
					secretdoc: {
						memberRoles: { secretreader: "secretreader" },
						ownershipRole: "secretowner",
						actions: { secretread: "secretdoc:secretread" },
						management: {
							members: "secretdoc:secretshare",
							invitations: "secretdoc:secretshare",
							ownership: "secretdoc:secretshare",
						},
						adapter,
					},
				},
			}),
			identity: {
				resolvePrincipal: async (input) => principal(input),
				capturePagePrincipal: (input) => ({ principal: principal(input), expiryDependencies: [] }),
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			diagnostics: { observe: sink.observe },
		});
		const t = sharing.forTenant({ tenantId, actor });
		const secrets: string[] = [];
		const page = await t.listAccessible({ type: "secretdoc", action: "secretread", limit: 1 });
		if (page.nextCursor) secrets.push(page.nextCursor);
		const issued = await t.execute({
			kind: "issueInvitation",
			resource: { type: "secretdoc", id: "SECRET-resource-0" },
			recipient: { type: "email", email: "SECRET-recipient@example.test" },
			role: "secretreader",
			expiresAt: new Date(Date.now() + 60_000),
			idempotencyKey: "SECRET-idempotency-key",
		});
		if (issued.ok && issued.invitation) secrets.push(issued.invitation.token, issued.invitation.id);
		secrets.push(issued.ok ? issued.sharingRevision : "");
		await t.authorize({
			resource: { type: "secretdoc", id: "SECRET-resource-1" },
			action: "secretread",
		});
		await t.permissions({ resource: { type: "secretdoc", id: "SECRET-resource-2" } });
		await t
			.listAccessible({
				type: "secretdoc",
				action: "secretread",
				limit: 1,
				cursor: "SECRET-cursor",
			})
			.catch(() => undefined);
		await turns(20);
		expect(secrets.filter(Boolean).length).toBeGreaterThanOrEqual(3);
		const text = JSON.stringify([sink.seen, sharing.diagnostics()]);
		// Short counters such as a revision "2" are indistinguishable from any count; long values are not.
		for (const secret of [
			...secrets.filter((value) => value.length >= 8),
			"SECRET",
			"secret",
			"@",
			"tenant",
			"user",
		])
			expect(text).not.toContain(secret);
		expect(sink.seen.length).toBeGreaterThan(5);
	});

	test("arbitrary input strings never become labels; cardinality stays closed", async () => {
		const sink = collector();
		const lab = plainLab({ diagnostics: { observe: sink.observe, queueLimit: 1024 } });
		lab.seed();
		const t = lab.tenant();
		for (let i = 0; i < 40; i++) {
			const noise = `label-${i}-${Math.random().toString(36)}`;
			await t.authorize({ resource: { type: noise, id: noise }, action: noise } as never);
			await t.execute({ kind: noise, resource: projectRef } as never);
			await t.listAccessible({ type: noise, action: noise, limit: 1 } as never).catch(() => {});
			await t.explain({ resource: { type: noise, id: noise }, action: noise } as never);
		}
		await turns(200);
		const values = new Set<string>();
		for (const observation of sink.seen) {
			expect(OPERATIONS.has((observation as { operation: string }).operation)).toBe(true);
			if (observation.type !== "operation") continue;
			expect(CLASSES.has(observation.result)).toBe(true);
			values.add(`${observation.operation}/${observation.result}/${observation.code}`);
			expect(Object.keys(observation).sort()).toEqual(
				[
					"code",
					"durationMs",
					"operation",
					"result",
					"sequence",
					"settlement",
					"timing",
					"type",
				].sort(),
			);
		}
		expect(sink.seen).toHaveLength(160);
		expect([...values].sort()).toEqual([
			"authorize/denied/NOT_FOUND_OR_DENIED",
			"execute/refused/NOT_FOUND_OR_DENIED",
			"explain/refused/INSPECTION_DISABLED",
			"listAccessible/rejected/null",
		]);
	});

	test("classification never invokes getters and never infers allow or deny from unknown codes", () => {
		let invoked = 0;
		const hostile = Object.defineProperty({}, "code", {
			enumerable: true,
			get() {
				invoked += 1;
				return "ALLOWED";
			},
		});
		expect(classifySharingResult("authorize", hostile)).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(invoked).toBe(0);
		expect(classifySharingResult("authorize", { allowed: true, code: "FORBIDDEN" })).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(classifySharingResult("authorize", { allowed: false, code: "FUTURE_DENY" })).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(classifySharingResult("execute", { ok: false, code: "FUTURE_CODE" })).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(classifySharingResult("execute", { ok: false, code: "toString" })).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(classifySharingResult("listAccess", { resources: [] })).toEqual({
			result: "unknown",
			code: "unknown",
		});
		expect(classifySharingResult("permissions", null)).toEqual({
			result: "unknown",
			code: "unknown",
		});
		const trap = new Proxy(
			{},
			{
				getOwnPropertyDescriptor() {
					throw new Error("trap");
				},
			},
		);
		expect(classifySharingResult("explain", trap)).toEqual({ result: "unknown", code: "unknown" });
	});
});

describe("sharing diagnostics: mutation retries", () => {
	function contended(
		conflicts: number,
		retry: NonNullable<NonNullable<Parameters<typeof plainLab>[0]>["retry"]>,
	) {
		let remaining = conflicts;
		let attempts = 0;
		const sink = collector();
		const lab = plainLab({
			diagnostics: { observe: sink.observe, queueLimit: 64 },
			retry,
			wrap: (adapter) => ({
				...adapter,
				async applyMutation(input) {
					attempts += 1;
					if (remaining > 0) {
						remaining -= 1;
						return { status: "conflict" };
					}
					return adapter.applyMutation(input);
				},
			}),
		});
		lab.seed();
		const grant = () =>
			lab.tenant().execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "editor",
				idempotencyKey: "grant",
			} as never);
		return { lab, sink, grant, attempts: () => attempts };
	}
	const immediate = { mutationBackoffMs: () => 0 };

	test("two conflicts then success: exactly two scheduled retries and one final event", async () => {
		const c = contended(2, { ...immediate, mutationRetries: 3 });
		expect(await c.grant()).toMatchObject({ ok: true, code: "APPLIED" });
		await turns(10);
		expect(c.attempts()).toBe(3);
		const snapshot = c.lab.sharing.diagnostics();
		expect(snapshot.mutationRetries).toEqual({ scheduled: 2, backoffFailed: 0, exhausted: 0 });
		expect(snapshot.operations.execute).toMatchObject({ succeeded: 1, refused: 0, rejected: 0 });
		expect(c.sink.seen.map((o) => o.type)).toEqual(["retry", "retry", "operation"]);
		expect(c.sink.seen.slice(0, 2)).toMatchObject([
			{ operation: "mutationRetry", reason: "revision-conflict", phase: "scheduled", retry: 1 },
			{ phase: "scheduled", retry: 2 },
		]);
	});

	test("exhausted retries keep CONFLICT and report exhaustion once", async () => {
		const c = contended(10, { ...immediate, mutationRetries: 2 });
		expect(await c.grant()).toEqual({ ok: false, code: "CONFLICT" });
		await turns(10);
		expect(c.attempts()).toBe(3);
		const snapshot = c.lab.sharing.diagnostics();
		expect(snapshot.mutationRetries).toEqual({ scheduled: 2, backoffFailed: 0, exhausted: 1 });
		expect(snapshot.operations.execute.refused).toBe(1);
		expect(c.sink.seen.filter((o) => o.type === "operation")).toHaveLength(1);
	});

	test("zero retries: one conflict is exhausted without a scheduled retry", async () => {
		const c = contended(1, { mutationRetries: 0 });
		expect(await c.grant()).toEqual({ ok: false, code: "CONFLICT" });
		expect(c.lab.sharing.diagnostics().mutationRetries).toEqual({
			scheduled: 0,
			backoffFailed: 0,
			exhausted: 1,
		});
	});

	for (const failure of ["backoff", "wait"] as const)
		test(`a failing ${failure} rejects with the same error and is counted`, async () => {
			const sentinel = new RangeError(`${failure} detail`);
			const c = contended(
				5,
				failure === "backoff"
					? {
							mutationRetries: 3,
							mutationBackoffMs: () => {
								throw sentinel;
							},
						}
					: {
							mutationRetries: 3,
							mutationBackoffMs: () => 5,
							mutationWait: () => Promise.reject(sentinel),
						},
			);
			let caught: unknown;
			await c.grant().catch((error) => {
				caught = error;
			});
			expect(caught).toBe(sentinel);
			expect(c.attempts()).toBe(1);
			await turns(10);
			const snapshot = c.lab.sharing.diagnostics();
			expect(snapshot.mutationRetries).toEqual({ scheduled: 1, backoffFailed: 1, exhausted: 0 });
			expect(snapshot.operations.execute.rejected).toBe(1);
			expect(JSON.stringify(c.sink.seen)).not.toContain("detail");
		});

	test("versioned: real conflicts through the policy fence count the same way", async () => {
		let remaining = 2;
		const lab = await createPolicyLab({
			diagnostics: {},
			wrapAdapter: (adapter) => ({
				...adapter,
				async applyMutation(input) {
					if (remaining > 0) {
						remaining -= 1;
						return { status: "conflict" };
					}
					return adapter.applyMutation(input);
				},
			}),
		});
		lab.seed();
		const result = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "editor",
			idempotencyKey: "v",
		} as never);
		expect(result).toMatchObject({ ok: true, code: "APPLIED" });
		expect(lab.sharing.diagnostics().mutationRetries.scheduled).toBe(2);
		expect(lab.sharing.diagnostics().operations.execute.succeeded).toBe(1);
	});
});

describe("sharing diagnostics: candidate scans", () => {
	const scanPolicy = definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read", "manage"] },
		},
		roles: {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			public_reader: {
				scope: "workspace",
				rules: [
					{
						effect: "allow",
						permission: "project:read",
						where: { fact: "resource.public", operator: "equals", value: true },
					},
				],
			},
		},
	});
	const alice = { type: "user", id: "alice" };
	function scanLab(
		options: {
			readonly hooks?: Parameters<typeof withPageHooks>[1];
			readonly workspaceReader?: boolean;
		} = {},
	) {
		const adapter: MemorySharingAdapter = createMemorySharingAdapter();
		const counters = { pages: 0, candidates: 0, batches: 0, hints: [] };
		const hooked = withPageHooks(adapter, options.hooks ?? {}, counters);
		const sink = collector();
		const assignments: RoleAssignment[] = options.workspaceReader
			? [
					{
						subject: alice,
						role: "public_reader",
						scope: { resource: { type: "workspace", id: tenantA }, appliesTo: "descendants" },
					},
				]
			: [];
		const principal = (input: { tenantId: string; subject: ResourceRef }): TenantPrincipal => ({
			eligible: input.subject.id !== "outsider",
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: input.subject.id === "alice" ? assignments : [],
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy: scanPolicy,
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: hooked,
					},
				},
			}),
			identity: {
				resolvePrincipal: async (input) => principal(input),
				capturePagePrincipal: (input) => ({ principal: principal(input), expiryDependencies: [] }),
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			diagnostics: { observe: sink.observe, queueLimit: 1024 },
		});
		const seed = (count: number, options: { viewer?: boolean; public?: boolean } = {}) => {
			for (let i = 0; i < count; i++) {
				const id = `p${String(i).padStart(5, "0")}`;
				adapter.seed({
					tenantId: tenantA,
					resourceId: id,
					resource: trustedResource({ type: "project", id }, [{ type: "workspace", id: tenantA }], {
						public: options.public === true,
					}),
					owner: { type: "user", id: "owner" },
					memberships: options.viewer === false ? [] : [{ subject: alice, role: "viewer" }],
				});
			}
		};
		return {
			sharing,
			sink,
			seed,
			counters,
			tenant: (actor = alice) => sharing.forTenant({ tenantId: tenantA, actor }),
		};
	}
	const scans = (sink: ReturnType<typeof collector>) =>
		sink.seen.filter((o): o is Extract<SharingObservation, { type: "scan" }> => o.type === "scan");

	for (const listing of ["listAccessible", "listAccess"] as const) {
		const list = (lab: ReturnType<typeof scanLab>, limit: number, cursor?: string) =>
			listing === "listAccessible"
				? lab.tenant().listAccessible({
						type: "project",
						action: "read",
						limit,
						...(cursor ? { cursor } : {}),
					})
				: lab.tenant().listAccess({ type: "project", limit, ...(cursor ? { cursor } : {}) });

		test(`${listing}: filled then exhausted pages report exact scanned and matched counts`, async () => {
			const lab = scanLab();
			lab.seed(5);
			const first = await list(lab, 2);
			expect(first.resources).toHaveLength(2);
			expect(first.exhausted).toBe(false);
			const second = await list(lab, 10, first.nextCursor);
			expect(second.resources).toHaveLength(3);
			expect(second.exhausted).toBe(true);
			await turns(10);
			expect(scans(lab.sink).map(({ sequence: _s, ...rest }) => rest)).toEqual([
				{
					type: "scan",
					operation: "candidateScan",
					listing,
					status: "filled",
					scanned: 2,
					matched: 2,
					pages: 1,
				},
				{
					type: "scan",
					operation: "candidateScan",
					listing,
					status: "exhausted",
					scanned: 3,
					matched: 3,
					pages: 1,
				},
			]);
			const totals = lab.sharing.diagnostics().candidateScans[listing];
			expect(totals).toMatchObject({ scanned: 5, matched: 5, pages: 2 });
			expect(totals.scans).toMatchObject({ filled: 1, exhausted: 1, aborted: 0 });
		});

		test(`${listing}: an empty non-exhausted adapter page is partial, never exhausted`, async () => {
			const lab = scanLab({
				hooks: {
					mapCandidates: (page) => ({
						...page,
						candidates: [],
						exhausted: false,
						nextCursor: "advanced-position",
					}),
				},
			});
			lab.seed(3);
			const page = await list(lab, 2);
			expect(page.resources).toHaveLength(0);
			await turns(10);
			expect(scans(lab.sink)).toMatchObject([
				{ status: "partial", scanned: 0, matched: 0, pages: 1 },
			]);
		});

		test(`${listing}: a malformed page aborts every attempt with partial counts and rejects`, async () => {
			const lab = scanLab({
				hooks: {
					mapCandidates: (page) => ({
						...page,
						candidates: [...page.candidates, page.candidates[0] as never],
					}),
				},
			});
			lab.seed(3);
			await expect(list(lab, 10)).rejects.toThrow();
			await turns(10);
			const events = scans(lab.sink);
			expect(events.length).toBe(lab.counters.pages);
			expect(events.length).toBeGreaterThan(0);
			for (const event of events)
				expect(event).toMatchObject({ status: "aborted", scanned: 0, pages: 1 });
			expect(lab.sharing.diagnostics().operations[listing].rejected).toBe(1);
		});

		test(`${listing}: a hydration failure mid-scan aborts with the exact pages read`, async () => {
			const sentinel = new Error("storage detail");
			const lab = scanLab({
				hooks: {
					afterReadAccessBatch: () => {
						throw sentinel;
					},
				},
			});
			lab.seed(3);
			let caught: unknown;
			await list(lab, 10).catch((error) => {
				caught = error;
			});
			expect(caught).toBe(sentinel);
			await turns(10);
			expect(scans(lab.sink)).toMatchObject([
				{ status: "aborted", scanned: 0, matched: 0, pages: 1 },
			]);
		});

		test(`${listing}: an ineligible actor runs no scan and claims nothing`, async () => {
			const lab = scanLab();
			lab.seed(2);
			const page =
				listing === "listAccessible"
					? await lab
							.tenant({ type: "user", id: "outsider" })
							.listAccessible({ type: "project", action: "read", limit: 5 })
					: await lab
							.tenant({ type: "user", id: "outsider" })
							.listAccess({ type: "project", limit: 5 });
			expect(page).toMatchObject({ resources: [], exhausted: true });
			await turns(10);
			expect(scans(lab.sink)).toHaveLength(0);
			expect(lab.sharing.diagnostics().operations[listing].page).toBe(1);
		});
	}

	test("a mostly denied scan stops at the scan cap with the exact examined count", async () => {
		const lab = scanLab({ workspaceReader: true });
		lab.seed(2_005, { viewer: false, public: false });
		const page = await lab.tenant().listAccessible({ type: "project", action: "read", limit: 5 });
		expect(page.resources).toHaveLength(0);
		expect(page.exhausted).toBe(false);
		await turns(10);
		const [event] = scans(lab.sink);
		expect(event).toMatchObject({ status: "scan-cap", scanned: 2_000, matched: 0 });
		expect(event?.pages).toBe(lab.counters.candidates);
	});

	test("denied candidates are scanned but not matched", async () => {
		const lab = scanLab({ workspaceReader: true });
		lab.seed(4, { viewer: false, public: false });
		lab.seed(0);
		const page = await lab.tenant().listAccessible({ type: "project", action: "read", limit: 5 });
		expect(page).toMatchObject({ resources: [], exhausted: true });
		await turns(10);
		expect(scans(lab.sink)).toMatchObject([{ status: "exhausted", scanned: 4, matched: 0 }]);
	});
});

describe("sharing diagnostics: versioned lifetime and clocks", () => {
	test("a version activation keeps the recorder and does not change store reads", async () => {
		const run = async (diagnostics?: SharingDiagnosticsOptions) => {
			const lab = await createPolicyLab(diagnostics === undefined ? {} : { diagnostics });
			lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
			const read = () => lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
			const before = await read();
			const saved = await lab.sharing.policies.saveDraft({
				policy: contractPolicy("contract-v2"),
				actor: owner,
			});
			if (!saved.ok) throw new Error(saved.code);
			const published = await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor: owner,
			});
			expect(published.ok).toBe(true);
			const after = await read();
			return {
				lab,
				before: strip(before),
				after: strip(after),
				counts: { ...lab.counts },
				generation: lab.sharing.current().generation,
			};
		};
		const plain = await run();
		const observed = await run({});
		expect(observed.before).toEqual(plain.before);
		expect(observed.after).toEqual(plain.after);
		expect(observed.counts).toEqual(plain.counts);
		expect(observed.generation).toBe("2");
		const snapshot = observed.lab.sharing.diagnostics();
		expect(snapshot.operations.authorize).toMatchObject({ allowed: 1, denied: 1 });
		// current() and diagnostics() stay synchronous.
		expect(observed.lab.sharing.current()).not.toBeInstanceOf(Promise);
		expect(observed.lab.sharing.diagnostics()).not.toBeInstanceOf(Promise);
	});

	test("diagnostics never read the sharing clock or the monotonic policy clock", async () => {
		const run = async (diagnostics?: SharingDiagnosticsOptions) => {
			let mono = 0;
			let monoReads = 0;
			const lab = await createPolicyLab({
				monotonicNow: () => {
					monoReads += 1;
					return mono;
				},
				...(diagnostics === undefined ? {} : { diagnostics }),
			});
			lab.seed();
			const startReads = monoReads;
			await lab.tenant().authorize({ resource: projectRef, action: "read" });
			await lab
				.tenant()
				.listAccessible({ type: "project", action: "read", limit: 5 } as never)
				.catch(() => {});
			mono += 1;
			return monoReads - startReads;
		};
		expect(await run({})).toBe(await run());
		const plainRun = async (diagnostics?: SharingDiagnosticsOptions) => {
			const lab = plainLab(diagnostics === undefined ? {} : { diagnostics });
			lab.seed();
			await lab.tenant().authorize({ resource: projectRef, action: "read" });
			await lab.tenant().execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "editor",
				idempotencyKey: "c",
			} as never);
			return lab.clockReads();
		};
		expect(await plainRun({ observe: () => {} })).toBe(await plainRun());
	});

	for (const [name, values] of [
		["NaN", [Number.NaN]],
		// The first reading is the construction probe; then start 100, end 50.
		["backwards", [0, 100, 50]],
		["infinite", [Number.POSITIVE_INFINITY]],
	] as const)
		test(`a faulty diagnostic clock (${name}) marks timing unavailable and changes no result`, async () => {
			const sink = collector();
			let call = 0;
			const spy = spyOn(performance, "now").mockImplementation(() => {
				const value = values[Math.min(call, values.length - 1)] as number;
				call += 1;
				return value;
			});
			try {
				const lab = plainLab({ diagnostics: { observe: sink.observe } });
				lab.seed();
				const result = await lab.tenant().authorize({ resource: projectRef, action: "read" });
				expect(result.allowed).toBe(true);
				spy.mockRestore();
				await turns();
				const [event] = sink.seen;
				expect(event).toMatchObject({ type: "operation", timing: "unavailable", durationMs: null });
				expect(lab.sharing.diagnostics().timingUnavailable).toBe(1);
			} finally {
				spy.mockRestore();
			}
		});

	for (const after of [0, 1])
		test(`a diagnostic clock that throws after ${after} good readings: timing unavailable`, async () => {
			let reads = 0;
			const spy = spyOn(performance, "now").mockImplementation(() => {
				reads += 1;
				if (reads > after) throw new Error("clock");
				return 0;
			});
			try {
				const lab = plainLab({ diagnostics: {} });
				lab.seed();
				expect(
					(await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed,
				).toBe(true);
				expect(lab.sharing.diagnostics().timingUnavailable).toBe(1);
			} finally {
				spy.mockRestore();
			}
		});

	test("measured durations are finite and nonnegative", async () => {
		const sink = collector();
		const lab = plainLab({ diagnostics: { observe: sink.observe } });
		lab.seed();
		for (let i = 0; i < 5; i++)
			await lab.tenant().authorize({ resource: projectRef, action: "read" });
		await turns(10);
		for (const event of sink.seen) {
			if (event.type !== "operation") continue;
			expect(event.timing).toBe("measured");
			expect(Number.isFinite(event.durationMs)).toBe(true);
			expect(event.durationMs as number).toBeGreaterThanOrEqual(0);
		}
	});
});

describe("sharing diagnostics: observer bounds", () => {
	test("single flight, bounded FIFO with visible drops, timeout keeps the slot until settlement", async () => {
		const gate = deferred();
		let calls = 0;
		const lab = plainLab({
			diagnostics: {
				observe: () => {
					calls += 1;
					return calls === 1 ? gate.promise : undefined;
				},
				queueLimit: 2,
				observerTimeoutMs: 5,
			},
		});
		lab.seed();
		for (let i = 0; i < 6; i++)
			await lab.tenant().authorize({ resource: projectRef, action: "read" });
		await turns(2);
		await new Promise((resolve) => setTimeout(resolve, 15));
		const stalled = lab.sharing.diagnostics().observation;
		// Six observations were recorded before the first timer turn: two fit, four dropped, and the
		// oldest kept one is now the stuck outstanding call.
		expect(stalled).toMatchObject({
			status: "stalled",
			outstanding: 1,
			timedOut: 1,
			queued: 1,
			queueLimit: 2,
		});
		expect(stalled.dropped).toBe(4);
		expect(calls).toBe(1);
		expect(lab.sharing.diagnostics().operations.authorize.allowed).toBe(6);
		gate.resolve();
		await turns(10);
		const recovered = lab.sharing.diagnostics().observation;
		expect(recovered).toMatchObject({
			status: "healthy",
			outstanding: 0,
			queued: 0,
			timedOut: 1,
			completed: 1,
			dropped: 4,
		});
		expect(calls).toBe(2);
	});

	test("a synchronous overrun is measured at settlement and counted once", async () => {
		const lab = plainLab({
			diagnostics: {
				observe: () => {
					const until = performance.now() + 15;
					while (performance.now() < until) {
						/* synchronous CPU work cannot be preempted */
					}
				},
				observerTimeoutMs: 5,
			},
		});
		lab.seed();
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		await turns(10);
		expect(lab.sharing.diagnostics().observation).toMatchObject({
			timedOut: 1,
			completed: 0,
			outstanding: 0,
		});
	});

	test("a reentrant observer never runs recursively and stays within the queue bound", async () => {
		let depth = 0;
		let maxDepth = 0;
		let calls = 0;
		let lab!: ReturnType<typeof plainLab>;
		const observe = async () => {
			depth += 1;
			maxDepth = Math.max(maxDepth, depth);
			calls += 1;
			try {
				if (calls <= 20) {
					// Each reentrant call records further observations; none is delivered inline.
					await lab.tenant().authorize({ resource: projectRef, action: "read" });
					await lab.tenant().authorize({ resource: projectRef, action: "update" });
					lab.sharing.diagnostics();
				}
			} finally {
				depth -= 1;
			}
		};
		lab = plainLab({ diagnostics: { observe, queueLimit: 4 } });
		lab.seed();
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		await turns(80);
		expect(maxDepth).toBe(1);
		const snapshot = lab.sharing.diagnostics();
		expect(snapshot.observation.queued).toBeLessThanOrEqual(4);
		// One outer call plus two (owner may read and update) for each of the 20 reentrant turns.
		expect(snapshot.operations.authorize.allowed).toBe(41);
		expect(snapshot.observation.dropped).toBeGreaterThan(0);
		expect(snapshot.observation.outstanding).toBe(0);
	});
});

describe("sharing diagnostics: unhandled rejections on Node", () => {
	test("a floating failing call is exactly one unhandled rejection with and without diagnostics", () => {
		const script = fileURLToPath(
			new URL("./sharing-diagnostics-unhandled.node-smoke.ts", import.meta.url),
		);
		const preload = new URL("./node-resolve-rolebook.ts", import.meta.url).href;
		const ran = spawnSync("node", ["--experimental-strip-types", "--import", preload, script], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
			timeout: 30000,
		});
		expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0);
		const expected = { floating: 1, floatingIdentical: true, awaitedUnhandled: 0, identical: true };
		expect(JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "null")).toEqual({
			plainAbsent: expected,
			plainObserved: expected,
			versionedAbsent: expected,
			versionedObserved: expected,
		});
	});
});
