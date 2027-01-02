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
import { createSharingMutationRunner, type RetryCommandStore } from "../src/core/mutations.js";
import { APPLIED, deferred, httpError, scope, scriptedClient } from "./helpers.js";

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
	sendCount: 1 | 2 | 3 | 4 = 1,
	options: {
		retryCommands?: RetryCommandStore;
		retryFirst?: boolean;
		firstTime?: number;
		unconditional?: boolean;
	} = {},
) {
	const store = createMemoryIntentStore();
	const now = () => state.time;
	const registry = createIntentRegistry({
		store: {
			...store,
			async update(id, change) {
				if (!state.discardUpdate) return store.update(id, change);
				delete state.discardUpdate;
				change(await store.read(id));
				throw new Error("write not committed");
			},
		},
		retryWindow,
		newKey: () => state.key ?? "K",
		now,
	});
	const fourthSent = deferred<undefined>();
	const fourthAnswer = deferred<typeof APPLIED>();
	const thirdSent = deferred<undefined>();
	const thirdAnswer = deferred<typeof APPLIED>();
	const secondSent = deferred<undefined>();
	const secondAnswer = deferred<typeof APPLIED>();
	const sent = deferred<undefined>();
	const answer = deferred<never>();
	const admitted = deferred<undefined>();
	const resume = deferred<undefined>();
	const client = scriptedClient(
		sendCount > 1
			? [answer.promise, secondAnswer.promise, thirdAnswer.promise, fourthAnswer.promise].slice(
					0,
					sendCount,
				)
			: mode === "sent"
				? [answer.promise, httpError(0, "TIMEOUT")]
				: [answer.promise],
	);
	const state: {
		time: number;
		active: boolean;
		failUndo: boolean;
		beforeBegin?: () => Promise<void>;
		afterAdmission?: () => Promise<void>;
		key?: string;
		failBegin?: boolean;
		resolution?: "applied";
		pendingReadback?: boolean;
		discardUpdate?: boolean;
		shortWindow?: boolean;
		afterTransition?: () => Promise<void>;
		beforeUndo?: () => Promise<void>;
		beforePreserve?: () => Promise<void>;
		afterPreserve?: () => void | Promise<void>;
	} = { time: options.firstTime ?? 300, active: true, failUndo: false };
	const runner = createSharingMutationRunner({
		isActive: () => state.active,
		...(options.retryCommands === undefined ? {} : { retryCommands: options.retryCommands }),
		now,
		resolveOutcome: () => state.resolution ?? "not_applied",
		client: {
			...client,
			execute(command) {
				if (client.sent.length === 3) fourthSent.resolve(undefined);
				if (client.sent.length === 2) thirdSent.resolve(undefined);
				if (client.sent.length === 1) secondSent.resolve(undefined);
				sent.resolve(undefined);
				return client.execute(command);
			},
		},
		registry: {
			...registry,
			async begin(input) {
				if (state.beforeBegin) await state.beforeBegin();
				const admitting = state.shortWindow
					? createIntentRegistry({
							store,
							retryWindow: { serverRetentionMs: 1000 },
							newKey: () => "K",
							now,
						})
					: registry;
				const result = await admitting.begin(
					(mode === "hookless" || mode === "hookless and unguarded") && "projected" in input
						? { scope: input.scope, projected: input.projected }
						: input,
				);
				if (result.admitted && state.afterAdmission) await state.afterAdmission();
				else if (result.admitted && client.sent.length === sendCount) {
					admitted.resolve(undefined);
					await resume.promise;
					if (state.failBegin) throw new Error("begin failed");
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
				const result = await registry.transition(...args);
				if (state.afterTransition) await state.afterTransition();
				if (state.pendingReadback && result.record !== undefined)
					return { ...result, record: { ...result.record, status: "pending" as const } };
				return result;
			},
		},
	});
	const start = async () => {
		if (!options.retryFirst) return runner.submit(scope, options.unconditional ? grant : r1);
		const { record } = await registry.begin({ scope, command: r1 });
		await registry.preserve(record, now());
		return runner.retry(scope, resource, record.intentId, { command: r1 });
	};
	const first = start();
	await sent.promise;
	const [record] = await registry.list(scope, resource);
	if (!record || (!options.unconditional && !record.revisionDigest))
		throw new Error("missing original revision");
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
		thirdSent,
		thirdAnswer,
		fourthSent,
		fourthAnswer,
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

type RepeatedKey = Awaited<ReturnType<typeof startWithRepeatedKey>>;

function pauseNextPreserveAnswer(t: RepeatedKey) {
	const committed = deferred<undefined>();
	const release = deferred<undefined>();
	t.state.afterPreserve = () => {
		delete t.state.afterPreserve;
		committed.resolve(undefined);
		return release.promise;
	};
	return { committed: committed.promise, release: () => release.resolve(undefined) };
}

async function expectOriginalRetry(t: RepeatedKey) {
	const { intentId, revisionDigest } = t.record;
	expect(await t.registry.get(intentId)).toMatchObject({ status: "unknown", revisionDigest });
	t.state.active = true;
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r1, idempotencyKey: "K" });
}

for (const mode of ["normal", "unguarded", "hookless and unguarded"] as const) {
	test(`undo finishes before the committed preservation answers (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode);
		await t.store.update(t.record.intentId, () => null);
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		const paused = pauseNextPreserveAnswer(t);
		t.answer.reject(httpError(0, "TIMEOUT"));
		await paused.committed;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		paused.release();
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

for (const mode of ["unguarded", "hookless and unguarded"] as const) {
	test(`an unguarded preservation commits during undo and answers after undo misses it (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode);
		await t.store.update(t.record.intentId, () => null);
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		const preserving = deferred<undefined>();
		const undoing = deferred<undefined>();
		const paused = pauseNextPreserveAnswer(t);
		t.state.beforePreserve = () => {
			preserving.resolve(undefined);
			return undoing.promise;
		};
		t.state.beforeUndo = () => {
			undoing.resolve(undefined);
			return paused.committed;
		};
		t.answer.reject(httpError(0, "TIMEOUT"));
		await preserving.promise;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		paused.release();
		expect(await t.first).toMatchObject({ status: "unknown" });
		await expectOriginalRetry(t);
	});
}

for (const mode of ["normal", "hookless and unguarded"] as const) {
	test(`same-key preservations answer in reverse commit order (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode, 2);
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
		const paused = pauseNextPreserveAnswer(t);
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		await paused.committed;
		expect(await t.registry.get(intentId)).toMatchObject({ createdAt: 100, updatedAt: 200 });
		t.state.time = 400;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		expect(await t.registry.get(intentId)).toMatchObject({ createdAt: 100, updatedAt: 400 });
		paused.release();
		expect(await second).toMatchObject({ status: "unknown" });
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		await expectOriginalRetry(t);
	});
}

for (const failure of ["transition throws", "another begin is pending"] as const) {
	test(`a late unguarded merge leaves a recoverable undo when ${failure}`, async () => {
		const t = await startWithRepeatedKey("unguarded");
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		const replacement = t.runner.submit(scope, r2);
		await t.admitted.promise;
		const paused = pauseNextPreserveAnswer(t);
		t.answer.reject(httpError(0, "TIMEOUT"));
		await paused.committed;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		t.state.active = true;
		const entered = deferred<undefined>();
		const finish = deferred<undefined>();
		let pending;
		if (failure === "transition throws") t.state.failUndo = true;
		else {
			t.state.beforeBegin = () => {
				entered.resolve(undefined);
				return finish.promise;
			};
			pending = t.runner.submit(scope, grant);
			await entered.promise;
		}
		paused.release();
		expect(await t.first).toMatchObject({ status: "storage_fault" });
		expect(await t.runner.unresolved(scope, resource)).toMatchObject([
			{ intentId, storageFault: true },
		]);
		expect((await t.registry.get(intentId))?.revisionDigest).not.toBe(t.record.revisionDigest);
		t.state.failUndo = false;
		finish.resolve(undefined);
		if (pending) expect(await pending).toMatchObject({ status: "blocked" });
		expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
		expect(t.client.sent).toEqual([t.client.sent[0], { ...r1, idempotencyKey: "K" }]);
	});
}

async function startTwoSends(mode: "unguarded" | "hookless and unguarded") {
	const t = await startWithRepeatedKey(mode, 2);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.time = 100;
	t.state.shortWindow = true;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	const sent = await t.registry.get(intentId);
	if (!sent?.revisionDigest) throw new Error("missing second revision");
	await t.store.update(intentId, () => null);
	t.state.time = 200;
	t.state.shortWindow = false;
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	return { ...t, second, replacement, sent };
}

async function expectSecondRetry(t: Awaited<ReturnType<typeof startTwoSends>>) {
	const { intentId, revisionDigest } = t.sent;
	expect(await t.registry.get(intentId)).toMatchObject({
		status: "unknown",
		revisionDigest,
		sentAt: 100,
		retentionMs: 1000,
		updatedAt: 400,
	});
	t.state.active = true;
	t.state.time = 400;
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K" });
}

test("a late first hop connects two unguarded merges across a hookless undo", async () => {
	const t = await startTwoSends("hookless and unguarded");
	const { intentId } = t.record;
	const paused = pauseNextPreserveAnswer(t);
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	await paused.committed;
	expect(await t.registry.get(intentId)).toMatchObject({ createdAt: 100, updatedAt: 200 });
	t.state.time = 400;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	const merged = await t.registry.get(intentId);
	expect(merged).toMatchObject({ createdAt: 100, updatedAt: 400 });
	expect(merged?.revisionDigest).toBeUndefined();
	paused.release();
	expect(await t.second).toMatchObject({ status: "unknown" });
	await expectSecondRetry(t);
});

for (const removed of [false, true]) {
	test(`failed late repair keeps the rollback boundary after the merged record is ${removed ? "removed" : "retained"}`, async () => {
		const t = await startTwoSends("hookless and unguarded");
		const { intentId } = t.record;
		const paused = pauseNextPreserveAnswer(t);
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		await paused.committed;
		t.state.time = 400;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		expect(await t.registry.get(intentId)).toMatchObject({ updatedAt: 400 });

		t.state.time = 250;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		t.state.active = true;
		t.state.failUndo = true;
		paused.release();
		expect(await t.second).toMatchObject({ status: "storage_fault" });
		if (removed) await t.store.update(intentId, () => null);

		t.state.failUndo = false;
		t.state.time = 350;
		expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({
			reason: "CLOCK_ROLLBACK",
		});
		expect(t.client.sent).toHaveLength(2);
		await expectSecondRetry(t);
	});
}

async function cancelAfterMerge(
	t: RepeatedKey,
	replacement: ReturnType<RepeatedKey["runner"]["submit"]>,
) {
	const paused = pauseNextPreserveAnswer(t);
	t.answer.reject(httpError(0, "TIMEOUT"));
	await paused.committed;
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	return paused;
}

async function startMatchingRepair() {
	const t = await startWithRepeatedKey("unguarded", 2, { unconditional: true });
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const second = t.runner.submit(scope, grant);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	const paused = await cancelAfterMerge(t, replacement);
	return { ...t, second, paused };
}

test("a matching late repair lets a concurrent applied send clear the cancelled admission", async () => {
	const t = await startMatchingRepair();
	t.paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	t.secondAnswer.resolve(APPLIED);
	const applied = await t.second;
	expect(applied).toMatchObject({ status: "applied" });
	expect(applied).not.toHaveProperty("recordRetained");
	expect(await t.store.entries()).toEqual([]);
	expect(await t.runner.submit(scope, grant)).toMatchObject({ status: "applied" });
});

test("a matching late repair clears a later same-key fault covered by the stored record", async () => {
	const t = await startMatchingRepair();
	const { intentId } = t.record;
	t.state.discardUpdate = true;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "storage_fault" });
	t.paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.store.update(intentId, () => null);
	expect(await t.runner.unresolved(scope, resource)).toEqual([]);
	expect(await t.runner.submit(scope, grant)).toMatchObject({ status: "applied" });
});

test("a pending read-back from a matching repair leaves the later send faulted", async () => {
	const t = await startMatchingRepair();
	const { intentId } = t.record;
	t.state.discardUpdate = true;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "storage_fault" });
	t.state.pendingReadback = true;
	t.paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.store.update(intentId, () => null);
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, storageFault: true },
	]);
});

test("settlement during a matching repair bounds a same-key record brought back by a peer", async () => {
	const t = await startWithRepeatedKey("unguarded", 2, { unconditional: true });
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.time = 400;
	const second = t.runner.submit(scope, grant);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	t.state.time = 500;
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	// A peer makes the same merge before undo. The first send only hears of it afterwards.
	await t.registry.preserve(t.record, t.state.time);
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	const matched = deferred<undefined>();
	const finish = deferred<undefined>();
	t.state.afterTransition = () => {
		delete t.state.afterTransition;
		matched.resolve(undefined);
		return finish.promise;
	};
	t.answer.reject(httpError(0, "TIMEOUT"));
	await matched.promise;
	t.secondAnswer.resolve(APPLIED);
	expect(await second).toMatchObject({ status: "applied", recordRetained: true });
	await t.store.update(intentId, () => null);
	const { record } = await t.registry.begin({ scope, command: grant });
	await t.registry.preserve(record, t.state.time);
	expect(await t.registry.get(intentId)).toMatchObject({ sentAt: 500 });
	finish.resolve(undefined);
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(await t.registry.get(intentId)).toMatchObject({ sentAt: 300 });
});

async function startOverlappingKeys({
	mode = "unguarded",
	secondKey = "K2",
	thirdKey = "K2",
	firstTime = 300,
	replacementKey = "K",
	retryCommands,
}: {
	mode?: "normal" | "unguarded" | "hookless and unguarded";
	secondKey?: string;
	thirdKey?: string;
	firstTime?: number;
	replacementKey?: string;
	retryCommands?: RetryCommandStore;
} = {}) {
	const t = await startWithRepeatedKey(mode, 3, {
		firstTime,
		...(retryCommands ? { retryCommands } : {}),
	});
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = secondKey;
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = thirdKey;
	t.state.time = 50_000;
	const third = t.runner.submit(scope, r2);
	await t.thirdSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = replacementKey;
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	return { ...t, second, third, replacement };
}

test("a successful repair retires the attempt shadowed by the replaced peer", async () => {
	let saved: unknown;
	const t = await startOverlappingKeys({
		secondKey: "K3",
		retryCommands: {
			save(_, command) {
				saved = command;
			},
			load: () => saved,
			delete() {
				saved = undefined;
			},
		},
	});
	const { intentId } = t.record;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	const paused = await cancelAfterMerge(t, t.replacement);
	// K3 relies on K until the late repair replaces K with the newer fault on K2.
	t.state.discardUpdate = true;
	t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.third).toMatchObject({ status: "storage_fault" });
	paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K2", status: "unknown" });
	expect(saved).toMatchObject(r2);
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K2" });
	expect(await t.store.entries()).toEqual([]);
	expect(saved).toBeUndefined();
	expect(await t.runner.submit(scope, grant)).toMatchObject({ status: "applied" });
	expect(await t.store.entries()).toEqual([]);
});

for (const timing of ["after both handoffs", "between hookless handoffs"] as const) {
	test(`undo restores the earlier handed-off key when the newer one settles ${timing}`, async () => {
		const hookless = timing === "between hookless handoffs";
		const t = await startOverlappingKeys({
			mode: hookless ? "hookless and unguarded" : "unguarded",
			replacementKey: "K3",
		});
		const { intentId } = t.record;
		const applyThird = async () => {
			t.thirdAnswer.resolve(APPLIED);
			expect(await t.third).toMatchObject({ status: "applied" });
		};
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await t.second).toMatchObject({ status: "unknown" });
		if (hookless) await applyThird();
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		if (!hookless) await applyThird();
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		expect(await t.runner.unresolved(scope, resource)).toMatchObject([{ intentId, sentAt: 300 }]);
		await expectOriginalRetry(t);
	});
}

for (const timing of ["before", "after"] as const) {
	test(`handoffs ${timing} a failed undo retain the earlier key when the newer one settles`, async () => {
		const t = await startOverlappingKeys({ replacementKey: "K3" });
		const { intentId } = t.record;
		const handOff = async () => {
			t.secondAnswer.reject(httpError(0, "TIMEOUT"));
			expect(await t.second).toMatchObject({ status: "unknown" });
			t.answer.reject(httpError(0, "TIMEOUT"));
			expect(await t.first).toMatchObject({ status: "unknown" });
		};
		if (timing === "before") await handOff();
		t.state.active = false;
		t.state.failUndo = true;
		t.resume.resolve(undefined);
		expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		t.state.active = true;
		t.state.failUndo = false;
		if (timing === "after") await handOff();
		t.thirdAnswer.resolve(APPLIED);
		expect(await t.third).toMatchObject({ status: "applied" });
		expect(await t.runner.unresolved(scope, resource)).toMatchObject([
			{ intentId, sentAt: 300, storageFault: true },
		]);
		expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		await expectOriginalRetry(t);
	});
}

async function failReplacementUndo(
	t: RepeatedKey & { replacement: ReturnType<RepeatedKey["runner"]["submit"]> },
) {
	t.state.active = false;
	t.state.failUndo = true;
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	t.state.failUndo = false;
}

function failNextUndo(t: RepeatedKey) {
	t.state.beforeUndo = async () => {
		delete t.state.beforeUndo;
		throw new Error("undo unavailable");
	};
}

async function startPairBeforeK3(secondKey = "K2") {
	const t = await startWithRepeatedKey("unguarded", 2);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = secondKey;
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K3";
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	return { ...t, second, replacement };
}

async function handOffPair(t: Awaited<ReturnType<typeof startPairBeforeK3>>) {
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
}

test("reconciling K2 after the unsent K3 disappeared keeps K faulted", async () => {
	const t = await startPairBeforeK3();
	const { intentId } = t.record;
	await handOffPair(t);
	await failReplacementUndo(t);
	await t.store.update(intentId, () => null);
	// Recovery fails once more. The resolver then sees K2 and settlement finds no K3.
	failNextUndo(t);
	t.state.resolution = "applied";
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "applied",
		recordRetained: true,
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 300, storageFault: true },
	]);
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	await expectOriginalRetry(t);
});

async function settleFaultAndExpectFirst(t: RepeatedKey) {
	const { intentId } = t.record;
	t.state.discardUpdate = true;
	t.state.resolution = "applied";
	const result = await t.runner.reconcile(scope, resource, intentId);
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 300, storageFault: true },
	]);
	expect(result).toMatchObject({ status: "applied", recordRetained: true });
}

test("a failed preservation after K3 disappears keeps K when K2 settles", async () => {
	const t = await startPairBeforeK3();
	await handOffPair(t);
	await t.store.update(t.record.intentId, () => null);
	t.state.active = false;
	t.state.beforePreserve = async () => {
		delete t.state.beforePreserve;
		throw new Error("preserve unavailable");
	};
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	await settleFaultAndExpectFirst(t);
});

test("a surviving singleton handoff keeps K when a later sent fault resolves", async () => {
	const t = await startWithRepeatedKey("unguarded", 4);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = "K2";
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K2";
	t.state.time = 500;
	const third = t.runner.submit(scope, r2);
	await t.thirdSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K5";
	t.state.time = 600;
	const fourth = t.runner.submit(scope, r2);
	await t.fourthSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K3";
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	await handOffPair({ ...t, second, replacement });
	await failReplacementUndo({ ...t, replacement });
	t.thirdAnswer.resolve(APPLIED);
	expect(await third).toMatchObject({ status: "applied" });
	await t.store.update(intentId, () => null);
	const preserving = deferred<undefined>();
	const resumePreserve = deferred<undefined>();
	t.state.beforePreserve = async () => {
		delete t.state.beforePreserve;
		preserving.resolve(undefined);
		await resumePreserve.promise;
		throw new Error("preserve unavailable");
	};
	const blocked = t.runner.submit(scope, grant);
	await preserving.promise;
	t.state.discardUpdate = true;
	t.fourthAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await fourth).toMatchObject({ status: "storage_fault" });
	resumePreserve.resolve(undefined);
	expect(await blocked).toMatchObject({ reason: "STORAGE_FAULT" });
	t.state.discardUpdate = true;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 300, storageFault: true },
	]);
	const sentBefore = t.client.sent.length;
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(t.client.sent).toHaveLength(sentBefore);
});

test("compacting a standalone handoff to one key keeps it when a later sent fault resolves", async () => {
	const t = await startWithRepeatedKey("unguarded", 4);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = "K2";
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K";
	t.state.time = 500;
	const third = t.runner.submit(scope, r1);
	await t.thirdSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K5";
	t.state.time = 600;
	const fourth = t.runner.submit(scope, r2);
	await t.fourthSent.promise;
	await t.store.update(intentId, () => null);
	t.state.key = "K3";
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	await handOffPair({ ...t, second, replacement });
	await t.store.update(intentId, () => null);
	t.state.active = false;
	t.state.beforePreserve = async () => {
		delete t.state.beforePreserve;
		throw new Error("preserve unavailable");
	};
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	t.thirdAnswer.resolve(APPLIED);
	expect(await third).toMatchObject({ status: "applied", recordRetained: true });
	t.state.discardUpdate = true;
	t.fourthAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await fourth).toMatchObject({ status: "storage_fault" });
	t.state.discardUpdate = true;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 400, storageFault: true },
	]);
	const sentBefore = t.client.sent.length;
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(t.client.sent).toHaveLength(sentBefore);
});

async function twoFaultsAfterSettlingThird() {
	const t = await startOverlappingKeys({ thirdKey: "K3", replacementKey: "K4" });
	const { intentId } = t.record;
	await handOffPair(t);
	t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.third).toMatchObject({ status: "unknown" });
	await failReplacementUndo(t);
	await t.store.update(intentId, () => null);
	// The repeat undo throws, then settlement of K3 finds K4 gone.
	failNextUndo(t);
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 400, storageFault: true },
	]);
	return t;
}

test("a failed recovery of K2 after K3 settles leaves K faulted", async () => {
	await settleFaultAndExpectFirst(await twoFaultsAfterSettlingThird());
});

test("one healthy recovery verifies both remaining keys before submit, retry or abandon", async () => {
	for (const operation of ["submit", "retry", "abandon"] as const) {
		const t = await twoFaultsAfterSettlingThird();
		const {
			runner,
			record: { intentId },
		} = t;
		if (operation === "submit")
			expect(await runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		else if (operation === "retry") {
			expect(await runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
			expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K2" });
		} else
			expect(await runner.abandon(scope, resource, intentId)).toMatchObject({
				status: "abandoned",
			});
	}
});

test("a failed begin keeps both handoffs until K2 settles", async () => {
	const t = await startOverlappingKeys({ replacementKey: "K3" });
	await handOffPair(t);
	t.state.failBegin = true;
	t.resume.resolve(undefined);
	await expect(t.replacement).rejects.toThrow("begin failed");
	await t.store.update(t.record.intentId, () => null);
	t.thirdAnswer.resolve(APPLIED);
	const applied = await t.third;
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId: t.record.intentId, sentAt: 300, storageFault: true },
	]);
	expect(applied).toMatchObject({ status: "applied", recordRetained: true });
});

test("a newer K relying on a peer supersedes the older fault observed by the resolver", async () => {
	const t = await startPairBeforeK3("K");
	const { intentId } = t.record;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	// A peer claims K3 before undo. The second K now relies on that peer's record.
	await t.registry.transition(intentId, "K3", (current) => ({ ...current, attempts: 2 }));
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	await t.store.update(intentId, () => null);
	t.state.discardUpdate = true;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "storage_fault" });
	t.state.discardUpdate = true;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "unknown",
		code: "RESOLUTION_STALE",
	});
});

async function faultAfterPeerClaim(retryCommands?: RetryCommandStore) {
	const t = await startWithRepeatedKey("unguarded", 3, retryCommands ? { retryCommands } : {});
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	const peer = await pauseAdmission(t, "K3");
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.registry.transition(intentId, "K3", (current) => ({ ...current, attempts: 2 }));
	t.state.active = false;
	peer.resume.resolve(undefined);
	expect(await peer.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	await t.store.update(intentId, () => null);
	t.state.discardUpdate = true;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await second).toMatchObject({ status: "storage_fault" });
	return t;
}

test("an older K relying on a peer does not supersede a newer fault on another revision", async () => {
	const t = await faultAfterPeerClaim();
	t.state.discardUpdate = true;
	expect(await t.runner.reconcile(scope, resource, t.record.intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toEqual([]);
});

async function pauseAdmission(t: RepeatedKey, key: string, subject = grant.subject) {
	await t.store.update(t.record.intentId, () => null);
	t.state.key = key;
	const admitted = deferred<undefined>();
	const resume = deferred<undefined>();
	t.state.afterAdmission = () => {
		delete t.state.afterAdmission;
		admitted.resolve(undefined);
		return resume.promise;
	};
	const replacement = t.runner.submit(scope, { ...grant, subject });
	await admitted.promise;
	return { replacement, resume };
}

test("settling the newer revision forgets the shadowed command and applied window", async () => {
	let saved: unknown;
	const t = await faultAfterPeerClaim({
		save(_, command) {
			saved = command;
		},
		load: () => saved,
		delete() {
			saved = undefined;
		},
	});
	const { intentId } = t.record;
	expect(saved).toMatchObject(r2);
	t.state.discardUpdate = true;
	t.state.resolution = "applied";
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({ status: "applied" });
	const afterSettlement = saved;
	t.state.key = "K";
	t.state.time = 100_000;
	const fresh = t.runner.submit(scope, r2);
	await Promise.race([fresh, t.thirdSent.promise]);
	expect(t.client.sent).toHaveLength(3);
	t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await fresh).toMatchObject({ status: "unknown" });
	expect({ afterSettlement, sentAt: (await t.registry.get(intentId))?.sentAt }).toEqual({
		afterSettlement: undefined,
		sentAt: 100_000,
	});
});

async function shadowEarlierWindow(mode: "undo" | "interrupted recovery") {
	const interrupt = mode === "interrupted recovery";
	const t = await startWithRepeatedKey("normal", interrupt ? 4 : 2, { firstTime: 100 });
	const { intentId } = t.record;
	t.state.time = 50_000;
	const send = async (key: string, sent: typeof t.thirdSent) => {
		await t.store.update(intentId, () => null);
		t.state.key = key;
		const result = t.runner.submit(scope, r2);
		await sent.promise;
		return { result };
	};
	const second = await send("K", t.secondSent);
	// With two more handoffs, K4 first tries to restore K5, leaving K unexamined behind K2.
	const third = interrupt ? await send("K2", t.thirdSent) : undefined;
	const fourth = interrupt ? await send("K5", t.fourthSent) : undefined;
	const other = interrupt ? await pauseAdmission(t, "other", editor) : undefined;
	const peer = await pauseAdmission(t, "K3");
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.registry.transition(intentId, "K3", (current) => ({ ...current, attempts: 2 }));
	const claimed = await t.store.read(intentId);
	const later = await pauseAdmission(t, "K4");
	const written = await t.store.read(intentId);
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await second.result).toMatchObject({ status: "unknown" });
	if (third && fourth) {
		t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await third.result).toMatchObject({ status: "unknown" });
		t.fourthAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await fourth.result).toMatchObject({ status: "unknown" });
	}
	// K4 already has the newer K when the older K starts relying on the peer's K3.
	t.state.active = false;
	t.state.beforeUndo = async () => {
		delete t.state.beforeUndo;
		await t.store.update(intentId, () => claimed);
		peer.resume.resolve(undefined);
		await peer.replacement;
		await t.store.update(intentId, () => written);
		throw new Error("undo unavailable");
	};
	later.resume.resolve(undefined);
	expect(await later.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await peer.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	if (other) {
		// K5 settles after K4 disappears, exposing K2 and the still unbounded K.
		await t.store.update(intentId, () => null);
		failNextUndo(t);
		expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
			status: "not_applied",
		});
		t.state.afterPreserve = async () => {
			delete t.state.afterPreserve;
			// A peer removes K2 and a different intent faults, interrupting recovery before K.
			await t.store.update(intentId, () => null);
			await failReplacementUndo({ ...t, ...other });
		};
	}
	return t;
}

test("a stricter shadowed window invalidates resolution of the newer fault", async () => {
	const t = await shadowEarlierWindow("interrupted recovery");
	const { intentId } = t.record;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "unknown",
		code: "RESOLUTION_STALE",
	});
	const remaining = await t.runner.unresolved(scope, resource);
	expect(remaining.find((entry) => entry.intentId === intentId)).toMatchObject({
		sentAt: 50_000,
		storageFault: true,
	});
});

test("undo restores the newer revision with the stricter shadowed window", async () => {
	const t = await shadowEarlierWindow("undo");
	const { intentId } = t.record;
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K", sentAt: 100 });
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K" });
});

async function startPairWithLaterSend(key: string) {
	const t = await startWithRepeatedKey("unguarded", 3, { firstTime: 100 });
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = "K2";
	t.state.time = 400;
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	const undo = await pauseAdmission(t, "K3");
	await handOffPair({ ...t, second, ...undo });
	await t.store.update(intentId, () => null);
	t.state.key = key;
	t.state.time = 50_000;
	const third = t.runner.submit(scope, r2);
	await t.thirdSent.promise;
	return { ...t, undo, third };
}

test("a newer sent fault takes over both handoffs from a failed undo", async () => {
	const t = await startPairWithLaterSend("K4");
	const { intentId } = t.record;
	await failReplacementUndo({ ...t, ...t.undo });
	await t.store.update(intentId, () => null);
	t.state.discardUpdate = true;
	t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.third).toMatchObject({ status: "storage_fault" });
	for (const sentAt of [400, 100]) {
		t.state.discardUpdate = true;
		expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
			status: "not_applied",
		});
		expect(await t.runner.unresolved(scope, resource)).toMatchObject([
			{ intentId, sentAt, storageFault: true },
		]);
	}
});

test("a surviving K takes over a failed undo with K2 and the stricter window", async () => {
	const t = await startPairWithLaterSend("K");
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	t.state.key = "K4";
	const replacement = t.runner.submit(scope, grant);
	await t.admitted.promise;
	t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.third).toMatchObject({ status: "unknown" });
	await failReplacementUndo({ ...t, ...t.undo });
	t.state.failBegin = true;
	t.resume.resolve(undefined);
	await expect(replacement).rejects.toThrow("begin failed");
	await t.store.update(intentId, () => null);
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 100, storageFault: true },
	]);
	t.state.discardUpdate = true;
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 400, storageFault: true },
	]);
});

async function pauseUndoPreservation(t: RepeatedKey) {
	await t.store.update(t.record.intentId, () => null);
	const preserving = deferred<undefined>();
	const resume = deferred<undefined>();
	t.state.beforePreserve = () => {
		delete t.state.beforePreserve;
		preserving.resolve(undefined);
		return resume.promise;
	};
	t.state.active = false;
	t.resume.resolve(undefined);
	await preserving.promise;
	return () => resume.resolve(undefined);
}

test("undo keeps the restored in-page K command when K2 settles during preservation", async () => {
	const t = await startOverlappingKeys({ mode: "normal" });
	await handOffPair(t);
	const resume = await pauseUndoPreservation(t);
	// The second send of K2 settles both attempts, so recovery restores K instead.
	t.thirdAnswer.resolve(APPLIED);
	expect(await t.third).toMatchObject({ status: "applied" });
	resume();
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	await expectOriginalRetry(t);
});

test("undo defers a concurrent failed K4 undo until the next recovery", async () => {
	const t = await startPairBeforeK3();
	await handOffPair(t);
	const fourth = await pauseAdmission(t, "K4");
	const resume = await pauseUndoPreservation(t);
	let attempts = 0;
	t.state.beforeUndo = async () => {
		if (++attempts === 1) throw new Error("undo unavailable");
	};
	fourth.resume.resolve(undefined);
	expect(await fourth.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	resume();
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(attempts).toBe(1);
	t.state.active = true;
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(attempts).toBe(2);
});

test("a failed repeat undo of K4 leaves the restored K command available", async () => {
	const t = await startWithRepeatedKey();
	const { intentId } = t.record;
	const first = await pauseAdmission(t, "K");
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	const later = await pauseAdmission(t, "K4");
	await failReplacementUndo({ ...t, ...later });
	await t.store.update(intentId, () => null);
	t.state.active = false;
	let attempts = 0;
	t.state.beforeUndo = async () => {
		if (++attempts === 2) throw new Error("repeat undo unavailable");
	};
	first.resume.resolve(undefined);
	const result = await first.replacement;
	expect(attempts).toBe(2);
	await expectOriginalRetry(t);
	expect(result).toMatchObject({ reason: "SCOPE_CHANGED", intentId, intentStatus: "unknown" });
});

test("recovery defers a fault replaced while another intent is recovering", async () => {
	const t = await startWithRepeatedKey("normal", 3);
	const other = { ...grant, subject: editor };
	t.state.key = "B";
	const second = t.runner.submit(scope, other);
	await t.secondSent.promise;
	const b = (await t.registry.list(scope, resource)).find(
		(record) => record.idempotencyKey === "B",
	);
	if (!b) throw new Error("missing second intent");
	await t.store.update(b.intentId, () => null);
	t.state.key = "B2";
	const third = t.runner.submit(scope, other);
	await t.thirdSent.promise;
	await t.store.update(t.record.intentId, () => null);
	await t.store.update(b.intentId, () => null);
	t.state.discardUpdate = true;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "storage_fault" });
	t.state.discardUpdate = true;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await second).toMatchObject({ status: "storage_fault" });
	t.state.beforePreserve = async () => {
		delete t.state.beforePreserve;
		t.state.discardUpdate = true;
		t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
		await third;
	};
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "STORAGE_FAULT" });
	expect(await third).toMatchObject({ status: "storage_fault" });
	expect(await t.registry.get(t.record.intentId)).toMatchObject({ idempotencyKey: "K" });
	expect(await t.registry.get(b.intentId)).toBeUndefined();
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	expect(await t.registry.get(b.intentId)).toMatchObject({ idempotencyKey: "B2" });
});

test("a successful nested undo reports no K4 after the sent attempt settles", async () => {
	const t = await startWithRepeatedKey("normal", 2);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	const first = await pauseAdmission(t, "K4");
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	const later = await pauseAdmission(t, "K4");
	await failReplacementUndo({ ...t, ...later });
	t.state.active = false;
	t.state.beforePreserve = async () => {
		delete t.state.beforePreserve;
		t.secondAnswer.resolve(APPLIED);
		await second;
	};
	first.resume.resolve(undefined);
	const result = await first.replacement;
	expect(await second).toMatchObject({ status: "applied" });
	expect(await t.registry.get(intentId)).toBeUndefined();
	expect(result).toEqual({ status: "blocked", reason: "SCOPE_CHANGED" });
});

for (const outcome of ["timeout", "applied"] as const) {
	test(`a later K inherits the retry window held behind K2 on ${outcome}`, async () => {
		const t = await startOverlappingKeys({ firstTime: 100, thirdKey: "K", replacementKey: "K3" });
		const { intentId } = t.record;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await t.second).toMatchObject({ status: "unknown" });
		await failReplacementUndo(t);
		await t.store.update(intentId, () => null);
		if (outcome === "timeout") {
			t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
			expect(await t.third).toMatchObject({ status: "unknown" });
			expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K", sentAt: 100 });
		} else {
			// A peer's pending record keeps its own times. Only the applied horizon limits retry.
			t.state.key = "K";
			t.state.time = 60_000;
			await t.registry.begin({ scope, command: r2 });
			t.thirdAnswer.resolve(APPLIED);
			expect(await t.third).toMatchObject({ status: "applied", recordRetained: true });
			t.state.time = 100 + retryWindow.serverRetentionMs;
			expect(await t.runner.unresolved(scope, resource)).toMatchObject([
				{ intentId, sentAt: 60_000, retryBlocked: "RETRY_WINDOW_EXPIRED" },
			]);
		}
	});
}

test("a failed hookless undo keeps the connected K after the direct K2 handoff settles", async () => {
	const t = await startOverlappingKeys({ mode: "hookless and unguarded" });
	const { intentId } = t.record;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	await failReplacementUndo(t);
	t.thirdAnswer.resolve(APPLIED);
	expect(await t.third).toMatchObject({ status: "applied" });
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, storageFault: true, sentAt: 300 },
	]);
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
	await expectOriginalRetry(t);
});

async function startRepairWithTwoHandoffs(thirdKey = "K3") {
	const t = await startWithRepeatedKey("unguarded", 4);
	const { intentId } = t.record;
	const send = async (key: string, time: number, sent: Promise<undefined>) => {
		await t.store.update(intentId, () => null);
		t.state.key = key;
		t.state.time = time;
		const result = t.runner.submit(scope, r2);
		await sent;
		return { result };
	};
	const { result: second } = await send("K2", 400, t.secondSent.promise);
	const { result: third } = await send(thirdKey, 500, t.thirdSent.promise);
	const { result: fourth } = await send("K3", 600, t.fourthSent.promise);
	const { result: replacement } = await send("K", 700, t.admitted.promise);
	const paused = pauseNextPreserveAnswer(t);
	t.answer.reject(httpError(0, "TIMEOUT"));
	await paused.committed;
	const faultSecond = async () => {
		t.state.discardUpdate = true;
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await second).toMatchObject({ status: "storage_fault" });
	};
	const faultThird = async () => {
		t.state.discardUpdate = true;
		t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await third).toMatchObject({ status: "storage_fault" });
	};
	const settleThirdKey = async () => {
		t.fourthAnswer.resolve(APPLIED);
		expect(await fourth).toMatchObject({ status: "applied" });
	};
	return { ...t, replacement, paused, faultSecond, faultThird, settleThirdKey, fourth };
}

test("late repair keeps K2 when K2 and K3 fault during undo and K3 then settles", async () => {
	const t = await startRepairWithTwoHandoffs();
	const { intentId } = t.record;
	await failReplacementUndo(t);
	const entered = deferred<undefined>();
	const proceed = deferred<undefined>();
	t.state.beforeUndo = () => {
		delete t.state.beforeUndo;
		entered.resolve(undefined);
		return proceed.promise;
	};
	const recovery = t.runner.submit(scope, grant);
	await entered.promise;
	await t.faultSecond();
	await t.faultThird();
	proceed.resolve(undefined);
	expect(await recovery).toMatchObject({ status: "blocked" });
	await t.settleThirdKey();
	t.paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K2", sentAt: 400 });
});

async function startRepairBehindUndo(thirdKey = "K3") {
	const t = await startRepairWithTwoHandoffs(thirdKey);
	const { intentId } = t.record;
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	// A second unsent write holds the faults while a peer brings back the merged K.
	const merged = await t.store.read(intentId);
	await t.store.update(intentId, () => null);
	t.state.key = "K4";
	t.state.beforeBegin = async () => {
		t.state.active = false;
	};
	t.state.failUndo = true;
	expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "SCOPE_CHANGED" });
	t.state.active = true;
	t.state.failUndo = false;
	await t.store.update(intentId, () => merged);
	if (thirdKey === "K2") await t.faultThird();
	else await t.faultSecond();
	const swapped = deferred<undefined>();
	const finish = deferred<undefined>();
	t.state.afterTransition = () => {
		delete t.state.afterTransition;
		swapped.resolve(undefined);
		return finish.promise;
	};
	t.paused.release();
	await swapped.promise;
	expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K2" });
	return { ...t, finish };
}

test("a pending repair read-back keeps the K2 fault when K3 becomes the latest target", async () => {
	const t = await startRepairBehindUndo();
	const { intentId } = t.record;
	await t.faultThird();
	t.state.pendingReadback = true;
	t.finish.resolve(undefined);
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.store.update(intentId, () => null);
	await t.settleThirdKey();
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, storageFault: true, sentAt: 400 },
	]);
});

test("a late swap to K2 cannot clear a stricter K2 fault behind K3", async () => {
	const t = await startRepairBehindUndo("K2");
	const { intentId } = t.record;
	expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K2", sentAt: 500 });
	await t.faultSecond();
	t.state.discardUpdate = true;
	t.fourthAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.fourth).toMatchObject({ status: "storage_fault" });
	t.finish.resolve(undefined);
	expect(await t.first).toMatchObject({ status: "unknown" });
	await t.store.update(intentId, () => null);
	failNextUndo(t);
	expect(await t.runner.reconcile(scope, resource, intentId)).toMatchObject({
		status: "not_applied",
	});
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, storageFault: true, sentAt: 400 },
	]);
});

test("a failed begin retains the connected send when the newer handed-off key settles", async () => {
	const t = await startOverlappingKeys();
	const { intentId } = t.record;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	t.thirdAnswer.resolve(APPLIED);
	expect(await t.third).toMatchObject({ status: "applied" });
	t.state.failBegin = true;
	t.resume.resolve(undefined);
	await expect(t.replacement).rejects.toThrow("begin failed");
	await t.store.update(intentId, () => null);
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([
		{ intentId, sentAt: 300, storageFault: true },
	]);
});

test("an unguarded merge keeps the original send when the handed-off key settles before undo", async () => {
	const t = await startOverlappingKeys();
	const { intentId } = t.record;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(await t.registry.get(intentId)).toMatchObject({ status: "unknown", sentAt: 300 });
	t.thirdAnswer.resolve(APPLIED);
	expect(await t.third).toMatchObject({ status: "applied" });
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await t.runner.unresolved(scope, resource)).toMatchObject([{ intentId, sentAt: 300 }]);
	await expectOriginalRetry(t);
});

for (const timing of ["before repair", "after the repair callback"] as const) {
	test(`late repair honors a stricter retry window learned ${timing}`, async () => {
		const t = await startOverlappingKeys();
		const { intentId } = t.record;
		t.thirdAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await t.third).toMatchObject({ status: "unknown" });
		const paused = await cancelAfterMerge(t, t.replacement);
		expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K", sentAt: 300 });

		if (timing === "before repair") {
			// The third send now relies on K. The second tightens its window while K is still stored.
			t.secondAnswer.reject(httpError(0, "TIMEOUT"));
			expect(await t.second).toMatchObject({ status: "unknown" });
			paused.release();
		} else {
			const swapped = deferred<undefined>();
			const finish = deferred<undefined>();
			t.state.afterTransition = () => {
				delete t.state.afterTransition;
				swapped.resolve(undefined);
				return finish.promise;
			};
			paused.release();
			await swapped.promise;
			expect(await t.registry.get(intentId)).toMatchObject({
				idempotencyKey: "K2",
				sentAt: 50_000,
			});
			t.state.discardUpdate = true;
			t.secondAnswer.reject(httpError(0, "TIMEOUT"));
			expect(await t.second).toMatchObject({ status: "storage_fault" });
			finish.resolve(undefined);
		}
		expect(await t.first).toMatchObject({ status: "unknown" });
		if (timing === "after the repair callback") {
			// Only fault recovery can tighten the already committed swap.
			expect(await t.registry.get(intentId)).toMatchObject({ sentAt: 50_000 });
			expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		}
		expect(await t.registry.get(intentId)).toMatchObject({ idempotencyKey: "K2", sentAt: 400 });
		t.state.time = 400 + retryWindow.serverRetentionMs;
		expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({
			reason: "RETRY_WINDOW_EXPIRED",
		});
		expect(t.client.sent).toHaveLength(3);
	});
}

for (const result of ["success", "transition throws", "another begin is pending"] as const) {
	test(`late repair skips a handed-off key settled while waiting for the transition (${result})`, async () => {
		const t = await startOverlappingKeys();
		const { intentId } = t.record;
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await t.second).toMatchObject({ status: "unknown" });
		const paused = await cancelAfterMerge(t, t.replacement);
		const repairing = deferred<undefined>();
		const proceed = deferred<undefined>();
		t.state.beforeUndo = () => {
			delete t.state.beforeUndo;
			repairing.resolve(undefined);
			return proceed.promise;
		};
		paused.release();
		await repairing.promise;
		t.thirdAnswer.resolve(APPLIED);
		expect(await t.third).toMatchObject({ status: "applied" });
		const finish = deferred<undefined>();
		let pending;
		if (result === "transition throws") t.state.failUndo = true;
		if (result === "another begin is pending") {
			const entered = deferred<undefined>();
			t.state.beforeBegin = () => {
				entered.resolve(undefined);
				return finish.promise;
			};
			pending = t.runner.submit(scope, grant);
			await entered.promise;
		}
		proceed.resolve(undefined);
		if (result === "success") {
			expect(await t.first).toMatchObject({ status: "unknown" });
		} else {
			expect(await t.first).toMatchObject({ status: "storage_fault" });
			// The two keys have distinct send times. Only K is still unresolved.
			expect(await t.runner.unresolved(scope, resource)).toMatchObject([
				{ intentId, storageFault: true, sentAt: 300 },
			]);
			t.state.failUndo = false;
			finish.resolve(undefined);
			if (pending) expect(await pending).toMatchObject({ status: "blocked" });
			expect(await t.runner.submit(scope, grant)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		}
		await expectOriginalRetry(t);
	});
}

for (const mode of ["unguarded", "hookless and unguarded"] as const) {
	test(`a later answer can upgrade an earlier repair of the same merged record (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode, 2);
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		const second = t.runner.submit(scope, r2);
		await t.secondSent.promise;
		await t.store.update(intentId, () => null);
		const replacement = t.runner.submit(scope, grant);
		await t.admitted.promise;
		const older = pauseNextPreserveAnswer(t);
		t.answer.reject(httpError(0, "TIMEOUT"));
		await older.committed;
		const newer = pauseNextPreserveAnswer(t);
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		await newer.committed;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		older.release();
		expect(await t.first).toMatchObject({ status: "unknown" });
		expect(await t.registry.get(intentId)).toMatchObject({
			revisionDigest: t.record.revisionDigest,
		});
		newer.release();
		expect(await second).toMatchObject({ status: "unknown" });
		t.state.active = true;
		expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
		expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K" });
	});
}

test("late repair keeps the newer sent command and the strictest times of both merges", async () => {
	const t = await startTwoSends("unguarded");
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await t.second).toMatchObject({ status: "unknown" });
	t.state.time = 400;
	const paused = pauseNextPreserveAnswer(t);
	t.answer.reject(httpError(0, "TIMEOUT"));
	await paused.committed;
	// Undo misses the second hop. Hold its recheck until the older send has repaired the record.
	const rechecking = deferred<undefined>();
	const finish = deferred<undefined>();
	t.state.beforePreserve = () => {
		delete t.state.beforePreserve;
		rechecking.resolve(undefined);
		return finish.promise;
	};
	t.state.active = false;
	t.state.time = 250;
	t.resume.resolve(undefined);
	await rechecking.promise;
	paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(await t.registry.get(t.sent.intentId)).toMatchObject({
		revisionDigest: t.sent.revisionDigest,
		sentAt: 100,
		retentionMs: 1000,
		updatedAt: 400,
	});
	finish.resolve(undefined);
	expect(await t.replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	await expectSecondRetry(t);
});

test("the preserve guard protects the saved command until its deferred answer arrives", async () => {
	let saved: unknown;
	const saving = deferred<undefined>();
	const fail = deferred<never>();
	const t = await startWithRepeatedKey("normal", 1, {
		retryCommands: {
			save(_, command) {
				if (command.expectedSharingRevision === "r2") {
					saving.resolve(undefined);
					return fail.promise;
				}
				saved = command;
			},
			load: () => saved,
			delete: () => {
				saved = undefined;
			},
		},
	});
	await t.store.update(t.record.intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	t.resume.resolve(undefined);
	await saving.promise;
	const preserving = deferred<undefined>();
	const undoing = deferred<undefined>();
	const paused = pauseNextPreserveAnswer(t);
	t.state.beforePreserve = () => {
		preserving.resolve(undefined);
		return undoing.promise;
	};
	t.state.beforeUndo = () => {
		undoing.resolve(undefined);
		return paused.committed;
	};
	t.answer.reject(httpError(0, "TIMEOUT"));
	await preserving.promise;
	t.state.active = false;
	fail.reject(new Error("save failed"));
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(saved).toMatchObject(r1);
	paused.release();
	expect(await t.first).toMatchObject({ status: "unknown" });
	expect(saved).toMatchObject(r1);
	await expectOriginalRetry(t);
});

test("an unguarded retry cannot prove that a peer never claimed the unsent write", async () => {
	const t = await startWithRepeatedKey("unguarded", 1, { retryFirst: true });
	const { intentId } = t.record;
	expect(t.record.attempts).toBe(2);
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	await t.admitted.promise;
	await t.registry.transition(intentId, "K", (current) => ({ ...current, attempts: 2 }));
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "unknown" });
	const peer = await t.registry.get(intentId);
	expect(peer).toMatchObject({ attempts: 2, status: "unknown" });
	expect(peer?.revisionDigest).not.toBe(t.record.revisionDigest);
	t.state.active = false;
	t.resume.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await t.registry.get(intentId)).toEqual(peer);
});

test("a failed begin drops a handed-off attempt that settled after the preserve callback", async () => {
	const t = await startWithRepeatedKey("normal", 2);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const second = t.runner.submit(scope, r1);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, r2);
	await t.admitted.promise;
	// The callback hands off the first send, but the store discards its write.
	t.state.discardUpdate = true;
	t.answer.reject(httpError(0, "TIMEOUT"));
	expect(await t.first).toMatchObject({ status: "storage_fault" });
	expect(await t.registry.get(intentId)).toMatchObject({ status: "pending" });
	await t.store.update(intentId, () => null);
	t.secondAnswer.resolve(APPLIED);
	expect(await second).toMatchObject({ status: "applied" });
	expect(await t.runner.unresolved(scope, resource)).toEqual([]);
	t.state.failBegin = true;
	t.resume.resolve(undefined);
	await expect(replacement).rejects.toThrow("begin failed");
	expect(await t.runner.unresolved(scope, resource)).toEqual([]);
	expect(await t.registry.get(intentId)).toBeUndefined();
});

for (const mode of ["hookless", "hookless and unguarded"] as const) {
	test(`a connected older merge wins over a newer observation of a peer-settled record (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode, 2);
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		const second = t.runner.submit(scope, r2);
		await t.secondSent.promise;
		const entered = deferred<undefined>();
		const proceed = deferred<undefined>();
		t.state.beforeBegin = () => {
			entered.resolve(undefined);
			return proceed.promise;
		};
		const replacement = t.runner.submit(scope, grant);
		await entered.promise;
		t.secondAnswer.reject(httpError(0, "TIMEOUT"));
		expect(await second).toMatchObject({ status: "unknown" });
		await t.store.update(intentId, () => null);
		proceed.resolve(undefined);
		await t.admitted.promise;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		await expectOriginalRetry(t);
	});

	test(`a parked observation of a peer-settled record does not belong to a fresh begin (${mode})`, async () => {
		const t = await startWithRepeatedKey(mode);
		const { intentId } = t.record;
		const entered = deferred<undefined>();
		const proceed = deferred<undefined>();
		t.state.beforeBegin = () => {
			entered.resolve(undefined);
			return proceed.promise;
		};
		const replacement = t.runner.submit(scope, r2);
		await entered.promise;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		await t.store.update(intentId, () => null);
		proceed.resolve(undefined);
		await t.admitted.promise;
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		expect(await t.registry.get(intentId)).toBeUndefined();
		expect(await t.runner.unresolved(scope, resource)).toEqual([]);
	});
}

test("an unguarded preserve waits while undo swaps its own revision for a newer send", async () => {
	const t = await startWithRepeatedKey("unguarded", 2);
	const { intentId } = t.record;
	await t.store.update(intentId, () => null);
	const second = t.runner.submit(scope, r2);
	await t.secondSent.promise;
	await t.store.update(intentId, () => null);
	const replacement = t.runner.submit(scope, r1);
	await t.admitted.promise;
	t.secondAnswer.reject(httpError(0, "TIMEOUT"));
	expect(await second).toMatchObject({ status: "unknown" });

	const swapped = deferred<undefined>();
	const finish = deferred<undefined>();
	t.state.afterTransition = () => {
		swapped.resolve(undefined);
		return finish.promise;
	};
	t.state.active = false;
	t.resume.resolve(undefined);
	await swapped.promise;
	let calls = 0;
	let finished = false;
	t.state.afterPreserve = () => {
		// Cap a regression so a loop of immediate store answers cannot starve the test.
		if (++calls > 2) throw new Error("repeated preserve during undo");
	};
	t.answer.reject(httpError(0, "TIMEOUT"));
	const ending = t.first.then((result) => {
		finished = true;
		return result;
	});
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	expect(calls).toBe(1);
	expect(finished).toBe(false);
	finish.resolve(undefined);
	expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
	expect(await ending).toMatchObject({ status: "unknown" });
	t.state.active = true;
	expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
	expect(t.client.sent.at(-1)).toEqual({ ...r2, idempotencyKey: "K" });
});

for (const connected of [false, true]) {
	test(`a hookless begin receives both a direct handoff and a ${connected ? "connected" : "disconnected"} same-key observation`, async () => {
		const t = await startWithRepeatedKey("hookless and unguarded", 2);
		const { intentId } = t.record;
		await t.store.update(intentId, () => null);
		t.state.key = "other";
		const second = t.runner.submit(scope, r2);
		await t.secondSent.promise;
		const entered = deferred<undefined>();
		const proceed = deferred<undefined>();
		t.state.beforeBegin = () => {
			entered.resolve(undefined);
			return proceed.promise;
		};
		const replacement = t.runner.submit(scope, grant);
		await entered.promise;
		const timeout = async () => {
			t.secondAnswer.reject(httpError(0, "TIMEOUT"));
			expect(await second).toMatchObject({ status: "unknown" });
		};
		if (!connected) await timeout();
		await t.store.update(intentId, () => null);
		proceed.resolve(undefined);
		await t.admitted.promise;
		t.answer.reject(httpError(0, "TIMEOUT"));
		expect(await t.first).toMatchObject({ status: "unknown" });
		if (connected) await timeout();
		t.state.active = false;
		t.resume.resolve(undefined);
		expect(await replacement).toMatchObject({ reason: "SCOPE_CHANGED" });
		t.state.active = true;
		expect(await t.runner.retry(scope, resource, intentId)).toMatchObject({ status: "applied" });
		expect(t.client.sent.at(-1)).toEqual(t.client.sent[connected ? 1 : 0]);
	});
}

test("a same-revision merge still connects the next sent attempt to the unsent write", async () => {
	const t = await startWithRepeatedKey("normal", 2);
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
