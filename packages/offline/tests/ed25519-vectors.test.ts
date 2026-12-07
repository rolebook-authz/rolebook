import { describe, expect, test } from "bun:test";
import { decodeBase64Url } from "../src/bytes.js";
import { keyFromSeed, nodeEd25519, signBytes } from "./support/ed25519.js";

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));

// RFC 8032, section 7.1, TEST 1 and TEST 2: independently published Ed25519 vectors.
const RFC8032 = [
	{
		secret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
		public: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
		message: "",
		signature:
			"e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
	},
	{
		secret: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
		public: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
		message: "72",
		signature:
			"92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
	},
];

describe("Ed25519 test adapter against published vectors", () => {
	test.each(RFC8032)("RFC 8032 vector verifies and tampering fails", async (vector) => {
		const key = keyFromSeed("vector", vector.secret);
		expect(Buffer.from(key.publicKey).toString("hex")).toBe(vector.public);
		const message = hex(vector.message);
		const signature = hex(vector.signature);
		expect(Buffer.from(signBytes(key, message)).toString("hex")).toBe(vector.signature);
		expect(await nodeEd25519.verify(hex(vector.public), message, signature)).toBe(true);
		const flipped = signature.slice();
		flipped[0] = (flipped[0] ?? 0) ^ 1;
		expect(await nodeEd25519.verify(hex(vector.public), message, flipped)).toBe(false);
		const otherMessage = new Uint8Array([...message, 0]);
		expect(await nodeEd25519.verify(hex(vector.public), otherMessage, signature)).toBe(false);
		expect(await nodeEd25519.verify(hex(vector.public).slice(1), message, signature)).toBe(false);
	});

	test("RFC 8037 appendix A.4 EdDSA JWS verifies over its exact signing input", async () => {
		const jws =
			"eyJhbGciOiJFZERTQSJ9.RXhhbXBsZSBvZiBFZDI1NTE5IHNpZ25pbmc.hgyY0il_MGCjP0JzlnLWG1PPOt7-09PGcvMg3AIbQR6dWbhijcNR4ki4iylGjg5BhVsPt9g7sVvpAr_MuM0KAg";
		const [header = "", payload = "", signature = ""] = jws.split(".");
		const key = decodeBase64Url("11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo");
		const sig = decodeBase64Url(signature);
		expect(key?.length).toBe(32);
		expect(sig?.length).toBe(64);
		expect(new TextDecoder().decode(decodeBase64Url(payload))).toBe("Example of Ed25519 signing");
		const input = new TextEncoder().encode(`${header}.${payload}`);
		expect(await nodeEd25519.verify(key ?? new Uint8Array(), input, sig ?? new Uint8Array())).toBe(
			true,
		);
		const tampered = new TextEncoder().encode(`${header}.${payload}x`);
		expect(
			await nodeEd25519.verify(key ?? new Uint8Array(), tampered, sig ?? new Uint8Array()),
		).toBe(false);
	});
});
