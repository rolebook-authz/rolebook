/**
 * Every inherited-access case closes its fixture exactly once, and a failing `close()` never hides
 * why the case itself failed. The fixtures are fakes: these tests check the runner, not an adapter.
 */
import { describe, expect, test } from "bun:test";
import {
	sharingInheritanceContract,
	type SharingInheritanceContractFactory,
	type SharingInheritanceContractFixture,
} from "../src/index.js";

const dualFailureMessage = "Inheritance contract case and fixture cleanup both failed";

/** A failure is boxed so that `undefined` can be thrown too. */
type Failure = { readonly error: unknown };

/** Answers exactly what the case "inherits a role granted on the parent folder" expects. */
const passingSharing = {
	forTenant: ({ actor }: { readonly actor: { readonly id: string } }) => ({
		execute: async () => ({ ok: true }),
		authorize: async () => ({ allowed: actor.id === "alice" }),
		describeAccess: async () => ({
			ok: true,
			access: {
				inherited: [
					{
						from: { type: "folder", id: "f1" },
						depth: 1,
						subject: { type: "user", id: "alice" },
						role: "editor",
					},
				],
			},
		}),
	}),
};

/** Runs one contract case over a fake fixture; `rejection` is undefined when the case passes. */
async function runCase(failures: {
	readonly creation?: Failure;
	readonly body?: Failure;
	readonly close?: Failure;
}): Promise<{ readonly rejection: Failure | undefined; readonly closes: number }> {
	let closes = 0;
	const fixture = {
		sharing: passingSharing,
		async create() {
			if (failures.body) throw failures.body.error;
		},
		async close() {
			closes += 1;
			if (failures.close) throw failures.close.error;
		},
	} as unknown as SharingInheritanceContractFixture;
	const factory: SharingInheritanceContractFactory = {
		async create() {
			if (failures.creation) throw failures.creation.error;
			return fixture;
		},
	};
	const contractCase = sharingInheritanceContract(factory).find(
		({ name }) => name === "inherits a role granted on the parent folder",
	);
	if (!contractCase) throw new Error("The contract case these tests run is missing.");
	const rejection = await contractCase.run().then(
		() => undefined,
		(error: unknown): Failure => ({ error }),
	);
	return { rejection, closes };
}

function expectDualFailure(
	rejection: Failure | undefined,
	bodyError: unknown,
	closeError: unknown,
): void {
	const error = rejection?.error;
	if (!(error instanceof AggregateError)) throw new Error("Expected an AggregateError.");
	expect(error.message).toBe(dualFailureMessage);
	expect(error.errors).toHaveLength(2);
	expect(error.errors[0]).toBe(bodyError);
	expect(error.errors[1]).toBe(closeError);
	expect(Object.hasOwn(error, "cause")).toBe(true);
	expect(error.cause).toBe(bodyError);
}

describe("inherited-access case cleanup", () => {
	test("a creation failure is passed on unchanged and nothing is closed", async () => {
		const creationError = new Error("creation failed");
		const { rejection, closes } = await runCase({ creation: { error: creationError } });
		expect(rejection?.error).toBe(creationError);
		expect(closes).toBe(0);
	});

	test("a passing case closes its fixture once", async () => {
		const { rejection, closes } = await runCase({});
		expect(rejection).toBeUndefined();
		expect(closes).toBe(1);
	});

	test("a case failure is passed on unchanged after one close", async () => {
		const bodyError = new Error("case failed");
		const { rejection, closes } = await runCase({ body: { error: bodyError } });
		expect(rejection?.error).toBe(bodyError);
		expect(closes).toBe(1);
	});

	test("a case that throws undefined still fails", async () => {
		const { rejection, closes } = await runCase({ body: { error: undefined } });
		expect(rejection).toBeDefined();
		expect(rejection?.error).toBeUndefined();
		expect(closes).toBe(1);
	});

	test("a close failure after a passing case is passed on unchanged", async () => {
		const closeError = new Error("close failed");
		const { rejection, closes } = await runCase({ close: { error: closeError } });
		expect(rejection?.error).toBe(closeError);
		expect(closes).toBe(1);
	});

	test("a case failure and a close failure are both reported, the case first", async () => {
		const bodyError = new Error("case failed");
		const closeError = new Error("close failed");
		const { rejection, closes } = await runCase({
			body: { error: bodyError },
			close: { error: closeError },
		});
		expectDualFailure(rejection, bodyError, closeError);
		expect(closes).toBe(1);
	});

	test("a case that throws undefined is still reported beside a close failure", async () => {
		const closeError = new Error("close failed");
		const { rejection, closes } = await runCase({
			body: { error: undefined },
			close: { error: closeError },
		});
		expectDualFailure(rejection, undefined, closeError);
		expect(closes).toBe(1);
	});
});
