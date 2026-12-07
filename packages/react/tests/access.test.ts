import { describe, expect, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import { createFixture, editor, owner, project } from "../../client/tests/fixture.js";
import { createSharingAccessStore, hintsFrom } from "../src/core/access.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry } from "../src/core/intents.js";
import { createSharingMutationRunner } from "../src/core/mutations.js";
import { scopeKey } from "../src/core/scope.js";
import { deferred, scope } from "./helpers.js";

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

describe("cache states", () => {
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

	test("a late timer after the clock already expired the answer still re-reads once", async () => {
		const { client } = live(owner);
		let reads = 0;
		const counting: SharingKitClient = {
			...client,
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
