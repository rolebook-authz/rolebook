import { describe, expect, test } from "bun:test";
import canonicalize from "canonicalize";
import { CompactSign } from "jose";
import { createCheckpointCodec, type CheckpointTrustedState } from "../src/checkpoint-codec.js";
import {
	createCheckpointObservationRegistry,
	compareCheckpointFloors,
	type CheckpointContext,
	type CheckpointPayload,
	type CheckpointSnapshot,
} from "../src/checkpoint-contract.js";
import { createCheckpointWaiter } from "../src/checkpoint-waiter.js";
const context: CheckpointContext = {
	issuer: "issuer",
	audience: "service",
	authority: {
		application: "app",
		environment: "prod",
		tenant: "tenant",
		authoritySet: "primary",
		restoreEpoch: "epoch",
	},
	principal: { type: "user", id: "alice" },
	operationScope: {
		kind: "resource",
		resourceType: "document",
		resourceId: "doc",
		incarnation: "first",
	},
	profile: "local-authority-v1",
};
const authority = {
	application: "app",
	environment: "prod",
	tenant: "tenant",
	authoritySet: "primary",
};
// Test-only deterministic material, never a deployable key.
const secret = new Uint8Array(32).fill(17);
const state = (): CheckpointTrustedState => ({
	keyring: {
		generation: "1",
		observedAtMs: 0,
		expiresAtMs: 100000,
		signingKeyId: "key",
		keys: [
			{
				issuer: "issuer",
				keyId: "key",
				algorithm: "HS256",
				state: "signing",
				notBeforeMs: 0,
				signUntilMs: 100000,
				verifyUntilMs: 200000,
				secret,
			},
		],
	},
	epochLease: {
		authority,
		restoreEpoch: "epoch",
		generation: "1",
		observedAtMs: 0,
		expiresAtMs: 100000,
	},
});
const registry = () =>
	createCheckpointObservationRegistry(context, [
		{ producerId: "policy-store", domain: "policy", scope: { kind: "authorityPolicy" } },
	]);
const snapshot = (revision = "9007199254740993"): CheckpointSnapshot => ({
	context,
	mode: "consistentLocalSnapshot",
	snapshotId: "local-proof",
	observedAtMs: 1000,
	validUntilMs: 10000,
	observations: [
		{
			producerId: "policy-store",
			floor: { domain: "policy", scope: { kind: "authorityPolicy" }, revision },
		},
	],
});
async function setup() {
	let wall = 1000;
	const codec = createCheckpointCodec({
		issuer: "issuer",
		audience: "service",
		authority,
		now: () => wall,
		trustedState: state(),
	});
	const reg = registry();
	const issued = await codec.issue({ context, registry: reg, snapshot: snapshot(), ttlMs: 1000 });
	expect(issued.status).toBe("ok");
	if (issued.status !== "ok") throw new Error("fixture issue failed");
	return {
		codec,
		reg,
		token: issued.value.token,
		payload: issued.value.checkpoint,
		setWall: (value: number) => {
			wall = value;
		},
	};
}
async function sign(payload: unknown, key = secret, kid = "key") {
	return new CompactSign(new TextEncoder().encode(canonicalize(payload) as string))
		.setProtectedHeader(
			JSON.parse(
				canonicalize({ alg: "HS256", kid, typ: "rolebook-consistency+jws", v: 1 }) as string,
			),
		)
		.sign(key);
}
describe("independent real codec plus waiter acceptance", () => {
	test("registered single-snapshot all-floor proof admits, never returns authorization", async () => {
		const f = await setup();
		let probes = 0;
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async (p) => {
				probes++;
				return compareCheckpointFloors(p, context, f.reg, snapshot(), 1000);
			},
		});
		expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
			status: "admitted",
		});
		expect(probes).toBe(1);
	});
	test("forged signatures, unknown key, malformed/duplicate canonical payload reject before probe", async () => {
		const f = await setup();
		const [header = "", body = "", signature = ""] = f.token.split(".");
		const duplicate = `{"schema":1,"schema":1}`;
		const badDuplicate = await new CompactSign(new TextEncoder().encode(duplicate))
			.setProtectedHeader(
				JSON.parse(
					canonicalize({
						alg: "HS256",
						kid: "key",
						typ: "rolebook-consistency+jws",
						v: 1,
					}) as string,
				),
			)
			.sign(secret);
		const tokens = [
			`${header}.${body}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`,
			await sign(f.payload, new Uint8Array(32).fill(18)),
			await sign(f.payload, secret, "unknown"),
			`${f.token}=`,
			badDuplicate,
		];
		let probes = 0;
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async () => {
				probes++;
				return { status: "met" };
			},
		});
		for (const checkpoint of tokens)
			expect(await waiter.run({ checkpoint, context, waitMs: 0 })).toEqual({
				status: "unavailable",
				reason: "invalid_checkpoint",
			});
		expect(probes).toBe(0);
	});
	test("every authenticated scope mismatch rejects before probe", async () => {
		const f = await setup();
		const variants: CheckpointContext[] = [
			{ ...context, issuer: "other" },
			{ ...context, audience: "other" },
			{ ...context, principal: { type: "user", id: "other" } },
			{ ...context, principal: { type: "service", id: "alice" } },
			...["application", "environment", "tenant", "authoritySet", "restoreEpoch"].map((key) => ({
				...context,
				authority: { ...context.authority, [key]: "other" },
			})),
			...["resourceType", "resourceId", "incarnation"].map((key) => ({
				...context,
				operationScope: { ...context.operationScope, [key]: "other" },
			})),
		];
		let probes = 0;
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async () => {
				probes++;
				return { status: "met" };
			},
		});
		for (const expected of variants)
			expect(await waiter.run({ checkpoint: f.token, context: expected, waitMs: 0 })).toEqual({
				status: "unavailable",
				reason: "incompatible_checkpoint",
			});
		expect(probes).toBe(0);
	});
	test("expired token and revoked key reject before probe without inventory disclosure", async () => {
		for (const revoke of [false, true]) {
			const f = await setup();
			if (revoke) {
				const next = state();
				f.codec.replaceTrustedState({
					...next,
					keyring: {
						...next.keyring,
						generation: "2",
						signingKeyId: null,
						keys: next.keyring.keys.map((k) => ({ ...k, state: "revoked" })),
					},
				});
			} else f.setWall(2001);
			let probes = 0;
			const waiter = createCheckpointWaiter({
				verifier: f.codec,
				probe: async () => {
					probes++;
					return { status: "met" };
				},
			});
			expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
				status: "unavailable",
				reason: revoke ? "invalid_checkpoint" : "expired_checkpoint",
			});
			expect(probes).toBe(0);
		}
	});
	test("stale keyring and epoch leases reject before probe", async () => {
		for (const lease of ["keyring", "epochLease"] as const) {
			const f = await setup();
			const next = state();
			f.codec.replaceTrustedState({
				...next,
				[lease]: { ...next[lease], generation: "2", expiresAtMs: 1001 },
			});
			f.setWall(1001);
			let probes = 0;
			const waiter = createCheckpointWaiter({
				verifier: f.codec,
				probe: async () => {
					probes++;
					return { status: "met" };
				},
			});
			expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
				status: "unavailable",
				reason: lease === "keyring" ? "dependency_unavailable" : "epoch_unavailable",
			});
			expect(probes).toBe(0);
		}
	});
	test("supported parser shapes do not imply tenantList or group runtime support", async () => {
		const f = await setup();
		const listContext: CheckpointContext = {
			...context,
			operationScope: {
				kind: "tenantList",
				resourceType: "document",
				listingDomain: "all-documents",
			},
		};
		const list: CheckpointPayload = { ...f.payload, ...listContext };
		const group: CheckpointPayload = {
			...f.payload,
			floors: [
				{
					domain: "groupMembership",
					scope: {
						kind: "groupMember",
						projection: "local",
						groupType: "team",
						groupId: "team",
						memberType: "user",
						memberId: "alice",
					},
					revision: "1",
				},
			],
		};
		let probes = 0;
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async () => {
				probes++;
				return { status: "met" };
			},
		});
		for (const [p, ctx] of [
			[list, listContext],
			[group, context],
		] as const)
			expect(await waiter.run({ checkpoint: await sign(p), context: ctx, waitMs: 0 })).toEqual({
				status: "unavailable",
				reason: "unsupported_mode",
			});
		expect(probes).toBe(0);
	});
	test("revocation during met probe is rejected by real post-met verifier", async () => {
		const f = await setup();
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async () => {
				const next = state();
				f.codec.replaceTrustedState({
					...next,
					keyring: { ...next.keyring, generation: "2", signingKeyId: null, keys: [] },
				});
				return { status: "met" };
			},
		});
		expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
			status: "unavailable",
			reason: "invalid_checkpoint",
		});
	});
	test("one lower exact revision beyond JS safe integer fails the floor", async () => {
		const f = await setup();
		const waiter = createCheckpointWaiter({
			verifier: f.codec,
			probe: async (p) =>
				compareCheckpointFloors(p, context, f.reg, snapshot("9007199254740992"), 1000),
		});
		expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
			status: "unavailable",
			reason: "unmet_floor",
		});
	});
	test("absent or expired observation cannot masquerade as unmet or admission", async () => {
		const f = await setup();
		for (const observed of [
			{ ...snapshot(), observations: [] },
			{ ...snapshot(), observedAtMs: 999, validUntilMs: 1000 },
		]) {
			const waiter = createCheckpointWaiter({
				verifier: f.codec,
				probe: async (p) => compareCheckpointFloors(p, context, f.reg, observed, 1000),
			});
			const result = await waiter.run({ checkpoint: f.token, context, waitMs: 0 });
			expect(result).toEqual({
				status: "unavailable",
				reason: observed.observations.length ? "projection_expired" : "dependency_unavailable",
			});
		}
	});
});

test("malformed zero-duration observation is dependency failure, not stale fallback", async () => {
	const f = await setup();
	const waiter = createCheckpointWaiter({
		verifier: f.codec,
		probe: async (p) =>
			compareCheckpointFloors(p, context, f.reg, { ...snapshot(), validUntilMs: 1000 }, 1000),
	});
	expect(await waiter.run({ checkpoint: f.token, context, waitMs: 0 })).toEqual({
		status: "unavailable",
		reason: "dependency_unavailable",
	});
});
