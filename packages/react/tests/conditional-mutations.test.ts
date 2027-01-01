import { expect, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import {
	createFixture,
	editor,
	invitee,
	owner,
	project2 as resource,
} from "../../client/tests/fixture.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry, parseIntentRecord } from "../src/core/intents.js";
import { failureMessageKey } from "../src/core/messages.js";
import { createSharingMutationRunner } from "../src/core/mutations.js";
import { deferred, httpError, scope, scriptedClient } from "./helpers.js";

const grant = { kind: "grantRole", resource, subject: invitee, role: "viewer" } as const;
const r1 = { ...grant, expectedSharingRevision: "r1" };
const r2 = { ...grant, expectedSharingRevision: "r2" };
const retryWindow = { serverRetentionMs: 86400000 };

async function setup(loss?: "before" | "after") {
	const fixture = createFixture();
	const context = fixture.context(owner);
	const sharing = fixture.sharing.forTenant(context);
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => context,
	});
	const requests: string[] = [];
	const client = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: async (url, init) => {
			requests.push(url.slice(url.lastIndexOf("/") + 1));
			const interrupt = loss;
			loss = undefined;
			if (interrupt === "before") throw new Error("offline");
			const answer = await handler(new Request(url, init));
			if (interrupt === "after") throw new Error("response lost");
			return answer;
		},
	});
	const store = createMemoryIntentStore();
	let saved: string | undefined;
	const reload = () =>
		createSharingMutationRunner({
			client,
			registry: createIntentRegistry({ store, retryWindow: { serverRetentionMs: 86400000 } }),
			retryCommands: {
				save: (_, command) => {
					saved = JSON.stringify(command);
				},
				load: () => saved && JSON.parse(saved),
				delete: () => {
					saved = undefined;
				},
			},
		});
	async function read() {
		const result = await sharing.describeAccess({ resource });
		if (!result.ok) throw new Error("fixture unavailable");
		return result.access;
	}
	const conditional = { ...grant, expectedSharingRevision: (await read()).sharingRevision };
	return {
		client,
		reload,
		requests,
		conditional,
		store,
		replaceSaved: (command: unknown) => {
			saved = JSON.stringify(command);
		},
		members: async () => (await read()).members.map((m) => m.subject.id).sort(),
		async advance() {
			expect(
				(await sharing.execute({ ...grant, subject: editor, idempotencyKey: "other" })).ok,
			).toBe(true);
		},
	};
}

test("a stale grant reaches the conditional operation and applies nothing", async () => {
	const t = await setup();
	await t.advance();
	expect(await t.reload().submit(scope, t.conditional)).toMatchObject({
		status: "not_applied",
		code: "SHARING_REVISION_CHANGED",
	});
	expect(t.requests).toEqual(["sharing.executeIfUnchanged"]);
	expect(await t.members()).toEqual(["editor"]);
	expect(failureMessageKey("SHARING_REVISION_CHANGED")).toBe("error.SHARING_REVISION_CHANGED");
});

test("a restored conditional retry retains the original revision after an intervening write", async () => {
	const t = await setup("before");
	const first = await t.reload().submit(scope, t.conditional);
	if (first.status !== "unknown") throw new Error(first.status);
	await t.advance();
	expect(await t.reload().retry(scope, resource, first.intentId)).toMatchObject({
		status: "unknown",
		code: "RETRY_REFUSED",
		retryRefusedCode: "SHARING_REVISION_CHANGED",
	});
	expect(t.requests).toEqual([
		"sharing.executeIfUnchanged",
		"sharing.permissions",
		"sharing.executeIfUnchanged",
	]);
	expect(await t.members()).toEqual(["editor"]);
});

test("a committed conditional retry gets the original acknowledgement", async () => {
	const t = await setup("after");
	const first = await t.reload().submit(scope, t.conditional);
	if (first.status !== "unknown") throw new Error(first.status);
	expect(await t.reload().retry(scope, resource, first.intentId)).toMatchObject({
		status: "applied",
		code: "ALREADY_APPLIED",
	});
	expect(t.requests.at(-1)).toBe("sharing.executeIfUnchanged");
	expect(await t.members()).toEqual(["invitee"]);
});

test("a missing or changed precondition cannot weaken a retry, even after reloading", async () => {
	const t = await setup("before");
	const runner = t.reload();
	const first = await runner.submit(scope, t.conditional);
	if (first.status !== "unknown") throw new Error(first.status);
	const id = first.intentId;
	const original = await t.store.read(id);
	if (!original) throw new Error("missing intent");
	const record = JSON.parse(original);
	expect(record.revisionDigest).toMatch(/^[a-f0-9]{64}$/);
	expect(record.expectedSharingRevision).toBeUndefined();
	expect(
		parseIntentRecord(id, JSON.stringify({ ...record, revisionDigest: "bad" })),
	).toBeUndefined();
	expect(
		parseIntentRecord(id, JSON.stringify({ ...record, revisionDigest: undefined })),
	).toBeUndefined();
	for (const command of [grant, { ...grant, expectedSharingRevision: "other" }]) {
		for (const page of [runner, t.reload()]) {
			expect(await page.retry(scope, resource, id, { command })).toMatchObject({
				reason: "COMMAND_MISMATCH",
			});
		}
		t.replaceSaved(command);
		expect(await t.reload().retry(scope, resource, id)).toMatchObject({
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
	}
	expect(t.requests).toHaveLength(1);
	expect(await t.store.read(id)).toBe(original);
	expect(await t.reload().retry(scope, resource, id, { command: t.conditional })).toMatchObject({
		status: "applied",
	});
});

test("a second submit cannot replace the original in-page precondition", async () => {
	const t = await setup("before");
	const runner = t.reload();
	const first = await runner.submit(scope, t.conditional);
	if (first.status !== "unknown") throw new Error(first.status);
	expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	t.replaceSaved(grant);
	expect(await runner.retry(scope, resource, first.intentId)).toMatchObject({ status: "applied" });
	expect(t.requests.at(-1)).toBe("sharing.executeIfUnchanged");
});

test("unconditional records retain their original format and remain retryable after reload", async () => {
	const t = await setup("before");
	const first = await t.reload().submit(scope, grant);
	if (first.status !== "unknown") throw new Error(first.status);
	const stored = JSON.parse((await t.store.read(first.intentId)) ?? "null");
	expect(stored.v).toBe(1);
	expect(Object.hasOwn(stored, "revisionDigest")).toBe(false);
	expect(await t.reload().retry(scope, resource, first.intentId)).toMatchObject({
		status: "applied",
	});
	expect(t.requests.at(-1)).toBe("sharing.execute");
});

test("after a peer settles the first key, retries use the new key's revision", async () => {
	const store = createMemoryIntentStore();
	const client = scriptedClient(Array.from({ length: 3 }, () => httpError(0, "TIMEOUT")));
	const runner = createSharingMutationRunner({
		client,
		registry: createIntentRegistry({ store, retryWindow }),
	});
	const peer = createSharingMutationRunner({
		client,
		registry: createIntentRegistry({ store, retryWindow }),
		resolveOutcome: () => "not_applied",
	});
	const first = await runner.submit(scope, r1);
	if (first.status !== "unknown") throw new Error(first.status);
	const { intentId } = first;
	expect(await peer.reconcile(scope, resource, intentId)).toMatchObject({ status: "not_applied" });
	expect(await runner.submit(scope, r2)).toMatchObject({ status: "unknown", intentId });
	expect(await runner.retry(scope, resource, intentId)).toMatchObject({ status: "unknown" });
	expect(await runner.submit(scope, r2)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(await runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(client.sent[0]).toMatchObject(r1);
	expect(client.sent[1]).toMatchObject(r2);
	expect(client.sent[1]).not.toMatchObject({
		idempotencyKey: (client.sent[0] as { idempotencyKey: string }).idempotencyKey,
	});
	expect(client.sent.slice(2)).toEqual([client.sent[1], client.sent[1]]);
});

test("undoing an overlapping admission restores the sent command's revision", async () => {
	const store = createMemoryIntentStore();
	const registry = createIntentRegistry({ store, retryWindow });
	const sent = deferred<undefined>();
	const answer = deferred<never>();
	const admitted = deferred<undefined>();
	const resume = deferred<undefined>();
	const client = scriptedClient([answer.promise]);
	let active = true;
	const runner = createSharingMutationRunner({
		isActive: () => active,
		client: {
			...client,
			execute(command) {
				sent.resolve(undefined);
				return client.execute(command);
			},
		},
		registry: {
			...registry,
			async begin(input) {
				const result = await registry.begin(input);
				if (result.projected.expectedSharingRevision === "r2") {
					admitted.resolve(undefined);
					await resume.promise;
				}
				return result;
			},
		},
	});
	// Simulate a reload. Only the explicit retry knows the original command.
	const { record } = await registry.begin({ scope, command: r1 });
	const { intentId, idempotencyKey } = record;
	await registry.transition(intentId, idempotencyKey, (current) => ({
		...current,
		status: "unknown",
	}));
	const first = runner.retry(scope, resource, intentId, { command: r1 });
	await sent.promise;
	await store.update(intentId, () => null);
	const replacement = runner.submit(scope, r2);
	await admitted.promise;
	// The first attempt now relies on the unsent replacement as its only fence.
	answer.reject(httpError(0, "TIMEOUT"));
	expect(await first).toMatchObject({ status: "unknown", intentId });
	active = false;
	resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	active = true;
	expect(await runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(client.sent[0]).toMatchObject(r1);
	expect(client.sent).toEqual([client.sent[0], client.sent[0]]);
});

async function startWithRepeatedKey(
	mode: "normal" | "hookless" | "unguarded" | "hookless and unguarded" | "sent" = "normal",
	overlap = false,
) {
	const store = createMemoryIntentStore();
	const now = () => state.time;
	const registry = createIntentRegistry({ store, retryWindow, newKey: () => "K", now });
	const secondSent = deferred<undefined>();
	const secondAnswer = deferred<never>();
	const sent = deferred<undefined>();
	const answer = deferred<never>();
	const admitted = deferred<undefined>();
	const resume = deferred<undefined>();
	const client = scriptedClient(
		overlap
			? [answer.promise, secondAnswer.promise]
			: mode === "sent"
				? [answer.promise, httpError(0, "TIMEOUT")]
				: [answer.promise],
	);
	const state: {
		time: number;
		active: boolean;
		failUndo: boolean;
		beforeUndo?: () => Promise<void>;
		beforePreserve?: () => Promise<void>;
		afterPreserve?: () => void | Promise<void>;
	} = { time: 300, active: true, failUndo: false };
	const runner = createSharingMutationRunner({
		isActive: () => state.active,
		now,
		resolveOutcome: () => "not_applied",
		client: {
			...client,
			execute(command) {
				if (client.sent.length === 1) secondSent.resolve(undefined);
				sent.resolve(undefined);
				return client.execute(command);
			},
		},
		registry: {
			...registry,
			async begin(input) {
				const result = await registry.begin(
					(mode === "hookless" || mode === "hookless and unguarded") && "projected" in input
						? { scope: input.scope, projected: input.projected }
						: input,
				);
				if (result.admitted && client.sent.length === (overlap ? 2 : 1)) {
					admitted.resolve(undefined);
					await resume.promise;
				}
				return result;
			},
			async preserve(record, at) {
				if (state.beforePreserve) await state.beforePreserve();
				const result = await registry.preserve(
					mode === "unguarded" || mode === "hookless and unguarded" ? { ...record } : record,
					at,
				);
				if (state.afterPreserve) await state.afterPreserve();
				return result;
			},
			async transition(...args) {
				if (state.beforeUndo) await state.beforeUndo();
				if (state.failUndo) throw new Error("undo unavailable");
				return registry.transition(...args);
			},
		},
	});
	const first = runner.submit(scope, r1);
	await sent.promise;
	const [record] = await registry.list(scope, resource);
	if (!record?.revisionDigest) throw new Error("missing original revision");
	return {
		store,
		registry,
		runner,
		client,
		state,
		first,
		record,
		answer,
		admitted,
		resume,
		secondSent,
		secondAnswer,
	};
}

for (const [kind, command] of [
	["unconditional", grant],
	["conditional", r2],
] as const) {
	for (const mode of [
		"normal",
		"hookless",
		"unguarded",
		"hookless and unguarded",
		"undo fails before timeout",
		"undo fails after timeout",
	] as const) {
		test(`cancelling the ${kind} replacement with the same key restores r1 (${mode})`, async () => {
			const t = await startWithRepeatedKey(
				mode === "hookless" || mode === "unguarded" || mode === "hookless and unguarded"
					? mode
					: "normal",
			);
			const { intentId, revisionDigest } = t.record;
			await t.store.update(intentId, () => null);
			const replacement = t.runner.submit(scope, command);
			await t.admitted.promise;
			const timeout = async () => {
				t.answer.reject(httpError(0, "TIMEOUT"));
				expect(await t.first).toMatchObject({ status: "unknown", intentId });
			};
			if (mode !== "undo fails before timeout") await timeout();
			t.state.active = false;
			t.state.failUndo =
				mode === "undo fails before timeout" || mode === "undo fails after timeout";
			t.resume.resolve(undefined);
			expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
			t.state.active = true;
			if (mode === "undo fails before timeout") await timeout();
			if (t.state.failUndo) {
				t.state.failUndo = false;
				expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
			}
			expect(await t.registry.get(intentId)).toMatchObject({
				status: "unknown",
				idempotencyKey: "K",
				revisionDigest,
			});
			expect(await t.runner.retry(scope, resource, intentId, { command: grant })).toMatchObject({
				reason: "COMMAND_MISMATCH",
			});
			expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
			expect(t.client.sent).toEqual([
				{ ...r1, idempotencyKey: "K" },
				{ ...r1, idempotencyKey: "K" },
			]);
		});
	}
}

test("preservation defers when the replacement starts undoing before the store callback", async () => {
	const t = await startWithRepeatedKey();
	const { intentId, revisionDigest } = t.record;
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	const preserving = deferred<undefined>();
	const undoing = deferred<undefined>();
	const checked = deferred<undefined>();
	t.state.beforePreserve = () => {
		preserving.resolve(undefined);
		return undoing.promise;
	};
	t.state.beforeUndo = () => {
		undoing.resolve(undefined);
		return checked.promise;
	};
	t.state.afterPreserve = () => checked.resolve(undefined);
	t.answer.reject(httpError(0, "TIMEOUT"));
	await preserving.promise;
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await t.first).toMatchObject({ status: "unknown", intentId });
	expect(await t.registry.get(intentId)).toMatchObject({ status: "unknown", revisionDigest });
});

async function expectOriginalRetry(t: Awaited<ReturnType<typeof startWithRepeatedKey>>) {
	const { intentId, revisionDigest } = t.record;
	expect(await t.registry.get(intentId)).toMatchObject({ status: "unknown", revisionDigest });
	t.state.active = true;
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r1, idempotencyKey: "K" });
}

for (const mode of ["normal", "unguarded"] as const) {
	test(`undo finishes before the committed preservation answers (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode);
		await t.store.update(t.record.intentId, () => null);
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		const committed = deferred<undefined>();
		const release = deferred<undefined>();
		t.state.afterPreserve = () => {
			committed.resolve(undefined);
			return release.promise;
		};
		t.answer.reject(httpError(0, "TIMEOUT"));
		await committed.promise;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		release.resolve(undefined);
		expect(await t.first).toMatchObject({ status: "unknown" });
		await expectOriginalRetry(t);
	});

	test(`cancelling a replacement leaves a peer's change to the same key intact (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode);
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		await t.registry.transition(intentId, "K", (current) => ({ ...current, attempts: 2 }));
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown", intentId });
		const peer = await t.registry.get(intentId);
		expect(peer?.attempts).toBe(2);
		expect(peer?.revisionDigest).not.toBe(t.record.revisionDigest);
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		expect(await t.registry.get(intentId)).toEqual(peer);
		expect(t.client.sent).toHaveLength(1);
	});
}

test("a preservation that throws after committing still hands the sent revision to undo", async () => {
	const t = await startWithRepeatedKey();
	await t.store.update(t.record.intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	await t.admitted.promise;
	t.state.afterPreserve = () => {
		throw new Error("lost acknowledgement");
	};
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "storage_fault" });
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "STORAGE_FAULT" });
	await expectOriginalRetry(t);
});

test("an unguarded preservation commits during undo and answers after undo misses it", async () => {
	const t = await startWithRepeatedKey("unguarded");
	await t.store.update(t.record.intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	await t.admitted.promise;
	const preserving = deferred<undefined>();
	const undoing = deferred<undefined>();
	const committed = deferred<undefined>();
	const release = deferred<undefined>();
	t.state.beforePreserve = () => {
		preserving.resolve(undefined);
		return undoing.promise;
	};
	t.state.beforeUndo = () => {
		undoing.resolve(undefined);
		return committed.promise;
	};
	t.state.afterPreserve = () => {
		committed.resolve(undefined);
		return release.promise;
	};
	t.answer.reject(httpError(0, "TIMEOUT"));
	await preserving.promise;
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	release.resolve(undefined);
	expect(await t.first).toMatchObject({ status: "unknown" });
	await expectOriginalRetry(t);
});

for (const mode of ["normal", "hookless and unguarded"] as const) {
	test(`same-key preservations answer in reverse commit order (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode, true);
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		// The second send contributes the earlier start, the first the later update.
		t.state.time = 100;
		const second = t.runner.submit(scope, r1);
		await t.secondSent.promise;
		await t.store.update(intentId, () => null);
		t.state.time = 200;
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		const committed = deferred<undefined>();
		const release = deferred<undefined>();
		t.state.afterPreserve = () => {
			delete t.state.afterPreserve;
			committed.resolve(undefined);
			return release.promise;
		};
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		await committed.promise;
		expect(await t.registry.get(intentId)).toMatchObject({ createdAt: 100, updatedAt: 200 });
		t.state.time = 400;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		expect(await t.registry.get(intentId)).toMatchObject({ createdAt: 100, updatedAt: 400 });
		release.resolve(undefined);
		expect(await second).toMatchObject({ status: "unknown" });
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		await expectOriginalRetry(t);
	});
}

test("a same-revision merge still connects the next sent attempt to the unsent write", async () => {
	const t = await startWithRepeatedKey("normal", true);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	const sent = await t.registry.get(intentId);
	expect(sent?.revisionDigest).not.toBe(t.record.revisionDigest);
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, r1);
	await t.admitted.promise;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	// The second preservation finds an unknown record already strict enough to leave unchanged.
	const checked = deferred<undefined>();
	const release = deferred<undefined>();
	t.state.afterPreserve = () => {
		checked.resolve(undefined);
		return release.promise;
	};
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	await checked.promise;
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await t.registry.get(intentId)).toMatchObject({
		status: "unknown",
		revisionDigest: sent?.revisionDigest,
	});
	release.resolve(undefined);
	expect(await second).toMatchObject({ status: "unknown" });
	t.state.active = true;
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K" });
});

test("recovery deletes an unsent preservation after reconciliation settled its sent attempt", async () => {
	const t = await startWithRepeatedKey();
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	await t.admitted.promise;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	t.state.active = false;
	t.state.failUndo = true;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.registry.get(intentId)).toMatchObject({ status: "unknown" });
	t.state.failUndo = false;
	expect(await t.runner.submit(scope, r2)).toMatchObject({ status: "applied" });
	expect(await t.registry.get(intentId)).toBeUndefined();
	expect(t.client.sent).toEqual([
		{ ...r1, idempotencyKey: "K" },
		{ ...r2, idempotencyKey: "K" },
	]);
});

test("a late r1 timeout leaves the command for r2 under the same key", async () => {
	const t = await startWithRepeatedKey("sent");
	const { intentId } = t.record;
	const peer = createSharingMutationRunner({
		client: t.client,
		registry: t.registry,
		resolveOutcome: () => "not_applied",
	});
	expect(await peer.reconcile(scope, resource, intentId)).toMatchObject({ status: "not_applied" });
	t.resume.resolve(undefined);
	expect(await t.runner.submit(scope, r2)).toMatchObject({ status: "unknown", intentId });
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown", intentId });
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent[1]).toMatchObject({ ...r2, idempotencyKey: "K" });
	expect(t.client.sent[2]).toEqual(t.client.sent[1]);
});

for (const [problem, submitted, stored] of [
	["missing", r1, grant],
	["mismatched", r1, r2],
	["unexpected", grant, r2],
] as const) {
	test(`a registry's ${problem} revision digest prevents saving and sending the command`, async () => {
		const store = createMemoryIntentStore();
		const registry = createIntentRegistry({ store });
		const client = scriptedClient();
		const saved: unknown[] = [];
		const runner = createSharingMutationRunner({
			client,
			registry: {
				...registry,
				begin: ({ scope }) => registry.begin({ scope, command: stored }),
			},
			retryCommands: {
				save: (_, command) => {
					saved.push(command);
				},
				load: () => undefined,
				delete: () => undefined,
			},
		});
		expect(await runner.submit(scope, submitted)).toMatchObject({ reason: "STORAGE_FAULT" });
		expect(saved).toEqual([]);
		expect(client.sent).toEqual([]);
		expect(await store.entries()).toEqual([]);
	});
}

test("an invalid precondition is refused before admission or dispatch", async () => {
	const t = await setup();
	const runner = t.reload();
	for (const expectedSharingRevision of [undefined, null, "", "x".repeat(129), 1]) {
		expect(await runner.submit(scope, { ...grant, expectedSharingRevision })).toEqual({
			status: "invalid",
			code: "COMMAND_INVALID",
		});
	}
	expect(
		await runner.submit(
			scope,
			Object.defineProperty({ ...grant }, "expectedSharingRevision", { value: "hidden" }),
		),
	).toEqual({ status: "invalid", code: "COMMAND_INVALID" });
	expect(t.requests).toEqual([]);
	expect(await t.store.entries()).toEqual([]);
});
