import { describe, expect, test } from "bun:test";
import {
	acquireManagedLocks,
	isPostgresWaitTimeout,
	ProtectedWriteTimeoutError,
} from "../src/protected-authority.js";

function sqlError(code: string): Error {
	return Object.assign(new Error(`SQLSTATE ${code}`), { code });
}

describe("managed table-lock waits that reach the protected lifetime", () => {
	for (const code of ["55P03", "57014"]) {
		test(`SQLSTATE ${code} becomes ProtectedWriteTimeoutError with the driver error as cause`, async () => {
			const driverError = sqlError(code);
			const failure = await acquireManagedLocks(async () => {
				throw driverError;
			}).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(ProtectedWriteTimeoutError);
			expect(failure).toMatchObject({ code: "PROTECTED_WRITE_TIMEOUT" });
			expect((failure as Error).cause).toBe(driverError);
		});
	}

	test("a timeout an ORM wrapped as the error's cause is recognized, within the depth bound", () => {
		const wrap = (depth: number) => {
			let error: unknown = sqlError("55P03");
			for (let level = 0; level < depth; level += 1)
				error = new Error(`wrapper ${level}`, { cause: error });
			return error;
		};
		expect(isPostgresWaitTimeout(wrap(1))).toBe(true);
		expect(isPostgresWaitTimeout(wrap(8))).toBe(true);
		expect(isPostgresWaitTimeout(wrap(9))).toBe(false);
		const cyclic = new Error("cyclic");
		(cyclic as { cause?: unknown }).cause = cyclic;
		expect(isPostgresWaitTimeout(cyclic)).toBe(false);
		expect(isPostgresWaitTimeout(undefined)).toBe(false);
	});

	test("other errors pass through unchanged and a granted lock resolves", async () => {
		for (const error of [sqlError("40001"), sqlError("40P01"), new TypeError("unsupported")]) {
			await expect(
				acquireManagedLocks(async () => {
					throw error;
				}),
			).rejects.toBe(error);
		}
		let locked = false;
		await acquireManagedLocks(async () => {
			locked = true;
		});
		expect(locked).toBe(true);
	});

	test("the timeout error keeps its no-argument form for the JavaScript deadline", () => {
		const error = new ProtectedWriteTimeoutError();
		expect(error.code).toBe("PROTECTED_WRITE_TIMEOUT");
		expect(error.cause).toBeUndefined();
	});
});
