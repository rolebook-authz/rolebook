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
import { scope } from "./helpers.js";

const grant = { kind: "grantRole", resource, subject: invitee, role: "viewer" } as const;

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

test("a registry that omits the revision cannot admit a conditional write", async () => {
	const t = await setup();
	const registry = createIntentRegistry({ store: t.store });
	const runner = createSharingMutationRunner({
		client: t.client,
		registry: {
			...registry,
			begin: ({ scope }) => registry.begin({ scope, command: grant }),
		},
	});
	expect(await runner.submit(scope, t.conditional)).toMatchObject({ reason: "STORAGE_FAULT" });
	expect(t.requests).toEqual([]);
	expect(await t.store.entries()).toEqual([]);
});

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
