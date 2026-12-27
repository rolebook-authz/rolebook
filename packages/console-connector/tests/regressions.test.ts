/**
 * Each test pins one fail-closed rule on a real SQLite database: receipts bound to their command,
 * replay before staleness, conflicting policy publishes, signed role-set hashes and rollback,
 * administration checks, the audit tenant gate, invitation tokens and per-command windows.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { CommandParams } from "@rolebook/console-protocol";
import { MAX_CUSTOM_ROLES_PER_TENANT } from "@rolebook/sharing";
import { AuditStream } from "../src/audit.js";
import { sha256 } from "../src/commands.js";
import {
	type ConnectorStateStore,
	type ConsoleSharing,
	createSqlConnectorStateStore,
	DISABLED_TENANT_AUDIT_REASON,
} from "../src/index.js";
import { DANA, document, ENVIRONMENT, PRIYA, PROJECT, policyHash, TENANT } from "./fixture.js";
import { grant, scenario, until } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});
async function start(options: Parameters<typeof scenario>[0] = {}) {
	current = await scenario(options);
	return current;
}

type Tenant = ReturnType<ConsoleSharing["forTenant"]>;
type RoleSet = CommandParams<"tenantRoles.set">;
const signed = (set: Omit<RoleSet, "hash">): RoleSet => ({ ...set, hash: sha256(set.roles) });
const reader = {
	label: "custom:reader" as const,
	resourceType: "project",
	name: "Reader",
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
	revision: 1,
	expectedRevision: 0,
	available: true,
};
const auditor = {
	...reader,
	label: "custom:auditor" as const,
	name: "Auditor",
	// Above the viewer template's ceiling: Sharing would refuse it after the first role committed.
	rules: [{ effect: "allow" as const, permission: "project:share" }],
};

type Policies = Awaited<ReturnType<typeof scenario>>["harness"]["sharing"]["policies"];
/** A local correction: the active policy with one more role, so its digest differs. */
function localFix<T extends { roles: object }>(policy: T): T {
	return {
		...policy,
		roles: {
			...policy.roles,
			project_local: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	};
}

/** The harness Sharing with selected members replaced; everything else delegates. */
function override(
	real: Awaited<ReturnType<typeof scenario>>["harness"]["sharing"],
	parts: Partial<ConsoleSharing> & { execute?: (tenant: Tenant) => Tenant["execute"] },
): ConsoleSharing {
	const { execute, ...rest } = parts;
	return {
		inspectionEnabled: real.inspectionEnabled ?? false,
		forTenant(context) {
			const tenant = real.forTenant(context);
			return execute ? ({ ...tenant, execute: execute(tenant) } as Tenant) : tenant;
		},
		policies: real.policies,
		customRoles: real.customRoles,
		current: () => real.current(),
		refresh: () => real.refresh(),
		...rest,
	};
}

/** The harness state store, with `completeReceipt` failing while `failing.on` is set. */
function flakyState(harness: Awaited<ReturnType<typeof scenario>>["harness"]) {
	const real = createSqlConnectorStateStore({
		executor: harness.executor,
		dialect: "sqlite",
		environmentId: ENVIRONMENT,
	});
	const failing = { on: true };
	const state: ConnectorStateStore = {
		...real,
		async completeReceipt(input) {
			if (failing.on) throw new Error("process died before the receipt");
			return real.completeReceipt(input);
		},
	};
	return { state, failing };
}

describe("receipts are bound to their command", () => {
	test("a reused command ID with a different change is DUPLICATE_MISMATCH, never applied", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { commandId: "cmd_reused", seq: 1 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		// A new envelope that reuses the command ID for another change.
		await s.cloud.signAndSend("sharing.execute", grant(DANA, "editor"), {
			commandId: "cmd_reused",
			seq: 2,
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "DUPLICATE_MISMATCH" } });
		expect(await s.harness.membership(DANA)).toBe("viewer");
		// The original change still answers from its receipt.
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { commandId: "cmd_reused", seq: 3 });
		expect(await s.result()).toMatchObject({
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
	});

	test("the mismatch survives a restart: the binding is durable", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), { commandId: "cmd_durable", seq: 1 });
		await s.result();
		await s.restart();
		await s.cloud.signAndSend("sharing.execute", grant(PRIYA, "viewer"), {
			commandId: "cmd_durable",
			seq: 2,
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "DUPLICATE_MISMATCH" } });
		expect(await s.harness.membership(PRIYA)).toBe("editor");
	});
});

describe("a committed change is never reported STALE or expired", () => {
	test("lost receipt: later changes wait, then Sharing's record proves the commit", async () => {
		const s = await start();
		const { state, failing } = flakyState(s.harness);
		await s.restart({ state });
		const first = await s.cloud.signAndSend("sharing.execute", grant(DANA), { seq: 10 });
		// Sharing committed; the receipt write failed, so the outcome is reported unknown.
		expect(await s.result()).toMatchObject({ ok: false, error: { message: "Outcome unknown" } });
		expect(await s.harness.membership(DANA)).toBe("viewer");
		failing.on = false;
		const change = {
			tenantId: TENANT,
			change: { kind: "changeRole" as const, resource: PROJECT, subject: PRIYA, role: "viewer" },
		};
		const next = await s.cloud.signAndSend("sharing.execute", change, { seq: 11 });
		// The lower admission has no result yet, so the higher one waits rather than overtaking it.
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY", retryable: true } });
		s.cloud.resend(first.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "BUSY" } });
		expect(await s.harness.membership(PRIYA)).toBe("editor");
		// Past its grace the lower admission is swept unknown, never run again, and Sharing's
		// idempotency record then proves its commit; the waiting change expired without starting;
		// the next change applies.
		s.harness.offset.ms = 200_000;
		await s.restart({ state });
		s.cloud.resend(first.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { ok: true, code: "ALREADY_APPLIED" } },
		});
		expect((await state.readReceipt(first.commandId ?? ""))?.state).toBe("committed");
		s.cloud.resend(next.id);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		s.cloud.advanceClock(200_000);
		await s.cloud.signAndSend("sharing.execute", change, { seq: 12 });
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		expect(await s.harness.membership(PRIYA)).toBe("viewer");
		expect(await s.harness.auditCount("member.granted")).toBe(2);
	});

	test("redelivery after expiry of a committed change answers ALREADY_APPLIED", async () => {
		const s = await start();
		const frame = await s.cloud.signAndSend("sharing.execute", grant(DANA));
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		// The connector's clock moves past the signed window.
		s.harness.offset.ms = 120_000;
		await s.restart();
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { mutation: { code: "ALREADY_APPLIED" } },
		});
		// A change that was never admitted is still refused once expired.
		const late = await s.cloud.signAndSend("sharing.execute", grant(PRIYA, "viewer"), {
			issuedAt: new Date(Date.now() - 30_000).toISOString(),
			expiresAt: new Date(Date.now() + 20_000).toISOString(),
		});
		expect(late.name).toBe("sharing.execute");
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		expect(await s.harness.membership(PRIYA)).toBe("editor");
	});
});

describe("policy.activate", () => {
	test("a concurrent local publish fails the command; it never publishes over it", async () => {
		const s = await start();
		const real = s.harness.sharing;
		const actor = { type: "user", id: "usr_operator" };
		let local = "";
		const racing = override(real, {
			policies: {
				...real.policies,
				readVersion: (input: Policies["readVersion"] extends (i: infer I) => unknown ? I : never) =>
					real.policies.readVersion(input),
				saveDraft: (input: Policies["saveDraft"] extends (i: infer I) => unknown ? I : never) =>
					real.policies.saveDraft(input),
				async publish(input: Policies["publish"] extends (i: infer I) => unknown ? I : never) {
					// A local operator publishes a correction between the connector's read and publish.
					const active = await real.refresh();
					const base = await real.policies.readVersion({ digest: active.digest });
					if (!base.ok) throw new Error("no base");
					const draft = await real.policies.saveDraft({
						policy: localFix(base.policy),
						label: "local fix",
						actor,
					});
					if (!draft.ok) throw new Error(`no draft: ${JSON.stringify(draft)}`);
					local = draft.digest;
					const won = await real.policies.publish({
						digest: draft.digest,
						expectedGeneration: active.generation,
						actor,
					});
					if (!won.ok) throw new Error(`local publish failed: ${won.code}`);
					return real.policies.publish(input);
				},
			} as never,
		});
		await s.restart({ sharing: racing });
		const next = {
			...document,
			roles: {
				...document.roles,
				project_commenter: {
					label: "Commenter",
					scope: "project",
					rules: [{ effect: "allow" as const, permission: "project:read" }],
				},
			},
		};
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: sha256(next), document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "GENERATION_CONFLICT" } },
		});
		expect((await real.refresh()).digest).toBe(local);
	});

	test("an idempotent repeat is confirmed only while that policy is still active", async () => {
		const s = await start();
		const next = {
			...document,
			roles: {
				...document.roles,
				project_commenter: {
					label: "Commenter",
					scope: "project",
					rules: [{ effect: "allow" as const, permission: "project:read" }],
				},
			},
		};
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: true });
		// A different document under the same number and hash is refused, not confirmed.
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_INVALID" } });
		// A local publish replaces it; the console's number is no longer the active policy.
		const sharing = s.harness.sharing;
		const active = await sharing.refresh();
		const base = await sharing.policies.readVersion({ digest: active.digest });
		if (!base.ok) throw new Error("no base");
		const actor = { type: "user", id: "usr_operator" };
		const draft = await sharing.policies.saveDraft({
			policy: localFix(base.policy),
			label: "local fix",
			actor,
		});
		if (!draft.ok) throw new Error(`no draft: ${JSON.stringify(draft)}`);
		const published = await sharing.policies.publish({
			digest: draft.digest,
			expectedGeneration: active.generation,
			actor,
		});
		expect(published).toMatchObject({ ok: true });
		await s.cloud.signAndSend("policy.activate", { number: 2, hash, document: next });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "POLICY_CHANGED" } },
		});
	});
});

describe("administration is authorized by the host", () => {
	test("without a check, policy and role commands are neither advertised nor run", async () => {
		const s = await start({ overrides: { authorizeAdministration: undefined as never } });
		const before = s.harness.sharing.current().digest;
		await s.cloud.signAndSend("policy.activate", { number: 1, hash: policyHash, document });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND" },
		});
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND" },
		});
		expect(s.harness.sharing.current().digest).toBe(before);
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles).toEqual([]);
	});

	test("a check that refuses, or throws, changes nothing", async () => {
		const seen: unknown[] = [];
		const s = await start({
			overrides: {
				authorizeAdministration: (request) => {
					seen.push(request);
					return request.operation === "tenantRoles.set" ? Promise.reject(new Error()) : false;
				},
			},
		});
		await s.cloud.signAndSend("policy.activate", { number: 1, hash: policyHash, document });
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "NOT_AUTHORIZED" } },
		});
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INTERNAL", retryable: true },
		});
		expect(seen).toEqual([
			{ operation: "policy.activate", principal: { type: "service", id: "rolebook-console" } },
			{
				operation: "tenantRoles.set",
				principal: { type: "service", id: "rolebook-console" },
				tenantId: TENANT,
			},
		]);
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles).toEqual([]);
	});
});

describe("tenantRoles.set", () => {
	test("a set whose signed hash does not match its roles is refused before any change", async () => {
		const s = await start();
		await s.cloud.signAndSend("tenantRoles.set", {
			tenantId: TENANT,
			revision: 1,
			hash: "0".repeat(64),
			roles: [reader],
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "POLICY_INVALID", details: { code: "HASH_MISMATCH" } },
		});
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles).toEqual([]);
	});

	test("a role listed twice is refused", async () => {
		const s = await start();
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader, { ...reader, name: "Again" }] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "POLICY_INVALID", details: { code: "DUPLICATE_ROLE" } },
		});
	});

	test("a set with an invalid role changes nothing, not even its valid roles", async () => {
		const s = await start();
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [reader, auditor] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "POLICY_INVALID", details: { code: "CEILING_EXCEEDED" } },
		});
		// The valid first role was never defined, so its name is not retired either.
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles).toEqual([]);
		// The corrected set applies from scratch.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 2, roles: [reader] }),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 2 } });
		const after = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(after.ok && after.roles.filter((role) => !role.deletedAt).map((r) => r.name)).toEqual([
			"custom:reader",
		]);
	});
});

describe("audit copies", () => {
	test("an event of a tenant the console may not see is never sent", async () => {
		const s = await start({ overrides: { isTenantEnabled: () => false } });
		await s.harness.seedOutbox(2);
		await expect(s.cloud.nextFrame("audit.batch", 1500)).rejects.toThrow("Timed out");
		await until(async () => (await s.harness.outbox.inspectPending({ limit: 10 })).length === 0);
		const dead = await s.harness.outbox.inspectDeadLetters({ limit: 10 });
		expect(dead.map((entry) => entry.reason)).toEqual([
			DISABLED_TENANT_AUDIT_REASON,
			DISABLED_TENANT_AUDIT_REASON,
		]);
	});

	test("a tenant gate that throws leaves the event pending; it is sent once the gate recovers", async () => {
		let broken = true;
		const s = await start({
			overrides: {
				isTenantEnabled: () => {
					if (broken) throw new Error("gate unavailable");
					return true;
				},
			},
		});
		await s.restart({
			audit: {
				outbox: s.harness.outbox,
				toEvent: (event) => s.harness.toEvent(event),
				pollMs: 200,
				leaseMs: 1_000,
			},
		});
		await s.harness.seedOutbox(1);
		await expect(s.cloud.nextFrame("audit.batch", 1500)).rejects.toThrow("Timed out");
		expect(await s.harness.outbox.inspectDeadLetters({ limit: 10 })).toEqual([]);
		expect(await s.harness.outbox.inspectPending({ limit: 10 })).toHaveLength(1);
		broken = false;
		const batch = await s.cloud.nextFrame("audit.batch", 5000);
		expect(batch.events).toHaveLength(1);
		s.cloud.send({ type: "audit.ack", v: 1, batchId: batch.batchId });
		await until(async () => (await s.harness.outbox.inspectPending({ limit: 10 })).length === 0);
		await expect(s.cloud.nextFrame("audit.batch", 1500)).rejects.toThrow("Timed out");
	});

	test("an event whose lease expired while its batch was collected is never sent", async () => {
		let calls = 0;
		let disabled = false;
		const s = await start({
			overrides: {
				// The first event passes at once; the second takes longer than the lease, during which
				// the tenant is disabled. Neither may be sent afterwards.
				isTenantEnabled: async () => {
					calls++;
					if (disabled) return false;
					if (calls === 2) {
						await new Promise((resolve) => setTimeout(resolve, 1_500));
						disabled = true;
					}
					return true;
				},
			},
		});
		await s.restart({
			audit: {
				outbox: s.harness.outbox,
				toEvent: (event) => s.harness.toEvent(event),
				pollMs: 200,
				leaseMs: 1_000,
			},
		});
		await s.harness.seedOutbox(2);
		await expect(s.cloud.nextFrame("audit.batch", 4_000)).rejects.toThrow("Timed out");
		await until(
			async () => (await s.harness.outbox.inspectDeadLetters({ limit: 10 })).length === 2,
		);
	}, 15_000);

	test("an outbox of another environment is neither sent nor quarantined", async () => {
		const settled: string[] = [];
		const token = { environmentId: "env_elsewhere", eventId: "evt_1", generation: "1" };
		let claimed = false;
		const outbox = {
			claim: async () => {
				if (claimed) return [];
				claimed = true;
				return [
					{ eventId: "evt_1", kind: "console.member.granted", payload: {}, deliveryToken: token },
				];
			},
			acknowledge: async () => {
				settled.push("ack");
				return true;
			},
			retry: async () => {
				settled.push("retry");
				return true;
			},
			quarantine: async () => {
				settled.push("quarantine");
			},
		};
		const sent: unknown[] = [];
		let mapped = 0;
		const stream = new AuditStream(
			{
				outbox: outbox as never,
				toEvent: () => {
					mapped++;
					return undefined;
				},
			},
			{ batchSize: 32, leaseMs: 1_000, pollMs: 100 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		stream.resume((_batch, events) => {
			sent.push(...events);
			return true;
		});
		await until(() => claimed);
		await new Promise((resolve) => setTimeout(resolve, 200));
		stream.stop();
		expect(sent).toEqual([]);
		expect(mapped).toBe(0);
		expect(settled).not.toContain("quarantine");
		expect(settled).not.toContain("ack");
	});
});

describe("custom-role limits are checked for the whole set", () => {
	async function fill(s: Awaited<ReturnType<typeof scenario>>, count: number) {
		const roles = s.harness.sharing.customRoles;
		for (let i = 0; i < count; i++) {
			const listed = await roles.list({ tenantId: TENANT });
			if (!listed.ok) throw new Error("no roles");
			const defined = await roles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: `custom:local${i}`,
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: listed.revision,
				actor: { type: "user", id: "usr_owner" },
			});
			if (!defined.ok) throw new Error(defined.code);
		}
	}
	const role = (n: number, extra: Partial<typeof reader> = {}) => ({
		...reader,
		label: `custom:console${n}` as const,
		name: `Console ${n}`,
		...extra,
	});

	test("three additions with two free slots write nothing", async () => {
		const s = await start();
		await fill(s, MAX_CUSTOM_ROLES_PER_TENANT - 2);
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [role(1), role(2), role(3)] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: {
				code: "POLICY_INVALID",
				retryable: false,
				details: { code: "TOO_MANY_CUSTOM_ROLES" },
			},
		});
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles.length).toBe(MAX_CUSTOM_ROLES_PER_TENANT - 2);
	}, 30_000);

	test("at the limit, a set that replaces a role applies whole, and an invalid one changes nothing", async () => {
		const s = await start();
		await fill(s, MAX_CUSTOM_ROLES_PER_TENANT - 1);
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [role(1)] }),
		);
		expect(await s.result()).toMatchObject({ ok: true });
		// Replacing console1 with an addition above its template's ceiling: Sharing judges the
		// resulting set, so the ceiling is what refuses it, and nothing of it is written.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 2,
				roles: [
					role(2, {
						revision: 1,
						expectedRevision: 0,
						rules: [{ effect: "allow", permission: "project:share" }],
					}),
					role(1, { revision: 2, expectedRevision: 1, available: false }),
				],
			}),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: {
				code: "POLICY_INVALID",
				details: {
					code: "CEILING_EXCEEDED",
					role: { resourceType: "project", label: "custom:console2" },
				},
			},
		});
		const before = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		const kept = before.ok
			? before.roles.find((view) => view.name === "custom:console1")
			: undefined;
		// The old role is still live, so its name was not retired.
		expect(kept && !kept.deletedAt).toBe(true);
		// A valid replacement at the limit is one write: the removal makes the room.
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 3,
				roles: [
					role(2, { revision: 1, expectedRevision: 0 }),
					role(1, { revision: 2, expectedRevision: 1, available: false }),
				],
			}),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 3 } });
		const after = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(after.ok && BigInt(after.revision) - BigInt(before.ok ? before.revision : "0")).toBe(1n);
		const live = after.ok
			? after.roles.filter((view) => !view.deletedAt).map((view) => view.name)
			: [];
		expect(live).toContain("custom:console2");
		expect(live).not.toContain("custom:console1");
		expect(live).toHaveLength(MAX_CUSTOM_ROLES_PER_TENANT);
	}, 30_000);

	test("a completed set repeated after a local edit is not confirmed", async () => {
		const s = await start();
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [role(1)] }),
		);
		expect(await s.result()).toMatchObject({ ok: true });
		const roles = s.harness.sharing.customRoles;
		const listed = await roles.list({ tenantId: TENANT });
		if (!listed.ok) throw new Error("no roles");
		const removed = await roles.remove({
			tenantId: TENANT,
			resourceType: "project",
			name: "custom:console1",
			expectedRevision: listed.revision,
			actor: { type: "user", id: "usr_owner" },
		});
		expect(removed.ok).toBe(true);
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({ tenantId: TENANT, revision: 1, roles: [role(1)] }),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "STALE", details: { code: "ROLES_CHANGED" } },
		});
	});
});

describe("invitation tokens", () => {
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

	test("by default an invitation is refused before Sharing runs, so no token exists", async () => {
		const s = await start({ overrides: { exportInvitationTokens: undefined as never } });
		let ran = false;
		await s.restart({
			exportInvitationTokens: undefined as never,
			sharing: override(s.harness.sharing, {
				execute: (tenant) => (command) => {
					ran = true;
					return tenant.execute(command);
				},
			}),
		});
		await s.cloud.signAndSend("sharing.execute", invite);
		const answer = await s.result();
		expect(answer).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { reason: "INVITATION_TOKENS_NOT_EXPORTED" } },
		});
		expect(JSON.stringify(answer)).not.toContain("token");
		expect(ran).toBe(false);
	});

	test("with the opt-in the token is returned once", async () => {
		const s = await start();
		await s.cloud.signAndSend("sharing.execute", invite);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { invitation: { delivery: "not_configured", token: expect.any(String) } },
		});
	});
});

describe("signed windows", () => {
	test("a read signed for longer than the read TTL is refused", async () => {
		const s = await start();
		const now = Date.now();
		await s.cloud.signAndSend(
			"command.lookup",
			{
				tenantId: TENANT,
				commandId: "cmd_x",
				resource: PROJECT,
				executeExpiresAt: new Date(now + 60_000).toISOString(),
			},
			{
				issuedAt: new Date(now).toISOString(),
				expiresAt: new Date(now + 60_000).toISOString(),
			},
		);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
	});

	test("a change signed for longer than the change TTL is refused", async () => {
		const s = await start();
		const now = Date.now();
		await s.cloud.signAndSend("sharing.execute", grant(DANA), {
			issuedAt: new Date(now).toISOString(),
			expiresAt: new Date(now + 120_000).toISOString(),
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "COMMAND_EXPIRED" } });
		expect(await s.harness.membership(DANA)).toBeUndefined();
	});
});

describe("audit batches respect the real lease and current approvals", () => {
	const claimOf = (eventId: string, tenantId: string) => ({
		eventId,
		kind: "console.member.granted",
		payload: { tenantId },
		deliveryToken: { environmentId: ENVIRONMENT, eventId, generation: "1" },
	});
	const toEvent = (event: { eventId: string; payload: unknown }) => ({
		id: event.eventId,
		tenantId: (event.payload as { tenantId: string }).tenantId,
		resourceType: "project",
		resourceId: "prj_1",
		actor: { type: "user", id: "usr_owner" },
		action: "member.granted" as const,
		occurredAt: new Date().toISOString(),
	});
	function port(claims: unknown[], delayMs = 0) {
		let claimed = false;
		const settled: string[] = [];
		return {
			settled,
			outbox: {
				claim: async () => {
					if (claimed) return [];
					claimed = true;
					await new Promise((resolve) => setTimeout(resolve, delayMs));
					return claims;
				},
				acknowledge: async () => {
					settled.push("ack");
					return true;
				},
				retry: async () => {
					settled.push("retry");
					return true;
				},
				quarantine: async (_token: unknown, input: { reason: string }) => {
					settled.push(`quarantine:${input.reason}`);
				},
			},
		};
	}

	test("a claim that used up most of the lease is not sent", async () => {
		const { outbox } = port([claimOf("evt_1", TENANT)], 900);
		const sent: unknown[] = [];
		const stream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 1_000, pollMs: 5_000 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		stream.resume((_batch, events) => {
			sent.push(...events);
			return true;
		});
		await new Promise((resolve) => setTimeout(resolve, 1_300));
		stream.stop();
		expect(sent).toEqual([]);
	});

	test("a tenant disabled while its batch waited is not sent", async () => {
		const { outbox, settled } = port([claimOf("evt_a", "tnt_a"), claimOf("evt_b", "tnt_b")]);
		let aEnabled = true;
		const sent: { id: string }[] = [];
		const stream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 5_000, pollMs: 5_000 },
			() => undefined,
			async (tenantId) => {
				if (tenantId === "tnt_a") return aEnabled;
				// Tenant B's check is slow; tenant A is disabled meanwhile.
				await new Promise((resolve) => setTimeout(resolve, 200));
				aEnabled = false;
				return true;
			},
			ENVIRONMENT,
		);
		stream.resume((_batch, events) => {
			sent.push(...events);
			return true;
		});
		await until(() => sent.length > 0 || settled.length > 0);
		await new Promise((resolve) => setTimeout(resolve, 300));
		stream.stop();
		// Tenant A passed its first check but was disabled before its batch was sent: never sent.
		expect(sent.map((event) => event.id)).not.toContain("evt_a");
		expect(settled).toContain(`quarantine:${DISABLED_TENANT_AUDIT_REASON}`);
	});

	test("a batch whose send throws is left for its lease to expire", async () => {
		const { outbox, settled } = port([claimOf("evt_1", TENANT)]);
		const stream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 5_000, pollMs: 5_000 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		let attempts = 0;
		stream.resume(() => {
			attempts++;
			throw new Error("socket gone");
		});
		await until(() => attempts === 1);
		await new Promise((resolve) => setTimeout(resolve, 100));
		stream.stop();
		expect(settled).toEqual([]);
	});

	/** A stream over an outbox that offers one event of `offered` per claim, in order. */
	function streamOf(...offered: string[]) {
		const acknowledged: string[] = [];
		const outbox = {
			claim: async () => offered.splice(0, 1).map((id) => claimOf(id, TENANT)),
			acknowledge: async (token: { eventId: string }) => {
				acknowledged.push(token.eventId);
				return true;
			},
			retry: async () => true,
			quarantine: async () => undefined,
		};
		const stream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 5_000, pollMs: 20 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		return { stream, acknowledged, offered };
	}

	test("a batch whose send throws does not block the next one, and its late ack is ignored", async () => {
		const { stream, acknowledged } = streamOf("evt_1", "evt_2");
		const sent: { batchId: string; ids: string[] }[] = [];
		stream.resume((batchId, events) => {
			sent.push({ batchId, ids: events.map((event) => event.id) });
			if (sent.length === 1) throw new Error("socket gone");
			return true;
		});
		try {
			await until(() => sent.length === 2, 1_000);
			expect(sent.map((batch) => batch.ids)).toEqual([["evt_1"], ["evt_2"]]);
			stream.acknowledge(sent[0]?.batchId as string);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(acknowledged).toEqual([]);
			stream.acknowledge(sent[1]?.batchId as string);
			await until(() => acknowledged.length > 0, 1_000);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(acknowledged).toEqual(["evt_2"]);
		} finally {
			stream.stop();
		}
	});

	test.each([
		["pause", "false"],
		["pause", "throw"],
		["ack", "false"],
		["ack", "throw"],
	] as const)(
		"a send that calls %s and then fails (%s) releases no newer batch",
		async (reentry, failure) => {
			const { stream, acknowledged, offered } = streamOf("evt_1");
			// The newer batch is put in flight directly: `send` is synchronous, so no claim can finish
			// inside it.
			const internals = stream as unknown as {
				inFlight: { batchId: string; waiters: unknown[] } | undefined;
			};
			const decisions: unknown[] = [];
			const sent: string[] = [];
			const sender = (batchId: string) => {
				sent.push(batchId);
				if (sent.length > 1) return true;
				if (reentry === "pause") {
					stream.pause();
					stream.resume(sender);
				} else stream.acknowledge(batchId);
				internals.inFlight = {
					batchId: "batch_newer",
					waiters: [{ resolve: (decision: unknown) => decisions.push(decision) }],
				};
				if (failure === "throw") throw new Error("socket gone");
				return false;
			};
			stream.resume(sender);
			try {
				await until(() => sent.length === 1, 1_000);
				expect(internals.inFlight?.batchId).toBe("batch_newer");
				expect(decisions).toEqual([]);
				stream.acknowledge("batch_newer");
				expect(decisions).toEqual([{ status: "delivered" }]);
				// The stream carries on: the next claimed batch is sent and acknowledged.
				offered.push("evt_2");
				await until(() => sent.length === 2, 1_000);
				stream.acknowledge(sent[1] as string);
				await until(() => acknowledged.includes("evt_2"), 1_000);
				expect(acknowledged).toEqual(reentry === "ack" ? ["evt_1", "evt_2"] : ["evt_2"]);
			} finally {
				stream.stop();
			}
		},
	);
});

describe("audit passes", () => {
	const claimOf = (eventId: string, tenantId: string) => ({
		eventId,
		kind: "console.member.granted",
		payload: { tenantId },
		deliveryToken: { environmentId: ENVIRONMENT, eventId, generation: "1" },
	});
	const toEvent = (event: { eventId: string; payload: unknown }) => ({
		id: event.eventId,
		tenantId: (event.payload as { tenantId: string }).tenantId,
		resourceType: "project",
		resourceId: "prj_1",
		actor: { type: "user", id: "usr_owner" },
		action: "member.granted" as const,
		occurredAt: new Date().toISOString(),
	});

	test("each tenant group of one claim is sent in turn, one tenant per batch", async () => {
		let claims = 0;
		const outbox = {
			claim: async () =>
				claims++ === 0
					? [claimOf("e1", "tnt_a"), claimOf("e2", "tnt_b"), claimOf("e3", "tnt_a")]
					: [],
			acknowledge: async () => true,
			retry: async () => true,
			quarantine: async () => undefined,
		};
		const batches: { batchId: string; ids: string[]; tenants: string[] }[] = [];
		const stream: AuditStream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 5_000, pollMs: 60_000 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		stream.resume((batchId, events) => {
			batches.push({
				batchId,
				ids: events.map((event) => event.id),
				tenants: [...new Set(events.map((event) => event.tenantId))],
			});
			queueMicrotask(() => stream.acknowledge(batchId));
			return true;
		});
		await until(() => batches.length === 2);
		stream.stop();
		expect(batches.map((batch) => batch.ids)).toEqual([["e1", "e3"], ["e2"]]);
		expect(batches.every((batch) => batch.tenants.length === 1)).toBe(true);
		expect(claims).toBeGreaterThanOrEqual(1);
	});

	test("a hung outbox call is given up on at the lease, and delivery carries on", async () => {
		let claims = 0;
		const outbox = {
			claim: () => {
				claims++;
				if (claims === 1) return new Promise(() => undefined);
				return Promise.resolve(claims === 2 ? [claimOf("e1", TENANT)] : []);
			},
			acknowledge: async () => true,
			retry: async () => true,
			quarantine: async () => undefined,
		};
		const sent: string[] = [];
		const stream: AuditStream = new AuditStream(
			{ outbox: outbox as never, toEvent: toEvent as never },
			{ batchSize: 32, leaseMs: 1_000, pollMs: 200 },
			() => undefined,
			() => true,
			ENVIRONMENT,
		);
		stream.resume((batchId, events) => {
			sent.push(...events.map((event) => event.id));
			queueMicrotask(() => stream.acknowledge(batchId));
			return true;
		});
		await until(() => sent.length === 1, 5_000);
		stream.stop();
		expect(sent).toEqual(["e1"]);
	});
});
