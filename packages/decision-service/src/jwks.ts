import type { CredentialIdentity, CredentialVerifier, CredentialVerifierInput } from "./types.js";

/**
 * The JWS algorithms this verifier implements. `none` and every HMAC algorithm are refused. A
 * token or JWK naming the fully specified `Ed25519` algorithm is treated as `EdDSA`.
 */
export type JwksAlgorithm = "RS256" | "ES256" | "EdDSA";

export interface JwksCredentialVerifierOptions {
	/** Exact `iss` claim value. */
	readonly issuer: string;
	/** The token `aud` (string or array) must contain at least one of these. */
	readonly audience: string | readonly string[];
	/** HTTPS key set URL. Plain HTTP is accepted only for 127.0.0.1, [::1] and localhost. */
	readonly jwksUri?: string;
	/** A static key set instead of `jwksUri`. Exactly one of the two is required. */
	readonly keys?: { readonly keys: readonly JsonWebKey[] };
	/** Defaults to all three. */
	readonly algorithms?: readonly JwksAlgorithm[];
	/** Integer 0..60000, default 0. Applies to `exp`, `nbf` and `iat`. */
	readonly clockToleranceMs?: number;
	/** Wall-clock Unix milliseconds. Defaults to `Date.now`. */
	readonly now?: () => number;
	/** Maximum token length after the `Bearer ` scheme. Default 8192. */
	readonly maxTokenBytes?: number;
	/** Maximum usable keys in a set; a set with more is refused as a key-source error. Default 16. */
	readonly maxKeys?: number;
	/** How long a fetched key set is used before it is fetched again. Default 600000. */
	readonly cacheTtlMs?: number;
	/** Minimum time between refetches caused by an unknown `kid`. Default 30000. */
	readonly minRefreshIntervalMs?: number;
	/** Maximum key set response body. Default 65536. */
	readonly maxJwksBytes?: number;
	/** Injected Fetch implementation. Defaults to the global `fetch`. */
	readonly fetch?: typeof fetch;
	/** Claim carrying the actor id. Default `sub`. */
	readonly actorIdClaim?: string;
	/** Claim carrying the credential id. Default `azp`. */
	readonly credentialIdClaim?: string;
}

const ALGORITHMS: readonly JwksAlgorithm[] = ["RS256", "ES256", "EdDSA"];
const OPTION_NAMES = new Set([
	"issuer",
	"audience",
	"jwksUri",
	"keys",
	"algorithms",
	"clockToleranceMs",
	"now",
	"maxTokenBytes",
	"maxKeys",
	"cacheTtlMs",
	"minRefreshIntervalMs",
	"maxJwksBytes",
	"fetch",
	"actorIdClaim",
	"credentialIdClaim",
]);
const DAY_MS = 86_400_000;
/** How long one key set download may take, whoever is still waiting for it. */
const LOAD_TIMEOUT_MS = 5_000;
const PRINTABLE = /^[\x20-\x7e]{1,128}$/;
const KID = /^[\x20-\x7e]{1,256}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const JSON_MEDIA = new Set(["application/json", "application/jwk-set+json"]);
const TYPES = new Set(["jwt", "at+jwt"]);
const IMPORT_PARAMS = {
	RS256: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
	ES256: { name: "ECDSA", namedCurve: "P-256" },
	EdDSA: { name: "Ed25519" },
} as const;
const VERIFY_PARAMS = {
	RS256: { name: "RSASSA-PKCS1-v1_5" },
	ES256: { name: "ECDSA", hash: "SHA-256" },
	EdDSA: { name: "Ed25519" },
} as const;

interface KeyDescriptor {
	readonly alg: JwksAlgorithm;
	readonly kid: string | undefined;
	readonly jwk: JsonWebKey;
}

interface UsableKey {
	readonly alg: JwksAlgorithm;
	readonly kid: string | undefined;
	readonly key: CryptoKey;
}

type JsonObject = Record<string, unknown>;

function invalid(name: string, rule: string): TypeError {
	return new TypeError(`createJwksCredentialVerifier: ${name} ${rule}`);
}

/** A key-source failure. The message never contains a token or key material. */
function sourceError(reason: string): Error {
	return new Error(`JWKS key source unavailable: ${reason}`);
}

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(object: JsonObject, name: string): unknown {
	return Object.hasOwn(object, name) ? object[name] : undefined;
}

function isPrintable(value: unknown): value is string {
	return typeof value === "string" && PRINTABLE.test(value);
}

/** Strict, unpadded, canonical base64url. */
function base64url(text: unknown): Uint8Array<ArrayBuffer> | undefined {
	if (typeof text !== "string" || !BASE64URL.test(text)) return undefined;
	const bytes = Buffer.from(text, "base64url");
	return bytes.toString("base64url") === text ? new Uint8Array(bytes) : undefined;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function parseObject(bytes: Uint8Array): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(strictUtf8.decode(bytes));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function modulusBits(modulus: Uint8Array): number {
	let start = 0;
	while (start < modulus.length && modulus[start] === 0) start++;
	if (start === modulus.length) return 0;
	return (modulus.length - start) * 8 - (Math.clz32(modulus[start] as number) - 24);
}

function keyAlgorithm(jwk: JsonObject): JwksAlgorithm | undefined {
	if (jwk["kty"] === "RSA") return "RS256";
	if (jwk["kty"] === "EC" && jwk["crv"] === "P-256") return "ES256";
	if (jwk["kty"] === "OKP" && jwk["crv"] === "Ed25519") return "EdDSA";
	return undefined;
}

/** The public verification key a JWK describes, or undefined when it is not usable here. */
function describeKey(value: unknown, allowed: ReadonlySet<string>): KeyDescriptor | undefined {
	if (!isObject(value)) return undefined;
	const alg = keyAlgorithm(value);
	if (alg === undefined || !allowed.has(alg)) return undefined;
	const declared = own(value, "alg");
	const use = own(value, "use");
	const ops = own(value, "key_ops");
	const kid = own(value, "kid");
	const ed25519 = alg === "EdDSA" && declared === "Ed25519";
	if (declared !== undefined && declared !== alg && !ed25519) return undefined;
	if (use !== undefined && use !== "sig") return undefined;
	if (ops !== undefined && !(Array.isArray(ops) && ops.includes("verify"))) return undefined;
	if (kid !== undefined && !(typeof kid === "string" && KID.test(kid))) return undefined;
	if (Object.hasOwn(value, "d")) return undefined;
	const x = value["x"] as string;
	let jwk: JsonWebKey;
	if (alg === "RS256") {
		const modulus = base64url(value["n"]);
		if (modulus === undefined || modulusBits(modulus) < 2048) return undefined;
		if (!base64url(value["e"])?.length) return undefined;
		jwk = { kty: "RSA", n: value["n"] as string, e: value["e"] as string };
	} else if (alg === "ES256") {
		if (base64url(x)?.length !== 32 || base64url(value["y"])?.length !== 32) return undefined;
		jwk = { kty: "EC", crv: "P-256", x, y: value["y"] as string };
	} else {
		if (base64url(x)?.length !== 32) return undefined;
		jwk = { kty: "OKP", crv: "Ed25519", x };
	}
	return Object.freeze({ alg, kid: kid as string | undefined, jwk: Object.freeze(jwk) });
}

/** The usable keys of a JWKS document, or the reason it is refused. */
function describeSet(
	value: unknown,
	allowed: ReadonlySet<string>,
	maxKeys: number,
): readonly KeyDescriptor[] | string {
	if (!isObject(value) || !Array.isArray(value["keys"])) return "malformed key set";
	const usable: KeyDescriptor[] = [];
	for (const entry of value["keys"]) {
		const descriptor = describeKey(entry, allowed);
		if (descriptor !== undefined) usable.push(descriptor);
	}
	if (usable.length === 0) return "no usable keys";
	if (usable.length > maxKeys) return "more usable keys than maxKeys";
	return Object.freeze(usable);
}

async function importSet(descriptors: readonly KeyDescriptor[]): Promise<readonly UsableKey[]> {
	const imported = await Promise.all(
		descriptors.map((descriptor) =>
			crypto.subtle
				.importKey("jwk", descriptor.jwk, IMPORT_PARAMS[descriptor.alg], false, ["verify"])
				.then(
					(key): UsableKey | undefined => ({ alg: descriptor.alg, kid: descriptor.kid, key }),
					() => undefined,
				),
		),
	);
	const usable: UsableKey[] = [];
	for (const key of imported) if (key !== undefined) usable.push(key);
	if (usable.length === 0) throw sourceError("no usable keys");
	return Object.freeze(usable);
}

/** Releases a body nobody will read. A stream that is already closed or errored is fine. */
async function quietly(release: Promise<void> | undefined): Promise<void> {
	try {
		await release;
	} catch {
		// Nothing more to release.
	}
}

function discard(response: Response): Promise<void> {
	return quietly(response.body?.cancel());
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
	const declared = response.headers.get("content-length");
	if (declared !== null && Number(declared) > maxBytes) {
		await discard(response);
		throw sourceError("key set too large");
	}
	if (response.body === null) throw sourceError("empty key set response");
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		let chunk: Awaited<ReturnType<typeof reader.read>>;
		try {
			chunk = await reader.read();
		} catch {
			throw sourceError("key set read failed");
		}
		if (chunk.done) break;
		total += chunk.value.byteLength;
		if (total > maxBytes) {
			await quietly(reader.cancel());
			throw sourceError("key set too large");
		}
		chunks.push(chunk.value);
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

interface Settings {
	readonly issuer: string;
	readonly audiences: ReadonlySet<string>;
	readonly jwksUri: string | undefined;
	readonly staticKeys: readonly KeyDescriptor[] | undefined;
	readonly algorithms: ReadonlySet<string>;
	readonly clockToleranceMs: number;
	readonly now: () => number;
	readonly maxTokenBytes: number;
	readonly maxKeys: number;
	readonly cacheTtlMs: number;
	readonly minRefreshIntervalMs: number;
	readonly maxJwksBytes: number;
	readonly fetch: typeof fetch;
	readonly actorIdClaim: string;
	readonly credentialIdClaim: string;
}

async function fetchSet(settings: Settings, signal: AbortSignal): Promise<readonly UsableKey[]> {
	let response: Response;
	try {
		response = await settings.fetch(settings.jwksUri as string, {
			method: "GET",
			redirect: "error",
			signal,
			headers: { accept: "application/jwk-set+json, application/json" },
		});
	} catch {
		throw sourceError("key set request failed");
	}
	if (response.status !== 200) {
		await discard(response);
		throw sourceError(`key set status ${response.status}`);
	}
	const media = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (!JSON_MEDIA.has(media as string)) {
		await discard(response);
		throw sourceError("key set is not JSON");
	}
	const document = parseObject(await readBounded(response, settings.maxJwksBytes));
	const described = describeSet(document, settings.algorithms, settings.maxKeys);
	if (typeof described === "string") throw sourceError(described);
	return importSet(described);
}

/**
 * Downloads the key set under its own time limit, never a caller's signal. The limit holds even
 * for a `fetch` that ignores its signal, so a stuck download cannot block the next one.
 */
function timedFetchSet(settings: Settings): Promise<readonly UsableKey[]> {
	const controller = new AbortController();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(sourceError("key set request timed out"));
			controller.abort();
		}, LOAD_TIMEOUT_MS);
		timer.unref?.();
		void fetchSet(settings, controller.signal)
			.then(resolve, reject)
			.finally(() => clearTimeout(timer));
	});
}

/** Waits for a shared load. A caller that aborts only stops waiting; the load goes on. */
function join(
	load: Promise<readonly UsableKey[]>,
	signal: AbortSignal,
): Promise<readonly UsableKey[]> {
	return new Promise((resolve, reject) => {
		const onAbort = (): void => reject(sourceError("request aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		void load.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/** One instant on both clocks. */
interface Instant {
	readonly wallMs: number;
	readonly monotonicMs: number;
}

/**
 * Time since `since`: the larger of the two clocks' answers, because the wall clock can be stepped
 * and the monotonic one can stop while the host sleeps. A wall clock behind `since` was stepped
 * back, so the time is unknown and counts as unlimited.
 */
function elapsedMs(since: Instant, now: Instant): number {
	if (now.wallMs < since.wallMs) return Number.POSITIVE_INFINITY;
	return Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);
}

class KeyCache {
	#keys: readonly UsableKey[] | undefined;
	/** When the download of `#keys` started, and when the latest download did. */
	#loadedAt: Instant | undefined;
	#lastStart: Instant | undefined;
	#inflight: Promise<readonly UsableKey[]> | undefined;
	readonly #settings: Settings;

	constructor(settings: Settings) {
		this.#settings = settings;
	}

	get(nowMs: number, signal: AbortSignal, refresh: boolean): Promise<readonly UsableKey[]> {
		const now: Instant = { wallMs: nowMs, monotonicMs: performance.now() };
		if (this.#keys !== undefined && !this.#stale(now, refresh)) return Promise.resolve(this.#keys);
		if (signal.aborted) return Promise.reject(sourceError("request aborted"));
		return join(this.#inflight ?? this.#start(now), signal);
	}

	/** Whether the cached keys expired, or an unknown `kid` may refetch them. Static keys never do. */
	#stale(now: Instant, refresh: boolean): boolean {
		const { staticKeys, cacheTtlMs, minRefreshIntervalMs } = this.#settings;
		if (staticKeys !== undefined) return false;
		return (
			elapsedMs(this.#loadedAt as Instant, now) >= cacheTtlMs ||
			(refresh && elapsedMs(this.#lastStart as Instant, now) >= minRefreshIntervalMs)
		);
	}

	#start(now: Instant): Promise<readonly UsableKey[]> {
		const settings = this.#settings;
		this.#lastStart = now;
		const load =
			settings.staticKeys === undefined ? timedFetchSet(settings) : importSet(settings.staticKeys);
		this.#inflight = load
			.then((keys) => {
				this.#keys = keys;
				this.#loadedAt = now;
				return keys;
			})
			.finally(() => {
				this.#inflight = undefined;
			});
		return this.#inflight;
	}
}

function intOption(
	options: JsonObject,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const value = options[name];
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
		throw invalid(name, `must be an integer ${min}..${max}`);
	return value;
}

function claimOption(options: JsonObject, name: string, fallback: string): string {
	const value = options[name];
	if (value === undefined) return fallback;
	if (!isPrintable(value)) throw invalid(name, "must be a printable ASCII claim name of 1..128");
	return value;
}

function readJwksUri(value: unknown): string {
	if (typeof value !== "string" || !URL.canParse(value))
		throw invalid("jwksUri", "must be an absolute URL");
	const url = new URL(value);
	if (url.username !== "" || url.password !== "")
		throw invalid("jwksUri", "must not carry credentials");
	if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
		throw invalid("jwksUri", "must be https (http only for a loopback host)");
	return url.href;
}

function readAlgorithms(value: unknown): ReadonlySet<string> {
	if (value === undefined) return new Set(ALGORITHMS);
	if (!Array.isArray(value) || value.length === 0)
		throw invalid("algorithms", "must be a non-empty array");
	for (const alg of value)
		if (!(ALGORITHMS as readonly unknown[]).includes(alg))
			throw invalid("algorithms", "may contain only RS256, ES256 and EdDSA");
	return new Set(value as JwksAlgorithm[]);
}

function readAudiences(value: unknown): ReadonlySet<string> {
	const list: readonly unknown[] = Array.isArray(value) ? value : [value];
	if (list.length === 0 || !list.every((entry) => typeof entry === "string" && entry !== ""))
		throw invalid("audience", "must be a non-empty string or array of non-empty strings");
	return new Set(list as string[]);
}

function readSettings(input: unknown): Settings {
	if (!isObject(input)) throw invalid("options", "must be an object");
	for (const name of Object.keys(input))
		if (!OPTION_NAMES.has(name)) throw invalid(name, "is not a known option");
	const issuer = input["issuer"];
	if (typeof issuer !== "string" || issuer === "")
		throw invalid("issuer", "must be a non-empty string");
	const audiences = readAudiences(input["audience"]);
	if ((input["jwksUri"] === undefined) === (input["keys"] === undefined))
		throw invalid("jwksUri/keys", "exactly one key source is required");
	const algorithms = readAlgorithms(input["algorithms"]);
	const maxKeys = intOption(input, "maxKeys", 16, 1, 1024);
	let staticKeys: readonly KeyDescriptor[] | undefined;
	if (input["keys"] !== undefined) {
		const described = describeSet(input["keys"], algorithms, maxKeys);
		if (typeof described === "string") throw invalid("keys", described);
		staticKeys = described;
	}
	const now = input["now"] ?? Date.now;
	const fetcher = input["fetch"] ?? globalThis.fetch;
	if (typeof now !== "function") throw invalid("now", "must be a function");
	if (typeof fetcher !== "function") throw invalid("fetch", "must be a function");
	return Object.freeze({
		issuer,
		audiences,
		jwksUri: input["jwksUri"] === undefined ? undefined : readJwksUri(input["jwksUri"]),
		staticKeys,
		algorithms,
		clockToleranceMs: intOption(input, "clockToleranceMs", 0, 0, 60_000),
		now: now as () => number,
		maxTokenBytes: intOption(input, "maxTokenBytes", 8192, 16, 65_536),
		maxKeys,
		cacheTtlMs: intOption(input, "cacheTtlMs", 600_000, 1, DAY_MS),
		minRefreshIntervalMs: intOption(input, "minRefreshIntervalMs", 30_000, 0, DAY_MS),
		maxJwksBytes: intOption(input, "maxJwksBytes", 65_536, 1024, 16 * 1024 * 1024),
		fetch: fetcher as typeof fetch,
		actorIdClaim: claimOption(input, "actorIdClaim", "sub"),
		credentialIdClaim: claimOption(input, "credentialIdClaim", "azp"),
	});
}

interface ParsedToken {
	readonly alg: JwksAlgorithm;
	readonly kid: string | undefined;
	readonly signingInput: Uint8Array<ArrayBuffer>;
	readonly payload: Uint8Array;
	readonly signature: Uint8Array<ArrayBuffer>;
}

function parseToken(authorization: string, settings: Settings): ParsedToken | undefined {
	if (authorization.slice(0, 7).toLowerCase() !== "bearer ") return undefined;
	const token = authorization.slice(7);
	if (token.length > settings.maxTokenBytes) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	const [headerText, payloadText, signatureText] = parts as [string, string, string];
	const headerBytes = base64url(headerText);
	const payload = base64url(payloadText);
	const signature = base64url(signatureText);
	if (headerBytes === undefined || payload === undefined || signature === undefined)
		return undefined;
	const header = parseObject(headerBytes);
	if (header === undefined || Object.hasOwn(header, "crit")) return undefined;
	const named = own(header, "alg");
	// The fully specified `Ed25519` JWS name is the same algorithm as `EdDSA` over Ed25519 keys.
	const alg = named === "Ed25519" ? "EdDSA" : named;
	const typ = own(header, "typ");
	const kid = own(header, "kid");
	if (typeof alg !== "string" || !settings.algorithms.has(alg)) return undefined;
	if (typ !== undefined && !(typeof typ === "string" && TYPES.has(typ.toLowerCase())))
		return undefined;
	if (kid !== undefined && typeof kid !== "string") return undefined;
	const signingInput = new TextEncoder().encode(`${headerText}.${payloadText}`);
	return { alg: alg as JwksAlgorithm, kid, signingInput, payload, signature };
}

function candidates(keys: readonly UsableKey[], token: ParsedToken): readonly UsableKey[] {
	return keys.filter(
		(key) => key.alg === token.alg && (token.kid === undefined || key.kid === token.kid),
	);
}

async function verifySignature(keys: readonly UsableKey[], token: ParsedToken): Promise<boolean> {
	if (token.alg !== "RS256" && token.signature.byteLength !== 64) return false;
	for (const { key } of keys) {
		const params = VERIFY_PARAMS[token.alg];
		if (await crypto.subtle.verify(params, key, token.signature, token.signingInput)) return true;
	}
	return false;
}

function isTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function readClaims(
	payload: Uint8Array,
	settings: Settings,
	nowMs: number,
): CredentialIdentity | null {
	const claims = parseObject(payload);
	if (claims === undefined || own(claims, "iss") !== settings.issuer) return null;
	const aud = own(claims, "aud");
	const audiences: readonly unknown[] = Array.isArray(aud) ? aud : [aud];
	let audienceMatch = false;
	for (const entry of audiences) {
		if (typeof entry !== "string") return null;
		if (settings.audiences.has(entry)) audienceMatch = true;
	}
	if (!audienceMatch) return null;
	const tolerance = settings.clockToleranceMs;
	const exp = own(claims, "exp");
	const nbf = own(claims, "nbf");
	const iat = own(claims, "iat");
	if (!isTime(exp) || !(nowMs < exp * 1000 + tolerance)) return null;
	if (nbf !== undefined && !(isTime(nbf) && nbf * 1000 <= nowMs + tolerance)) return null;
	if (iat !== undefined && !(isTime(iat) && iat * 1000 <= nowMs + tolerance)) return null;
	const actorId = own(claims, settings.actorIdClaim);
	const credentialId = own(claims, settings.credentialIdClaim);
	if (!isPrintable(actorId) || !isPrintable(credentialId)) return null;
	return { credentialId, actorId };
}

/**
 * A `CredentialVerifier` for compact JWS access tokens signed with RS256, ES256 or EdDSA and
 * verified against a JWKS (fetched over HTTPS and cached, or static). Every token problem returns
 * `null` (401). Key-source problems throw (503): the network, a non-200 status, an oversize or
 * malformed key set, a set without usable keys, an unusable clock or an aborted request.
 */
export function createJwksCredentialVerifier(
	options: JwksCredentialVerifierOptions,
): CredentialVerifier {
	const settings = readSettings(options);
	const cache = new KeyCache(settings);
	return Object.freeze({
		async verify(input: CredentialVerifierInput): Promise<CredentialIdentity | null> {
			if (input.authorization === undefined) return null;
			const token = parseToken(input.authorization, settings);
			if (token === undefined) return null;
			const nowMs = settings.now();
			if (!isTime(nowMs)) throw sourceError("clock unavailable");
			let keys = candidates(await cache.get(nowMs, input.signal, false), token);
			if (keys.length === 0 && token.kid !== undefined)
				keys = candidates(await cache.get(nowMs, input.signal, true), token);
			if (keys.length === 0 || (keys.length > 1 && token.kid === undefined)) return null;
			if (!(await verifySignature(keys, token))) return null;
			// The key fetch and signature check are asynchronous and can outlast a token's `exp`:
			// the time claims are judged against a fresh sample, not the one the cache used.
			const claimsNowMs = settings.now();
			if (!isTime(claimsNowMs)) throw sourceError("clock unavailable");
			return readClaims(token.payload, settings, claimsNowMs);
		},
	});
}
