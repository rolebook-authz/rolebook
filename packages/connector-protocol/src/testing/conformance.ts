import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson } from "../canonical.js";
import type { CommandParams } from "../commands.js";
import { LOOKUP_MARGIN_MS, MAX_INSTANCE_SKEW_MS, MUTATION_TX_DEADLINE_MS } from "../constants.js";
import type { Command } from "../frames.js";
import { generateSigningKeyPair, signEnvelope } from "../signing.js";
import { FakeCloud } from "./fake-cloud.js";
/** Fixtures must use a persistent state store across restart and an injected clock. */
export interface ConformanceFixture {
	stop(): Promise<void>;
	restart(): Promise<void>;
	advanceClock(ms: number): Promise<void>;
	execute: CommandParams<"sharing.execute">;
	invitation: CommandParams<"sharing.execute">;
	disabledTenantId: string;
	policy: CommandParams<"policy.activate">;
	tenantRoles: CommandParams<"tenantRoles.set">;
	/**
	 * A set with at least one policy that the connector accepts. Required for a connector that
	 * advertises `guardrails`; the guardrails tests assert nothing for one that does not.
	 */
	guardrails?: CommandParams<"guardrails.activate">;
	enforcedTermination: boolean;
	durableReceipts: boolean;
	pendingAudit(): Promise<number>;
	maxConcurrentMutations(): number;
}
export function runConnectorConformance(options: {
	start: (
		cloud: FakeCloud,
		key: Awaited<ReturnType<typeof generateSigningKeyPair>>,
	) => Promise<ConformanceFixture>;
}) {
	describe("connector conformance", () => {
		let cloud: FakeCloud;
		let fixture: ConformanceFixture;
		let key: Awaited<ReturnType<typeof generateSigningKeyPair>>;
		beforeEach(async () => {
			key = await generateSigningKeyPair();
			cloud = new FakeCloud().start({
				port: 0,
				environmentId: "env_test",
				serviceKey: "test_key",
				signingKey: key,
			});
			fixture = await options.start(cloud, key);
		});
		afterEach(async () => {
			await fixture?.stop();
			await cloud?.stop();
		});
		const result = () => cloud.nextFrame("command.result");
		const advanceClock = async (ms: number) => {
			cloud.advanceClock(ms);
			await fixture.advanceClock(ms);
		};
		const execute = (seq = 1) => cloud.signAndSend("sharing.execute", fixture.execute, { seq });
		const refuse = async (code: string) => {
			expect(await result()).toMatchObject({ ok: false, error: { code } });
		};
		const lookup = (command: Command) =>
			cloud.signAndSend("command.lookup", {
				commandId: command.commandId ?? command.id,
				tenantId: fixture.execute.tenantId,
				resource: fixture.execute.change.resource,
				executeExpiresAt: command.expiresAt,
			});
		test("hello shape and clock", async () => {
			const hello = await cloud.nextFrame("hello");
			expect(hello.environmentId).toBe("env_test");
			expect(hello.signingKids).toContain(key.kid);
			expect(Math.abs(Date.parse(hello.clock) - Date.now())).toBeLessThanOrEqual(
				MAX_INSTANCE_SKEW_MS,
			);
		});
		test("rejects bad signature", async () => {
			const frame = await execute();
			await result();
			cloud.send({ ...frame, id: "tampered" });
			await refuse("BAD_SIGNATURE");
		});
		test("wrong environment", async () => {
			await cloud.signAndSend("sharing.execute", fixture.execute, { environmentId: "env_other" });
			await refuse("WRONG_ENVIRONMENT");
		});
		test("expired", async () => {
			await cloud.signAndSend("sharing.execute", fixture.execute, {
				expiresAt: new Date(Date.now() - 1000).toISOString(),
			});
			await refuse("COMMAND_EXPIRED");
		});
		test("unknown key", async () => {
			await cloud.signAndSend("sharing.execute", fixture.execute, { kid: "sk_unknown" });
			await refuse("UNKNOWN_KEY");
		});
		test("duplicate ID same payload answers stored result", async () => {
			const frame = await execute();
			const first = await result();
			cloud.resend(frame.id);
			expect(await result()).toEqual(first);
		});
		test("duplicate ID different payload answers DUPLICATE_MISMATCH", async () => {
			const frame = await execute();
			await result();
			cloud.send(await signEnvelope({ ...frame, seq: 2 }, key.privateKey));
			await refuse("DUPLICATE_MISMATCH");
		});
		test("lower seq answers STALE", async () => {
			await execute(10);
			await result();
			await execute(9);
			await refuse("STALE");
		});
		test("older policy.activate answers STALE", async () => {
			await cloud.signAndSend("policy.activate", { ...fixture.policy, number: 10 });
			expect(await result()).toMatchObject({ ok: true });
			await cloud.signAndSend("policy.activate", { ...fixture.policy, number: 9 });
			await refuse("STALE");
		});
		test("tenantRoles.set with an old revision answers STALE", async () => {
			await cloud.signAndSend("tenantRoles.set", { ...fixture.tenantRoles, revision: 10 });
			expect(await result()).toMatchObject({ ok: true });
			await cloud.signAndSend("tenantRoles.set", { ...fixture.tenantRoles, revision: 9 });
			await refuse("STALE");
		});
		test("re-sent sharing.execute after restart replays ALREADY_APPLIED without a token", async () => {
			const frame = await cloud.signAndSend("sharing.execute", fixture.invitation);
			await result();
			await advanceClock(600001);
			await fixture.restart();
			await cloud.nextFrame("hello");
			await cloud.signAndSend("sharing.execute", fixture.invitation, {
				id: `${frame.id}.retry`,
				commandId: frame.commandId,
				seq: frame.seq,
			});
			const replay = await result();
			expect(replay).toMatchObject({ ok: true, result: { mutation: { code: "ALREADY_APPLIED" } } });
			expect(JSON.stringify(replay)).not.toContain('"token"');
		});
		test("TENANT_NOT_ENABLED", async () => {
			await cloud.signAndSend("sharing.execute", {
				...fixture.execute,
				tenantId: fixture.disabledTenantId,
			});
			await refuse("TENANT_NOT_ENABLED");
		});
		test("answers ping", async () => {
			await cloud.nextFrame("hello");
			cloud.send({ type: "ping", v: 1, nonce: "probe" });
			expect(await cloud.nextFrame("pong")).toMatchObject({ nonce: "probe" });
		});
		test("reconnects after 4408 with backoff", async () => {
			await cloud.nextFrame("hello");
			cloud.close(4408);
			expect(await cloud.nextFrame("hello", 2500)).toMatchObject({ environmentId: "env_test" });
		});
		test("stops after 4401", async () => {
			await cloud.nextFrame("hello");
			cloud.close(4401);
			await expect(cloud.nextFrame("hello", 1500)).rejects.toThrow("Timed out");
		});
		test("one audit batch in flight", async () => {
			const batch = await cloud.nextFrame("audit.batch", 3000);
			expect(batch.events.length).toBeGreaterThan(0);
			await expect(cloud.nextFrame("audit.batch", 2200)).rejects.toThrow("Timed out");
		}, 6000);
		test("nack leaves events pending", async () => {
			const batch = await cloud.nextFrame("audit.batch", 3000);
			const count = await fixture.pendingAudit();
			cloud.send({ type: "audit.nack", v: 1, batchId: batch.batchId, reason: "invalid" });
			expect(await fixture.pendingAudit()).toBe(count);
			const retry = await cloud.nextFrame("audit.batch", 3000);
			expect(retry.events).toEqual(batch.events);
		}, 7000);
		test("mutations serialized", async () => {
			await execute(1);
			await execute(2);
			await result();
			await result();
			expect(fixture.maxConcurrentMutations()).toBe(1);
		});
		test("command.lookup definitive only after the deadline and only with enforced termination", async () => {
			const frame = await cloud.signAndSend("sharing.execute", fixture.execute, {
				expiresAt: new Date(Date.now() - 1).toISOString(),
			});
			await refuse("COMMAND_EXPIRED");
			await lookup(frame);
			expect(await result()).toMatchObject({
				ok: true,
				result: { found: false, definitive: false },
			});
			await advanceClock(MUTATION_TX_DEADLINE_MS + LOOKUP_MARGIN_MS + 2 * MAX_INSTANCE_SKEW_MS + 1);
			await lookup(frame);
			expect(await result()).toMatchObject({
				ok: true,
				result: {
					found: false,
					definitive: fixture.enforcedTermination && fixture.durableReceipts,
				},
			});
		});
		test("lookup of a never-received command ID", async () => {
			await cloud.signAndSend("command.lookup", {
				commandId: "never_received",
				tenantId: fixture.execute.tenantId,
				resource: fixture.execute.change.resource,
				executeExpiresAt: new Date().toISOString(),
			});
			expect(await result()).toMatchObject({
				ok: true,
				result: { found: false, definitive: false },
			});
		});
		test("stale seq answered ALREADY_APPLIED after a durable replay check", async () => {
			const frame = await execute(1);
			await result();
			await execute(2);
			await result();
			await cloud.signAndSend("sharing.execute", fixture.execute, {
				id: `${frame.id}.retry`,
				commandId: frame.commandId,
				seq: 1,
			});
			expect(await result()).toMatchObject({
				ok: true,
				result: { mutation: { code: "ALREADY_APPLIED" } },
			});
		});
		test("same-number different-hash policy.activate answers STALE", async () => {
			await cloud.signAndSend("policy.activate", fixture.policy);
			await result();
			await cloud.signAndSend("policy.activate", { ...fixture.policy, hash: "f".repeat(64) });
			await refuse("STALE");
		});
		/** The fixture's set and its hello, or undefined for a connector that does not offer guardrails. */
		const guarded = async () => {
			const hello = await cloud.nextFrame("hello");
			if (!hello.capabilities.includes("guardrails")) return undefined;
			const set = fixture.guardrails;
			if (!set || set.document.policies.length === 0)
				throw new Error(
					"A connector that offers guardrails needs fixture.guardrails with a policy",
				);
			return { hello, set };
		};
		const emptySet = () => {
			const document = { format: "rolebook.guardrails/1" as const, policies: [] };
			return {
				document,
				hash: createHash("sha256").update(canonicalJson(document)).digest("hex"),
			};
		};
		test("guardrails.activate answers with the set it was sent, and a repeat confirms it", async () => {
			const offered = await guarded();
			if (!offered) return;
			const { number, hash } = offered.set;
			for (let attempt = 0; attempt < 2; attempt++) {
				await cloud.signAndSend("guardrails.activate", offered.set);
				expect(await result()).toMatchObject({ ok: true, result: { number, hash } });
			}
		});
		test("older guardrails.activate answers STALE", async () => {
			const offered = await guarded();
			if (!offered) return;
			await cloud.signAndSend("guardrails.activate", { ...offered.set, number: 10 });
			expect(await result()).toMatchObject({ ok: true });
			await cloud.signAndSend("guardrails.activate", { ...offered.set, number: 9 });
			await refuse("STALE");
		});
		test("same-number different-hash guardrails.activate answers STALE", async () => {
			const offered = await guarded();
			if (!offered) return;
			await cloud.signAndSend("guardrails.activate", offered.set);
			expect(await result()).toMatchObject({ ok: true });
			// Another set, correctly hashed, under the number already taken.
			await cloud.signAndSend("guardrails.activate", { number: offered.set.number, ...emptySet() });
			await refuse("STALE");
		});
		test("guardrails.activate with another document's hash answers GUARDRAILS_INVALID", async () => {
			const offered = await guarded();
			if (!offered) return;
			await cloud.signAndSend("guardrails.activate", { ...offered.set, hash: emptySet().hash });
			await refuse("GUARDRAILS_INVALID");
		});
		test("hello reports the active guardrails, before any set and after a restart", async () => {
			const offered = await guarded();
			if (!offered) return;
			expect(offered.hello.activeGuardrails).toBeNull();
			const { number, hash } = offered.set;
			await cloud.signAndSend("guardrails.activate", offered.set);
			expect(await result()).toMatchObject({ ok: true });
			await fixture.restart();
			expect((await cloud.nextFrame("hello")).activeGuardrails).toEqual({ number, hash });
		});
		test("an empty guardrail set is a set: it is reported after a restart, not as none", async () => {
			const offered = await guarded();
			if (!offered) return;
			// The suite's own numbers: the fixture's may be the largest there is.
			const off = { number: 2, ...emptySet() };
			await cloud.signAndSend("guardrails.activate", { ...offered.set, number: 1 });
			expect(await result()).toMatchObject({ ok: true });
			await cloud.signAndSend("guardrails.activate", off);
			expect(await result()).toMatchObject({ ok: true, result: { number: off.number } });
			await fixture.restart();
			expect((await cloud.nextFrame("hello")).activeGuardrails).toEqual({
				number: off.number,
				hash: off.hash,
			});
		});
		test("guardrails.activate is refused by a connector that does not offer guardrails", async () => {
			const hello = await cloud.nextFrame("hello");
			// A connector that offers guardrails answers for the set instead.
			if (hello.capabilities.includes("guardrails")) return;
			const document = { format: "rolebook.guardrails/1" as const, policies: [] };
			await cloud.signAndSend("guardrails.activate", {
				number: 1,
				hash: createHash("sha256").update(canonicalJson(document)).digest("hex"),
				document,
			});
			await refuse("UNSUPPORTED_COMMAND");
		});
		test("per-role CAS conflict answers STALE with conflicts", async () => {
			await cloud.signAndSend("tenantRoles.set", fixture.tenantRoles);
			expect(await result()).toMatchObject({ ok: true });
			const roles = fixture.tenantRoles.roles.map((role) => ({ ...role, expectedRevision: 0 }));
			await cloud.signAndSend("tenantRoles.set", {
				...fixture.tenantRoles,
				revision: fixture.tenantRoles.revision + 1,
				// The console signs the hash of the array it sends.
				hash: createHash("sha256").update(canonicalJson(roles)).digest("hex"),
				roles,
			});
			const conflict = await result();
			expect(conflict).toMatchObject({ ok: false, error: { code: "STALE" } });
			if (!conflict.ok) expect(conflict.error.details).toHaveProperty("conflicts");
		});
	});
}
