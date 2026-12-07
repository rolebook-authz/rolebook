import { describe, expect, test } from "bun:test";
import {
	type AuditCursorScope,
	createAuditCursorSealer,
	createCursorSealers,
	createListingCursorSealer,
	type ListingCursorScope,
} from "../src/cursors.js";
import {
	generateListingCursorKey,
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
} from "../src/index.js";

// The audit sealer mirrors the listing sealer (see listing-cursors.test.ts) with its own label,
// a two-byte length prefix, a 512-unit plaintext bound, and a resource-bound scope.

const scope: AuditCursorScope = Object.freeze({
	tenantId: "t1",
	subject: Object.freeze({ type: "user", id: "alice" }),
	resource: Object.freeze({ type: "project", id: "res-00001" }),
});
const listingScope: ListingCursorScope = Object.freeze({
	tenantId: "t1",
	subject: Object.freeze({ type: "user", id: "alice" }),
	type: "project",
	action: "read",
	permission: "project:read",
});
const position = JSON.stringify([1_735_689_600_000, "event-00001"]);

function rejects(open: () => unknown): void {
	let caught: unknown;
	try {
		open();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(InvalidCursorError);
	expect(caught).toMatchObject({ name: "InvalidCursorError", code: "INVALID_CURSOR" });
}

describe("sealed audit cursors", () => {
	test("round-trip any position up to the bound at one fixed length, never in the clear", () => {
		const sealer = createAuditCursorSealer(generateListingCursorKey());
		const positions = [
			"a",
			position,
			"x".repeat(MAX_AUDIT_CURSOR_LENGTH),
			"\uD800",
			"é漢😀",
			// Longer than a listing position, which the one-byte prefix could not hold.
			"y".repeat(300),
		];
		const sealed = positions.map((value) => sealer.seal(value, scope));
		expect(new Set(sealed.map((cursor) => cursor.length))).toEqual(new Set([1_423]));
		for (const [index, cursor] of sealed.entries()) {
			expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
			expect(cursor).not.toContain("event-");
			expect(Buffer.from(cursor, "base64url").includes(Buffer.from("event-", "utf16le"))).toBe(
				false,
			);
			expect(sealer.unseal(cursor, scope)).toBe(positions[index] as string);
		}
		// Sealing the same position twice yields unrelated cursors.
		expect(sealer.seal(position, scope)).not.toBe(sealer.seal(position, scope));
	});

	test("refuse to seal a position that is empty, too long, or not a string", () => {
		const sealer = createAuditCursorSealer(undefined);
		for (const invalid of ["", "x".repeat(MAX_AUDIT_CURSOR_LENGTH + 1), 42]) {
			expect(() => sealer.seal(invalid as string, scope)).toThrow(RangeError);
		}
	});

	test("reject tampered, truncated, oversized, and malformed cursors", () => {
		const sealer = createAuditCursorSealer(generateListingCursorKey());
		const cursor = sealer.seal(position, scope);
		for (let index = 0; index < cursor.length; index += 1) {
			const replacement = cursor[index] === "A" ? "B" : "A";
			rejects(() =>
				sealer.unseal(`${cursor.slice(0, index)}${replacement}${cursor.slice(index + 1)}`, scope),
			);
		}
		const otherVersion = Buffer.from(cursor, "base64url");
		otherVersion[0] = 2;
		for (const invalid of [
			cursor.slice(0, -1),
			cursor.slice(1),
			`${cursor}A`,
			`${cursor}=`,
			cursor.replace(/[A-Za-z]/, "+"),
			"A".repeat(2_049),
			otherVersion.toString("base64url"),
			position,
			"",
			null,
			42,
			{ toString: () => cursor },
		]) {
			rejects(() => sealer.unseal(invalid, scope));
		}
		expect(sealer.unseal(cursor, scope)).toBe(position);
	});

	test("are bound to the tenant, actor, resource type, and resource ID they were issued for", () => {
		const sealer = createAuditCursorSealer(generateListingCursorKey());
		const cursor = sealer.seal(position, scope);
		for (const other of [
			{ ...scope, tenantId: "t2" },
			{ ...scope, subject: { type: "user", id: "bob" } },
			{ ...scope, subject: { type: "service", id: "alice" } },
			{ ...scope, resource: { type: "folder", id: "res-00001" } },
			{ ...scope, resource: { type: "project", id: "res-00002" } },
		]) {
			rejects(() => sealer.unseal(cursor, other));
		}
		expect(sealer.unseal(cursor, { ...scope })).toBe(position);
	});

	test("never open as a listing cursor, nor a listing cursor as an audit cursor", () => {
		const key = generateListingCursorKey();
		const { listing, audit } = createCursorSealers(key);
		const auditCursor = audit.seal("res-00001", scope);
		const listingCursor = listing.seal("res-00001", listingScope);
		rejects(() => listing.unseal(auditCursor, listingScope));
		rejects(() => audit.unseal(listingCursor, scope));
		// The same secret backs both, each under its own label: separate sealers open their own.
		expect(createListingCursorSealer(key).unseal(listingCursor, listingScope)).toBe("res-00001");
		expect(createAuditCursorSealer(key).unseal(auditCursor, scope)).toBe("res-00001");
		// The default per-instance secret is shared by the pair, yet the labels still separate them.
		const generated = createCursorSealers(undefined);
		rejects(() => generated.audit.unseal(generated.listing.seal("res-00001", listingScope), scope));
		expect(generated.audit.unseal(generated.audit.seal(position, scope), scope)).toBe(position);
	});

	test("continue under a shared key and rotate through an ordered key list", () => {
		const oldKey = generateListingCursorKey();
		const newKey = generateListingCursorKey();
		const issued = createAuditCursorSealer(oldKey).seal(position, scope);
		expect(createAuditCursorSealer(oldKey).unseal(issued, scope)).toBe(position);
		rejects(() => createAuditCursorSealer(undefined).unseal(issued, scope));
		rejects(() => createAuditCursorSealer(newKey).unseal(issued, scope));
		const rotated = createAuditCursorSealer([newKey, oldKey]);
		expect(rotated.unseal(issued, scope)).toBe(position);
		const resealed = rotated.seal(position, scope);
		rejects(() => createAuditCursorSealer(oldKey).unseal(resealed, scope));
		expect(createAuditCursorSealer(newKey).unseal(resealed, scope)).toBe(position);
		rejects(() => createAuditCursorSealer([newKey]).unseal(issued, scope));
	});

	test("validate keys exactly as listing cursors do", () => {
		expect(() => createAuditCursorSealer("a".repeat(32))).toThrow(
			"Listing cursor keys given as a string must come from generateListingCursorKey()",
		);
		expect(() => createAuditCursorSealer(new Uint8Array(31))).toThrow(
			"Listing cursor keys must contain at least 32 bytes",
		);
		expect(() => createAuditCursorSealer(new Uint8Array(64))).toThrow(
			"Listing cursor keys must be random; use generateListingCursorKey() to create one",
		);
		expect(() => createAuditCursorSealer([])).toThrow(
			"listingCursorKey must be one key or a list of 1 to 8 keys",
		);
	});
});
