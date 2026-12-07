import { describe, expect, test } from "bun:test";
import {
	ASSIGNMENT_SNAPSHOT,
	POLICY_SNAPSHOT,
	permission,
	RUNTIME_SNAPSHOT,
	type SnapshotLimits,
	snapshot,
} from "../src/internal/input";

function recordWithNodes(keyCount: number, totalItems: number, arrayLimit: number) {
	let remaining = totalItems;
	return Object.fromEntries(
		Array.from({ length: keyCount }, (_, index) => {
			const length = Math.min(remaining, arrayLimit);
			remaining -= length;
			return [`key${index}`, Array.from({ length }, () => true)];
		}),
	);
}

function nested(depth: number): unknown {
	let value: unknown = true;
	for (let index = 0; index < depth; index++) value = { child: value };
	return value;
}

function expectSnapshotBoundaries(
	limits: SnapshotLimits,
	keyLimit: number,
	arrayLimit: number,
	nodeLimit: number,
) {
	expect(() =>
		snapshot(
			Array.from({ length: arrayLimit }, () => true),
			limits,
		),
	).not.toThrow();
	expect(() =>
		snapshot(
			Array.from({ length: arrayLimit + 1 }, () => true),
			limits,
		),
	).toThrow();

	const keys = Object.fromEntries(
		Array.from({ length: keyLimit }, (_, index) => [`key${index}`, true]),
	);
	expect(() => snapshot(keys, limits)).not.toThrow();
	expect(() => snapshot({ ...keys, overflow: true }, limits)).toThrow();

	const exactNodes = recordWithNodes(keyLimit, nodeLimit - keyLimit - 1, arrayLimit);
	const overNodes = recordWithNodes(keyLimit, nodeLimit - keyLimit, arrayLimit);
	expect(() => snapshot(exactNodes, limits)).not.toThrow();
	expect(() => snapshot(overNodes, limits)).toThrow();
}

describe("v4 snapshot limits", () => {
	test("enforces every exact runtime snapshot boundary", () => {
		expectSnapshotBoundaries(RUNTIME_SNAPSHOT, 64, 128, 1_024);
	});

	test("enforces every exact assignment snapshot boundary", () => {
		expectSnapshotBoundaries(ASSIGNMENT_SNAPSHOT, 64, 256, 4_096);
	});

	test("enforces every exact policy snapshot boundary", () => {
		// 129 keys: one above the 128-entry role and resource maps, which enforce their own counts.
		expectSnapshotBoundaries(POLICY_SNAPSHOT, 129, 4_096, 32_768);
	});

	test("enforces exact depth and string boundaries", () => {
		expect(() => snapshot(nested(16))).not.toThrow();
		expect(() => snapshot(nested(17))).toThrow();
		expect(() => snapshot(nested(54), POLICY_SNAPSHOT)).not.toThrow();
		expect(() => snapshot(nested(55), POLICY_SNAPSHOT)).toThrow();
		expect(() => snapshot("x".repeat(512))).not.toThrow();
		expect(() => snapshot("x".repeat(513))).toThrow();
	});

	test("accepts the longest concrete permission and rejects the next character", () => {
		const resourceType = `R${"r".repeat(127)}`;
		const action = `A${"a".repeat(127)}`;
		const atLimit = `${resourceType}:${action}`;
		const overLimit = `${resourceType}:${action}a`;

		expect(atLimit).toHaveLength(257);
		expect(permission(atLimit, false)).toBe(true);
		expect(permission(overLimit, false)).toBe(false);
	});
});
