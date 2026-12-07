import { describe, expect, test } from "bun:test";
import { bindPostgresManagedDescriptor } from "../src/managed-write.js";

const context = {
	descriptor: {
		table: ["app", "document"],
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingRevisionColumn: "rolebook_sharing_revision",
	},
	ownerTable: '"document_rolebook_owner"',
	memberTable: '"document_rolebook_member"',
} as never;
const descriptor = () => ({
	target: {
		schema: "app",
		table: "document",
		userColumns: [
			"tenant_id",
			"id",
			"version",
			"title",
			"flag",
			"rank",
			"rolebook_sharing_revision",
		],
	},
	fields: [
		{ field: "title", column: "title", codec: "text" as const },
		{ field: "flag", column: "flag", codec: "boolean" as const, nullable: true },
		{ field: "rank", column: "rank", codec: "safe-integer" as const, nullable: true },
	],
});
const input = () => ({
	resource: { type: "document", id: "doc" },
	action: "update",
	incarnationId: "inc",
	idempotencyKey: "key",
	expectedVersion: "1",
	postVersion: "2",
	patch: { title: "next" },
});

describe("managed PostgreSQL descriptor capture", () => {
	test("captures an immutable, sorted typed patch", () => {
		const bound = bindPostgresManagedDescriptor(context, descriptor());
		const request = { ...input(), patch: { rank: 7, flag: null, title: "next" } };
		const captured = bound.capture(request);
		request.patch.title = "mutated";
		expect(captured.fields.map((field) => field.field)).toEqual(["flag", "rank", "title"]);
		expect(captured.values).toEqual([null, 7, "next"]);
		expect(Object.isFrozen(captured)).toBe(true);
		expect((captured.intent.payload as { entries: readonly unknown[] }).entries).toContainEqual([
			"title",
			"text",
			"next",
		]);
	});

	test("rejects malformed descriptors and reserved mappings", () => {
		expect(() =>
			bindPostgresManagedDescriptor(context, {
				...descriptor(),
				target: { ...descriptor().target, table: "other" },
			}),
		).toThrow();
		expect(() =>
			bindPostgresManagedDescriptor(context, {
				...descriptor(),
				target: { ...descriptor().target, userColumns: ["tenant_id", "id", "version"] },
			}),
		).toThrow();
		expect(() =>
			bindPostgresManagedDescriptor(context, {
				...descriptor(),
				fields: [{ field: "title", column: "version", codec: "text" }],
			}),
		).toThrow();
		expect(() =>
			bindPostgresManagedDescriptor(context, {
				...descriptor(),
				fields: [
					{ field: "Title", column: "title", codec: "text" },
					{ field: "title", column: "flag", codec: "boolean" },
				],
			}),
		).toThrow();
	});

	test("rejects hidden properties, accessors, symbols, malformed Unicode and invalid scalars", () => {
		const bound = bindPostgresManagedDescriptor(context, descriptor());
		const hidden = input();
		Object.defineProperty(hidden, "hidden", { value: 1 });
		expect(() => bound.capture(hidden)).toThrow();
		const accessor = input();
		Object.defineProperty(accessor.patch, "title", { enumerable: true, get: () => "x" });
		expect(() => bound.capture(accessor)).toThrow();
		const symbol = input();
		Object.defineProperty(symbol.patch, Symbol("x"), { value: "x", enumerable: true });
		expect(() => bound.capture(symbol)).toThrow();
		expect(() => bound.capture({ ...input(), patch: { title: "\ud800" } })).toThrow();
		expect(() => bound.capture({ ...input(), patch: {} })).toThrow();
		expect(() => bound.capture({ ...input(), patch: { rank: 1.5 } })).toThrow();
		expect(() => bound.capture({ ...input(), patch: { flag: null, title: null } })).toThrow();
		expect(() => bound.capture({ ...input(), expectedVersion: "1", postVersion: "1" })).toThrow();
	});
});
