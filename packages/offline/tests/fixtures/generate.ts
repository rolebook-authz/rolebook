/*
 * TEST-ONLY deterministic generator for the committed exact-byte fixtures in ./offline-v1/.
 *
 * Invocation (from the repository root, after `bun run build` so Core's dist exists):
 *
 *     (cd packages/offline && bun tests/fixtures/generate.ts)
 *
 * The generator is NOT run by the test suite. Tests only READ the stored bytes in ./offline-v1/
 * and compare against ./offline-v1/expected.json; nothing expected is recomputed from the
 * implementation at test time. Re-running the generator must reproduce byte-identical files:
 * Ed25519 is deterministic, every key comes from a published RFC 8032 test seed (never a secret),
 * and every ID, time and random byte below is a fixed constant.
 *
 * Independence: the lease and the three verifier bundles are built only by the test builders in
 * ../support (Buffer base64url, node:crypto Ed25519, the spec's snapshot-key byte layout, and
 * Core's canonical writers for digests). Expected outcomes are hand-authored here, not obtained
 * from the verifier. The one issuer fixture (issued.wire) is produced by the package issuer; its
 * expected payload bytes (issued-expected-payload.json) are built independently here, and the
 * reader test compares the two.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOfflineIssuer } from "../../src/index.js";
import { keyFromSeed, nodeEd25519, signBytes } from "../support/ed25519.js";
import {
	SimulatedAllocator,
	SimulatedClock,
	SimulatedStore,
	sha256,
} from "../support/simulated.js";
import {
	b64u,
	bundleHeader,
	compactJws,
	DAY,
	leaseHeader,
	MANIFEST,
	MODEL,
	manifestDigestOf,
	NS,
	POLICY,
	policyDigestOf,
	snapshotKeyOf,
	snapshotObject,
	T0,
} from "../support/world.js";

// RFC 8032 section 7.1 TEST 1 (root) and TEST 2 (bundle signer) published seeds.
const ROOT_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const SIGNER_SEED = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";

const OUT = join(import.meta.dir, "offline-v1");
const root = keyFromSeed("fixture-root-1", ROOT_SEED);
const signer = keyFromSeed("fixture-signer-1", SIGNER_SEED);
const ROOT_ID = "fixture-root";
const LEASE_START = T0 - 10_000;
const CLOCK = { nowMs: T0 + 1_000, uncertaintyMs: 0 };

const leasePayloadText = JSON.stringify({
	kind: "rolebook/offline-trust-lease/v1",
	leaseId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
	...NS,
	issuedAtMs: LEASE_START,
	notBeforeMs: LEASE_START,
	expiresAtMs: LEASE_START + 6 * DAY,
	leaseRevision: 1,
	authorityEpoch: 1,
	providerManifest: MANIFEST,
	allowedPolicies: [{ ...MODEL, policyDigest: policyDigestOf(POLICY) }],
	keys: [
		{
			kid: signer.kid,
			publicKey: b64u(signer.publicKey),
			notBeforeMs: LEASE_START,
			expiresAtMs: LEASE_START + 5 * DAY,
		},
	],
});
const lease = compactJws(leaseHeader(root.kid), leasePayloadText, root);

function bundleText(bundleId: string, permission: string): string {
	return JSON.stringify({
		kind: "rolebook/offline-snapshot/v1",
		bundleId,
		...NS,
		issuedAtMs: T0,
		notBeforeMs: T0,
		expiresAtMs: T0 + 3_600_000,
		authorityEpoch: 1,
		snapshotKey: snapshotKeyOf("user", "u1", "document", "d1", permission),
		sequence: 1,
		semanticProfile: "rolebook/core-v4",
		scalarProfile: "rolebook/scalars-p1/v1",
		...MODEL,
		policyDigest: policyDigestOf(POLICY),
		observedAtMs: T0,
		maxFactAgeMs: 600_000,
		providerManifestId: MANIFEST.id,
		providerManifestDigest: manifestDigestOf(MANIFEST),
		snapshot: snapshotObject(permission),
	});
}

const independent = [
	{
		file: "bundle-allowed.wire",
		bundleId: "7d2f8a10-3c4b-4e5f-9a6b-1c2d3e4f5a6b",
		permission: "document:read",
		code: "ALLOWED",
	},
	{
		file: "bundle-not-granted.wire",
		bundleId: "8e3a9b21-4d5c-4f60-ab7c-2d3e4f5a6b7c",
		permission: "document:share",
		code: "NOT_GRANTED",
	},
	{
		file: "bundle-explicit-deny.wire",
		bundleId: "9f4bac32-5e6d-4071-bc8d-3e4f5a6b7c8d",
		permission: "document:delete",
		code: "EXPLICIT_DENY",
	},
] as const;

/** The allowed bundle's signature over its own input, with one payload byte changed afterwards. */
function tampered(): Uint8Array {
	const original = bundleText(independent[0].bundleId, independent[0].permission);
	const signed = Buffer.from(compactJws(bundleHeader(signer.kid), original, signer)).toString(
		"latin1",
	);
	const [header = "", , signature = ""] = signed.split(".");
	const changed = original.replace('"sequence":1,', '"sequence":2,');
	return new Uint8Array(Buffer.from(`${header}.${b64u(changed)}.${signature}`, "latin1"));
}

const ISSUER_SNAPSHOT = new Uint8Array(
	Buffer.from(
		JSON.stringify(snapshotObject("document:read")).replace('"t1"', '"t1","n":1.50'),
		"utf8",
	),
);
const ISSUER_RANDOM = Array.from({ length: 16 }, (_, index) => index);
// randomUuid sets the v4 version and variant bits: byte 6 0x06 -> 0x46, byte 8 0x08 -> 0x88.
const ISSUED_BUNDLE_ID = "00010203-0405-4607-8809-0a0b0c0d0e0f";
const ISSUER_METADATA = {
	...NS,
	issuedAtMs: T0,
	notBeforeMs: T0,
	expiresAtMs: T0 + 3_600_000,
	observedAtMs: T0,
	maxFactAgeMs: 600_000,
};

/** The issuer payload bytes the spec requires, built without the package. */
function issuedExpectedPayload(): string {
	const envelope = JSON.stringify({
		kind: "rolebook/offline-snapshot/v1",
		bundleId: ISSUED_BUNDLE_ID,
		...NS,
		issuedAtMs: T0,
		notBeforeMs: T0,
		expiresAtMs: T0 + 3_600_000,
		authorityEpoch: 1,
		snapshotKey: snapshotKeyOf("user", "u1", "document", "d1", "document:read"),
		sequence: 1,
		semanticProfile: "rolebook/core-v4",
		scalarProfile: "rolebook/scalars-p1/v1",
		...MODEL,
		policyDigest: policyDigestOf(POLICY),
		observedAtMs: T0,
		maxFactAgeMs: 600_000,
		providerManifestId: MANIFEST.id,
		providerManifestDigest: manifestDigestOf(MANIFEST),
	});
	return `${envelope.slice(0, -1)},"snapshot":${Buffer.from(ISSUER_SNAPSHOT).toString("utf8")}}`;
}

async function issue(): Promise<Uint8Array> {
	const store = new SimulatedStore();
	store.provision(lease);
	const issuer = createOfflineIssuer({
		root: {
			rootId: ROOT_ID,
			kid: root.kid,
			publicKey: root.publicKey,
			...NS,
		},
		clock: new SimulatedClock(CLOCK),
		state: store,
		crypto: {
			verify: nodeEd25519.verify,
			sign: async (message: Uint8Array) => signBytes(signer, message),
		},
		randomBytes: (length: number) => new Uint8Array(ISSUER_RANDOM.slice(0, length)),
		signingKid: signer.kid,
		...MODEL,
		sequenceAllocator: new SimulatedAllocator(),
	});
	const result = await issuer.issue(ISSUER_SNAPSHOT, ISSUER_METADATA);
	if (result.kind !== "issued") throw new Error(`issuer refused: ${result.reason}`);
	return result.bytes;
}

function payloadSha256(compact: Uint8Array): string {
	const segment = Buffer.from(compact).toString("latin1").split(".")[1] ?? "";
	return sha256(Buffer.from(segment, "base64url"));
}

async function main(): Promise<void> {
	mkdirSync(OUT, { recursive: true });
	const files: Record<string, Uint8Array> = {
		"lease.wire": lease,
		"bundle-tampered.wire": tampered(),
		"issuer-snapshot.json": ISSUER_SNAPSHOT,
		"issued-expected-payload.json": new Uint8Array(Buffer.from(issuedExpectedPayload(), "utf8")),
		"issued.wire": await issue(),
	};
	for (const entry of independent)
		files[entry.file] = compactJws(
			bundleHeader(signer.kid),
			bundleText(entry.bundleId, entry.permission),
			signer,
		);
	const policyDigest = policyDigestOf(POLICY);
	const expected = {
		fixtureFormat: 1,
		note: "Generated by tests/fixtures/generate.ts. Outcomes are hand-authored; hashes are SHA-256 of the stored bytes.",
		root: {
			rootId: ROOT_ID,
			kid: root.kid,
			publicKeyHex: Buffer.from(root.publicKey).toString("hex"),
			...NS,
		},
		signer: { kid: signer.kid, publicKeyHex: Buffer.from(signer.publicKey).toString("hex") },
		clock: CLOCK,
		files: Object.fromEntries(
			Object.entries(files).map(([name, bytes]) => [
				name,
				name.endsWith(".wire")
					? { sha256: sha256(bytes), payloadSha256: payloadSha256(bytes) }
					: { sha256: sha256(bytes) },
			]),
		),
		lease: {
			file: "lease.wire",
			leaseId: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
			reinstall: "unchanged",
		},
		cases: [
			{
				file: "bundle-tampered.wire",
				expect: { kind: "no_decision", mode: "enforcement", reason: "signature_invalid" },
			},
			...independent.map((entry) => ({
				file: entry.file,
				expect: {
					kind: "decision",
					mode: "enforcement",
					allowed: entry.code === "ALLOWED",
					code: entry.code,
					policyDigest,
					bundleId: entry.bundleId,
				},
			})),
		],
		issued: {
			file: "issued.wire",
			snapshotFile: "issuer-snapshot.json",
			expectedPayloadFile: "issued-expected-payload.json",
			randomBytesHex: Buffer.from(ISSUER_RANDOM).toString("hex"),
			metadata: ISSUER_METADATA,
			expect: {
				kind: "decision",
				mode: "enforcement",
				allowed: true,
				code: "ALLOWED",
				policyDigest,
				bundleId: ISSUED_BUNDLE_ID,
			},
		},
	};
	for (const [name, bytes] of Object.entries(files)) writeFileSync(join(OUT, name), bytes);
	writeFileSync(join(OUT, "expected.json"), `${JSON.stringify(expected, null, "\t")}\n`);
}

await main();
