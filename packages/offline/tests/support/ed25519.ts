import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	sign,
	verify,
} from "node:crypto";

// DER prefixes for raw Ed25519 keys (RFC 8410): SubjectPublicKeyInfo and PKCS #8.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface TestKey {
	readonly kid: string;
	readonly privateKey: KeyObject;
	readonly publicKey: Uint8Array;
}

function rawPublicKey(privateKey: KeyObject): Uint8Array {
	const der = createPublicKey(privateKey).export({ format: "der", type: "spki" });
	return new Uint8Array(der.subarray(SPKI_PREFIX.length));
}

export function generateKey(kid: string): TestKey {
	const { privateKey } = generateKeyPairSync("ed25519");
	return { kid, privateKey, publicKey: rawPublicKey(privateKey) };
}

export function keyFromSeed(kid: string, seedHex: string): TestKey {
	const privateKey = createPrivateKey({
		key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, "hex")]),
		format: "der",
		type: "pkcs8",
	});
	return { kid, privateKey, publicKey: rawPublicKey(privateKey) };
}

export function signBytes(key: TestKey, message: Uint8Array): Uint8Array {
	return new Uint8Array(sign(null, message, key.privateKey));
}

/**
 * TEST ADAPTER, not shipped: strict Ed25519 verification through node:crypto (OpenSSL). It
 * refuses wrong key or signature sizes rather than letting node:crypto guess.
 */
export const nodeEd25519 = {
	async verify(key32: Uint8Array, message: Uint8Array, signature64: Uint8Array): Promise<boolean> {
		if (key32.length !== 32 || signature64.length !== 64) return false;
		const publicKey = createPublicKey({
			key: Buffer.concat([SPKI_PREFIX, key32]),
			format: "der",
			type: "spki",
		});
		return verify(null, message, publicKey, signature64);
	},
};
