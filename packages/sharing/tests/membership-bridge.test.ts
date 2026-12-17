import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import { genericMutationPorts } from "../src/execution.js";
import {
	markUnqualifiedGraphSnapshot,
	attachGraphSnapshotDecision,
} from "../src/group-graph-facts.js";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import {
	attemptMutation,
	getStaticTransactionRuntime,
	boundCommandParticipants,
	boundLifecycleParticipants,
	boundMutationPlan,
	MAX_BOUND_PARTICIPANTS,
	MEMBERSHIP_BRIDGE_CAPABILITIES,
	MEMBERSHIP_BRIDGE_PROTOCOL,
	type MembershipAdapterRegistration,
	type MembershipDispatchRequest,
	fenceSharingMutation,
	mutationTransactionPort,
	mutationHooksOf,
	registerHierarchyMutationEntry,
	runAuthorizedKeyRead,
	type SharingMutationFences,
	MembershipBridgeError,
	type MembershipFence,
	type MembershipInvocation,
	type MembershipKitToken,
	type MembershipPhase,
	type MembershipPlan,
	type MembershipVerificationFrame,
	membershipBridgeV1 as bridge,
} from "../src/internal/transaction-runtime.js";
import {
	beginBoundAttempt,
	boundInvocationActive,
	boundSubsetVerified,
	clearBoundProof,
	invocationScope,
	refuseBoundRoute,
	requireBoundProof,
	runBound,
	sealBoundPlan,
} from "../src/membership-bridge.js";
import { staticPageIdentity } from "./page-hooks.js";
import { createPolicyLab } from "./policy-harness.js";

/*
 * The private membership bridge: write-once registration of the actual adapter, one-time kit
 * attachment by exact identity, a per-invocation AsyncLocalStorage scope around every direct tenant
 * operation, the single pending verification frame, sticky poison, insert-once pins, participant
 * extraction and the refusal of routes the bound profile does not support.
 */

const tenantId = "t1";
const owner = Object.freeze({ type: "user", id: "owner" });
const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const doc1 = Object.freeze({ type: "document", id: "doc-1" });

const policy = definePolicy({
	resources: { document: { actions: ["read", "manage"] } },
	roles: {
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

function code(error: unknown): string | undefined {
	return error instanceof MembershipBridgeError ? error.code : undefined;
}

function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

function identityAdapter(): TenantIdentityAdapter {
	return staticPageIdentity({
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<TenantPrincipal> {
			return Object.freeze({
				eligible: true,
				subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
				tenantScope: Object.freeze({ type: "tenant", id: input.tenantId }),
				assignments: Object.freeze([]),
			});
		},
		async matchesInvitationRecipient({ recipient, principal }) {
			return recipient.type === "subject" && recipient.subject.id === principal.subject.id;
		},
	});
}

interface FenceCall {
	readonly transaction: object;
	readonly invocation: MembershipInvocation;
	readonly phase: MembershipPhase;
	readonly plan: MembershipPlan;
	readonly frame: MembershipVerificationFrame;
}

void ([
	async () => {},
	async () => true,
	// @ts-expect-error A refusal is never a successful fence result.
	async () => false,
] satisfies MembershipFence[]);

interface Hooks {
	/** Runs inside the fixed fence, inside the pending frame. */
	fence?: ((call: FenceCall) => unknown) | undefined;
	/** Runs in the dispatch, inside the new invocation. */
	begin?:
		| ((invocation: MembershipInvocation, request: MembershipDispatchRequest) => unknown)
		| undefined;
	/** Point reads verify a read frame first; a failure here replaces the read. */
	readFailure?: unknown;
	verifyReads?: boolean | undefined;
	/** Idempotency reads attest a replay pass unless this is set. */
	skipReplayProof?: boolean | undefined;
	/** Writes attest their write pass unless this is set. */
	skipWriteProof?: boolean | undefined;
}

/**
 * An adapter a backend registered and a kit attached to, over the memory adapter: every mutation
 * verifies a write frame and records whether the generic fence's subset check would pass.
 */
function boundFixture(
	options: { readonly attach?: boolean; readonly routes?: object; readonly inspect?: boolean } = {},
) {
	const memory = createMemorySharingAdapter();
	memory.seed({
		tenantId,
		resourceId: doc1.id,
		resource: trustedResource(doc1),
		owner,
		memberships: [{ subject: alice, role: "viewer" }],
	});
	const hooks: Hooks = {};
	const calls: FenceCall[] = [];
	const subsets: boolean[] = [];
	const eligibility: MembershipFence = async (transaction, invocation, phase, plan, frame) => {
		const call = { transaction, invocation, phase, plan, frame };
		calls.push(call);
		// Pass through malformed results to exercise the runtime check.
		return (await hooks.fence?.(call)) as undefined | true;
	};
	let handle: ReturnType<typeof bridge.registerAdapter> | undefined;
	const adapter: SharingAdapter = {
		...memory,
		...options.routes,
		async readAccess(input) {
			if (hooks.verifyReads && handle?.invocation()) await handle.verify({}, "read");
			if (hooks.readFailure !== undefined) throw hooks.readFailure;
			return memory.readAccess(input);
		},
		async applyMutation(input) {
			if (handle?.invocation() && !hooks.skipWriteProof) {
				const scopedTransaction = {};
				await handle.verify(scopedTransaction, "write");
				subsets.push(
					boundSubsetVerified(input.requiredEligibleSubjects, { adapter, scopedTransaction }),
				);
			}
			const result = await memory.applyMutation(input);
			if (result.status === "already_applied" && handle?.invocation() && !hooks.skipReplayProof)
				await handle.verify({}, "replay");
			return result;
		},
		async readMutationIdempotency(input) {
			if (handle?.invocation() && !hooks.skipReplayProof) await handle.verify({}, "replay");
			return memory.readMutationIdempotency(input);
		},
		async lookupMutationIdempotency(input) {
			if (handle?.invocation() && !hooks.skipReplayProof) await handle.verify({}, "replay");
			return (
				memory.lookupMutationIdempotency as NonNullable<SharingAdapter["lookupMutationIdempotency"]>
			)(input);
		},
	};
	const executor = Object.freeze({ name: "executor" });
	const backendContext = Object.freeze({ name: "context" });
	const pageIdentity = Object.freeze({ name: "page" });
	if (options.attach !== false)
		handle = bridge.registerAdapter(adapter, {
			protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
			dialect: "postgres",
			executor,
			context: backendContext,
			pageIdentity,
			capabilities: [...MEMBERSHIP_BRIDGE_CAPABILITIES],
			eligibility,
		});
	const identity = identityAdapter();
	let sequence = 0;
	const tokens = createHmacInvitationTokens(generateInvitationTokenKey());
	const sharing = createSharing({
		ids: { next: () => `cand-${++sequence}` },
		mutationBackoffMs: () => 0,
		...(options.inspect
			? {
					inspection: {
						limiter: {
							async acquire() {
								return { allowed: true as const, release() {} };
							},
						},
						audit: { async append() {} },
					},
				}
			: {}),
		definition: defineSharing({
			policy,
			resources: {
				document: {
					memberRoles: { viewer: "document_viewer" },
					ownershipRole: "document_owner",
					actions: { read: "document:read" },
					management: {
						members: "document:manage",
						invitations: "document:manage",
						ownership: "document:manage",
						inspect: "document:manage",
					},
					allowLeave: true,
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: tokens,
	});
	const kitToken = bridge.createKitToken();
	const dispatch = Object.freeze({
		async begin(invocation: MembershipInvocation, request: MembershipDispatchRequest) {
			await hooks.begin?.(invocation, request);
		},
	});
	const attached =
		options.attach === false
			? undefined
			: bridge.attachAdapter(adapter, {
					protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
					dialect: "postgres",
					executor,
					context: backendContext,
					pageIdentity,
					identity,
					fence: eligibility,
					kitToken,
					dispatch,
				});
	if (attached) bridge.attachSharingRuntime(sharing, { kitToken, identity });
	const tenant = (actor: ResourceRef) => sharing.forTenant({ tenantId, actor });
	/** Run `fn` inside one live bound invocation of `actor`; its result or failure is returned. */
	async function probe<T>(
		fn: (invocation: MembershipInvocation) => T,
		actor: ResourceRef = alice,
	): Promise<Awaited<T>> {
		let out: { value: Awaited<T> } | undefined;
		hooks.begin = async (invocation) => {
			out = { value: await fn(invocation) };
		};
		try {
			await tenant(actor).permissions({ resource: doc1 });
		} finally {
			hooks.begin = undefined;
		}
		return (out as { value: Awaited<T> }).value;
	}
	return {
		tokens,
		memory,
		adapter,
		sharing,
		identity,
		kitToken,
		dispatch,
		eligibility,
		executor,
		backendContext,
		pageIdentity,
		hooks,
		calls,
		subsets,
		tenant,
		probe,
		handle: handle as ReturnType<typeof bridge.registerAdapter>,
		attached: attached as ReturnType<typeof bridge.attachAdapter>,
	};
}

/** `previewCommand` is optional on the general tenant type; this instance always has it. */
function previewOf<T extends { readonly previewCommand?: unknown }>(tenant: T) {
	return tenant.previewCommand as NonNullable<T["previewCommand"]>;
}

function registration(
	overrides: Partial<Record<keyof MembershipAdapterRegistration | "extra", unknown>> = {},
): MembershipAdapterRegistration {
	return {
		protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
		dialect: "sqlite",
		executor: {},
		context: {},
		pageIdentity: {},
		capabilities: [...MEMBERSHIP_BRIDGE_CAPABILITIES],
		eligibility: async () => undefined,
		...overrides,
	} as MembershipAdapterRegistration;
}

describe("the frozen version-1 entry point", () => {
	test("exposes exactly its members, frozen, with a null prototype", () => {
		expect(Object.isFrozen(bridge)).toBe(true);
		expect(Object.getPrototypeOf(bridge)).toBeNull();
		expect(Object.keys(bridge).sort()).toEqual(
			[
				"attachAdapter",
				"attachSharingRuntime",
				"authorizeBoundHooks",
				"bindAuditScope",
				"bindPageScope",
				"capabilities",
				"clearAuditScope",
				"clearPageScope",
				"confirmSameOwnerNoop",
				"createKitToken",
				"pinnedGeneration",
				"protocol",
				"readAuditScope",
				"readPageScope",
				"registerAdapter",
				"verifiedScope",
			].sort(),
		);
		expect(bridge.protocol).toBe("rolebook/sharing/membership-bridge/1");
		expect(Object.isFrozen(bridge.capabilities)).toBe(true);
		expect([...bridge.capabilities]).toEqual([
			"read",
			"strict-page",
			"replay",
			"writer",
			"bounded-hook",
			"lifecycle",
		]);
		expect(MAX_BOUND_PARTICIPANTS).toBe(64);
	});

	test("tokens are fresh frozen null-prototype identities carrying nothing", () => {
		const first = bridge.createKitToken();
		const second = bridge.createKitToken();
		expect(first).not.toBe(second);
		for (const kit of [first, second]) {
			expect(Object.isFrozen(kit)).toBe(true);
			expect(Object.getPrototypeOf(kit)).toBeNull();
			expect(Reflect.ownKeys(kit)).toEqual([]);
		}
	});
});

describe("write-once adapter registration", () => {
	test("a registration with exactly the captured identities returns a private frozen handle", () => {
		const handle = bridge.registerAdapter(
			{},
			registration({ pageIdentity: {}, completion: () => undefined }),
		);
		expect(Object.isFrozen(handle)).toBe(true);
		expect(Object.getPrototypeOf(handle)).toBeNull();
		expect(Object.keys(handle).sort()).toEqual([
			"bound",
			"invocation",
			"poisoned",
			"runLifecycle",
			"verify",
		]);
		expect(handle.bound()).toBe(false);
		expect(handle.invocation()).toBeUndefined();
		expect(handle.poisoned({})).toBeUndefined();
	});

	test("a duplicate, proxied or non-object adapter is refused", () => {
		const adapter = {};
		bridge.registerAdapter(adapter, registration());
		for (const target of [adapter, new Proxy({}, {}), null, "adapter", 1])
			expect(code(thrown(() => bridge.registerAdapter(target as object, registration())))).toBe(
				"INVALID_OPTIONS",
			);
	});

	test("anything but the exact protocol, dialect, owners and capability version is refused", () => {
		const [first, ...rest] = MEMBERSHIP_BRIDGE_CAPABILITIES;
		const getter = registration();
		Object.defineProperty(getter, "dialect", { get: () => "sqlite", enumerable: true });
		const missing: Record<string, unknown> = { ...registration() };
		delete missing.pageIdentity;
		const invalid: unknown[] = [
			registration({ protocol: "rolebook/sharing/membership-bridge/2" }),
			registration({ dialect: "mysql" }),
			registration({ executor: null }),
			registration({ executor: new Proxy({}, {}) }),
			registration({ context: "context" }),
			registration({ pageIdentity: "page" }),
			registration({ pageIdentity: undefined }),
			registration({ pageIdentity: new Proxy({}, {}) }),
			// Proxied, sparse or accessor capability vectors are not the version.
			registration({ capabilities: new Proxy([...MEMBERSHIP_BRIDGE_CAPABILITIES], {}) }),
			registration({
				capabilities: (() => {
					const sparse = [...MEMBERSHIP_BRIDGE_CAPABILITIES] as unknown[];
					delete sparse[2];
					return sparse;
				})(),
			}),
			registration({
				capabilities: (() => {
					const getter = [...MEMBERSHIP_BRIDGE_CAPABILITIES] as unknown[];
					Object.defineProperty(getter, 0, { get: () => "read", enumerable: true });
					return getter;
				})(),
			}),
			registration({ eligibility: "fence" }),
			registration({ completion: "completion" }),
			registration({ capabilities: rest }),
			registration({ capabilities: [...MEMBERSHIP_BRIDGE_CAPABILITIES, "admin"] }),
			registration({ capabilities: [first, first, ...rest.slice(1)] }),
			registration({ capabilities: "read" }),
			registration({ extra: true }),
			missing,
			getter,
			new Proxy(registration(), {}),
			Object.assign(Object.create({ inherited: true }), registration()),
			null,
		];
		for (const input of invalid)
			expect(code(thrown(() => bridge.registerAdapter({}, input as never)))).toBe(
				"INVALID_OPTIONS",
			);
	});
});

describe("one-time kit attachment", () => {
	function attachable() {
		const adapter = {};
		const eligibility: MembershipFence = async () => undefined;
		const executor = {};
		const backendContext = {};
		const pageIdentity = {};
		bridge.registerAdapter(
			adapter,
			registration({ executor, eligibility, context: backendContext, pageIdentity }),
		);
		const kitToken = bridge.createKitToken();
		const identity = {};
		const dispatch = { begin: () => undefined };
		const attachment = (overrides: Record<string, unknown> = {}) => ({
			protocol: MEMBERSHIP_BRIDGE_PROTOCOL,
			dialect: "sqlite",
			executor,
			context: backendContext,
			pageIdentity,
			identity,
			fence: eligibility,
			kitToken,
			dispatch,
			...overrides,
		});
		return { adapter, eligibility, executor, kitToken, identity, dispatch, attachment };
	}

	test("attachment returns only assertCurrent and poison, once", () => {
		const { adapter, attachment } = attachable();
		const attached = bridge.attachAdapter(adapter, attachment() as never);
		expect(Object.isFrozen(attached)).toBe(true);
		expect(Object.getPrototypeOf(attached)).toBeNull();
		expect(Object.keys(attached).sort()).toEqual(["assertCurrent", "poison"]);
		expect(code(thrown(() => bridge.attachAdapter(adapter, attachment() as never)))).toBe(
			"INVALID_OPTIONS",
		);
	});

	test("unregistered, copied, proxied, foreign or mismatched attachments are refused", () => {
		const { adapter, kitToken, attachment } = attachable();
		for (const target of [{}, { ...adapter }, new Proxy(adapter, {}), null])
			expect(
				code(thrown(() => bridge.attachAdapter(target as object, attachment() as never))),
			).toBe("INVALID_OPTIONS");
		const invalid = [
			attachment({ kitToken: Object.freeze(Object.create(null)) }),
			attachment({ kitToken: { ...kitToken } }),
			attachment({ kitToken: new Proxy(kitToken, {}) }),
			attachment({ kitToken: undefined }),
			attachment({ protocol: "rolebook/sharing/membership-bridge/0" }),
			attachment({ dialect: "postgres" }),
			attachment({ executor: {} }),
			// The backend context and page identity the adapter registered with, exactly.
			attachment({ context: {} }),
			attachment({ context: undefined }),
			attachment({ pageIdentity: {} }),
			attachment({ pageIdentity: undefined }),
			attachment({ fence: async () => undefined }),
			attachment({ identity: null }),
			attachment({ identity: new Proxy({}, {}) }),
			attachment({ dispatch: undefined }),
			attachment({ dispatch: { begin: () => undefined, end: () => undefined } }),
			attachment({ dispatch: { begin: "begin" } }),
			attachment({ extra: true }),
			new Proxy(attachment(), {}),
		];
		for (const input of invalid)
			expect(code(thrown(() => bridge.attachAdapter(adapter, input as never)))).toBe(
				"INVALID_OPTIONS",
			);
		// Every refusal left the adapter unattached.
		expect(bridge.attachAdapter(adapter, attachment() as never)).toBeDefined();
	});

	test("one kit keeps one identity and one dispatch across all of its adapters", () => {
		const first = attachable();
		bridge.attachAdapter(first.adapter, first.attachment() as never);
		const second = attachable();
		const sameKit = { kitToken: first.kitToken };
		expect(
			code(
				thrown(() =>
					bridge.attachAdapter(
						second.adapter,
						second.attachment({ ...sameKit, dispatch: first.dispatch }) as never,
					),
				),
			),
		).toBe("INVALID_OPTIONS");
		expect(
			code(
				thrown(() =>
					bridge.attachAdapter(
						second.adapter,
						second.attachment({ ...sameKit, identity: first.identity }) as never,
					),
				),
			),
		).toBe("INVALID_OPTIONS");
		bridge.attachAdapter(
			second.adapter,
			second.attachment({
				...sameKit,
				identity: first.identity,
				dispatch: first.dispatch,
			}) as never,
		);
	});

	test("the runtime attaches once, to a static instance whose adapters this kit attached", () => {
		const unattached = boundFixture({ attach: false });
		const attached = boundFixture();
		const kitToken = bridge.createKitToken();
		const refusals = [
			// No static runtime, or a proxy of one.
			() => bridge.attachSharingRuntime({}, { kitToken: attached.kitToken, identity: {} }),
			() =>
				bridge.attachSharingRuntime(new Proxy(attached.sharing, {}), {
					kitToken: attached.kitToken,
					identity: attached.identity,
				}),
			// Already attached, by its kit or by another.
			() =>
				bridge.attachSharingRuntime(attached.sharing, {
					kitToken: attached.kitToken,
					identity: attached.identity,
				}),
			// A kit that attached no adapter, a foreign kit, or an extra option.
			() =>
				bridge.attachSharingRuntime(unattached.sharing, {
					kitToken,
					identity: unattached.identity,
				}),
			() =>
				bridge.attachSharingRuntime(unattached.sharing, {
					kitToken: Object.freeze(Object.create(null)) as MembershipKitToken,
					identity: unattached.identity,
				}),
			() =>
				bridge.attachSharingRuntime(unattached.sharing, {
					kitToken: attached.kitToken,
					identity: attached.identity,
					extra: 1,
				} as never),
		];
		for (const refusal of refusals) expect(code(thrown(refusal))).toBe("INVALID_OPTIONS");
	});

	test("the runtime's identity and every resource adapter must be the kit's", () => {
		// A kit attached to one adapter cannot claim an instance over an unattached one.
		const unattached = boundFixture({ attach: false });
		const other = attachable();
		bridge.attachAdapter(other.adapter, other.attachment() as never);
		expect(
			code(
				thrown(() =>
					bridge.attachSharingRuntime(unattached.sharing, {
						kitToken: other.kitToken,
						identity: other.identity,
					}),
				),
			),
		).toBe("INVALID_OPTIONS");
		const unboundIdentity = boundFixture({ attach: false });
		const kit = attachable();
		bridge.attachAdapter(kit.adapter, kit.attachment() as never);
		expect(
			code(
				thrown(() =>
					bridge.attachSharingRuntime(unboundIdentity.sharing, {
						kitToken: kit.kitToken,
						identity: unboundIdentity.identity,
					}),
				),
			),
		).toBe("INVALID_OPTIONS");
	});
});

describe("the per-invocation scope and the single pending frame", () => {
	test("verify hands the scoped writer, the invocation, the phase and the actor plan to the fence", async () => {
		const fixture = boundFixture();
		expect(fixture.handle.bound()).toBe(true);
		const transaction = {};
		const seen = await fixture.probe(async (invocation) => {
			const live = fixture.handle.invocation();
			await fixture.handle.verify(transaction, "read");
			return { invocation, live };
		});
		expect(seen.live).toBe(seen.invocation);
		const call = fixture.calls.at(-1) as FenceCall;
		expect(call.transaction).toBe(transaction);
		expect(call.invocation).toBe(seen.invocation);
		expect(call.phase).toBe("read");
		expect(call.plan).toEqual({
			operation: "permissions",
			tenantId,
			participants: [{ role: "actor", subject: alice, positive: true }],
		});
		expect(Object.isFrozen(call.plan)).toBe(true);
		expect(fixture.handle.invocation()).toBeUndefined();
	});

	for (const phase of ["read", "write", "replay", "lifecycle"] as const) {
		for (const result of [false, null, 0, "", {}]) {
			test(`eligibility refuses ${JSON.stringify(result)} during ${phase} and invalidates prior proofs`, async () => {
				const f = boundFixture();
				await f.probe(async () => {
					sealBoundPlan({
						operation: "transferOwnership",
						participants: [
							{ role: "formerOwner", subject: alice, positive: true },
							{ role: "destination", subject: alice, positive: true },
						],
					});
					// Replay and same-owner completion cannot be current together.
					for (const prior of ["none", "noop", "replay"] as const) {
						clearBoundProof(f.adapter);
						const tx = {};
						f.hooks.fence = undefined;
						if (prior === "noop") {
							await f.handle.verify(tx, "write");
							requireBoundProof(f.adapter, ["write"]);
							bridge.confirmSameOwnerNoop(f.adapter, tx);
							expect(code(thrown(() => requireBoundProof(f.adapter, ["write"])))).toBe(
								"EVIDENCE_MISSING",
							);
							requireBoundProof(f.adapter, ["noop"]);
						} else if (prior === "replay") {
							await f.handle.verify(tx, "replay");
							requireBoundProof(f.adapter, ["replay"]);
						}
						f.hooks.fence = () => result;
						const failure = await rejected(f.handle.verify(tx, phase));
						for (const proof of ["write", "replay", "noop"] as const)
							expect(code(thrown(() => requireBoundProof(f.adapter, [proof])))).toBe(
								"EVIDENCE_MISSING",
							);
						expect(code(failure)).toBe("EVIDENCE_MISSING");
						expect(failure).toMatchObject({
							message:
								phase === "replay" && prior === "noop"
									? "membership bridge: conflicting replay"
									: "membership bridge: fence refused",
						});
						expect(f.handle.poisoned(tx)?.error).toBe(failure);
						f.hooks.fence = undefined;
						expect(await rejected(f.handle.verify(tx, "write"))).toBe(failure);
					}
				});
			});
		}

		for (const result of [undefined, true]) {
			test(`eligibility accepts ${result} during ${phase}`, async () => {
				const f = boundFixture();
				const tx = {};
				f.hooks.fence = () => result;
				await f.probe(async () => {
					sealBoundPlan({
						operation: "permissions",
						participants: [{ role: "actor", subject: alice, positive: true }],
					});
					await f.handle.verify(tx, phase);
					expect(f.handle.poisoned(tx)).toBeUndefined();
					if (phase === "write" || phase === "replay") requireBoundProof(f.adapter, [phase]);
					else
						expect(
							code(thrown(() => requireBoundProof(f.adapter, ["write", "replay", "noop"]))),
						).toBe("EVIDENCE_MISSING");
				});
			});
		}
	}

	for (const reason of [undefined, null]) {
		test(`eligibility rejecting with ${reason} poisons the transaction with a stable error`, async () => {
			const f = boundFixture();
			const tx = {};
			f.hooks.fence = () => Promise.reject(reason);
			await f.probe(async () => {
				const failure = await rejected(f.handle.verify(tx, "write"));
				expect(code(failure)).toBe("POISONED");
				expect(f.handle.poisoned(tx)?.error).toBe(failure);
				f.hooks.fence = undefined;
				expect(await rejected(f.handle.verify(tx, "read"))).toBe(failure);
				expect(
					thrown(() => boundSubsetVerified([alice], { adapter: f.adapter, scopedTransaction: tx })),
				).toBe(failure);
			});
		});
	}

	test("outside a live invocation verify refuses and poisons; before attachment it is not attached", async () => {
		const fixture = boundFixture();
		const transaction = {};
		const first = await rejected(fixture.handle.verify(transaction, "read"));
		expect(code(first)).toBe("NO_INVOCATION");
		expect(fixture.handle.poisoned(transaction)?.error).toBe(first);
		expect(await rejected(fixture.handle.verify(transaction, "write"))).toBe(first);
		expect(code(await rejected(fixture.handle.verify(null as never, "read")))).toBe(
			"INVALID_OPTIONS",
		);
		const lone = bridge.registerAdapter({}, registration());
		expect(code(await rejected(lone.verify({}, "read")))).toBe("NOT_ATTACHED");
	});

	test("assertCurrent passes only for the pending frame's writer, invocation and phase", async () => {
		const fixture = boundFixture();
		const results: Record<string, unknown> = {};
		const transaction = {};
		const otherWriter = {};
		let seenFrame: MembershipVerificationFrame | undefined;
		fixture.hooks.fence = ({ transaction: scoped, invocation, phase, frame }) => {
			seenFrame = frame;
			results.current = thrown(() =>
				fixture.attached.assertCurrent(scoped, invocation, phase, frame),
			);
			results.otherWriter = thrown(() =>
				fixture.attached.assertCurrent(otherWriter, invocation, phase, frame),
			);
			// A stale use of the pending writer poisons it: the verification fails on return.
			results.otherInvocation = thrown(() =>
				fixture.attached.assertCurrent(scoped, Object.freeze({}) as never, phase, frame),
			);
		};
		const { invocation, failure } = await fixture.probe(async (live) => ({
			invocation: live,
			failure: await rejected(fixture.handle.verify(transaction, "read")),
		}));
		// The frame is a fresh frozen null-prototype identity carrying nothing.
		expect(Object.isFrozen(seenFrame)).toBe(true);
		expect(Object.getPrototypeOf(seenFrame)).toBeNull();
		expect(Reflect.ownKeys(seenFrame as object)).toEqual([]);
		expect(results.current).toBeUndefined();
		expect(code(results.otherWriter)).toBe("STALE_FRAME");
		expect(fixture.handle.poisoned(otherWriter)?.error).toBe(results.otherWriter);
		expect(code(results.otherInvocation)).toBe("STALE_FRAME");
		expect(failure).toBe(results.otherInvocation);
		// The frame retired on return: the same arguments are stale now, and that poisons.
		const later = {};
		expect(
			code(
				thrown(() => fixture.attached.assertCurrent(later, invocation, "read", seenFrame as never)),
			),
		).toBe("STALE_FRAME");
		expect(code(fixture.handle.poisoned(later)?.error)).toBe("STALE_FRAME");
	});

	test("a mismatched phase inside the frame fails the verification", async () => {
		const fixture = boundFixture();
		fixture.hooks.fence = ({ transaction, invocation, frame }) =>
			fixture.attached.assertCurrent(transaction, invocation, "write", frame);
		const transaction = {};
		const failure = await fixture.probe(() => rejected(fixture.handle.verify(transaction, "read")));
		expect(code(failure)).toBe("STALE_FRAME");
		expect(fixture.handle.poisoned(transaction)?.error).toBe(failure);
	});

	test("assertCurrent from a context outside the invocation is stale", async () => {
		const fixture = boundFixture();
		let resume: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			resume = resolve;
		});
		let frame:
			| {
					transaction: object;
					invocation: MembershipInvocation;
					token: MembershipVerificationFrame;
			  }
			| undefined;
		let checked: Promise<unknown> | undefined;
		// Started before the operation: its continuations run in the outer (empty) context.
		const outer = (async () => {
			await gate;
			const { transaction, invocation, token } = frame as NonNullable<typeof frame>;
			return thrown(() => fixture.attached.assertCurrent(transaction, invocation, "read", token));
		})();
		fixture.hooks.fence = async ({ transaction, invocation, frame: token }) => {
			frame = { transaction, invocation, token };
			(resume as () => void)();
			checked = outer;
			await outer;
		};
		const failure = await fixture.probe(() => rejected(fixture.handle.verify({}, "read")));
		expect(code(await checked)).toBe("STALE_FRAME");
		expect(code(failure)).toBe("STALE_FRAME");
	});

	test("a sibling verification while a frame is pending fails both", async () => {
		const fixture = boundFixture();
		const first = {};
		const second = {};
		let sibling: unknown;
		fixture.hooks.fence = async ({ transaction }) => {
			if (transaction === first) sibling = await rejected(fixture.handle.verify(second, "read"));
		};
		const failure = await fixture.probe(() => rejected(fixture.handle.verify(first, "write")));
		expect(code(sibling)).toBe("CONCURRENT_VERIFICATION");
		expect(failure).toBe(sibling);
		expect(fixture.handle.poisoned(first)?.error).toBe(sibling);
		expect(fixture.handle.poisoned(second)?.error).toBe(sibling);
	});

	test("poison is sticky: the first failure wins and every later verify rethrows it", async () => {
		const fixture = boundFixture();
		const transaction = {};
		const first = new Error("first");
		fixture.attached.poison(transaction, first);
		fixture.attached.poison(transaction, new Error("second"));
		expect(fixture.handle.poisoned(transaction)?.error).toBe(first);
		expect(await fixture.probe(() => rejected(fixture.handle.verify(transaction, "read")))).toBe(
			first,
		);
		const bare = {};
		fixture.attached.poison(bare, undefined);
		expect(code(fixture.handle.poisoned(bare)?.error)).toBe("POISONED");
		expect(code(thrown(() => fixture.attached.poison(null as never, first)))).toBe(
			"INVALID_OPTIONS",
		);
		// A fence failure poisons too.
		const failing = {};
		const boom = new Error("fence");
		fixture.hooks.fence = () => {
			throw boom;
		};
		expect(await fixture.probe(() => rejected(fixture.handle.verify(failing, "read")))).toBe(boom);
		expect(fixture.handle.poisoned(failing)?.error).toBe(boom);
		// Poison recorded while the frame is pending fails the verification on return.
		const late = {};
		const lateError = new Error("late");
		fixture.hooks.fence = ({ transaction: scoped }) => fixture.attached.poison(scoped, lateError);
		expect(await fixture.probe(() => rejected(fixture.handle.verify(late, "read")))).toBe(
			lateError,
		);
	});

	test("concurrent invocations are isolated, and a detached continuation finds nothing live", async () => {
		const fixture = boundFixture();
		let arrived = 0;
		let release: (() => void) | undefined;
		const both = new Promise<void>((resolve) => {
			release = resolve;
		});
		const seen = new Map<string, { token: unknown; live: unknown; afterAwait: unknown }>();
		let detached: Promise<unknown> | undefined;
		let detachedGate: (() => void) | undefined;
		fixture.hooks.begin = async (invocation) => {
			const before = fixture.handle.invocation();
			arrived += 1;
			if (arrived === 2) (release as () => void)();
			await both;
			const actor = arrived > 0 && seen.has("first") ? "second" : "first";
			seen.set(actor, { token: invocation, live: before, afterAwait: fixture.handle.invocation() });
			if (actor === "second")
				detached = (async () => {
					await new Promise<void>((resolve) => {
						detachedGate = resolve;
					});
					return {
						live: fixture.handle.invocation(),
						active: boundInvocationActive(),
						verify: await rejected(fixture.handle.verify({}, "read")),
					};
				})();
		};
		await Promise.all([
			fixture.tenant(alice).permissions({ resource: doc1 }),
			fixture.tenant(bob).permissions({ resource: doc1 }),
		]);
		fixture.hooks.begin = undefined;
		const first = seen.get("first");
		const second = seen.get("second");
		expect(first?.token).not.toBe(second?.token);
		for (const entry of [first, second]) {
			expect(entry?.live).toBe(entry?.token);
			expect(entry?.afterAwait).toBe(entry?.token);
		}
		expect(fixture.handle.invocation()).toBeUndefined();
		expect(boundInvocationActive()).toBe(false);
		(detachedGate as () => void)();
		const late = (await detached) as { live: unknown; active: boolean; verify: unknown };
		expect(late.live).toBeUndefined();
		expect(late.active).toBe(false);
		expect(code(late.verify)).toBe("NO_INVOCATION");
	});

	test("an unattached instance runs its operations without any invocation", async () => {
		const fixture = boundFixture({ attach: false });
		let active: boolean | undefined;
		const read = fixture.adapter.readAccess;
		fixture.adapter.readAccess = async (input) => {
			active = boundInvocationActive();
			return read(input);
		};
		expect((await fixture.tenant(alice).permissions({ resource: doc1 })).ok).toBe(true);
		expect(active).toBe(false);
		// Organization calls of the bound-only helpers change nothing.
		expect(boundSubsetVerified([alice])).toBe(true);
		expect(thrown(() => refuseBoundRoute("inherited"))).toBeUndefined();
		expect(thrown(() => beginBoundAttempt())).toBeUndefined();
		expect(thrown(() => sealBoundPlan({ operation: "x", participants: [] }))).toBeUndefined();
		expect(invocationScope(alice)).toBeUndefined();
	});
});

describe("generation pins and page scopes", () => {
	const scopeInput = (subject: ResourceRef, generation: string, deploymentId = "dep-1") => ({
		tenantId,
		subject,
		deploymentId,
		restoreEpoch: "1",
		tenantCounter: "7",
		generation,
		releaseCheck: () => true,
	});

	test("pins are insert-once; a changed value is terminal for the whole invocation", async () => {
		const fixture = boundFixture();
		const outcome = await fixture.probe(async (invocation) => {
			const scope = bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "3"));
			const again = bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "3"));
			const pinned = bridge.pinnedGeneration(fixture.kitToken, invocation, {
				deploymentId: "dep-1",
				restoreEpoch: "1",
				subject: alice,
			});
			const unpinned = bridge.pinnedGeneration(fixture.kitToken, invocation, {
				deploymentId: "dep-1",
				restoreEpoch: "1",
				subject: bob,
			});
			const latest = invocationScope(alice);
			const mismatch = thrown(() => bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "4")));
			return {
				scope,
				again,
				pinned,
				unpinned,
				latest,
				mismatch,
				// Every later step of the invocation sees the same terminal failure.
				verify: await rejected(fixture.handle.verify({}, "read")),
				other: thrown(() => bridge.verifiedScope(fixture.kitToken, scopeInput(bob, "1"))),
				seal: thrown(() => sealBoundPlan({ operation: "x", participants: [] })),
				attempt: thrown(() => beginBoundAttempt()),
			};
		});
		expect(outcome.scope).not.toBe(outcome.again);
		expect(outcome.pinned).toBe("3");
		expect(outcome.unpinned).toBeUndefined();
		expect(outcome.latest).toBe(outcome.again);
		expect(code(outcome.mismatch)).toBe("PIN_MISMATCH");
		for (const failure of [outcome.verify, outcome.other, outcome.seal, outcome.attempt])
			expect(failure).toBe(outcome.mismatch);
	});

	test("deployment and counter are pinned for the invocation too", async () => {
		const fixture = boundFixture();
		const outcome = await fixture.probe(() => {
			bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "3"));
			return thrown(() => bridge.verifiedScope(fixture.kitToken, scopeInput(bob, "3", "dep-2")));
		});
		expect(code(outcome)).toBe("PIN_MISMATCH");
		const counter = await fixture.probe(() => {
			bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "3"));
			return thrown(() =>
				bridge.verifiedScope(fixture.kitToken, { ...scopeInput(bob, "3"), tenantCounter: "8" }),
			);
		});
		expect(code(counter)).toBe("PIN_MISMATCH");
	});

	test("only the kit, inside its live invocation, records scopes", async () => {
		const fixture = boundFixture();
		const other = boundFixture();
		expect(code(thrown(() => bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "1"))))).toBe(
			"NO_INVOCATION",
		);
		const outcome = await fixture.probe((invocation) => ({
			foreignKit: thrown(() =>
				bridge.verifiedScope(Object.freeze(Object.create(null)), scopeInput(alice, "1")),
			),
			otherKit: thrown(() => bridge.verifiedScope(other.kitToken, scopeInput(alice, "1"))),
			pinForeignKit: thrown(() =>
				bridge.pinnedGeneration(other.kitToken, invocation, {
					deploymentId: "dep-1",
					restoreEpoch: "1",
					subject: alice,
				}),
			),
			pinForeignInvocation: thrown(() =>
				bridge.pinnedGeneration(fixture.kitToken, Object.freeze({}) as never, {
					deploymentId: "dep-1",
					restoreEpoch: "1",
					subject: alice,
				}),
			),
		}));
		expect(code(outcome.foreignKit)).toBe("INVALID_OPTIONS");
		expect(code(outcome.otherKit)).toBe("NO_INVOCATION");
		expect(code(outcome.pinForeignKit)).toBe("INVALID_OPTIONS");
		expect(code(outcome.pinForeignInvocation)).toBe("INVALID_OPTIONS");
	});

	test("a page binds one live scope once; it reads back only while its invocation lives", async () => {
		const fixture = boundFixture();
		const page = {};
		const outcome = await fixture.probe(() => {
			const scope = bridge.verifiedScope(fixture.kitToken, scopeInput(alice, "2"));
			bridge.bindPageScope(page, scope);
			const read = bridge.readPageScope(page);
			const twice = thrown(() => bridge.bindPageScope(page, scope));
			const forged = thrown(() => bridge.bindPageScope({}, Object.freeze({}) as never));
			const notObject = thrown(() => bridge.bindPageScope("page" as never, scope));
			const cleared = {};
			bridge.bindPageScope(cleared, scope);
			bridge.clearPageScope(cleared);
			return { scope, read, twice, forged, notObject, cleared: bridge.readPageScope(cleared) };
		});
		expect(outcome.read).toBe(outcome.scope);
		for (const failure of [outcome.twice, outcome.forged, outcome.notObject])
			expect(code(failure)).toBe("EVIDENCE_MISSING");
		expect(outcome.cleared).toBeUndefined();
		expect(bridge.readPageScope(page)).toBeUndefined();
		// A scope of an ended invocation never binds again.
		expect(code(thrown(() => bridge.bindPageScope({}, outcome.scope)))).toBe("EVIDENCE_MISSING");
	});
});

describe("participant plans", () => {
	const captured = (command: Record<string, unknown>) =>
		({ resource: doc1, idempotencyKey: "k", ...command }) as never;
	const invitation = (overrides: Record<string, unknown> = {}) => ({
		id: "inv-1",
		recipient: { type: "subject", subject: bob },
		role: "viewer",
		tokenDigest: "digest",
		expiresAt: new Date(0),
		createdAt: new Date(0),
		createdBy: alice,
		...overrides,
	});
	const participants = (plan: ReturnType<typeof boundMutationPlan>) =>
		plan === "refused"
			? "refused"
			: plan.participants.map((entry) => [entry.role, entry.subject.id, entry.positive]);

	test("every mutation names the actor and each party its effect depends on", () => {
		const plan = (
			command: Record<string, unknown>,
			mutation: Record<string, unknown>,
			extra = {},
		) =>
			boundMutationPlan({
				command: captured(command),
				actor: alice,
				owner,
				mutation: mutation as never,
				...extra,
			});
		expect(
			participants(
				plan(
					{ kind: "grantRole", subject: bob, role: "viewer" },
					{ kind: "grantRole", subject: bob, role: "viewer" },
				),
			),
		).toEqual([
			["actor", "alice", true],
			["target", "bob", true],
		]);
		expect(
			participants(
				plan(
					{ kind: "changeRole", subject: bob, role: "viewer" },
					{ kind: "changeRole", subject: bob, role: "viewer" },
				),
			),
		).toEqual([
			["actor", "alice", true],
			["target", "bob", true],
		]);
		expect(
			participants(
				plan({ kind: "revokeMember", subject: bob }, { kind: "revokeMember", subject: bob }),
			),
		).toEqual([
			["actor", "alice", true],
			["removedMember", "bob", false],
		]);
		expect(participants(plan({ kind: "leave" }, { kind: "revokeMember", subject: alice }))).toEqual(
			[
				["actor", "alice", true],
				["removedMember", "alice", false],
			],
		);
		expect(
			participants(
				plan({ kind: "transferOwnership", to: bob }, { kind: "transferOwnership", to: bob }),
			),
		).toEqual([
			["actor", "alice", true],
			["formerOwner", "owner", true],
			["destination", "bob", true],
		]);
		const issued = plan(
			{ kind: "issueInvitation", recipient: { type: "subject", subject: bob }, role: "viewer" },
			{ kind: "issueInvitation", invitation: invitation() },
		);
		expect(participants(issued)).toEqual([
			["actor", "alice", true],
			["issuer", "alice", true],
			["recipient", "bob", true],
		]);
		expect(issued !== "refused" && issued.invitationId).toBe("inv-1");
		const consume = {
			kind: "consumeInvitation",
			invitationId: "inv-2",
			tokenDigest: "d",
			recipient: { type: "subject", subject: alice },
			subject: alice,
			consumedAt: new Date(0),
		};
		const accepted = plan({ kind: "acceptInvitation", token: "t" }, consume, { creator: bob });
		expect(participants(accepted)).toEqual([
			["actor", "alice", true],
			["acceptor", "alice", true],
			["recipient", "alice", true],
			["creator", "bob", true],
		]);
		expect(accepted !== "refused" && accepted.invitationId).toBe("inv-2");
		expect(participants(plan({ kind: "acceptInvitation", token: "t" }, consume))).toEqual([
			["actor", "alice", true],
			["acceptor", "alice", true],
			["recipient", "alice", true],
		]);
		const revoked = plan(
			{ kind: "revokeInvitation", invitationId: "inv-3" },
			{ kind: "revokeInvitation", invitationId: "inv-3", revokedAt: new Date(0), revokedBy: alice },
		);
		expect(participants(revoked)).toEqual([["actor", "alice", true]]);
		expect(revoked !== "refused" && revoked.invitationId).toBe("inv-3");
	});

	test("mismatched, email, self-issued or foreign-creator shapes are refused uniformly", () => {
		const plan = (
			command: Record<string, unknown>,
			mutation: Record<string, unknown>,
			extra = {},
		) =>
			boundMutationPlan({
				command: captured(command),
				actor: alice,
				owner,
				mutation: mutation as never,
				...extra,
			});
		const issue = { kind: "issueInvitation", recipient: { type: "subject", subject: bob } };
		const consume = {
			kind: "consumeInvitation",
			invitationId: "inv-2",
			tokenDigest: "d",
			recipient: { type: "subject", subject: alice },
			subject: alice,
			consumedAt: new Date(0),
		};
		const refused = [
			plan({ kind: "grantRole", subject: bob }, { kind: "grantRole", subject: owner }),
			plan({ kind: "changeRole", subject: bob }, { kind: "grantRole", subject: bob }),
			plan({ kind: "leave" }, { kind: "revokeMember", subject: bob }),
			plan({ kind: "revokeMember", subject: bob }, { kind: "revokeMember", subject: owner }),
			plan({ kind: "grantRole", subject: bob }, { kind: "revokeMember", subject: bob }),
			plan(
				{ kind: "issueInvitation", recipient: { type: "email", email: "a@example.com" } },
				{
					kind: "issueInvitation",
					invitation: invitation({ recipient: { type: "email", email: "a@example.com" } }),
				},
			),
			plan(issue, {
				kind: "issueInvitation",
				invitation: invitation({ recipient: { type: "email", email: "a@example.com" } }),
			}),
			plan(issue, {
				kind: "issueInvitation",
				invitation: invitation({ recipient: { type: "subject", subject: owner } }),
			}),
			plan(
				{ kind: "issueInvitation", recipient: { type: "subject", subject: alice } },
				{
					kind: "issueInvitation",
					invitation: invitation({ recipient: { type: "subject", subject: alice } }),
				},
			),
			plan(issue, { kind: "issueInvitation", invitation: invitation({ createdBy: owner }) }),
			plan(
				{ kind: "grantRole", subject: bob },
				{ kind: "issueInvitation", invitation: invitation() },
			),
			plan({ kind: "acceptInvitation" }, consume, { creator: alice }),
			plan({ kind: "acceptInvitation" }, { ...consume, subject: bob }),
			plan(
				{ kind: "acceptInvitation" },
				{
					...consume,
					recipient: { type: "subject", subject: bob },
				},
			),
			plan(
				{ kind: "acceptInvitation" },
				{
					...consume,
					recipient: { type: "email", email: "a@example.com" },
				},
			),
		];
		expect(refused).toEqual(refused.map(() => "refused"));
	});

	test("command and lifecycle vectors", () => {
		const vector = (command: Record<string, unknown>) =>
			boundCommandParticipants(captured(command), alice).map((entry) => [
				entry.role,
				entry.subject.id,
				entry.positive,
			]);
		expect(vector({ kind: "grantRole", subject: bob })).toEqual([
			["actor", "alice", true],
			["target", "bob", true],
		]);
		expect(vector({ kind: "changeRole", subject: bob })).toEqual([
			["actor", "alice", true],
			["target", "bob", true],
		]);
		expect(vector({ kind: "revokeMember", subject: bob })).toEqual([
			["actor", "alice", true],
			["removedMember", "bob", false],
		]);
		expect(vector({ kind: "leave" })).toEqual([
			["actor", "alice", true],
			["removedMember", "alice", false],
		]);
		expect(vector({ kind: "transferOwnership", to: bob })).toEqual([
			["actor", "alice", true],
			["destination", "bob", true],
		]);
		expect(
			vector({ kind: "issueInvitation", recipient: { type: "subject", subject: bob } }),
		).toEqual([
			["actor", "alice", true],
			["recipient", "bob", true],
		]);
		for (const command of [
			{ kind: "issueInvitation", recipient: { type: "email", email: "a@example.com" } },
			{ kind: "acceptInvitation", token: "t" },
			{ kind: "revokeInvitation", invitationId: "inv" },
		])
			expect(vector(command)).toEqual([["actor", "alice", true]]);
		const lifecycle = (required?: readonly ResourceRef[]) =>
			boundLifecycleParticipants({
				actor: alice,
				owner: alice,
				...(required ? { required } : {}),
			}).map((entry) => [entry.role, entry.subject.id, entry.positive]);
		expect(lifecycle()).toEqual([
			["actor", "alice", true],
			["owner", "alice", true],
		]);
		expect(lifecycle([bob])).toEqual([
			["actor", "alice", true],
			["owner", "alice", true],
			["subject", "bob", true],
		]);
	});

	test("verified plans are bounded, exact and always carry the actor", async () => {
		const fixture = boundFixture();
		const many = (count: number) =>
			Array.from({ length: count }, (_, index) => ({
				role: "subject" as const,
				subject: { type: "user", id: `u${index}` },
				positive: true,
			}));
		const outcome = await fixture.probe(async () => {
			const limit = await rejected(
				fixture.handle.verify({}, "read", {
					operation: "permissions",
					tenantId,
					participants: many(MAX_BOUND_PARTICIPANTS),
				}),
			);
			const plan = fixture.calls.at(-1)?.plan;
			return {
				limit,
				plan,
				over: await rejected(
					fixture.handle.verify({}, "read", {
						operation: "permissions",
						tenantId,
						participants: many(MAX_BOUND_PARTICIPANTS + 1),
					}),
				),
				malformed: await rejected(
					fixture.handle.verify({}, "read", {
						operation: "permissions",
						tenantId,
						participants: [{ role: "subject", subject: { type: "user", id: "" }, positive: true }],
					}),
				),
				invitation: await rejected(
					fixture.handle.verify({}, "read", {
						operation: "permissions",
						tenantId,
						participants: [],
						invitationId: "",
					}),
				),
				noActor: thrown(() =>
					sealBoundPlan({
						operation: "x",
						participants: [{ role: "actor", subject: alice, positive: false }],
					}),
				),
			};
		});
		expect(outcome.limit).toBeUndefined();
		expect(outcome.plan?.tenantId).toBe(tenantId);
		expect(outcome.plan?.participants.length).toBe(MAX_BOUND_PARTICIPANTS);
		for (const failure of [outcome.over, outcome.malformed, outcome.invitation, outcome.noActor])
			expect(code(failure)).toBe("EVIDENCE_MISSING");
		// A non-boolean `positive` is an inactive witness.
		const witness = await fixture.probe(async () => {
			await fixture.handle.verify({}, "read", {
				operation: "permissions",
				tenantId,
				participants: [{ role: "subject", subject: bob, positive: "yes" as never }],
				invitationId: "inv-9",
			});
			return fixture.calls.at(-1)?.plan;
		});
		expect(witness).toEqual({
			operation: "permissions",
			tenantId,
			participants: [{ role: "subject", subject: bob, positive: false }],
			invitationId: "inv-9",
		});
	});

	test("the generic fence subset passes only after a verified write and for positive participants", async () => {
		const fixture = boundFixture();
		const outcome = await fixture.probe(async () => {
			sealBoundPlan({
				operation: "revokeMember",
				participants: [
					{ role: "actor", subject: alice, positive: true },
					{ role: "removedMember", subject: bob, positive: false },
				],
			});
			const adapter = fixture.adapter;
			const read = {};
			const write = {};
			const target = (scopedTransaction: object) => ({ adapter, scopedTransaction });
			const unverified = boundSubsetVerified([alice], target(write));
			await fixture.handle.verify(read, "read");
			const readOnly = boundSubsetVerified([alice], target(read));
			await fixture.handle.verify(write, "write");
			const verified = boundSubsetVerified([alice], target(write));
			const witness = boundSubsetVerified([alice, bob], target(write));
			// Only the transaction that ran the write pass, of a registered adapter, counts; the
			// one-argument form proves nothing on a bound attempt.
			const otherTransaction = boundSubsetVerified([alice], target(read));
			const noTarget = boundSubsetVerified([alice]);
			const foreignAdapter = boundSubsetVerified([alice], {
				adapter: {},
				scopedTransaction: write,
			});
			beginBoundAttempt();
			return {
				unverified,
				readOnly,
				verified,
				witness,
				otherTransaction,
				noTarget,
				foreignAdapter,
				reset: boundSubsetVerified([alice], target(write)),
			};
		});
		expect(outcome).toEqual({
			unverified: false,
			readOnly: false,
			verified: true,
			witness: false,
			otherTransaction: false,
			noTarget: false,
			foreignAdapter: false,
			reset: false,
		});
	});
});

describe("bound operations end to end", () => {
	test("execute verifies the complete sealed vector in the write frame", async () => {
		const fixture = boundFixture();
		const granted = await fixture.tenant(owner).execute({
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
			idempotencyKey: "grant-bob",
		});
		expect(granted.ok).toBe(true);
		const write = fixture.calls.find((call) => call.phase === "write");
		expect(write?.plan).toEqual({
			operation: "grantRole",
			resource: doc1,
			idempotencyKey: "grant-bob",
			idempotencyFingerprint: expect.any(String),
			expectedResourceVersion: "1",
			expectedSharingRevision: "1",
			tenantId,
			participants: [
				{ role: "actor", subject: owner, positive: true },
				{ role: "target", subject: bob, positive: true },
			],
		});
		expect(fixture.subsets).toEqual([true]);
		const left = await fixture.tenant(alice).execute({
			kind: "leave",
			resource: doc1,
			idempotencyKey: "leave-alice",
		});
		expect(left.ok).toBe(true);
		expect(fixture.calls.at(-1)?.plan.participants).toEqual([
			{ role: "actor", subject: alice, positive: true },
			{ role: "removedMember", subject: alice, positive: false },
		]);
	});

	test("previewCommand and lookupExecution verify their command vectors in read frames", async () => {
		const fixture = boundFixture();
		fixture.hooks.verifyReads = true;
		const preview = await previewOf(fixture.tenant(owner))({
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
		});
		expect(preview.ok).toBe(true);
		expect(fixture.calls.at(-1)?.plan).toEqual({
			operation: "previewCommand",
			resource: doc1,
			idempotencyKey: "rolebook-command-preview",
			tenantId,
			participants: [
				{ role: "actor", subject: owner, positive: true },
				{ role: "target", subject: bob, positive: true },
			],
		});
		fixture.hooks.verifyReads = false;
		const command = {
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
			idempotencyKey: "shared-key",
		} as const;
		expect((await fixture.tenant(owner).execute(command)).ok).toBe(true);
		const lookupExecution = fixture.tenant(owner).lookupExecution as NonNullable<
			ReturnType<typeof fixture.tenant>["lookupExecution"]
		>;
		expect(await lookupExecution(command)).toMatchObject({ status: "committed" });
		const other = { ...command, subject: owner } as const;
		fixture.hooks.verifyReads = true;
		expect(await lookupExecution(other)).toEqual({ status: "different_command" });
		expect(fixture.calls.at(-1)).toMatchObject({
			phase: "read",
			plan: { operation: "grantRole" },
		});
		// A bound lookup never turns a failed visibility check into a denial: an operational failure
		// propagates exactly like a bridge refusal.
		const operational = new Error("read refused");
		fixture.hooks.readFailure = operational;
		expect(await rejected(lookupExecution(other))).toBe(operational);
		const refusal = new MembershipBridgeError("STALE_FRAME");
		fixture.hooks.readFailure = refusal;
		expect(await rejected(lookupExecution(other))).toBe(refusal);
		fixture.hooks.readFailure = undefined;
	});

	test("email invitations and alternate identity routes are refused before any effect", async () => {
		const fixture = boundFixture();
		const email = {
			kind: "issueInvitation",
			resource: doc1,
			recipient: { type: "email", email: "someone@example.com" },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3_600_000),
		} as const;
		const executed = await rejected(
			fixture.tenant(owner).execute({ ...email, idempotencyKey: "email" }),
		);
		expect(code(executed)).toBe("UNSUPPORTED_ROUTE");
		expect((executed as Error).message).toContain("emailInvitation");
		expect(code(await rejected(previewOf(fixture.tenant(owner))(email)))).toBe("UNSUPPORTED_ROUTE");
		expect(fixture.calls.some((call) => call.phase === "write")).toBe(false);
		const routes = await fixture.probe(() =>
			["inherited", "enrolled", "participants"].map((route) =>
				thrown(() => refuseBoundRoute(route)),
			),
		);
		expect(routes.map(code)).toEqual([
			"UNSUPPORTED_ROUTE",
			"UNSUPPORTED_ROUTE",
			"UNSUPPORTED_ROUTE",
		]);
	});

	test("every direct operation runs in its own invocation", async () => {
		const fixture = boundFixture();
		const operations = new Set<MembershipInvocation>();
		fixture.hooks.begin = (invocation) => {
			operations.add(invocation);
		};
		const tenant = fixture.tenant(owner);
		await tenant.authorize({ resource: doc1, action: "read" });
		await tenant.permissions({ resource: doc1 });
		await tenant.describeAccess({ resource: doc1 });
		await tenant
			.listAccessible({ type: "document", action: "read", limit: 1 })
			.catch(() => undefined);
		expect(operations.size).toBe(4);
	});
});

describe("transaction and invocation isolation", () => {
	test("independent reads overlap, but sharing one transaction poisons both verifications", async () => {
		const fixture = boundFixture();
		fixture.hooks.verifyReads = true;
		const entered = Promise.withResolvers<undefined>();
		const gate = Promise.withResolvers<undefined>();
		fixture.hooks.fence = async ({ plan }) => {
			if (plan.participants[0]?.subject.id === alice.id) {
				entered.resolve(undefined);
				await gate.promise;
			}
		};
		const first = fixture.tenant(alice).permissions({ resource: doc1 });
		await entered.promise;
		const second = await fixture.tenant(owner).permissions({ resource: doc1 });
		gate.resolve(undefined);
		expect(second.ok).toBe(true);
		expect((await first).ok).toBe(true);
		const tx = {};
		const pending = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		fixture.hooks.fence = () => {
			pending.resolve(undefined);
			return resume.promise;
		};
		fixture.hooks.begin = () => fixture.handle.verify(tx, "read");
		const held = rejected(fixture.tenant(alice).permissions({ resource: doc1 }));
		await pending.promise;
		const overlap = await rejected(fixture.tenant(owner).permissions({ resource: doc1 }));
		resume.resolve(undefined);
		expect(code(overlap)).toBe("CONCURRENT_VERIFICATION");
		expect(await held).toBe(overlap);
		expect(fixture.handle.poisoned(tx)?.error).toBe(overlap);
	});

	test("a retained frame cannot assert a later verification of the same transaction and phase", async () => {
		const fixture = boundFixture();
		const tx = {};
		await fixture.probe(async () => {
			await fixture.handle.verify(tx, "read");
			const earlier = fixture.calls[0] as FenceCall;
			fixture.hooks.fence = ({ invocation, phase, frame }) => {
				expect(frame).not.toBe(earlier.frame);
				fixture.attached.assertCurrent(tx, invocation, phase, earlier.frame);
			};
			expect(code(await rejected(fixture.handle.verify(tx, "read")))).toBe("STALE_FRAME");
		});
	});

	test("a write covers the complete sealed vector until poison or retry", async () => {
		const f = boundFixture();
		const tx = {};
		const target = { adapter: f.adapter, scopedTransaction: tx };
		const actor = { role: "actor", subject: alice, positive: true } as const;
		const plan = {
			operation: "permissions",
			tenantId,
			participants: [actor, { role: "target", subject: bob, positive: true }],
		} as const;
		await f.probe(async () => {
			sealBoundPlan(plan);
			for (const participants of [[actor], [...plan.participants].reverse()]) {
				const other = {};
				const failure = await rejected(f.handle.verify(other, "write", { ...plan, participants }));
				expect(code(failure)).toBe("EVIDENCE_MISSING");
				expect(f.handle.poisoned(other)?.error).toBe(failure);
				expect(boundSubsetVerified([alice], target)).toBe(false);
			}
			await f.handle.verify(tx, "write");
			expect(boundSubsetVerified([bob], target)).toBe(true);
			beginBoundAttempt();
			sealBoundPlan(plan);
			expect(boundSubsetVerified([bob], target)).toBe(false);
			await f.handle.verify(tx, "write");
			const bad = await rejected(
				f.handle.verify(tx, "read", { ...plan, participants: [{ ...actor, tenantId: "other" }] }),
			);
			expect(code(bad)).toBe("EVIDENCE_MISSING");
			expect(f.handle.poisoned(tx)?.error).toBe(bad);
			expect(thrown(() => boundSubsetVerified([alice], target))).toBe(bad);
			expect(await rejected(f.handle.verify(tx, "write"))).toBe(bad);
		});
	});

	test("only the current write attestation passes, and only outside a pending frame", async () => {
		const f = boundFixture();
		const first = { adapter: f.adapter, scopedTransaction: {} };
		const second = { adapter: f.adapter, scopedTransaction: {} };
		await f.probe(async () => {
			sealBoundPlan({
				operation: "permissions",
				participants: [{ role: "actor", subject: alice, positive: true }],
			});
			await f.handle.verify(first.scopedTransaction, "write");
			expect(boundSubsetVerified([alice], first)).toBe(true);
			await f.handle.verify(second.scopedTransaction, "write");
			expect(boundSubsetVerified([alice], first)).toBe(false);
			expect(boundSubsetVerified([alice], second)).toBe(true);
			f.hooks.fence = () => {
				expect(boundSubsetVerified([alice], second)).toBe(false);
			};
			await f.handle.verify(first.scopedTransaction, "read");
			expect(boundSubsetVerified([alice], second)).toBe(true);
		});
	});

	const sameOwnerPlan = {
		operation: "transferOwnership",
		participants: [
			{ role: "formerOwner", subject: alice, positive: true },
			{ role: "destination", subject: alice, positive: true },
		],
	} as const;

	test("a replay expires at the attempt boundary even when the transaction is reused", async () => {
		const f = boundFixture();
		const tx = {};
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			await f.handle.verify(tx, "replay");
			requireBoundProof(f.adapter, ["replay"]);
			await f.handle.verify(tx, "write");
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write"])))).toBe("EVIDENCE_MISSING");
			beginBoundAttempt();
			sealBoundPlan(sameOwnerPlan);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"])))).toBe("EVIDENCE_MISSING");
			await f.handle.verify(tx, "write");
			requireBoundProof(f.adapter, ["write"]);
			bridge.confirmSameOwnerNoop(f.adapter, tx);
			requireBoundProof(f.adapter, ["noop"]);
		});
	});

	test("a new invocation can reuse a transaction after the replay invocation exits", async () => {
		const f = boundFixture();
		const tx = {};
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			await f.handle.verify(tx, "replay");
			requireBoundProof(f.adapter, ["replay"]);
		});
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"])))).toBe("EVIDENCE_MISSING");
			await f.handle.verify(tx, "write");
			bridge.confirmSameOwnerNoop(f.adapter, tx);
			requireBoundProof(f.adapter, ["noop"]);
		});
	});

	test("only the latest replay blocks another invocation's same-owner write", async () => {
		const f = boundFixture();
		const first = {};
		const second = {};
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			await f.handle.verify(first, "replay");
			await f.handle.verify(second, "replay");
			await f.probe(async () => {
				sealBoundPlan(sameOwnerPlan);
				await f.handle.verify(second, "write");
				expect(code(thrown(() => bridge.confirmSameOwnerNoop(f.adapter, second)))).toBe(
					"EVIDENCE_MISSING",
				);
				await f.handle.verify(first, "write");
				bridge.confirmSameOwnerNoop(f.adapter, first);
				requireBoundProof(f.adapter, ["noop"]);
			});
			requireBoundProof(f.adapter, ["replay"]);
			f.attached.poison(second, new Error("discard latest replay"));
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"])))).toBe("EVIDENCE_MISSING");
		});
	});

	test("an exiting invocation cannot erase a newer proof on the same transaction", async () => {
		const f = boundFixture();
		const runtime = getStaticTransactionRuntime(f.sharing);
		if (!runtime) throw new Error("expected runtime");
		const run = (call: () => Promise<void>) =>
			runBound(runtime.access, "execute", { tenantId, actor: alice }, call);
		for (const phase of ["replay", "write"] as const) {
			const tx = {};
			const ready = Promise.withResolvers<undefined>();
			const release = Promise.withResolvers<undefined>();
			const earlier = run(async () => {
				sealBoundPlan(sameOwnerPlan);
				await f.handle.verify(tx, phase);
				if (phase === "write") bridge.confirmSameOwnerNoop(f.adapter, tx);
				ready.resolve(undefined);
				await release.promise;
			});
			await ready.promise;
			await run(async () => {
				sealBoundPlan(sameOwnerPlan);
				await f.handle.verify(tx, phase);
				if (phase === "write") bridge.confirmSameOwnerNoop(f.adapter, tx);
				release.resolve(undefined);
				await earlier;
				requireBoundProof(f.adapter, [phase === "write" ? "noop" : "replay"]);
			});
		}
	});

	test("a superseding write drops the prior no-op and cannot fall back to the old write", async () => {
		const f = boundFixture();
		const first = {};
		const second = {};
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			await f.handle.verify(first, "write");
			bridge.confirmSameOwnerNoop(f.adapter, first);
			requireBoundProof(f.adapter, ["noop"]);
			await f.handle.verify(second, "write");
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write"])))).toBe("EVIDENCE_MISSING");
			expect(code(thrown(() => requireBoundProof(f.adapter, ["noop"])))).toBe("EVIDENCE_MISSING");
			expect(code(thrown(() => bridge.confirmSameOwnerNoop(f.adapter, first)))).toBe(
				"EVIDENCE_MISSING",
			);
			f.attached.poison(second, new Error("discard latest write"));
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write", "noop"])))).toBe(
				"EVIDENCE_MISSING",
			);
			await f.handle.verify(first, "write");
			bridge.confirmSameOwnerNoop(f.adapter, first);
			requireBoundProof(f.adapter, ["noop"]);
		});
	});

	test("clearing write, no-op and replay evidence permits a fresh same-owner pass", async () => {
		const f = boundFixture();
		const tx = {};
		await f.probe(async () => {
			sealBoundPlan(sameOwnerPlan);
			await f.handle.verify(tx, "write");
			requireBoundProof(f.adapter, ["write"]);
			bridge.confirmSameOwnerNoop(f.adapter, tx);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write"])))).toBe("EVIDENCE_MISSING");
			requireBoundProof(f.adapter, ["noop"]);
			clearBoundProof(f.adapter);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write", "noop"])))).toBe(
				"EVIDENCE_MISSING",
			);
			await f.handle.verify(tx, "replay");
			requireBoundProof(f.adapter, ["replay"]);
			clearBoundProof(f.adapter);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"])))).toBe("EVIDENCE_MISSING");
			await f.handle.verify(tx, "write");
			requireBoundProof(f.adapter, ["write"]);
			bridge.confirmSameOwnerNoop(f.adapter, tx);
			requireBoundProof(f.adapter, ["noop"]);
		});
	});

	test("an attempt boundary invalidates a verification still awaiting its fence", async () => {
		const f = boundFixture();
		f.hooks.fence = () => beginBoundAttempt();
		expect(code(await f.probe(() => rejected(f.handle.verify({}, "write"))))).toBe("STALE_FRAME");
	});

	test("the SQL fence checks the destination, skips repeat locks and retains the other fences", async () => {
		const f = boundFixture();
		const tx = {};
		const calls: string[] = [];
		const unbound: SharingMutationFences = {
			groupSubjectTypes: new Set(),
			lockEligibleSubjects: async () => {
				calls.push("lock");
				return true;
			},
			beforeFacts: async () => {
				calls.push("before");
			},
			revalidateAuthorizationFacts: async () => {
				calls.push("facts");
				return true;
			},
			isGraphFact: () => false,
			warnMissingFactFence: () => {},
			lockInvitationRecipient: async () => {
				calls.push("recipient");
				return true;
			},
		};
		const fences = { ...unbound, boundWrite: { adapter: f.adapter, scopedTransaction: tx } };
		const request = {
			mutation: { kind: "transferOwnership", to: bob },
			requiredEligibleSubjects: [alice],
			requiredAuthorizationFacts: [{}],
		} as never;
		await f.probe(async () => {
			const actor = { role: "actor", subject: alice, positive: true } as const;
			sealBoundPlan({ operation: "permissions", participants: [actor] });
			expect(code(await rejected(fenceSharingMutation(request, fences)))).toBe("EVIDENCE_MISSING");
			await f.handle.verify(tx, "write");
			expect(code(await rejected(fenceSharingMutation(request, fences)))).toBe("EVIDENCE_MISSING");
			expect(calls).toEqual([]);
			sealBoundPlan({
				operation: "permissions",
				participants: [actor, { role: "destination", subject: bob, positive: true }],
			});
			await f.handle.verify(tx, "write");
			expect(code(await rejected(fenceSharingMutation(request, unbound)))).toBe("EVIDENCE_MISSING");
			const other = { ...fences, boundWrite: { adapter: f.adapter, scopedTransaction: {} } };
			expect(code(await rejected(fenceSharingMutation(request, other)))).toBe("EVIDENCE_MISSING");
			expect(calls).toEqual([]);
			expect(
				await fenceSharingMutation(request, { ...fences, groupSubjectTypes: new Set(["user"]) }),
			).toMatchObject({ reason: "group_owner" });
			expect(await fenceSharingMutation(request, fences)).toBeUndefined();
			clearBoundProof(f.adapter);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["write"])))).toBe("EVIDENCE_MISSING");
			expect(boundSubsetVerified([alice, bob], fences.boundWrite)).toBe(false);
			expect(code(await rejected(fenceSharingMutation(request, fences)))).toBe("EVIDENCE_MISSING");
			const consume = {
				mutation: {
					kind: "consumeInvitation",
					recipient: { type: "email", email: "a@example.org" },
					subject: alice,
				},
				requiredEligibleSubjects: [alice],
				requiredAuthorizationFacts: [{}],
			} as never;
			expect(code(await rejected(fenceSharingMutation(consume, fences)))).toBe("EVIDENCE_MISSING");
			expect(calls).toEqual(["before", "facts"]);
			await f.handle.verify(tx, "write");
			expect(await fenceSharingMutation(request, fences)).toBeUndefined();
			expect(calls).toEqual(["before", "facts", "before", "facts"]);
			const poison = new Error("first fence failure");
			f.attached.poison(tx, poison);
			expect(await rejected(fenceSharingMutation(request, fences))).toBe(poison);
		});
		await fenceSharingMutation(request, fences);
		expect(calls).toEqual(["before", "facts", "before", "facts", "lock", "before", "facts"]);
	});

	test("participant and invitation pins survive retries and allow additional roles", async () => {
		for (const change of ["subject", "positive", "invitationId"]) {
			const f = boundFixture();
			await f.probe(async () => {
				const actor = { role: "actor", subject: alice, positive: true } as const;
				const previous = { role: "formerOwner", subject: owner, positive: true } as const;
				const plan = {
					operation: "permissions",
					tenantId,
					participants: [actor, previous],
					invitationId: "one",
				};
				sealBoundPlan({ operation: "permissions", participants: [actor] });
				sealBoundPlan(plan);
				beginBoundAttempt();
				sealBoundPlan({ operation: "permissions", participants: [actor] });
				const error = await rejected(
					f.handle.verify({}, "read", {
						...plan,
						invitationId: change === "invitationId" ? "two" : "one",
						participants: [
							actor,
							{
								...previous,
								subject: change === "subject" ? bob : owner,
								positive: change !== "positive",
							},
						],
					}),
				);
				expect(code(error)).toBe("PIN_MISMATCH");
				expect(thrown(beginBoundAttempt)).toBe(error);
			});
		}
	});

	test("nested organization calls see no ambient invocation and the outer context is restored", async () => {
		const f = boundFixture();
		const ordinary = boundFixture({ attach: false });
		ordinary.adapter.readAccess = async (input) => {
			expect(boundInvocationActive()).toBe(false);
			return ordinary.memory.readAccess(input);
		};
		await f.probe(async (invocation) => {
			expect((await ordinary.tenant(alice).permissions({ resource: doc1 })).ok).toBe(true);
			expect(f.handle.invocation()).toBe(invocation);
		});
	});
});

describe("controlled lifecycle and direct dispatch", () => {
	test("lifecycle validates before dispatch and carries frozen parties until finally", async () => {
		const f = boundFixture();
		const requests: MembershipDispatchRequest[] = [];
		f.hooks.begin = (_, request) => requests.push(request);
		const base = { tenantId, actor: alice, owner, required: [bob], resource: doc1 };
		const run = async (invocation: MembershipInvocation) => {
			expect(f.handle.invocation()).toBe(invocation);
			await f.handle.verify({}, "lifecycle");
			expect(f.calls.at(-1)?.plan.participants).toEqual(boundLifecycleParticipants(base));
			expect(
				code(await rejected(f.handle.runLifecycle({ ...base, operation: "delete" }, run))),
			).toBe("UNSUPPORTED_ROUTE");
			return 42;
		};
		for (const operation of ["initialize", "delete", "move"] as const) {
			const request =
				operation === "move"
					? { ...base, operation, destinationTenantId: tenantId }
					: { ...base, operation };
			expect(await f.handle.runLifecycle(request, run)).toBe(42);
			expect(f.handle.invocation()).toBeUndefined();
			const metadata = requests.at(-1);
			expect(metadata).toMatchObject({
				kind: "lifecycle",
				operation,
				actor: alice,
				tenantId,
				resource: doc1,
				lifecycle: { owner, required: [bob] },
			});
			expect(Object.isFrozen(metadata?.lifecycle?.required)).toBe(true);
			expect(Object.isFrozen(metadata?.participants?.[0]?.subject)).toBe(true);
		}
		const cross = await rejected(
			f.handle.runLifecycle({ ...base, operation: "move", destinationTenantId: "other" }, run),
		);
		expect(code(cross)).toBe("UNSUPPORTED_ROUTE");
		expect((cross as Error).message).toContain("crossTenantMove");
		for (const invalid of [
			{ owner: {} },
			{ actor: null },
			{ resource: { type: "", id: "x" } },
			{ required: [null] },
			{ tenantId: "" },
			{ operation: "other" },
			{ required: Array.from({ length: 65 }, (_, i) => ({ type: "user", id: String(i) })) },
		])
			expect(
				await rejected(
					f.handle.runLifecycle({ ...base, operation: "initialize", ...invalid } as never, run),
				),
			).toBeInstanceOf(MembershipBridgeError);
		expect(requests).toHaveLength(3);
		const unattached = bridge.registerAdapter({}, registration());
		expect(
			code(await rejected(unattached.runLifecycle({ ...base, operation: "delete" }, run))),
		).toBe("NOT_ATTACHED");
	});

	test("commands and point reads capture their inputs before dispatch", async () => {
		const f = boundFixture({ inspect: true });
		const requests: MembershipDispatchRequest[] = [];
		f.hooks.begin = (_, request) => requests.push(request);
		const tenant = f.tenant(owner);
		const command = {
			kind: "grantRole" as const,
			resource: { ...doc1 },
			subject: { type: "user", id: "bob" },
			role: "viewer" as const,
			idempotencyKey: "original",
		};
		const pending = tenant.execute(command);
		command.subject.id = "other";
		expect((await pending).ok).toBe(true);
		expect(f.calls.at(-1)?.plan.participants[1]?.subject).toEqual(bob);
		expect(requests[0]).toMatchObject({
			kind: "direct",
			operation: "execute",
			resource: doc1,
			commandKind: "grantRole",
		});
		expect(Object.isFrozen(requests[0]?.participants)).toBe(true);
		const point = { resource: { type: "document" as const, id: "doc-1" }, action: "read" as const };
		const auth = tenant.authorize(point);
		const access = tenant.describeAccess(point);
		const permissions = tenant.permissions(point);
		const explain = tenant.explain(point);
		point.resource.id = "other";
		expect((await auth).allowed).toBe(true);
		expect((await access).ok).toBe(true);
		expect((await permissions).ok).toBe(true);
		expect((await explain).code).toBe("EXPLAINED");
		const before = requests.length;
		await tenant.authorize({} as never);
		await tenant.permissions({} as never);
		await tenant.describeAccess({} as never);
		await tenant.explain({} as never);
		await tenant.execute({} as never);
		await previewOf(tenant)({} as never);
		await tenant.lookupExecution?.({} as never);
		expect(requests).toHaveLength(before);
	});

	test("only hooks branded by this runtime's kit may dispatch", async () => {
		const f = boundFixture();
		const port = mutationTransactionPort(f.tenant(owner));
		if (!port) throw new Error("missing transaction port");
		const command = {
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
			idempotencyKey: "hooks",
		} as const;
		const hooks = {
			deadline: { remainingMs: () => 1000 },
			async enter() {},
			async beforeCommit() {},
		};
		let begins = 0;
		f.hooks.begin = (_, request) => {
			expect(request.idempotencyKey).toBe(command.idempotencyKey);
			begins++;
		};
		expect(code(await rejected(port.execute(command, hooks)))).toBe("UNSUPPORTED_ROUTE");
		bridge.authorizeBoundHooks(bridge.createKitToken(), hooks);
		expect(code(await rejected(port.execute(command, hooks)))).toBe("UNSUPPORTED_ROUTE");
		expect(begins).toBe(0);
		const own = { ...hooks };
		bridge.authorizeBoundHooks(f.kitToken, own);
		expect(code(thrown(() => bridge.authorizeBoundHooks(f.kitToken, {})))).toBe("INVALID_OPTIONS");
		await port.execute(command, own);
		expect(begins).toBe(1);
	});

	test("graph and delegated adapters and late graph snapshots are refused", async () => {
		for (const routes of [
			{ delegation: {} },
			{ groupGraph: {} },
			{ capabilities: ["delegated"] },
			{ capabilities: { groupGraph: true } },
		])
			expect(code(thrown(() => boundFixture({ routes })))).toBe("INVALID_OPTIONS");
		for (const qualified of [true, false]) {
			const f = boundFixture();
			f.adapter.readAccess = async (input) => {
				const state = await f.memory.readAccess(input);
				if (state) {
					if (qualified) attachGraphSnapshotDecision(state, {} as never);
					else markUnqualifiedGraphSnapshot(state);
				}
				return state;
			};
			expect(code(await rejected(f.tenant(owner).permissions({ resource: doc1 })))).toBe(
				"UNSUPPORTED_ROUTE",
			);
		}
	});
});

describe("bound invitation witnesses and receipt evidence", () => {
	const issue = async (f: ReturnType<typeof boundFixture>) => {
		const issued = await f.tenant(owner).execute({
			kind: "issueInvitation",
			resource: doc1,
			recipient: { type: "subject", subject: bob },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "invitation",
		});
		if (!issued.ok || !issued.invitation) throw new Error(issued.code);
		return issued.invitation;
	};
	test("a revocation preserves the invitation ID and both stored witnesses at preview and write", async () => {
		const f = boundFixture();
		const { id } = await issue(f);
		f.hooks.verifyReads = true;
		const revoke = {
			kind: "revokeInvitation",
			resource: doc1,
			invitationId: id,
			idempotencyKey: "revoke",
		} as const;
		const parties = [
			{ role: "actor", subject: owner, positive: true },
			{ role: "issuer", subject: owner, positive: false },
			{ role: "recipient", subject: bob, positive: false },
		];
		const facts = f.adapter.readCommandPreviewFacts;
		if (!facts) throw new Error("expected preview facts");
		f.adapter.readCommandPreviewFacts = async (input) => {
			await f.handle.verify({}, "read");
			expect(f.calls.at(-1)?.plan).toMatchObject({
				operation: "previewCommand",
				invitationId: id,
				participants: parties,
			});
			return facts(input);
		};
		expect((await previewOf(f.tenant(owner))(revoke)).ok).toBe(true);
		expect(f.calls.find((call) => call.phase === "read")?.plan.invitationId).toBe(id);
		expect((await f.tenant(owner).execute(revoke)).ok).toBe(true);
		expect(f.calls.at(-1)?.plan).toMatchObject({
			operation: "revokeInvitation",
			invitationId: id,
			participants: parties,
		});
	});

	test("the closing transfer gate verifies the former owner", async () => {
		const f = boundFixture();
		f.hooks.verifyReads = true;
		expect(
			(await previewOf(f.tenant(owner))({ kind: "transferOwnership", resource: doc1, to: bob })).ok,
		).toBe(true);
		expect(f.calls.at(-1)?.plan.participants).toContainEqual({
			role: "formerOwner",
			subject: owner,
			positive: true,
		});
	});

	test("first acceptance and replay retain the creator with the appropriate polarity", async () => {
		const f = boundFixture();
		const { token, id } = await issue(f);
		const accept = {
			kind: "acceptInvitation",
			resource: doc1,
			token,
			idempotencyKey: "accept",
		} as const;
		for (const positive of [true, false]) {
			expect((await f.tenant(bob).execute(accept)).code).toBe(
				positive ? "APPLIED" : "ALREADY_APPLIED",
			);
			const plan = f.calls.at(-1)?.plan;
			expect(plan?.invitationId).toBe(id);
			expect(plan?.participants).toContainEqual({ role: "creator", subject: owner, positive });
		}
	});

	test("an email invitation cannot be looked up, previewed for revocation, or revoked", async () => {
		const f = boundFixture();
		const tenant = f.tenant(owner);
		let begins = 0;
		f.hooks.begin = () => begins++;
		const lookup = tenant.lookupExecution;
		if (!lookup) throw new Error("expected lookup");
		expect(
			code(
				await rejected(
					lookup({
						kind: "issueInvitation",
						resource: doc1,
						recipient: { type: "email", email: "a@example.com" },
						role: "viewer",
						expiresAt: new Date(Date.now() + 3600000),
						idempotencyKey: "email",
					}),
				),
			),
		).toBe("UNSUPPORTED_ROUTE");
		expect(begins).toBe(0);
		const { id } = await issue(f);
		const read = f.adapter.readInvitation;
		f.adapter.readInvitation = async (input) => {
			const row = await read(input);
			return row && { ...row, recipient: { type: "email", email: "a@example.com" } };
		};
		const revoke = {
			kind: "revokeInvitation",
			resource: doc1,
			invitationId: id,
			idempotencyKey: "revoke",
		} as const;
		expect(code(await rejected(previewOf(tenant)(revoke)))).toBe("UNSUPPORTED_ROUTE");
		expect(code(await rejected(tenant.execute(revoke)))).toBe("UNSUPPORTED_ROUTE");
	});

	test("a committed answer needs fresh evidence during this exact probe", async () => {
		const f = boundFixture();
		const tenant = f.tenant(owner);
		const command = {
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
			idempotencyKey: "receipt",
		} as const;
		expect((await tenant.execute(command)).code).toBe("APPLIED");
		f.hooks.skipReplayProof = true;
		f.hooks.skipWriteProof = true;
		f.hooks.begin = () => f.handle.verify({}, "replay");
		const lookup = tenant.lookupExecution;
		if (!lookup) throw new Error("expected lookup");
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
		expect(code(await rejected(tenant.execute(command)))).toBe("EVIDENCE_MISSING");
		const read = f.adapter.lookupMutationIdempotency;
		if (!read) throw new Error("expected lookup port");
		f.adapter.lookupMutationIdempotency = async (input) => {
			const tx = {};
			await f.handle.verify(tx, "replay");
			f.attached.poison(tx, new Error("discard"));
			return read(input);
		};
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
	});

	test("a former owner's early replay requires a fresh replay pass", async () => {
		const f = boundFixture();
		const command = {
			kind: "transferOwnership",
			resource: doc1,
			to: bob,
			idempotencyKey: "transfer",
		} as const;
		expect((await f.tenant(owner).execute(command)).code).toBe("APPLIED");
		expect((await f.tenant(owner).execute(command)).code).toBe("ALREADY_APPLIED");
		f.hooks.skipReplayProof = true;
		expect(code(await rejected(f.tenant(owner).execute(command)))).toBe("EVIDENCE_MISSING");
	});
});

describe("exact mutation evidence", () => {
	const grant = {
		kind: "grantRole",
		resource: doc1,
		subject: bob,
		role: "viewer",
		idempotencyKey: "grant",
	} as const;
	const replay = { status: "already_applied", sharingRevision: "1" } as const;
	const issue = () =>
		({
			kind: "issueInvitation",
			resource: doc1,
			recipient: { type: "subject", subject: bob },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "issue",
		}) as const;

	test("a bound adapter cannot return an enrolled result without running the planner", async () => {
		const f = boundFixture();
		let reads = 0;
		registerHierarchyMutationEntry(f.adapter, {
			async mutate() {
				return {
					kind: "enrolled",
					get result() {
						reads++;
						return { ok: true, code: "APPLIED", sharingRevision: "999" } as const;
					},
				};
			},
		});
		const error = await rejected(f.tenant(owner).execute(grant));
		expect(code(error)).toBe("UNSUPPORTED_ROUTE");
		expect((error as Error).message).toBe("membership bridge: enrolled");
		expect(reads).toBe(0);
	});

	for (const order of ["replay first", "write first", "completion", "already applied"]) {
		test(`a committed replay excludes a fresh grant (${order})`, async () => {
			const f = boundFixture();
			f.adapter.applyMutation = async () => {
				const tx = {};
				const plan = {
					tenantId,
					operation: grant.kind,
					participants: [
						{ role: "actor", subject: owner, positive: true },
						{ role: "target", subject: bob, positive: true },
					],
				} as const;
				if (order !== "replay first") await f.handle.verify(tx, "write");
				await f.handle.verify(tx, "replay", { ...plan, resultingSharingRevision: "2" });
				if (order === "replay first") await f.handle.verify(tx, "write");
				if (order === "completion")
					await f.handle.verify(tx, "completion", { ...plan, resultingSharingRevision: "3" });
				return order === "already applied"
					? { status: "already_applied", sharingRevision: "2" }
					: { status: "applied", sharingRevision: order === "completion" ? "3" : "999" };
			};
			const result = f.tenant(owner).execute(grant);
			if (order === "already applied")
				expect(await result).toEqual({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "2" });
			else {
				const error = await rejected(result);
				expect(code(error)).toBe("EVIDENCE_MISSING");
				if (order === "completion")
					expect((error as Error).message).toBe("membership bridge: conflicting completion");
			}
		});
	}

	test("a committed invitation replay cannot publish the candidate token", async () => {
		const f = boundFixture();
		f.adapter.applyMutation = async () => {
			const tx = {};
			await f.handle.verify(tx, "write");
			const plan = f.calls.at(-1)?.plan;
			if (!plan) throw new Error("expected a sealed write");
			expect(plan.invitationId).toBe("cand-1");
			await f.handle.verify(tx, "replay", {
				...plan,
				invitationId: "committed-original",
				resultingSharingRevision: "2",
			});
			return { status: "applied", sharingRevision: "999" };
		};
		expect(code(await rejected(f.tenant(owner).execute(issue())))).toBe("EVIDENCE_MISSING");
	});

	test("an invitation probe miss still permits a fresh write and completion", async () => {
		const f = boundFixture();
		f.adapter.applyMutation = async () => {
			const tx = {};
			await f.handle.verify(tx, "replay");
			await f.handle.verify(tx, "write");
			const plan = f.calls.at(-1)?.plan;
			if (!plan) throw new Error("expected a sealed write");
			await f.handle.verify(tx, "completion", { ...plan, resultingSharingRevision: "2" });
			return { status: "applied", sharingRevision: "2" };
		};
		expect(await f.tenant(owner).execute(issue())).toMatchObject({
			ok: true,
			code: "APPLIED",
			sharingRevision: "2",
			invitation: { id: "cand-1" },
		});
	});

	function lookupWithReplay(actor: ResourceRef, plan: MembershipPlan) {
		const f = boundFixture();
		const lookup = f.tenant(actor).lookupExecution;
		if (!lookup) throw new Error("expected lookup");
		f.adapter.lookupMutationIdempotency = async () => {
			await f.handle.verify({}, "replay", plan);
			return replay;
		};
		return lookup;
	}

	test("a grant lookup requires the grant operation even for identical participants", async () => {
		const check = (operation: string) =>
			lookupWithReplay(owner, {
				operation,
				tenantId,
				participants: [
					{ role: "actor", subject: owner, positive: true },
					{ role: "target", subject: bob, positive: true },
				],
			})(grant);
		for (const operation of ["changeRole", "lookupExecution"])
			expect(code(await rejected(check(operation)))).toBe("EVIDENCE_MISSING");
		expect(await check("grantRole")).toMatchObject({ status: "committed" });
	});

	test("a leave lookup requires the leave operation and the inactive removed member", async () => {
		const command = { kind: "leave", resource: doc1, idempotencyKey: "leave" } as const;
		const actor = { role: "actor", subject: alice, positive: true } as const;
		const removed = { role: "removedMember", subject: alice, positive: false } as const;
		const sameOwner = { role: "destination", subject: alice, positive: true } as const;
		const check = (operation: string, participants: MembershipPlan["participants"]) =>
			lookupWithReplay(alice, { operation, tenantId, participants })(command);
		for (const parties of [
			[actor, sameOwner],
			[actor, sameOwner, removed],
		])
			expect(code(await rejected(check("transferOwnership", parties)))).toBe("EVIDENCE_MISSING");
		expect(code(await rejected(check("leave", [actor])))).toBe("EVIDENCE_MISSING");
		expect(await check("leave", [actor, removed])).toMatchObject({ status: "committed" });
	});

	test("a transfer lookup accepts the former owner alongside the actor and destination", async () => {
		const lookup = lookupWithReplay(owner, {
			operation: "transferOwnership",
			tenantId,
			participants: [
				{ role: "actor", subject: owner, positive: true },
				{ role: "formerOwner", subject: owner, positive: true },
				{ role: "destination", subject: bob, positive: true },
			],
		});
		const command = {
			kind: "transferOwnership",
			resource: doc1,
			to: bob,
			idempotencyKey: "transfer",
		} as const;
		expect(await lookup(command)).toMatchObject({ status: "committed" });
	});

	test("an issue lookup needs an explicit receipt ID only when the probe hits", async () => {
		const f = boundFixture();
		const tenant = f.tenant(owner);
		const lookup = tenant.lookupExecution;
		if (!lookup) throw new Error("expected lookup");
		const command = issue();
		const issued = await tenant.execute(command);
		if (!issued.ok || !issued.invitation) throw new Error(issued.code);
		const { id } = issued.invitation;
		f.hooks.begin = (_, request) => {
			expect(request.operation).toBe("lookupExecution");
			expect(request.commandKind).toBe("issueInvitation");
		};
		// The default adapter verifies the sealed plan without an explicit receipt.
		expect(await lookup({ ...command, idempotencyKey: "unused" })).toEqual({ status: "not_found" });
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
		const plan = f.calls.at(-1)?.plan;
		if (!plan) throw new Error("expected lookup plan");
		expect(plan).toEqual({
			operation: "issueInvitation",
			resource: doc1,
			idempotencyKey: "issue",
			idempotencyFingerprint: expect.any(String),
			tenantId,
			participants: [
				{ role: "actor", subject: owner, positive: true },
				{ role: "recipient", subject: bob, positive: true },
			],
		});
		const read = f.adapter.lookupMutationIdempotency;
		if (!read) throw new Error("expected lookup port");
		f.hooks.skipReplayProof = true;
		let receipt: MembershipPlan = plan;
		let rebind = false;
		f.adapter.lookupMutationIdempotency = async (input) => {
			await f.handle.verify({}, "replay", receipt);
			if (rebind) await f.handle.verify({}, "replay", { ...receipt, invitationId: "other" });
			return read(input);
		};
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
		receipt = { ...plan, operation: "lookupExecution", invitationId: id };
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
		receipt = { ...plan, invitationId: id };
		expect(await lookup(command)).toEqual({
			status: "committed",
			result: { ok: true, code: "ALREADY_APPLIED", sharingRevision: issued.sharingRevision },
		});
		rebind = true;
		expect(code(await rejected(lookup(command)))).toBe("EVIDENCE_MISSING");
	});

	test("the issue receipt requirement survives a new attempt without command metadata", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			const plan = {
				operation: "lookupExecution",
				tenantId,
				participants: [{ role: "actor", subject: alice, positive: true }],
			} as const;
			sealBoundPlan(plan);
			await f.handle.verify({}, "replay", plan);
			sealBoundPlan(plan, { requireReceiptInvitation: true });
			const proof = () => requireBoundProof(f.adapter, ["replay"]);
			expect(code(thrown(proof))).toBe("EVIDENCE_MISSING");
			beginBoundAttempt();
			sealBoundPlan({ ...plan, invitationId: "candidate" });
			await f.handle.verify({}, "replay");
			expect(code(thrown(proof))).toBe("EVIDENCE_MISSING");
			await f.handle.verify({}, "replay", { ...plan, invitationId: "stored" });
			proof();
		});
	});

	test("grant lookups need no invitation ID and revocation lookups retain the command ID", async () => {
		const f = boundFixture();
		const lookup = f.tenant(owner).lookupExecution;
		if (!lookup) throw new Error("expected lookup");
		const revoke = {
			kind: "revokeInvitation",
			resource: doc1,
			idempotencyKey: "revoke",
			invitationId: "original",
		} as const;
		f.adapter.lookupMutationIdempotency = async () => {
			await f.handle.verify({}, "replay");
			return replay;
		};
		expect(await lookup(grant)).toMatchObject({ status: "committed" });
		expect(f.calls.at(-1)?.plan.invitationId).toBeUndefined();
		expect(await lookup(revoke)).toMatchObject({ status: "committed" });
		const plan = f.calls.at(-1)?.plan;
		if (!plan) throw new Error("expected revocation plan");
		expect(plan.invitationId).toBe(revoke.invitationId);
		f.adapter.lookupMutationIdempotency = async () => {
			await f.handle.verify({}, "replay", { ...plan, invitationId: "other" });
			return replay;
		};
		expect(code(await rejected(lookup(revoke)))).toBe("PIN_MISMATCH");
	});

	test("execute propagates missing mutation fence evidence after the adapter clears its proof", async () => {
		const f = boundFixture();
		f.adapter.applyMutation = async (input) => {
			const tx = {};
			await f.handle.verify(tx, "write");
			clearBoundProof(f.adapter);
			const refused = await fenceSharingMutation(input, {
				boundWrite: { adapter: f.adapter, scopedTransaction: tx },
			} as SharingMutationFences);
			if (!refused || refused === "conflict") throw new Error("expected fence refusal");
			return refused;
		};
		const error = await rejected(f.tenant(owner).execute(grant));
		expect(code(error)).toBe("EVIDENCE_MISSING");
		expect(error).toMatchObject({ message: "membership bridge: mutation fence" });
	});

	test("an actor-only pass cannot cover a recipient or a removed-member witness", async () => {
		for (const command of [
			issue(),
			{ kind: "revokeMember", resource: doc1, subject: alice, idempotencyKey: "remove" } as const,
		]) {
			const f = boundFixture();
			f.adapter.applyMutation = async (input) => {
				const tx = {};
				await f.handle.verify(tx, "write", {
					operation: command.kind,
					tenantId,
					participants: [{ role: "actor", subject: owner, positive: true }],
					...(input.mutation.kind === "issueInvitation"
						? { invitationId: input.mutation.invitation.id }
						: {}),
				});
				const error = await rejected(
					fenceSharingMutation(input, {
						boundWrite: { adapter: f.adapter, scopedTransaction: tx },
					} as SharingMutationFences),
				);
				expect(code(error)).toBe("EVIDENCE_MISSING");
				return { status: "applied", sharingRevision: "1" };
			};
			expect(code(await rejected(f.tenant(owner).execute(command)))).toBe("EVIDENCE_MISSING");
		}
		const f = boundFixture();
		f.adapter.applyMutation = async () => ({ status: "applied", sharingRevision: "1" });
		expect(code(await rejected(f.tenant(owner).execute(grant)))).toBe("EVIDENCE_MISSING");
	});

	test("stored grants require replay evidence from the returning call, including after conflict", async () => {
		for (const conflict of [false, true]) {
			const f = boundFixture();
			f.adapter.applyMutation = async () => {
				await f.handle.verify({}, conflict ? "replay" : "write");
				return conflict ? { status: "conflict" } : replay;
			};
			f.adapter.readMutationIdempotency = async () => replay;
			expect(code(await rejected(f.tenant(owner).execute(grant)))).toBe("EVIDENCE_MISSING");
			const verified = async () => {
				await f.handle.verify({}, "replay");
				return replay;
			};
			if (conflict) f.adapter.readMutationIdempotency = verified;
			else f.adapter.applyMutation = verified;
			expect((await f.tenant(owner).execute(grant)).code).toBe("ALREADY_APPLIED");
		}
	});

	test("custom replay ports cannot borrow a proof from apply or a prior revision check", async () => {
		const f = boundFixture();
		const runtime = getStaticTransactionRuntime(f.sharing);
		const configuration = runtime?.access.resources.document;
		if (!runtime || !configuration) throw new Error("expected runtime");
		for (const before of [true, false]) {
			await f.probe(async () => {
				await f.handle.verify({}, "replay");
				let applies = 0;
				const result = attemptMutation(
					runtime.execution,
					{ tenantId, actor: owner },
					before ? { ...grant, expectedSharingRevision: "999" } : grant,
					configuration,
					"fingerprint",
					{
						...genericMutationPorts(runtime.access),
						async apply() {
							applies++;
							await f.handle.verify({}, "replay");
							return { status: "conflict" };
						},
						async readReplay() {
							return replay;
						},
					},
				);
				expect(code(await rejected(result))).toBe("EVIDENCE_MISSING");
				expect(applies).toBe(before ? 0 : 1);
			}, owner);
		}
	});

	test("fresh same-owner completion belongs to one current, unpoisoned write", async () => {
		const f = boundFixture();
		const transfer = {
			kind: "transferOwnership",
			resource: doc1,
			to: owner,
			idempotencyKey: "same",
		} as const;
		for (const mode of ["missing", "other tx", "other owner", "poison", "replayed", "confirmed"]) {
			f.adapter.applyMutation = async () => {
				const tx = {};
				await f.handle.verify(tx, "write");
				if (mode === "poison") f.attached.poison(tx, new MembershipBridgeError("POISONED"));
				if (mode === "replayed") await f.handle.verify(tx, "replay");
				if (mode !== "missing")
					bridge.confirmSameOwnerNoop(f.adapter, mode === "other tx" ? {} : tx);
				return replay;
			};
			const result = f
				.tenant(owner)
				.execute({ ...transfer, to: mode === "other owner" ? bob : owner });
			if (mode === "confirmed") expect((await result).code).toBe("ALREADY_APPLIED");
			else
				expect(code(await rejected(result))).toBe(
					mode === "poison" ? "POISONED" : "EVIDENCE_MISSING",
				);
		}
	});

	test("a revision retry reuses one candidate token and ID with fresh audit IDs", async () => {
		const f = boundFixture();
		const writes: { id: string; digest: string; audit: string }[] = [];
		f.adapter.applyMutation = async (input) => {
			if (input.mutation.kind !== "issueInvitation") throw new Error("expected issue");
			const { id, tokenDigest } = input.mutation.invitation;
			writes.push({ id, digest: tokenDigest, audit: input.audit.id });
			await f.handle.verify({}, "write");
			return writes.length === 1 ? { status: "conflict" } : f.memory.applyMutation(input);
		};
		const result = await f.tenant(owner).execute(issue());
		if (!result.ok || !result.invitation) throw new Error(result.code);
		const { id, token } = result.invitation;
		expect(token.startsWith(`${id}.`)).toBe(true);
		const digest = f.tokens.digest(token.slice(id.length + 1));
		expect(writes).toEqual([
			{ id: "cand-1", digest, audit: "cand-2" },
			{ id: "cand-1", digest, audit: "cand-3" },
		]);
		expect(
			f.calls.filter((call) => call.phase === "write").map((call) => call.plan.invitationId),
		).toEqual([id, id]);
	});

	test("a committed issue receipt has its own immutable ID and never returns the candidate secret", async () => {
		for (const mode of ["apply", "conflict", "rebind"]) {
			const f = boundFixture();
			const receipt = async () => {
				const plan = f.calls[0]?.plan;
				if (!plan) throw new Error("expected candidate");
				expect(plan.invitationId).toBe("cand-1");
				await f.handle.verify({}, "replay", { ...plan, invitationId: "committed-0" });
				if (mode === "rebind")
					await f.handle.verify({}, "replay", { ...plan, invitationId: "other-2" });
				return replay;
			};
			f.adapter.applyMutation = async () => {
				await f.handle.verify({}, "write");
				return mode === "conflict" ? { status: "conflict" } : receipt();
			};
			f.adapter.readMutationIdempotency = receipt;
			const result = f.tenant(owner).execute(issue());
			if (mode === "rebind") expect(code(await rejected(result))).toBe("EVIDENCE_MISSING");
			else
				expect(await result).toEqual({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "1" });
		}
	});
});

describe("invocation boundaries", () => {
	test("a scoped transaction cannot overlap across independently attached adapters", async () => {
		const a = boundFixture();
		const b = boundFixture();
		const tx = {};
		const entered = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		a.hooks.fence = () => {
			entered.resolve(undefined);
			return resume.promise;
		};
		const pending = rejected(a.probe(() => a.handle.verify(tx, "read")));
		await entered.promise;
		const error = await rejected(b.probe(() => b.handle.verify(tx, "write")));
		resume.resolve(undefined);
		expect(code(error)).toBe("CONCURRENT_VERIFICATION");
		expect(await pending).toBe(error);
		for (const f of [a, b]) {
			expect(f.handle.poisoned(tx)?.error).toBe(error);
			expect(await rejected(f.probe(() => f.handle.verify(tx, "read")))).toBe(error);
		}
	});

	test("returning before a pending frame settles poisons the writer immediately", async () => {
		for (const lifecycle of [true, false]) {
			const f = boundFixture();
			const tx = {};
			const resume = Promise.withResolvers<undefined>();
			f.hooks.fence = () => resume.promise;
			let pending: Promise<unknown> | undefined;
			const leave = async () => {
				pending = rejected(f.handle.verify(tx, lifecycle ? "lifecycle" : "read"));
			};
			const error = await rejected(
				lifecycle
					? f.handle.runLifecycle({ operation: "delete", tenantId, actor: alice, owner }, leave)
					: f.probe(leave),
			);
			expect(code(error)).toBe("STALE_FRAME");
			expect(f.handle.poisoned(tx)?.error).toBe(error);
			resume.resolve(undefined);
			expect(await pending).toBe(error);
		}
	});

	test("versioned organization listings keep their cursors inside a bound invocation", async () => {
		const f = boundFixture();
		const lab = await createPolicyLab({ originalPolicyStore: true });
		lab.seed();
		lab.seed("project_2");
		const tenant = lab.tenant();
		const request = { type: "project", action: "read", limit: 1 } as const;
		const first = await tenant.listAccessible(request);
		if (!first.nextCursor) throw new Error("expected cursor");
		const cursor = first.nextCursor;
		lab.hooks.onCapturePrincipal = () => expect(boundInvocationActive()).toBe(false);
		await f.probe(async (invocation) => {
			const next = await tenant.listAccessible({ ...request, cursor });
			expect(next.resources).toHaveLength(1);
			expect(f.handle.invocation()).toBe(invocation);
		});
	});

	test("strict listings refuse qualified and unqualified graph snapshots before decisions", async () => {
		for (const qualified of [true, false]) {
			const f = boundFixture();
			const run = f.memory.runConsistentPage;
			if (!run) throw new Error("expected runner");
			f.adapter.runConsistentPage = (input, operation) =>
				run(input, async (page) => {
					const marked: typeof page = {
						...page,
						async readAccessBatch(query) {
							const states = await page.readAccessBatch(query);
							for (const state of states) {
								if (qualified) attachGraphSnapshotDecision(state, {} as never);
								else markUnqualifiedGraphSnapshot(state);
							}
							return states;
						},
					};
					bridge.bindPageScope(
						marked,
						bridge.verifiedScope(f.kitToken, {
							tenantId,
							subject: owner,
							deploymentId: "test",
							restoreEpoch: "1",
							tenantCounter: "1",
							generation: "1",
							releaseCheck: () => true,
						}),
					);
					return operation(marked);
				});
			const request = { type: "document", action: "read", limit: 1 } as const;
			for (const call of [
				() => f.tenant(owner).listAccessible(request),
				() => f.tenant(owner).listAccess(request),
				() =>
					runAuthorizedKeyRead(
						f.sharing,
						f.adapter,
						{ context: { tenantId, actor: owner }, type: "document", action: "read" },
						async () => undefined,
					),
			]) {
				const error = await rejected(call());
				expect(code(error)).toBe("UNSUPPORTED_ROUTE");
				expect((error as Error).message).toContain("groupGraph");
			}
		}
	});

	test("authorized keys reject unknown types, actions and adapters before dispatch", async () => {
		const f = boundFixture();
		let begins = 0;
		f.hooks.begin = () => begins++;
		for (const [type, action, adapter] of [
			["unknown", "read", f.adapter],
			["document", "unknown", f.adapter],
			["document", "read", f.memory],
		] as const) {
			await expect(
				runAuthorizedKeyRead(
					f.sharing,
					adapter,
					{ type, action, context: { tenantId, actor: owner } },
					async () => undefined,
				),
			).rejects.toBeInstanceOf(TypeError);
		}
		expect(begins).toBe(0);
	});
});

test("approved hooks retain their original receivers and functions without reading getters or proxies", async () => {
	const f = boundFixture();
	const port = mutationTransactionPort(f.tenant(owner));
	if (!port) throw new Error("expected transaction port");
	const calls: string[] = [];
	const deadline = {
		remainingMs() {
			expect(this).toBe(deadline);
			return 500;
		},
	};
	const hooks = {
		deadline,
		async enter() {
			expect(this).toBe(hooks);
			calls.push("enter");
		},
		async beforeCommit() {
			expect(this).toBe(hooks);
			calls.push("commit");
		},
	};
	let reads = 0;
	for (const invalid of [
		new Proxy(hooks, {}),
		{ ...hooks, deadline: new Proxy(deadline, {}) },
		{ ...hooks, enter: new Proxy(hooks.enter, {}) },
		{ ...hooks, beforeCommit: new Proxy(hooks.beforeCommit, {}) },
		{ ...hooks, deadline: { remainingMs: new Proxy(deadline.remainingMs, {}) } },
		{
			...hooks,
			get enter() {
				reads++;
				return hooks.enter;
			},
		},
		{
			...hooks,
			get deadline() {
				reads++;
				return deadline;
			},
		},
		{
			...hooks,
			deadline: {
				get remainingMs() {
					reads++;
					return deadline.remainingMs;
				},
			},
		},
		Object.defineProperty({ ...hooks }, "beforeCommit", { enumerable: false }),
		Object.create(hooks),
	])
		expect(code(thrown(() => bridge.authorizeBoundHooks(f.kitToken, invalid)))).toBe(
			"INVALID_OPTIONS",
		);
	expect(reads).toBe(0);
	bridge.authorizeBoundHooks(f.kitToken, hooks);
	hooks.enter = async () => {
		throw new Error("replaced");
	};
	hooks.beforeCommit = hooks.enter;
	deadline.remainingMs = () => 0;
	hooks.deadline = { remainingMs: () => 0 };
	const apply = f.adapter.applyMutation;
	f.adapter.applyMutation = async (input) => {
		const captured = mutationHooksOf(input);
		if (!captured) throw new Error("expected captured hooks");
		expect(Object.isFrozen(captured)).toBe(true);
		expect(Object.isFrozen(captured.deadline)).toBe(true);
		expect(captured.deadline.remainingMs()).toBe(500);
		await captured.enter({} as never);
		await captured.beforeCommit({} as never, "1");
		return apply(input);
	};
	expect(
		(
			await port.execute(
				{
					kind: "grantRole",
					resource: doc1,
					role: "viewer",
					subject: bob,
					idempotencyKey: "hooked",
				},
				hooks,
			)
		).ok,
	).toBe(true);
	expect(calls).toEqual(["enter", "commit"]);
});

describe("membership journal", () => {
	const journal = {
		resource: doc1,
		idempotencyKey: "key",
		idempotencyFingerprint: "fingerprint",
		expectedResourceVersion: "version",
		expectedSharingRevision: "1",
	} as const;
	const outcome = {
		resultingSharingRevision: "2",
		incarnationId: "incarnation",
		eventId: "event",
	} as const;
	const participants = [{ role: "actor", subject: alice, positive: true }] as const;
	const plan = { operation: "permissions", tenantId, participants, ...journal };
	const lifecycle = { operation: "delete", tenantId, actor: alice, owner, ...journal } as const;

	test("dispatch captures the command key and precondition and the writer seals its snapshot", async () => {
		const f = boundFixture();
		const tenant = f.tenant(owner);
		const requests: MembershipDispatchRequest[] = [];
		f.hooks.begin = (_, request) => requests.push(request);
		const command = {
			kind: "grantRole",
			resource: doc1,
			subject: bob,
			role: "viewer",
			idempotencyKey: "key",
			expectedSharingRevision: "1",
		} as const;
		await previewOf(tenant)(command);
		expect((await tenant.execute(command)).ok).toBe(true);
		const write = f.calls.at(-1)?.plan;
		expect(write).toMatchObject({
			...journal,
			idempotencyFingerprint: expect.any(String),
			expectedResourceVersion: "1",
		});
		expect(Object.isFrozen(write?.resource)).toBe(true);
		await tenant.lookupExecution?.(command);
		expect(f.calls.at(-1)?.plan).toMatchObject({
			resource: doc1,
			idempotencyKey: "key",
			idempotencyFingerprint: write?.idempotencyFingerprint,
		});
		expect(requests.map((request) => request.operation)).toEqual([
			"previewCommand",
			"execute",
			"lookupExecution",
		]);
		for (const request of requests) {
			expect(Object.isFrozen(request)).toBe(true);
			expect(request).toMatchObject({
				resource: doc1,
				idempotencyKey: "key",
				expectedSharingRevision: "1",
			});
		}
		const invalid = { ...command, idempotencyKey: "" };
		expect(await tenant.execute(invalid)).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(await previewOf(tenant)(invalid)).toMatchObject({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		await tenant.lookupExecution?.(invalid);
		expect(requests).toHaveLength(3);
	});

	test("completion requires a current proof, inherits the core and can attach an issue outcome", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			const tx = {};
			const issue = { operation: "issueInvitation", tenantId, participants };
			sealBoundPlan({ ...issue, ...journal });
			await f.handle.verify(tx, "write");
			await f.handle.verify(tx, "completion");
			expect(f.calls.at(-1)?.plan).toBe(f.calls.at(-2)?.plan);
			const receipt = { ...issue, ...outcome, invitationId: "issued" };
			await f.handle.verify(tx, "completion", receipt);
			expect(f.calls.at(-1)?.plan).toEqual({ ...journal, ...receipt });
			expect(Object.isFrozen(f.calls.at(-1)?.plan)).toBe(true);
			requireBoundProof(f.adapter, ["write"]);
		});
	});

	test("a completion cannot borrow another transaction's write or a replay", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			sealBoundPlan({ operation: "permissions", participants });
			await f.handle.verify({}, "write");
			const tx = {};
			await f.handle.verify(tx, "replay");
			for (const other of [tx, {}]) {
				expect(code(await rejected(f.handle.verify(other, "completion")))).toBe("EVIDENCE_MISSING");
			}
			expect(f.calls).toHaveLength(2);
		});
	});

	test("only a confirmed, unchanged same-owner write can complete without an event as a no-op", async () => {
		const transfer = {
			...plan,
			operation: "transferOwnership",
			participants: [
				...participants,
				{ role: "formerOwner", subject: alice, positive: true },
				{ role: "destination", subject: alice, positive: true },
			],
		} as const;
		for (const mode of ["missing", "event", "changed", "absent", "replay", "confirmed"]) {
			const f = boundFixture();
			await f.probe(async () => {
				sealBoundPlan(transfer);
				const tx = {};
				await f.handle.verify(tx, "write");
				if (mode !== "missing") bridge.confirmSameOwnerNoop(f.adapter, tx);
				if (mode === "replay") {
					expect(code(await rejected(f.handle.verify(tx, "replay")))).toBe("EVIDENCE_MISSING");
					return;
				}
				const result = await rejected(
					f.handle.verify(tx, "completion", {
						...transfer,
						sameOwnerNoop: true,
						...(mode === "absent"
							? {}
							: { resultingSharingRevision: mode === "changed" ? "2" : "1" }),
						...(mode === "event" ? { eventId: "event" } : {}),
					}),
				);
				if (mode === "confirmed") {
					expect(result).toBeUndefined();
					expect(f.calls.at(-1)?.plan.sameOwnerNoop).toBe(true);
				} else expect(code(result)).toBe("EVIDENCE_MISSING");
			});
		}
	});

	test("lifecycle dispatch and first verification share frozen journal data", async () => {
		const f = boundFixture();
		const requests: MembershipDispatchRequest[] = [];
		f.hooks.begin = (_, request) => requests.push(request);
		for (const operation of ["move", "delete", "initialize"] as const) {
			const fields =
				operation === "initialize"
					? { expectedResourceVersion: "version", resource: doc1 }
					: journal;
			await f.handle.runLifecycle(
				{ operation, tenantId, owner, actor: alice, ...fields },
				async () => {
					const tx = {};
					await f.handle.verify(tx, "lifecycle");
					const initial = f.calls.at(-1)?.plan;
					if (!initial) throw new Error("expected lifecycle plan");
					expect(initial).toMatchObject({ ...fields, operation, lifecycleOperation: operation });
					expect(Object.isFrozen(initial.resource)).toBe(true);
					expect(requests.at(-1)).toMatchObject({ ...fields, operation });
					expect(Object.isFrozen(requests.at(-1))).toBe(true);
					await f.handle.verify(tx, "completion", { ...initial, ...outcome });
					expect(f.calls.at(-1)?.plan).toEqual({ ...initial, ...outcome });
					await f.handle.verify(tx, "completion");
				},
			);
		}
	});

	test("lifecycle proofs expire on clear, retry, replacement, poison and invocation exit", async () => {
		const f = boundFixture();
		const request = { operation: "move", tenantId, actor: alice, owner } as const;
		for (const mode of ["clear", "retry", "replace", "poison", "exit"]) {
			const tx = {};
			const complete = async () => {
				const failure = await rejected(f.handle.verify(tx, "completion"));
				expect(code(failure)).toBe(mode === "poison" ? "POISONED" : "EVIDENCE_MISSING");
			};
			await f.handle.runLifecycle(request, async () => {
				await f.handle.verify(tx, "lifecycle");
				if (mode === "clear") clearBoundProof(f.adapter);
				if (mode === "retry") beginBoundAttempt();
				if (mode === "replace") await f.handle.verify({}, "lifecycle");
				if (mode === "poison") f.attached.poison(tx, new MembershipBridgeError("POISONED"));
				if (mode !== "exit") await complete();
			});
			if (mode === "exit") await f.handle.runLifecycle(request, complete);
		}
	});

	test("invalid lifecycle journals are rejected before dispatch", async () => {
		const f = boundFixture();
		let begins = 0;
		f.hooks.begin = () => begins++;
		for (const fields of [
			{ idempotencyKey: "" },
			{ idempotencyKey: "x".repeat(129) },
			{ idempotencyFingerprint: "" },
			{ expectedResourceVersion: "" },
			{ expectedSharingRevision: "01" },
			{ expectedSharingRevision: "9223372036854775808" },
			{ expectedSharingRevision: "-1" },
			{ expectedSharingRevision: 1 },
			{ idempotencyKey: undefined },
		]) {
			expect(
				code(
					await rejected(
						f.handle.runLifecycle({ ...lifecycle, ...fields } as never, async () => {}),
					),
				),
			).toBe("INVALID_OPTIONS");
		}
		for (const fields of [
			{ idempotencyKey: "key" },
			{ idempotencyFingerprint: "fp" },
			{ expectedSharingRevision: "0" },
		]) {
			expect(
				code(
					await rejected(
						f.handle.runLifecycle(
							{ operation: "initialize", tenantId, actor: alice, owner, ...fields },
							async () => {},
						),
					),
				),
			).toBe("INVALID_OPTIONS");
		}
		expect(begins).toBe(0);
	});

	test("replay passes exact frozen receipt data to the current frame and retains the proof", async () => {
		const f = boundFixture();
		const receipt = { ...plan, ...outcome, sameOwnerNoop: false };
		f.hooks.fence = ({ transaction, invocation, phase, frame, plan: received }) => {
			f.attached.assertCurrent(transaction, invocation, phase, frame);
			expect(received).toEqual(receipt);
			expect(Object.isFrozen(received.resource)).toBe(true);
		};
		await f.probe(async () => {
			sealBoundPlan(plan);
			await f.handle.verify({}, "replay", receipt);
			requireBoundProof(f.adapter, ["replay"], "2");
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"], "3")))).toBe(
				"EVIDENCE_MISSING",
			);
			const changed = await rejected(
				f.handle.verify({}, "replay", { ...receipt, eventId: "other" }),
			);
			expect(code(changed)).toBe("EVIDENCE_MISSING");
		});
	});

	test("an opening command may discover stored parties but must retain its request identity", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			sealBoundPlan(plan, { openingCommand: true });
			const receipt = {
				...plan,
				participants: [...participants, { role: "subject", subject: bob, positive: true }],
			} as const;
			const error = await rejected(
				f.handle.verify({}, "replay", { ...receipt, expectedSharingRevision: "2" }),
			);
			expect(code(error)).toBe("EVIDENCE_MISSING");
			await f.handle.verify({}, "replay", receipt);
			requireBoundProof(f.adapter, ["replay"]);
			sealBoundPlan(plan);
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"])))).toBe("EVIDENCE_MISSING");
		});
	});

	test("explicit checks refuse core drift and malformed receipt fields before the fence", async () => {
		for (const phase of ["write", "completion", "replay"] as const) {
			for (const change of [
				{ resource: { ...doc1, id: "other" } },
				{ idempotencyKey: "different" },
				{ idempotencyFingerprint: "different" },
				{ lifecycleOperation: "delete" },
				{ expectedResourceVersion: "other" },
				{ expectedSharingRevision: "2" },
				{ participants: [] },
				{ participants: [...participants, { role: "target", subject: bob, positive: true }] },
				{ resource: {} },
				{ idempotencyKey: null },
				{ idempotencyFingerprint: "" },
				{ expectedResourceVersion: "" },
				{ expectedSharingRevision: "01" },
				{ lifecycleOperation: "unknown" },
				{ resultingSharingRevision: "01" },
				{ resultingSharingRevision: "9223372036854775808" },
				{ eventId: "" },
				{ incarnationId: "x".repeat(129) },
				{ sameOwnerNoop: 1 },
				{ invitationId: "" },
				{ eventId: "event", sameOwnerNoop: true },
			]) {
				const f = boundFixture();
				await f.probe(async () => {
					sealBoundPlan(plan);
					const tx = {};
					if (phase === "completion") await f.handle.verify(tx, "write");
					const error = await rejected(f.handle.verify(tx, phase, { ...plan, ...change } as never));
					expect(["EVIDENCE_MISSING", "PIN_MISMATCH"]).toContain(code(error) ?? "");
					expect(f.handle.poisoned(tx)?.error).toBe(error);
					expect(f.calls).toHaveLength(phase === "completion" ? 1 : 0);
				});
			}
		}
	});
});

describe("bound command and outcome continuity", () => {
	const grant = {
		kind: "grantRole",
		resource: doc1,
		subject: bob,
		role: "viewer",
		idempotencyKey: "grant",
	} as const;
	const transfer = {
		kind: "transferOwnership",
		resource: doc1,
		to: owner,
		idempotencyKey: "same",
	} as const;
	const plan = {
		operation: "transferOwnership",
		tenantId,
		participants: [
			{ role: "actor", subject: alice, positive: true },
			{ role: "formerOwner", subject: alice, positive: true },
			{ role: "destination", subject: alice, positive: true },
		],
	} as const;

	function commandRoutes(f: ReturnType<typeof boundFixture>) {
		const tenant = f.tenant(owner);
		const port = mutationTransactionPort(tenant);
		const lookup = tenant.lookupExecution;
		if (!port || !lookup) throw new Error("expected bound command routes");
		const hooks = {
			deadline: { remainingMs: () => 1000 },
			async enter() {},
			async beforeCommit() {},
		};
		bridge.authorizeBoundHooks(f.kitToken, hooks);
		return [
			(command: never) => tenant.execute(command),
			(command: never) => port.execute(command, hooks),
			(command: never) => lookup(command),
			(command: never) => previewOf(tenant)(command),
		];
	}

	test("all four bound routes refuse malformed int8 preconditions before dispatch", async () => {
		const f = boundFixture();
		let begins = 0;
		f.hooks.begin = () => begins++;
		for (const run of commandRoutes(f)) {
			for (const expectedSharingRevision of [
				"00",
				"01",
				" 1",
				"1 ",
				"1\n",
				"+1",
				"-0",
				"-1",
				"1.0",
				"1e2",
				"a",
				"",
				"9223372036854775808",
				"10000000000000000000",
				1,
				1n,
				null,
				undefined,
			]) {
				const result = await run({ ...grant, expectedSharingRevision } as never);
				expect("code" in result && result.code).toBe("NOT_FOUND_OR_DENIED");
			}
		}
		expect(begins).toBe(0);
		expect(f.calls.length).toBe(0);
		for (const expectedSharingRevision of ["0", "9007199254740993", "9223372036854775807"])
			await previewOf(f.tenant(owner))({ ...grant, expectedSharingRevision });
		expect(begins).toBe(3);
		const organization = boundFixture({ attach: false });
		expect(
			(await organization.tenant(owner).execute({ ...grant, expectedSharingRevision: "01" })).code,
		).toBe("SHARING_REVISION_CHANGED");
	});

	test("all four bound routes reject proxies and accessors without observing traps", async () => {
		const f = boundFixture();
		let observations = 0;
		f.hooks.begin = () => observations++;
		const handler = new Proxy(
			{},
			{
				get() {
					observations++;
					throw new Error("trap");
				},
			},
		);
		const revoked = Proxy.revocable(doc1, handler);
		revoked.revoke();
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		cycle.deep = { ref: new Proxy(bob, handler) };
		for (const run of commandRoutes(f)) {
			for (const command of [
				new Proxy(grant, handler),
				{ ...grant, resource: revoked.proxy },
				{ ...grant, subject: new Proxy(bob, handler) },
				{ ...transfer, to: new Proxy(owner, handler) },
				{
					...grant,
					kind: "issueInvitation",
					recipient: { type: "subject", subject: new Proxy(bob, handler) },
					expiresAt: new Date(Date.now() + 3600000),
				},
				{ ...grant, extra: cycle },
				{
					...grant,
					get subject() {
						observations++;
						return bob;
					},
				},
			]) {
				const result = await run(command as never);
				expect("code" in result && result.code).toBe("NOT_FOUND_OR_DENIED");
			}
		}
		expect(observations).toBe(0);
		expect(f.calls.length).toBe(0);
	});

	for (const phase of ["replay", "completion"] as const) {
		test(`${phase} retains the receipt on implicit checks and rejects missing or changed fields`, async () => {
			const issue = { ...plan, operation: "issueInvitation" };
			const outcome = {
				resultingSharingRevision: "2",
				incarnationId: "incarnation",
				eventId: "event",
				sameOwnerNoop: false,
				invitationId: "issued",
			};
			for (const key of Object.keys(outcome)) {
				for (const drop of [true, false]) {
					const f = boundFixture();
					await f.probe(async () => {
						const tx = {};
						sealBoundPlan(issue);
						if (phase === "completion") await f.handle.verify(tx, "write");
						await f.handle.verify(tx, phase, { ...issue, ...outcome });
						await f.handle.verify(tx, phase);
						const receipt = f.calls.at(-1)?.plan;
						expect(receipt?.invitationId).toBe("issued");
						expect(receipt?.resultingSharingRevision).toBe("2");
						const proof = phase === "replay" ? "replay" : "write";
						requireBoundProof(f.adapter, [proof], "2");
						expect(code(thrown(() => requireBoundProof(f.adapter, [proof], "3")))).toBe(
							"EVIDENCE_MISSING",
						);
						await f.handle.verify(tx, phase, { ...issue, ...outcome });
						const changed: Record<string, unknown> = { ...outcome };
						if (drop) delete changed[key];
						else changed[key] = key === "sameOwnerNoop" ? true : "3";
						const calls = f.calls.length;
						const error = await rejected(f.handle.verify(tx, phase, { ...issue, ...changed }));
						expect(code(error)).toBe("EVIDENCE_MISSING");
						expect(f.handle.poisoned(tx)?.error).toBe(error);
						expect(f.calls.length).toBe(calls);
					});
				}
			}
		});
	}

	for (const mode of ["write", "noop", "replay"] as const) {
		test(`apply checks the returned revision against the ${mode} outcome`, async () => {
			const expected = mode === "noop" ? "1" : "2";
			for (const returned of [expected, "3", undefined]) {
				const f = boundFixture();
				f.adapter.applyMutation = async () => {
					const tx = {};
					await f.handle.verify(tx, "write");
					const write = f.calls.at(-1)?.plan;
					if (!write) throw new Error("expected a sealed write");
					if (mode === "noop") bridge.confirmSameOwnerNoop(f.adapter, tx);
					const phase = mode === "replay" ? "replay" : "completion";
					await f.handle.verify(tx, phase, {
						...write,
						...(mode === "noop" ? { sameOwnerNoop: true } : { eventId: "event" }),
						resultingSharingRevision: expected,
					});
					await f.handle.verify(tx, phase);
					return {
						status: mode === "write" ? "applied" : "already_applied",
						sharingRevision: returned as string,
					};
				};
				const result = f.tenant(owner).execute(mode === "noop" ? transfer : grant);
				if (returned === expected) expect((await result).ok).toBe(true);
				else expect(code(await rejected(result))).toBe("EVIDENCE_MISSING");
			}
		});
	}

	test("completion evidence expires on clear, retry and invocation exit", async () => {
		const f = boundFixture();
		const tx = {};
		await f.probe(async () => {
			for (const revision of ["1", "2", "3"]) {
				if (revision === "2") clearBoundProof(f.adapter);
				if (revision === "3") beginBoundAttempt();
				sealBoundPlan(plan);
				await f.handle.verify(tx, "write");
				await f.handle.verify(tx, "completion", { ...plan, resultingSharingRevision: revision });
				requireBoundProof(f.adapter, ["write"], revision);
			}
		});
		await f.probe(async () => {
			sealBoundPlan(plan);
			await f.handle.verify(tx, "write");
			await f.handle.verify(tx, "completion");
			requireBoundProof(f.adapter, ["write"], "4");
		});
	});

	test("explicit no-op completion needs an expected revision, even if both revisions are absent", async () => {
		for (const fields of [{}, { resultingSharingRevision: "1" }]) {
			const f = boundFixture();
			await f.probe(async () => {
				sealBoundPlan(plan);
				const tx = {};
				await f.handle.verify(tx, "write");
				bridge.confirmSameOwnerNoop(f.adapter, tx);
				await f.handle.verify(tx, "completion");
				const error = await rejected(
					f.handle.verify(tx, "completion", { ...plan, ...fields, sameOwnerNoop: true }),
				);
				expect(code(error)).toBe("EVIDENCE_MISSING");
			});
		}
	});

	test("a confirmed no-op cannot be described as a mutation or an unspecified outcome", async () => {
		for (const fields of [
			{},
			{ sameOwnerNoop: false },
			{ eventId: "event" },
			{ resultingSharingRevision: "2" },
		]) {
			const f = boundFixture();
			await f.probe(async () => {
				sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
				const tx = {};
				await f.handle.verify(tx, "write");
				bridge.confirmSameOwnerNoop(f.adapter, tx);
				await f.handle.verify(tx, "completion");
				requireBoundProof(f.adapter, ["noop"], "1");
				const error = await rejected(
					f.handle.verify(tx, "completion", { ...plan, resultingSharingRevision: "1", ...fields }),
				);
				expect(code(error)).toBe("EVIDENCE_MISSING");
			});
		}
	});

	for (const completion of ["implicit", "absent"]) {
		test(`a same-owner no-op with ${completion} completion must return the expected revision`, async () => {
			for (const revision of ["1", "999", undefined]) {
				const f = boundFixture();
				f.adapter.applyMutation = async () => {
					const tx = {};
					await f.handle.verify(tx, "write");
					bridge.confirmSameOwnerNoop(f.adapter, tx);
					if (completion === "implicit") await f.handle.verify(tx, "completion");
					requireBoundProof(f.adapter, ["noop"]);
					return { status: "already_applied", sharingRevision: revision as string };
				};
				const result = f.tenant(owner).execute({ ...transfer, expectedSharingRevision: "1" });
				if (revision === "1")
					expect(await result).toEqual({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "1" });
				else expect(code(await rejected(result))).toBe("EVIDENCE_MISSING");
			}
		});
	}

	for (const mode of ["confirmed", "rewrite", "completed", "completed then rewritten"]) {
		test(`a same-owner no-op cannot publish a fresh write (${mode})`, async () => {
			const f = boundFixture();
			f.adapter.applyMutation = async () => {
				const tx = {};
				await f.handle.verify(tx, "write");
				const write = f.calls.at(-1)?.plan;
				if (!write) throw new Error("expected a sealed write");
				bridge.confirmSameOwnerNoop(f.adapter, tx);
				if (mode === "completed" || mode === "completed then rewritten")
					await f.handle.verify(tx, "completion", {
						...write,
						sameOwnerNoop: true,
						resultingSharingRevision: "1",
					});
				if (mode === "rewrite" || mode === "completed then rewritten")
					await f.handle.verify(tx, "write");
				return { status: "applied", sharingRevision: "1" };
			};
			expect(code(await rejected(f.tenant(owner).execute(transfer)))).toBe("EVIDENCE_MISSING");
		});
	}

	test("a changing apply status cannot claim an unverified write", async () => {
		const f = boundFixture();
		let reads = 0;
		f.adapter.applyMutation = async () => ({
			get status() {
				return ++reads === 1 ? ("not_found" as const) : ("applied" as const);
			},
			sharingRevision: "2",
		});
		expect(await f.tenant(owner).execute(grant)).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(reads).toBe(1);
	});

	for (const route of ["write", "noop", "apply replay", "lookup", "precondition"] as const) {
		for (const changingStatus of [true, false]) {
			test(`${route} captures the verified revision with a ${changingStatus ? "changing" : "stable"} status`, async () => {
				const f = boundFixture();
				const revision = route === "noop" ? "1" : "2";
				const reads = { status: 0, revision: 0, policy: 0 };
				const result = <S extends "applied" | "already_applied">(status: S) => ({
					get status(): S {
						return ++reads.status === 1 || !changingStatus ? status : ("conflict" as S);
					},
					get sharingRevision() {
						return ++reads.revision === 1 ? revision : "999";
					},
					get policyVersion() {
						return ++reads.policy === 1 ? "v1" : "v2";
					},
				});
				const replay = async () => {
					await f.handle.verify({}, "replay", {
						tenantId,
						operation: grant.kind,
						participants: [
							{ role: "actor", subject: owner, positive: true },
							{ role: "target", subject: bob, positive: true },
						],
						resultingSharingRevision: revision,
						eventId: "event",
					});
					return result("already_applied");
				};
				f.adapter.lookupMutationIdempotency = replay;
				f.adapter.readMutationIdempotency = replay;
				f.adapter.applyMutation = async () => {
					if (route === "apply replay") return replay();
					const tx = {};
					await f.handle.verify(tx, "write");
					const write = f.calls.at(-1)?.plan;
					if (!write) throw new Error("expected a sealed write");
					if (route === "noop") bridge.confirmSameOwnerNoop(f.adapter, tx);
					await f.handle.verify(tx, "completion", {
						...write,
						resultingSharingRevision: revision,
						...(route === "noop" ? { sameOwnerNoop: true } : { eventId: "event" }),
					});
					return route === "write" ? result("applied") : result("already_applied");
				};
				const tenant = f.tenant(owner);
				const expected = {
					ok: true,
					code: "ALREADY_APPLIED",
					sharingRevision: revision,
					policyVersion: "v1",
				} as const;
				if (route === "lookup")
					expect(await tenant.lookupExecution?.(grant)).toEqual({
						status: "committed",
						result: expected,
					});
				else
					expect(
						await tenant.execute(
							route === "noop"
								? transfer
								: route === "precondition"
									? { ...grant, expectedSharingRevision: "0" }
									: grant,
						),
					).toEqual(route === "write" ? { ...expected, code: "APPLIED" } : expected);
				expect(reads).toEqual({ status: 1, revision: 1, policy: 1 });
			});
		}
	}

	for (const phase of ["replay", "completion"] as const) {
		test(`an intervening transaction cannot erase a ${phase} outcome during apply`, async () => {
			const f = boundFixture();
			f.adapter.applyMutation = async () => {
				const a = {};
				const b = {};
				await f.handle.verify(a, "write");
				const write = f.calls.at(-1)?.plan;
				if (!write) throw new Error("expected a sealed write");
				await f.handle.verify(a, phase, {
					...write,
					resultingSharingRevision: "2",
					eventId: "event",
				});
				if (phase === "completion") await f.handle.verify(b, "lifecycle");
				await f.handle.verify(b, phase);
				if (phase === "replay") await f.handle.verify(a, phase);
				return {
					status: phase === "replay" ? "already_applied" : "applied",
					sharingRevision: "999",
				};
			};
			expect(code(await rejected(f.tenant(owner).execute(grant)))).toBe("EVIDENCE_MISSING");
			expect(f.calls.at(-1)?.plan).toMatchObject({
				resultingSharingRevision: "2",
				eventId: "event",
			});
		});
	}

	for (const same of [true, false]) {
		test(`a new write on ${same ? "the same" : "another"} transaction retains the completed revision`, async () => {
			const f = boundFixture();
			await f.probe(async () => {
				const tx = {};
				sealBoundPlan(plan);
				await f.handle.verify(tx, "write");
				await f.handle.verify(tx, "completion", { ...plan, resultingSharingRevision: "2" });
				const next = same ? tx : {};
				await f.handle.verify(next, "write");
				requireBoundProof(f.adapter, ["write"], "2");
				expect(code(thrown(() => requireBoundProof(f.adapter, ["write"], "3")))).toBe(
					"EVIDENCE_MISSING",
				);
				expect(code(thrown(() => bridge.confirmSameOwnerNoop(f.adapter, next)))).toBe(
					"EVIDENCE_MISSING",
				);
			});
		});
	}

	test("another transaction inherits an implicit replay and cannot replace or drop the revision", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			sealBoundPlan(plan);
			await f.handle.verify({}, "replay", { ...plan, resultingSharingRevision: "5" });
			const tx = {};
			await f.handle.verify(tx, "replay");
			requireBoundProof(f.adapter, ["replay"], "5");
			expect(code(thrown(() => requireBoundProof(f.adapter, ["replay"], "7")))).toBe(
				"EVIDENCE_MISSING",
			);
			for (const [other, changed] of [
				[tx, { ...plan, resultingSharingRevision: "7" }],
				[{}, plan],
			] as const) {
				const error = await rejected(f.handle.verify(other, "replay", changed));
				expect(code(error)).toBe("EVIDENCE_MISSING");
				expect(error).toMatchObject({ message: "membership bridge: changed outcome" });
			}
		});
	});

	for (const explicit of [true, false]) {
		test(`a ${explicit ? "mutation" : "zero-argument"} completion prevents later no-op confirmation`, async () => {
			const f = boundFixture();
			await f.probe(async () => {
				sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
				const tx = {};
				await f.handle.verify(tx, "write");
				if (explicit)
					await f.handle.verify(tx, "completion", {
						...plan,
						sameOwnerNoop: false,
						eventId: "event",
						resultingSharingRevision: "2",
					});
				else await f.handle.verify(tx, "completion");
				expect(code(thrown(() => bridge.confirmSameOwnerNoop(f.adapter, tx)))).toBe(
					"EVIDENCE_MISSING",
				);
			});
		});
	}

	test("a confirmed no-op accepts implicit then explicit completion and excludes replay", async () => {
		const f = boundFixture();
		await f.probe(async () => {
			sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
			const tx = {};
			await f.handle.verify(tx, "write");
			bridge.confirmSameOwnerNoop(f.adapter, tx);
			await f.handle.verify(tx, "completion");
			requireBoundProof(f.adapter, ["noop"], "1");
			await f.handle.verify(tx, "completion", {
				...plan,
				sameOwnerNoop: true,
				resultingSharingRevision: "1",
			});
			requireBoundProof(f.adapter, ["noop"], "1");
			expect(code(await rejected(f.handle.verify(tx, "replay")))).toBe("EVIDENCE_MISSING");
		});
	});

	for (const sameTx of [true, false]) {
		for (const explicitReplay of [false, true]) {
			test(`a replacement write on ${sameTx ? "the same" : "another"} transaction after a confirmed no-op excludes ${explicitReplay ? "explicit" : "implicit"} replay`, async () => {
				const f = boundFixture();
				f.adapter.applyMutation = async () => {
					const a = {};
					await f.handle.verify(a, "write");
					const write = f.calls.at(-1)?.plan;
					if (!write) throw new Error("expected a sealed write");
					bridge.confirmSameOwnerNoop(f.adapter, a);
					const next = sameTx ? a : {};
					await f.handle.verify(next, "write");
					if (explicitReplay) {
						await f.handle.verify(next, "replay", {
							...write,
							resultingSharingRevision: "999",
							eventId: "event",
						});
					} else {
						await f.handle.verify(next, "replay");
					}
					return { status: "already_applied", sharingRevision: "999" };
				};
				expect(
					code(
						await rejected(f.tenant(owner).execute({ ...transfer, expectedSharingRevision: "1" })),
					),
				).toBe("EVIDENCE_MISSING");
				expect(f.calls.every((call) => call.phase === "write")).toBe(true);
			});
		}
	}

	test("clearing or starting a new attempt after a confirmed no-op permits a fresh replay", async () => {
		for (const reset of ["clear", "attempt"] as const) {
			const f = boundFixture();
			await f.probe(async () => {
				sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
				const a = {};
				await f.handle.verify(a, "write");
				bridge.confirmSameOwnerNoop(f.adapter, a);
				if (reset === "clear") clearBoundProof(f.adapter);
				else {
					beginBoundAttempt();
					sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
				}
				const b = {};
				await f.handle.verify(b, "replay", {
					...plan,
					expectedSharingRevision: "1",
					resultingSharingRevision: "2",
					eventId: "event",
				});
				requireBoundProof(f.adapter, ["replay"], "2");
			});
		}
	});

	for (const sameTx of [true, false]) {
		for (const priorImplicit of [false, true]) {
			for (const contradictory of [true, false]) {
				test(`a replacement write on ${sameTx ? "the same" : "another"} transaction after a confirmed no-op (${priorImplicit ? "with" : "without"} implicit completion) rejects ${contradictory ? "contradictory" : "implicit"} completion before the fence`, async () => {
					const f = boundFixture();
					await f.probe(async () => {
						sealBoundPlan({ ...plan, expectedSharingRevision: "1" });
						const a = {};
						await f.handle.verify(a, "write");
						bridge.confirmSameOwnerNoop(f.adapter, a);
						if (priorImplicit) await f.handle.verify(a, "completion");
						const next = sameTx ? a : {};
						await f.handle.verify(next, "write");
						const before = f.calls.length;
						const attempt = contradictory
							? f.handle.verify(next, "completion", {
									...plan,
									sameOwnerNoop: false,
									eventId: "mutation",
									resultingSharingRevision: "2",
								})
							: f.handle.verify(next, "completion");
						expect(code(await rejected(attempt))).toBe("EVIDENCE_MISSING");
						expect(f.calls).toHaveLength(before);
					});
				});
			}
		}
	}
});
