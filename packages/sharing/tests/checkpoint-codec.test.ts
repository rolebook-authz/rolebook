import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import canonicalize from "canonicalize";
import { compactVerify } from "jose";
import {
	createCheckpointCodec,
	type CheckpointCodecOptions,
	type CheckpointTrustedState,
	type CheckpointResult,
	type CheckpointUnavailableReason,
} from "../src/checkpoint-codec.js";
import {
	captureCheckpointPayload,
	createCheckpointObservationRegistry,
	type CheckpointContext,
	type CheckpointSnapshot,
	type CheckpointProducerRegistration,
} from "../src/checkpoint-contract.js";
import fixture from "./fixtures/checkpoints/python-hs256.json";

function must<T>(input: T | undefined | null): T {
	if (input === undefined || input === null) throw new Error("Missing test fixture");
	return input;
}
const initial = 1_000_000;
const payload = captureCheckpointPayload(JSON.parse(fixture.payloadJson));
const context: CheckpointContext = {
	issuer: payload.issuer,
	audience: payload.audience,
	authority: payload.authority,
	principal: payload.principal,
	operationScope: payload.operationScope,
	profile: payload.profile,
};
const secret = new Uint8Array(Buffer.from(fixture.secretHex, "hex"));
const { restoreEpoch, ...authority } = context.authority;
function trusted(): CheckpointTrustedState {
	return {
		keyring: {
			generation: "1",
			observedAtMs: initial - 10,
			expiresAtMs: initial + 200000,
			signingKeyId: "key1",
			keys: [
				{
					issuer: "auth",
					keyId: "key1",
					algorithm: "HS256",
					state: "signing",
					notBeforeMs: initial - 10,
					signUntilMs: initial + 100000,
					verifyUntilMs: initial + 200000,
					secret: secret.slice(),
				},
			],
		},
		epochLease: {
			authority,
			restoreEpoch,
			generation: "1",
			observedAtMs: initial - 10,
			expiresAtMs: initial + 200000,
		},
	};
}
function setup(overrides: Partial<CheckpointCodecOptions> = {}) {
	let time = initial;
	const state = trusted();
	const codec = createCheckpointCodec({
		issuer: "auth",
		audience: "api",
		authority,
		trustedState: state,
		now: () => time,
		...overrides,
	});
	const registrations = payload.floors.map(({ domain, scope }, i) => ({
		producerId: `producer${i}`,
		domain,
		scope,
	})) as CheckpointProducerRegistration[];
	const registry = createCheckpointObservationRegistry(context, registrations);
	const snapshot: CheckpointSnapshot = {
		context,
		mode: "consistentLocalSnapshot",
		snapshotId: "snapshot1",
		observedAtMs: initial,
		validUntilMs: initial + 60000,
		observations: payload.floors.map((floor, i) => ({ producerId: `producer${i}`, floor })),
	};
	return {
		codec,
		state,
		registry,
		snapshot,
		input: { context, registry, snapshot, ttlMs: 60000 },
		setTime: (next: number) => {
			time = next;
		},
	};
}
function value<T>(result: CheckpointResult<T>): T {
	if (result.status !== "ok") throw new Error(result.reason);
	return result.value;
}
function signed(body: unknown = payload, header: unknown = JSON.parse(fixture.headerJson)): string {
	const head = Buffer.from(
		typeof header === "string" ? header : must(canonicalize(header)),
	).toString("base64url");
	const data = Buffer.from(typeof body === "string" ? body : must(canonicalize(body))).toString(
		"base64url",
	);
	const input = `${head}.${data}`;
	return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}
function reason(expected: CheckpointUnavailableReason) {
	return { status: "unavailable" as const, reason: expected };
}
const verify = (
	codec: ReturnType<typeof createCheckpointCodec>,
	token = fixture.token,
	expected = context,
) => codec.verify({ token, expected });
const restored: (() => void)[] = [];
afterEach(() => {
	for (const restore of restored.splice(0)) restore();
});
/**
 * Hold every `crypto.subtle[method]` call until `release()`. `entered(count)` resolves once that
 * many calls are held; `settled()` resolves once every held call has settled and the codec's
 * continuations, which release its slot, have run.
 */
function holdCrypto(method: "sign" | "verify", reject = false) {
	const calls: Promise<unknown>[] = [];
	const waiting: { count: number; resolve: () => void }[] = [];
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const original = crypto.subtle[method].bind(crypto.subtle);
	const held = async (...args: unknown[]) => {
		await gate;
		if (reject) throw new Error("provider secret detail");
		return (original as (...args: unknown[]) => Promise<unknown>)(...args);
	};
	const mock = spyOn(crypto.subtle, method).mockImplementation(((...args: unknown[]) => {
		const call = held(...args);
		calls.push(call);
		for (const { count, resolve } of waiting) if (calls.length >= count) resolve();
		return call;
	}) as never);
	restored.push(() => mock.mockRestore());
	const entered = (count: number) =>
		new Promise<void>((resolve) => {
			if (calls.length >= count) resolve();
			else waiting.push({ count, resolve });
		});
	const settled = async () => {
		await Promise.allSettled(calls);
		// Only microtasks follow the crypto call, and all of them run before the next macrotask.
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	return { release, mock, entered, settled };
}

describe("checkpoint wire and interoperability", () => {
	test("verifies fixed Python HMAC fixture, preserving signed Unicode and 64-bit revision", async () => {
		const { codec } = setup();
		expect(value(await verify(codec))).toEqual(payload);
		expect(Object.isFrozen(value(await verify(codec)).authority)).toBe(true);
		expect((await compactVerify(fixture.token, secret, { algorithms: ["HS256"] })).payload).toEqual(
			new TextEncoder().encode(fixture.payloadJson),
		);
	});
	test("issued tokens independently verify with node HMAC and canonical bytes", async () => {
		const s = setup();
		const issued = value(await s.codec.issue(s.input));
		const [head, body, signature] = issued.token.split(".");
		expect(Buffer.from(must(head), "base64url").toString()).toBe(fixture.headerJson);
		expect(Buffer.from(must(body), "base64url").toString()).toBe(
			must(canonicalize(issued.checkpoint)),
		);
		expect(must(signature)).toBe(
			createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url"),
		);
		expect(issued.checkpoint.checkpointId).toMatch(/^[\w-]{21}[AQgw]$/);
		expect(value(await verify(s.codec, issued.token))).toEqual(issued.checkpoint);
	});
	test("RFC8785 ordering and number normalization", () => {
		expect(canonicalize({ "€": 1, "\r": 2, דּ: 3, "1": 4, "😀": 5, "\u0080": 6, ö: 7 })).toBe(
			'{"\\r":2,"1":4,"\u0080":6,"ö":7,"€":1,"😀":5,"דּ":3}',
		);
		expect(canonicalize([Number("333333333.33333329"), 1e30, 4.5, 2e-3, 1e-27])).toBe(
			"[333333333.3333333,1e+30,4.5,0.002,1e-27]",
		);
	});
	test("rejects closed-header violations even when correctly signed", async () => {
		const { codec } = setup();
		const h = JSON.parse(fixture.headerJson);
		for (const header of [
			{ ...h, alg: "none" },
			{ ...h, alg: "HS384" },
			{ ...h, kid: "unknown" },
			{ ...h, v: 2 },
			{ ...h, typ: "JWT" },
			{ ...h, crit: ["b64"], b64: false },
			{ ...h, jku: "https://invalid.test" },
			{ ...h, jwk: {} },
			{ ...h, x5u: "https://invalid.test" },
			{ ...h, kid: "x".repeat(129) },
		])
			expect(await verify(codec, signed(payload, header))).toEqual(reason("invalid_checkpoint"));
	});
	test("rejects duplicate keys including escaped aliases, malformed and noncanonical JSON", async () => {
		const { codec } = setup();
		for (const body of [
			fixture.payloadJson.replace('"schema":1', '"schema":1,"schema":1'),
			fixture.payloadJson.replace('"tenant":"租户"', '"tenant":"租户","ten\\u0061nt":"租户"'),
			fixture.payloadJson.replace('"revision":"9"', '"revision":"9","revision":"9"'),
			fixture.payloadJson.replace('"kind":"resource"', '"kind":"resource","kind":"resource"'),
			` ${fixture.payloadJson}`,
			fixture.payloadJson.replace('"schema":1', '"schema":1.0'),
			fixture.payloadJson.replace('"schema":1', '"schema":1e0'),
			fixture.payloadJson.replace('"schema":1', '"schema":01'),
			fixture.payloadJson.replace('"schema":1', '"schema":1/*x*/'),
			`${fixture.payloadJson.slice(0, -1)},}`,
			`\uFEFF${fixture.payloadJson}`,
			fixture.payloadJson.replace("élise", "\\ud800"),
			"[]",
			"null",
			"{",
			"[0,[0,[0,[0,[0,[0,[0,[0,[0]]]]]]]]]",
		])
			expect(await verify(codec, signed(body))).toEqual(reason("invalid_checkpoint"));
		for (const h of [
			fixture.headerJson.replace('"alg":"HS256"', '"alg":"HS256","alg":"HS256"'),
			` ${fixture.headerJson}`,
			"{}",
		])
			expect(await verify(codec, signed(payload, h))).toEqual(reason("invalid_checkpoint"));
	});
	test("rejects malformed encoding, tampering and oversized envelopes before crypto", async () => {
		const { codec } = setup();
		const [h, b, s] = fixture.token.split(".");
		const malformed = [
			"",
			"x",
			`${h}.${b}`,
			`${h}.${b}.${s}.x`,
			`${h}=.${b}.${s}`,
			`${h}.${b}.${s}=`,
			`${h}.${b}.${must(s).slice(0, -1)}!`,
			`${h}.${b}.${must(s).slice(0, -1)}B`,
			`${h}.${b}.${"A".repeat(43)}`,
			`${h}.wyg.${s}`,
			`${h}.${Buffer.from([0xff]).toString("base64url")}.${s}`,
			`${"A".repeat(684)}.${b}.${s}`,
			"A".repeat(8193),
		];
		for (const token of malformed)
			expect(await verify(codec, token)).toEqual(reason("invalid_checkpoint"));
	});
	test("rejects payload bounds and schema violations with otherwise valid MAC", async () => {
		const { codec } = setup();
		for (const body of [
			{ ...payload, schema: 2 },
			{ ...payload, extra: true },
			{ ...payload, checkpointId: "x".repeat(22) },
			{ ...payload, expiresAtMs: initial },
			{ ...payload, expiresAtMs: initial + 300001 },
			{ ...payload, floors: [] },
			{ ...payload, floors: [...payload.floors].reverse() },
			{ ...payload, floors: [...payload.floors, payload.floors[0]] },
			{
				...payload,
				floors: [
					{ domain: "policy", scope: { kind: "authorityPolicy" }, revision: "9223372036854775808" },
				],
			},
		])
			expect(await verify(codec, signed(body))).toEqual(reason("invalid_checkpoint"));
	});
	test("binds every expected identity and resource dimension", async () => {
		const { codec } = setup();
		const alternatives: CheckpointContext[] = [
			{ ...context, issuer: "other" },
			{ ...context, audience: "other" },
			...["application", "environment", "tenant", "authoritySet", "restoreEpoch"].map((key) => ({
				...context,
				authority: { ...context.authority, [key]: "other" },
			})),
			{ ...context, principal: { ...context.principal, id: "other" } },
			{ ...context, principal: { ...context.principal, type: "service" } },
			...["resourceType", "resourceId", "incarnation"].map((key) => ({
				...context,
				operationScope: { ...context.operationScope, [key]: "other" },
			})),
		];
		for (const expected of alternatives)
			expect(await verify(codec, fixture.token, expected)).toEqual(
				reason("incompatible_checkpoint"),
			);
	});
	test("reserved list and group shapes never imply supported admission", async () => {
		const { codec } = setup();
		const listContext: CheckpointContext = {
			...context,
			operationScope: { kind: "tenantList", resourceType: "document", listingDomain: "documents" },
		};
		expect(
			await verify(
				codec,
				signed({
					...payload,
					...listContext,
					floors: [{ domain: "policy", scope: { kind: "authorityPolicy" }, revision: "1" }],
				}),
				listContext,
			),
		).toEqual(reason("unsupported_mode"));
		const group = {
			domain: "groupMembership",
			scope: {
				kind: "groupMember",
				projection: "directory",
				groupType: "team",
				groupId: "team1",
				memberType: "user",
				memberId: "élise",
			},
			revision: "1",
		};
		expect(await verify(codec, signed({ ...payload, floors: [group] }))).toEqual(
			reason("unsupported_mode"),
		);
	});
});

describe("trusted issuance and configuration", () => {
	test("requires authentic registry, registered producer, supported snapshot and matching context", async () => {
		const s = setup();
		expect(await s.codec.issue({ ...s.input, registry: {} as never })).toEqual(
			reason("invalid_checkpoint"),
		);
		expect(
			await s.codec.issue({
				...s.input,
				snapshot: { ...s.snapshot, mode: "boundedStale" as never },
			}),
		).toEqual(reason("invalid_checkpoint"));
		expect(
			await s.codec.issue({ ...s.input, snapshot: { ...s.snapshot, observedAtMs: initial + 1 } }),
		).toEqual(reason("dependency_unavailable"));
		expect(
			await s.codec.issue({ ...s.input, snapshot: { ...s.snapshot, validUntilMs: initial } }),
		).toEqual(reason("projection_expired"));
		expect(
			await s.codec.issue({
				...s.input,
				snapshot: { ...s.snapshot, context: { ...context, audience: "other" } },
			}),
		).toEqual(reason("incompatible_checkpoint"));
		expect(await s.codec.issue({ ...s.input, context: { ...context, audience: "other" } })).toEqual(
			reason("incompatible_checkpoint"),
		);
		expect(
			await s.codec.issue({
				...s.input,
				snapshot: {
					...s.snapshot,
					observations: s.snapshot.observations.map((o) => ({ ...o, producerId: "wrong" })),
				},
			}),
		).toEqual(reason("dependency_unavailable"));
		const registry = createCheckpointObservationRegistry(context, [
			{ producerId: "policy", domain: "policy", scope: { kind: "authorityPolicy" } },
		]);
		expect(await s.codec.issue({ ...s.input, registry })).toEqual(reason("unsupported_mode"));
		for (const ttlMs of [0, -1, 300001, 1.5, Number.NaN])
			expect(await s.codec.issue({ ...s.input, ttlMs })).toEqual(reason("invalid_checkpoint"));
	});
	test("caps expiry at every independent lease and verification horizon", async () => {
		for (const which of ["snapshot", "keyring", "epoch", "key"] as const) {
			const state = trusted();
			const end = initial + 1234;
			if (which === "keyring") (state.keyring as { expiresAtMs: number }).expiresAtMs = end;
			if (which === "epoch") (state.epochLease as { expiresAtMs: number }).expiresAtMs = end;
			if (which === "key")
				Object.assign(must(state.keyring.keys[0]), { signUntilMs: end, verifyUntilMs: end });
			const s = setup({ trustedState: state });
			const result = value(
				await s.codec.issue({
					...s.input,
					snapshot: {
						...s.snapshot,
						validUntilMs: which === "snapshot" ? end : s.snapshot.validUntilMs,
					},
				}),
			);
			expect(result.checkpoint.expiresAtMs).toBe(end);
		}
	});
	test("captures secrets and inputs before async suspension", async () => {
		const state = trusted();
		const s = setup({ trustedState: state });
		must(state.keyring.keys[0]).secret.fill(255);
		const input = structuredClone({ ...s.input, registry: undefined });
		const real = { ...input, registry: s.registry };
		const pending = s.codec.issue(real);
		(real.context.principal as { id: string }).id = "changed";
		const issued = value(await pending);
		expect(issued.checkpoint.principal.id).toBe("élise");
		expect(value(await verify(s.codec, issued.token))).toEqual(issued.checkpoint);
	});
	test("never invokes getters or state coercion", async () => {
		let called = 0;
		const s = setup();
		const badState = trusted();
		Object.assign(must(badState.keyring.keys[0]), {
			state: {
				toString() {
					called++;
					return "signing";
				},
			},
		});
		expect(() => setup({ trustedState: badState })).toThrow(TypeError);
		const getter = {
			get token() {
				called++;
				return fixture.token;
			},
			expected: context,
		};
		expect(await s.codec.verify(getter)).toEqual(reason("invalid_checkpoint"));
		const snapshot = {
			...s.snapshot,
			get observations() {
				called++;
				return s.snapshot.observations;
			},
		};
		expect(await s.codec.issue({ ...s.input, snapshot })).toEqual(reason("invalid_checkpoint"));
		expect(called).toBe(0);
	});
	test("rejects malformed configuration and lower-only limits", () => {
		for (const override of [
			{ issuer: "" },
			{ now: undefined },
			{ maxInFlight: 0 },
			{ maxInFlight: 33 },
			{ operationTimeoutMs: 1001 },
			{ operationTimeoutMs: 0 },
			{ clockSkewMs: -1 },
			{ clockSkewMs: 30001 },
		])
			expect(() => setup(override as never)).toThrow(TypeError);
		const variants: CheckpointTrustedState[] = [];
		let s = trusted();
		Object.assign(s.keyring, { keys: [s.keyring.keys[0], s.keyring.keys[0]] });
		variants.push(s);
		s = trusted();
		Object.assign(s.keyring, { keys: Array(33).fill(s.keyring.keys[0]) });
		variants.push(s);
		for (const patch of [
			{ secret: new Uint8Array(31) },
			{ secret: new Uint8Array(65) },
			{ secret: Buffer.alloc(32) },
			{ algorithm: "none" },
			{ notBeforeMs: initial + 100000 },
			{ signUntilMs: initial + 200001 },
			{ issuer: "wrong" },
			{ keyId: "\u0000" },
		]) {
			s = trusted();
			Object.assign(must(s.keyring.keys[0]), patch);
			variants.push(s);
		}
		s = trusted();
		Object.assign(s.keyring, { generation: "01" });
		variants.push(s);
		s = trusted();
		Object.assign(s.epochLease, { authority: { ...authority, tenant: "other" } });
		variants.push(s);
		s = trusted();
		Object.assign(s.keyring, { signingKeyId: "absent" });
		variants.push(s);
		s = trusted();
		Object.assign(s.keyring, { expiresAtMs: initial - 10 });
		variants.push(s);
		for (const state of variants) expect(() => setup({ trustedState: state })).toThrow(TypeError);
	});
	test("malformed issuance data fails closed without serialization side effects", async () => {
		const s = setup();
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		for (const snapshot of [
			null,
			cycle,
			{ ...s.snapshot, extra: Number.NaN },
			{ ...s.snapshot, extra: () => 0 },
			{ ...s.snapshot, extra: "\ud800" },
			{ ...s.snapshot, observations: new Array(2) },
			{ ...s.snapshot, extra: new Date() },
			{ ...s.snapshot, extra: { [Symbol("x")]: 0 } },
		])
			expect(await s.codec.issue({ ...s.input, snapshot: snapshot as never })).toEqual(
				reason("invalid_checkpoint"),
			);
	});
});

describe("key lifecycle, clocks and asynchronous return gate", () => {
	test("rotation preserves verify-only keys and nullable signer revokes the last issuer", async () => {
		const s = setup();
		const next = trusted();
		Object.assign(next.keyring, { generation: "2", signingKeyId: null });
		Object.assign(must(next.keyring.keys[0]), { state: "verify-only" });
		s.codec.replaceTrustedState(next);
		expect(value(await verify(s.codec))).toEqual(payload);
		expect(await s.codec.issue(s.input)).toEqual(reason("dependency_unavailable"));
		const revoked = trusted();
		Object.assign(revoked.keyring, { generation: "3", signingKeyId: null });
		Object.assign(must(revoked.keyring.keys[0]), { state: "revoked" });
		s.codec.replaceTrustedState(revoked);
		expect(await verify(s.codec)).toEqual(reason("invalid_checkpoint"));
		const empty = trusted();
		Object.assign(empty.keyring, { generation: "4", signingKeyId: null, keys: [] });
		s.codec.replaceTrustedState(empty);
		expect(await verify(s.codec)).toEqual(reason("invalid_checkpoint"));
	});
	test("generations are monotone and equal versions cannot silently renew or mutate", () => {
		const s = setup();
		s.codec.replaceTrustedState(trusted());
		for (const section of ["keyring", "epochLease"] as const) {
			const lower = trusted();
			Object.assign(lower[section], { generation: "0" });
			expect(() => s.codec.replaceTrustedState(lower)).toThrow(TypeError);
			const changed = trusted();
			Object.assign(changed[section], { expiresAtMs: initial + 210000 });
			expect(() => s.codec.replaceTrustedState(changed)).toThrow(TypeError);
		}
		const next = trusted();
		Object.assign(next.epochLease, { generation: "2", restoreEpoch: "epoch2" });
		s.codec.replaceTrustedState(next);
		expect(() => s.codec.replaceTrustedState(trusted())).toThrow(TypeError);
	});
	test("key and lease expiry have no clock-skew grace", async () => {
		for (const which of ["key", "keyring", "epoch"] as const) {
			const state = trusted();
			if (which === "key")
				Object.assign(must(state.keyring.keys[0]), {
					signUntilMs: initial + 1,
					verifyUntilMs: initial + 1,
				});
			else
				Object.assign(which === "keyring" ? state.keyring : state.epochLease, {
					expiresAtMs: initial + 1,
				});
			const s = setup({ trustedState: state, clockSkewMs: 30000 });
			s.setTime(initial + 1);
			expect(await verify(s.codec)).toEqual(
				reason(
					which === "key"
						? "invalid_checkpoint"
						: which === "epoch"
							? "epoch_unavailable"
							: "dependency_unavailable",
				),
			);
		}
	});
	test("token skew is bounded and exact expiry denies", async () => {
		const s = setup();
		s.setTime(payload.expiresAtMs);
		expect(await verify(s.codec)).toEqual(reason("expired_checkpoint"));
		const skewed = setup({ clockSkewMs: 10 });
		skewed.setTime(payload.expiresAtMs + 9);
		expect(value(await verify(skewed.codec))).toEqual(payload);
		skewed.setTime(payload.expiresAtMs + 10);
		expect(await verify(skewed.codec)).toEqual(reason("expired_checkpoint"));
		expect(await verify(setup().codec, signed({ ...payload, issuedAtMs: initial + 1 }))).toEqual(
			reason("invalid_checkpoint"),
		);
		const early = setup();
		early.setTime(initial - 11);
		expect(await verify(early.codec)).toEqual(reason("dependency_unavailable"));
	});
	test("clock failure and rollback never use a fallback", async () => {
		for (const now of [
			() => Number.NaN,
			() => 1.5,
			() => {
				throw Error("clock secret");
			},
		])
			expect(await verify(setup({ now }).codec)).toEqual(reason("dependency_unavailable"));
		const s = setup();
		expect(value(await verify(s.codec))).toEqual(payload);
		s.setTime(initial - 1);
		expect(await verify(s.codec)).toEqual(reason("dependency_unavailable"));
	});
	test("state replacement during crypto rejects both issue and verification", async () => {
		for (const method of ["sign", "verify"] as const) {
			const hold = holdCrypto(method);
			const s = setup();
			const pending = method === "sign" ? s.codec.issue(s.input) : verify(s.codec);
			await hold.entered(1);
			const revoked = trusted();
			Object.assign(revoked.keyring, { generation: "2", signingKeyId: null, keys: [] });
			s.codec.replaceTrustedState(revoked);
			hold.release();
			expect(await pending).toEqual(reason("dependency_unavailable"));
			hold.mock.mockRestore();
		}
	});
	test("final trusted-clock read enforces token, signer, snapshot and lease boundaries", async () => {
		for (const which of ["token", "signer", "snapshot", "key", "epoch", "keyring"] as const) {
			let reads = 0;
			const state = trusted();
			const boundary = initial + 1;
			if (which === "signer") Object.assign(must(state.keyring.keys[0]), { signUntilMs: boundary });
			if (which === "key")
				Object.assign(must(state.keyring.keys[0]), {
					signUntilMs: boundary,
					verifyUntilMs: boundary,
				});
			if (which === "epoch") Object.assign(state.epochLease, { expiresAtMs: boundary });
			if (which === "keyring") Object.assign(state.keyring, { expiresAtMs: boundary });
			const s = setup({ trustedState: state, now: () => (++reads === 1 ? initial : boundary) });
			const result =
				which === "signer" || which === "snapshot"
					? await s.codec.issue({
							...s.input,
							snapshot: {
								...s.snapshot,
								validUntilMs: which === "snapshot" ? boundary : s.snapshot.validUntilMs,
							},
						})
					: await verify(
							s.codec,
							signed({
								...payload,
								expiresAtMs: which === "token" ? boundary : payload.expiresAtMs,
							}),
						);
			expect(result).toEqual(
				reason(
					which === "token"
						? "expired_checkpoint"
						: which === "key"
							? "invalid_checkpoint"
							: which === "snapshot"
								? "projection_expired"
								: which === "epoch"
									? "epoch_unavailable"
									: "dependency_unavailable",
				),
			);
		}
	});
	test("reentrant replacement inside final clock callback also invalidates result", async () => {
		let reads = 0;
		let codec: ReturnType<typeof createCheckpointCodec>;
		const s = setup({
			now: () => {
				if (++reads === 2) codec.replaceTrustedState(trusted());
				return initial;
			},
		});
		codec = s.codec;
		expect(await verify(codec)).toEqual(reason("dependency_unavailable"));
	});
	test("staged and retired signing windows cannot validate forged timestamps", async () => {
		const state = trusted();
		Object.assign(state.keyring, { signingKeyId: null });
		Object.assign(must(state.keyring.keys[0]), { state: "staged" });
		expect(await verify(setup({ trustedState: state }).codec)).toEqual(
			reason("invalid_checkpoint"),
		);
		expect(await verify(setup().codec, signed({ ...payload, issuedAtMs: initial - 11 }))).toEqual(
			reason("invalid_checkpoint"),
		);
		expect(
			await verify(
				setup().codec,
				signed({ ...payload, issuedAtMs: initial + 100000, expiresAtMs: initial + 100001 }),
			),
		).toEqual(reason("invalid_checkpoint"));
	});
});

describe("bounded async crypto", () => {
	test("synchronous shared reservation has no queue and releases after settlement", async () => {
		const hold = holdCrypto("verify");
		const s = setup({ maxInFlight: 1 });
		const pending = verify(s.codec);
		expect(await verify(s.codec)).toEqual(reason("dependency_unavailable"));
		expect(await s.codec.issue(s.input)).toEqual(reason("dependency_unavailable"));
		await hold.entered(1);
		hold.release();
		expect(value(await pending)).toEqual(payload);
		expect(hold.mock).toHaveBeenCalledTimes(1);
		expect(value(await verify(s.codec))).toEqual(payload);
	});
	test("default ceiling is 32 across immediate calls", async () => {
		const hold = holdCrypto("verify");
		const s = setup();
		const pending = Array.from({ length: 32 }, () => verify(s.codec));
		expect(await verify(s.codec)).toEqual(reason("dependency_unavailable"));
		await hold.entered(32);
		hold.release();
		expect((await Promise.all(pending)).every((r) => r.status === "ok")).toBe(true);
		expect(hold.mock).toHaveBeenCalledTimes(32);
	});
	test("timeout retains quota until late fulfillment or rejection settles", async () => {
		for (const reject of [false, true]) {
			const hold = holdCrypto("verify", reject);
			const s = setup({ maxInFlight: 1, operationTimeoutMs: 100 });
			const pending = verify(s.codec);
			await hold.entered(1);
			expect(await pending).toEqual(reason("dependency_unavailable"));
			expect(await verify(s.codec)).toEqual(reason("dependency_unavailable"));
			expect(hold.mock).toHaveBeenCalledTimes(1);
			hold.release();
			await hold.settled();
			hold.mock.mockRestore();
			expect(value(await verify(s.codec))).toEqual(payload);
		}
	});
	test("provider failure exposes no secret detail and returns quota", async () => {
		const hold = holdCrypto("sign", true);
		const s = setup({ maxInFlight: 1 });
		const pending = s.codec.issue(s.input);
		hold.release();
		expect(await pending).toEqual(reason("dependency_unavailable"));
		hold.mock.mockRestore();
		expect(value(await s.codec.issue(s.input)).token).toBeString();
	});
});

test("JOSE verifies the published RFC7515 Appendix A.1 HS256 vector", async () => {
	// Fixed published wire bytes, including the RFC's CRLF whitespace; not a Rolebook payload.
	// https://www.rfc-editor.org/rfc/rfc7515.html#appendix-A.1
	const token =
		"eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
	const key = new Uint8Array(
		Buffer.from(
			"AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow",
			"base64url",
		),
	);
	const verified = await compactVerify(token, key, { algorithms: ["HS256"] });
	expect(new TextDecoder().decode(verified.payload)).toBe(
		'{"iss":"joe",\r\n "exp":1300819380,\r\n "http://example.com/is_root":true}',
	);
	expect(await verify(setup().codec, token)).toEqual(reason("invalid_checkpoint"));
});

test("issuance rejects aggregate snapshot and wire size limits before signing", async () => {
	const s = setup();
	const tooMany = Array.from({ length: 64 }, (_, i) => ({
		domain: "identityProjection" as const,
		scope: {
			kind: "principalProjection" as const,
			projection: `directory${i}`,
			principalType: "user",
			principalId: "élise",
		},
		revision: "1",
	}));
	const registry = createCheckpointObservationRegistry(
		context,
		tooMany.map(({ domain, scope }, i) => ({ producerId: `p${i}`, domain, scope })),
	);
	const snapshot = {
		...s.snapshot,
		observations: tooMany.map((floor, i) => ({ producerId: `p${i}`, floor })),
	};
	expect(await s.codec.issue({ ...s.input, registry, snapshot })).toEqual(
		reason("invalid_checkpoint"),
	);
	for (const extra of [Array(1024).fill(null), Array(4).fill("x".repeat(4096)), true])
		expect(
			await s.codec.issue({ ...s.input, snapshot: { ...s.snapshot, extra } as CheckpointSnapshot }),
		).toEqual(reason("invalid_checkpoint"));
	const huge = signed({ ...payload, floors: tooMany });
	expect(huge.length).toBeGreaterThan(8192);
	expect(await verify(s.codec, huge)).toEqual(reason("invalid_checkpoint"));
});
