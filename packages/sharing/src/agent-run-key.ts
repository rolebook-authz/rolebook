/**
 * The reserved idempotency keyspace of agent runs (`agrun.v<n>.<64 hex>`).
 *
 * Agent runs share the grant receipts and write journals of delegated authority. A derived key can
 * be written, sealed or recovered only through the agent-run facade: every generic path refuses the
 * whole keyspace, so a caller-chosen key can never occupy, replay or void an agent run's slot.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";

const RESERVED = /^agrun\.v[1-9][0-9]*\.[0-9a-f]{64}$/;

/** Whether `value` is a derived agent-run key of any version. */
export function isAgentRunKey(value: unknown): value is string {
	return typeof value === "string" && RESERVED.test(value);
}

const derive = (value: Readonly<Record<string, string>>) =>
	`agrun.v1.${createHash("sha256").update(canonicalValueJson(value)).digest("hex")}`;

/** The grant receipt key of one mandate: the owner and tenant are part of the receipt's own key. */
export function startKey(input: {
	readonly audience: string;
	readonly restoreEpoch: string;
	readonly key: string;
}): string {
	const { audience, restoreEpoch, key } = input;
	return derive({ v: "rolebook/agent-run-start/v1", audience, restoreEpoch, key });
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
