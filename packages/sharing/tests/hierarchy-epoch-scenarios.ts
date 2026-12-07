import { expect } from "bun:test";
import {
	createRestoreEpochAuthority,
	toHierarchyEpochProvider,
	type HierarchyEpochProvider,
} from "@rolebook/sharing";

export async function exerciseEpochRotation(
	tenant: string,
	rotate: (provider: HierarchyEpochProvider) => Promise<{ status: string }>,
	epoch: () => Promise<unknown>,
) {
	const old = await epoch();
	const provider = (
		scope = tenant,
		restoreEpoch = "epoch-2",
		firstSequence = "2",
		now = () => 10,
	) => {
		const authority = {
			application: "app",
			environment: "prod",
			tenant: scope,
			authoritySet: "sharing",
		};
		const source = createRestoreEpochAuthority(
			{
				async read() {
					return {
						lease: {
							authority,
							restoreEpoch,
							epochSequence: "2",
							generation: "1",
							observedAtMs: 10,
							expiresAtMs: 20,
						},
						highWater: "2",
						epochAtHighWater: restoreEpoch,
						firstSequenceForEpoch: firstSequence,
					};
				},
			},
			() => 10,
		);
		return toHierarchyEpochProvider({ authority, source, now });
	};
	let reads = 0;
	for (const invalid of [
		provider("other"),
		provider(tenant, "other"),
		provider(tenant, "epoch-2", "1"),
		provider(tenant, "epoch-2", "2", () => (++reads < 4 ? 10 : 20)),
	]) {
		const outcome = await rotate(invalid).catch((error: unknown) => error);
		expect(outcome).toMatchObject({ reason: "epoch_unavailable" });
		expect(await epoch()).toBe(old);
	}
	expect(reads).toBe(4);
	expect(await rotate(provider())).toMatchObject({ status: "rotated" });
	expect(await epoch()).toBe("epoch-2");
}
