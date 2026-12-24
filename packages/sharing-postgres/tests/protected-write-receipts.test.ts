import { describe, expect, test } from "bun:test";
import { createPostgresProtectedWriteReceipts } from "../src/index.js";
import { bindProtectedReceiptRoute } from "../src/protected-write-receipts.js";

const scope = { tenantId: "tenant", actor: { type: "user", id: "alice" } };
const runKey = `agrun.v1.${"a".repeat(128)}`;

function route() {
	const routed: string[] = [];
	const token = bindProtectedReceiptRoute({
		resourceType: "document",
		tablePrefix: "doc",
		environmentId: "test",
		routedOutcomeLookup: async (_scope, idempotencyKey) => {
			routed.push(idempotencyKey);
			return undefined;
		},
	});
	return {
		routed,
		scoped: createPostgresProtectedWriteReceipts({ receiptRoute: token }).forScope(scope),
	};
}

describe("protected write receipt lookup", () => {
	test("reads idempotencyKey once before validating and routing", async () => {
		const { routed, scoped } = route();
		let reads = 0;
		const input = {
			get idempotencyKey() {
				reads += 1;
				return `sample-${reads}`;
			},
		};
		expect(await scoped.lookup(input)).toBeUndefined();
		expect(reads).toBe(1);
		expect(routed).toEqual(["sample-1"]);

		reads = 0;
		const swap = {
			get idempotencyKey() {
				reads += 1;
				return reads === 1 ? "valid-key" : runKey;
			},
		};
		expect(await scoped.lookup(swap)).toBeUndefined();
		expect(reads).toBe(1);
		expect(routed).toEqual(["sample-1", "valid-key"]);
	});

	test("rejects invalid keys as a promise without routing", async () => {
		const { routed, scoped } = route();
		for (const idempotencyKey of ["", "bad\0key", "a".repeat(129), runKey]) {
			const promise = scoped.lookup({ idempotencyKey });
			expect(promise).toBeInstanceOf(Promise);
			await expect(promise).rejects.toThrow("Invalid receipt idempotency key");
		}
		let reads = 0;
		const invalid = {
			get idempotencyKey() {
				reads += 1;
				return runKey;
			},
		};
		const promise = scoped.lookup(invalid);
		expect(promise).toBeInstanceOf(Promise);
		await expect(promise).rejects.toThrow("Invalid receipt idempotency key");
		expect(reads).toBe(1);
		expect(routed).toEqual([]);
	});
});
