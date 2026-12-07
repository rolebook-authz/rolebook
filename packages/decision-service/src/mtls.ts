import { ownDataArray, ownDataRecord, printableAscii } from "./grammar.js";
import type {
	CredentialIdentity,
	CredentialVerifier,
	CredentialVerifierInput,
	VerifiedPeerCertificate,
} from "./types.js";

/**
 * One certificate-bound service identity. Exactly one matcher is set: the certificate's lowercase
 * hex SHA-256 fingerprint (pins one certificate) or one exact subject alternative name in
 * `TYPE:value` form (for example `URI:spiffe://example.test/billing`, which survives rotation).
 */
export interface MtlsIdentity {
	readonly fingerprint256?: string;
	readonly subjectAltName?: string;
	readonly credentialId: string;
	readonly actorId: string;
}

export interface MtlsCredentialVerifierOptions {
	readonly identities: readonly MtlsIdentity[];
	/** Wall clock for the validity-window check. Defaults to `Date.now`. */
	readonly clock?: { wallNowMs(): number };
}

export interface CompositeCredentialVerifierOptions {
	/** Verifies requests that carry an `Authorization` header. */
	readonly bearer: CredentialVerifier;
	/** Verifies header-less requests that carry a verified peer certificate. */
	readonly mtls: CredentialVerifier;
}

const FINGERPRINT = /^[0-9a-f]{64}$/;
const ALT_NAME = /^[A-Za-z][A-Za-z ]{0,31}:[\x21-\x7e]{1,1024}$/;
const IDENTITY_KEYS = new Set(["fingerprint256", "subjectAltName", "credentialId", "actorId"]);

function invalid(message: string): never {
	throw new TypeError(`createMtlsCredentialVerifier: ${message}`);
}

function readIdentity(value: unknown, index: number): MtlsIdentity {
	const where = `identities[${index}]`;
	const record = ownDataRecord(value);
	if (record === undefined) invalid(`${where} must be a plain object of data properties`);
	for (const key of Object.keys(record))
		if (!IDENTITY_KEYS.has(key)) invalid(`${where} has unknown field ${JSON.stringify(key)}`);
	const { fingerprint256, subjectAltName, credentialId, actorId } = record;
	if (!printableAscii(credentialId)) invalid(`${where}.credentialId must be printable ASCII`);
	if (!printableAscii(actorId)) invalid(`${where}.actorId must be printable ASCII`);
	if ((fingerprint256 === undefined) === (subjectAltName === undefined))
		invalid(`${where} must set exactly one of fingerprint256 or subjectAltName`);
	if (fingerprint256 !== undefined) {
		if (typeof fingerprint256 !== "string" || !FINGERPRINT.test(fingerprint256))
			invalid(`${where}.fingerprint256 must be 64 lowercase hex digits`);
		return Object.freeze({ fingerprint256, credentialId, actorId });
	}
	if (typeof subjectAltName !== "string" || !ALT_NAME.test(subjectAltName))
		invalid(`${where}.subjectAltName must be one TYPE:value entry`);
	return Object.freeze({ subjectAltName, credentialId, actorId });
}

function identityOf(entry: MtlsIdentity): CredentialIdentity {
	return { credentialId: entry.credentialId, actorId: entry.actorId };
}

/**
 * A credential verifier for client certificates the HTTP host's TLS stack already verified. It
 * reads only `input.transport.peerCertificate`, never a header. A certificate outside its validity
 * window at the configured clock is `null`. A fingerprint match wins; otherwise the certificate's
 * subject alternative names must match exactly one configured identity, and a certificate whose
 * names match two different identities is `null` rather than a guess.
 */
export function createMtlsCredentialVerifier(
	options: MtlsCredentialVerifierOptions,
): CredentialVerifier {
	const record = ownDataRecord(options);
	if (record === undefined) invalid("options must be a plain object of data properties");
	const list = ownDataArray(record["identities"]);
	if (list === undefined || list.length === 0) invalid("identities must be a nonempty array");
	const clock = record["clock"] ?? { wallNowMs: () => Date.now() };
	const wallNowMs = (clock as { wallNowMs?: unknown }).wallNowMs;
	if (typeof wallNowMs !== "function") invalid("clock.wallNowMs must be a function");
	const byFingerprint = new Map<string, MtlsIdentity>();
	const byAltName = new Map<string, MtlsIdentity>();
	list.forEach((value, index) => {
		const entry = readIdentity(value, index);
		const [table, key] =
			entry.fingerprint256 !== undefined
				? [byFingerprint, entry.fingerprint256]
				: [byAltName, entry.subjectAltName as string];
		if (table.has(key)) invalid(`identities[${index}] repeats matcher ${JSON.stringify(key)}`);
		table.set(key, entry);
	});

	return Object.freeze({
		async verify(input: CredentialVerifierInput): Promise<CredentialIdentity | null> {
			const certificate: VerifiedPeerCertificate | undefined = input.transport?.peerCertificate;
			if (certificate === undefined) return null;
			const now: unknown = Reflect.apply(wallNowMs, clock, []);
			if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0)
				throw new Error("mTLS verifier clock unavailable");
			if (now < certificate.validFromMs || now > certificate.validToMs) return null;
			const pinned = byFingerprint.get(certificate.fingerprint256);
			if (pinned !== undefined) return identityOf(pinned);
			const matched = new Set<MtlsIdentity>();
			for (const name of certificate.subjectAltNames) {
				const entry = byAltName.get(name);
				if (entry !== undefined) matched.add(entry);
			}
			if (matched.size !== 1) return null;
			return identityOf([...matched][0] as MtlsIdentity);
		},
	});
}

/**
 * Routes by evidence: a request with an `Authorization` header goes to `bearer` (a bad header is
 * never retried against the certificate); a header-less request with a verified peer certificate
 * goes to `mtls`; anything else is `null`. A throw from either verifier propagates, which the
 * service answers with 503 `authentication_unavailable`. This header-first order applies only
 * under `transportAuth: "bearer_or_mtls"`: under `mtls` the service never passes the header, so
 * every request routes to `mtls` and identity comes from the certificate alone.
 */
export function createCompositeCredentialVerifier(
	options: CompositeCredentialVerifierOptions,
): CredentialVerifier {
	const record = ownDataRecord(options);
	if (record === undefined)
		throw new TypeError("createCompositeCredentialVerifier: options must be a plain object");
	const capture = (name: "bearer" | "mtls"): ((input: CredentialVerifierInput) => unknown) => {
		const verifier = record[name] as { verify?: unknown } | undefined;
		const verify = verifier?.verify;
		if (typeof verify !== "function")
			throw new TypeError(`createCompositeCredentialVerifier: ${name}.verify must be a function`);
		return (input) => Reflect.apply(verify, verifier, [input]);
	};
	const bearer = capture("bearer");
	const mtls = capture("mtls");
	return Object.freeze({
		async verify(input: CredentialVerifierInput): Promise<CredentialIdentity | null> {
			if (input.authorization !== undefined)
				return (await bearer(input)) as CredentialIdentity | null;
			if (input.transport?.peerCertificate !== undefined)
				return (await mtls(input)) as CredentialIdentity | null;
			return null;
		},
	});
}
