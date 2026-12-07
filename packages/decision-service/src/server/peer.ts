import { createHash, X509Certificate } from "node:crypto";
import { readPeerCertificate } from "../transport.js";
import type { VerifiedPeerCertificate } from "../types.js";

/** The parts of a Node `TLSSocket` this module reads. Plain TCP sockets have neither member. */
interface MaybeTlsSocket {
	readonly authorized?: unknown;
	readonly getPeerCertificate?: (detailed?: boolean) => { readonly raw?: unknown } | null;
}

/** A distinguished name on one printable-ASCII line; other characters become `\uXXXX`. */
function distinguishedName(value: string): string {
	return value
		.split("\n")
		.join(", ")
		.replace(
			/[^\x20-\x7e]/g,
			(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
}

/**
 * Maps the DER bytes of a certificate the TLS stack verified to a `VerifiedPeerCertificate`, or
 * undefined when the certificate cannot be represented in the service's closed grammar (which the
 * service then treats as no certificate: fail closed).
 */
export function certificateFromDer(raw: Uint8Array): VerifiedPeerCertificate | undefined {
	let certificate: X509Certificate;
	try {
		certificate = new X509Certificate(raw);
	} catch {
		return undefined;
	}
	const altNames = certificate.subjectAltName;
	return readPeerCertificate({
		fingerprint256: createHash("sha256").update(raw).digest("hex"),
		subject: distinguishedName(certificate.subject),
		issuer: distinguishedName(certificate.issuer),
		subjectAltNames: altNames === undefined || altNames === "" ? [] : altNames.split(", "),
		serialNumber: certificate.serialNumber.toUpperCase(),
		validFromMs: Date.parse(certificate.validFrom),
		validToMs: Date.parse(certificate.validTo),
	});
}

/**
 * The verified client certificate of a TLS connection: only when the handshake authorized it
 * against the configured trust anchors (`socket.authorized === true`). Never read from headers.
 */
export function peerCertificateFromSocket(socket: unknown): VerifiedPeerCertificate | undefined {
	const tls = socket as MaybeTlsSocket;
	if (tls.authorized !== true || typeof tls.getPeerCertificate !== "function") return undefined;
	const raw = tls.getPeerCertificate(false)?.raw;
	if (!(raw instanceof Uint8Array) || raw.length === 0) return undefined;
	return certificateFromDer(raw);
}
