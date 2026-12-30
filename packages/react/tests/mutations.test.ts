import { describe, expect, test } from "bun:test";
import type { WireMutationResult } from "@rolebook/client";
import type { SharingKitClient } from "../src/core/client.js";
import {
	createMemoryIntentStore,
	createWebStorageIntentStore,
	type IntentStore,
} from "../src/core/intent-store.js";
import { createIntentRegistry, type RetryWindow } from "../src/core/intents.js";
import {
	createSharingMutationRunner,
	type SharingMutationOutcome,
	type SharingMutationRunnerOptions,
} from "../src/core/mutations.js";
import type { ProjectedCommand } from "../src/core/projection.js";
import {
	ALREADY,
	APPLIED,
	deferred,
	httpError,
	mapStorage,
	project,
	scope,
	scriptedClient,
	sharedLocks,
	withoutGlobal,
} from "./helpers.js";

const editor = { type: "user", id: "editor" };
const grant = { kind: "grantRole", resource: project, subject: editor, role: "viewer" } as const;
const invite = {
	kind: "issueInvitation",
	resource: project,
	recipient: { type: "email", email: "invitee@example.test" },
	role: "viewer",
	expiresAt: new Date("2030-05-05T05:05:05.555Z"),
} as const;
const DAY = 86_400_000;

interface Setup {
	client?: SharingKitClient & { readonly sent: unknown[] };
	answers?: (WireMutationResult | Error | Promise<WireMutationResult>)[];
	store?: IntentStore;
	retryWindow?: RetryWindow;
	clock?: { now: number };
	newKey?: () => string;
	extra?: Partial<Omit<SharingMutationRunnerOptions, "client" | "registry">>;
}

function setup(options: Setup = {}) {
	const client = options.client ?? scriptedClient(options.answers ?? []);
	const store = options.store ?? createMemoryIntentStore();
	const clock = options.clock ?? { now: Date.parse("2026-01-01T00:00:00Z") };
	let n = 0;
	const registry = createIntentRegistry({
		store,
		now: () => clock.now,
		newKey: options.newKey ?? (() => `key-${++n}-${Math.random().toString(36).slice(2, 8)}`),
		...(options.retryWindow === undefined ? {} : { retryWindow: options.retryWindow }),
	});
	const runner = createSharingMutationRunner({
		client,
		registry,
		now: () => clock.now,
		onInvitationIssued: () => undefined,
		...options.extra,
	});
	return { client, store, clock, registry, runner };
}

function keyOf(command: unknown): string {
	return (command as { idempotencyKey: string }).idempotencyKey;
}

function intentOf(outcome: SharingMutationOutcome): string {
	if (!("intentId" in outcome) || outcome.intentId === undefined)
		throw new Error(`no intent: ${outcome.status}`);
	return outcome.intentId;
}

describe("admission", () => {
	test("an unresolved double click sends once", async () => {
		const pending = deferred<WireMutationResult>();
		const { runner, client } = setup({ answers: [pending.promise] });
		// Either click may win admission (digest completion order is not fixed); exactly one sends.
		const clicks = Promise.all([runner.submit(scope, grant), runner.submit(scope, grant)]);
		while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		pending.resolve(APPLIED);
		const outcomes = await clicks;
		const applied = outcomes.filter((outcome) => outcome.status === "applied");
		const blocked = outcomes.filter((outcome) => outcome.status === "blocked");
		expect(applied).toHaveLength(1);
		expect(blocked).toHaveLength(1);
		expect(["IN_FLIGHT", "UNRESOLVED_INTENT"]).toContain((blocked[0] as { reason: string }).reason);
		expect(client.sent).toHaveLength(1);
		// Settled: the same command later is a new intent with a new key.
		await runner.submit(scope, grant);
		expect(client.sent).toHaveLength(2);
		expect(keyOf(client.sent[0])).not.toBe(keyOf(client.sent[1]));
	});

	test("two tabs (two runners, two stores over one localStorage + locks) send once", async () => {
		const storage = mapStorage();
		const locks = sharedLocks();
		const pending = deferred<WireMutationResult>();
		const client = scriptedClient([pending.promise]);
		const tabA = setup({ client, store: createWebStorageIntentStore({ storage, locks }) });
		const tabB = setup({ client, store: createWebStorageIntentStore({ storage, locks }) });
		const results = Promise.all([
			tabA.runner.submit(scope, grant),
			tabB.runner.submit(scope, grant),
		]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		pending.resolve(APPLIED);
		const [a, b] = await results;
		expect(client.sent).toHaveLength(1);
		expect([a.status, b.status].sort()).toEqual(["applied", "blocked"]);
	});

	test("the command is snapshotted before admission: later mutation and Date setters change nothing", async () => {
		const { runner, client } = setup();
		const expiresAt = new Date("2030-05-05T05:05:05.555Z");
		const command: { recipient: { type: "email"; email: string }; role: string } & Record<
			string,
			unknown
		> = {
			...invite,
			recipient: { ...invite.recipient },
			expiresAt,
		};
		const running = runner.submit(scope, command);
		command.recipient.email = "attacker@example.test";
		command.role = "owner";
		expiresAt.setUTCFullYear(2099);
		await running;
		expect(client.sent[0]).toMatchObject({
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
		});
		expect((client.sent[0] as { expiresAt: Date }).expiresAt.toISOString()).toBe(
			"2030-05-05T05:05:05.555Z",
		);
	});

	test("a getter-bearing command is invalid and nothing is sent", async () => {
		const { runner, client } = setup();
		let reads = 0;
		const command = Object.defineProperty({ kind: "revokeMember", resource: project }, "subject", {
			enumerable: true,
			get: () => {
				reads += 1;
				return reads === 1 ? editor : { type: "user", id: "owner" };
			},
		});
		expect(await runner.submit(scope, command)).toEqual({
			status: "invalid",
			code: "COMMAND_INVALID",
		});
		expect(client.sent).toHaveLength(0);
	});

	test("crypto, storage, atomicity and key failures are unavailable with zero sends", async () => {
		const crypto = setup();
		await withoutGlobal("crypto", async () => {
			expect(await crypto.runner.submit(scope, grant)).toMatchObject({
				status: "unavailable",
				code: "CRYPTO_UNAVAILABLE",
			});
		});
		const noLocks = setup({
			store: createWebStorageIntentStore({ storage: mapStorage(), locks: undefined }),
		});
		expect(await noLocks.runner.submit(scope, grant)).toMatchObject({
			code: "ATOMICITY_UNAVAILABLE",
		});
		const noStorage = setup({
			store: createWebStorageIntentStore({ storage: undefined, locks: sharedLocks() }),
		});
		expect(await noStorage.runner.submit(scope, grant)).toMatchObject({
			code: "STORAGE_UNAVAILABLE",
		});
		const longKey = setup({ newKey: () => "x".repeat(129) });
		expect(await longKey.runner.submit(scope, grant)).toMatchObject({
			code: "IDEMPOTENCY_KEY_INVALID",
		});
		const noCallback = setup();
		noCallback.runner = createSharingMutationRunner({
			client: noCallback.client,
			registry: noCallback.registry,
		});
		expect(await noCallback.runner.submit(scope, invite)).toMatchObject({
			code: "INVITATION_CALLBACK_MISSING",
		});
		for (const run of [crypto, noLocks, noStorage, longKey, noCallback])
			expect(run.client.sent).toHaveLength(0);
	});
});

describe("unknown outcomes", () => {
	test("a network failure is unknown and blocks the same command across policy and context changes", async () => {
		const { runner, client } = setup({ answers: [httpError(0, "TIMEOUT")] });
		const first = await runner.submit(scope, grant);
		expect(first).toMatchObject({ status: "unknown", code: "TIMEOUT" });
		for (const changed of [
			scope,
			{ ...scope, policy: "p2" },
			{ ...scope, context: "mfa-stepped-up" },
		]) {
			expect(await runner.submit(changed, grant)).toMatchObject({
				status: "blocked",
				reason: "UNRESOLVED_INTENT",
				intentId: intentOf(first),
				intentStatus: "unknown",
			});
		}
		expect(client.sent).toHaveLength(1);
	});

	test("a credential scope change (another actor or tenant) is another intent", async () => {
		const { runner, client } = setup({ answers: [httpError(503, "INTERNAL")] });
		const first = await runner.submit(scope, grant);
		expect(first.status).toBe("unknown");
		const other = await runner.submit({ ...scope, actor: "user:editor2" }, grant);
		expect(other.status).toBe("applied");
		expect(client.sent).toHaveLength(2);
		expect(keyOf(client.sent[0])).not.toBe(keyOf(client.sent[1]));
		// And the other actor cannot touch the first actor's intent.
		expect(
			await runner.retry({ ...scope, actor: "user:editor2" }, project, intentOf(first)),
		).toMatchObject({ status: "blocked", reason: "NOT_FOUND" });
	});

	test("only a pre-execution refusal of the first attempt proves not applied", async () => {
		const cases: [WireMutationResult | Error, "not_applied" | "unknown"][] = [
			[{ ok: false, code: "FORBIDDEN" }, "not_applied"],
			[httpError(400, "INVALID_REQUEST"), "not_applied"],
			[httpError(401, "UNAUTHENTICATED"), "not_applied"],
			[httpError(403, "CSRF"), "not_applied"],
			[httpError(500, "INTERNAL"), "unknown"],
			[httpError(0, "TIMEOUT"), "unknown"],
			[httpError(400, "UNEXPECTED_RESPONSE"), "unknown"],
			[new TypeError("fetch failed"), "unknown"],
		];
		for (const [answer, expected] of cases) {
			const { runner, client } = setup({ answers: [answer] });
			expect((await runner.submit(scope, grant)).status).toBe(expected);
			const again = await runner.submit(scope, grant);
			// Proven not applied: a resubmit is a fresh intent. Unknown: blocked.
			expect(again.status).toBe(expected === "not_applied" ? "applied" : "blocked");
			expect(client.sent.length).toBe(expected === "not_applied" ? 2 : 1);
		}
	});

	test("unknown is never retried automatically, and retry needs a declared window", async () => {
		const { runner, client } = setup({ answers: [httpError(502, "INTERNAL")] });
		const first = await runner.submit(scope, grant);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(client.sent).toHaveLength(1);
		expect(await runner.retry(scope, project, intentOf(first))).toMatchObject({
			status: "blocked",
			reason: "RETRY_WINDOW_UNDECLARED",
		});
		expect(client.sent).toHaveLength(1);
	});

	test("an explicit retry reuses the key; a retry refusal does not resolve the original", async () => {
		const { runner, client } = setup({
			retryWindow: { serverRetentionMs: 30 * DAY },
			answers: [
				httpError(0, "TIMEOUT"),
				{ ok: false, code: "FORBIDDEN" },
				httpError(400, "INVALID_REQUEST"),
				ALREADY,
			],
		});
		const first = await runner.submit(scope, grant);
		const id = intentOf(first);
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "unknown",
			code: "RETRY_REFUSED",
			retryRefusedCode: "FORBIDDEN",
		});
		// Even a pre-execution code on a retry proves nothing about the first attempt.
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "unknown",
			code: "INVALID_REQUEST",
		});
		expect(await runner.submit(scope, grant)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
		});
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		expect(new Set(client.sent.map(keyOf)).size).toBe(1);
		expect(client.sent).toHaveLength(4);
		expect((await runner.unresolved(scope, project)).length).toBe(0);
	});

	test("retention boundary, clock rollback and a moved resource block retry with zero sends", async () => {
		const window = 10 * DAY;
		const moved = { gone: false };
		const client = scriptedClient([httpError(0, "TIMEOUT"), ALREADY], {
			permissions: async () =>
				moved.gone
					? { ok: false, code: "NOT_FOUND_OR_DENIED" }
					: {
							ok: true,
							code: "EVALUATED",
							permissions: { resource: project, sharingRevision: "9", allowed: {}, decisions: {} },
						},
		});
		const { runner, clock } = setup({ client, retryWindow: { serverRetentionMs: window } });
		const sentAt = clock.now;
		const id = intentOf(await runner.submit(scope, grant));

		clock.now = sentAt - 1;
		expect(await runner.retry(scope, project, id)).toMatchObject({ reason: "CLOCK_ROLLBACK" });
		clock.now = sentAt + window;
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "RETRY_WINDOW_EXPIRED",
		});
		clock.now = sentAt + window - 1;
		moved.gone = true;
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "RESOURCE_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(1);
		moved.gone = false;
		expect(await runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
	});
});

describe("after a reload", () => {
	test("pending stays blocked; retry needs a complete command (resubmit or application store)", async () => {
		const store = createMemoryIntentStore();
		const before = setup({
			store,
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
		});
		const id = intentOf(await before.runner.submit(scope, invite));
		// A new page: new runner and registry, same durable store, no command in memory.
		const after = setup({ store, client: before.client, retryWindow: { serverRetentionMs: DAY } });
		expect(await after.runner.unresolved(scope, project)).toMatchObject([
			{ intentId: id, status: "unknown" },
		]);
		expect(await after.runner.retry(scope, project, id)).toMatchObject({
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(
			await after.runner.retry(scope, project, id, {
				command: { ...invite, expiresAt: new Date("2030-05-05T05:05:05.556Z") },
			}),
		).toMatchObject({ reason: "COMMAND_MISMATCH" });
		expect(before.client.sent).toHaveLength(1);
		// Submitting the identical command again is blocked, and supplies the command for retry.
		expect(await after.runner.submit(scope, invite)).toMatchObject({ reason: "UNRESOLVED_INTENT" });
		expect(await after.runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(keyOf(before.client.sent[1])).toBe(keyOf(before.client.sent[0]));
	});

	test("retry captures the supplied command before reading storage", async () => {
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
		});
		const id = intentOf(await runner.submit(scope, invite));
		const expiresAt = new Date(invite.expiresAt);
		const options = { command: { ...invite, expiresAt } };

		expiresAt.setTime(Number.NaN);
		const invalid = runner.retry(scope, project, id, options);
		expiresAt.setTime(invite.expiresAt.getTime());
		expect(await invalid).toMatchObject({ reason: "COMMAND_MISMATCH" });
		expect(client.sent).toHaveLength(1);

		const retry = runner.retry(scope, project, id, options);
		expiresAt.setTime(0);
		options.command = { ...invite, expiresAt: new Date(1) };
		expect(await retry).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
		expect(client.sent[1]).toEqual(client.sent[0]);
	});

	test("an application retry store replays the exact projected command", async () => {
		const secure = new Map<string, ProjectedCommand>();
		const retryCommands = {
			save: (id: string, command: ProjectedCommand) => void secure.set(id, command),
			load: (id: string) => structuredClone(secure.get(id)),
			delete: (id: string) => void secure.delete(id),
		};
		const store = createMemoryIntentStore();
		const before = setup({
			store,
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
			extra: { retryCommands },
		});
		const id = intentOf(await before.runner.submit(scope, invite));
		expect(secure.has(id)).toBe(true);
		const after = setup({
			store,
			client: before.client,
			retryWindow: { serverRetentionMs: DAY },
			extra: { retryCommands },
		});
		expect(await after.runner.retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(before.client.sent[1]).toEqual(before.client.sent[0]);
		expect(secure.size).toBe(0);
	});
});

describe("resolution, abandon and release", () => {
	test("the resolver settles applied / not_applied; anything else stays unknown", async () => {
		const answers = ["unknown", "yes", "throw", "not_applied", "applied"];
		const resolveOutcome = () => {
			const answer = answers.shift();
			if (answer === "throw") throw new Error("resolver down");
			return answer as never;
		};
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT"), httpError(0, "TIMEOUT")],
			extra: { resolveOutcome },
		});
		const id = intentOf(await runner.submit(scope, grant));
		for (let index = 0; index < 3; index += 1) {
			expect(await runner.reconcile(scope, project, id)).toMatchObject({
				status: "unknown",
				code: "UNRESOLVED",
			});
		}
		expect(await runner.reconcile(scope, project, id)).toMatchObject({
			status: "not_applied",
			code: "RESOLVED_NOT_APPLIED",
		});
		const id2 = intentOf(await runner.submit(scope, grant));
		expect(await runner.reconcile(scope, project, id2)).toMatchObject({
			status: "applied",
			code: "RESOLVED_APPLIED",
		});
		expect(client.sent).toHaveLength(2);
		const none = setup({ answers: [httpError(0, "TIMEOUT")] });
		const id3 = intentOf(await none.runner.submit(scope, grant));
		expect(await none.runner.reconcile(scope, project, id3)).toMatchObject({
			reason: "RESOLVER_MISSING",
		});
	});

	test("abandon keeps blocking; release needs a literal true acknowledgement", async () => {
		const acks: unknown[] = [false, "true", true];
		const { runner, client } = setup({
			answers: [httpError(0, "TIMEOUT")],
			retryWindow: { serverRetentionMs: DAY },
			extra: { acknowledgeDuplicateRisk: () => acks.shift() as boolean },
		});
		const id = intentOf(await runner.submit(scope, grant));
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.abandon(scope, project, id)).toMatchObject({ status: "abandoned" });
		expect(await runner.submit(scope, grant)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(await runner.retry(scope, project, id)).toMatchObject({
			reason: "ABANDONED_NEEDS_RESOLUTION",
		});
		expect(await runner.unresolved(scope, project)).toMatchObject([{ status: "abandoned" }]);
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(client.sent).toHaveLength(1);
		expect(await runner.release(scope, project, id)).toMatchObject({ status: "released" });
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "applied" });
		expect(client.sent).toHaveLength(2);
	});

	test("without an acknowledger, an abandoned intent can never be released", async () => {
		const { runner, client } = setup({ answers: [httpError(0, "TIMEOUT")] });
		const id = intentOf(await runner.submit(scope, grant));
		await runner.abandon(scope, project, id);
		expect(await runner.release(scope, project, id)).toMatchObject({
			reason: "ACKNOWLEDGEMENT_REQUIRED",
		});
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
		expect(client.sent).toHaveLength(1);
	});
});

describe("invitations", () => {
	test("the token goes to the callback once; outcomes never contain it; copy is one-time", async () => {
		const handed: unknown[] = [];
		const copies: number[] = [];
		const { runner } = setup({
			answers: [
				{
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "tok_SECRET" },
				},
			],
			extra: {
				onInvitationIssued: (issued) => {
					handed.push(issued);
					return { copyLink: () => void copies.push(1) };
				},
			},
		});
		const outcome = await runner.submit(scope, invite);
		expect(handed).toEqual([{ resource: project, invitationId: "inv_1", token: "tok_SECRET" }]);
		expect(JSON.stringify(outcome).includes("tok_SECRET")).toBe(false);
		if (outcome.status !== "applied" || outcome.invitation?.delivery !== "copy_available")
			throw new Error("copy");
		expect(await outcome.invitation.copyLink()).toBe(true);
		expect(await outcome.invitation.copyLink()).toBe(false);
		expect(copies).toEqual([1]);
	});

	test("a throwing callback keeps the applied result and settles the intent", async () => {
		const changed: unknown[] = [];
		const { runner, client } = setup({
			answers: [
				{
					ok: true,
					code: "APPLIED",
					sharingRevision: "3",
					invitation: { id: "inv_1", token: "t" },
				},
			],
			extra: {
				onInvitationIssued: () => {
					throw new Error("mailer down");
				},
				onChanged: () => {
					changed.push(1);
					throw new Error("cache hook broken");
				},
			},
		});
		expect(await runner.submit(scope, invite)).toMatchObject({
			status: "applied",
			code: "APPLIED",
			invitation: { delivery: "failed", invitationId: "inv_1" },
		});
		expect(changed).toEqual([1]);
		expect(await runner.unresolved(scope, project)).toEqual([]);
		expect(client.sent).toHaveLength(1);
	});

	test("ALREADY_APPLIED for an invitation reports a lost token, never a link", async () => {
		const handed: unknown[] = [];
		const { runner } = setup({
			answers: [httpError(0, "TIMEOUT"), ALREADY],
			retryWindow: { serverRetentionMs: DAY },
			extra: { onInvitationIssued: (issued) => void handed.push(issued) },
		});
		const id = intentOf(await runner.submit(scope, invite));
		expect(await runner.retry(scope, project, id)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
			invitation: { delivery: "token_lost" },
		});
		expect(handed).toEqual([]);
	});

	test("a settle that cannot be written still reports applied, and keeps blocking", async () => {
		const inner = createMemoryIntentStore();
		let failWrites = false;
		const store: IntentStore = {
			durability: "memory",
			update: (id, change) => {
				if (failWrites) return Promise.reject(new Error("disk full"));
				return inner.update(id, change);
			},
			read: (id) => inner.read(id),
			entries: () => inner.entries(),
		};
		const pending = deferred<WireMutationResult>();
		const { runner, client } = setup({ store, answers: [pending.promise] });
		const running = runner.submit(scope, grant);
		await new Promise((resolve) => setTimeout(resolve, 5));
		failWrites = true;
		pending.resolve(APPLIED);
		expect(await running).toMatchObject({ status: "applied", recordRetained: true });
		failWrites = false;
		expect(await runner.submit(scope, grant)).toMatchObject({ status: "blocked" });
		expect(client.sent).toHaveLength(1);
	});
});
