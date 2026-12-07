/**
 * The admission state machine on real SQLite: Sharing is called at most once per admission, by one
 * owner, before the signed expiry; every other case answers from the record or as unknown. Also two
 * executors on one database, sequence order, the invitation opt-out, lookup scope, bounded calls,
 * effect-time clock checks and policy recovery.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeCloud } from "@rolebook/connector-protocol/testing";
import { createSqlitePolicyStore } from "@rolebook/sharing-sqlite";
import { idempotencyKey, sha256 } from "../src/commands.js";
import {
	type ConnectorStateStore,
	type ConsoleConnector,
	type ConsoleSharing,
	createSqlConnectorStateStore,
} from "../src/index.js";
import {
	connectorFor,
	DANA,
	document,
	ENVIRONMENT,
	OTHER_TENANT,
	openHarness,
	PRIYA,
	PROJECT,
	SERVICE_KEY,
	TENANT,
} from "./fixture.js";
import { grant, scenario, until } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	await current?.dispose();
	current = undefined;
	for (const step of cleanup.splice(0).reverse()) await step();
});
async function start(options: Parameters<typeof scenario>[0] = {}) {
	current = await scenario(options);
	return current;
}

type Tenant = ReturnType<ConsoleSharing["forTenant"]>;
type Harness = Awaited<ReturnType<typeof scenario>>["harness"];

/** The harness Sharing with `execute` replaced; it counts every call that reached Sharing. */
function counting(real: Harness["sharing"], execute?: (tenant: Tenant) => Tenant["execute"]) {
	const calls: unknown[] = [];
	const sharing: ConsoleSharing = {
		inspectionEnabled: real.inspectionEnabled ?? false,
		forTenant(context) {
			const tenant = real.forTenant(context);
			const run = execute ? execute(tenant) : tenant.execute.bind(tenant);
			return {
				...tenant,
				execute: (command: Parameters<Tenant["execute"]>[0]) => {
					calls.push(command);
					return run(command);
				},
			} as Tenant;
		},
		policies: real.policies,
		customRoles: real.customRoles,
		current: () => real.current(),
		refresh: () => real.refresh(),
	};
	return { sharing, calls };
}

/**
 * The harness Sharing with `customRoles` wrapped: `list` and `set` run the given hooks first, and
 * every `set` that reaches Sharing is recorded. Writes one role at a time are recorded too, so a
 * test can show the connector makes none.
 */
function roleSharing(
	real: Harness["sharing"],
	hooks: {
		readonly list?: () => void | Promise<void>;
		readonly set?: (input: unknown) => unknown | Promise<unknown>;
		/** After Sharing answered `set`: may throw, as a call that committed and then failed. */
		readonly after?: (result: unknown) => void | Promise<void>;
	} = {},
) {
	const sets: unknown[] = [];
	const singles: unknown[] = [];
	const roles = real.customRoles;
	const set = roles.set;
	if (!set) throw new Error("the harness policy store supports customRoles.set");
	const sharing: ConsoleSharing = {
		...counting(real).sharing,
		customRoles: {
			list: async (input) => {
				const listed = await roles.list(input);
				await hooks.list?.();
				return listed;
			},
			define: (input) => {
				singles.push(input);
				return roles.define(input);
			},
			remove: (input) => {
				singles.push(input);
				return roles.remove(input);
			},
			set: async (input) => {
				const replaced = await hooks.set?.(input);
				if (replaced !== undefined) return replaced as never;
				sets.push(input);
				const result = await set(input);
				await hooks.after?.(result);
				return result;
			},
		},
	};
	return { sharing, sets, singles };
}

const readerRole = (extra: Record<string, unknown> = {}) => ({
	label: "custom:reader" as `custom:${string}`,
	resourceType: "project",
	name: "Reader",
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
	revision: 1,
	expectedRevision: 0,
	available: true,
	...extra,
});

const roleSet = (revision: number, roles: readonly ReturnType<typeof readerRole>[]) => ({
	tenantId: TENANT,
	revision,
	hash: sha256(roles),
	roles: [...roles],
});

const stateOf = (harness: Harness): ConnectorStateStore =>
	createSqlConnectorStateStore({
		executor: harness.executor,
		dialect: "sqlite",
		environmentId: ENVIRONMENT,
	});

const NOW = () => Date.now();
const changeHash = (params: unknown) => sha256({ name: "sharing.execute", params });

/** Seed an admission the way an earlier executor left it. */
async function seed(
	state: ConnectorStateStore,
	commandId: string,
	seq: number,
	params: ReturnType<typeof grant>,
	to: "pending" | "started",
	expiresAt = NOW() + 60_000,
) {
	const payloadHash = changeHash(params);
	expect(
		await state.admitCommand({
			tenantId: params.tenantId,
			commandId,
			seq,
			payloadHash,
			resourceType: params.change.resource.type,
			resourceId: params.change.resource.id,
			expiresAt,
		}),
	).toBe("admitted");
	if (to === "started")
		expect(await state.transition({ commandId, payloadHash, from: ["pending"], to })).toBe(true);
}

describe("Sharing is called at most once, before the signed expiry", () => {
	test("an admission that never started is not run after its expiry", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await seed(state, "cmd_never", 1, grant(DANA), "pending");
		const seen = counting(s.harness.sharing);
		s.harness.offset.ms = 61_000;
		await s.restart({ sharing: seen.sharing });
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { commandId: "cmd_never", seq: 1 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		expect(seen.calls).toHaveLength(0);
		expect(await s.harness.membership(DANA)).toBeUndefined();
		expect((await state.readReceipt("cmd_never"))?.state).toBe("expired");
	});

	test("a started admission is never called again: busy while its owner may live, then unknown", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await seed(state, "cmd_started", 1, grant(DANA), "started");
		const seen = counting(s.harness.sharing);
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			commandId: "cmd_started",
			seq: 1,
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		// Past its owner's wait (its expiry, when none was recorded) plus the clock allowance.
		s.harness.offset.ms = 60_000 + 60_000 + 1_000;
		await s.restart({ sharing: seen.sharing });
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Outcome unknown", retryable: false },
		});
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt("cmd_started"))?.state).toBe("unknown");
	});

	test("a call that fails is outcome unknown and never retried; a later commit is still recorded", async () => {
		const s = await start();
		let release: () => void = () => undefined;
		const late = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = counting(s.harness.sharing, (tenant) => async (command) => {
			await late;
			return tenant.execute(command);
		});
		await s.restart({ sharing: slow.sharing, commandTimeoutMs: 200 });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect(slow.calls).toHaveLength(1);
		release();
		const state = stateOf(s.harness);
		await until(
			async () => (await state.readReceipt(frame.commandId ?? ""))?.state === "committed",
		);
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "ALREADY_APPLIED" } } });
		expect(slow.calls).toHaveLength(1);
	});

	test("a refusal is recorded and answered again without another call", async () => {
		const s = await start();
		let refuse = true;
		const gated = counting(
			s.harness.sharing,
			(tenant) => async (command) =>
				refuse ? { ok: false, code: "FORBIDDEN" } : tenant.execute(command),
		);
		await s.restart({ sharing: gated.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 3 });
		expect(await s.result()).toMatchObject({
			result: { mutation: { ok: false, code: "FORBIDDEN" } },
		});
		refuse = false;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			result: { mutation: { ok: false, code: "FORBIDDEN" } },
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			commandId: frame.commandId,
			seq: 3,
		});
		expect(await s.result()).toMatchObject({
			result: { mutation: { ok: false, code: "FORBIDDEN" } },
		});
		expect(gated.calls).toHaveLength(1);
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});

	test("a refusal the wire cannot carry is final too, and not retried", async () => {
		const s = await start();
		const governed = counting(s.harness.sharing, () => async () => ({
			ok: false,
			code: "GOVERNANCE_REQUIRED",
		}));
		await s.restart({ sharing: governed.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "GOVERNANCE_REQUIRED", retryable: false },
		});
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ error: { message: "GOVERNANCE_REQUIRED" } });
		expect(governed.calls).toHaveLength(1);
	});
});

describe("sequence order", () => {
	test("every lower admission must have a result, not only the lowest", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		// Sequence 10 expired without starting; 11 is still owned by a live executor.
		await seed(state, "cmd_10", 10, grant(PRIYA, "viewer"), "pending", NOW() - 1_000);
		await seed(state, "cmd_11", 11, grant(PRIYA, "editor"), "started");
		const seen = counting(s.harness.sharing);
		await s.restart({ sharing: seen.sharing });
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 12 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt("cmd_10"))?.state).toBe("expired");
		expect((await state.readReceipt("cmd_11"))?.state).toBe("started");
	});

	test("a jump beyond the sequence bound is refused and admits nothing", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 2 ** 40 });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INVALID_PARAMS", details: { code: "SEQUENCE_JUMP" } },
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
	});

	test("sequence 0 is refused before admission", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 0 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INVALID_PARAMS" } });
	});
});

describe("the state store belongs to the connector's environment", () => {
	test("a store built for another environment is refused at construction", async () => {
		const s = await start();
		const foreign = createSqlConnectorStateStore({
			executor: s.harness.executor,
			dialect: "sqlite",
			environmentId: "env_other",
		});
		expect(() => connectorFor(s.harness, s.cloud.url, [s.key], { state: foreign })).toThrow(
			"another environment",
		);
	});

	test("a command ID reused in another tenant is a mismatch", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { commandId: "cmd_shared", seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		await s.cloud.signAndSend(
			"sharing.execute",
			{ ...grant(DANA), tenantId: OTHER_TENANT },
			{ commandId: "cmd_shared", seq: 2 },
		);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "DUPLICATE_MISMATCH" } });
	});
});

describe("two executors on one database", () => {
	async function pair() {
		const s = await start();
		const second = await openHarness({ path: join(s.harness.db.filename, "") });
		cleanup.push(() => second.db.close());
		const otherCloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: s.key,
		});
		cleanup.push(() => otherCloud.stop());
		const other: ConsoleConnector = connectorFor(second, otherCloud.url, [s.key]);
		cleanup.push(() => other.stop());
		await other.start();
		await otherCloud.nextFrame("hello", 3000);
		return { s, otherCloud };
	}

	const isApplied = (answer: { ok: boolean; result?: unknown }) =>
		answer.ok && (answer.result as { mutation: { code: string } }).mutation.code === "APPLIED";
	const consistent = (answer: { ok: boolean; result?: unknown; error?: { code: string } }) =>
		(!answer.ok && answer.error?.code === "BUSY") ||
		(answer.ok &&
			(answer.result as { mutation: { code: string } }).mutation.code === "ALREADY_APPLIED");

	test("one change delivered to both applies once, and the other answer agrees", async () => {
		const { s, otherCloud } = await pair();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		otherCloud.send(JSON.parse(JSON.stringify(frame)));
		const answers = await Promise.all([s.result(), otherCloud.nextFrame("command.result", 3000)]);
		expect(answers.filter(isApplied)).toHaveLength(1);
		const other = answers.find((answer) => !isApplied(answer));
		expect(other && consistent(other as never)).toBe(true);
		expect(await s.harness.membership(DANA)).toBe("viewer");
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});

	test("one executor refusing and one committing never both call Sharing", async () => {
		const s = await start();
		const second = await openHarness({ path: join(s.harness.db.filename, "") });
		cleanup.push(() => second.db.close());
		const otherCloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: s.key,
		});
		cleanup.push(() => otherCloud.stop());
		// This executor's Sharing would refuse; the other's would commit.
		const refusing = counting(s.harness.sharing, () => async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return { ok: false, code: "FORBIDDEN" };
		});
		const committing = counting(second.sharing);
		await s.restart({ sharing: refusing.sharing });
		const other = connectorFor(second, otherCloud.url, [s.key], { sharing: committing.sharing });
		cleanup.push(() => other.stop());
		await other.start();
		await otherCloud.nextFrame("hello", 3000);
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		// The other executor receives it while this one's call is in flight.
		await until(() => refusing.calls.length === 1);
		otherCloud.send(JSON.parse(JSON.stringify(frame)));
		const [mine, theirs] = await Promise.all([
			s.result(),
			otherCloud.nextFrame("command.result", 3000),
		]);
		expect(refusing.calls.length + committing.calls.length).toBe(1);
		const refused = (answer: typeof mine) =>
			answer.ok && (answer.result as { mutation: { ok: boolean } }).mutation.ok === false;
		// Never one answer saying refused and the other applied.
		expect((refused(mine) && isApplied(theirs)) || (isApplied(mine) && refused(theirs))).toBe(
			false,
		);
		const state = stateOf(s.harness);
		const receipt = await state.readReceipt(frame.commandId ?? "");
		expect(receipt?.state === "committed").toBe((await s.harness.membership(DANA)) === "viewer");
	});

	test("a lower sequence on the other executor after a higher one is STALE", async () => {
		const { s, otherCloud } = await pair();
		await s.cloud.signAndSend("sharing.execute", grant(DANA, "editor"), { seq: 6 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		await otherCloud.signAndSend("sharing.execute", grant(DANA), { seq: 5 });
		expect(await otherCloud.nextFrame("command.result", 3000)).toMatchObject({
			ok: false,
			error: { code: "STALE" },
		});
		expect(await s.harness.membership(DANA)).toBe("editor");
	});
});

describe("invitations", () => {
	const invite = {
		tenantId: TENANT,
		change: {
			kind: "issueInvitation" as const,
			resource: PROJECT,
			recipient: { type: "email" as const, email: "guest@northwind.example" },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
		},
	};

	test("a pending invitation is not started by an instance that may not return its token", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const payloadHash = changeHash(invite);
		expect(
			await state.admitCommand({
				tenantId: TENANT,
				commandId: "cmd_invite",
				seq: 1,
				payloadHash,
				resourceType: PROJECT.type,
				resourceId: PROJECT.id,
				expiresAt: NOW() + 60_000,
			}),
		).toBe("admitted");
		const healthy = counting(s.harness.sharing);
		await s.restart({ sharing: healthy.sharing, exportInvitationTokens: false });
		await s.cloud.signAndSend("sharing.execute", invite, { commandId: "cmd_invite", seq: 1 });
		const answer = await s.result();
		// Not a verdict on the change: another instance may still start it, or it expires.
		expect(answer).toMatchObject({
			ok: false,
			error: {
				code: "BUSY",
				retryable: true,
				details: { reason: "INVITATION_TOKENS_NOT_EXPORTED" },
			},
		});
		expect(JSON.stringify(answer)).not.toContain("token");
		expect(healthy.calls).toHaveLength(0);
	});
});

describe("scope", () => {
	test("command.lookup finds a receipt only for the resource it was admitted for", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		const lookup = (resource: { type: string; id: string }) =>
			s.cloud.signAndSend("command.lookup", {
				tenantId: TENANT,
				commandId: frame.commandId ?? "",
				resource,
				executeExpiresAt: frame.expiresAt,
			});
		await lookup({ type: "project", id: "prj_other" });
		expect(await s.result()).toMatchObject({ result: { found: false, definitive: false } });
		await lookup(PROJECT);
		expect(await s.result()).toMatchObject({ result: { found: true } });
	});

	test("Sharing's idempotency key is derived from the environment and the command ID", async () => {
		const s = await start();
		const seen = counting(s.harness.sharing);
		await s.restart({ sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		const key = (seen.calls[0] as { idempotencyKey: string }).idempotencyKey;
		expect(key).toBe(idempotencyKey(ENVIRONMENT, frame.commandId ?? ""));
		expect(key).not.toBe(frame.commandId);
		expect(idempotencyKey("env_other", frame.commandId ?? "")).not.toBe(key);
	});

	test("a Sharing call that hangs is given up on as outcome unknown", async () => {
		const s = await start();
		const hung = counting(s.harness.sharing, () => () => new Promise(() => undefined));
		await s.restart({ sharing: hung.sharing, commandTimeoutMs: 200 });
		await s.cloud.signAndSend("sharing.execute", grant(PRIYA, "viewer"));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
	});
});

describe("every host and store call is bounded", () => {
	test("a hung store query fails the command and the queue moves on", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let hang = true;
		const stuck: ConnectorStateStore = {
			...state,
			readReceipt: (commandId) =>
				hang ? new Promise(() => undefined) : state.readReceipt(commandId),
		};
		await s.restart({ state: stuck, commandTimeoutMs: 200 });
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		// Nothing ran before the store answered, so the change may be retried.
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		hang = false;
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 2 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
	});

	test("a hung policy publish is outcome unknown and the queue moves on", async () => {
		const s = await start();
		const real = s.harness.sharing;
		const sharing = {
			...counting(real).sharing,
			policies: {
				readVersion: (input: never) => real.policies.readVersion(input),
				saveDraft: (input: never) => real.policies.saveDraft(input),
				publish: () => new Promise(() => undefined),
			} as never,
		};
		await s.restart({ sharing, commandTimeoutMs: 200 });
		const next = withCommenter();
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(next), document: next });
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
	});
});

describe("the clock is checked immediately before each effect", () => {
	test("a change does not start when the clock turns invalid before it", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let broken = false;
		const flipping: ConnectorStateStore = {
			...state,
			async hasUnresolvedBefore(seq) {
				broken = true;
				return state.hasUnresolvedBefore(seq);
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({
			state: flipping,
			sharing: seen.sharing,
			clock: () => (broken ? new Date(Number.NaN) : new Date()),
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "CLOCK_SKEW" } });
		expect(seen.calls).toHaveLength(0);
	});

	test("a policy is neither drafted nor published when the clock turns invalid before it", async () => {
		const s = await start();
		const real = s.harness.sharing;
		let broken = false;
		const calls: string[] = [];
		const sharing = {
			...counting(real).sharing,
			policies: {
				readVersion: async (input: never) => {
					broken = true;
					return real.policies.readVersion(input);
				},
				saveDraft: (input: never) => {
					calls.push("saveDraft");
					return real.policies.saveDraft(input);
				},
				publish: (input: never) => {
					calls.push("publish");
					return real.policies.publish(input);
				},
			} as never,
		};
		await s.restart({ sharing, clock: () => (broken ? new Date(Number.NaN) : new Date()) });
		const next = withCommenter();
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(next), document: next });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "CLOCK_SKEW" } });
		expect(calls).toEqual([]);
	});

	test("no role is written when the clock turns invalid before the write", async () => {
		const s = await start();
		let broken = false;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				broken = true;
			},
		});
		await s.restart({
			sharing: wrapped.sharing,
			clock: () => (broken ? new Date(Number.NaN) : new Date()),
		});
		await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [readerRole()]));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "CLOCK_SKEW" } });
		expect(wrapped.sets).toEqual([]);
		expect(wrapped.singles).toEqual([]);
	});
});

function withCommenter(extra = "project_commenter") {
	return {
		...document,
		roles: {
			...document.roles,
			[extra]: {
				label: extra,
				scope: "project",
				rules: [{ effect: "allow" as const, permission: "project:read" }],
			},
		},
	};
}

/** A local operator publishes a correction over whatever is active. */
async function localPublish(sharing: Harness["sharing"]) {
	const active = await sharing.refresh();
	const base = await sharing.policies.readVersion({ digest: active.digest });
	if (!base.ok) throw new Error("no base");
	const actor = { type: "user", id: "usr_operator" };
	const local = await sharing.policies.saveDraft({
		policy: {
			...base.policy,
			roles: {
				...base.policy.roles,
				project_local: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		} as never,
		label: "local fix",
		actor,
	});
	if (!local.ok) throw new Error("no local draft");
	const published = await sharing.policies.publish({
		digest: local.digest,
		expectedGeneration: active.generation,
		actor,
	});
	expect(published).toMatchObject({ ok: true });
	return local.digest;
}

describe("policy.activate recovery", () => {
	/** The state store, with recording the active policy failing while `crash.on` is set. */
	function crashing(state: ConnectorStateStore) {
		const crash = { on: true };
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				if (key === "policy" && crash.on) throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		return { store, crash };
	}

	test("a retry after a local publish never publishes the older policy over it", async () => {
		const s = await start();
		const { store, crash } = crashing(stateOf(s.harness));
		await s.restart({ state: store });
		const next = withCommenter();
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		crash.on = false;
		const local = await localPublish(s.harness.sharing);
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "GENERATION_CONFLICT" } },
		});
		expect((await s.harness.sharing.refresh()).digest).toBe(local);
	});

	test("A loses its record, B fails, a local correction lands: retrying A does not overwrite it", async () => {
		const s = await start();
		const { store, crash } = crashing(stateOf(s.harness));
		const real = s.harness.sharing;
		const sharing = {
			...counting(real).sharing,
			policies: {
				readVersion: (input: never) => real.policies.readVersion(input),
				saveDraft: (input: never) => real.policies.saveDraft(input),
				publish: async (input: { digest: string }) =>
					input.digest === draftB
						? { ok: false, code: "DEFINITION_INCOMPATIBLE" }
						: real.policies.publish(input as never),
			} as never,
		};
		let draftB = "";
		await s.restart({ state: store, sharing });
		const a = withCommenter("project_a");
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(a), document: a });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		crash.on = false;
		const b = withCommenter("project_b");
		// B is prepared against A's generation and refused at publish.
		const before = new Set((await stateOf(s.harness).list("policy/intent/")).map(([key]) => key));
		const original = real.policies.saveDraft.bind(real.policies);
		(sharing.policies as { saveDraft: unknown }).saveDraft = async (input: never) => {
			const saved = await original(input);
			if (saved.ok) draftB = saved.digest;
			return saved;
		};
		await s.cloud.signAndSend("policy.activate", { number: 3, hash: sha256(b), document: b });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_INVALID" } });
		const intents = (await stateOf(s.harness).list("policy/intent/")).map(([key]) => key);
		expect(intents.filter((key) => !before.has(key))).toHaveLength(1);
		const local = await localPublish(real);
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(a), document: a });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect((await real.refresh()).digest).toBe(local);
	});

	test("the same policy.activate and tenantRoles.set envelopes are answered again", async () => {
		const s = await start();
		const next = withCommenter();
		const policy = await s.cloud.signAndSend("policy.activate", {
			number: 2,
			hash: sha256(next),
			document: next,
		});
		expect(await s.result()).toMatchObject({ ok: true });
		s.cloud.resend(policy.id);
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 2 } });
		const roles = [
			{
				label: "custom:reader" as const,
				resourceType: "project",
				name: "Reader",
				template: "viewer",
				rules: [{ effect: "allow" as const, permission: "project:read" }],
				revision: 1,
				expectedRevision: 0,
				available: true,
			},
		];
		const set = await s.cloud.signAndSend("tenantRoles.set", {
			tenantId: TENANT,
			revision: 1,
			hash: sha256(roles),
			roles,
		});
		expect(await s.result()).toMatchObject({ ok: true });
		s.cloud.resend(set.id);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
	});
});

describe("orphans and failure paths", () => {
	test("an orphaned admission gets its final state at start, with no redelivery", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await seed(state, "cmd_orphan", 1, grant(DANA), "started", NOW() - 200_000);
		await seed(state, "cmd_never", 2, grant(PRIYA, "viewer"), "pending", NOW() - 1_000);
		await s.restart();
		await until(async () => (await state.readReceipt("cmd_orphan"))?.state === "unknown");
		expect((await state.readReceipt("cmd_never"))?.state).toBe("expired");
	});

	test("a refusal that cannot be recorded is outcome unknown", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const failing: ConnectorStateStore = {
			...state,
			async transition(change) {
				if (change.to === "refused") throw new Error("database unavailable");
				return state.transition(change);
			},
		};
		const refusing = counting(s.harness.sharing, () => async () => ({
			ok: false,
			code: "FORBIDDEN",
		}));
		await s.restart({ state: failing, sharing: refusing.sharing });
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
	});

	test("a call given up on that later fails, or commits without a receipt, stays unknown", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let completeFails = false;
		const store: ConnectorStateStore = {
			...state,
			async completeReceipt(input) {
				if (completeFails) throw new Error("database unavailable");
				return state.completeReceipt(input);
			},
		};
		let finish: (value: unknown) => void = () => undefined;
		let fail: (error: Error) => void = () => undefined;
		const slow = counting(
			s.harness.sharing,
			() => () =>
				new Promise((resolve, reject) => {
					finish = resolve;
					fail = reject;
				}) as never,
		);
		await s.restart({ state: store, sharing: slow.sharing, commandTimeoutMs: 200 });
		const rejected = await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		expect(await s.result()).toMatchObject({ error: { message: "Outcome unknown" } });
		fail(new Error("transaction aborted"));
		const committed = await s.cloud.signAndSend("sharing.execute", grant(PRIYA, "viewer"), {
			seq: 2,
		});
		expect(await s.result()).toMatchObject({ error: { message: "Outcome unknown" } });
		completeFails = true;
		finish({ ok: true, code: "APPLIED", sharingRevision: "r1" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect((await state.readReceipt(rejected.commandId ?? ""))?.state).toBe("unknown");
		expect((await state.readReceipt(committed.commandId ?? ""))?.state).toBe("unknown");
	});
});

describe("start time, sweep grace and losing executors", () => {
	test("a start write that ends after expiry never reaches Sharing", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const slowStart: ConnectorStateStore = {
			...state,
			async transition(change) {
				const done = await state.transition(change);
				// The start write waited on a lock until the command expired.
				if (change.to === "started") s.harness.offset.ms = 120_000;
				return done;
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({ state: slowStart, sharing: seen.sharing });
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("expired");
	});

	test("an expired delivery of a still-open admission does not start it", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await seed(state, "cmd_open", 1, grant(DANA), "pending", NOW() + 50_000);
		const seen = counting(s.harness.sharing);
		await s.restart({ sharing: seen.sharing });
		const now = Date.now();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			commandId: "cmd_open",
			seq: 1,
			issuedAt: new Date(now - 30_000).toISOString(),
			expiresAt: new Date(now - 1_000).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt("cmd_open"))?.state).toBe("pending");
	});

	test("a sweeper with a short timeout and a clock ahead leaves a live owner alone", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		// Owner A started just before its expiry, two seconds ago, and waits up to 30 seconds.
		const params = grant(PRIYA, "viewer");
		await seed(state, "cmd_owner", 1, params, "pending", NOW() - 2_000);
		expect(
			await state.transition({
				commandId: "cmd_owner",
				payloadHash: changeHash(params),
				from: ["pending"],
				to: "started",
				waitUntil: NOW() - 2_000 + 30_000,
			}),
		).toBe(true);
		const seen = counting(s.harness.sharing);
		s.harness.offset.ms = 59_000;
		await s.restart({ sharing: seen.sharing, commandTimeoutMs: 100 });
		s.cloud.advanceClock(59_000);
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 2 });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect((await state.readReceipt("cmd_owner"))?.state).toBe("started");
		expect(seen.calls).toHaveLength(0);
	});

	test("a losing executor past expiry answers the winner's commit, not COMMAND_EXPIRED", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const params = grant(DANA);
		await seed(state, "cmd_race", 1, params, "pending");
		const payloadHash = changeHash(params);
		let raced = false;
		const racing: ConnectorStateStore = {
			...state,
			async hasUnresolvedBefore(seq) {
				if (!raced) {
					raced = true;
					// Executor B starts and commits it, then this executor's clock passes the expiry.
					await state.transition({
						commandId: "cmd_race",
						payloadHash,
						from: ["pending"],
						to: "started",
					});
					await state.completeReceipt({
						commandId: "cmd_race",
						payloadHash,
						sharingRevision: "r_b",
					});
					s.harness.offset.ms = 120_000;
				}
				return state.hasUnresolvedBefore(seq);
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({ state: racing, sharing: seen.sharing });
		await s.cloud.signAndSend("sharing.execute", params, { commandId: "cmd_race", seq: 1 });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED", sharingRevision: "r_b" } },
		});
		expect(seen.calls).toHaveLength(0);
	});

	test("a class-based state store works", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		class Store {
			readonly environmentId = ENVIRONMENT;
			highestCommittedSeq() {
				return state.highestCommittedSeq();
			}
			readReceipt(id: string) {
				return state.readReceipt(id);
			}
			admitCommand(a: Parameters<ConnectorStateStore["admitCommand"]>[0]) {
				return state.admitCommand(a);
			}
			transition(c: Parameters<ConnectorStateStore["transition"]>[0]) {
				return state.transition(c);
			}
			completeReceipt(c: Parameters<ConnectorStateStore["completeReceipt"]>[0]) {
				return state.completeReceipt(c);
			}
			hasUnresolvedBefore(seq: number) {
				return state.hasUnresolvedBefore(seq);
			}
			sweep(now: number, skew: number) {
				return state.sweep(now, skew);
			}
			read(key: string) {
				return state.read(key);
			}
			write(key: string, value: string) {
				return state.write(key, value);
			}
			writeOnce(key: string, value: string) {
				return state.writeOnce(key, value);
			}
			compareAndSet(key: string, expected: string | undefined, value: string) {
				return state.compareAndSet(key, expected, value);
			}
			list(prefix: string) {
				return state.list(prefix);
			}
		}
		await s.restart({ state: new Store() });
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
	});

	test("a database serialization failure or busy database answers BUSY", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		for (const code of ["40001", "40P01", "SQLITE_BUSY"]) {
			const failing: ConnectorStateStore = {
				...state,
				async admitCommand() {
					throw Object.assign(new Error("lost a race"), { code });
				},
			};
			await s.restart({ state: failing });
			await s.cloud.signAndSend("sharing.execute", grant(DANA));
			expect(await s.result()).toMatchObject({
				ok: false,
				error: { code: "BUSY", retryable: true },
			});
		}
	});
});

describe("policy ordering and role recovery", () => {
	test("a delayed older policy number never publishes over a newer one", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const crash = { on: false };
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				if (key === "policy" && crash.on) throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		await s.restart({ state: store });
		const first = withCommenter("project_one");
		await s.cloud.signAndSend("policy.activate", {
			number: 1,
			hash: sha256(first),
			document: first,
		});
		expect(await s.result()).toMatchObject({ ok: true });
		// Number 3 publishes; its executor stops before recording it.
		crash.on = true;
		const third = withCommenter("project_three");
		await s.cloud.signAndSend("policy.activate", {
			number: 3,
			hash: sha256(third),
			document: third,
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		const afterThree = (await s.harness.sharing.refresh()).digest;
		crash.on = false;
		const second = withCommenter("project_two");
		await s.cloud.signAndSend("policy.activate", {
			number: 2,
			hash: sha256(second),
			document: second,
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "NEWER_POLICY" } },
		});
		expect((await s.harness.sharing.refresh()).digest).toBe(afterThree);
	});

	test("a role restricted locally after an unrecorded write is not overwritten on retry", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let failRecord = true;
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				// The reservation succeeds; the record after the set is lost.
				if (key.startsWith("tenantRoles/") && expected !== undefined && failRecord)
					throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		await s.restart({ state: store });
		const set = roleSet(1, [readerRole()]);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Role set applied, not recorded", retryable: true },
		});
		failRecord = false;
		// A local administrator restricts the role.
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const restricted = [{ effect: "deny" as const, permission: "project:read" }];
		const defined = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: restricted,
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		expect(defined.ok).toBe(true);
		await s.cloud.signAndSend("tenantRoles.set", set);
		// Its own call may have committed and Sharing moved since: the edit is not overwritten.
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" }, retryable: false },
		});
		const after = await roles.list({ tenantId: TENANT });
		const role = after.ok ? after.roles.find((view) => view.name === "custom:reader") : undefined;
		expect(role?.rules).toEqual(restricted);
	});

	test("a set applied but not recorded is recorded by its retry without a second write", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let failRecord = true;
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				if (key.startsWith("tenantRoles/") && expected !== undefined && failRecord)
					throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		const wrapped = roleSharing(s.harness.sharing);
		await s.restart({ state: store, sharing: wrapped.sharing });
		const set = roleSet(1, [readerRole()]);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			error: { message: "Role set applied, not recorded", retryable: true },
		});
		failRecord = false;
		const before = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		const after = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		// The retry's set found everything in place and wrote nothing.
		expect(after.ok && after.revision).toBe(before.ok && before.revision);
		expect(wrapped.sets).toHaveLength(2);
		expect(wrapped.singles).toEqual([]);
	});
});

describe("closing an unstarted call", () => {
	test("when the expiry cannot be recorded after the start write, the answer is BUSY", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				if (change.to === "expired") throw new Error("database unavailable");
				const done = await state.transition(change);
				if (change.to === "started") s.harness.offset.ms = 120_000;
				return done;
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({ state: store, sharing: seen.sharing });
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect(seen.calls).toHaveLength(0);
	});
});

describe("the call and its windows", () => {
	test("Sharing is called in the same continuation as the last clock check", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let armed = false;
		let broken = false;
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				const done = await state.transition(change);
				if (change.to === "started") armed = true;
				return done;
			},
		};
		const seenBroken: boolean[] = [];
		const seen = counting(s.harness.sharing, (tenant) => (command) => {
			seenBroken.push(broken);
			return tenant.execute(command);
		});
		await s.restart({
			state: store,
			sharing: seen.sharing,
			clock: () => {
				if (broken) return new Date(Number.NaN);
				// Any work deferred past this read sees an invalid clock.
				if (armed)
					queueMicrotask(() => {
						broken = true;
					});
				return new Date();
			},
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		await s.result();
		expect(seenBroken).toEqual([false]);
	});

	test("a delivery whose own window closed after the start hands the admission back", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await seed(state, "cmd_back", 1, grant(DANA), "pending", NOW() + 50_000);
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				const done = await state.transition(change);
				if (change.to === "started") s.harness.offset.ms = 3_000;
				return done;
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({ state: store, sharing: seen.sharing });
		const now = Date.now();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			commandId: "cmd_back",
			seq: 1,
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + 2_000).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt("cmd_back"))?.state).toBe("pending");
	});

	test("a clock that turns invalid after the start hands the admission back", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let broken = false;
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				const done = await state.transition(change);
				if (change.to === "started") broken = true;
				return done;
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({
			state: store,
			sharing: seen.sharing,
			clock: () => (broken ? new Date(Number.NaN) : new Date()),
		});
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "CLOCK_SKEW" } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("pending");
	});

	test("a loser that saw no admission answers the winner's outcome, not COMMAND_EXPIRED", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const params = grant(DANA);
		let first = true;
		const racing: ConnectorStateStore = {
			...state,
			async readReceipt(commandId) {
				const found = await state.readReceipt(commandId);
				if (first && commandId === "cmd_won") {
					first = false;
					// Another instance admits and commits it; this one's clock passes the expiry.
					await seed(state, "cmd_won", 1, params, "started");
					await state.completeReceipt({
						commandId: "cmd_won",
						payloadHash: changeHash(params),
						sharingRevision: "r_w",
					});
					s.harness.offset.ms = 120_000;
					return undefined;
				}
				return found;
			},
		};
		await s.restart({ state: racing });
		await s.cloud.signAndSend("sharing.execute", params, { commandId: "cmd_won", seq: 1 });
		expect(await s.result()).toMatchObject({
			result: { mutation: { code: "ALREADY_APPLIED", sharingRevision: "r_w" } },
		});
	});
});

describe("admissions are kept", () => {
	test("a committed command ID stays bound long after its expiry", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		s.harness.offset.ms = 400 * 86_400_000;
		s.cloud.advanceClock(400 * 86_400_000);
		await s.restart();
		await s.cloud.nextFrame("hello", 3000).catch(() => undefined);
		// The unchanged envelope reads its recorded outcome.
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "ALREADY_APPLIED" } } });
		// A re-signed envelope reusing the ID with a fresh window and a higher sequence is not new.
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			commandId: frame.commandId,
			seq: 2,
		});
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "ALREADY_APPLIED" } } });
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});
});

describe("errors before any effect", () => {
	test("a tenant check that times out answers BUSY", async () => {
		const s = await start();
		await s.restart({ isTenantEnabled: () => new Promise(() => undefined), commandTimeoutMs: 200 });
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
	});

	test("SQLite busy or locked, as a code or a numeric result code, answers BUSY", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		for (const shape of [
			{ code: "SQLITE_LOCKED" },
			{ code: "ERR_SQLITE_ERROR", errcode: 5 },
			{ code: "ERR_SQLITE_ERROR", errcode: 517 },
			{ code: "X", cause: { code: "SQLITE_BUSY_SNAPSHOT" } },
		]) {
			const failing: ConnectorStateStore = {
				...state,
				async admitCommand() {
					throw Object.assign(new Error("busy"), shape);
				},
			};
			await s.restart({ state: failing });
			await s.cloud.signAndSend("sharing.execute", grant(DANA));
			expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		}
	});
});

describe("policy numbers bind one hash", () => {
	test("another hash under a reserved number is refused", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let crash = true;
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				// Number 2 publishes, but is never recorded as the active console policy.
				if (key === "policy" && crash) throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		await s.restart({ state: store });
		const one = withCommenter("project_one");
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(one), document: one });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		crash = false;
		const other = withCommenter("project_other");
		await s.cloud.signAndSend("policy.activate", {
			number: 2,
			hash: sha256(other),
			document: other,
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "NUMBER_RESERVED" } },
		});
		// Concurrent reservations of one number: exactly one hash wins it.
		const raced = await Promise.all(
			["a", "b"].map((h) =>
				state.writeOnce("policy/intent/7", JSON.stringify({ number: 7, hash: h.repeat(64) })),
			),
		);
		expect(new Set(raced).size).toBe(1);
	});
});

describe("role sets", () => {
	const reader = readerRole();
	const set = roleSet(1, [reader]);
	const legacyKey = `roles/${encodeURIComponent(TENANT)}`;

	test("a stale role view conflicts cleanly, writes nothing, and the retry applies the set", async () => {
		const s = await start();
		const real = s.harness.sharing;
		// This process's role view is stale: it still reports the revision before a local change.
		const before = await real.customRoles.list({ tenantId: TENANT });
		if (!before.ok) throw new Error("no roles");
		const local = await real.customRoles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:local",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: before.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		expect(local.ok).toBe(true);
		let stale = true;
		const wrapped = roleSharing(real);
		const sharing: ConsoleSharing = {
			...wrapped.sharing,
			customRoles: {
				...(wrapped.sharing.customRoles as NonNullable<ConsoleSharing["customRoles"]>),
				list: async (input) => {
					const listed = await real.customRoles.list(input);
					if (!stale || !listed.ok) return listed;
					stale = false;
					return { ...listed, revision: before.revision, roles: before.roles };
				},
			},
		};
		await s.restart({ sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		const refused = await real.customRoles.list({ tenantId: TENANT });
		expect(refused.ok && refused.revision).toBe(local.ok && local.revision);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		expect(wrapped.singles).toEqual([]);
	});

	test("a set racing a local edit applies whole or not at all, never interleaved", async () => {
		const s = await start();
		const real = s.harness.sharing;
		const a = readerRole({ label: "custom:a", name: "A" });
		const b = readerRole({ label: "custom:b", name: "B" });
		const local = async () => {
			const listed = await real.customRoles.list({ tenantId: TENANT });
			if (!listed.ok) throw new Error("no roles");
			const defined = await real.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:local",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: listed.revision,
				actor: { type: "user", id: "usr_owner" },
			});
			if (!defined.ok) throw new Error(defined.code);
		};
		let edit = true;
		// The local edit lands after the connector listed the roles and right before its one call.
		const wrapped = roleSharing(real, {
			set: async () => {
				if (!edit) return undefined;
				edit = false;
				await local();
				return undefined;
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		const both = roleSet(1, [a, b]);
		await s.cloud.signAndSend("tenantRoles.set", both);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		const live = async () => {
			const listed = await real.customRoles.list({ tenantId: TENANT });
			return listed.ok
				? listed.roles
						.filter((view) => !view.deletedAt)
						.map((view) => view.name)
						.sort()
				: [];
		};
		// Only the local edit is in place: neither role of the set was written.
		expect(await live()).toEqual(["custom:local"]);
		await s.cloud.signAndSend("tenantRoles.set", both);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		// The whole set, and the local role the console does not list, which is left alone.
		expect(await live()).toEqual(["custom:a", "custom:b", "custom:local"]);
		expect(wrapped.singles).toEqual([]);
	});

	test("a claimed set whose recorded role differs from the live one is written, not certified", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const other = [{ effect: "deny" as const, permission: "project:read" }];
		const defined = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: other,
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		if (!defined.ok) throw new Error("not defined");
		// A claim that recorded this role for set revision 1, from the revision now live.
		await stateOf(s.harness).write(
			`roles/${encodeURIComponent(TENANT)}`,
			JSON.stringify({
				setRevision: 1,
				hash: set.hash,
				at: defined.revision,
				roles: { [JSON.stringify(["project", "custom:reader"])]: { revision: 1, setRevision: 1 } },
				done: false,
			}),
		);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true });
		const after = await roles.list({ tenantId: TENANT });
		const role = after.ok ? after.roles.find((view) => view.name === "custom:reader") : undefined;
		expect(role?.rules).toEqual(reader.rules);
	});

	test("an unfinished claim of the previous version resumes atomically from its revision", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const a = readerRole({ label: "custom:a", name: "A" });
		const b = readerRole({ label: "custom:b", name: "B" });
		const both = roleSet(1, [a, b]);
		// The previous version claimed set revision 1, wrote A and recorded it, then stopped.
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const wrote = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:a",
			template: "viewer",
			rules: a.rules,
			expectedRevision: listed.revision,
			actor: { type: "user", id: "rolebook-console" },
		});
		if (!wrote.ok) throw new Error("not defined");
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({
				setRevision: 1,
				hash: both.hash,
				at: wrote.revision,
				roles: { [JSON.stringify(["project", "custom:a"])]: { revision: 1, setRevision: 1 } },
				done: false,
				attempt: "previous",
			}),
		);
		const wrapped = roleSharing(s.harness.sharing);
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", both);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		const after = await roles.list({ tenantId: TENANT });
		const live = after.ok
			? after.roles.filter((view) => !view.deletedAt).map((view) => view.name)
			: [];
		expect(live.sort()).toEqual(["custom:a", "custom:b"]);
		// One set call finished it, and the previous version's claim was not written again.
		expect(wrapped.sets).toHaveLength(1);
		expect(wrapped.singles).toEqual([]);
		expect(JSON.parse((await stateOf(s.harness).read(legacyKey)) ?? "{}").attempt).toBe("previous");
		// A newer set revision still sees A's console revision from that claim.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			roleSet(2, [readerRole({ label: "custom:a", name: "A", revision: 2, expectedRevision: 1 })]),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 2 } });
	});

	test("an unfinished claim of the previous version is not resumed over a later local change", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const a = readerRole({ label: "custom:a", name: "A" });
		const both = roleSet(1, [a, readerRole({ label: "custom:b", name: "B" })]);
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({
				setRevision: 1,
				hash: both.hash,
				at: listed.revision,
				roles: {},
				done: false,
			}),
		);
		// A local edit since the claim's last recorded write.
		const local = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:a",
			template: "viewer",
			rules: [{ effect: "deny", permission: "project:read" }],
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		if (!local.ok) throw new Error("not defined");
		const wrapped = roleSharing(s.harness.sharing);
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", both);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" }, retryable: false },
		});
		expect(wrapped.sets).toEqual([]);
		// A lower set revision than the claim's is STALE too, and a newer one is applied.
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({ setRevision: 5, hash: both.hash, at: listed.revision, done: true }),
		);
		await s.cloud.signAndSend("tenantRoles.set", roleSet(4, [a]));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		await s.cloud.signAndSend(
			"tenantRoles.set",
			roleSet(6, [readerRole({ label: "custom:a", name: "A", revision: 1, expectedRevision: 0 })]),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 6 } });
	});

	test("an older set revision never applies once a newer one is reserved", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const key = `tenantRoles/${encodeURIComponent(TENANT)}`;
		let reserveNewer = true;
		// Another executor reserves set revision 2 after this one read the record and listed the roles.
		const wrapped = roleSharing(s.harness.sharing, {
			list: async () => {
				if (!reserveNewer) return;
				reserveNewer = false;
				await state.write(key, JSON.stringify({ intent: { revision: 2, hash: "b".repeat(64) } }));
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
		expect(wrapped.sets).toEqual([]);
	});

	test("a live role the console does not list, and that is not usable, refuses the set", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const local = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:local",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		if (!local.ok) throw new Error("not defined");
		// Its stored rules no longer decode: the role is live but `invalid`.
		await s.harness.executor.query(
			"UPDATE rolebook_tenant_role SET rules = 'not json' WHERE tenant_id = ? AND name = 'custom:local'",
			[TENANT],
		);
		const wrapped = roleSharing(s.harness.sharing);
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: {
				code: "POLICY_INVALID",
				retryable: false,
				details: { role: { resourceType: "project", label: "custom:local" } },
			},
		});
		const after = await createSqlitePolicyStore({ executor: s.harness.executor }).readTenantRoles({
			tenantId: TENANT,
		});
		expect(after.revision).toBe(local.revision);
		expect(after.roles.map((role) => role.name)).toEqual(["custom:local"]);
	});

	test("a set refused by a host check after its reservation can be retried after a local change", async () => {
		const s = await start();
		let armed = false;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				armed = true;
			},
		});
		let refuse = true;
		await s.restart({
			sharing: wrapped.sharing,
			isTenantEnabled: (tenantId) => !(armed && refuse) && tenantId === TENANT,
		});
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		expect(wrapped.sets).toEqual([]);
		refuse = false;
		// A local change since: the earlier attempt made no call, so it is not attributed to it.
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const local = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:local",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		expect(local.ok).toBe(true);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
	});

	/** A local administrator restricts `custom:reader`, as an edit after the console's commit. */
	async function localEdit(harness: Harness) {
		const roles = harness.sharing.customRoles;
		// From the store itself: another process may have written since this one's view.
		const revision = await createSqlitePolicyStore({
			executor: harness.executor,
		}).readTenantRolesRevision({ tenantId: TENANT });
		const edited = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [{ effect: "deny", permission: "project:read" }],
			expectedRevision: revision,
			actor: { type: "user", id: "usr_owner" },
		});
		if (!edited.ok) throw new Error(edited.code);
	}
	const readerRules = async (harness: Harness) =>
		(
			await createSqlitePolicyStore({ executor: harness.executor }).readTenantRoles({
				tenantId: TENANT,
			})
		).roles.find((role) => role.name === "custom:reader");

	test("a commit lost, then a retry refused by a host check, never lets a later retry overwrite a local edit", async () => {
		const s = await start();
		let attempt = 1;
		const wrapped = roleSharing(s.harness.sharing, {
			after: () => {
				if (attempt === 1) throw new Error("connection reset after commit");
			},
		});
		let refuseTenant = false;
		await s.restart({
			sharing: wrapped.sharing,
			isTenantEnabled: (tenantId) => !refuseTenant && tenantId === TENANT,
		});
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ error: { message: "Role set outcome unknown" } });
		attempt = 2;
		// The retry finds the set in place and reserves again; its host check then refuses.
		const wrappedList = roleSharing(s.harness.sharing, {
			list: () => {
				refuseTenant = true;
			},
		});
		await s.restart({
			sharing: wrappedList.sharing,
			isTenantEnabled: (tenantId) => !refuseTenant && tenantId === TENANT,
		});
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		refuseTenant = false;
		await localEdit(s.harness);
		await s.restart();
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
		expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
	});

	test("a commit lost, then a retry Sharing refuses, never lets a later retry overwrite a local edit", async () => {
		const s = await start();
		let attempt = 1;
		const wrapped = roleSharing(s.harness.sharing, {
			set: () => (attempt === 2 ? { ok: false, code: "REVISION_CONFLICT" } : undefined),
			after: () => {
				if (attempt === 1) throw new Error("connection reset after commit");
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ error: { message: "Role set outcome unknown" } });
		attempt = 2;
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		attempt = 3;
		await localEdit(s.harness);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
		expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
	});

	test("one executor's refused call never releases another executor's reservation of the same set", async () => {
		const s = await start();
		const second = await openHarness({ path: join(s.harness.db.filename, "") });
		cleanup.push(() => second.db.close());
		const otherCloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: s.key,
		});
		cleanup.push(() => otherCloud.stop());
		let bCommitted: () => void = () => undefined;
		const committedByB = new Promise<void>((resolve) => {
			bCommitted = resolve;
		});
		let frame: Awaited<ReturnType<typeof s.cloud.signAndSend>> | undefined;
		// B reserves the same set revision after A did, commits it, and loses its answer.
		const b = roleSharing(second.sharing, {
			after: () => {
				bCommitted();
				throw new Error("connection reset after commit");
			},
		});
		// A, already reserved, hands the same command to B, waits for B's commit, then is refused.
		let firstCall = true;
		const a = roleSharing(s.harness.sharing, {
			set: async () => {
				if (!firstCall) return undefined;
				firstCall = false;
				otherCloud.send(JSON.parse(JSON.stringify(frame)));
				await committedByB;
				return { ok: false, code: "REVISION_CONFLICT" };
			},
		});
		await s.restart({ sharing: a.sharing });
		const peer = connectorFor(second, otherCloud.url, [s.key], { sharing: b.sharing });
		cleanup.push(() => peer.stop());
		await peer.start();
		await otherCloud.nextFrame("hello", 3000);
		frame = await s.cloud.signAndSend("tenantRoles.set", set);
		const [first, other] = await Promise.all([
			s.result(),
			otherCloud.nextFrame("command.result", 3000),
		]);
		expect(first).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect(other).toMatchObject({ ok: false, error: { message: "Role set outcome unknown" } });
		// B's commit was never recorded; a local edit lands; a retry must not undo it.
		await localEdit(s.harness);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
		expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
	});

	test("a previous-version claim marked done but never recorded is not replayed over a local edit", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		// The previous version wrote the role, marked its claim done, and stopped before recording.
		const wrote = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: reader.rules,
			expectedRevision: listed.revision,
			actor: { type: "service", id: "rolebook-console" },
		});
		if (!wrote.ok) throw new Error("not defined");
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({
				setRevision: 1,
				hash: set.hash,
				at: wrote.revision,
				roles: { [JSON.stringify(["project", "custom:reader"])]: { revision: 1, setRevision: 1 } },
				done: true,
			}),
		);
		await localEdit(s.harness);
		await s.restart();
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
		expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
	});

	for (const done of [false, true]) {
		test(`a previous-version claim with no recorded revision (done: ${done}) is never replayed over a local edit`, async () => {
			const s = await start();
			const roles = s.harness.sharing.customRoles;
			const listed = await roles.list({ tenantId: TENANT });
			if (!listed.ok) throw new Error("no roles");
			const wrote = await roles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: reader.rules,
				expectedRevision: listed.revision,
				actor: { type: "service", id: "rolebook-console" },
			});
			if (!wrote.ok) throw new Error("not defined");
			await stateOf(s.harness).write(
				legacyKey,
				JSON.stringify({ setRevision: 1, hash: set.hash, roles: {}, done }),
			);
			await localEdit(s.harness);
			await s.restart();
			await s.cloud.signAndSend("tenantRoles.set", set);
			expect(await s.result()).toMatchObject({
				ok: false,
				error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
			});
			expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
			// And the strictness survives into the reservation: a second delivery answers the same.
			await s.cloud.signAndSend("tenantRoles.set", set);
			expect(await s.result()).toMatchObject({ error: { code: "STALE" } });
			expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
		});
	}

	test("a previous-version claim with no recorded revision is recorded when the set is exactly in place", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const wrote = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: reader.rules,
			expectedRevision: listed.revision,
			actor: { type: "service", id: "rolebook-console" },
		});
		if (!wrote.ok) throw new Error("not defined");
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({ setRevision: 1, hash: set.hash, roles: {}, done: false }),
		);
		await s.restart();
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
	});

	test("a written reservation keeps a claim's unattributed baseline after the claim is released", async () => {
		const s = await start();
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const wrote = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: reader.rules,
			expectedRevision: listed.revision,
			actor: { type: "service", id: "rolebook-console" },
		});
		if (!wrote.ok) throw new Error("not defined");
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({ setRevision: 1, hash: set.hash, roles: {}, done: false }),
		);
		// The set is exactly in place, so it is reserved and called; the call fails.
		const failing = roleSharing(s.harness.sharing, {
			set: () => {
				throw new Error("connection lost");
			},
		});
		await s.restart({ sharing: failing.sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false });
		const key = `tenantRoles/${encodeURIComponent(TENANT)}`;
		const reservation = async () =>
			JSON.parse((await stateOf(s.harness).read(key)) ?? "{}") as { intent?: { at?: string } };
		expect((await reservation()).intent?.at).toBe("unattributed");
		// With the claim released, the reservation alone keeps the strictness: a local edit is not
		// replayed.
		await stateOf(s.harness).write(
			legacyKey,
			JSON.stringify({ setRevision: 1, hash: set.hash, roles: {}, released: true }),
		);
		await localEdit(s.harness);
		await s.restart();
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
		expect(JSON.stringify(await readerRules(s.harness))).toContain("deny");
		expect((await reservation()).intent?.at).toBe("unattributed");
	});

	test("a policy published between the listing and the set call makes it BUSY, writing nothing", async () => {
		const s = await start();
		let publish = true;
		const wrapped = roleSharing(s.harness.sharing, {
			list: async () => {
				if (!publish) return;
				publish = false;
				await localPublish(s.harness.sharing);
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		const store = createSqlitePolicyStore({ executor: s.harness.executor });
		const before = await store.readTenantRoles({ tenantId: TENANT });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		expect(await store.readTenantRoles({ tenantId: TENANT })).toEqual(before);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
	});

	test("a clean refusal, then a commit that throws, then a retry: the retry records the set in place", async () => {
		const s = await start();
		let attempt = 1;
		const wrapped = roleSharing(s.harness.sharing, {
			set: () => (attempt === 1 ? { ok: false, code: "REVISION_CONFLICT" } : undefined),
			after: () => {
				if (attempt === 2) throw new Error("connection reset after commit");
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		attempt = 2;
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ error: { message: "Role set outcome unknown" } });
		attempt = 3;
		const revision = await createSqlitePolicyStore({
			executor: s.harness.executor,
		}).readTenantRolesRevision({ tenantId: TENANT });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		// Recorded from the commit already in place, without a second write.
		expect(
			await createSqlitePolicyStore({ executor: s.harness.executor }).readTenantRolesRevision({
				tenantId: TENANT,
			}),
		).toBe(revision);
	});

	test("a Sharing instance without customRoles.set does not offer role sets", async () => {
		const s = await start();
		const real = s.harness.sharing.customRoles;
		const sharing: ConsoleSharing = {
			...counting(s.harness.sharing).sharing,
			customRoles: { list: real.list, define: real.define, remove: real.remove } as NonNullable<
				ConsoleSharing["customRoles"]
			>,
		};
		await s.restart({ sharing });
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND" },
		});
	});

	test("two executors applying one set revision change Sharing once", async () => {
		const s = await start();
		const second = await openHarness({ path: join(s.harness.db.filename, "") });
		cleanup.push(() => second.db.close());
		const otherCloud = new FakeCloud().start({
			port: 0,
			environmentId: ENVIRONMENT,
			serviceKey: SERVICE_KEY,
			signingKey: s.key,
		});
		cleanup.push(() => otherCloud.stop());
		const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 100));
		const first = roleSharing(s.harness.sharing, { list: pause });
		const other = roleSharing(second.sharing, { list: pause });
		// Read from the store itself: each process's role list is a cached view.
		const revision = () =>
			createSqlitePolicyStore({ executor: s.harness.executor }).readTenantRolesRevision({
				tenantId: TENANT,
			});
		const before = await revision();
		await s.restart({ sharing: first.sharing });
		const peer = connectorFor(second, otherCloud.url, [s.key], { sharing: other.sharing });
		cleanup.push(() => peer.stop());
		await peer.start();
		await otherCloud.nextFrame("hello", 3000);
		const frame = await s.cloud.signAndSend("tenantRoles.set", set);
		otherCloud.send(JSON.parse(JSON.stringify(frame)));
		const answers = await Promise.all([s.result(), otherCloud.nextFrame("command.result", 3000)]);
		for (const answer of answers)
			expect(
				(answer as { ok: boolean }).ok ||
					(answer as { error?: { code?: string } }).error?.code === "BUSY",
			).toBe(true);
		// Whatever reached Sharing, one revision moved it: the set's single atomic write.
		expect(BigInt(await revision()) - BigInt(before)).toBe(1n);
		expect(first.singles).toEqual([]);
		expect(other.singles).toEqual([]);
	});
});

describe("host checks right before each effect", () => {
	test("a tenant disabled while the start was written stops the change and hands it back", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let enabled = true;
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				const done = await state.transition(change);
				if (change.to === "started") enabled = false;
				return done;
			},
		};
		const seen = counting(s.harness.sharing);
		await s.restart({
			state: store,
			sharing: seen.sharing,
			isTenantEnabled: (tenantId) => enabled && (tenantId === TENANT || tenantId === OTHER_TENANT),
		});
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		expect(seen.calls).toHaveLength(0);
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("pending");
	});

	test("an administration permission revoked during the draft stops the publish", async () => {
		const s = await start();
		const real = s.harness.sharing;
		let allowed = true;
		const calls: string[] = [];
		const sharing = {
			...counting(real).sharing,
			policies: {
				readVersion: (input: never) => real.policies.readVersion(input),
				saveDraft: async (input: never) => {
					calls.push("saveDraft");
					const saved = await real.policies.saveDraft(input);
					allowed = false;
					return saved;
				},
				publish: (input: never) => {
					calls.push("publish");
					return real.policies.publish(input);
				},
			} as never,
		};
		await s.restart({ sharing, authorizeAdministration: () => allowed });
		const next = withCommenter();
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(next), document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
		expect(calls).toEqual(["saveDraft"]);
	});

	test("an administration permission revoked after the roles are listed stops the set call", async () => {
		const s = await start();
		let allowed = true;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				allowed = false;
			},
		});
		await s.restart({ sharing: wrapped.sharing, authorizeAdministration: () => allowed });
		await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [readerRole()]));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
		expect(wrapped.sets).toEqual([]);
		expect(wrapped.singles).toEqual([]);
	});

	test("a publish that is not recorded can be retried, and the retry records it", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let crash = true;
		const store: ConnectorStateStore = {
			...state,
			async compareAndSet(key, expected, value) {
				if (key === "policy" && crash) throw new Error("process died");
				return state.compareAndSet(key, expected, value);
			},
		};
		await s.restart({ state: store });
		const next = withCommenter();
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Policy published, not recorded", retryable: true },
		});
		crash = false;
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 2, hash } });
	});

	test("a publish and a role set start in the continuation of their clock check", async () => {
		const s = await start();
		const real = s.harness.sharing;
		let armed = false;
		let broken = false;
		const seenAtCall: boolean[] = [];
		const sharing = {
			...counting(real).sharing,
			policies: {
				readVersion: (input: never) => real.policies.readVersion(input),
				saveDraft: async (input: never) => {
					const saved = await real.policies.saveDraft(input);
					armed = true;
					return saved;
				},
				publish: (input: never) => {
					seenAtCall.push(broken);
					return real.policies.publish(input);
				},
			} as never,
			customRoles: roleSharing(real, {
				list: () => {
					armed = true;
				},
				set: () => {
					seenAtCall.push(broken);
					return undefined;
				},
			}).sharing.customRoles as NonNullable<ConsoleSharing["customRoles"]>,
		};
		await s.restart({
			sharing,
			clock: () => {
				if (broken) return new Date(Number.NaN);
				// Any work deferred past this read sees an invalid clock.
				if (armed)
					queueMicrotask(() => {
						broken = true;
					});
				return new Date();
			},
		});
		const next = withCommenter();
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(next), document: next });
		await s.result();
		armed = false;
		broken = false;
		const roles = [
			{
				label: "custom:a" as const,
				resourceType: "project",
				name: "A",
				template: "viewer",
				rules: [{ effect: "allow" as const, permission: "project:read" }],
				revision: 1,
				expectedRevision: 0,
				available: true,
			},
		];
		await s.cloud.signAndSend("tenantRoles.set", {
			tenantId: TENANT,
			revision: 1,
			hash: sha256(roles),
			roles,
		});
		await s.result();
		expect(seenAtCall).toEqual([false, false]);
	});
});

describe("final release and retry answers", () => {
	const role = (
		label: string,
		rules = [{ effect: "allow" as const, permission: "project:read" }],
	) => ({
		label: label as `custom:${string}`,
		resourceType: "project",
		name: label,
		template: "viewer",
		rules,
		revision: 1,
		expectedRevision: 0,
		available: true,
	});
	const restricted = [{ effect: "deny" as const, permission: "project:read" }];
	async function restrict(harness: Harness, name: string) {
		const roles = harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const done = await roles.define({
			tenantId: TENANT,
			resourceType: "project",
			name: name as `custom:${string}`,
			template: "viewer",
			rules: restricted,
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		if (!done.ok) throw new Error("not restricted");
	}
	const allowedTenant = (tenantId: string) => tenantId === TENANT || tenantId === OTHER_TENANT;

	test("a role set whose release check fails runs again on redelivery", async () => {
		const s = await start();
		let failNext = false;
		const wrapped = roleSharing(s.harness.sharing, {
			after: () => {
				failNext = true;
			},
		});
		await s.restart({
			sharing: wrapped.sharing,
			isTenantEnabled: (tenantId) => {
				if (failNext) {
					failNext = false;
					throw new Error("gate unavailable");
				}
				return allowedTenant(tenantId);
			},
		});
		const a = role("custom:a");
		const frame = await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [a]));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", retryable: true },
		});
		await restrict(s.harness, "custom:a");
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
	});

	test("a set call that fails after it committed is retryable, and the retry writes nothing", async () => {
		const s = await start();
		let attempt = 1;
		const wrapped = roleSharing(s.harness.sharing, {
			after: () => {
				if (attempt === 1) throw new Error("connection reset after commit");
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		const set = roleSet(1, [role("custom:a"), role("custom:b")]);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", message: "Role set outcome unknown", retryable: true },
		});
		attempt = 2;
		const revision = () =>
			createSqlitePolicyStore({ executor: s.harness.executor }).readTenantRolesRevision({
				tenantId: TENANT,
			});
		const committed = await revision();
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		// The retry found the whole set in place, and recorded it without moving Sharing again.
		expect(await revision()).toBe(committed);
		expect(wrapped.singles).toEqual([]);
	});

	test("a set call that fails before it committed is retried in full", async () => {
		const s = await start();
		let fail = true;
		const wrapped = roleSharing(s.harness.sharing, {
			set: () => {
				if (!fail) return undefined;
				fail = false;
				throw new Error("connection reset before commit");
			},
		});
		await s.restart({ sharing: wrapped.sharing });
		const set = roleSet(1, [role("custom:a"), role("custom:b")]);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			error: { message: "Role set outcome unknown", retryable: true },
		});
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles.map((view) => view.name).sort()).toEqual([
			"custom:a",
			"custom:b",
		]);
	});

	test("an error carrying tenant data passes the release check", async () => {
		const s = await start();
		let enabled = true;
		let disableOnList = false;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				if (disableOnList) enabled = false;
			},
		});
		await s.restart({
			sharing: wrapped.sharing,
			isTenantEnabled: (t) => enabled && allowedTenant(t),
		});
		const a = role("custom:a");
		await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [a]));
		expect(await s.result()).toMatchObject({ ok: true });
		// A stale per-role revision: the answer would carry the stored revision.
		const again = { ...a, revision: 2, expectedRevision: 0 };
		disableOnList = true;
		await s.cloud.signAndSend("tenantRoles.set", roleSet(2, [again]));
		const answer = await s.result();
		expect(answer).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		expect(JSON.stringify(answer)).not.toContain("storedRevision");
	});

	test("a receipt read that fails before any effect answers BUSY", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await s.restart({
			state: {
				...state,
				async readReceipt() {
					throw new Error("connection reset");
				},
			},
		});
		await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
	});

	test("a hand-back is attempted once, and a lost answer never leads to a second call", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		const counted = counting(s.harness.sharing);
		let enabled = true;
		let handBacks = 0;
		const store: ConnectorStateStore = {
			...state,
			async transition(change) {
				if (change.to === "pending") {
					handBacks++;
					// The write commits, but its answer is lost.
					await state.transition(change);
					throw new Error("connection dropped");
				}
				const done = await state.transition(change);
				if (change.to === "started" && handBacks === 0) enabled = false;
				return done;
			},
		};
		await s.restart({
			sharing: counted.sharing,
			state: store,
			isTenantEnabled: (t) => enabled && allowedTenant(t),
		});
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "TENANT_NOT_ENABLED" } });
		expect(handBacks).toBe(1);
		// A later delivery starts the handed-back admission and calls Sharing; nothing hands it back
		// again, so no other executor can start it a second time.
		enabled = true;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: true });
		expect(counted.calls).toHaveLength(1);
		expect(handBacks).toBe(1);
		expect((await state.readReceipt(frame.commandId ?? ""))?.state).toBe("committed");
	});

	test("a store failure before any effect answers BUSY, and a corrupt receipt does not", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let fail: Error | undefined = new Error("connection reset");
		await s.restart({
			state: {
				...state,
				async hasUnresolvedBefore(seq) {
					if (fail) throw fail;
					return state.hasUnresolvedBefore(seq);
				},
			},
		});
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		fail = new TypeError("Invalid stored receipt");
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		fail = undefined;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({ ok: true });
	});

	test("an error answer is not kept when its release check fails", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		let checks = 0;
		let reads = 0;
		await s.restart({
			exportInvitationTokens: false,
			state: {
				...state,
				async readReceipt(id) {
					reads++;
					return state.readReceipt(id);
				},
			},
			isTenantEnabled: (t) => {
				if (++checks === 2) throw new Error("gate unavailable");
				return allowedTenant(t);
			},
		});
		const frame = await s.cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: {
				kind: "issueInvitation" as const,
				resource: PROJECT,
				recipient: { type: "email" as const, email: "guest@northwind.example" },
				role: "viewer",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			},
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { retryable: true } });
		const before = reads;
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "INVITATION_TOKENS_NOT_EXPORTED" } },
		});
		// Answered from the store again, not replayed from memory.
		expect(reads).toBeGreaterThan(before);
	});

	test("a retry after an unknown set outcome is refused by the administration check", async () => {
		const s = await start();
		let allowed = true;
		const wrapped = roleSharing(s.harness.sharing, {
			after: () => {
				throw new Error("process stopped");
			},
		});
		await s.restart({ sharing: wrapped.sharing, authorizeAdministration: () => allowed });
		const set = roleSet(1, [role("custom:a"), role("custom:b")]);
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			error: { message: "Role set outcome unknown", retryable: true },
		});
		allowed = false;
		await s.cloud.signAndSend("tenantRoles.set", set);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
		expect(wrapped.sets).toHaveLength(1);
	});

	test("an administration refusal stands when the claim cannot be read", async () => {
		const s = await start();
		const state = stateOf(s.harness);
		await s.restart({
			authorizeAdministration: () => false,
			state: {
				...state,
				async read(key) {
					if (key.startsWith("roles/")) throw new Error("connection reset");
					return state.read(key);
				},
			},
		});
		const a = role("custom:a");
		await s.cloud.signAndSend("tenantRoles.set", {
			tenantId: TENANT,
			revision: 1,
			hash: sha256([a]),
			roles: [a],
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
	});

	test("a set refused by the tenant check right before its call writes nothing", async () => {
		const s = await start();
		let armed = false;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				armed = true;
			},
		});
		await s.restart({
			sharing: wrapped.sharing,
			isTenantEnabled: (t) => !armed && allowedTenant(t),
		});
		await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [role("custom:a")]));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "TENANT_NOT_ENABLED" },
		});
		expect(wrapped.sets).toEqual([]);
	});

	test("the administration check is asked last, after a slow tenant check", async () => {
		const s = await start();
		let allowed = true;
		let armed = false;
		const wrapped = roleSharing(s.harness.sharing, {
			list: () => {
				armed = true;
			},
		});
		await s.restart({
			sharing: wrapped.sharing,
			authorizeAdministration: () => allowed,
			// The permission is revoked while the tenant check is answered.
			isTenantEnabled: (tenantId) => {
				if (armed) allowed = false;
				return allowedTenant(tenantId);
			},
		});
		await s.cloud.signAndSend("tenantRoles.set", roleSet(1, [role("custom:a")]));
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
		expect(wrapped.sets).toEqual([]);
	});
});
