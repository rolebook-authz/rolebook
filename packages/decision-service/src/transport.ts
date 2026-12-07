import { ownDataArray, ownDataRecord } from "./grammar.js";
import type { TransportAuth, TransportContext, VerifiedPeerCertificate } from "./types.js";

export const TRANSPORT_AUTH_MODES: readonly TransportAuth[] = Object.freeze([
	"bearer",
	"mtls",
	"bearer_or_mtls",
]);

const FINGERPRINT = /^[0-9a-f]{64}$/;
const SERIAL = /^[0-9A-F]{1,128}$/;
const NAME = /^[\x20-\x7e]{1,1024}$/;
const ALT_NAME = /^[A-Za-z][A-Za-z ]{0,31}:[\x21-\x7e]{1,1024}$/;
const MAX_ALT_NAMES = 64;

function instant(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Reads one verified peer certificate as a closed record of data properties, without invoking
 * accessors. Undefined for any other shape. The copy is frozen, so neither the host nor a verifier
 * can change what the other one sees.
 */
export function readPeerCertificate(value: unknown): VerifiedPeerCertificate | undefined {
	const record = ownDataRecord(value);
	if (record === undefined) return undefined;
	const keys = Object.keys(record);
	if (keys.length !== 7) return undefined;
	const { fingerprint256, subject, issuer, serialNumber, validFromMs, validToMs } = record;
	if (typeof fingerprint256 !== "string" || !FINGERPRINT.test(fingerprint256)) return undefined;
	if (typeof subject !== "string" || !NAME.test(subject)) return undefined;
	if (typeof issuer !== "string" || !NAME.test(issuer)) return undefined;
	if (typeof serialNumber !== "string" || !SERIAL.test(serialNumber)) return undefined;
	if (!instant(validFromMs) || !instant(validToMs) || validFromMs > validToMs) return undefined;
	const names = ownDataArray(record["subjectAltNames"]);
	if (names === undefined || names.length > MAX_ALT_NAMES) return undefined;
	for (const name of names) if (typeof name !== "string" || !ALT_NAME.test(name)) return undefined;
	return Object.freeze({
		fingerprint256,
		subject,
		issuer,
		subjectAltNames: Object.freeze([...(names as string[])]),
		serialNumber,
		validFromMs,
		validToMs,
	});
}

/**
 * True for a host runtime's own callback context: a non-array object whose prototype is neither
 * `Object.prototype` nor `null`, such as the `Server` instance Bun passes as the second argument
 * of `Bun.serve({ fetch })`. Such an object is never a transport record. A prototype that cannot
 * be read (a revoked or throwing proxy) is not a callback context.
 */
function hostCallbackContext(value: object): boolean {
	if (Array.isArray(value)) return false;
	try {
		const prototype = Object.getPrototypeOf(value) as unknown;
		return prototype !== Object.prototype && prototype !== null;
	} catch {
		return false;
	}
}

/**
 * The host's transport argument. `undefined` (no argument) is no transport, and so is a host
 * runtime's callback context (see `hostCallbackContext`): it is never identity evidence. Any
 * other value that is not a closed plain `{ peerCertificate? }` record with a valid certificate is
 * `invalid`: a host bug, refused closed rather than read as "no certificate".
 */
export function readTransport(value: unknown): TransportContext | undefined | "invalid" {
	if (value === undefined) return undefined;
	if (typeof value === "object" && value !== null && hostCallbackContext(value)) return undefined;
	const record = ownDataRecord(value);
	if (record === undefined) return "invalid";
	const keys = Object.keys(record);
	if (keys.length === 0) return Object.freeze({});
	if (keys.length !== 1 || keys[0] !== "peerCertificate") return "invalid";
	if (record["peerCertificate"] === undefined) return Object.freeze({});
	const peerCertificate = readPeerCertificate(record["peerCertificate"]);
	if (peerCertificate === undefined) return "invalid";
	return Object.freeze({ peerCertificate });
}
