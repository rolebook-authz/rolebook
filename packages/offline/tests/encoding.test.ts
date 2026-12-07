import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { decodeBase64Url, encodeBase64Url, sameBytes } from "../src/bytes.js";
import { Refusal } from "../src/failure.js";
import { parseManifest } from "../src/manifest.js";
import { deriveSnapshotKey, parseSnapshot, snapshotContentSha256 } from "../src/snapshot.js";
import { MANIFEST, POLICY, snapshotKeyOf, snapshotObject } from "./support/world.js";

const sha256Hex = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

describe("canonical unpadded base64url", () => {
	test("RFC 4648 vectors, without padding", () => {
		const vectors: [string, string][] = [
			["", ""],
			["f", "Zg"],
			["fo", "Zm8"],
			["foo", "Zm9v"],
			["foob", "Zm9vYg"],
			["fooba", "Zm9vYmE"],
			["foobar", "Zm9vYmFy"],
		];
		for (const [plain, encoded] of vectors) {
			expect(encodeBase64Url(new TextEncoder().encode(plain))).toBe(encoded);
			expect(Buffer.from(decodeBase64Url(encoded) ?? []).toString("latin1")).toBe(plain);
		}
		expect(encodeBase64Url(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
	});

	test("padding, foreign alphabets, impossible lengths and unused bits are refused", () => {
		for (const text of ["Zg==", "Zm9v=", "+/8", "Zh", "Zm9", "Z", "Zm9vY", "Zm 9v", "Zm9v\n", "é"])
			expect(decodeBase64Url(text)).toBeUndefined();
		// Zm9 has nonzero unused bits ("fo" is Zm8); a decoder that ignores them would accept it.
		expect(Buffer.from("Zm9", "base64url").toString("latin1")).toBe("fo");
	});

	test("byte comparison", () => {
		expect(sameBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
		expect(sameBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
		expect(sameBytes(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
	});
});

describe("snapshotKey exact byte encoding (regression fixture)", () => {
	const PREFIX = "726f6c65626f6f6b2d736e617073686f742d6b65792d763100"; // "rolebook-snapshot-key-v1" 0x00
	const fixtureNoField = [
		PREFIX,
		"00000004",
		"75736572", // user
		"00000002",
		"7531", // u1
		"00000008",
		"646f63756d656e74", // document
		"00000002",
		"6431", // d1
		"0000000d",
		"646f63756d656e743a72656164", // document:read
		"00",
	].join("");
	const fixtureField = [
		PREFIX,
		"00000004",
		"75736572",
		"00000003",
		"c3a931", // "é1": two UTF-8 bytes for one UTF-16 unit
		"00000008",
		"646f63756d656e74",
		"00000002",
		"6431",
		"0000000f",
		"646f63756d656e743a757064617465", // document:update
		"01",
		"00000005",
		"7469746c65", // field "title"
	].join("");

	test("absent field encodes 0x00", () => {
		const key = deriveSnapshotKey(parseSnapshot(JSON.parse(JSON.stringify(snapshotObject()))));
		expect(key).toBe(sha256Hex(Buffer.from(fixtureNoField, "hex")));
		expect(key).toBe(snapshotKeyOf("user", "u1", "document", "d1", "document:read"));
	});

	test("present field encodes 0x01 and a UTF-8 byte length prefix", () => {
		const snapshot = snapshotObject("document:update");
		const binding = snapshot.binding as Record<string, unknown>;
		const variant = {
			...snapshot,
			binding: { ...binding, subject: { type: "user", id: "é1" } },
			request: { permission: "document:update", field: "title" },
		};
		const key = deriveSnapshotKey(parseSnapshot(JSON.parse(JSON.stringify(variant))));
		expect(key).toBe(sha256Hex(Buffer.from(fixtureField, "hex")));
		// A field equal to the empty-field marker cannot collide with an absent field.
		const empty = { ...snapshot, request: { permission: "document:update", field: "" } };
		expect(deriveSnapshotKey(parseSnapshot(JSON.parse(JSON.stringify(empty))))).not.toBe(
			deriveSnapshotKey(parseSnapshot(JSON.parse(JSON.stringify(snapshot)))),
		);
	});
});

describe("manifest and content digests (regression fixtures)", () => {
	test("the manifest digest is SHA-256 of its Core canonical JSON, keys sorted", () => {
		const canonical = [
			'{"id":"manifest-1","maxFactAgeMs":3600000,"optional":[',
			'{"class":"principals","paths":["$present"]},',
			'{"class":"context","paths":["$present"]},',
			'{"class":"resource_attributes","paths":["$present"]}],"required":[',
			'{"class":"subject","paths":["$present"]},',
			'{"class":"assignments","paths":["$present"]},',
			'{"class":"resource","paths":["$present"]},',
			'{"class":"ancestors","paths":["$present"]}]}',
		].join("");
		expect(parseManifest(JSON.parse(JSON.stringify(MANIFEST)), "malformed_bundle").digest).toBe(
			sha256Hex(canonical),
		);
	});

	test("the content digest excludes metadata and ignores member order and whitespace", () => {
		const snapshot = snapshotObject();
		const reordered = {
			request: snapshot.request,
			resource: snapshot.resource,
			binding: snapshot.binding,
			policy: POLICY,
		};
		const a = snapshotContentSha256(parseSnapshot(JSON.parse(JSON.stringify(snapshot))));
		const b = snapshotContentSha256(parseSnapshot(JSON.parse(JSON.stringify(reordered, null, 2))));
		expect(a).toBe(b);
		const changed = { ...snapshot, request: { permission: "document:update" } };
		expect(snapshotContentSha256(parseSnapshot(JSON.parse(JSON.stringify(changed))))).not.toBe(a);
	});

	test("parse helpers refuse with typed reasons", () => {
		try {
			parseManifest(null, "trust_unavailable");
			throw new Error("unreachable");
		} catch (error) {
			expect(error instanceof Refusal && error.reason).toBe("trust_unavailable");
		}
	});
});
