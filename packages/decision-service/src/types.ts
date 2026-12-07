import type { BindInput, TrustedResource } from "@rolebook/core";

/** The frozen Core-v4 binding shape an authority document carries. */
export type CoreBindInput = BindInput;
/** The frozen Core-v4 resource snapshot shape an authority document carries. */
export type CoreTrustedResource = TrustedResource;

/** A closed `{type,id}` reference in Core's ref grammar (safe-name type, opaque id of 1..128). */
export interface Ref {
	readonly type: string;
	readonly id: string;
}

/** One requested check. `field` is omitted, never null, for a resource-wide check. */
export interface CheckItem {
	readonly subject: Ref;
	readonly resource: Ref;
	readonly action: string;
	readonly field?: string;
}

interface EnvelopeHeader {
	readonly contract: "rolebook/decision-service/v1";
	readonly semanticProfile: "rolebook/core-v4";
	readonly scalarProfile: "rolebook/scalars-p1/v1";
	readonly model: { readonly kind: "current" };
	readonly freshness: { readonly kind: "captured_inputs" };
}

/** Body of `POST /v1/scopes/{scopeId}/decisions:check`. */
export interface CheckEnvelope extends EnvelopeHeader {
	readonly check: CheckItem;
}

/** Body of `POST /v1/scopes/{scopeId}/decisions:checkBatch`. 1..100 items with unique ids. */
export interface BatchEnvelope extends EnvelopeHeader {
	readonly checks: readonly { readonly id: string; readonly check: CheckItem }[];
}

/** What a credential verifier proved about the caller. Not the evaluated subject. */
export interface CredentialIdentity {
	readonly credentialId: string;
	readonly actorId: string;
}

/**
 * A TLS client certificate that the trusted HTTP host's TLS stack already verified against its
 * configured trust anchors during the handshake. It is server-only evidence: the service never
 * builds one from request headers, and a host must never build one from a header either, unless it
 * terminates mTLS itself behind an explicitly trusted proxy hop.
 */
export interface VerifiedPeerCertificate {
	/** Lowercase hex SHA-256 of the certificate's DER bytes, 64 characters. */
	readonly fingerprint256: string;
	/** The subject distinguished name as the TLS stack printed it. Opaque, 1..1024 printable ASCII. */
	readonly subject: string;
	/** The issuer distinguished name as the TLS stack printed it. Opaque, 1..1024 printable ASCII. */
	readonly issuer: string;
	/** Subject alternative names as `TYPE:value` (`URI:spiffe://...`, `DNS:...`), at most 64. */
	readonly subjectAltNames: readonly string[];
	/** Uppercase hex serial number, 1..128 characters. */
	readonly serialNumber: string;
	/** Validity window start and end, Unix milliseconds. */
	readonly validFromMs: number;
	readonly validToMs: number;
}

/**
 * Connection facts a trusted host passes beside the `Request`. Never derived from HTTP headers.
 */
export interface TransportContext {
	readonly peerCertificate?: VerifiedPeerCertificate;
}

/**
 * Which caller evidence satisfies authentication. `bearer` (the default) requires one Bearer
 * `Authorization` header. `mtls` requires a verified peer certificate passed by the host; a
 * present header is still grammar-checked (401 when malformed) but never reaches the verifier.
 * `bearer_or_mtls` accepts either, and only there does a header take precedence over the
 * certificate; a malformed `Authorization` header is still 401, never a fallback to the
 * certificate.
 */
export type TransportAuth = "bearer" | "mtls" | "bearer_or_mtls";

/** What a credential verifier receives. `transport` is present only when the host supplied one. */
export interface CredentialVerifierInput {
	/**
	 * The whole, grammar-checked `Authorization` header, or undefined when none was sent. Always
	 * undefined under `transportAuth: "mtls"`, where identity comes from the certificate alone.
	 */
	readonly authorization: string | undefined;
	readonly signal: AbortSignal;
	readonly deadlineMonotonicMs: number;
	readonly transport?: TransportContext;
}

/**
 * Verifies the caller's credential: the whole, already grammar-checked `Authorization` header
 * and, when the host passed one, the verified TLS peer certificate. Return `null` for a credential
 * that is not valid. Throwing means the verifier is unavailable (503), never anonymous.
 */
export interface CredentialVerifier {
	verify(input: CredentialVerifierInput): Promise<CredentialIdentity | null>;
}

export type GrantOperation = "check" | "check_batch";

export type SubjectSelector =
	| { readonly kind: "bound"; readonly subject: Ref }
	| { readonly kind: "any_in_scope" };

/** Maps exactly one (credentialId, actorId) pair to one scope and its operations. */
export interface CredentialGrant {
	readonly credentialId: string;
	readonly actorId: string;
	readonly scopeId: string;
	readonly operations: readonly GrantOperation[];
	readonly subjectSelector: SubjectSelector;
}

/** Input to `AuthorityProvider.load`. Frozen; `itemId` only for batch items. */
export interface AuthorityLoadInput {
	readonly scopeId: string;
	readonly actorId: string;
	readonly subject: Ref;
	readonly resource: Ref;
	/** `resource.type + ":" + action`. */
	readonly permission: string;
	readonly field?: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policyDigest: string;
	readonly requestId: string;
	readonly itemId?: string;
	readonly signal: AbortSignal;
	readonly deadlineMonotonicMs: number;
}

export type AuthorityLoadResult =
	| { readonly kind: "complete"; readonly bytes: Uint8Array }
	| { readonly kind: "not_found" }
	| { readonly kind: "unavailable" };

/**
 * A trusted authority adapter. `complete` carries the raw P1 bytes of one `AuthorityDocument`.
 * The service cannot prove a dishonest adapter's completeness; deployment qualification can.
 */
export interface AuthorityProvider {
	load(input: AuthorityLoadInput): Promise<AuthorityLoadResult>;
}

/** The decoded shape of the P1 bytes a provider returns for `complete`. */
export interface AuthorityDocument {
	readonly authorityProfileId: string;
	readonly scopeId: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policyDigest: string;
	readonly observedAtMs: number;
	/** Opaque ASCII 1..128. Not an ordering token, not a checkpoint, not a write fence. */
	readonly sourceRevision: string;
	readonly complete: true;
	readonly binding: CoreBindInput;
	readonly resource: CoreTrustedResource;
}

/** One scope's pinned deployment. Compiled and frozen at registration. */
export interface ScopeDeployment {
	readonly scopeId: string;
	readonly generation: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	/** Raw P1 bytes of a Rolebook policy, at most 1 MiB. Copied at registration. */
	readonly policyP1: Uint8Array;
	readonly authorityProfileId: string;
	readonly provider: AuthorityProvider;
	/** Integer 0..60000. 5000 is the recommended setting. */
	readonly maxFactAgeMs: number;
}

export interface Registry {
	readonly grants: readonly CredentialGrant[];
	readonly scopes: readonly ScopeDeployment[];
}

export interface Clock {
	/** Nonnegative safe-integer Unix milliseconds. */
	wallNowMs(): number;
	/** Finite, nonnegative, nondecreasing milliseconds. */
	monotonicNowMs(): number;
}

export type ErrorCode =
	| "route_not_found"
	| "method_not_allowed"
	| "unauthenticated"
	| "forbidden"
	| "subject_or_resource_unavailable"
	| "request_too_large"
	| "unsupported_media"
	| "malformed_input"
	| "unsupported_profile"
	| "unsupported_model"
	| "unsupported_freshness"
	| "scope_busy"
	| "service_busy"
	| "authentication_unavailable"
	| "authority_unavailable"
	| "authority_invalid"
	| "configuration_changed"
	| "clock_unavailable"
	| "deadline_exceeded"
	| "internal_fault";

/** Redacted operator event. `requestId` is empty only when no request ID could be generated. */
export interface DiagnosticEvent {
	readonly requestId: string;
	readonly error: ErrorCode;
	readonly category: string;
	readonly profileId?: string;
}

export interface DecisionServiceConfig {
	readonly clock: Clock;
	/** Cryptographically secure random bytes of exactly `length`. */
	readonly randomBytes: (length: number) => Uint8Array;
	readonly credentialVerifier: CredentialVerifier;
	/** Which caller evidence authenticates. Defaults to `bearer`. */
	readonly transportAuth?: TransportAuth;
	readonly initialRegistry: Registry;
	readonly decisionTelemetry?: import("./decision-buffer.js").ServiceDecisionTelemetry;
	readonly onDiagnostic?: (event: DiagnosticEvent) => void;
}

export interface DecisionService {
	readonly decisionTelemetryMetrics: {
		readonly preAdmissionRefusals: number;
		readonly bufferDropped: number;
		readonly sinkErrors: number;
	};
	/**
	 * Framework-neutral Fetch handler. Never rejects. `transport` carries server-only connection
	 * facts (the verified TLS peer certificate) from a trusted host; it is never read from headers.
	 * A host runtime's own callback context in that position (an object whose prototype is neither
	 * `Object.prototype` nor `null`, such as the `Server` Bun passes from `Bun.serve({ fetch })`)
	 * is ignored as no transport, so `fetch` can be mounted directly. A malformed plain
	 * `{ ... }` transport record is still a host fault (500 `internal_fault`).
	 */
	fetch(request: Request, transport?: TransportContext | object): Promise<Response>;
	/** Validates and compiles `next` completely, then swaps it in atomically. Throws on failure. */
	replaceRegistry(next: Registry): void;
	/** Refuses new calls, aborts active work and resolves once every started callback settled. */
	close(): Promise<void>;
}

export type DecisionCode = "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED";

export interface Decision {
	readonly kind: "decision";
	readonly allowed: boolean;
	readonly code: DecisionCode;
	readonly policy: {
		readonly modelId: string;
		readonly policyGeneration: string;
		readonly digest: string;
	};
	readonly consistency: {
		readonly kind: "captured_inputs";
		readonly observedAtMs: number;
		readonly evaluatedAtMs: number;
	};
}

export interface NoDecision {
	readonly kind: "no_decision";
	readonly error: ErrorCode;
}

export type SingleResponse = (Decision | NoDecision) & { readonly requestId: string };

export type BatchResponse =
	| {
			readonly kind: "batch";
			readonly requestId: string;
			readonly results: readonly {
				readonly id: string;
				readonly result: Decision | NoDecision;
			}[];
	  }
	| (NoDecision & { readonly requestId: string });
