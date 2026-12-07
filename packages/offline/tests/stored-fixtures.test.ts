import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	createOfflineIssuer,
	createOfflineVerifier,
	type IssuerMetadata,
	type OfflineResult,
	type VerifyOptions,
} from "../src/index.js";
import { keyFromSeed, nodeEd25519, signBytes } from "./support/ed25519.js";
import {
	SimulatedAllocator,
	SimulatedClock,
	SimulatedStore,
	sha256,
	slotName,
} from "./support/simulated.js";
import { bundleHeader, leaseHeader, MODEL } from "./support/world.js";

/*
 * Reads the committed exact-byte fixtures in ./fixtures/offline-v1/ (written once by
 * ./fixtures/generate.ts) and checks them against their stored expectations. Nothing expected is
 * regenerated here: the bytes, hashes and outcomes all come from the stored files, and the key
 * material is pinned to the published RFC 8032 TEST 1 and TEST 2 public keys.
 */

const DIR = join(import.meta.dir, "fixtures", "offline-v1");
const GENERATE = "(cd packages/offline && bun tests/fixtures/generate.ts)";

// RFC 8032 section 7.1: TEST 1 public key (root) and TEST 2 public key (bundle signer).
const RFC8032_TEST1_PUBLIC = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const RFC8032_TEST2_PUBLIC = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c";
const RFC8032_TEST2_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";

function stored(name: string): Uint8Array {
	const path = join(DIR, name);
	if (!existsSync(path))
		throw new Error(`missing stored fixture ${name}; generate with ${GENERATE}`);
	return new Uint8Array(readFileSync(path));
}

interface Expected {
	readonly root: {
		readonly rootId: string;
		readonly kid: string;
		readonly publicKeyHex: string;
		readonly issuer: string;
		readonly authorityScope: string;
		readonly audience: string;
	};
	readonly signer: { readonly kid: string; readonly publicKeyHex: string };
	readonly clock: { readonly nowMs: number; readonly uncertaintyMs: number };
	readonly files: Readonly<Record<string, { sha256: string; payloadSha256?: string }>>;
	readonly lease: {
		readonly file: string;
		readonly leaseId: string;
		readonly reinstall: "installed" | "unchanged";
	};
	readonly cases: readonly { readonly file: string; readonly expect: OfflineResult }[];
	readonly issued: {
		readonly file: string;
		readonly snapshotFile: string;
		readonly expectedPayloadFile: string;
		readonly randomBytesHex: string;
		readonly metadata: IssuerMetadata;
		readonly expect: OfflineResult;
	};
}

function expected(): Expected {
	return JSON.parse(Buffer.from(stored("expected.json")).toString("utf8")) as Expected;
}

const hexBytes = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

function segments(compact: Uint8Array) {
	const [header = "", payload = "", signature = ""] = Buffer.from(compact)
		.toString("latin1")
		.split(".");
	return {
		headerText: Buffer.from(header, "base64url").toString("utf8"),
		payload: new Uint8Array(Buffer.from(payload, "base64url")),
		signingInput: new Uint8Array(Buffer.from(`${header}.${payload}`, "latin1")),
		signature: new Uint8Array(Buffer.from(signature, "base64url")),
	};
}

function rootRecord(fixture: Expected) {
	return {
		rootId: fixture.root.rootId,
		kid: fixture.root.kid,
		publicKey: hexBytes(RFC8032_TEST1_PUBLIC),
		issuer: fixture.root.issuer,
		authorityScope: fixture.root.authorityScope,
		audience: fixture.root.audience,
	};
}

function host(fixture: Expected) {
	const store = new SimulatedStore();
	store.provision(stored(fixture.lease.file));
	const clock = new SimulatedClock({ ...fixture.clock });
	const verifier = createOfflineVerifier({
		roots: [rootRecord(fixture)],
		clock,
		state: store,
		crypto: nodeEd25519,
		qualification: "enforcement_qualified",
		hostQualificationId: "TEST-ONLY-simulated-host-record",
	});
	const options: VerifyOptions = {
		mode: "enforcement",
		rootId: fixture.root.rootId,
		expectedIssuer: fixture.root.issuer,
		expectedAudience: fixture.root.audience,
		expectedScope: fixture.root.authorityScope,
	};
	return { store, clock, verifier, options };
}

describe("stored exact-byte fixtures (offline-v1)", () => {
	test("key material is the published RFC 8032 vectors, never generated secrets", () => {
		const fixture = expected();
		expect(fixture.root.publicKeyHex).toBe(RFC8032_TEST1_PUBLIC);
		expect(fixture.signer.publicKeyHex).toBe(RFC8032_TEST2_PUBLIC);
	});

	test("every stored file matches its recorded SHA-256 and payload SHA-256", () => {
		const fixture = expected();
		expect(Object.keys(fixture.files).length).toBeGreaterThan(0);
		for (const [name, hashes] of Object.entries(fixture.files)) {
			const bytes = stored(name);
			expect({ name, sha256: sha256(bytes) }).toEqual({ name, sha256: hashes.sha256 });
			if (hashes.payloadSha256 !== undefined)
				expect({ name, payload: sha256(segments(bytes).payload) }).toEqual({
					name,
					payload: hashes.payloadSha256,
				});
		}
	});

	test("independent decoding: exact headers and Ed25519 signatures over the stored bytes", async () => {
		const fixture = expected();
		const lease = segments(stored(fixture.lease.file));
		expect(lease.headerText).toBe(leaseHeader(fixture.root.kid));
		expect(
			await nodeEd25519.verify(hexBytes(RFC8032_TEST1_PUBLIC), lease.signingInput, lease.signature),
		).toBe(true);
		const leasePayload = JSON.parse(Buffer.from(lease.payload).toString("utf8")) as {
			leaseId: string;
			keys: { kid: string; publicKey: string }[];
		};
		expect(leasePayload.leaseId).toBe(fixture.lease.leaseId);
		expect(leasePayload.keys.map((key) => [key.kid, key.publicKey])).toEqual([
			[fixture.signer.kid, Buffer.from(RFC8032_TEST2_PUBLIC, "hex").toString("base64url")],
		]);
		for (const { file, expect: outcome } of [
			...fixture.cases,
			{ file: fixture.issued.file, expect: fixture.issued.expect },
		]) {
			const bundle = segments(stored(file));
			expect(bundle.headerText).toBe(bundleHeader(fixture.signer.kid));
			const valid = await nodeEd25519.verify(
				hexBytes(RFC8032_TEST2_PUBLIC),
				bundle.signingInput,
				bundle.signature,
			);
			expect({ file, valid }).toEqual({ file, valid: outcome.kind === "decision" });
		}
	});

	test("the verifier reproduces every stored outcome and records the exact payload digest", async () => {
		const fixture = expected();
		const { store, verifier, options } = host(fixture);
		expect(await verifier.installTrustLease(stored(fixture.lease.file))).toEqual({
			kind: fixture.lease.reinstall,
		});
		expect(fixture.cases.length).toBe(4);
		for (const { file, expect: outcome } of fixture.cases) {
			const result = await verifier.verifySnapshot(stored(file), options);
			expect({ file, result }).toEqual({ file, result: outcome });
			if (outcome.kind !== "decision") continue;
			const payload = JSON.parse(Buffer.from(segments(stored(file)).payload).toString("utf8")) as {
				snapshotKey: string;
			};
			const slot = store.slots.get(slotName(fixture.root, payload.snapshotKey));
			expect(slot?.payloadSha256).toBe(fixture.files[file]?.payloadSha256 as string);
			expect(slot?.bundleId).toBe(outcome.bundleId);
			// Benign redelivery of the identical stored bytes is still a decision.
			expect(await verifier.verifySnapshot(stored(file), options)).toEqual(outcome);
		}
	});

	test("the issuer fixture: independent payload bytes, stable re-issue, verified outcome", async () => {
		const fixture = expected();
		const { issued } = fixture;
		const bytes = stored(issued.file);
		const decoded = segments(bytes);
		// The issuer's payload equals the payload built without the package, byte for byte, and
		// embeds the caller's raw snapshot bytes (including the token 1.50) unchanged.
		expect(Buffer.from(decoded.payload).toString("utf8")).toBe(
			Buffer.from(stored(issued.expectedPayloadFile)).toString("utf8"),
		);
		const snapshot = Buffer.from(stored(issued.snapshotFile)).toString("utf8");
		expect(snapshot).toContain('"n":1.50');
		expect(Buffer.from(decoded.payload).toString("utf8").endsWith(`"snapshot":${snapshot}}`)).toBe(
			true,
		);
		// Re-issuing from the stored inputs reproduces the stored bytes exactly.
		const { store, clock } = host(fixture);
		const signer = keyFromSeed(fixture.signer.kid, RFC8032_TEST2_SECRET);
		const issuer = createOfflineIssuer({
			root: rootRecord(fixture),
			clock,
			state: store,
			crypto: {
				verify: nodeEd25519.verify,
				sign: async (message: Uint8Array) => signBytes(signer, message),
			},
			randomBytes: (length: number) => hexBytes(issued.randomBytesHex).slice(0, length),
			signingKid: fixture.signer.kid,
			...MODEL,
			sequenceAllocator: new SimulatedAllocator(),
		});
		const again = await issuer.issue(stored(issued.snapshotFile), issued.metadata);
		expect(again.kind).toBe("issued");
		if (again.kind === "issued")
			expect(Buffer.from(again.bytes).equals(Buffer.from(bytes))).toBe(true);
		// A separate verifier host decides the stored issuer bytes.
		const verifierHost = host(fixture);
		expect(await verifierHost.verifier.verifySnapshot(bytes, verifierHost.options)).toEqual(
			issued.expect,
		);
	});
});
