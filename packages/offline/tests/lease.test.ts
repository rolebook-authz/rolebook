import { describe, expect, test } from "bun:test";
import type { InstallResult, OfflineFailure } from "../src/index.js";
import { generateKey } from "./support/ed25519.js";
import { sha256 } from "./support/simulated.js";
import {
	b64u,
	createWorld,
	DAY,
	type Json,
	MANIFEST,
	MODEL,
	NS,
	nextUuid,
	POLICY,
	policyDigestOf,
	snapshotObject,
} from "./support/world.js";

const INSTALLED = { kind: "installed" } as const satisfies InstallResult;

function noDecision(reason: OfflineFailure): InstallResult {
	return { kind: "no_decision", reason };
}

function refused(reason: OfflineFailure) {
	return expect.objectContaining({ kind: "no_decision", reason });
}

function currentBytes(world: ReturnType<typeof createWorld>): Uint8Array {
	return world.store.lease?.bytes ?? new Uint8Array();
}

describe("acceptance 5: signer rotation only through root-signed leases", () => {
	test("a newer lease rotates the signer; the revoked signer is refused afterwards", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const replacement = generateKey("signer-2");
		const oldBundle = world.bundle();
		// Disconnected revocation is not immediate: until a newer lease is durably installed, the
		// old signer's bundles still verify. This is the documented bound, not a defect.
		expect((await verifier.verifySnapshot(oldBundle, world.enforcement)).kind).toBe("decision");
		const rotated = world.lease({ revision: 2, keys: [replacement] });
		expect(await verifier.installTrustLease(rotated)).toEqual(INSTALLED);
		expect(await verifier.verifySnapshot(oldBundle, world.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
		const newBundle = world.bundle(
			world.bundlePayload(snapshotObject(), { sequence: 2 }),
			replacement,
		);
		expect((await verifier.verifySnapshot(newBundle, world.enforcement)).kind).toBe("decision");
	});

	test("lower or equal-but-different revisions cannot reinstall a revoked key", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const original = currentBytes(world);
		const rotated = world.lease({ revision: 2, keys: [generateKey("signer-2")] });
		expect(await verifier.installTrustLease(rotated)).toEqual(INSTALLED);
		const installs = world.store.installCalls;
		expect(await verifier.installTrustLease(original)).toEqual(noDecision("rollback_detected"));
		const sameRevision = world.lease({ revision: 2 });
		expect(await verifier.installTrustLease(sameRevision)).toEqual(
			noDecision("issuer_equivocation"),
		);
		expect(world.store.installCalls).toBe(installs);
		expect(await verifier.installTrustLease(rotated)).toEqual({ kind: "unchanged" });
		// Same epoch replay of the revoked key's lease still cannot verify its bundles.
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
	});

	test("a higher revision may never decrease the authority epoch", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		expect(await verifier.installTrustLease(world.lease({ revision: 2, epoch: 3 }))).toEqual(
			INSTALLED,
		);
		const installs = world.store.installCalls;
		expect(await verifier.installTrustLease(world.lease({ revision: 3, epoch: 2 }))).toEqual(
			noDecision("rollback_detected"),
		);
		expect(world.store.installCalls).toBe(installs);
	});

	test("an equal revision with a different digest is equivocation even when it lowers the epoch", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		expect(await verifier.installTrustLease(world.lease({ revision: 2, epoch: 3 }))).toEqual(
			INSTALLED,
		);
		const stored = world.store.lease;
		const installs = world.store.installCalls;
		expect(await verifier.installTrustLease(world.lease({ revision: 2, epoch: 2 }))).toEqual(
			noDecision("issuer_equivocation"),
		);
		expect(world.store.installCalls).toBe(installs);
		expect(world.store.lease).toBe(stored);
	});

	test("a compromised bundle signer cannot sign a lease or extend its horizon", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const forgedUnderRootKid = world.signLease(world.leasePayload({ revision: 9 }), world.signer);
		expect(await verifier.installTrustLease(forgedUnderRootKid)).toEqual(
			noDecision("signature_invalid"),
		);
		const forgedUnderOwnKid = world.signLease(
			world.leasePayload({ revision: 9 }),
			world.signer,
			world.signer.kid,
		);
		expect(await verifier.installTrustLease(forgedUnderOwnKid)).toEqual(
			noDecision("trust_unavailable"),
		);
		const beyond = world.bundlePayload(snapshotObject(), {
			expiresAtMs: world.base + 6 * DAY,
			notBeforeMs: world.base,
		});
		expect(await verifier.verifySnapshot(world.bundle(beyond), world.enforcement)).toEqual(
			refused("malformed_bundle"),
		);
		const tight = createWorld();
		tight.store.provision(
			tight.lease({
				expiresAtMs: tight.base + 3_000,
				keyIntervals: [{ notBeforeMs: tight.base - 10_000, expiresAtMs: tight.base + 3_000 }],
			}),
		);
		const minted = tight.bundlePayload(snapshotObject(), { expiresAtMs: tight.base + 3_001 });
		expect(await tight.verifier().verifySnapshot(tight.bundle(minted), tight.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
		expect(world.store.installCalls).toBe(0);
	});
});

describe("acceptance 7: reconnect installation", () => {
	test("a new epoch takes effect only after authenticated durable installation", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const epochTwo = world.bundlePayload(snapshotObject(), { authorityEpoch: 2 });
		expect(await verifier.verifySnapshot(world.bundle(epochTwo), world.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
		const original = currentBytes(world);
		expect(await verifier.installTrustLease(world.lease({ revision: 2, epoch: 2 }))).toEqual(
			INSTALLED,
		);
		expect((await verifier.verifySnapshot(world.bundle(epochTwo), world.enforcement)).kind).toBe(
			"decision",
		);
		// An old-epoch bundle and the old lease are both refused after the newer epoch.
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
		expect(await verifier.installTrustLease(original)).toEqual(noDecision("rollback_detected"));
	});

	test("the store's own rollback and equivocation answers are reported, not overridden", async () => {
		const world = createWorld();
		const next = world.lease({ revision: 2 });
		// Store methods are captured at construction, so each case builds its verifier afterwards.
		const install = (outcome: () => Promise<never>) => {
			world.store.installLease = outcome;
			return world.verifier().installTrustLease(next);
		};
		expect(await install(async () => "rollback_detected" as never)).toEqual(
			noDecision("rollback_detected"),
		);
		expect(await install(async () => "issuer_equivocation" as never)).toEqual(
			noDecision("issuer_equivocation"),
		);
		expect(await install(async () => "state_lost" as never)).toEqual(
			noDecision("state_unavailable"),
		);
		expect(await install(async () => "maybe" as never)).toEqual(noDecision("state_unavailable"));
		expect(
			await install(async () => {
				throw new Error("disk");
			}),
		).toEqual(noDecision("state_unavailable"));
	});

	test("installation passes the exact verified bytes and the derived floor", async () => {
		const world = createWorld();
		const calls: unknown[][] = [];
		const install = world.store.installLease.bind(world.store);
		world.store.installLease = async (...args) => {
			calls.push(args);
			return install(...args);
		};
		const next = world.lease({ revision: 2, epoch: 4 });
		expect(await world.verifier().installTrustLease(next)).toEqual(INSTALLED);
		const payload = Buffer.from(
			Buffer.from(next).toString("latin1").split(".")[1] ?? "",
			"base64url",
		);
		const leaseId = (JSON.parse(payload.toString("utf8")) as { leaseId: string }).leaseId;
		expect(calls).toEqual([
			[
				NS,
				{ leaseRevision: 2, leasePayloadSha256: sha256(payload), leaseId, authorityEpoch: 4 },
				next,
			],
		]);
	});

	test("installation never bootstraps trust and fails closed on lost state", async () => {
		const world = createWorld();
		world.store.lease = undefined;
		expect(await world.verifier().installTrustLease(world.lease({ revision: 2 }))).toEqual(
			noDecision("trust_unavailable"),
		);
		expect(world.store.lease).toBeUndefined();
		const lost = createWorld();
		lost.store.lost = true;
		expect(await lost.verifier().installTrustLease(lost.lease({ revision: 2 }))).toEqual(
			noDecision("state_unavailable"),
		);
	});

	test("installation time checks", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const base = world.base;
		const future = world.lease({
			revision: 2,
			issuedAtMs: base + 5_000,
			notBeforeMs: base - 10_000,
			keyIntervals: [{ notBeforeMs: base - 10_000, expiresAtMs: base + DAY }],
		});
		expect(await verifier.installTrustLease(future)).toEqual(noDecision("not_yet_valid"));
		const notYet = world.lease({
			revision: 2,
			issuedAtMs: base + 2_000,
			notBeforeMs: base + 2_000,
			keyIntervals: [{ notBeforeMs: base + 2_000, expiresAtMs: base + DAY }],
		});
		world.clock.current = { nowMs: base + 1_500, uncertaintyMs: 500 };
		expect(await verifier.installTrustLease(notYet)).toEqual(noDecision("not_yet_valid"));
		world.clock.current = { nowMs: base + 2_500, uncertaintyMs: 500 };
		expect(await verifier.installTrustLease(notYet)).toEqual(INSTALLED);
		const expired = world.lease({
			revision: 3,
			issuedAtMs: base - 20_000,
			notBeforeMs: base - 20_000,
			expiresAtMs: base,
			keyIntervals: [{ notBeforeMs: base - 20_000, expiresAtMs: base }],
		});
		expect(await verifier.installTrustLease(expired)).toEqual(noDecision("expired"));
		// The installed lease was issued at base + 2000: a latest time below it is not qualified.
		world.clock.current = { nowMs: base + 1_000, uncertaintyMs: 500 };
		expect(await verifier.installTrustLease(world.lease({ revision: 3 }))).toEqual(
			noDecision("clock_unqualified"),
		);
		const fresh = createWorld();
		const lapsed = fresh.lease({
			revision: 2,
			issuedAtMs: fresh.base - 20_000,
			notBeforeMs: fresh.base - 20_000,
			expiresAtMs: fresh.base + 1_000,
			keyIntervals: [{ notBeforeMs: fresh.base - 20_000, expiresAtMs: fresh.base + 1_000 }],
		});
		expect(await fresh.verifier().installTrustLease(lapsed)).toEqual(noDecision("expired"));
		fresh.clock.current = undefined;
		expect(await fresh.verifier().installTrustLease(fresh.lease({ revision: 2 }))).toEqual(
			noDecision("clock_unqualified"),
		);
		expect(fresh.store.installCalls).toBe(0);
	});
});

describe("lease schema and binding are closed", () => {
	const world = createWorld();
	const base = world.leasePayload();
	const start = base.notBeforeMs as number;
	const key = (base.keys as Json[])[0] as Json;
	const triple = { ...MODEL, policyDigest: policyDigestOf(POLICY) };
	const second = generateKey("signer-2");
	const secondKey = { ...key, kid: "signer-2", publicKey: b64u(second.publicKey) };
	const manifest = (patch: Json) => ({ ...MANIFEST, ...patch });
	const cases: [string, Json][] = [
		["extra member", { ...base, extra: 1 }],
		["wrong kind", { ...base, kind: "rolebook/offline-trust-lease/v2" }],
		// A valid lowercase v4 UUID with hex letters, uppercased so the case change is real.
		[
			"uppercase lease ID",
			{ ...base, leaseId: "3f2a9c1e-7b4d-4e8f-a6c5-d0e1f2a3b4c5".toUpperCase() },
		],
		["bad issuer", { ...base, issuer: "-bad" }],
		["revision zero", { ...base, leaseRevision: 0 }],
		["fractional epoch", { ...base, authorityEpoch: 1.5 }],
		["notBefore after issuedAt", { ...base, notBeforeMs: start + 1 }],
		["issuedAt at expiry", { ...base, issuedAtMs: start + 6 * DAY }],
		["lifetime over seven days", { ...base, expiresAtMs: start + 7 * DAY + 1 }],
		["no keys", { ...base, keys: [] }],
		[
			"33 keys",
			{ ...base, keys: Array.from({ length: 33 }, (_, i) => ({ ...key, kid: `k${i}` })) },
		],
		["duplicate kid", { ...base, keys: [key, { ...secondKey, kid: key.kid }] }],
		["duplicate public key", { ...base, keys: [key, { ...key, kid: "signer-2" }] }],
		["short public key", { ...base, keys: [{ ...key, publicKey: b64u(new Uint8Array(31)) }] }],
		["padded public key", { ...base, keys: [{ ...key, publicKey: `${key.publicKey}=` }] }],
		["numeric public key", { ...base, keys: [{ ...key, publicKey: 1 }] }],
		["empty key interval", { ...base, keys: [{ ...key, expiresAtMs: key.notBeforeMs }] }],
		["key before lease", { ...base, keys: [{ ...key, notBeforeMs: start - 1 }] }],
		["key after lease", { ...base, keys: [{ ...key, expiresAtMs: start + 6 * DAY + 1 }] }],
		["key extra member", { ...base, keys: [{ ...key, alg: "EdDSA" }] }],
		["no policies", { ...base, allowedPolicies: [] }],
		["duplicate policy", { ...base, allowedPolicies: [triple, triple] }],
		["bad digest", { ...base, allowedPolicies: [{ ...triple, policyDigest: "A".repeat(64) }] }],
		[
			"257 policies",
			{
				...base,
				allowedPolicies: Array.from({ length: 257 }, (_, i) => ({ ...triple, modelId: `m${i}` })),
			},
		],
		["manifest extra", { ...base, providerManifest: manifest({ digest: "x" }) }],
		["manifest age zero", { ...base, providerManifest: manifest({ maxFactAgeMs: 0 }) }],
		["manifest age over a day", { ...base, providerManifest: manifest({ maxFactAgeMs: DAY + 1 }) }],
		["manifest bad id", { ...base, providerManifest: manifest({ id: "" }) }],
		[
			"unknown class",
			{
				...base,
				providerManifest: manifest({
					optional: [{ class: "relationships", paths: ["$present"] }],
				}),
			},
		],
		[
			"fact path on a structural class",
			{
				...base,
				providerManifest: manifest({ optional: [{ class: "principals", paths: ["subject.id"] }] }),
			},
		],
		[
			"fact path under the wrong root",
			{
				...base,
				providerManifest: manifest({ optional: [{ class: "context", paths: ["subject.id"] }] }),
			},
		],
		[
			"unsafe fact segment",
			{
				...base,
				providerManifest: manifest({
					optional: [{ class: "context", paths: ["context.__proto__"] }],
				}),
			},
		],
		[
			"bare fact root",
			{
				...base,
				providerManifest: manifest({ optional: [{ class: "context", paths: ["context"] }] }),
			},
		],
		[
			"too deep fact path",
			{
				...base,
				providerManifest: manifest({
					optional: [{ class: "context", paths: [`context${".a".repeat(17)}`] }],
				}),
			},
		],
		[
			"overlong fact path",
			{
				...base,
				providerManifest: manifest({
					optional: [
						{ class: "context", paths: [`context.${"a".repeat(120)}${".a".repeat(200)}`] },
					],
				}),
			},
		],
		[
			"empty paths",
			{ ...base, providerManifest: manifest({ optional: [{ class: "context", paths: [] }] }) },
		],
		[
			"duplicate path",
			{
				...base,
				providerManifest: manifest({
					optional: [{ class: "context", paths: ["$present", "$present"] }],
				}),
			},
		],
		[
			"duplicate pair across entries",
			{
				...base,
				providerManifest: manifest({
					optional: [
						{ class: "context", paths: ["$present"] },
						{ class: "context", paths: ["$present"] },
					],
				}),
			},
		],
		[
			"required and optional overlap",
			{
				...base,
				providerManifest: manifest({ optional: [{ class: "subject", paths: ["$present"] }] }),
			},
		],
		[
			"structural presence not required",
			{
				...base,
				providerManifest: manifest({
					required: MANIFEST.required.filter((entry) => entry.class !== "ancestors"),
				}),
			},
		],
		[
			"too many entries",
			{
				...base,
				providerManifest: manifest({
					optional: Array.from({ length: 257 }, (_, i) => ({
						class: "context",
						paths: [`context.f${i}`],
					})),
				}),
			},
		],
		[
			"entry extra member",
			{
				...base,
				providerManifest: manifest({
					optional: [{ class: "context", paths: ["$present"], note: 1 }],
				}),
			},
		],
		[
			"paths not an array",
			{
				...base,
				providerManifest: manifest({ optional: [{ class: "context", paths: "$present" }] }),
			},
		],
		["required not an array", { ...base, providerManifest: manifest({ required: {} }) }],
	];

	test.each(cases)("%s is malformed and never stored", async (_name, payload) => {
		const fresh = createWorld();
		const verifier = fresh.verifier();
		expect(await verifier.installTrustLease(fresh.signLease(payload))).toEqual(
			noDecision("malformed_bundle"),
		);
		expect(fresh.store.installCalls).toBe(0);
	});

	test("namespace mismatches and root-key reuse in the lease", async () => {
		const fresh = createWorld();
		const verifier = fresh.verifier();
		const payload = fresh.leasePayload({ revision: 2 });
		const install = (patch: Json) =>
			verifier.installTrustLease(fresh.signLease({ ...payload, ...patch }));
		expect(await install({ issuer: "issuer.other" })).toEqual(noDecision("trust_unavailable"));
		expect(await install({ audience: "verifier-2" })).toEqual(noDecision("audience_mismatch"));
		expect(await install({ authorityScope: "tenant-2/app" })).toEqual(noDecision("scope_mismatch"));
		const keyEntry = (payload.keys as Json[])[0] as Json;
		expect(await install({ keys: [{ ...keyEntry, kid: fresh.root.kid }] })).toEqual(
			noDecision("trust_unavailable"),
		);
		expect(
			await install({ keys: [{ ...keyEntry, publicKey: b64u(fresh.root.publicKey) }] }),
		).toEqual(noDecision("trust_unavailable"));
		expect(await verifier.installTrustLease(new Uint8Array([0x2e]))).toEqual(
			noDecision("malformed_bundle"),
		);
		expect(await verifier.installTrustLease("lease" as never)).toEqual(
			noDecision("malformed_bundle"),
		);
		expect(fresh.store.installCalls).toBe(0);
	});
});

describe("the installed lease is re-verified on every read", () => {
	async function verifyWith(mutate: (world: ReturnType<typeof createWorld>) => void) {
		const world = createWorld();
		mutate(world);
		return world.verifier().verifySnapshot(world.bundle(), world.enforcement);
	}

	test("integrity, signature, floor and namespace failures of stored lease bytes", async () => {
		expect(
			await verifyWith((world) => {
				const lease = world.store.lease;
				if (lease) lease.digest = sha256("other");
			}),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifyWith((world) => {
				const forged = world.signLease(world.leasePayload(), world.signer);
				world.store.provision(forged);
			}),
		).toEqual(refused("signature_invalid"));
		expect(
			await verifyWith((world) => {
				const garbage = new TextEncoder().encode("not-a-lease");
				world.store.lease = {
					bytes: garbage,
					digest: sha256(garbage),
					floor: world.store.lease?.floor as never,
				};
			}),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifyWith((world) => {
				world.store.provision(world.signLease(world.leasePayload(), world.root, "other-kid"));
			}),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifyWith((world) => {
				world.store.provision(world.signLease({ ...world.leasePayload(), keys: [] }));
			}),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifyWith((world) => {
				world.store.provision(world.signLease({ ...world.leasePayload(), audience: "verifier-2" }));
			}),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifyWith((world) => {
				world.store.provision(
					world.signLease({ ...world.leasePayload(), authorityScope: "tenant-2/app" }),
				);
			}),
		).toEqual(refused("trust_unavailable"));
		for (const patch of [
			{ leaseRevision: 2 },
			{ authorityEpoch: 2 },
			{ leaseId: nextUuid() },
			{ leasePayloadSha256: sha256("x") },
		])
			expect(
				await verifyWith((world) => {
					const lease = world.store.lease;
					if (lease) lease.floor = { ...lease.floor, ...patch };
				}),
			).toEqual(refused("trust_unavailable"));
	});

	test("malformed or throwing store reads are state_unavailable", async () => {
		const overrides: ((world: ReturnType<typeof createWorld>) => unknown)[] = [
			() => ({}),
			() => "unknown",
			() => null,
			(world) => ({
				leaseJws: "x",
				leaseDigest: world.store.lease?.digest,
				floor: world.store.lease?.floor,
			}),
			(world) => ({
				leaseJws: world.store.lease?.bytes,
				leaseDigest: "X",
				floor: world.store.lease?.floor,
			}),
			(world) => ({
				leaseJws: world.store.lease?.bytes,
				leaseDigest: world.store.lease?.digest,
				floor: {},
			}),
			(world) => ({
				leaseJws: world.store.lease?.bytes,
				leaseDigest: world.store.lease?.digest,
				floor: world.store.lease?.floor,
				slot: { highestEpoch: 1 },
			}),
			(world) => ({
				leaseJws: world.store.lease?.bytes,
				leaseDigest: world.store.lease?.digest,
				floor: world.store.lease?.floor,
				extra: true,
			}),
			(world) => {
				const state = { leaseDigest: world.store.lease?.digest, floor: world.store.lease?.floor };
				Object.defineProperty(state, "leaseJws", {
					get: () => world.store.lease?.bytes,
					enumerable: true,
				});
				return state;
			},
			() => {
				throw new Error("io");
			},
		];
		for (const override of overrides) {
			const result = await verifyWith((world) => {
				world.store.readOverride = () => override(world);
			});
			expect(result).toEqual(refused("state_unavailable"));
		}
		// A slot returned for the lease-only first read is malformed.
		const result = await verifyWith((world) => {
			world.store.readOverride = (_slot, snapshotKey) => ({
				leaseJws: world.store.lease?.bytes,
				leaseDigest: world.store.lease?.digest,
				floor: world.store.lease?.floor,
				slot:
					snapshotKey === undefined
						? {
								highestEpoch: 1,
								highestSequence: 1,
								bundleId: nextUuid(),
								payloadSha256: sha256("p"),
								leaseId: nextUuid(),
								leaseRevision: 1,
								updatedAtMs: 0,
							}
						: undefined,
			});
		});
		expect(result).toEqual(refused("state_unavailable"));
	});
});
