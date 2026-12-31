import { describe, expect, spyOn, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import { createFixture, editor, owner, project } from "../../client/tests/fixture.js";
import {
	createSharingAccessStore,
	describeWithFallback,
	hintsFrom,
	isUnknownDescriptionOperation,
	type SharingAccessStore,
	withAccessVisibility,
} from "../src/core/access.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry } from "../src/core/intents.js";
import { createSharingMutationRunner } from "../src/core/mutations.js";
import * as scopes from "../src/core/scope.js";
import { type SharingResource, type SharingScope, scopeKey } from "../src/core/scope.js";
import { type Deferred, deferred, httpError, scope, scriptedClient } from "./helpers.js";

const actions = {
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
} as const;

/** The real server and client over the in-memory adapter, acting as `actor`. */
function live(actor: { readonly type: string; readonly id: string }) {
	const fixture = createFixture();
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context(actor),
	});
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: (input, init) => handler(new Request(input, init)),
	});
	return { fixture, client };
}

describe("hints", () => {
	test("allowed, not_allowed and no_hint are distinct; audit is unmapped", async () => {
		const { client } = live(owner);
		const store = createSharingAccessStore({ client, actions });
		const state = await store.load(scope, project);
		expect(state.status).toBe("fresh");
		if (state.status !== "fresh") return;
		expect(state.hints).toEqual({
			members: "allowed",
			invitations: "allowed",
			ownership: "allowed",
			audit: "no_hint",
		});
		const asEditor = live(editor);
		const editorStore = createSharingAccessStore({ client: asEditor.client, actions });
		const editorState = await editorStore.load({ ...scope, actor: "user:editor" }, project);
		if (editorState.status === "fresh") expect(editorState.hints.ownership).not.toBe("allowed");
	});

	test("halves that disagree, or another revision, give no hint rather than a guess", () => {
		const result = {
			ok: true as const,
			code: "EVALUATED" as const,
			permissions: {
				resource: project,
				sharingRevision: "4",
				allowed: { manage_members: true, manage_invitations: false },
				decisions: { manage_members: { allowed: false }, manage_invitations: { allowed: false } },
			},
		};
		expect(hintsFrom(result, actions, project, "4")).toMatchObject({
			members: "no_hint",
			invitations: "not_allowed",
			ownership: "no_hint",
		});
		expect(hintsFrom(result, actions, project, "5").invitations).toBe("no_hint");
		expect(
			hintsFrom({ ok: false, code: "NOT_FOUND_OR_DENIED" }, actions, project, "4"),
		).toMatchObject({
			members: "not_allowed",
			audit: "no_hint",
		});
	});
});

describe("description read fallback", () => {
	const direct = {
		resource: project,
		sharingRevision: "1",
		owner: {
			subject: { type: "user", id: "owner" },
			createdAt: new Date(0),
			createdBy: { type: "user", id: "owner" },
		},
		members: [
			{
				subject: { type: "user", id: "editor" },
				role: "legacy",
				roleUnavailable: true as const,
				createdAt: new Date(0),
				createdBy: { type: "user", id: "owner" },
			},
		],
	};
	const inheritedRows = [
		{
			from: { type: "folder", id: "folder_1" },
			depth: 1,
			subject: { type: "user", id: "editor" },
			role: "viewer",
		},
	];
	const described = (access: unknown) => ({ ok: true, code: "DESCRIBED", access }) as never;

	function base(): SharingKitClient & { calls: string[] } {
		const calls: string[] = [];
		return {
			calls,
			describeAccess: async () => {
				calls.push("describeAccess");
				return described(direct);
			},
			permissions: async ({ resource }) => ({
				ok: true,
				code: "EVALUATED",
				permissions: { resource, sharingRevision: "1", allowed: {}, decisions: {} },
			}),
			execute: async () => ({ ok: false, code: "FORBIDDEN" }),
			auditHistory: async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }),
		} as SharingKitClient & { calls: string[] };
	}

	test("prefers details, carries inherited rows and direct flags into fresh and stale state", async () => {
		const client = base();
		client.describeAccessDetails = async () => {
			client.calls.push("details");
			return described({ direct, inherited: inheritedRows });
		};
		const store = createSharingAccessStore({ client, actions });
		const state = await store.load(scope, project);
		expect(state.status).toBe("fresh");
		if (state.status !== "fresh") return;
		expect(state.access.members[0]?.roleUnavailable).toBe(true);
		expect(state.inherited).toEqual(inheritedRows);
		expect(client.calls).toEqual(["details"]);
		const reloading = store.invalidate(scope, project);
		const stale = store.get(scopeKey(scope, project));
		expect(stale.status).toBe("stale");
		if (stale.status === "stale") expect(stale.inherited).toEqual(inheritedRows);
		await reloading;
	});

	test("falls back only on a typed 404 UNKNOWN_OPERATION or UNEXPECTED_RESPONSE", async () => {
		for (const code of ["UNKNOWN_OPERATION", "UNEXPECTED_RESPONSE"] as const) {
			const client = base();
			client.describeAccessDetails = async () => {
				client.calls.push("details");
				throw httpError(404, code);
			};
			client.describeInheritedAccess = async () => {
				client.calls.push("inherited");
				return described({ direct, inherited: inheritedRows });
			};
			const result = await describeWithFallback(client, project);
			expect(result.ok).toBe(true);
			expect(client.calls).toEqual(["details", "inherited"]);
		}
		// Both preferred reads unknown on an old server: the original read answers.
		const client = base();
		client.describeAccessDetails = async () => {
			client.calls.push("details");
			throw httpError(404, "UNKNOWN_OPERATION");
		};
		client.describeInheritedAccess = async () => {
			client.calls.push("inherited");
			throw httpError(404, "UNEXPECTED_RESPONSE");
		};
		const result = await describeWithFallback(client, project);
		expect(result).toMatchObject({ ok: true, inherited: [] });
		expect(client.calls).toEqual(["details", "inherited", "describeAccess"]);
	});

	test("a store caches only the proved UNKNOWN_OPERATION, never an ambiguous 404", async () => {
		const client = base();
		client.describeAccessDetails = async () => {
			client.calls.push("details");
			throw httpError(404, "UNKNOWN_OPERATION");
		};
		let inheritedAttempts = 0;
		client.describeInheritedAccess = async () => {
			client.calls.push("inherited");
			inheritedAttempts += 1;
			// A transient empty 404 first; the same server answers the operation afterwards.
			if (inheritedAttempts === 1) throw httpError(404, "UNEXPECTED_RESPONSE");
			return described({ direct, inherited: inheritedRows });
		};
		const store = createSharingAccessStore({ client, actions });
		await store.load(scope, project);
		expect(client.calls).toEqual(["details", "inherited", "describeAccess"]);
		const reloaded = await store.invalidate(scope, project);
		// The proved-unknown details read is not repeated, but the ambiguous
		// UNEXPECTED_RESPONSE was not cached: the inherited read is retried and now answers.
		expect(client.calls).toEqual(["details", "inherited", "describeAccess", "inherited"]);
		expect(reloaded.status).toBe("fresh");
		if (reloaded.status === "fresh") expect(reloaded.inherited).toEqual(inheritedRows);
		// The exported one-shot helper stays stateless: it negotiates from scratch each call.
		await describeWithFallback(client, project);
		expect(client.calls.slice(4)).toEqual(["details", "inherited"]);
	});

	test("status 0, other 404 codes, 503s and denials never fall back", async () => {
		for (const error of [
			httpError(0, "UNEXPECTED_RESPONSE"),
			httpError(404, "NOT_FOUND"),
			httpError(503, "HIERARCHY_UNAVAILABLE"),
			new TypeError("offline"),
		]) {
			expect(isUnknownDescriptionOperation(error)).toBe(false);
			const client = base();
			client.describeAccessDetails = async () => {
				client.calls.push("details");
				throw error;
			};
			await expect(describeWithFallback(client, project)).rejects.toBe(error);
			expect(client.calls).toEqual(["details"]);
		}
		// A denial from the preferred read is the answer; no older read is tried.
		const client = base();
		client.describeAccessDetails = async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		await expect(describeWithFallback(client, project)).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(client.calls).toEqual([]);
		// The last method tried reports its own error through the store.
		const failing = base();
		failing.describeAccessDetails = async () => {
			throw httpError(404, "UNKNOWN_OPERATION");
		};
		failing.describeAccess = async () => {
			throw httpError(503, "POLICY_UNAVAILABLE");
		};
		await expect(
			createSharingAccessStore({ client: failing, actions }).load(scope, project),
		).resolves.toEqual({ status: "unavailable", code: "POLICY_UNAVAILABLE" });
	});

	test("the released Better Auth router's empty 404 falls back through the real client", async () => {
		const fixture = createFixture();
		const handler = createSharingHandler({
			sharing: fixture.sharing,
			basePath: "/api/sharing",
			getContext: () => fixture.context(owner),
		});
		const client = createSharingClient({
			baseUrl: "http://app.test/api/sharing",
			fetch: (input, init) => {
				// The released router has no details endpoint: an empty 404, which the real client
				// classifies as UNEXPECTED_RESPONSE. Every other operation reaches the real handler.
				if (String(input).includes("sharing.describeAccessDetails")) {
					return Promise.resolve(new Response(null, { status: 404 }));
				}
				return handler(new Request(input, init));
			},
		});
		const store = createSharingAccessStore({ client, actions });
		const state = await store.load(scope, project);
		expect(state.status).toBe("fresh");
		if (state.status === "fresh") expect(state.inherited).toEqual([]);
	});

	test("a stale direct revision still refuses hints through permissions", async () => {
		const client = base();
		client.describeAccessDetails = async () =>
			described({ direct: { ...direct, sharingRevision: "9" }, inherited: inheritedRows });
		const store = createSharingAccessStore({ client, actions });
		await expect(store.load(scope, project)).resolves.toEqual({
			status: "unavailable",
			code: "REVISION_MISMATCH",
		});
	});
});

describe("cache states", () => {
	test("forced refreshes notify every listener with one distinct token before any access answer", async () => {
		const store = createSharingAccessStore({ client: scriptedClient(), actions });
		const key = scopeKey(scope, project);
		const first: (object | undefined)[] = [];
		const second: (object | undefined)[] = [];
		store.subscribe(key, (token) => first.push(token));
		store.subscribe(key, (token) => second.push(token));
		const older = store.invalidate(scope, project);
		const later = store.invalidate(scope, project);
		expect(first).toHaveLength(2);
		expect(first[0]).toBeDefined();
		expect(first[1]).toBeDefined();
		expect(first[1]).not.toBe(first[0]);
		expect(second[0]).toBe(first[0]);
		expect(second[1]).toBe(first[1]);
		await Promise.all([older, later]);
		expect(first).toHaveLength(3);
		expect(first[2]).toBeUndefined();
	});

	test("an interrupted access retry only runs for the current, watched read", async () => {
		const retries: (() => void)[] = [];
		const interruption = new Error("verifying");
		let reads = 0;
		const client: SharingKitClient = {
			...scriptedClient(),
			async describeAccess() {
				reads += 1;
				throw interruption;
			},
			retryInterruptedAccess(error, retry) {
				if (error === interruption) retries.push(retry);
			},
		};
		const store = createSharingAccessStore({ client, actions });
		const unsubscribe = store.subscribe(scopeKey(scope, project), () => {});
		await store.load(scope, project);
		await store.load(scope, project);
		expect(retries).toHaveLength(2);
		retries[0]?.();
		expect(reads).toBe(2);
		retries[1]?.();
		retries[1]?.();
		expect(reads).toBe(3);
		await store.load(scope, project);
		expect(retries).toHaveLength(3);
		unsubscribe();
		retries[2]?.();
		expect(reads).toBe(3);
	});

	test("stale after freshForMs, hints dropped to no_hint while re-reading", async () => {
		const { client } = live(owner);
		let now = 1_000;
		const store = createSharingAccessStore({ client, actions, freshForMs: 50, now: () => now });
		await store.load(scope, project);
		const gate = deferred<undefined>();
		const slow: SharingKitClient = {
			...client,
			describeAccess: async (input) => {
				await gate.promise;
				return client.describeAccess(input);
			},
		};
		const slowStore = createSharingAccessStore({ client: slow, actions, now: () => now });
		gate.resolve(undefined);
		await slowStore.load(scope, project);
		const reload = slowStore.invalidate(scope, project);
		const during = slowStore.get(scopeKey(scope, project));
		expect(during.status).toBe("stale");
		if (during.status === "stale") expect(during.hints.members).toBe("no_hint");
		await reload;
		now += 10;
		expect(slowStore.get(scopeKey(scope, project)).status).toBe("fresh");
	});

	test("an answer older than freshForMs by the supplied clock is never fresh, timer or not", async () => {
		let reads = 0;
		let clock = 1_000_000;
		const client: SharingKitClient = {
			describeAccess: async ({ resource }) => {
				reads += 1;
				return {
					ok: true,
					code: "DESCRIBED",
					access: {
						resource,
						sharingRevision: "1",
						owner: {
							subject: { type: "user", id: "owner" },
							createdAt: new Date(0),
							createdBy: { type: "user", id: "owner" },
						},
						members: [],
					},
				};
			},
			permissions: async ({ resource }) => ({
				ok: true,
				code: "EVALUATED",
				permissions: {
					resource,
					sharingRevision: "1",
					allowed: { manage_members: true },
					decisions: { manage_members: { allowed: true } },
				},
			}),
			execute: async () => ({ ok: false, code: "FORBIDDEN" }),
			auditHistory: async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }),
		};
		const store = createSharingAccessStore({
			client,
			actions,
			freshForMs: 30_000,
			now: () => clock,
		});
		const key = scopeKey(scope, project);
		let notified = 0;
		const unsubscribe = store.subscribe(key, () => {
			notified += 1;
		});
		const loaded = await store.load(scope, project);
		expect(loaded).toMatchObject({ status: "fresh", hints: { members: "allowed" } });
		const afterLoad = notified;
		// Within the window: the same fresh snapshot, reused without a read.
		clock += 30_000;
		expect(store.get(key)).toBe(loaded);
		expect(await store.load(scope, project)).toBe(loaded);
		expect(reads).toBe(1);
		// Five minutes later by the clock, long before the 30 s timer could have run in this test.
		clock += 5 * 60_000;
		const snapshot = store.get(key);
		expect(snapshot).toMatchObject({
			status: "stale",
			hints: { members: "no_hint" },
			lastHints: { members: "allowed" },
		});
		// Referentially stable for useSyncExternalStore, and reading it started no request.
		expect(store.get(key)).toBe(snapshot);
		expect(reads).toBe(1);
		await Promise.resolve();
		expect(notified).toBe(afterLoad + 1);
		// A load does not reuse the aged answer: it re-reads.
		const reloaded = await store.load(scope, project);
		expect(reloaded).toMatchObject({ status: "fresh", hints: { members: "allowed" } });
		expect(reads).toBe(2);
		// A clock earlier than the answer cannot show it is young enough.
		clock -= 1;
		expect(store.get(key).status).toBe("stale");
		unsubscribe();
		store.clear();
	});

	test("freshForMs 0: stale right after the read, re-read in the background without a hot loop", async () => {
		const { client } = live(owner);
		let reads = 0;
		const counting: SharingKitClient = {
			...client,
			describeAccessDetails: (input) => {
				reads += 1;
				return client.describeAccessDetails(input);
			},
			describeAccess: (input) => {
				reads += 1;
				return client.describeAccess(input);
			},
		};
		let clock = 5_000;
		const store = createSharingAccessStore({
			client: counting,
			actions,
			freshForMs: 0,
			now: () => clock,
		});
		const key = scopeKey(scope, project);
		const unsubscribe = store.subscribe(key, () => {
			// A subscriber that reads its snapshot on every notification, as React does.
			store.get(key);
		});
		expect((await store.load(scope, project)).status).toBe("fresh");
		clock += 1;
		expect(store.get(key).status).toBe("stale");
		await new Promise((resolve) => setTimeout(resolve, 300));
		// The expiry timer ran, but the background re-read waits at least a second.
		expect(reads).toBe(1);
		expect(store.get(key).status).toBe("stale");
		await new Promise((resolve) => setTimeout(resolve, 900));
		expect(reads).toBe(2);
		unsubscribe();
		store.clear();
	});

	for (const [label, freshForMs] of [
		["25 days", 25 * 86_400_000],
		["30 days", 30 * 86_400_000],
		["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER],
	] as const)
		test(`freshForMs ${label}: past the longest timer, the answer stays fresh and is not re-read`, async () => {
			const { client } = live(owner);
			let reads = 0;
			const store = createSharingAccessStore({
				client: {
					...client,
					permissions: (input) => {
						reads += 1;
						return client.permissions(input);
					},
				},
				actions,
				freshForMs,
			});
			const key = scopeKey(scope, project);
			const unsubscribe = store.subscribe(key, () => {});
			await store.load(scope, project);
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(reads).toBe(1);
			expect(store.get(key).status).toBe("fresh");
			unsubscribe();
			store.clear();
		});

	test("a freshForMs past the longest timer runs its full length in capped steps", async () => {
		const { client } = live(owner);
		const native = globalThis.setTimeout;
		const armed: { readonly run: () => void; readonly ms: number }[] = [];
		const store = createSharingAccessStore({
			client,
			actions,
			freshForMs: 30 * 86_400_000,
			now: () => 5_000,
		});
		const key = scopeKey(scope, project);
		try {
			globalThis.setTimeout = ((run: () => void, ms: number) => {
				if (ms <= 86_400_000) return native(run, ms);
				armed.push({ run, ms });
				return armed.length;
			}) as never;
			await store.load(scope, project);
			expect(armed.map(({ ms }) => ms)).toEqual([2_147_483_647]);
			armed[0]?.run();
			expect(armed.map(({ ms }) => ms)).toEqual([2_147_483_647, 444_516_353]);
			expect(store.get(key).status).toBe("fresh");
			armed[1]?.run();
			expect(store.get(key).status).toBe("stale");
		} finally {
			globalThis.setTimeout = native;
			store.clear();
		}
	});

	test("freshForMs that is not a finite, non-negative number is refused", () => {
		const { client } = live(owner);
		for (const freshForMs of [Number.POSITIVE_INFINITY, Number.NaN, -1])
			expect(() => createSharingAccessStore({ client, actions, freshForMs })).toThrow(RangeError);
	});

	test("a late timer after the clock already expired the answer still re-reads once", async () => {
		const { client } = live(owner);
		let reads = 0;
		const counting: SharingKitClient = {
			...client,
			describeAccessDetails: (input) => {
				reads += 1;
				return client.describeAccessDetails(input);
			},
			describeAccess: (input) => {
				reads += 1;
				return client.describeAccess(input);
			},
		};
		let clock = 5_000;
		const store = createSharingAccessStore({
			client: counting,
			actions,
			freshForMs: 1_000,
			now: () => clock,
		});
		const key = scopeKey(scope, project);
		const unsubscribe = store.subscribe(key, () => {});
		await store.load(scope, project);
		clock += 10_000;
		// Consumed as stale before the timer fired.
		expect(store.get(key).status).toBe("stale");
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(reads).toBe(2);
		expect(store.get(key).status).toBe("fresh");
		unsubscribe();
		store.clear();
	});

	test("denied and unavailable never show an earlier answer", async () => {
		const denying: SharingKitClient = {
			describeAccess: async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }),
			permissions: async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }),
			execute: async () => ({ ok: false, code: "FORBIDDEN" }),
			auditHistory: async () => ({ ok: false, code: "NOT_FOUND_OR_DENIED" }),
		};
		expect(
			await createSharingAccessStore({ client: denying, actions }).load(scope, project),
		).toEqual({
			status: "denied",
		});
		const failing: SharingKitClient = {
			...denying,
			describeAccess: () => Promise.reject(new TypeError("offline")),
		};
		expect(
			await createSharingAccessStore({ client: failing, actions }).load(scope, project),
		).toEqual({
			status: "unavailable",
			code: "NETWORK",
		});
	});

	test("entries are isolated per scope; retain drops other scopes", async () => {
		const { client } = live(owner);
		const store = createSharingAccessStore({ client, actions });
		await store.load(scope, project);
		const otherPolicy = { ...scope, policy: "p2" };
		expect(store.get(scopeKey(otherPolicy, project)).status).toBe("loading");
		await store.load(otherPolicy, project);
		store.retain(otherPolicy);
		expect(store.get(scopeKey(scope, project)).status).toBe("loading");
		expect(store.get(scopeKey(otherPolicy, project)).status).toBe("fresh");
	});
});

describe("a superseded load starts no further read", () => {
	const later = { type: "project", id: "project_2" };
	const other = { ...scope, actor: "user:other" };
	const key = scopeKey(scope, project);
	const details = (resource: SharingResource, sharingRevision = "1") =>
		({
			ok: true,
			code: "DESCRIBED",
			access: { direct: { resource, sharingRevision, members: [] }, inherited: [] },
		}) as never;

	/** Every read is logged as `operation:resource`; details reads of `project` wait for a gate. */
	function gated() {
		const calls: string[] = [];
		const gates: Deferred<never>[] = [];
		const client: SharingKitClient = {
			...scriptedClient(),
			describeAccessDetails: ({ resource }) => {
				calls.push(`details:${resource.id}`);
				if (resource.id !== project.id) return Promise.resolve(details(resource));
				const gate = deferred<never>();
				gates.push(gate);
				return gate.promise;
			},
			describeInheritedAccess: async ({ resource }) => {
				calls.push(`inherited:${resource.id}`);
				return details(resource);
			},
			describeAccess: async ({ resource }) => {
				calls.push(`describe:${resource.id}`);
				return { ok: false, code: "NOT_FOUND_OR_DENIED" };
			},
			permissions: async ({ resource }) => {
				calls.push(`permissions:${resource.id}`);
				return {
					ok: true,
					code: "EVALUATED",
					permissions: { resource, sharingRevision: "1", allowed: {}, decisions: {} },
				};
			},
		};
		return { client, calls, gates };
	}

	/** Supersede the load of `project` in `scope`; returns the scope a later load may use. */
	const supersede: Record<string, (store: SharingAccessStore) => SharingScope> = {
		"retain of another scope": (store) => {
			store.retain(other);
			return other;
		},
		clear: (store) => {
			store.clear();
			return scope;
		},
		"a forced load": (store) => {
			void store.load(scope, project, { force: true });
			return scope;
		},
	};

	/** Load, supersede, answer the superseded read with `answer`, then load `later`. */
	async function run(
		replace: (store: SharingAccessStore) => SharingScope,
		answer: (gate: Deferred<never>) => void,
	) {
		const { client, calls, gates } = gated();
		const store = createSharingAccessStore({ client, actions });
		let notified = 0;
		store.subscribe(key, () => {
			notified += 1;
		});
		const first = store.load(scope, project);
		const scopeNow = replace(store);
		const before = { calls: calls.length, notified };
		answer(gates[0] as Deferred<never>);
		expect(await first).toEqual({ status: "loading" });
		expect(calls.slice(before.calls)).toEqual([]);
		expect(notified).toBe(before.notified);
		expect((await store.load(scopeNow, later)).status).toBe("fresh");
		return calls.slice(before.calls);
	}

	for (const [how, replace] of Object.entries(supersede)) {
		test(`${how}: a typed UNKNOWN_OPERATION stops there, and is remembered`, async () => {
			expect(
				await run(replace, (gate) => gate.reject(httpError(404, "UNKNOWN_OPERATION"))),
			).toEqual(["inherited:project_2", "permissions:project_2"]);
		});

		test(`${how}: an ambiguous empty 404 stops there, and is not remembered`, async () => {
			expect(
				await run(replace, (gate) => gate.reject(httpError(404, "UNEXPECTED_RESPONSE"))),
			).toEqual(["details:project_2", "permissions:project_2"]);
		});

		test(`${how}: a revision mismatch is not retried`, async () => {
			expect(await run(replace, (gate) => gate.resolve(details(project, "9")))).toEqual([
				"details:project_2",
				"permissions:project_2",
			]);
		});
	}

	test("superseded during the second preferred read: the original read is not started", async () => {
		const { client, calls, gates } = gated();
		const inherited = deferred<never>();
		client.describeInheritedAccess = ({ resource }) => {
			calls.push(`inherited:${resource.id}`);
			return inherited.promise;
		};
		const store = createSharingAccessStore({ client, actions });
		const first = store.load(scope, project);
		gates[0]?.reject(httpError(404, "UNKNOWN_OPERATION"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const started = ["details:project_1", "permissions:project_1", "inherited:project_1"];
		expect(calls).toEqual(started);
		store.clear();
		inherited.reject(httpError(404, "UNKNOWN_OPERATION"));
		await first;
		expect(calls).toEqual(started);
	});

	test("superseded by a listener before its first read: nothing is read", async () => {
		const { client, calls, gates } = gated();
		const store = createSharingAccessStore({ client, actions });
		const loaded = store.load(scope, project);
		gates[0]?.resolve(details(project));
		await loaded;
		const before = calls.length;
		const unsubscribe = store.subscribe(key, () => {
			unsubscribe();
			store.retain(other);
		});
		expect(await store.invalidate(scope, project)).toEqual({ status: "loading" });
		expect(calls).toHaveLength(before);
	});

	/** What follows the failed load of `project` before its description read settles. */
	const following: Record<
		string,
		((store: SharingAccessStore) => Promise<{ readonly status: string }>) | undefined
	> = {
		"on its own": undefined,
		"before a new load": (store) => store.load(scope, project),
		"before an invalidate": (store) => store.invalidate(scope, project),
	};

	/** Fail `permissions` first, start `next`, then reject the orphaned details read with `code`. */
	async function orphan(
		next: ((store: SharingAccessStore) => Promise<{ readonly status: string }>) | undefined,
		code: string,
	) {
		const { client, calls, gates } = gated();
		const { permissions } = client;
		const refused = deferred<never>();
		client.permissions = (input) => {
			client.permissions = permissions;
			calls.push(`permissions:${input.resource.id}`);
			return refused.promise;
		};
		const store = createSharingAccessStore({ client, actions });
		const failed = store.load(scope, project);
		refused.reject(httpError(503, "UNAVAILABLE"));
		expect(await failed).toEqual({ status: "unavailable", code: "UNAVAILABLE" });
		const replacement = next?.(store);
		const attempt = ["details:project_1", "permissions:project_1"];
		const started = replacement === undefined ? attempt : [...attempt, ...attempt];
		expect(calls).toEqual(started);

		gates[0]?.reject(httpError(404, code));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(calls).toEqual(started);
		if (replacement !== undefined) {
			gates[1]?.resolve(details(project));
			expect((await replacement).status).toBe("fresh");
		}
		expect((await store.load(scope, later)).status).toBe("fresh");
		return calls.slice(started.length);
	}

	for (const [when, next] of Object.entries(following)) {
		test(`permissions failed first, ${when}: a late UNKNOWN_OPERATION stops there, and is remembered`, async () => {
			expect(await orphan(next, "UNKNOWN_OPERATION")).toEqual([
				"inherited:project_2",
				"permissions:project_2",
			]);
		});

		test(`permissions failed first, ${when}: a late ambiguous 404 stops there, and is not remembered`, async () => {
			expect(await orphan(next, "UNEXPECTED_RESPONSE")).toEqual([
				"details:project_2",
				"permissions:project_2",
			]);
		});
	}

	for (const [code, remembered] of [
		["UNKNOWN_OPERATION", true],
		["UNEXPECTED_RESPONSE", false],
	] as const) {
		test(`permissions and then details fail in one turn: a 404 ${code} stops there, and is ${remembered ? "" : "not "}remembered`, async () => {
			const { client, calls, gates } = gated();
			const { permissions } = client;
			const refused = deferred<never>();
			client.permissions = ({ resource }) => {
				calls.push(`permissions:${resource.id}`);
				return refused.promise;
			};
			const store = createSharingAccessStore({ client, actions });
			const failed = store.load(scope, project);
			// Nothing is awaited between the two, so no microtask runs before both have failed.
			refused.reject(httpError(503, "UNAVAILABLE"));
			gates[0]?.reject(httpError(404, code));
			expect(await failed).toEqual({ status: "unavailable", code: "UNAVAILABLE" });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(calls).toEqual(["details:project_1", "permissions:project_1"]);

			client.permissions = permissions;
			expect((await store.load(scope, later)).status).toBe("fresh");
			expect(calls.slice(2)).toEqual([
				remembered ? "inherited:project_2" : "details:project_2",
				"permissions:project_2",
			]);
		});
	}

	/** Cache an answer, hold a forced re-read of it, then have a listener throw out of `replace`. */
	async function interrupted(replace: (store: SharingAccessStore) => unknown) {
		const { client, calls, gates } = gated();
		const store = createSharingAccessStore({ client, actions });
		const loaded = store.load(scope, project);
		gates[0]?.resolve(details(project));
		expect((await loaded).status).toBe("fresh");
		const held = store.load(scope, project, { force: true });
		const unsubscribe = store.subscribe(key, () => {
			throw new Error("listener");
		});
		expect(() => replace(store)).toThrow("listener");
		unsubscribe();
		const seen: string[] = [];
		store.subscribe(key, () => seen.push(store.get(key).status));
		return { store, calls, gates, held, seen };
	}

	for (const [how, replace] of [
		["an invalidate", (store: SharingAccessStore) => store.invalidate(scope, project)],
		["a forced load", (store: SharingAccessStore) => store.load(scope, project, { force: true })],
	] as const) {
		test(`a listener that throws out of ${how}: the read it replaced does not publish`, async () => {
			const { store, gates, held, seen } = await interrupted(replace);
			gates[1]?.resolve(details(project));
			expect((await held).status).toBe("stale");
			expect(store.get(key).status).toBe("stale");
			expect(seen).toEqual([]);
		});

		test(`a listener that throws out of ${how}: the next load reads again`, async () => {
			const { store, calls, gates, held, seen } = await interrupted(replace);
			const before = calls.length;
			const next = store.load(scope, project);
			expect(calls.slice(before)).toEqual(["details:project_1", "permissions:project_1"]);
			gates[1]?.resolve(details(project));
			expect((await held).status).toBe("stale");
			expect(seen).not.toContain("fresh");
			gates[2]?.resolve(details(project));
			expect((await next).status).toBe("fresh");
			expect(store.get(key).status).toBe("fresh");
		});
	}

	test("a listener that loads while a load begins does not share its turn to publish", async () => {
		const { client, gates } = gated();
		const store = createSharingAccessStore({ client, actions });
		const loaded = store.load(scope, project);
		gates[0]?.resolve(details(project));
		await loaded;
		let inner: Promise<unknown> | undefined;
		const unsubscribe = store.subscribe(key, () => {
			unsubscribe();
			inner = store.load(scope, project);
		});
		const outer = store.invalidate(scope, project);
		gates[1]?.reject(httpError(503, "UNAVAILABLE"));
		await inner;
		expect(store.get(key).status).toBe("stale");
		gates[2]?.resolve(details(project));
		expect((await outer).status).toBe("fresh");
	});

	test("a load that is still current retries a revision mismatch, then fails closed", async () => {
		const { client, calls, gates } = gated();
		const store = createSharingAccessStore({ client, actions });
		const loading = store.load(scope, project);
		gates[0]?.resolve(details(project, "9"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		gates[1]?.resolve(details(project, "9"));
		expect(await loading).toEqual({ status: "unavailable", code: "REVISION_MISMATCH" });
		const attempt = ["details:project_1", "permissions:project_1"];
		expect(calls).toEqual([...attempt, ...attempt]);
	});
});

describe("a hidden store starts no read", () => {
	const key = scopeKey(scope, project);
	const described = (sharingRevision: string) =>
		({
			ok: true,
			code: "DESCRIBED",
			access: { direct: { resource: project, sharingRevision, members: [] }, inherited: [] },
		}) as never;

	/** A store with a visibility switch, whose first details and `permissions` reads are held. */
	function hideable() {
		const calls: string[] = [];
		const deferrals: string[] = [];
		const view = { visible: true, policy: scope.policy };
		const [details, permissions] = [deferred<never>(), deferred<undefined>()];
		const count = (name: string) => calls.filter((call) => call === name).length;
		const client: SharingKitClient = {
			...scriptedClient(),
			describeAccessDetails: async () => {
				calls.push("details");
				return count("details") === 1 ? details.promise : described("1");
			},
			describeInheritedAccess: async () => {
				calls.push("inherited");
				return described("1");
			},
			describeAccess: async () => {
				calls.push("describe");
				return { ok: false, code: "NOT_FOUND_OR_DENIED" };
			},
			permissions: async ({ resource }) => {
				calls.push("permissions");
				if (count("permissions") === 1) await permissions.promise;
				return {
					ok: true,
					code: "EVALUATED",
					permissions: { resource, sharingRevision: "1", allowed: {}, decisions: {} },
				};
			},
		};
		const store = createSharingAccessStore(
			withAccessVisibility(
				{ client, actions },
				{
					canRefresh: (at) => view.visible && at.policy === view.policy,
					onDeferredRefresh: (at, resource) => void deferrals.push(scopeKey(at, resource)),
				},
			),
		);
		return { store, calls, deferrals, view, details, permissions };
	}

	for (const [ending, end, next] of [
		[
			"an unknown details operation",
			(gate: Deferred<never>) => gate.reject(httpError(404, "UNKNOWN_OPERATION")),
			"inherited",
		],
		["a revision mismatch", (gate: Deferred<never>) => gate.resolve(described("9")), "details"],
	] as const) {
		test(`${ending} while hidden is not followed up, and a later load reads again`, async () => {
			const { store, calls, deferrals, view, details, permissions } = hideable();
			const loading = store.load(scope, project);
			view.visible = false;
			end(details);
			permissions.resolve(undefined);
			expect(await loading).toEqual({ status: "loading" });
			expect(calls).toEqual(["details", "permissions"]);
			expect(deferrals).toEqual([key]);
			view.visible = true;
			// Not forced: the load that was put off is no longer in flight.
			expect((await store.load(scope, project)).status).toBe("fresh");
			expect(calls.slice(2)).toEqual([next, "permissions"]);
		});
	}

	for (const [ending, end] of [
		[
			"an unknown details operation",
			(gate: Deferred<never>) => gate.reject(httpError(404, "UNKNOWN_OPERATION")),
		],
		["a revision mismatch", (gate: Deferred<never>) => gate.resolve(described("9"))],
	] as const) {
		test(`${ending} after the view moved to another scope, but before retain, is not followed up`, async () => {
			const { store, calls, deferrals, view, details, permissions } = hideable();
			const loading = store.load(scope, project);
			view.policy = "p2";
			end(details);
			permissions.resolve(undefined);
			expect(await loading).toEqual({ status: "loading" });
			expect(calls).toEqual(["details", "permissions"]);
			expect(deferrals).toEqual([key]);
			// The scope on screen is read.
			const next = { ...scope, policy: "p2" };
			store.retain(next);
			expect((await store.load(next, project)).status).toBe("fresh");
			expect(calls).toHaveLength(4);
		});
	}

	test("a store shown again before the put-off load ends reads on by itself", async () => {
		const { store, calls, deferrals, view, details, permissions } = hideable();
		const loading = store.load(scope, project);
		view.visible = false;
		details.reject(httpError(404, "UNKNOWN_OPERATION"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		view.visible = true;
		permissions.resolve(undefined);
		expect((await loading).status).toBe("fresh");
		expect(store.get(key).status).toBe("fresh");
		expect(calls).toEqual(["details", "permissions", "inherited", "permissions"]);
		expect(deferrals).toEqual([]);
	});

	test("a load asked for while hidden reads nothing, and one that needs no more reads ends", async () => {
		const { store, calls, deferrals, view, details, permissions } = hideable();
		view.visible = false;
		expect(await store.load(scope, project)).toEqual({ status: "loading" });
		expect(calls).toEqual([]);
		expect(deferrals).toEqual([key]);
		view.visible = true;
		const loading = store.load(scope, project);
		view.visible = false;
		details.resolve(described("1"));
		permissions.resolve(undefined);
		expect((await loading).status).toBe("fresh");
		expect(calls).toEqual(["details", "permissions"]);
		expect(deferrals).toEqual([key]);
	});
});

describe("retain sweeps the cache once per scope", () => {
	const other = { ...scope, actor: "user:other" };
	const resources = ["r1", "r2", "r3"].map((id) => ({ type: "project", id }));
	const [r1] = resources as [SharingResource];

	/** A store whose reads count, and are denied: an entry is `denied` until it is dropped. */
	function counted() {
		const client = scriptedClient();
		const describeAccess = spyOn(client, "describeAccess");
		const store = createSharingAccessStore({ client, actions });
		const status = (at: SharingScope, resource: SharingResource) =>
			store.get(scopeKey(at, resource)).status;
		const fill = (at: SharingScope) =>
			Promise.all(resources.map((resource) => store.load(at, resource)));
		return { store, describeAccess, status, fill };
	}

	test("the same scope is swept once; a change of any part sweeps again", async () => {
		const { store, status, fill } = counted();
		// Entries from before the first retain, in this scope and in another.
		await fill(scope);
		await fill(other);
		const compared = spyOn(scopes, "keyBelongsTo");
		try {
			store.retain(scope);
			expect(compared).toHaveBeenCalledTimes(6);
			for (const resource of resources) {
				expect(status(scope, resource)).toBe("denied");
				expect(status(other, resource)).toBe("loading");
			}

			compared.mockClear();
			for (let index = 0; index < 1_000; index += 1) store.retain({ ...scope });
			expect(compared).toHaveBeenCalledTimes(0);
			for (let index = 0; index < 1_000; index += 1) {
				store.retain({ ...scope });
				await store.load(scope, r1);
			}
			// One comparison per load, its own guard; none from a sweep of the three entries.
			expect(compared).toHaveBeenCalledTimes(1_000);

			let previous: SharingScope = scope;
			for (const change of [
				{ tenant: "tenant_b" },
				{ actor: "user:b" },
				{ policy: "p2" },
				{ context: "mfa" },
			]) {
				const changed = { ...previous, ...change };
				await fill(previous);
				compared.mockClear();
				store.retain(changed);
				expect(compared).toHaveBeenCalledTimes(3);
				expect(status(previous, r1)).toBe("loading");
				expect(await store.load(previous, r1)).toEqual({ status: "loading" });
				previous = changed;
			}
		} finally {
			compared.mockRestore();
		}
	});

	test("a listener that throws leaves the rest to the next retain of the same scope", async () => {
		const { store, status, fill } = counted();
		await fill(other);
		const unsubscribe = store.subscribe(scopeKey(other, r1), () => {
			throw new Error("listener");
		});
		expect(() => store.retain(scope)).toThrow("listener");
		expect(resources.map((resource) => status(other, resource))).toEqual([
			"loading",
			"denied",
			"denied",
		]);
		unsubscribe();
		store.retain(scope);
		expect(resources.map((resource) => status(other, resource))).toEqual([
			"loading",
			"loading",
			"loading",
		]);
	});

	test("a listener that retains and loads another scope keeps what it loaded", async () => {
		const { store, describeAccess, status, fill } = counted();
		const old = { ...scope, actor: "user:old" };
		await fill(old);
		let loaded: Promise<unknown> | undefined;
		const unsubscribe = store.subscribe(scopeKey(old, r1), () => {
			unsubscribe();
			store.retain(other);
			loaded = store.load(other, r1);
		});
		store.retain(scope);
		expect(await loaded).toEqual({ status: "denied" });
		expect(status(other, r1)).toBe("denied");
		expect(resources.map((resource) => status(old, resource))).toEqual([
			"loading",
			"loading",
			"loading",
		]);
		// The scope retained last is the one that is read.
		const reads = describeAccess.mock.calls.length;
		expect(await store.load(scope, r1)).toEqual({ status: "loading" });
		expect(describeAccess).toHaveBeenCalledTimes(reads);
	});

	test("a listener that retains another scope and then this one again leaves this one swept", async () => {
		const { store, status, fill } = counted();
		await fill(scope);
		await fill(other);
		const old = { ...scope, actor: "user:old" };
		await fill(old);
		const unsubscribe = store.subscribe(scopeKey(other, r1), () => {
			unsubscribe();
			store.retain(old);
			store.retain(scope);
			void store.load(scope, r1);
		});
		store.retain(scope);
		expect((await store.load(scope, r1)).status).toBe("denied");
		for (const resource of resources) {
			expect(status(other, resource)).toBe("loading");
			expect(status(old, resource)).toBe("loading");
		}
		const compared = spyOn(scopes, "keyBelongsTo");
		try {
			store.retain(scope);
			expect(compared).toHaveBeenCalledTimes(0);
		} finally {
			compared.mockRestore();
		}
	});
});

describe("end to end through @rolebook/server", () => {
	test("grant, unknown-safe retry and invitation against the real handler", async () => {
		const { client } = live(owner);
		const store = createMemoryIntentStore();
		const tokens: string[] = [];
		const access = createSharingAccessStore({ client, actions });
		let drop = true;
		// The first execute is applied by the server, but its answer is lost on the way back.
		const lossy: SharingKitClient = {
			...client,
			execute: async (command) => {
				const result = await client.execute(command);
				if (drop) {
					drop = false;
					throw new TypeError("connection reset");
				}
				return result;
			},
		};
		const runner = createSharingMutationRunner({
			client: lossy,
			registry: createIntentRegistry({ store, retryWindow: { serverRetentionMs: 86_400_000 } }),
			onInvitationIssued: ({ token }) => void tokens.push(token),
			onChanged: (changedScope, resource) => void access.invalidate(changedScope, resource),
		});
		const invitee = { type: "user", id: "invitee" };
		const grant = {
			kind: "grantRole",
			resource: project,
			subject: invitee,
			role: "viewer",
		} as const;
		const first = await runner.submit(scope, grant);
		expect(first.status).toBe("unknown");
		// The membership exists on the server, yet nothing re-sent it.
		const described = await client.describeAccess({ resource: project });
		expect(
			described.ok && described.access.members.some((member) => member.subject.id === "invitee"),
		).toBe(true);
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
		if (first.status !== "unknown") return;
		// An explicit retry under the same key: the server replays its committed answer.
		const retried = await runner.retry(scope, project, first.intentId);
		expect(retried).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
			sharingRevision: "2",
		});

		const invitation = await runner.submit(scope, {
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "email", email: "new@example.test" },
			role: "viewer",
			expiresAt: new Date("2025-01-08T00:00:00.000Z"),
		});
		expect(invitation).toMatchObject({
			status: "applied",
			code: "APPLIED",
			invitation: { delivery: "delivered" },
		});
		expect(tokens).toHaveLength(1);
		expect(JSON.stringify(invitation).includes(tokens[0] as string)).toBe(false);
	});
});
