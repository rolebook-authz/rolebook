import { describe, expect, test } from "bun:test";
import type { AntiRollbackStateV1 } from "../src/index.js";
import { generateKey } from "./support/ed25519.js";
import { sha256, slotName } from "./support/simulated.js";
import { createWorld, NS, nextUuid, snapshotObject, type World } from "./support/world.js";

function refused(reason: string, mode = "enforcement") {
	return expect.objectContaining({ kind: "no_decision", mode, reason });
}

function slotOf(world: World, permission = "document:read"): AntiRollbackStateV1 | undefined {
	const key = world.bundlePayload(snapshotObject(permission)).snapshotKey as string;
	return world.store.slots.get(slotName(NS, key));
}

function seed(world: World, state: Partial<AntiRollbackStateV1>, permission = "document:read") {
	const key = world.bundlePayload(snapshotObject(permission)).snapshotKey as string;
	world.store.slots.set(slotName(NS, key), {
		highestEpoch: 1,
		highestSequence: 1,
		bundleId: nextUuid(),
		payloadSha256: sha256("seed"),
		leaseId: world.store.lease?.floor.leaseId ?? nextUuid(),
		leaseRevision: 1,
		updatedAtMs: world.base,
		...state,
	});
}

describe("acceptance 6: per-slot anti-rollback", () => {
	test("identical redelivery succeeds; lower sequence and equivocation fail", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const second = world.bundlePayload(snapshotObject(), { sequence: 2 });
		const bytes = world.bundle(second);
		expect((await verifier.verifySnapshot(bytes, world.enforcement)).kind).toBe("decision");
		expect((await verifier.verifySnapshot(bytes, world.enforcement)).kind).toBe("decision");
		expect(slotOf(world)).toEqual(
			expect.objectContaining({ highestEpoch: 1, highestSequence: 2, bundleId: second.bundleId }),
		);
		const lower = world.bundlePayload(snapshotObject(), { sequence: 1 });
		expect(await verifier.verifySnapshot(world.bundle(lower), world.enforcement)).toEqual(
			refused("rollback_detected"),
		);
		const sameCoordinateNewId = { ...second, bundleId: nextUuid() };
		expect(
			await verifier.verifySnapshot(world.bundle(sameCoordinateNewId), world.enforcement),
		).toEqual(refused("issuer_equivocation"));
		const sameIdNewBytes = { ...second, observedAtMs: world.base - 1 };
		expect(await verifier.verifySnapshot(world.bundle(sameIdNewBytes), world.enforcement)).toEqual(
			refused("issuer_equivocation"),
		);
	});

	test("lower stored epoch relation and higher epoch replacement", async () => {
		const world = createWorld();
		seed(world, { highestEpoch: 2, highestSequence: 1 });
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("rollback_detected"),
		);
		const next = createWorld();
		seed(next, { highestEpoch: 1, highestSequence: 50 });
		const verifier = next.verifier();
		expect(await verifier.installTrustLease(next.lease({ revision: 2, epoch: 2 }))).toEqual({
			kind: "installed",
		});
		const epochTwo = next.bundlePayload(snapshotObject(), { authorityEpoch: 2, sequence: 1 });
		expect((await verifier.verifySnapshot(next.bundle(epochTwo), next.enforcement)).kind).toBe(
			"decision",
		);
		expect(slotOf(next)).toEqual(
			expect.objectContaining({ highestEpoch: 2, highestSequence: 1, leaseRevision: 2 }),
		);
	});

	test("check A's higher sequence does not invalidate check B", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const a = world.bundlePayload(snapshotObject("document:read"), { sequence: 9 });
		const b = world.bundlePayload(snapshotObject("document:update"), { sequence: 1 });
		expect((await verifier.verifySnapshot(world.bundle(a), world.enforcement)).kind).toBe(
			"decision",
		);
		expect((await verifier.verifySnapshot(world.bundle(b), world.enforcement)).kind).toBe(
			"decision",
		);
		expect(world.store.slots.size).toBe(2);
	});

	test("concurrent higher and lower verification resolves through CAS, never memory", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const low = world.bundle(world.bundlePayload(snapshotObject(), { sequence: 1 }));
		const high = world.bundle(world.bundlePayload(snapshotObject(), { sequence: 2 }));
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		world.store.beforeFinalize = async (count) => {
			if (count === 1) await gate;
			return undefined;
		};
		const lowResult = verifier.verifySnapshot(low, world.enforcement);
		// Let the low verification reach its finalize, then complete the high one first.
		while (world.store.finalizeCalls.length === 0)
			await new Promise((resolve) => setTimeout(resolve, 1));
		expect((await verifier.verifySnapshot(high, world.enforcement)).kind).toBe("decision");
		release();
		// The low finalize sees a conflict, retries from durable state and finds the higher sequence.
		expect(await lowResult).toEqual(refused("rollback_detected"));
		expect(slotOf(world)?.highestSequence).toBe(2);
	});

	test("one slot conflict retries from a full read; a second conflict refuses", async () => {
		const world = createWorld();
		world.store.beforeFinalize = async (count): Promise<"conflict" | undefined> =>
			count === 1 ? "conflict" : undefined;
		expect((await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).kind).toBe(
			"decision",
		);
		expect(world.store.finalizeCalls).toHaveLength(2);
		const twice = createWorld();
		twice.store.beforeFinalize = async (): Promise<"conflict"> => "conflict";
		expect(await twice.verifier().verifySnapshot(twice.bundle(), twice.enforcement)).toEqual(
			refused("state_unavailable"),
		);
		expect(twice.store.finalizeCalls).toHaveLength(2);
		expect(twice.store.slots.size).toBe(0);
	});

	test("deletion, restore detection, capacity and CAS faults never yield enforcement", async () => {
		const outcomes: (() => Promise<unknown>)[] = [
			async () => "state_lost",
			async () => "capacity_exhausted",
			async () => "ok",
			async () => {
				throw new Error("cas");
			},
		];
		for (const outcome of outcomes) {
			const world = createWorld();
			world.store.beforeFinalize = outcome as never;
			expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
				refused("state_unavailable"),
			);
		}
		// Deletion or a detected restore: the store reports lost state on read.
		const restored = createWorld();
		const verifier = restored.verifier();
		expect((await verifier.verifySnapshot(restored.bundle(), restored.enforcement)).kind).toBe(
			"decision",
		);
		restored.store.lost = true;
		expect(await verifier.verifySnapshot(restored.bundle(), restored.enforcement)).toEqual(
			refused("state_unavailable"),
		);
	});

	test("4096 active check keys exhaust a lease slot; existing keys still advance", async () => {
		const world = createWorld();
		for (let index = 0; index < 4_096; index++) {
			const key = sha256(`check-${index}`);
			world.store.slots.set(slotName(NS, key), {
				highestEpoch: 1,
				highestSequence: 1,
				bundleId: nextUuid(),
				payloadSha256: key,
				leaseId: nextUuid(),
				leaseRevision: 1,
				updatedAtMs: world.base,
			});
		}
		const verifier = world.verifier();
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("state_unavailable"),
		);
		expect(world.store.slots.size).toBe(4_096);
		// Make room the only permitted way in this test: replace a seeded key's own state.
		world.store.slots.delete(slotName(NS, sha256("check-0")));
		seed(world, { highestSequence: 1 });
		const next = world.bundlePayload(snapshotObject(), { sequence: 2 });
		expect((await verifier.verifySnapshot(world.bundle(next), world.enforcement)).kind).toBe(
			"decision",
		);
	});

	test("a slot updated after the latest clock time is clock_unqualified", async () => {
		const world = createWorld();
		seed(world, { updatedAtMs: world.base + 5_000, highestSequence: 1 });
		const next = world.bundlePayload(snapshotObject(), { sequence: 2 });
		expect(await world.verifier().verifySnapshot(world.bundle(next), world.enforcement)).toEqual(
			refused("clock_unqualified"),
		);
	});

	describe("ROLEBOOK-103: the namespace-wide high-water anchors every snapshot key", () => {
		/** Key A is finalized late; key B's short-lived bundle is never finalized before. */
		async function rewound(mode: "enforcement" | "ui_hint") {
			const world = createWorld();
			const verifier = world.verifier();
			// B expires at base + 2s. A is verified at base + 10s, after B expired.
			const expired = world.bundle(
				world.bundlePayload(snapshotObject("document:update"), { expiresAtMs: world.base + 2_000 }),
			);
			world.clock.current = { nowMs: world.base + 10_000, uncertaintyMs: 0 };
			const a = await verifier.verifySnapshot(
				world.bundle(world.bundlePayload(snapshotObject("document:read"))),
				world.enforcement,
			);
			expect(a.kind).toBe("decision");
			expect(world.store.highWaterMs).toBe(world.base + 10_000);
			// B is expired at the true time.
			expect(
				await verifier.verifySnapshot(
					expired,
					world[mode === "ui_hint" ? "uiHint" : "enforcement"],
				),
			).toEqual(refused("expired", mode));
			// The clock is set back to before B's expiry. B's own key was never finalized, so only
			// the namespace high-water can tell that time has already passed it.
			world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 500 };
			return { world, verifier, expired };
		}

		test("a rewound clock cannot revive an expired bundle under a never-finalized key", async () => {
			for (const mode of ["enforcement", "ui_hint"] as const) {
				const { world, verifier, expired } = await rewound(mode);
				const options = mode === "ui_hint" ? world.uiHint : world.enforcement;
				expect(await verifier.verifySnapshot(expired, options)).toEqual(
					refused("clock_unqualified", mode),
				);
				// Nothing was finalized for B.
				expect(slotOf(world, "document:update")).toBeUndefined();
			}
		});

		test("the high-water is reached through the clock's uncertainty, and is required", async () => {
			const world = createWorld();
			world.store.highWaterMs = world.base + 1_500;
			const bytes = world.bundle(world.bundlePayload(snapshotObject("document:update")));
			// Latest possible time base + 1,000 + 500 reaches it.
			world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 500 };
			expect((await world.verifier().verifySnapshot(bytes, world.uiHint)).kind).toBe("decision");
			world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 499 };
			expect(await world.verifier().verifySnapshot(bytes, world.uiHint)).toEqual(
				refused("clock_unqualified", "ui_hint"),
			);
			// A store that does not report it, or reports it malformed, is unavailable.
			const lease = world.store.lease;
			if (lease === undefined) throw new Error("test setup: no provisioned lease");
			for (const highWaterMs of [undefined, -1, 1.5, "0", Number.MAX_SAFE_INTEGER + 1]) {
				world.store.readOverride = () => ({
					leaseJws: lease.bytes.slice(),
					leaseDigest: lease.digest,
					floor: { ...lease.floor },
					...(highWaterMs === undefined ? {} : { highWaterMs }),
					slot: undefined,
				});
				expect(await world.verifier().verifySnapshot(bytes, world.uiHint)).toEqual(
					refused("state_unavailable", "ui_hint"),
				);
			}
		});

		test("finalization raises the high-water and never lowers it", async () => {
			const world = createWorld();
			world.store.highWaterMs = world.base + 900;
			world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 0 };
			const bytes = world.bundle(world.bundlePayload(snapshotObject("document:update")));
			expect((await world.verifier().verifySnapshot(bytes, world.enforcement)).kind).toBe(
				"decision",
			);
			expect(world.store.highWaterMs).toBe(world.base + 1_000);
		});
	});

	describe("the durable updatedAtMs anchor holds through the final clock reading", () => {
		// Admission read, settle read(s), then the final post-settle read.
		const admitted = (world: World) => ({ nowMs: world.base + 1_000, uncertaintyMs: 100 });
		const shrunk = (world: World) => ({ nowMs: world.base + 1_000, uncertaintyMs: 0 });

		function anchored() {
			const world = createWorld();
			seed(world, { highestSequence: 1, updatedAtMs: world.base + 1_050 });
			const bytes = world.bundle(world.bundlePayload(snapshotObject(), { sequence: 2 }));
			return { world, bytes };
		}

		test("enforcement: a final reading below the durable anchor is clock_unqualified", async () => {
			const { world, bytes } = anchored();
			world.clock.queue = [admitted(world), admitted(world), shrunk(world)];
			expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
				refused("clock_unqualified"),
			);
			// Finalization preserved the anchor with Math.max; it never moved backwards.
			expect(world.store.finalizeCalls).toHaveLength(1);
			expect(slotOf(world)?.updatedAtMs).toBe(world.base + 1_050);
		});

		test("enforcement: the anchor survives a conflict retry", async () => {
			const { world, bytes } = anchored();
			world.store.beforeFinalize = async (count): Promise<"conflict" | undefined> =>
				count === 1 ? "conflict" : undefined;
			world.clock.queue = [admitted(world), admitted(world), admitted(world), shrunk(world)];
			expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
				refused("clock_unqualified"),
			);
			expect(world.store.finalizeCalls).toHaveLength(2);
		});

		test("ui_hint: a final reading below the durable anchor is clock_unqualified", async () => {
			const { world, bytes } = anchored();
			world.clock.queue = [admitted(world), admitted(world), shrunk(world)];
			expect(await world.verifier().verifySnapshot(bytes, world.uiHint)).toEqual(
				refused("clock_unqualified", "ui_hint"),
			);
			expect(world.store.finalizeCalls).toHaveLength(0);
		});

		test("uncertainty may vary while the anchor is still reached", async () => {
			for (const mode of ["enforcement", "ui_hint"] as const) {
				const { world, bytes } = anchored();
				world.clock.queue = [
					admitted(world),
					{ nowMs: world.base + 1_000, uncertaintyMs: 60 },
					{ nowMs: world.base + 1_000, uncertaintyMs: 50 },
				];
				const options = mode === "enforcement" ? world.enforcement : world.uiHint;
				expect(await world.verifier().verifySnapshot(bytes, options)).toEqual(
					expect.objectContaining({ kind: "decision", mode, code: "ALLOWED" }),
				);
				expect(slotOf(world)?.updatedAtMs).toBe(world.base + 1_050);
			}
		});
	});

	test("finalize receives the validated floor, the read slot and a monotonic next state", async () => {
		const world = createWorld();
		// The slot was updated after the central time but within the uncertainty: it never regresses.
		seed(world, { highestSequence: 1, updatedAtMs: world.base + 1_500 });
		world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 500 };
		const before = slotOf(world);
		const payload = world.bundlePayload(snapshotObject(), { sequence: 3 });
		expect(
			(await world.verifier().verifySnapshot(world.bundle(payload), world.enforcement)).kind,
		).toBe("decision");
		const [slot, floor, expected, next] = world.store.finalizeCalls[0] ?? [];
		expect(slot).toEqual({ ...NS, snapshotKey: payload.snapshotKey as string });
		expect(floor).toEqual(world.store.lease?.floor as never);
		expect(expected).toEqual(before as never);
		const raw = Buffer.from(
			Buffer.from(world.bundle(payload)).toString("latin1").split(".")[1] ?? "",
			"base64url",
		);
		expect(next).toEqual({
			highestEpoch: 1,
			highestSequence: 3,
			bundleId: payload.bundleId as string,
			payloadSha256: sha256(raw),
			leaseId: world.store.lease?.floor.leaseId as string,
			leaseRevision: 1,
			updatedAtMs: world.base + 1_500,
		});
	});
});

describe("revision 3: lease and time races around Core and finalization", () => {
	test("a lease replaced between validation and finalization is trust_changed", async () => {
		for (const readNumber of [2, 3]) {
			const world = createWorld();
			const newer = world.lease({ revision: 2 });
			world.store.beforeRead = (count) => {
				if (count === readNumber) world.store.provision(newer);
			};
			expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
				refused("trust_changed"),
			);
			expect(world.store.slots.size).toBe(0);
		}
	});

	test("a lease replaced at the store during finalize is trust_changed, and on retry too", async () => {
		const world = createWorld();
		world.store.beforeFinalize = async () => {
			world.store.provision(world.lease({ revision: 2 }));
			return undefined;
		};
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("trust_changed"),
		);
		const retry = createWorld();
		retry.store.beforeFinalize = async (): Promise<"conflict"> => {
			retry.store.provision(retry.lease({ revision: 2 }));
			return "conflict";
		};
		expect(await retry.verifier().verifySnapshot(retry.bundle(), retry.enforcement)).toEqual(
			refused("trust_changed"),
		);
		expect(retry.store.finalizeCalls).toHaveLength(1);
	});

	test("a lease revoking the signer, installed during Core, refuses the in-flight bundle", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		// A distinct kid: the revoked signer-1 becomes an unknown kid, not a changed key.
		const replacement = generateKey("signer-2");
		const revoking = world.lease({ revision: 2, keys: [replacement] });
		world.store.beforeRead = async (count) => {
			if (count === 3)
				expect(await verifier.installTrustLease(revoking)).toEqual({ kind: "installed" });
		};
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("trust_changed"),
		);
		world.store.beforeRead = undefined;
		expect(await verifier.verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("trust_unavailable"),
		);
	});

	test("expiry during finalize I/O is a no-decision although state advanced", async () => {
		const world = createWorld();
		const expiresAtMs = world.base + 3_600_000;
		const bytes = world.bundle(world.bundlePayload(snapshotObject(), { maxFactAgeMs: 3_600_000 }));
		world.clock.queue = [
			{ nowMs: expiresAtMs - 10, uncertaintyMs: 0 },
			{ nowMs: expiresAtMs - 5, uncertaintyMs: 0 },
			{ nowMs: expiresAtMs, uncertaintyMs: 0 },
		];
		expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
			refused("expired"),
		);
		expect(world.store.slots.size).toBe(1);
	});

	test("facts that go stale before finalization refuse without finalizing", async () => {
		const world = createWorld();
		world.clock.queue = [
			{ nowMs: world.base + 1_000, uncertaintyMs: 0 },
			{ nowMs: world.base + 600_000, uncertaintyMs: 0 },
		];
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("incomplete_snapshot"),
		);
		expect(world.store.finalizeCalls).toHaveLength(0);
	});

	test("a slot advanced by another verifier during Core is re-related before finalize", async () => {
		const world = createWorld();
		world.store.beforeRead = (count) => {
			if (count === 3) seed(world, { highestSequence: 5 });
		};
		expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
			refused("rollback_detected"),
		);
		expect(world.store.finalizeCalls).toHaveLength(0);
	});

	describe("unrelated checks under one lease", () => {
		/** `count` checks of different documents, on a clock that advances at every reading. */
		function unrelated(count: number) {
			const world = createWorld();
			let ticks = 0;
			Object.defineProperty(world.clock, "current", {
				get: () => ({ nowMs: world.base + 1_000 + ticks++, uncertaintyMs: 0 }),
			});
			const bundles = Array.from({ length: count }, (_, index) => {
				const snapshot = snapshotObject();
				(snapshot.resource as { ref: { id: string } }).ref.id = `doc-${index}`;
				return world.bundle(world.bundlePayload(snapshot));
			});
			return { world, bundles };
		}

		for (const count of [3, 10, 50])
			test(`${count} concurrent checks all decide`, async () => {
				const { world, bundles } = unrelated(count);
				const verifier = world.verifier();
				// The second round finds every slot already recorded.
				for (let round = 0; round < 2; round++) {
					const results = await Promise.all(
						bundles.map((bytes) => verifier.verifySnapshot(bytes, world.enforcement)),
					);
					expect(results.map((result) => result.kind)).toEqual(Array(count).fill("decision"));
				}
				expect(world.store.slots.size).toBe(count);
				// The high-water ends at the latest finalization, whatever order they landed in.
				expect(world.store.highWaterMs).toBe(
					Math.max(...[...world.store.slots.values()].map((slot) => slot.updatedAtMs)),
				);
			});

		test("a slow store and separate verifiers over it make no difference", async () => {
			const { world, bundles } = unrelated(12);
			const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
			world.store.beforeRead = pause;
			world.store.beforeFinalize = async () => {
				await pause();
				return undefined;
			};
			const results = await Promise.all(
				bundles.map((bytes) => world.verifier().verifySnapshot(bytes, world.enforcement)),
			);
			expect(results.map((result) => result.kind)).toEqual(Array(12).fill("decision"));
		});

		/** Before each finalization in `advances`, another key's raises the shared high-water. */
		function overtaken(advances: (count: number) => boolean) {
			const world = createWorld();
			world.clock.current = { nowMs: world.base + 1_000, uncertaintyMs: 0 };
			world.store.beforeFinalize = async (count) => {
				if (advances(count)) world.store.highWaterMs++;
				return undefined;
			};
			return world;
		}

		test("the retries are bounded", async () => {
			const world = overtaken(() => true);
			expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
				refused("state_unavailable"),
			);
			expect(world.store.finalizeCalls).toHaveLength(128);
			expect(world.store.slots.size).toBe(0);
		});

		test("they leave the one slot-conflict retry unspent, and add no second one", async () => {
			for (const [slotConflicts, kind] of [
				[1, "decision"],
				[2, "no_decision"],
			] as const) {
				const world = overtaken((count) => count <= 3);
				const raise = world.store.beforeFinalize;
				world.store.beforeFinalize = async (count) =>
					count > 3 && count <= 3 + slotConflicts ? "conflict" : raise?.(count);
				const result = await world.verifier().verifySnapshot(world.bundle(), world.enforcement);
				expect(result.kind).toBe(kind);
				expect(world.store.finalizeCalls).toHaveLength(5);
			}
		});

		test("a rollback found while retrying is still refused", async () => {
			const world = overtaken((count) => count <= 2);
			const bytes = world.bundle(world.bundlePayload(snapshotObject(), { sequence: 2 }));
			world.store.beforeRead = () => {
				if (world.store.finalizeCalls.length === 2)
					seed(world, { highestSequence: 3, updatedAtMs: world.base + 1 });
			};
			expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual(
				refused("rollback_detected"),
			);
			expect(slotOf(world)?.highestSequence).toBe(3);
		});

		test("a store whose high-water moves backwards is not an unrelated check", async () => {
			const world = createWorld();
			world.store.highWaterMs = world.base + 900;
			world.store.beforeFinalize = async () => {
				world.store.highWaterMs--;
				return undefined;
			};
			expect(await world.verifier().verifySnapshot(world.bundle(), world.enforcement)).toEqual(
				refused("state_unavailable"),
			);
			expect(world.store.finalizeCalls).toHaveLength(2);
		});
	});

	test("a concurrent highWaterMs advance on another key conflicts finalize and refuses on retry", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const keyA = world.bundle(world.bundlePayload(snapshotObject("document:read")));
		world.store.beforeFinalize = async (count) => {
			if (count === 1) {
				// Another key's finalization advanced namespace highWaterMs past this verifier's clock
				// between its final read and its CAS commit.
				world.store.highWaterMs = world.base + 500_000;
			}
			return undefined;
		};
		expect(await verifier.verifySnapshot(keyA, world.enforcement)).toEqual(
			refused("clock_unqualified"),
		);
		expect(world.store.finalizeCalls).toHaveLength(1);
		expect(world.store.slots.size).toBe(0);
	});
});
