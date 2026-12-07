import { describe, expect, test } from "bun:test";
import {
	createOfflineIssuer,
	type IssuerConfig,
	type IssueResult,
	type OfflineFailure,
} from "../src/index.js";
import { generateKey, nodeEd25519, signBytes } from "./support/ed25519.js";
import {
	ascii,
	createWorld,
	DAY,
	type Json,
	MANIFEST,
	manifestDigestOf,
	MODEL,
	NS,
	POLICY,
	policyDigestOf,
	snapshotBytes,
	snapshotKeyOf,
	snapshotObject,
	type World,
} from "./support/world.js";

function refused(reason: OfflineFailure): IssueResult {
	return { kind: "no_decision", reason };
}

function issued(result: IssueResult): Uint8Array {
	expect(result.kind).toBe("issued");
	if (result.kind !== "issued") throw new Error(`expected issued, got ${result.reason}`);
	return result.bytes;
}

function decode(bytes: Uint8Array) {
	const [header = "", payload = "", signature = ""] = Buffer.from(bytes)
		.toString("latin1")
		.split(".");
	return {
		header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as Json,
		payloadBytes: Buffer.from(payload, "base64url"),
		payload: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Json,
		signingInput: ascii(`${header}.${payload}`),
		signature: Buffer.from(signature, "base64url"),
	};
}

function issuerWith(world: World, patch: Partial<Record<keyof IssuerConfig, unknown>>) {
	return createOfflineIssuer({
		root: world.rootRecord,
		clock: world.clock,
		state: world.store,
		crypto: {
			verify: nodeEd25519.verify,
			sign: async (message: Uint8Array) => signBytes(world.signer, message),
		},
		randomBytes: (length: number) => new Uint8Array(length).fill(7),
		signingKid: world.signer.kid,
		...MODEL,
		sequenceAllocator: world.allocator,
		...patch,
	} as IssuerConfig);
}

describe("issuer output, verified independently", () => {
	test("issued bundles carry exact derived fields, raw snapshot bytes and a real signature", async () => {
		const world = createWorld();
		const raw = JSON.stringify(snapshotObject()).replace('"tenant":"t1"', '"tenant":"t1","n":1.50');
		const bytes = issued(await world.issuer().issue(ascii(raw), world.metadata));
		const { header, payload, payloadBytes, signingInput, signature } = decode(bytes);
		expect(header).toEqual({
			alg: "EdDSA",
			kid: world.signer.kid,
			typ: "rolebook/offline-snapshot+jws",
			v: 1,
		});
		expect(await nodeEd25519.verify(world.signer.publicKey, signingInput, signature)).toBe(true);
		// The caller's snapshot bytes, including the token 1.50, are embedded unchanged.
		expect(payloadBytes.toString("utf8").endsWith(`"snapshot":${raw}}`)).toBe(true);
		expect(payload).toEqual({
			kind: "rolebook/offline-snapshot/v1",
			bundleId: expect.stringMatching(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			),
			...NS,
			issuedAtMs: world.base,
			notBeforeMs: world.base,
			expiresAtMs: world.base + 3_600_000,
			authorityEpoch: 1,
			snapshotKey: snapshotKeyOf("user", "u1", "document", "d1", "document:read"),
			sequence: 1,
			semanticProfile: "rolebook/core-v4",
			scalarProfile: "rolebook/scalars-p1/v1",
			...MODEL,
			policyDigest: policyDigestOf(POLICY),
			observedAtMs: world.base,
			maxFactAgeMs: 600_000,
			providerManifestId: MANIFEST.id,
			providerManifestDigest: manifestDigestOf(MANIFEST),
			snapshot: JSON.parse(raw),
		});
		const verified = await world.verifier().verifySnapshot(bytes, world.enforcement);
		expect(verified).toEqual(
			expect.objectContaining({ kind: "decision", code: "ALLOWED", bundleId: payload.bundleId }),
		);
	});

	test("every Core outcome round-trips and sequences advance per snapshot key", async () => {
		const world = createWorld();
		const issuer = world.issuer();
		const verifier = world.verifier();
		for (const [permission, code] of [
			["document:read", "ALLOWED"],
			["document:share", "NOT_GRANTED"],
			["document:delete", "EXPLICIT_DENY"],
		] as const) {
			for (const sequence of [1, 2]) {
				const bytes = issued(
					await issuer.issue(snapshotBytes(snapshotObject(permission)), world.metadata),
				);
				expect(decode(bytes).payload.sequence).toBe(sequence);
				expect(await verifier.verifySnapshot(bytes, world.enforcement)).toEqual(
					expect.objectContaining({ kind: "decision", code }),
				);
			}
		}
	});

	test("a field-scoped snapshot derives the field into its key", async () => {
		const world = createWorld();
		const snapshot = {
			...snapshotObject("document:update"),
			request: { permission: "document:update", field: "title" },
		};
		const bytes = issued(await world.issuer().issue(snapshotBytes(snapshot), world.metadata));
		expect(decode(bytes).payload.snapshotKey).toBe(
			snapshotKeyOf("user", "u1", "document", "d1", "document:update", "title"),
		);
	});

	test("valid optional values with no manifest entry are issued and verified", async () => {
		// Spec §4: additional valid optional fact values are not rejected merely because the
		// manifest does not enumerate them; only required entries mandate presence.
		const world = createWorld();
		const manifest = {
			id: "manifest-required-only",
			maxFactAgeMs: 3_600_000,
			required: MANIFEST.required,
			optional: [],
		};
		world.store.provision(world.lease({ manifest, revision: 2 }));
		const snapshot = snapshotObject();
		const carried = { ...snapshot, binding: { ...(snapshot.binding as Json), principals: [] } };
		const bytes = issued(await world.issuer().issue(snapshotBytes(carried), world.metadata));
		expect(decode(bytes).payload).toEqual(
			expect.objectContaining({
				providerManifestId: manifest.id,
				providerManifestDigest: manifestDigestOf(manifest),
			}),
		);
		expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
			expect.objectContaining({ kind: "decision", code: "ALLOWED" }),
		);
	});
});

describe("issuer refusals happen before sequence allocation", () => {
	test("metadata is closed, typed and namespace-pinned", async () => {
		const world = createWorld();
		const issuer = world.issuer();
		const bytes = snapshotBytes();
		const cases: [unknown, OfflineFailure][] = [
			[{ ...world.metadata, extra: 1 }, "malformed_bundle"],
			[{ ...world.metadata, semanticProfile: "rolebook/core-v4" }, "malformed_bundle"],
			[{ ...world.metadata, issuedAtMs: -0 }, "malformed_bundle"],
			[{ ...world.metadata, issuer: "" }, "malformed_bundle"],
			[{ ...world.metadata, maxFactAgeMs: 0 }, "malformed_bundle"],
			[{ ...world.metadata, expiresAtMs: world.base + DAY + 1 }, "malformed_bundle"],
			[null, "malformed_bundle"],
			[{ ...world.metadata, issuer: "issuer.other" }, "trust_unavailable"],
			[{ ...world.metadata, audience: "verifier-2" }, "audience_mismatch"],
			[{ ...world.metadata, authorityScope: "tenant-2/app" }, "scope_mismatch"],
		];
		for (const [metadata, reason] of cases)
			expect(await issuer.issue(bytes, metadata as never)).toEqual(refused(reason));
		expect(world.allocator.calls).toBe(0);
	});

	test("raw snapshot bytes must be a P1 object with the closed snapshot shape", async () => {
		const world = createWorld();
		const issuer = world.issuer();
		for (const input of [
			"text",
			ascii('{"policy":1'),
			ascii("[]"),
			new Uint8Array([0xef, 0xbb, 0xbf, ...snapshotBytes()]),
			ascii(JSON.stringify(snapshotObject()).replace('"t1"', "9007199254740993")),
			snapshotBytes({ ...snapshotObject(), semanticProfile: "x" }),
		])
			expect(await issuer.issue(input as never, world.metadata)).toEqual(
				refused("malformed_bundle"),
			);
		expect(world.allocator.calls).toBe(0);
	});

	test("invalid Core binding, policy and closure refuse with no allocation", async () => {
		const world = createWorld();
		const issuer = world.issuer();
		const snapshot = snapshotObject();
		const binding = snapshot.binding as Json;
		const resource = snapshot.resource as Json;
		const { ancestors: _ancestors, ...noAncestors } = resource;
		const cases: [Json, OfflineFailure][] = [
			[
				{
					...snapshot,
					binding: {
						...binding,
						assignments: [{ subject: { type: "user", id: "u1" }, role: "ghost", scope: {} }],
					},
				},
				"incomplete_snapshot",
			],
			[{ ...snapshot, resource: noAncestors }, "incomplete_snapshot"],
			[
				{ ...snapshot, policy: { ...POLICY, roles: { editor: { scope: "nowhere", rules: [] } } } },
				"policy_rejected",
			],
			[
				{
					...snapshot,
					policy: {
						...POLICY,
						roles: {
							editor: { ...POLICY.roles.editor, rules: POLICY.roles.editor.rules.slice(1) },
						},
					},
				},
				"policy_rejected",
			],
		];
		for (const [variant, reason] of cases)
			expect(await issuer.issue(snapshotBytes(variant), world.metadata)).toEqual(refused(reason));
		expect(
			await issuer.issue(snapshotBytes(), {
				...world.metadata,
				maxFactAgeMs: MANIFEST.maxFactAgeMs + 1,
			}),
		).toEqual(refused("incomplete_snapshot"));
		expect(world.allocator.calls).toBe(0);
	});

	test("model identity comes from configuration, not from the snapshot or metadata", async () => {
		const world = createWorld();
		expect(
			await issuerWith(world, { modelId: "model-b" }).issue(snapshotBytes(), world.metadata),
		).toEqual(refused("policy_rejected"));
		expect(
			await issuerWith(world, { policyGeneration: "gen-2" }).issue(snapshotBytes(), world.metadata),
		).toEqual(refused("policy_rejected"));
		expect(world.allocator.calls).toBe(0);
	});

	test("lease, key and time checks", async () => {
		const world = createWorld();
		const other = generateKey("signer-9");
		expect(await world.issuer(other).issue(snapshotBytes(), world.metadata)).toEqual(
			refused("trust_unavailable"),
		);
		expect(
			await world
				.issuer()
				.issue(snapshotBytes(), { ...world.metadata, expiresAtMs: world.base + 6 * DAY }),
		).toEqual(refused("malformed_bundle"));
		const tight = createWorld();
		tight.store.provision(
			tight.lease({
				expiresAtMs: tight.base + 1_800_000,
				keyIntervals: [{ notBeforeMs: tight.base - 10_000, expiresAtMs: tight.base + 1_800_000 }],
			}),
		);
		expect(await tight.issuer().issue(snapshotBytes(), tight.metadata)).toEqual(
			refused("trust_unavailable"),
		);
		world.clock.current = undefined;
		expect(await world.issuer().issue(snapshotBytes(), world.metadata)).toEqual(
			refused("clock_unqualified"),
		);
		world.clock.current = { nowMs: world.base + 600_000, uncertaintyMs: 0 };
		expect(await world.issuer().issue(snapshotBytes(), world.metadata)).toEqual(
			refused("incomplete_snapshot"),
		);
		world.store.lease = undefined;
		expect(await world.issuer().issue(snapshotBytes(), world.metadata)).toEqual(
			refused("trust_unavailable"),
		);
		expect(world.allocator.calls).toBe(0);
	});

	test("a payload that could not be admitted refuses before allocation", async () => {
		const world = createWorld();
		const raw = JSON.stringify(snapshotObject());
		const padded = raw + " ".repeat(1_048_576 - 700 - raw.length);
		expect(await world.issuer().issue(ascii(padded), world.metadata)).toEqual(
			refused("malformed_bundle"),
		);
		expect(world.allocator.calls).toBe(0);
	});
});

describe("issuer observation ordering (revision 3 regression)", () => {
	test("old grant read at T0 cannot be issued after a deny captured at T2", async () => {
		const world = createWorld();
		const issuer = world.issuer();
		const grant = snapshotObject("document:read");
		const binding = grant.binding as Json;
		const deny = { ...grant, binding: { ...binding, assignments: [] } };
		const at = (observedAtMs: number) => ({
			...world.metadata,
			observedAtMs,
			issuedAtMs: world.base + 2,
		});
		expect((await issuer.issue(snapshotBytes(grant), at(world.base))).kind).toBe("issued");
		const denied = issued(await issuer.issue(snapshotBytes(deny), at(world.base + 2)));
		expect(await issuer.issue(snapshotBytes(grant), at(world.base))).toEqual(
			refused("incomplete_snapshot"),
		);
		// A same-timestamp differing pair also refuses; identical content may reissue.
		expect(await issuer.issue(snapshotBytes(grant), at(world.base + 2))).toEqual(
			refused("incomplete_snapshot"),
		);
		const again = issued(await issuer.issue(snapshotBytes(deny), at(world.base + 2)));
		expect(decode(again).payload.sequence).toBe(3);
		expect(await world.verifier().verifySnapshot(denied, world.enforcement)).toEqual(
			expect.objectContaining({ kind: "decision", code: "NOT_GRANTED" }),
		);
	});

	test("allocator outcomes and faults map closed", async () => {
		const world = createWorld();
		const cases: [unknown, OfflineFailure][] = [
			[{ kind: "no_decision", reason: "trust_changed" }, "trust_changed"],
			[{ kind: "no_decision", reason: "state_unavailable" }, "state_unavailable"],
			[{ kind: "no_decision", reason: "incomplete_snapshot" }, "incomplete_snapshot"],
			[{ kind: "no_decision", reason: "expired" }, "state_unavailable"],
			[{ kind: "reserved", authorityEpoch: 2, sequence: 1 }, "trust_changed"],
			[{ kind: "reserved", authorityEpoch: 1, sequence: 0 }, "state_unavailable"],
			[{ kind: "reserved", authorityEpoch: 1 }, "state_unavailable"],
			["reserved", "state_unavailable"],
		];
		for (const [override, reason] of cases) {
			world.allocator.override = override as never;
			expect(await world.issuer().issue(snapshotBytes(), world.metadata)).toEqual(refused(reason));
		}
		world.allocator.override = undefined;
		const throwing = issuerWith(world, {
			sequenceAllocator: {
				reserve: async () => {
					throw new Error("db");
				},
			},
		});
		expect(await throwing.issue(snapshotBytes(), world.metadata)).toEqual(
			refused("state_unavailable"),
		);
	});
});

describe("issuer signing and emission", () => {
	test("signer, verifier and CSPRNG faults are internal_fault with nothing emitted", async () => {
		const world = createWorld();
		const bad: [Partial<Record<keyof IssuerConfig, unknown>>, OfflineFailure][] = [
			[
				{ crypto: { verify: nodeEd25519.verify, sign: async () => new Uint8Array(63) } },
				"internal_fault",
			],
			[{ crypto: { verify: nodeEd25519.verify, sign: async () => "sig" } }, "internal_fault"],
			[
				{
					crypto: {
						verify: nodeEd25519.verify,
						sign: async () => {
							throw new Error("hsm");
						},
					},
				},
				"internal_fault",
			],
			[
				{
					crypto: {
						verify: nodeEd25519.verify,
						sign: async (message: Uint8Array) => signBytes(generateKey("x"), message),
					},
				},
				"internal_fault",
			],
			[
				{
					crypto: {
						verify: async () => 1,
						sign: async (message: Uint8Array) => signBytes(world.signer, message),
					},
				},
				"internal_fault",
			],
			[{ randomBytes: () => new Uint8Array(15) }, "internal_fault"],
			[
				{
					randomBytes: () => {
						throw new Error("entropy");
					},
				},
				"internal_fault",
			],
		];
		for (const [patch, reason] of bad)
			expect(await issuerWith(world, patch).issue(snapshotBytes(), world.metadata)).toEqual(
				refused(reason),
			);
	});

	test("the random UUID is version 4 from the CSPRNG bytes", async () => {
		const world = createWorld();
		const bytes = issued(await issuerWith(world, {}).issue(snapshotBytes(), world.metadata));
		expect(decode(bytes).payload.bundleId).toBe("07070707-0707-4707-8707-070707070707");
	});

	test("a lease retired or time expiring during signing refuses emission", async () => {
		const world = createWorld();
		world.store.beforeRead = (count) => {
			if (count === 2) world.store.provision(world.lease({ revision: 2 }));
		};
		expect(await world.issuer().issue(snapshotBytes(), world.metadata)).toEqual(
			refused("trust_changed"),
		);
		const late = createWorld();
		late.clock.queue = [
			{ nowMs: late.base + 1_000, uncertaintyMs: 0 },
			{ nowMs: late.base + 3_600_000, uncertaintyMs: 0 },
		];
		const metadata = { ...late.metadata, maxFactAgeMs: 3_600_000 };
		expect(await late.issuer().issue(snapshotBytes(), metadata)).toEqual(refused("expired"));
		expect(late.allocator.calls).toBe(1);
	});

	test("a throwing trusted-state read is state_unavailable, never an emission", async () => {
		const world = createWorld();
		const issuer = issuerWith(world, {
			state: {
				read: async () => {
					throw new Error("network");
				},
			},
		});
		expect(await issuer.issue(snapshotBytes(), world.metadata)).toEqual(
			refused("state_unavailable"),
		);
	});
});
