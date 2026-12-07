import { canonicalPolicyJson, canonicalValueJson, definePolicy } from "@rolebook/core";
import {
	createOfflineIssuer,
	createOfflineVerifier,
	type IssuerMetadata,
	type OfflineIssuer,
	type OfflineVerifier,
	type VerifyOptions,
} from "../../src/index.js";
import { generateKey, nodeEd25519, signBytes, type TestKey } from "./ed25519.js";
import { SimulatedAllocator, SimulatedClock, SimulatedStore, sha256 } from "./simulated.js";

export const T0 = 1_800_000_000_000;
export const DAY = 86_400_000;
export const NS = {
	issuer: "issuer.example",
	authorityScope: "tenant-1/app",
	audience: "verifier-1",
} as const;
export const MODEL = { modelId: "model-a", policyGeneration: "gen-1" } as const;

export const POLICY = {
	version: "4.0.0",
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read", "update", "delete", "share"] },
	},
	roles: {
		editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update" },
				{ effect: "deny", permission: "document:delete" },
			],
		},
	},
};

export const MANIFEST = {
	id: "manifest-1",
	maxFactAgeMs: 3_600_000,
	required: [
		{ class: "subject", paths: ["$present"] },
		{ class: "assignments", paths: ["$present"] },
		{ class: "resource", paths: ["$present"] },
		{ class: "ancestors", paths: ["$present"] },
	],
	optional: [
		{ class: "principals", paths: ["$present"] },
		{ class: "context", paths: ["$present"] },
		{ class: "resource_attributes", paths: ["$present"] },
	],
};

/** Base64url through Buffer, independent of the package's own encoder. */
export function b64u(data: Uint8Array | string): string {
	return (typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data)).toString(
		"base64url",
	);
}

export function ascii(text: string): Uint8Array {
	return new Uint8Array(Buffer.from(text, "latin1"));
}

/** An independent compact JWS builder: exact header text, exact payload bytes, Node signature. */
export function compactJws(
	headerText: string,
	payload: Uint8Array | string,
	key: TestKey,
	signature?: Uint8Array,
): Uint8Array {
	const signingInput = `${b64u(headerText)}.${b64u(payload)}`;
	const sig = signature ?? signBytes(key, ascii(signingInput));
	return ascii(`${signingInput}.${b64u(sig)}`);
}

export function bundleHeader(kid: string): string {
	return JSON.stringify({ alg: "EdDSA", kid, typ: "rolebook/offline-snapshot+jws", v: 1 });
}

export function leaseHeader(kid: string): string {
	return JSON.stringify({ alg: "EdDSA", kid, typ: "rolebook/offline-trust-lease+jws", v: 1 });
}

/** The snapshot key built byte by byte from the spec, independent of the package. */
export function snapshotKeyOf(
	subjectType: string,
	subjectId: string,
	refType: string,
	refId: string,
	permission: string,
	field?: string,
): string {
	const lp = (value: string) => {
		const bytes = Buffer.from(value, "utf8");
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		return Buffer.concat([length, bytes]);
	};
	const parts = [
		Buffer.from("rolebook-snapshot-key-v1\u0000", "latin1"),
		lp(subjectType),
		lp(subjectId),
		lp(refType),
		lp(refId),
		lp(permission),
		field === undefined ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), lp(field)]),
	];
	return sha256(Buffer.concat(parts));
}

export function policyDigestOf(policy: unknown): string {
	return sha256(canonicalPolicyJson(definePolicy(policy as never)));
}

export function manifestDigestOf(manifest: unknown): string {
	return sha256(canonicalValueJson(manifest));
}

export type Json = Record<string, unknown>;

export function snapshotObject(permission = "document:read"): Json {
	return {
		policy: POLICY,
		binding: {
			subject: { type: "user", id: "u1" },
			assignments: [
				{
					subject: { type: "user", id: "u1" },
					role: "editor",
					scope: { resource: { type: "workspace", id: "w1" }, appliesTo: "descendants" },
				},
			],
			context: { tenant: "t1" },
		},
		resource: {
			ref: { type: "document", id: "d1" },
			ancestors: [{ type: "workspace", id: "w1" }],
			attributes: { status: "draft" },
		},
		request: { permission },
	};
}

export const ROOT_ID = "root-a";
export const QUALIFIED_HOST = "TEST-ONLY-simulated-host-record";

export interface LeaseSpec {
	readonly revision?: number;
	readonly epoch?: number;
	readonly keys?: readonly TestKey[];
	readonly keyIntervals?: readonly { notBeforeMs: number; expiresAtMs: number }[];
	readonly issuedAtMs?: number;
	readonly notBeforeMs?: number;
	readonly expiresAtMs?: number;
	readonly manifest?: unknown;
	readonly allowedPolicies?: unknown;
	readonly leaseId?: string;
	readonly overrides?: Json;
}

let leaseCounter = 0;

export function nextUuid(): string {
	leaseCounter++;
	return `00000000-0000-4000-8000-${leaseCounter.toString(16).padStart(12, "0")}`;
}

export type World = ReturnType<typeof createWorld>;

export function createWorld(options: { base?: number; qualification?: "ui_only" } = {}) {
	const base = options.base ?? T0;
	const leaseStart = Math.max(0, base - 10_000);
	const root = generateKey("root-kid-1");
	const signer = generateKey("signer-1");
	const store = new SimulatedStore();
	const clock = new SimulatedClock({ nowMs: base + 1_000, uncertaintyMs: 0 });
	const allocator = new SimulatedAllocator();
	const rootRecord = { rootId: ROOT_ID, kid: root.kid, publicKey: root.publicKey, ...NS };

	function leasePayload(spec: LeaseSpec = {}): Json {
		const keys = spec.keys ?? [signer];
		return {
			kind: "rolebook/offline-trust-lease/v1",
			leaseId: spec.leaseId ?? nextUuid(),
			...NS,
			issuedAtMs: spec.issuedAtMs ?? leaseStart,
			notBeforeMs: spec.notBeforeMs ?? leaseStart,
			expiresAtMs: spec.expiresAtMs ?? leaseStart + 6 * DAY,
			leaseRevision: spec.revision ?? 1,
			authorityEpoch: spec.epoch ?? 1,
			providerManifest: spec.manifest ?? MANIFEST,
			allowedPolicies: spec.allowedPolicies ?? [{ ...MODEL, policyDigest: policyDigestOf(POLICY) }],
			keys: keys.map((key, index) => ({
				kid: key.kid,
				publicKey: b64u(key.publicKey),
				notBeforeMs: spec.keyIntervals?.[index]?.notBeforeMs ?? leaseStart,
				expiresAtMs: spec.keyIntervals?.[index]?.expiresAtMs ?? leaseStart + 5 * DAY,
			})),
			...spec.overrides,
		};
	}

	function signLease(
		payload: Json | string,
		signerKey: TestKey = root,
		kid = root.kid,
	): Uint8Array {
		const text = typeof payload === "string" ? payload : JSON.stringify(payload);
		return compactJws(leaseHeader(kid), text, signerKey);
	}

	function lease(spec: LeaseSpec = {}): Uint8Array {
		return signLease(leasePayload(spec));
	}

	function bundlePayload(snapshot: Json = snapshotObject(), overrides: Json = {}): Json {
		const request = snapshot.request as { permission: string; field?: string };
		const binding = snapshot.binding as { subject: { type: string; id: string } };
		const ref = (snapshot.resource as { ref: { type: string; id: string } }).ref;
		return {
			kind: "rolebook/offline-snapshot/v1",
			bundleId: nextUuid(),
			...NS,
			issuedAtMs: base,
			notBeforeMs: base,
			expiresAtMs: base + 3_600_000,
			authorityEpoch: 1,
			snapshotKey: snapshotKeyOf(
				binding.subject.type,
				binding.subject.id,
				ref.type,
				ref.id,
				request.permission,
				request.field,
			),
			sequence: 1,
			semanticProfile: "rolebook/core-v4",
			scalarProfile: "rolebook/scalars-p1/v1",
			...MODEL,
			policyDigest: Object.hasOwn(overrides, "policyDigest")
				? overrides.policyDigest
				: policyDigestOf(snapshot.policy),
			observedAtMs: base,
			maxFactAgeMs: 600_000,
			providerManifestId: MANIFEST.id,
			providerManifestDigest: manifestDigestOf(MANIFEST),
			snapshot,
			...overrides,
		};
	}

	function bundle(payload: Json | string = bundlePayload(), key: TestKey = signer): Uint8Array {
		const text = typeof payload === "string" ? payload : JSON.stringify(payload);
		return compactJws(bundleHeader(key.kid), text, key);
	}

	store.provision(lease());

	const enforcement: VerifyOptions = {
		mode: "enforcement",
		rootId: ROOT_ID,
		expectedIssuer: NS.issuer,
		expectedAudience: NS.audience,
		expectedScope: NS.authorityScope,
	};
	const uiHint: VerifyOptions = { ...enforcement, mode: "ui_hint" };

	function verifier(qualification = options.qualification): OfflineVerifier {
		return qualification === "ui_only"
			? createOfflineVerifier({
					roots: [rootRecord],
					clock,
					state: store,
					crypto: nodeEd25519,
					qualification: "ui_only",
				})
			: createOfflineVerifier({
					roots: [rootRecord],
					clock,
					state: store,
					crypto: nodeEd25519,
					qualification: "enforcement_qualified",
					hostQualificationId: QUALIFIED_HOST,
				});
	}

	function issuer(key: TestKey = signer): OfflineIssuer {
		return createOfflineIssuer({
			root: rootRecord,
			clock,
			state: store,
			crypto: {
				verify: nodeEd25519.verify,
				sign: async (message: Uint8Array) => signBytes(key, message),
			},
			randomBytes: (length: number) =>
				new Uint8Array(globalThis.crypto.getRandomValues(new Uint8Array(length))),
			signingKid: key.kid,
			...MODEL,
			sequenceAllocator: allocator,
		});
	}

	const metadata: IssuerMetadata = {
		...NS,
		issuedAtMs: base,
		notBeforeMs: base,
		expiresAtMs: base + 3_600_000,
		observedAtMs: base,
		maxFactAgeMs: 600_000,
	};

	return {
		base,
		root,
		signer,
		store,
		clock,
		allocator,
		rootRecord,
		enforcement,
		uiHint,
		metadata,
		leasePayload,
		signLease,
		lease,
		bundlePayload,
		bundle,
		verifier,
		issuer,
	};
}

/**
 * Detaches the view's own (non-pooled) ArrayBuffer by a real transfer and returns the same view,
 * which keeps its genuine `Uint8Array` tag but now has length 0 and cannot be copied.
 */
export function detach(view: Uint8Array): Uint8Array {
	const length = view.byteLength;
	(view.buffer as unknown as { transfer(): ArrayBuffer }).transfer();
	if (length === 0 || view.byteLength !== 0) throw new Error("test setup: view was not detached");
	return view;
}

export function snapshotBytes(snapshot: Json = snapshotObject()): Uint8Array {
	return new Uint8Array(Buffer.from(JSON.stringify(snapshot), "utf8"));
}
