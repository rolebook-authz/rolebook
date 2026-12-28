/**
 * The internal idempotency keys of agent runs (`agrun.v1.<128 hex>`, 137 characters).
 *
 * Agent runs share the grant receipts and write journals of delegated authority. Their keys are
 * longer than an opaque ID can be, so they lie outside the domain of application keys: every
 * generic path, in every published version, rejects one before any database access. Nothing is
 * reserved, and every key an application could use before stays an ordinary key.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";

const PATTERN = /^agrun\.v1\.[0-9a-f]{128}$/;

/**
 * Whether `value` is a derived agent-run key. A value that is also a valid opaque ID never is: if
 * that limit were raised, runs would fail closed instead of sharing keys with applications.
 */
export function isAgentRunKey(value: unknown): value is string {
	return typeof value === "string" && !validOpaqueId(value) && PATTERN.test(value);
}

const derive = (value: Readonly<Record<string, string>>) =>
	`agrun.v1.${createHash("sha512").update(canonicalValueJson(value)).digest("hex")}`;

/** The grant receipt key of one mandate: the owner and tenant are part of the receipt's own key. */
export function startKey(input: {
	readonly audience: string;
	readonly restoreEpoch: string;
	readonly key: string;
}): string {
	const { audience, restoreEpoch, key } = input;
	return derive({ v: "rolebook/agent-run-start/v1", audience, restoreEpoch, key });
}

/** The grant receipt key of one approved mandate request; `start()` cannot derive it. */
export function mandateRequestKey(input: {
	readonly audience: string;
	readonly restoreEpoch: string;
	readonly requestId: string;
}): string {
	const { audience, restoreEpoch, requestId } = input;
	return derive({ v: "rolebook/mandate-request-issue/v1", audience, restoreEpoch, requestId });
}

/** The write journal key of one invocation of one run. */
export function invokeKey(input: {
	readonly tenantId: string;
	readonly audience: string;
	readonly runId: string;
	readonly invocationId: string;
}): string {
	const { tenantId, audience, runId, invocationId } = input;
	return derive({
		v: "rolebook/agent-run-invocation/v1",
		tenant: tenantId,
		audience,
		runId,
		invocationId,
	});
}
