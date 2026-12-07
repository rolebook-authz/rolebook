import type { WireRef } from "./wire.js";
export interface GrantSelector {
	readonly grantId: string;
	readonly representedSubject: WireRef;
	readonly audience: string;
}
export interface GrantFields {
	readonly resourceWide: boolean;
	readonly exact?: readonly string[];
}
export interface GrantOperation {
	readonly profile:
		| "check"
		| "protected.update"
		| "managed.update"
		| "managed.updates"
		| "managed.delete"
		| "managed.move";
	readonly permission: string;
	readonly fields: GrantFields;
}
export interface GrantAnchor {
	readonly resource: WireRef;
	readonly incarnationId: string;
	readonly appliesTo: "self" | "descendants";
}
export interface GrantBounds {
	readonly operations: readonly GrantOperation[];
	readonly modes: readonly ("check" | "write")[];
	readonly anchors: readonly GrantAnchor[];
	readonly notBefore: number;
	readonly expiresAt: number;
}
export interface GrantChainEntry {
	readonly id: string;
	readonly incarnation: string;
	readonly revision: number;
	readonly expiresAt: number;
}
export interface GrantWitness {
	readonly schema: "rolebook/delegation-witness/v1";
	readonly chain: readonly GrantChainEntry[];
	readonly chainExpiresAt: number;
}
export interface GrantSummary {
	readonly id: string;
	readonly representedSubject: WireRef;
	readonly issuer: WireRef;
	readonly delegate: WireRef;
	readonly revision: number;
	readonly expiresAt: number;
	readonly status: "active" | "scheduled" | "expired" | "revoked";
}
export interface DelegatedCheckRequest {
	readonly dispatch: GrantSelector;
	readonly permission: string;
	readonly resource: WireRef;
	readonly field?: string;
}
export interface DelegatedIssueRootRequest {
	readonly delegate: WireRef;
	readonly audience: string;
	readonly bounds: GrantBounds;
	readonly maxOnwardHops: number;
	readonly idempotencyKey: string;
}
export interface DelegatedIssueChildRequest {
	readonly parentGrantId: string;
	readonly delegate: WireRef;
	readonly bounds: GrantBounds;
	readonly idempotencyKey: string;
}
export interface DelegatedNarrowRequest {
	readonly grantId: string;
	readonly expectedRevision: number;
	readonly bounds?: GrantBounds;
	readonly maxOnwardHops?: number;
}
export interface DelegatedRevokeRequest {
	readonly grantId: string;
}
export interface DelegatedListGrantsRequest {
	readonly role: "representedSubject" | "issuer";
	readonly includeRevoked?: boolean;
	readonly includeExpired?: boolean;
	readonly limit: number;
	readonly cursor?: string;
}
export interface DelegatedResolveOutcomeRequest {
	readonly attemptHandle: string;
	readonly intent: unknown;
}
export interface DelegatedAllowed {
	readonly code: "ALLOWED";
	readonly witness?: GrantWitness;
}
export interface DelegatedDenied {
	readonly code: "REFUSED" | "UNAVAILABLE";
}
export interface GrantApplied {
	readonly ok: true;
	readonly code: "APPLIED" | "ALREADY_APPLIED";
	readonly grantId: string;
}
export interface GrantRejected {
	readonly ok: false;
	readonly code: "REFUSED" | "UNAVAILABLE" | "INVALID_REQUEST" | "CONFLICT";
}
export interface GrantPage {
	readonly ok: true;
	readonly grants: readonly GrantSummary[];
	readonly nextCursor?: string;
}
export interface AttemptReceipt {
	readonly status: "receipt";
	readonly receipt: unknown;
}
export interface AttemptOutcome {
	readonly status: "void" | "conflict" | "unknown" | "unavailable";
}
export type DelegatedCheckResult = DelegatedAllowed | DelegatedDenied;
export type GrantWriteResult = GrantApplied | GrantRejected;
export type GrantListResult = GrantPage | GrantRejected;
export type AttemptResult = AttemptReceipt | AttemptOutcome;
