import { expect, test } from "bun:test";
import { pinContinuation } from "../src/membership-reconciliation-continuation.js";
const base = {
	deploymentId: "dep",
	restoreEpoch: "epoch",
	tenantId: "t",
	actorId: "alice",
	counter: "0",
	actorGeneration: "1",
	request: "item.read",
};
for (const scope of [
	{ ...base, kind: "accessible" },
	{ ...base, kind: "access" },
	{ ...base, kind: "owner" },
	{ ...base, kind: "strict" },
	{ ...base, kind: "subject-access", targetId: "alice", targetGeneration: "1" },
	{ ...base, kind: "audit", resourceId: "r", incarnation: "i" },
] as const)
	test(`${scope.kind} pins preflight, owning page and fresh release`, () => {
		const pin = pinContinuation(scope);
		const extension = pin.page(scope);
		expect(Object.isFrozen(extension)).toBe(true);
		expect(extension).toEqual([
			"rolebook/sharing/membership-cursor/v1",
			"dep",
			"epoch",
			"0",
			"1",
			...(scope.kind === "audit" ? ["i"] : scope.kind === "subject-access" ? ["1"] : []),
		]);
		pin.release(scope);
		expect(() => pin.release(scope)).toThrow();
		for (const change of [
			{ counter: "1" },
			{ actorGeneration: "2" },
			{ actorId: "ben" },
			{ tenantId: "other" },
			{ restoreEpoch: "other" },
			{ request: "item.write" },
			{ deploymentId: "x" },
			...(scope.kind === "audit" ? [{ incarnation: "different" }, { resourceId: "other" }] : []),
			...(scope.kind === "subject-access"
				? [{ targetGeneration: "2" }, { targetId: "other" }]
				: []),
		]) {
			const stale = pinContinuation(scope);
			expect(() => stale.page({ ...scope, ...change })).toThrow();
			expect(() => stale.page(scope)).toThrow();
			const page = pinContinuation(scope);
			page.page(scope);
			expect(() => page.release({ ...scope, ...change })).toThrow();
		}
		expect(() => pinContinuation({ ...scope, counter: "01" })).toThrow();
		expect(() => pinContinuation({ ...scope, actorGeneration: "0" })).toThrow();
	});
