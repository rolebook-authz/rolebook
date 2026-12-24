import type { ResourceRef } from "@rolebook/core";
import { isAgentRunKey } from "./agent-run-key.js";
import { validOpaqueId } from "./commands.js";
import { captureUntrusted } from "./delegated-capture.js";
import { captureOutcomeIdentity, type DelegatedOutcomeIdentity } from "./delegated-outcome.js";

export interface DelegatedReceiptBinding {
	readonly dispatchMode: "delegated";
	readonly representedSubject: ResourceRef;
	readonly profile: Exclude<DelegatedOutcomeIdentity["profile"], "check">;
	readonly delegatedLookupKey: string;
	readonly intentDigest: string;
}

const operations = {
	"protected.update": "protected.update.v1",
	"managed.update": "managed.update.v1",
	"managed.updates": "managed.update.batch.v1",
	"managed.delete": "managed.delete.v1",
	"managed.move": "managed.move.v1",
} as const;

/** The slot's key comes from the stored primary key, never from a caller, so a run's key is valid. */
const storedKey = (value: unknown) => validOpaqueId(value) || isAgentRunKey(value);

/** Verify the stored identity against the actual protected primary key, independent of the proposed retry. */
export function captureProtectedBinding(
	raw: DelegatedReceiptBinding,
	slot: Pick<DelegatedOutcomeIdentity, "tenantId" | "actor" | "idempotencyKey">,
	operation: unknown,
): DelegatedReceiptBinding {
	const binding = captureUntrusted(raw) as unknown as DelegatedReceiptBinding | undefined;
	if (!binding) throw new TypeError("Invalid delegated receipt identity");
	const { profile, representedSubject, delegatedLookupKey, intentDigest } = binding;
	const identity = captureOutcomeIdentity({ ...slot, representedSubject, profile }, storedKey);
	if (
		Object.keys(binding).length !== 5 ||
		binding.dispatchMode !== "delegated" ||
		!Object.hasOwn(operations, profile) ||
		operations[profile] !== operation ||
		identity.lookupKey !== delegatedLookupKey ||
		typeof intentDigest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(intentDigest)
	)
		throw new TypeError("Invalid delegated receipt identity");
	return Object.freeze({
		dispatchMode: "delegated",
		profile,
		representedSubject: identity.representedSubject,
		delegatedLookupKey,
		intentDigest,
	});
}

export function isProtectedReceiptOperation(operation: unknown): boolean {
	return Object.values(operations).some((value) => value === operation);
}
