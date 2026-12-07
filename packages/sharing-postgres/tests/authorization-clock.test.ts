import { expect, test } from "bun:test";
import { captureAuthorizationDecisionMetadata } from "@rolebook/sharing";
import {
	readPostgresAuthorizationClock,
	readPostgresSealTime,
} from "../src/authorization-clock.js";
import {
	asSerializablePostgresTransaction,
	type ParameterizedSqlExecutor,
	type SqlRow,
} from "../src/sql.js";

test("large PostgreSQL xid lists produce bounded D2a-compatible snapshot evidence", async () => {
	const raw = `1:999:${Array.from({ length: 2000 }, (_, i) => 1000000 + i).join(",")}`;
	const executor: ParameterizedSqlExecutor = {
		async query<T extends SqlRow>() {
			return {
				rows: [
					{
						isolation: "serializable",
						snapshot_id: raw,
						evaluated_at: new Date("2026-11-08T00:00:00.000Z"),
						observed_at: new Date("2026-11-08T00:00:00.001Z"),
					},
				] as unknown as T[],
				rowCount: 1,
			};
		},
		async transaction() {
			throw new Error("must not open a transaction");
		},
	};
	const clock = await readPostgresAuthorizationClock(asSerializablePostgresTransaction(executor));
	expect(clock.snapshotId).toMatch(/^pg-sha256:[a-f0-9]{64}$/);
	expect(
		(await readPostgresAuthorizationClock(asSerializablePostgresTransaction(executor))).snapshotId,
	).toBe(clock.snapshotId);
	expect(
		captureAuthorizationDecisionMetadata({
			schemaVersion: 1,
			scopeId: "scope",
			authorityEpoch: "epoch",
			policyVersion: "v1",
			revisions: [{ domain: "policy", scope: "env", revision: "1" }],
			evaluatedAt: clock.evaluatedAt,
			consistency: {
				mode: "consistentLocalSnapshot",
				snapshotId: clock.snapshotId,
				snapshotObservedAt: clock.snapshotObservedAt,
			},
		}).consistency.mode,
	).toBe("consistentLocalSnapshot");
});

function transactionReturning(rows: readonly SqlRow[]) {
	return asSerializablePostgresTransaction({
		async query<T extends SqlRow>() {
			return { rows: rows as readonly T[], rowCount: rows.length };
		},
		async transaction() {
			throw new Error("must use the caller's transaction");
		},
	});
}

const validClockRow = {
	isolation: "serializable",
	snapshot_id: "1:2:",
	evaluated_at: new Date("2026-11-08T00:00:00.000Z"),
	observed_at: new Date("2026-11-08T00:00:00.001Z"),
};

test("clock refuses missing or ambiguous rows and non-serializable adapter isolation", async () => {
	for (const rows of [
		[],
		[validClockRow, validClockRow],
		[{ ...validClockRow, isolation: "read committed" }],
		[{ ...validClockRow, isolation: undefined }],
	]) {
		await expect(readPostgresAuthorizationClock(transactionReturning(rows))).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
			reason: "unsupported_isolation",
		});
	}
});

test("clock cannot produce evidence from missing or non-string snapshot identifiers", async () => {
	for (const snapshot_id of [undefined, null, "", 123]) {
		await expect(
			readPostgresAuthorizationClock(transactionReturning([{ ...validClockRow, snapshot_id }])),
		).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
			reason: "dependency_unavailable",
		});
	}
});

test("clock rejects malformed driver timestamps instead of inventing evaluation evidence", async () => {
	for (const field of ["evaluated_at", "observed_at"]) {
		for (const value of [undefined, null, "2026-11-08T00:00:00.000Z", new Date(Number.NaN)]) {
			await expect(
				readPostgresAuthorizationClock(
					transactionReturning([{ ...validClockRow, [field]: value }]),
				),
			).rejects.toMatchObject({
				code: "CONSISTENCY_UNAVAILABLE",
				reason: "dependency_unavailable",
			});
		}
	}
});

test("seal time requires exactly one valid database timestamp", async () => {
	const sealed_at = new Date("2026-11-08T00:00:00.100Z");
	for (const rows of [
		[],
		[{ sealed_at }, { sealed_at }],
		[{}],
		[{ sealed_at: "2026-11-08T00:00:00.100Z" }],
		[{ sealed_at: new Date(Number.NaN) }],
	]) {
		await expect(readPostgresSealTime(transactionReturning(rows))).rejects.toMatchObject({
			code: "CONSISTENCY_UNAVAILABLE",
			reason: "dependency_unavailable",
		});
	}
	expect(await readPostgresSealTime(transactionReturning([{ sealed_at }]))).toBe(
		"2026-11-08T00:00:00.100Z",
	);
});
