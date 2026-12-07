import { describe, expect, test } from "bun:test";
import { generateKey } from "./support/ed25519.js";
import {
	b64u,
	bundleHeader,
	compactJws,
	createWorld,
	DAY,
	detach,
	type Json,
	MANIFEST,
	manifestDigestOf,
	POLICY,
	policyDigestOf,
	ROOT_ID,
	snapshotBytes,
	snapshotObject,
} from "./support/world.js";

function decision(code: string) {
	return expect.objectContaining({ kind: "decision", mode: "enforcement", code });
}

function refused(reason: string, mode = "enforcement") {
	return expect.objectContaining({ kind: "no_decision", mode, reason });
}

describe("acceptance 1: Core outcomes unchanged, tampering refused", () => {
	test("ALLOWED, NOT_GRANTED and EXPLICIT_DENY are projected exactly", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const cases = [
			["document:read", "ALLOWED", true],
			["document:share", "NOT_GRANTED", false],
			["document:delete", "EXPLICIT_DENY", false],
		] as const;
		for (const [permission, code, allowed] of cases) {
			const payload = world.bundlePayload(snapshotObject(permission));
			const result = await verifier.verifySnapshot(world.bundle(payload), world.enforcement);
			expect(result).toEqual({
				kind: "decision",
				mode: "enforcement",
				allowed,
				code,
				policyDigest: policyDigestOf(POLICY),
				bundleId: payload.bundleId as string,
			});
		}
	});

	test("a changed protected header is signature_invalid", async () => {
		const world = createWorld();
		const original = Buffer.from(world.bundle()).toString("latin1").split(".");
		const header = ` ${bundleHeader(world.signer.kid)}`;
		const forged = [b64u(header), original[1], original[2]].join(".");
		const result = await world.verifier().verifySnapshot(Buffer.from(forged), world.enforcement);
		expect(result).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "signature_invalid",
		});
	});

	test("a changed payload byte is signature_invalid and echoes no unverified bundle ID", async () => {
		const world = createWorld();
		const original = Buffer.from(world.bundle()).toString("latin1").split(".");
		const payload = Buffer.from(original[1] ?? "", "base64url").toString("utf8");
		const forged = [original[0], b64u(payload.replace('"u1"', '"u2"')), original[2]].join(".");
		const result = await world.verifier().verifySnapshot(Buffer.from(forged), world.enforcement);
		expect(result).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "signature_invalid",
		});
	});

	test("a flipped signature bit is signature_invalid", async () => {
		const world = createWorld();
		const original = Buffer.from(world.bundle()).toString("latin1").split(".");
		const signature = Buffer.from(original[2] ?? "", "base64url");
		signature[10] = (signature[10] ?? 0) ^ 1;
		const forged = [original[0], original[1], b64u(signature)].join(".");
		const result = await world.verifier().verifySnapshot(Buffer.from(forged), world.enforcement);
		expect(result).toEqual(refused("signature_invalid"));
	});

	test("a signature by a different key under the same kid is signature_invalid", async () => {
		const world = createWorld();
		const impostor = { ...generateKey(world.signer.kid) };
		const result = await world
			.verifier()
			.verifySnapshot(world.bundle(world.bundlePayload(), impostor), world.enforcement);
		expect(result).toEqual(refused("signature_invalid"));
	});
});

describe("acceptance 3: unknown identities never fall back", () => {
	test("unknown alg is malformed", async () => {
		const world = createWorld();
		const header = JSON.stringify({
			alg: "ES256",
			kid: "signer-1",
			typ: "rolebook/offline-snapshot+jws",
			v: 1,
		});
		const bytes = compactJws(header, JSON.stringify(world.bundlePayload()), world.signer);
		expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
			refused("malformed_bundle"),
		);
	});

	test("unknown kid and a root kid in a bundle are trust_unavailable", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const stranger = generateKey("stranger");
		expect(
			await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(), stranger),
				world.enforcement,
			),
		).toEqual(refused("trust_unavailable"));
		expect(
			await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(), world.root),
				world.enforcement,
			),
		).toEqual(refused("trust_unavailable"));
	});

	test("unknown root, issuer, audience and scope in options", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		const options = world.enforcement;
		expect(await verifier.verifySnapshot(bytes, { ...options, rootId: "root-b" })).toEqual(
			refused("trust_unavailable"),
		);
		expect(await verifier.verifySnapshot(bytes, { ...options, expectedIssuer: "other" })).toEqual(
			refused("trust_unavailable"),
		);
		expect(await verifier.verifySnapshot(bytes, { ...options, expectedAudience: "other" })).toEqual(
			refused("audience_mismatch"),
		);
		expect(await verifier.verifySnapshot(bytes, { ...options, expectedScope: "other" })).toEqual(
			refused("scope_mismatch"),
		);
	});

	test("signed issuer, audience and scope must match the root namespace", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const cases = [
			[{ issuer: "issuer.other" }, "trust_unavailable"],
			[{ audience: "verifier-2" }, "audience_mismatch"],
			[{ authorityScope: "tenant-2/app" }, "scope_mismatch"],
		] as const;
		for (const [override, reason] of cases) {
			const payload = world.bundlePayload(snapshotObject(), override);
			const result = await verifier.verifySnapshot(world.bundle(payload), world.enforcement);
			expect(result).toEqual({
				kind: "no_decision",
				mode: "enforcement",
				reason,
				bundleId: payload.bundleId as string,
			});
		}
	});

	test("well-typed unknown profiles are unsupported_profile; ill-typed ones malformed", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		for (const override of [
			{ semanticProfile: "rolebook/core-v5" },
			{ scalarProfile: "rolebook/scalars-p2/v1" },
		]) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshotObject(), override)),
				world.enforcement,
			);
			expect(result).toEqual(refused("unsupported_profile"));
		}
		const result = await verifier.verifySnapshot(
			world.bundle(world.bundlePayload(snapshotObject(), { semanticProfile: 4 })),
			world.enforcement,
		);
		expect(result).toEqual(refused("malformed_bundle"));
	});

	test("model or generation outside the lease's allowed triples is policy_rejected", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		for (const override of [{ modelId: "model-b" }, { policyGeneration: "gen-2" }]) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshotObject(), override)),
				world.enforcement,
			);
			expect(result).toEqual(refused("policy_rejected"));
		}
	});
});

describe("acceptance 4: time boundaries fail closed", () => {
	test("expiry equality is expired; one millisecond earlier decides", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const expiresAtMs = world.base + 3_600_000;
		const bytes = world.bundle(world.bundlePayload(snapshotObject(), { maxFactAgeMs: 3_600_000 }));
		world.clock.current = { nowMs: expiresAtMs - 1, uncertaintyMs: 0 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			expect.objectContaining({ kind: "decision", mode: "ui_hint" }),
		);
		world.clock.current = { nowMs: expiresAtMs - 1, uncertaintyMs: 1 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			refused("expired", "ui_hint"),
		);
		world.clock.current = { nowMs: expiresAtMs, uncertaintyMs: 0 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			refused("expired", "ui_hint"),
		);
	});

	test("not-before applies the uncertainty and its boundary", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const payload = world.bundlePayload(snapshotObject(), {
			notBeforeMs: world.base + 5_000,
			issuedAtMs: world.base + 5_000,
			observedAtMs: world.base + 5_000,
		});
		const bytes = world.bundle(payload);
		world.clock.current = { nowMs: world.base + 5_000, uncertaintyMs: 1 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			refused("not_yet_valid", "ui_hint"),
		);
		world.clock.current = { nowMs: world.base + 5_001, uncertaintyMs: 1 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			expect.objectContaining({ kind: "decision", mode: "ui_hint" }),
		);
	});

	test("future-issued and future-observed snapshots refuse", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const issuedLater = world.bundlePayload(snapshotObject(), { issuedAtMs: world.base + 2_000 });
		expect(await verifier.verifySnapshot(world.bundle(issuedLater), world.enforcement)).toEqual(
			refused("not_yet_valid"),
		);
		const observedLater = world.bundlePayload(snapshotObject(), {
			issuedAtMs: world.base + 2_000,
			observedAtMs: world.base + 2_000,
		});
		expect(await verifier.verifySnapshot(world.bundle(observedLater), world.enforcement)).toEqual(
			refused("incomplete_snapshot"),
		);
	});

	test("24-hour validity cap covers notBefore long before issuedAt", async () => {
		const world = createWorld({ base: 10 * 86_400_000 });
		const verifier = world.verifier();
		const exact = world.bundlePayload(snapshotObject(), {
			notBeforeMs: world.base,
			expiresAtMs: world.base + DAY,
		});
		expect(await verifier.verifySnapshot(world.bundle(exact), world.uiHint)).toEqual(
			expect.objectContaining({ kind: "decision" }),
		);
		const over = world.bundlePayload(snapshotObject(), {
			notBeforeMs: world.base,
			expiresAtMs: world.base + DAY + 1,
		});
		expect(await verifier.verifySnapshot(world.bundle(over), world.uiHint)).toEqual(
			refused("malformed_bundle", "ui_hint"),
		);
		const early = world.bundlePayload(snapshotObject(), {
			notBeforeMs: world.base - DAY,
			expiresAtMs: world.base + 3_600_000,
		});
		expect(await verifier.verifySnapshot(world.bundle(early), world.uiHint)).toEqual(
			refused("malformed_bundle", "ui_hint"),
		);
		for (const override of [
			{ observedAtMs: world.base + 1 },
			{ issuedAtMs: world.base + 3_600_001 },
			{ notBeforeMs: world.base + 1 },
			{ maxFactAgeMs: 0 },
			{ maxFactAgeMs: DAY + 1 },
		]) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshotObject(), override)),
				world.uiHint,
			);
			expect(result).toEqual(refused("malformed_bundle", "ui_hint"));
		}
	});

	test("expired key and expired lease fail closed; uncertainty is capped at 120 s", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle(world.bundlePayload(snapshotObject(), { maxFactAgeMs: 600_000 }));
		world.clock.current = { nowMs: world.base + 120_000, uncertaintyMs: 120_000 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			expect.objectContaining({ kind: "decision" }),
		);
		world.clock.current = { nowMs: world.base + 200_000, uncertaintyMs: 120_001 };
		expect(await verifier.verifySnapshot(bytes, world.uiHint)).toEqual(
			refused("clock_unqualified", "ui_hint"),
		);
		// A key that expires before the bundle: the bundle exceeds the key horizon.
		const shortKey = createWorld();
		shortKey.store.provision(
			shortKey.lease({
				keyIntervals: [{ notBeforeMs: shortKey.base - 10_000, expiresAtMs: shortKey.base + 2_000 }],
			}),
		);
		expect(
			await shortKey.verifier().verifySnapshot(shortKey.bundle(), shortKey.enforcement),
		).toEqual(refused("trust_unavailable"));
		const keyPayload = shortKey.bundlePayload(snapshotObject(), {
			expiresAtMs: shortKey.base + 2_000,
		});
		const keyBytes = shortKey.bundle(keyPayload);
		shortKey.clock.current = { nowMs: shortKey.base + 1_999, uncertaintyMs: 1 };
		expect(await shortKey.verifier().verifySnapshot(keyBytes, shortKey.enforcement)).toEqual(
			refused("expired"),
		);
		// Key interval not yet started.
		const lateKey = createWorld();
		lateKey.store.provision(
			lateKey.lease({
				keyIntervals: [{ notBeforeMs: lateKey.base + 500, expiresAtMs: lateKey.base + DAY * 2 }],
			}),
		);
		lateKey.clock.current = { nowMs: lateKey.base + 400, uncertaintyMs: 0 };
		expect(await lateKey.verifier().verifySnapshot(lateKey.bundle(), lateKey.enforcement)).toEqual(
			refused("not_yet_valid"),
		);
		// The lease itself expired: its horizon equals the key's.
		const leaseEnd = createWorld();
		leaseEnd.store.provision(
			leaseEnd.lease({
				expiresAtMs: leaseEnd.base + 2_000,
				keyIntervals: [{ notBeforeMs: leaseEnd.base - 10_000, expiresAtMs: leaseEnd.base + 2_000 }],
			}),
		);
		const leaseBytes = leaseEnd.bundle(
			leaseEnd.bundlePayload(snapshotObject(), { expiresAtMs: leaseEnd.base + 2_000 }),
		);
		leaseEnd.clock.current = { nowMs: leaseEnd.base + 2_000, uncertaintyMs: 0 };
		expect(await leaseEnd.verifier().verifySnapshot(leaseBytes, leaseEnd.enforcement)).toEqual(
			refused("expired"),
		);
	});

	test("lease not yet valid and clock below the installed lease issue time", async () => {
		const world = createWorld();
		world.store.provision(
			world.lease({
				issuedAtMs: world.base + 500,
				notBeforeMs: world.base - 10_000,
				expiresAtMs: world.base + 5 * DAY,
				keyIntervals: [{ notBeforeMs: world.base - 10_000, expiresAtMs: world.base + 4 * DAY }],
			}),
		);
		world.clock.current = { nowMs: world.base + 400, uncertaintyMs: 0 };
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("clock_unqualified"),
		);
		const later = createWorld();
		later.store.provision(
			later.lease({
				issuedAtMs: later.base + 600,
				notBeforeMs: later.base + 600,
				expiresAtMs: later.base + 5 * DAY,
				keyIntervals: [{ notBeforeMs: later.base + 600, expiresAtMs: later.base + 4 * DAY }],
			}),
		);
		later.clock.current = { nowMs: later.base + 500, uncertaintyMs: 100 };
		expect(await later.verifier().verifySnapshot(later.bundle(), later.enforcement)).toEqual(
			refused("not_yet_valid"),
		);
	});

	test("absent, malformed, throwing or regressing clocks are clock_unqualified", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		const readings: unknown[] = [
			undefined,
			null,
			{ nowMs: world.base + 1_000 },
			{ nowMs: world.base + 1_000, uncertaintyMs: 0, extra: 1 },
			{ nowMs: world.base + 1_000.5, uncertaintyMs: 0 },
			{ nowMs: -0, uncertaintyMs: 0 },
			{ nowMs: 5, uncertaintyMs: 6 },
			{ nowMs: Number.POSITIVE_INFINITY, uncertaintyMs: 0 },
			{ nowMs: world.base + 1_000, uncertaintyMs: -1 },
		];
		for (const reading of readings) {
			world.clock.current = reading as never;
			expect(await verifier.verifySnapshot(bytes, world.enforcement)).toEqual(
				refused("clock_unqualified"),
			);
		}
		const throwing = createWorld();
		(throwing.clock as { now: () => unknown }).now = () => {
			throw new Error("anchor lost");
		};
		// The clock method is captured at construction, so build the verifier after replacing it.
		expect(
			await throwing.verifier().verifySnapshot(throwing.bundle(), throwing.enforcement),
		).toEqual(refused("clock_unqualified"));
		const regress = createWorld();
		regress.clock.queue = [
			{ nowMs: regress.base + 2_000, uncertaintyMs: 0 },
			{ nowMs: regress.base + 1_999, uncertaintyMs: 0 },
		];
		expect(await regress.verifier().verifySnapshot(regress.bundle(), regress.enforcement)).toEqual(
			refused("clock_unqualified"),
		);
		// The same regression in observational UI mode is also no decision.
		regress.clock.queue = [
			{ nowMs: regress.base + 2_000, uncertaintyMs: 0 },
			{ nowMs: regress.base + 1_999, uncertaintyMs: 0 },
		];
		expect(await regress.verifier().verifySnapshot(regress.bundle(), regress.uiHint)).toEqual(
			refused("clock_unqualified", "ui_hint"),
		);
	});
});

describe("acceptance 8: carried policy and closure", () => {
	test("altering the carried policy after the digest is policy_digest_mismatch", async () => {
		const world = createWorld();
		const altered = snapshotObject("document:delete");
		const roles = (altered.policy as typeof POLICY).roles;
		const policy = {
			...POLICY,
			roles: { editor: { ...roles.editor, rules: roles.editor.rules.slice(0, 2) } },
		};
		const payload = world.bundlePayload(
			{ ...altered, policy },
			{ policyDigest: policyDigestOf(POLICY) },
		);
		expect(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).toEqual(
			refused("policy_digest_mismatch"),
		);
	});

	test("a consistent substitute policy outside the lease triples is policy_rejected", async () => {
		const world = createWorld();
		const rules = POLICY.roles.editor.rules.slice(0, 1);
		const policy = { ...POLICY, roles: { editor: { ...POLICY.roles.editor, rules } } };
		const payload = world.bundlePayload({ ...snapshotObject(), policy });
		expect(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).toEqual(
			refused("policy_rejected"),
		);
	});

	test("a carried policy Core rejects is policy_rejected, not a deny", async () => {
		const world = createWorld();
		const policy = { ...POLICY, roles: { editor: { scope: "nowhere", rules: [] } } };
		const payload = world.bundlePayload(
			{ ...snapshotObject(), policy },
			{ policyDigest: "0".repeat(64) },
		);
		expect(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).toEqual(
			refused("policy_rejected"),
		);
	});

	test("stale observation, wrong manifest identity and a looser fact age are incomplete", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const cases = [
			{ providerManifestId: "manifest-2" },
			{ providerManifestDigest: manifestDigestOf({ ...MANIFEST, maxFactAgeMs: 1 }) },
			{ maxFactAgeMs: MANIFEST.maxFactAgeMs + 1 },
		];
		for (const override of cases) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshotObject(), override)),
				world.enforcement,
			);
			expect(result).toEqual(refused("incomplete_snapshot"));
		}
		world.clock.current = { nowMs: world.base + 600_000, uncertaintyMs: 0 };
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("incomplete_snapshot"),
		);
	});

	test("omitting a manifest-required ancestor, assignment or subject is incomplete", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const base = snapshotObject();
		const binding = base.binding as Record<string, unknown>;
		const resource = base.resource as Record<string, unknown>;
		const { ancestors: _ancestors, ...noAncestors } = resource;
		const { assignments: _assignments, ...noAssignments } = binding;
		const { binding: _binding, ...noBinding } = base;
		const { resource: _resource, ...noResource } = base;
		const variants = [
			{ ...base, resource: noAncestors },
			{ ...base, binding: noAssignments },
			{ ...base, resource: { ...resource, ancestors: {} } },
		];
		for (const snapshot of variants) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshot)),
				world.enforcement,
			);
			expect(result).toEqual(refused("incomplete_snapshot"));
		}
		// Without a subject or resource the snapshot key cannot be derived: also incomplete.
		for (const snapshot of [noBinding, noResource]) {
			const payload = {
				...world.bundlePayload(),
				snapshot,
			};
			const result = await verifier.verifySnapshot(world.bundle(payload), world.enforcement);
			expect(result).toEqual(refused("incomplete_snapshot"));
		}
	});

	test("manifest fact paths and optional structure are checked against the signed snapshot", async () => {
		const world = createWorld();
		const manifest = {
			id: "manifest-facts",
			maxFactAgeMs: 3_600_000,
			required: [
				...MANIFEST.required,
				{ class: "subject", paths: ["subject.id", "subject.mfa"] },
				{ class: "resource_attributes", paths: ["$present", "resource.status", "resource.id"] },
				{ class: "context", paths: ["$present", "context.tenant"] },
				{ class: "principals", paths: ["$present"] },
			],
			optional: [],
		};
		world.store.provision(world.lease({ manifest, revision: 2 }));
		const verifier = world.verifier();
		const complete = snapshotObject();
		const binding = complete.binding as Record<string, unknown>;
		const fullBinding = {
			...binding,
			subject: { type: "user", id: "u1", attributes: { mfa: true } },
			principals: [],
		};
		const ok = { ...complete, binding: fullBinding };
		const overrides = {
			providerManifestId: manifest.id,
			providerManifestDigest: manifestDigestOf(manifest),
		};
		expect(
			await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(ok, overrides)),
				world.enforcement,
			),
		).toEqual(decision("ALLOWED"));
		const resource = complete.resource as Record<string, unknown>;
		const missing = [
			{ ...ok, binding: { ...fullBinding, subject: { type: "user", id: "u1" } } },
			{ ...ok, binding: { ...fullBinding, subject: { type: "user", id: "u1", attributes: 1 } } },
			{ ...ok, binding: { ...fullBinding, context: { other: 1 } } },
			{ ...ok, binding: { ...fullBinding, context: [] } },
			{ ...ok, binding: { ...fullBinding, principals: undefined } },
			{ ...ok, resource: { ...resource, attributes: {} } },
			{ ...ok, resource: { ...resource, attributes: [] } },
		];
		for (const snapshot of missing) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(JSON.parse(JSON.stringify(snapshot)), overrides)),
				world.enforcement,
			);
			expect(result).toEqual(refused("incomplete_snapshot"));
		}
	});

	test("an optional fact may be absent; Core sees it as unknown, never as a default", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const snapshot = snapshotObject();
		const { context: _context, ...binding } = snapshot.binding as Record<string, unknown>;
		const result = await verifier.verifySnapshot(
			world.bundle(world.bundlePayload({ ...snapshot, binding })),
			world.enforcement,
		);
		expect(result).toEqual(decision("ALLOWED"));
	});

	test("optional manifest entries only allow absence; un-enumerated optional values still admit", async () => {
		// Spec §3/§4: required entries mandate presence, optional entries mark paths that may be
		// absent, and additional valid optional fact values are not rejected merely because the
		// manifest does not enumerate them. Unknown class/path rejection applies to manifest
		// entries (lease schema), not to extra valid Core values in the signed snapshot.
		const world = createWorld();
		const verifier = world.verifier();
		const snapshot = snapshotObject();
		const binding = snapshot.binding as Json;
		const { context: _context, ...bindingWithout } = binding;
		// Default manifest lists principals and context as optional: both absent still admits.
		// (Resource attributes stay: Core's TrustedResource requires them.)
		const bare = { ...snapshot, binding: bindingWithout };
		expect(
			await verifier.verifySnapshot(world.bundle(world.bundlePayload(bare)), world.enforcement),
		).toEqual(decision("ALLOWED"));
		// A manifest with no optional entries at all: principals, context and resource attributes
		// carried anyway are still admitted.
		const manifest = {
			id: "manifest-required-only",
			maxFactAgeMs: 3_600_000,
			required: MANIFEST.required,
			optional: [],
		};
		world.store.provision(world.lease({ manifest, revision: 2 }));
		const carried = { ...snapshot, binding: { ...binding, principals: [] } };
		// Same snapshot slot as `bare` above: advance the sequence so this is a legitimate
		// successor rather than a same-sequence equivocation.
		const overrides = {
			providerManifestId: manifest.id,
			providerManifestDigest: manifestDigestOf(manifest),
			sequence: 2,
		};
		expect(
			await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(carried, overrides)),
				world.enforcement,
			),
		).toEqual(decision("ALLOWED"));
	});

	test("Core invalid-input codes become incomplete_snapshot", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const base = snapshotObject();
		const binding = base.binding as Record<string, unknown>;
		const variants = [
			{
				...base,
				binding: {
					...binding,
					assignments: [{ subject: { type: "user", id: "u9" }, role: "ghost", scope: {} }],
				},
			},
			{ ...base, binding: { ...binding, context: null } },
			{ ...base, resource: { ref: { type: "document", id: "d1" }, ancestors: [] } },
		];
		for (const snapshot of variants) {
			const result = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshot)),
				world.enforcement,
			);
			expect(result).toEqual(refused("incomplete_snapshot"));
		}
	});

	test("verify options are closed: no local policy or caller facts can be injected", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		for (const options of [
			{ ...world.enforcement, policy: POLICY },
			{ ...world.enforcement, facts: { tenant: "t2" } },
			{ ...world.enforcement, mode: "enforce" },
			{ ...world.enforcement, rootId: 7 },
			null,
		]) {
			const result = await verifier.verifySnapshot(bytes, options as never);
			expect(result).toEqual({ kind: "no_decision", mode: "ui_hint", reason: "trust_unavailable" });
		}
	});

	test("an inherited Object.prototype.value cannot make an accessor option read as data", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		let getterCalls = 0;
		const options = { ...world.enforcement };
		Object.defineProperty(options, "rootId", {
			enumerable: true,
			configurable: true,
			get: () => {
				getterCalls++;
				return ROOT_ID;
			},
		});
		// Pollution is confined to the synchronous option read: an invalid option record returns
		// before the first await, and the prototype is restored before anything is awaited.
		let pending: ReturnType<typeof verifier.verifySnapshot> | undefined;
		Object.defineProperty(Object.prototype, "value", {
			value: ROOT_ID,
			configurable: true,
			writable: true,
			enumerable: false,
		});
		try {
			pending = verifier.verifySnapshot(bytes, options);
		} finally {
			Reflect.deleteProperty(Object.prototype, "value");
		}
		expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
		expect(await pending).toEqual({
			kind: "no_decision",
			mode: "ui_hint",
			reason: "trust_unavailable",
		});
		expect(getterCalls).toBe(0);
	});
});

describe("detached byte views map to their boundary reason", () => {
	test("a detached bundle to verifySnapshot is malformed_bundle", async () => {
		const world = createWorld();
		const result = await world.verifier().verifySnapshot(detach(world.bundle()), world.enforcement);
		expect(result).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "malformed_bundle",
		});
		expect(world.store.finalizeCalls).toHaveLength(0);
	});

	test("a detached lease to installTrustLease is malformed_bundle with no store write", async () => {
		const world = createWorld();
		const stored = world.store.lease;
		expect(await world.verifier().installTrustLease(detach(world.lease({ revision: 2 })))).toEqual({
			kind: "no_decision",
			reason: "malformed_bundle",
		});
		expect(world.store.installCalls).toBe(0);
		expect(world.store.lease).toBe(stored);
	});

	test("detached snapshot bytes to issue are malformed_bundle with no allocation", async () => {
		const world = createWorld();
		expect(await world.issuer().issue(detach(snapshotBytes()), world.metadata)).toEqual({
			kind: "no_decision",
			reason: "malformed_bundle",
		});
		expect(world.allocator.calls).toBe(0);
	});

	test("a detached leaseJws from a store read is state_unavailable", async () => {
		const world = createWorld();
		const lease = world.store.lease;
		if (lease === undefined) throw new Error("test setup: no provisioned lease");
		world.store.readOverride = () => ({
			leaseJws: detach(lease.bytes.slice()),
			leaseDigest: lease.digest,
			floor: { ...lease.floor },
		});
		const verifier = world.verifier();
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "state_unavailable",
		});
		expect(await verifier.installTrustLease(world.lease({ revision: 2 }))).toEqual({
			kind: "no_decision",
			reason: "state_unavailable",
		});
		expect(world.store.installCalls).toBe(0);
		expect(world.store.finalizeCalls).toHaveLength(0);
	});
});

describe("acceptance 9: UI hints versus enforcement", () => {
	test("a ui_only host refuses enforcement before parsing, and labels UI hints", async () => {
		const world = createWorld({ qualification: "ui_only" });
		const verifier = world.verifier();
		expect(await verifier.verifySnapshot(new Uint8Array([0xff]), world.enforcement)).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "host_not_qualified",
		});
		const result = await verifier.verifySnapshot(world.bundle(), world.uiHint);
		expect(result).toEqual(
			expect.objectContaining({ kind: "decision", mode: "ui_hint", code: "ALLOWED" }),
		);
		expect(world.store.finalizeCalls).toHaveLength(0);
		expect(world.store.slots.size).toBe(0);
	});

	test("UI hints never advance state but do respect stored rollback state", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const second = world.bundlePayload(snapshotObject(), { sequence: 2 });
		expect(await verifier.verifySnapshot(world.bundle(second), world.uiHint)).toEqual(
			expect.objectContaining({ kind: "decision", mode: "ui_hint" }),
		);
		expect(world.store.slots.size).toBe(0);
		expect(await verifier.verifySnapshot(world.bundle(second), world.enforcement)).toEqual(
			decision("ALLOWED"),
		);
		const first = world.bundlePayload(snapshotObject(), { sequence: 1 });
		expect(await verifier.verifySnapshot(world.bundle(first), world.uiHint)).toEqual(
			refused("rollback_detected", "ui_hint"),
		);
	});

	test("a decision carries no write or consumption claim: the same bundle is reusable", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		const first = await verifier.verifySnapshot(bytes, world.enforcement);
		const again = await verifier.verifySnapshot(bytes, world.enforcement);
		expect(first).toEqual(again);
		expect(Object.keys(first).sort()).toEqual(
			["allowed", "bundleId", "code", "kind", "mode", "policyDigest"].sort(),
		);
	});

	test("missing bootstrap and lost state never fall back", async () => {
		const world = createWorld();
		world.store.lease = undefined;
		expect(await world.verifier().verifySnapshot(world.bundle(), world.uiHint)).toEqual(
			refused("trust_unavailable", "ui_hint"),
		);
		const lost = createWorld();
		lost.store.lost = true;
		expect(await lost.verifier().verifySnapshot(lost.bundle(), lost.uiHint)).toEqual(
			refused("state_unavailable", "ui_hint"),
		);
	});
});

describe("signed payload fields", () => {
	test("the snapshot key must be the derived one", async () => {
		const world = createWorld();
		const payload = world.bundlePayload(snapshotObject(), { snapshotKey: "a".repeat(64) });
		expect(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).toEqual(
			expect.objectContaining({ reason: "malformed_bundle", bundleId: payload.bundleId }),
		);
	});

	test("a field-scoped check signs the field into the snapshot key", async () => {
		const world = createWorld();
		const snapshot = snapshotObject("document:update");
		const withField = { ...snapshot, request: { permission: "document:update", field: "title" } };
		const payload = world.bundlePayload(withField);
		expect(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).toEqual(
			decision("ALLOWED"),
		);
		const swapped = { ...payload, snapshotKey: world.bundlePayload(snapshot).snapshotKey };
		expect(await world.verifier().verifySnapshot(world.bundle(swapped), world.enforcement)).toEqual(
			refused("malformed_bundle"),
		);
	});

	test("epoch other than the lease epoch and a horizon past the lease are trust_unavailable", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		for (const override of [{ authorityEpoch: 2 }]) {
			expect(
				await verifier.verifySnapshot(
					world.bundle(world.bundlePayload(snapshotObject(), override)),
					world.enforcement,
				),
			).toEqual(refused("trust_unavailable"));
		}
		const tight = createWorld();
		tight.store.provision(
			tight.lease({
				expiresAtMs: tight.base + 1_800_000,
				keyIntervals: [{ notBeforeMs: tight.base - 10_000, expiresAtMs: tight.base + 1_800_000 }],
			}),
		);
		expect(await tight.verifier().verifySnapshot(tight.bundle(), tight.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
	});
});
