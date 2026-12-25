import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import type { CredentialVerifier, CredentialVerifierInput } from "../src/index.js";
import {
	createJwksCredentialVerifier,
	type JwksAlgorithm,
	type JwksCredentialVerifierOptions,
} from "../src/jwks.js";
import {
	checkPath,
	cleanup,
	deferred,
	envelope,
	json,
	post,
	send,
	setup,
	sleep,
} from "./helpers.js";

afterEach(cleanup);

const subtle = crypto.subtle;
const NOW = 1_800_000_000_000;
const ISS = "https://issuer.example.test/";
const AUD = "rolebook-decisions";
const TEXT = new TextEncoder();

interface Signer {
	readonly alg: JwksAlgorithm;
	readonly kid: string;
	readonly privateKey: CryptoKey;
	readonly params: AlgorithmIdentifier | EcdsaParams;
	readonly jwk: JsonWebKey;
}

async function signer(
	alg: JwksAlgorithm,
	kid: string,
	generate: RsaHashedKeyGenParams | EcKeyGenParams | AlgorithmIdentifier,
	params: AlgorithmIdentifier | EcdsaParams,
): Promise<Signer> {
	const pair = (await subtle.generateKey(generate, true, ["sign", "verify"])) as CryptoKeyPair;
	const jwk = { ...(await subtle.exportKey("jwk", pair.publicKey)), kid };
	return { alg, kid, privateKey: pair.privateKey, params, jwk };
}

const rsaParams = (modulusLength: number): RsaHashedKeyGenParams => ({
	name: "RSASSA-PKCS1-v1_5",
	modulusLength,
	publicExponent: new Uint8Array([1, 0, 1]),
	hash: "SHA-256",
});

const RSA = await signer("RS256", "rsa-1", rsaParams(2048), { name: "RSASSA-PKCS1-v1_5" });
const RSA2 = await signer("RS256", "rsa-2", rsaParams(2048), { name: "RSASSA-PKCS1-v1_5" });
const RSA_SMALL = await signer("RS256", "rsa-small", rsaParams(1024), {
	name: "RSASSA-PKCS1-v1_5",
});
const EC = await signer(
	"ES256",
	"ec-1",
	{ name: "ECDSA", namedCurve: "P-256" },
	{ name: "ECDSA", hash: "SHA-256" },
);
const ED = await signer("EdDSA", "ed-1", { name: "Ed25519" }, { name: "Ed25519" });

const b64 = (value: string | Uint8Array): string =>
	Buffer.from(typeof value === "string" ? TEXT.encode(value) : value).toString("base64url");

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		iss: ISS,
		aud: AUD,
		exp: NOW / 1000 + 300,
		iat: NOW / 1000 - 10,
		sub: "svc-alice",
		azp: "cred-alice",
		...overrides,
	};
}

async function rawToken(signWith: Signer, headerText: string, payloadText: string) {
	const signature = await subtle.sign(
		signWith.params,
		signWith.privateKey,
		TEXT.encode(`${headerText}.${payloadText}`),
	);
	return `${headerText}.${payloadText}.${b64(new Uint8Array(signature))}`;
}

async function token(
	signWith: Signer,
	body: Record<string, unknown> = claims(),
	header: Record<string, unknown> = {},
): Promise<string> {
	const head = { alg: signWith.alg, typ: "JWT", kid: signWith.kid, ...header };
	return rawToken(signWith, b64(JSON.stringify(head)), b64(JSON.stringify(body)));
}

function input(
	jwt: string | undefined,
	signal: AbortSignal = new AbortController().signal,
): CredentialVerifierInput {
	return {
		authorization: jwt === undefined ? undefined : `Bearer ${jwt}`,
		signal,
		deadlineMonotonicMs: 0,
	};
}

const clock = { now: NOW };

function staticVerifier(
	keys: readonly object[] = [RSA.jwk, EC.jwk, ED.jwk],
	overrides: Partial<JwksCredentialVerifierOptions> = {},
): CredentialVerifier {
	return createJwksCredentialVerifier({
		issuer: ISS,
		audience: AUD,
		keys: { keys: keys as readonly JsonWebKey[] },
		now: () => clock.now,
		...overrides,
	});
}

afterEach(() => {
	clock.now = NOW;
});

const ALICE = { credentialId: "cred-alice", actorId: "svc-alice" };

describe("construction", () => {
	const base = { issuer: ISS, audience: AUD, keys: { keys: [RSA.jwk] } };
	const cases: readonly [string, unknown][] = [
		["options", null],
		["options", []],
		["extra", { ...base, extra: 1 }],
		["issuer", { ...base, issuer: "" }],
		["issuer", { ...base, issuer: 1 }],
		["audience", { ...base, audience: [] }],
		["audience", { ...base, audience: "" }],
		["audience", { ...base, audience: [AUD, 3] }],
		["jwksUri/keys", { issuer: ISS, audience: AUD }],
		["jwksUri/keys", { ...base, jwksUri: "https://keys.example.test/jwks" }],
		["jwksUri", { issuer: ISS, audience: AUD, jwksUri: 5 }],
		["jwksUri", { issuer: ISS, audience: AUD, jwksUri: "not a url" }],
		["jwksUri", { issuer: ISS, audience: AUD, jwksUri: "https://u:p@keys.example.test/" }],
		["jwksUri", { issuer: ISS, audience: AUD, jwksUri: "http://keys.example.test/jwks" }],
		["jwksUri", { issuer: ISS, audience: AUD, jwksUri: "ftp://127.0.0.1/jwks" }],
		["algorithms", { ...base, algorithms: "RS256" }],
		["algorithms", { ...base, algorithms: [] }],
		["algorithms", { ...base, algorithms: ["none"] }],
		["algorithms", { ...base, algorithms: ["RS256", "HS256"] }],
		["clockToleranceMs", { ...base, clockToleranceMs: 60_001 }],
		["clockToleranceMs", { ...base, clockToleranceMs: 1.5 }],
		["clockToleranceMs", { ...base, clockToleranceMs: "5" }],
		["maxTokenBytes", { ...base, maxTokenBytes: 8 }],
		["maxKeys", { ...base, maxKeys: 0 }],
		["cacheTtlMs", { ...base, cacheTtlMs: 0 }],
		["minRefreshIntervalMs", { ...base, minRefreshIntervalMs: -1 }],
		["maxJwksBytes", { ...base, maxJwksBytes: 10 }],
		["actorIdClaim", { ...base, actorIdClaim: "" }],
		["credentialIdClaim", { ...base, credentialIdClaim: "x".repeat(129) }],
		["now", { ...base, now: 5 }],
		["fetch", { ...base, fetch: "fetch" }],
		["keys", { ...base, keys: [] }],
		["keys", { ...base, keys: { keys: {} } }],
		["keys", { ...base, keys: { keys: [] } }],
		["keys", { ...base, keys: { keys: [RSA.jwk, RSA2.jwk] }, maxKeys: 1 }],
		["keys", { ...base, keys: { keys: [RSA.jwk] }, algorithms: ["ES256"] }],
	];
	for (const [name, options] of cases)
		test(`refuses invalid ${name}`, () => {
			expect(() => createJwksCredentialVerifier(options as never)).toThrow(
				new RegExp(`^createJwksCredentialVerifier: ${name.replace("/", "\\/")} `),
			);
			expect(() => createJwksCredentialVerifier(options as never)).toThrow(TypeError);
		});

	test("accepts https, loopback http and every option", () => {
		for (const jwksUri of [
			"https://keys.example.test/jwks",
			"http://127.0.0.1:9/jwks",
			"http://[::1]:9/jwks",
			"http://localhost:9/jwks",
		])
			expect(() =>
				createJwksCredentialVerifier({ issuer: ISS, audience: AUD, jwksUri }),
			).not.toThrow();
		const verifier = createJwksCredentialVerifier({
			issuer: ISS,
			audience: [AUD, "other"],
			keys: { keys: [RSA.jwk] },
			algorithms: ["RS256"],
			clockToleranceMs: 0,
			now: Date.now,
			maxTokenBytes: 4096,
			maxKeys: 4,
			cacheTtlMs: 1000,
			minRefreshIntervalMs: 0,
			maxJwksBytes: 2048,
			fetch,
			actorIdClaim: "sub",
			credentialIdClaim: "client_id",
		});
		expect(Object.isFrozen(verifier)).toBe(true);
	});

	const unusable: readonly [string, unknown][] = [
		["non-object", "key"],
		["array", [RSA.jwk]],
		["unsupported kty", { kty: "oct", k: "AAAA" }],
		["unsupported curve", { ...EC.jwk, crv: "P-384" }],
		["OKP other curve", { ...ED.jwk, crv: "X25519" }],
		["alg mismatch", { ...RSA.jwk, alg: "RS384" }],
		["use enc", { ...RSA.jwk, use: "enc" }],
		["key_ops without verify", { ...RSA.jwk, key_ops: ["encrypt"] }],
		["key_ops not array", { ...RSA.jwk, key_ops: "verify" }],
		["kid not string", { ...RSA.jwk, kid: 7 }],
		["kid too long", { ...RSA.jwk, kid: "k".repeat(257) }],
		["private member", { ...RSA.jwk, d: "AAAA" }],
		["modulus missing", { ...RSA.jwk, n: undefined }],
		["modulus padded", { ...RSA.jwk, n: `${RSA.jwk.n}=` }],
		["modulus all zero", { ...RSA.jwk, n: "AAAA" }],
		["modulus 1024 bits", RSA_SMALL.jwk],
		["exponent missing", { ...RSA.jwk, e: undefined }],
		["exponent empty", { ...RSA.jwk, e: "" }],
		["ec x short", { ...EC.jwk, x: "AAAA" }],
		["ec y missing", { ...EC.jwk, y: undefined }],
		["okp x short", { ...ED.jwk, x: "AAAA" }],
	];
	for (const [name, key] of unusable)
		test(`skips an unusable key: ${name}`, () => {
			expect(() => staticVerifier([key as JsonWebKey])).toThrow("no usable keys");
		});

	test("keeps usable keys beside unusable ones and accepts a leading-zero modulus", async () => {
		const verifier = staticVerifier([{ kty: "oct" } as JsonWebKey, { ...RSA.jwk, use: "sig" }]);
		expect(await verifier.verify(input(await token(RSA)))).toEqual(ALICE);
		const zeroLed = Buffer.concat([
			Buffer.from([0]),
			Buffer.from(RSA.jwk.n as string, "base64url"),
		]);
		const led = staticVerifier([{ ...RSA.jwk, n: zeroLed.toString("base64url") }]);
		expect(await led.verify(input(await token(RSA)))).toEqual(ALICE);
	});
});

describe("tokens", () => {
	test("verifies RS256, ES256 and EdDSA", async () => {
		const verifier = staticVerifier();
		for (const signWith of [RSA, EC, ED])
			expect(await verifier.verify(input(await token(signWith)))).toEqual(ALICE);
		expect(await verifier.verify(input(undefined))).toBeNull();
	});

	test("treats the fully specified Ed25519 name as EdDSA", async () => {
		expect(ED.jwk.alg).toBe("Ed25519");
		const verifier = staticVerifier([{ ...ED.jwk, alg: "EdDSA" }]);
		expect(await verifier.verify(input(await token(ED, claims(), { alg: "Ed25519" })))).toEqual(
			ALICE,
		);
		const rsaOnly = staticVerifier([RSA.jwk], { algorithms: ["RS256"] });
		expect(await rsaOnly.verify(input(await token(ED, claims(), { alg: "Ed25519" })))).toBeNull();
	});

	test("accepts the scheme in any case and the at+jwt type", async () => {
		const verifier = staticVerifier();
		const jwt = await token(ED, claims(), { typ: "AT+JWT" });
		expect(await verifier.verify({ ...input(jwt), authorization: `bEaReR ${jwt}` })).toEqual(ALICE);
		expect(await verifier.verify(input(await token(ED, claims(), { typ: undefined })))).toEqual(
			ALICE,
		);
		expect(await verifier.verify({ ...input(jwt), authorization: `Basic ${jwt}` })).toBeNull();
	});

	test("refuses structural problems", async () => {
		const verifier = staticVerifier([RSA.jwk, EC.jwk, ED.jwk], { maxTokenBytes: 1024 });
		const good = await token(ED);
		const [h, p, s] = good.split(".") as [string, string, string];
		const bad = [
			`${h}.${p}`,
			`${h}.${p}.${s}.${s}`,
			`${h}.${p}.${s}=`,
			`${h}+.${p}.${s}`,
			`${h}.AB.${s}`,
			`${good}${"A".repeat(1024)}`,
			await rawToken(ED, b64("not json"), p),
			await rawToken(ED, b64("[]"), p),
			await rawToken(ED, b64(new Uint8Array([0xff, 0xfe])), p),
		];
		for (const jwt of bad) expect(await verifier.verify(input(jwt))).toBeNull();
	});

	test("refuses header problems", async () => {
		const verifier = staticVerifier();
		const headers: Record<string, unknown>[] = [
			{ alg: "none" },
			{ alg: "HS256" },
			{ alg: 256 },
			{ crit: ["exp"] },
			{ typ: "JWS" },
			{ typ: 1 },
			{ kid: 5 },
		];
		for (const header of headers)
			expect(await verifier.verify(input(await token(ED, claims(), header)))).toBeNull();
	});

	test("refuses alg and key type mismatches and bad signatures", async () => {
		const rsaOnly = staticVerifier([RSA.jwk]);
		expect(await rsaOnly.verify(input(await token(EC, claims(), { kid: undefined })))).toBeNull();
		expect(
			await rsaOnly.verify(input(await token(EC, claims(), { alg: "RS256", kid: "rsa-1" }))),
		).toBeNull();
		const restricted = staticVerifier([RSA.jwk, ED.jwk], { algorithms: ["RS256"] });
		expect(await restricted.verify(input(await token(ED)))).toBeNull();
		const verifier = staticVerifier();
		const good = await token(EC);
		const [h, p] = good.split(".") as [string, string];
		expect(await verifier.verify(input(`${h}.${p}.${b64(new Uint8Array(63))}`))).toBeNull();
		expect(await verifier.verify(input(`${h}.${p}.${b64(new Uint8Array(64))}`))).toBeNull();
		const forged = await token(RSA2, claims(), { kid: "rsa-1" });
		expect(await verifier.verify(input(forged))).toBeNull();
	});

	test("selects keys by kid and requires one when several match", async () => {
		const verifier = staticVerifier([RSA.jwk, RSA2.jwk]);
		expect(await verifier.verify(input(await token(RSA2)))).toEqual(ALICE);
		expect(
			await verifier.verify(input(await token(RSA2, claims(), { kid: undefined }))),
		).toBeNull();
		expect(await verifier.verify(input(await token(RSA2, claims(), { kid: "rsa-9" })))).toBeNull();
		const single = staticVerifier([{ ...RSA.jwk, kid: undefined }]);
		expect(await single.verify(input(await token(RSA, claims(), { kid: undefined })))).toEqual(
			ALICE,
		);
		const duplicate = staticVerifier([RSA2.jwk, { ...RSA.jwk, kid: "rsa-2" }]);
		expect(await duplicate.verify(input(await token(RSA, claims(), { kid: "rsa-2" })))).toEqual(
			ALICE,
		);
	});

	test("checks issuer, audience and identity claims", async () => {
		const verifier = staticVerifier();
		const refused: Record<string, unknown>[] = [
			{ iss: "https://other.example.test/" },
			{ iss: undefined },
			{ aud: "other" },
			{ aud: undefined },
			{ aud: ["other"] },
			{ aud: [AUD, 5] },
			{ sub: undefined },
			{ sub: "x".repeat(129) },
			{ azp: "café" },
			{ azp: "" },
		];
		for (const overrides of refused)
			expect(await verifier.verify(input(await token(ED, claims(overrides))))).toBeNull();
		expect(await verifier.verify(input(await token(ED, claims({ aud: ["other", AUD] }))))).toEqual(
			ALICE,
		);
		const payloads = [b64("[]"), b64("nope")];
		const [h] = (await token(ED)).split(".") as [string];
		for (const payload of payloads)
			expect(await verifier.verify(input(await rawToken(ED, h, payload)))).toBeNull();
		const custom = staticVerifier([ED.jwk], {
			actorIdClaim: "act",
			credentialIdClaim: "client_id",
		});
		const body = claims({ act: "svc-bob", client_id: "cred-bob" });
		expect(await custom.verify(input(await token(ED, body)))).toEqual({
			credentialId: "cred-bob",
			actorId: "svc-bob",
		});
		const inherited = staticVerifier([ED.jwk], { actorIdClaim: "toString" });
		expect(await inherited.verify(input(await token(ED)))).toBeNull();
	});

	test("checks exp, nbf and iat with tolerance edges", async () => {
		const strict = staticVerifier([ED.jwk]);
		const lenient = staticVerifier([ED.jwk], { clockToleranceMs: 5000 });
		const at = NOW / 1000;
		const outcomes: readonly [Record<string, unknown>, boolean, boolean][] = [
			[{ exp: undefined }, false, false],
			[{ exp: "9999999999" }, false, false],
			[{ exp: at }, false, true],
			[{ exp: at + 0.001 }, true, true],
			[{ exp: at - 5 }, false, false],
			[{ exp: at - 4 }, false, true],
			[{ nbf: at }, true, true],
			[{ nbf: at + 1 }, false, true],
			[{ nbf: at + 6 }, false, false],
			[{ nbf: "0" }, false, false],
			[{ iat: at }, true, true],
			[{ iat: at + 5 }, false, true],
			[{ iat: at + 5.001 }, false, false],
			[{ iat: null }, false, false],
		];
		for (const [overrides, strictOk, lenientOk] of outcomes) {
			const jwt = await token(ED, claims(overrides));
			expect([overrides, (await strict.verify(input(jwt))) !== null]).toEqual([
				overrides,
				strictOk,
			]);
			expect([overrides, (await lenient.verify(input(jwt))) !== null]).toEqual([
				overrides,
				lenientOk,
			]);
		}
	});

	test("throws when the clock is unusable", async () => {
		const verifier = staticVerifier([ED.jwk], { now: () => Number.NaN });
		await expect(verifier.verify(input(await token(ED)))).rejects.toThrow("clock unavailable");
	});

	test("throws when a static key cannot be imported, without echoing the token", async () => {
		const offCurve = { ...EC.jwk, x: b64(new Uint8Array(32).fill(1)) };
		const verifier = staticVerifier([offCurve]);
		const jwt = await token(EC);
		const error = await verifier.verify(input(jwt)).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).message)).toBe("JWKS key source unavailable: no usable keys");
		expect(String((error as Error).message)).not.toContain(jwt.slice(0, 20));
	});
});

interface Fetched {
	readonly url: string;
	readonly init: RequestInit;
}

function jwksResponse(keys: readonly unknown[], init: ResponseInit = {}): Response {
	return new Response(JSON.stringify({ keys }), {
		status: 200,
		headers: { "content-type": "application/json; charset=utf-8" },
		...init,
	});
}

function remote(
	answer: (call: Fetched) => Response | Promise<Response>,
	overrides: Partial<JwksCredentialVerifierOptions> = {},
): { verifier: CredentialVerifier; calls: Fetched[] } {
	const calls: Fetched[] = [];
	const fetcher = (async (url: string, init: RequestInit) => {
		const call = { url, init };
		calls.push(call);
		return answer(call);
	}) as unknown as typeof fetch;
	const verifier = createJwksCredentialVerifier({
		issuer: ISS,
		audience: AUD,
		jwksUri: "https://keys.example.test/jwks",
		fetch: fetcher,
		now: () => clock.now,
		...overrides,
	});
	return { verifier, calls };
}

describe("remote key set", () => {
	test("fetches once, caches until the TTL, then refetches", async () => {
		const { verifier, calls } = remote(() => jwksResponse([RSA.jwk, ED.jwk]), {
			cacheTtlMs: 60_000,
		});
		expect(await verifier.verify(input(await token(RSA)))).toEqual(ALICE);
		expect(await verifier.verify(input(await token(ED)))).toEqual(ALICE);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://keys.example.test/jwks");
		expect(calls[0]?.init.redirect).toBe("error");
		expect(calls[0]?.init.method).toBe("GET");
		clock.now += 59_999;
		expect(
			await verifier.verify(input(await token(RSA, claims({ exp: NOW / 1000 + 600 })))),
		).toEqual(ALICE);
		expect(calls).toHaveLength(1);
		clock.now += 1;
		expect(
			await verifier.verify(input(await token(RSA, claims({ exp: NOW / 1000 + 600 })))),
		).toEqual(ALICE);
		expect(calls).toHaveLength(2);
	});

	test("refetches for an unknown kid at most once per interval", async () => {
		let published: unknown[] = [RSA.jwk];
		const { verifier, calls } = remote(() => jwksResponse(published), {
			minRefreshIntervalMs: 30_000,
		});
		expect(await verifier.verify(input(await token(RSA)))).toEqual(ALICE);
		published = [RSA.jwk, RSA2.jwk];
		clock.now += 29_999;
		expect(await verifier.verify(input(await token(RSA2)))).toBeNull();
		expect(calls).toHaveLength(1);
		clock.now += 1;
		expect(await verifier.verify(input(await token(RSA2)))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
		expect(await verifier.verify(input(await token(RSA2, claims(), { kid: "gone" })))).toBeNull();
		expect(calls).toHaveLength(2);
		expect(await verifier.verify(input(await token(EC, claims(), { kid: undefined })))).toBeNull();
		expect(calls).toHaveLength(2);
	});

	test("de-duplicates concurrent loads", async () => {
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise);
		const jwt = await token(ED);
		const pending = [
			verifier.verify(input(jwt)),
			verifier.verify(input(jwt)),
			verifier.verify(input(jwt)),
		];
		await Promise.resolve();
		gate.resolve(jwksResponse([ED.jwk]));
		expect(await Promise.all(pending)).toEqual([ALICE, ALICE, ALICE]);
		expect(calls).toHaveLength(1);
	});

	test("judges exp against the clock after a slow key fetch, not before it", async () => {
		const exp = NOW / 1000 + 300;
		const jwt = await token(ED, claims({ exp }));
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise);
		const pending = verifier.verify(input(jwt));
		await Promise.resolve();
		// Valid when the request started; the key set arrives after the token expired.
		expect(calls).toHaveLength(1);
		clock.now = exp * 1000;
		gate.resolve(jwksResponse([ED.jwk]));
		expect(await pending).toBeNull();
		// The same token, judged before its expiry against the now cached set, still verifies.
		clock.now = NOW;
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
	});

	test("a token that expires during a slow key fetch is 401 through the decision service", async () => {
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise);
		const harness = setup({ verifier: verifier as never });
		clock.now = harness.clock.wall;
		const exp = Math.floor(clock.now / 1000) + 60;
		const jwt = await token(ED, claims({ exp, iat: undefined }));
		const pending = harness.service.fetch(
			post(checkPath(), envelope(), { token: `Bearer ${jwt}` }),
		);
		while (calls.length === 0) await Promise.resolve();
		clock.now = exp * 1000 + 1;
		gate.resolve(jwksResponse([ED.jwk]));
		const response = await pending;
		expect(response.status).toBe(401);
		expect((await json(response))["error"]).toBe("unauthenticated");
	});

	test("a clock that fails during the key fetch is unavailability", async () => {
		let reading = NOW;
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise, { now: () => reading });
		const pending = verifier.verify(input(await token(ED)));
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		reading = Number.NaN;
		gate.resolve(jwksResponse([ED.jwk]));
		await expect(pending).rejects.toThrow("clock unavailable");
	});

	test("refuses a set with more usable keys than maxKeys", async () => {
		const { verifier } = remote(() => jwksResponse([RSA.jwk, RSA2.jwk, ED.jwk]), { maxKeys: 2 });
		await expect(verifier.verify(input(await token(ED)))).rejects.toThrow(
			"more usable keys than maxKeys",
		);
	});

	const outages: readonly [string, () => Response | Promise<Response>, string][] = [
		["network error", () => Promise.reject(new Error("connect ECONNREFUSED")), "request failed"],
		["500", () => jwksResponse([ED.jwk], { status: 500 }), "status 500"],
		[
			"redirect status",
			() => new Response(null, { status: 302, headers: { location: "/x" } }),
			"status 302",
		],
		[
			"html",
			() => new Response("{}", { status: 200, headers: { "content-type": "text/html" } }),
			"not JSON",
		],
		[
			"no content type",
			() => new Response(new Blob([JSON.stringify({ keys: [ED.jwk] })])),
			"not JSON",
		],
		[
			"declared oversize",
			() =>
				new Response("{}", {
					headers: { "content-type": "application/jwk-set+json", "content-length": "2000" },
				}),
			"too large",
		],
		[
			"streamed oversize",
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array(800));
							controller.enqueue(new Uint8Array(800));
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
			"too large",
		],
		[
			"stream error",
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new Error("reset"));
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
			"read failed",
		],
		[
			"null body",
			() => new Response(null, { headers: { "content-type": "application/json" } }),
			"empty",
		],
		[
			"malformed JSON",
			() => new Response("{", { headers: { "content-type": "application/json" } }),
			"malformed key set",
		],
		[
			"no keys array",
			() => new Response('{"keys":{}}', { headers: { "content-type": "application/json" } }),
			"malformed key set",
		],
		["no usable keys", () => jwksResponse([{ kty: "oct", k: "AAAA" }]), "no usable keys"],
		[
			"import failure",
			() => jwksResponse([{ ...EC.jwk, x: b64(new Uint8Array(32).fill(1)) }]),
			"no usable keys",
		],
	];
	for (const [name, answer, reason] of outages)
		test(`throws on a key-source outage: ${name}`, async () => {
			const { verifier } = remote(answer, { maxJwksBytes: 1024 });
			const jwt = await token(ED);
			const error = (await verifier.verify(input(jwt)).catch((caught: unknown) => caught)) as Error;
			expect(error.message).toContain(reason);
			expect(error.message).not.toContain(jwt.slice(0, 20));
		});

	test("recovers after an outage", async () => {
		let up = false;
		const { verifier, calls } = remote(() =>
			up ? jwksResponse([ED.jwk]) : jwksResponse([], { status: 503 }),
		);
		const jwt = await token(ED);
		await expect(verifier.verify(input(jwt))).rejects.toThrow("status 503");
		await Promise.resolve();
		up = true;
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
	});

	test("an already-aborted request throws without fetching", async () => {
		const { verifier, calls } = remote(() => jwksResponse([ED.jwk]));
		const controller = new AbortController();
		controller.abort();
		await expect(verifier.verify(input(await token(ED), controller.signal))).rejects.toThrow(
			"aborted",
		);
		expect(calls).toHaveLength(0);
	});

	test("an aborted waiter leaves; the shared load continues for the others", async () => {
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise);
		const jwt = await token(ED);
		const first = new AbortController();
		const leaving = verifier.verify(input(jwt, first.signal));
		const staying = verifier.verify(input(jwt));
		await Promise.resolve();
		first.abort();
		await expect(leaving).rejects.toThrow("request aborted");
		await Promise.resolve();
		expect(calls[0]?.init.signal?.aborted).toBe(false);
		gate.resolve(jwksResponse([ED.jwk]));
		expect(await staying).toEqual(ALICE);
	});

	test("an aborted waiter ignores a later load failure", async () => {
		const gate = deferred<Response>();
		const { verifier } = remote(() => gate.promise);
		const jwt = await token(ED);
		const first = new AbortController();
		const leaving = verifier.verify(input(jwt, first.signal));
		const staying = verifier.verify(input(jwt));
		await Promise.resolve();
		first.abort();
		await expect(leaving).rejects.toThrow("request aborted");
		gate.resolve(jwksResponse([], { status: 500 }));
		await expect(staying).rejects.toThrow("status 500");
	});

	test("a load every waiter left still finishes and caches its keys", async () => {
		const gate = deferred<Response>();
		const { verifier, calls } = remote(() => gate.promise);
		const jwt = await token(ED);
		const controller = new AbortController();
		const pending = verifier.verify(input(jwt, controller.signal));
		await Promise.resolve();
		controller.abort();
		await expect(pending).rejects.toThrow("request aborted");
		expect(calls[0]?.init.signal?.aborted).toBe(false);
		gate.resolve(jwksResponse([ED.jwk]));
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		expect(calls).toHaveLength(1);
	});

	test("a load every waiter left may fail; the next request starts another", async () => {
		const gate = deferred<Response>();
		let up = false;
		const { verifier, calls } = remote(() => (up ? jwksResponse([ED.jwk]) : gate.promise));
		const jwt = await token(ED);
		const controller = new AbortController();
		const pending = verifier.verify(input(jwt, controller.signal));
		await Promise.resolve();
		controller.abort();
		await expect(pending).rejects.toThrow("request aborted");
		gate.reject(new Error("reset"));
		up = true;
		await sleep(1);
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
	});

	test("a load has its own time limit, even when fetch ignores its signal", async () => {
		const stuck = deferred<Response>();
		let up = false;
		const { verifier, calls } = remote(() => (up ? jwksResponse([ED.jwk]) : stuck.promise));
		const jwt = await token(ED);
		jest.useFakeTimers();
		try {
			const pending = verifier.verify(input(jwt));
			await Promise.resolve();
			jest.advanceTimersByTime(4_999);
			expect(calls[0]?.init.signal?.aborted).toBe(false);
			jest.advanceTimersByTime(1);
			await expect(pending).rejects.toThrow("timed out");
			expect(calls[0]?.init.signal?.aborted).toBe(true);
		} finally {
			jest.useRealTimers();
		}
		up = true;
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		// The late answer of the abandoned load replaces nothing.
		stuck.resolve(jwksResponse([RSA.jwk]));
		await sleep(1);
		expect(await verifier.verify(input(jwt))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
	});
});

describe("remote key set when the wall clock is stepped back", () => {
	const HOUR = 3_600_000;
	const long = claims({ exp: NOW / 1000 + 86_400, iat: undefined });

	test("a revoked key is dropped and its replacement accepted at once", async () => {
		let published: unknown[] = [RSA.jwk];
		const { verifier, calls } = remote(() => jwksResponse(published));
		expect(await verifier.verify(input(await token(RSA, long)))).toEqual(ALICE);
		published = [RSA2.jwk];
		clock.now -= 6 * HOUR;
		expect(await verifier.verify(input(await token(RSA, long)))).toBeNull();
		expect(await verifier.verify(input(await token(RSA2, long)))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
		// The stepped clock is the new reference: the next expiry is one TTL away as usual.
		clock.now += 599_999;
		expect(await verifier.verify(input(await token(RSA2, long)))).toEqual(ALICE);
		expect(calls).toHaveLength(2);
		clock.now += 1;
		expect(await verifier.verify(input(await token(RSA2, long)))).toEqual(ALICE);
		expect(calls).toHaveLength(3);
	});

	test("the refresh cooldown does not wait for the clock to catch up", async () => {
		let published: unknown[] = [RSA.jwk];
		const { verifier, calls } = remote(() => jwksResponse(published), { cacheTtlMs: 86_400_000 });
		expect(await verifier.verify(input(await token(RSA, long)))).toEqual(ALICE);
		clock.now += 60_000;
		expect(await verifier.verify(input(await token(RSA2, long)))).toBeNull();
		expect(calls).toHaveLength(2);
		// Behind the last refresh: the unknown key is looked up again.
		published = [RSA.jwk, RSA2.jwk];
		clock.now -= 1_000;
		expect(await verifier.verify(input(await token(RSA2, long)))).toEqual(ALICE);
		expect(calls).toHaveLength(3);
	});

	test("a step smaller than the cache's age cannot extend it: real time still counts", async () => {
		let published: unknown[] = [RSA.jwk];
		const { verifier, calls } = remote(() => jwksResponse(published), { cacheTtlMs: 40 });
		expect(await verifier.verify(input(await token(RSA, long)))).toEqual(ALICE);
		published = [RSA2.jwk];
		await sleep(60);
		// The wall clock never moved, as after a correction that undid the elapsed time.
		expect(await verifier.verify(input(await token(RSA, long)))).toBeNull();
		expect(calls).toHaveLength(2);
	});

	test("static keys are unaffected", async () => {
		const verifier = staticVerifier([RSA.jwk]);
		expect(await verifier.verify(input(await token(RSA, long)))).toEqual(ALICE);
		clock.now -= HOUR;
		expect(await verifier.verify(input(await token(RSA, long)))).toEqual(ALICE);
		expect(await verifier.verify(input(await token(RSA2, long)))).toBeNull();
	});
});

describe("loopback HTTP key set", () => {
	const answers: Record<string, () => Response> = {
		"/jwks": () => jwksResponse([RSA.jwk, EC.jwk, ED.jwk]),
		"/down": () => new Response("down", { status: 500 }),
		"/moved": () => new Response(null, { status: 302, headers: { location: "/jwks" } }),
		"/huge": () => jwksResponse([{ pad: "x".repeat(70_000) }]),
		"/broken": () => new Response("{oops", { headers: { "content-type": "application/json" } }),
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const answer = answers[new URL(request.url).pathname];
			return answer === undefined ? new Response("missing", { status: 404 }) : answer();
		},
	});
	afterAll(() => server.stop(true));
	const at = (path: string) =>
		createJwksCredentialVerifier({
			issuer: ISS,
			audience: AUD,
			jwksUri: `http://127.0.0.1:${server.port}${path}`,
			now: () => clock.now,
		});

	test("verifies against a served key set", async () => {
		expect(await at("/jwks").verify(input(await token(EC)))).toEqual(ALICE);
	});

	for (const [path, reason] of [
		["/down", "status 500"],
		["/moved", "request failed"],
		["/huge", "too large"],
		["/broken", "malformed key set"],
	] as const)
		test(`throws for ${path}`, async () => {
			await expect(at(path).verify(input(await token(EC)))).rejects.toThrow(reason);
		});
});

describe("through the decision service", () => {
	test("valid token is 200, invalid token is 401, key-source outage is 503", async () => {
		let up = true;
		const { verifier } = remote(() =>
			up ? jwksResponse([RSA.jwk]) : jwksResponse([], { status: 500 }),
		);
		const harness = setup({ verifier: verifier as never });
		clock.now = harness.clock.wall;
		const body = claims({ exp: harness.clock.wall / 1000 + 60, iat: undefined });
		const good = await send(harness, checkPath(), envelope(), {
			token: `Bearer ${await token(RSA, body)}`,
		});
		expect(good.status).toBe(200);
		expect(good.body["allowed"]).toBe(true);
		const forged = await send(harness, checkPath(), envelope(), {
			token: `Bearer ${await token(RSA2, body, { kid: "rsa-1" })}`,
		});
		expect(forged.status).toBe(401);
		expect(forged.body["error"]).toBe("unauthenticated");
		up = false;
		clock.now += 600_000;
		const outage = await send(harness, checkPath(), envelope(), {
			token: `Bearer ${await token(RSA, claims({ exp: clock.now / 1000 + 60, iat: undefined }))}`,
		});
		expect(outage.status).toBe(503);
		expect(outage.body["error"]).toBe("authentication_unavailable");
	});
});
