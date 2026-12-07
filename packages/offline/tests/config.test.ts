import { describe, expect, test } from "bun:test";
import {
	createOfflineIssuer,
	createOfflineVerifier,
	type IssuerConfig,
	type VerifyConfig,
} from "../src/index.js";
import { generateKey, nodeEd25519 } from "./support/ed25519.js";
import { createWorld, MODEL, QUALIFIED_HOST } from "./support/world.js";

function verifyConfig(world: ReturnType<typeof createWorld>, patch: Record<string, unknown> = {}) {
	return {
		roots: [world.rootRecord],
		clock: world.clock,
		state: world.store,
		crypto: nodeEd25519,
		qualification: "enforcement_qualified",
		hostQualificationId: QUALIFIED_HOST,
		...patch,
	} as unknown as VerifyConfig;
}

describe("verifier construction", () => {
	test("rejects malformed configurations with TypeError", () => {
		const world = createWorld();
		const root = world.rootRecord;
		const other = generateKey("root-kid-2");
		const otherRoot = {
			...root,
			rootId: "root-b",
			kid: other.kid,
			publicKey: other.publicKey,
			audience: "verifier-2",
		};
		const bad: Record<string, unknown>[] = [
			{ extra: 1 },
			{ qualification: "maybe" },
			{ qualification: "ui_only" },
			{ hostQualificationId: "" },
			{ hostQualificationId: "has space" },
			{ hostQualificationId: 7 },
			{ roots: [] },
			{ roots: root },
			{ roots: [root, root] },
			{ roots: [{ ...root, extra: 1 }] },
			{ roots: [{ ...root, publicKey: new Uint8Array(31) }] },
			{ roots: [{ ...root, publicKey: Array.from(root.publicKey) }] },
			{ roots: [{ ...root, rootId: "" }] },
			{ roots: [{ ...root, kid: "bad kid" }] },
			{ roots: [{ ...root, issuer: "-x" }] },
			{ roots: [root, { ...otherRoot, rootId: root.rootId }] },
			{ roots: [root, { ...otherRoot, kid: root.kid }] },
			{ roots: [root, { ...otherRoot, audience: root.audience }] },
			{ clock: {} },
			{ clock: null },
			{ state: { read: world.store.read } },
			{ crypto: { verify: "yes" } },
		];
		for (const patch of bad)
			expect(() => createOfflineVerifier(verifyConfig(world, patch))).toThrow(TypeError);
		const { hostQualificationId: _host, ...uiOnly } = verifyConfig(world, {
			qualification: "ui_only",
		}) as unknown as Record<string, unknown>;
		expect(() => createOfflineVerifier(uiOnly as unknown as VerifyConfig)).not.toThrow();
		const withAccessor = verifyConfig(world) as unknown as Record<string, unknown>;
		Object.defineProperty(withAccessor, "qualification", {
			get: () => "enforcement_qualified",
			enumerable: true,
		});
		expect(() => createOfflineVerifier(withAccessor as unknown as VerifyConfig)).toThrow(TypeError);
		expect(() => createOfflineVerifier(null as never)).toThrow(TypeError);
		expect(() =>
			createOfflineVerifier(verifyConfig(world, { roots: [root, otherRoot] })),
		).not.toThrow();
	});

	test("more than 256 unique roots are accepted and each routes by its own root ID", async () => {
		const world = createWorld();
		const extra = Array.from({ length: 300 }, (_, index) => {
			const key = generateKey(`root-kid-x${index}`);
			return {
				...world.rootRecord,
				rootId: `root-x${index}`,
				kid: key.kid,
				publicKey: key.publicKey,
				audience: `verifier-x${index}`,
			};
		});
		const verifier = createOfflineVerifier(
			verifyConfig(world, { roots: [...extra, world.rootRecord] }),
		);
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			expect.objectContaining({ kind: "decision", mode: "enforcement", code: "ALLOWED" }),
		);
	});

	test("one root key may serve separately configured namespaces with unique root IDs and kids", async () => {
		const world = createWorld();
		const reused = {
			...world.rootRecord,
			rootId: "root-b",
			kid: "root-kid-b",
			audience: "verifier-2",
		};
		const verifier = createOfflineVerifier(
			verifyConfig(world, { roots: [reused, world.rootRecord] }),
		);
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			expect.objectContaining({ kind: "decision", mode: "enforcement", code: "ALLOWED" }),
		);
		// Uniqueness of root ID, kid and namespace still holds for a reused key.
		for (const clash of [
			{ rootId: world.rootRecord.rootId },
			{ kid: world.rootRecord.kid },
			{ audience: world.rootRecord.audience },
		])
			expect(() =>
				createOfflineVerifier(
					verifyConfig(world, { roots: [world.rootRecord, { ...reused, ...clash }] }),
				),
			).toThrow(TypeError);
		// Root-versus-bundle key separation is unaffected: a lease cannot list the root key.
		const lease = world.signLease(
			world.leasePayload({
				revision: 2,
				keys: [{ ...world.signer, publicKey: world.root.publicKey }],
			}),
		);
		expect(await verifier.installTrustLease(lease)).toEqual({
			kind: "no_decision",
			reason: "trust_unavailable",
		});
		expect(world.store.installCalls).toBe(0);
	});

	test("returns exactly the two methods, frozen, with configuration copied", async () => {
		const world = createWorld();
		const roots = [{ ...world.rootRecord, publicKey: world.rootRecord.publicKey.slice() }];
		const verifier = createOfflineVerifier(verifyConfig(world, { roots }));
		expect(Object.keys(verifier).sort()).toEqual(["installTrustLease", "verifySnapshot"]);
		expect(Object.isFrozen(verifier)).toBe(true);
		// Mutating the caller's root key or swapping adapter methods afterwards changes nothing.
		roots[0]?.publicKey.fill(0);
		(world.store as { read: unknown }).read = async () => "missing_bootstrap";
		expect((await verifier.verifySnapshot(world.bundle(), world.enforcement)).kind).toBe(
			"decision",
		);
	});

	test("crypto faults are internal_fault, never a deny", async () => {
		const world = createWorld();
		for (const verify of [
			async () => "true",
			async () => {
				throw new Error("hsm");
			},
		]) {
			const verifier = createOfflineVerifier(verifyConfig(world, { crypto: { verify } }));
			expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual({
				kind: "no_decision",
				mode: "enforcement",
				reason: "internal_fault",
			});
		}
	});

	test("a throwing Proxy clock reading is clock_unqualified", async () => {
		const world = createWorld();
		const hostile = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error("trap");
				},
			},
		);
		world.clock.current = hostile as never;
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			expect.objectContaining({ reason: "clock_unqualified" }),
		);
	});
});

describe("issuer construction", () => {
	function issuerConfig(
		world: ReturnType<typeof createWorld>,
		patch: Record<string, unknown> = {},
	) {
		return {
			root: world.rootRecord,
			clock: world.clock,
			state: world.store,
			crypto: { verify: nodeEd25519.verify, sign: async () => new Uint8Array(64) },
			randomBytes: () => new Uint8Array(16),
			signingKid: world.signer.kid,
			...MODEL,
			sequenceAllocator: world.allocator,
			...patch,
		} as unknown as IssuerConfig;
	}

	test("rejects malformed configurations with TypeError", () => {
		const world = createWorld();
		const bad: Record<string, unknown>[] = [
			{ extra: 1 },
			{ root: { ...world.rootRecord, kid: "" } },
			{ signingKid: world.rootRecord.kid },
			{ signingKid: "bad kid" },
			{ modelId: "" },
			{ policyGeneration: "/x" },
			{ randomBytes: new Uint8Array(16) },
			{ crypto: { verify: nodeEd25519.verify } },
			{ sequenceAllocator: {} },
			{ state: {} },
		];
		for (const patch of bad)
			expect(() => createOfflineIssuer(issuerConfig(world, patch))).toThrow(TypeError);
		const issuer = createOfflineIssuer(issuerConfig(world));
		expect(Object.keys(issuer)).toEqual(["issue"]);
		expect(Object.isFrozen(issuer)).toBe(true);
	});
});
