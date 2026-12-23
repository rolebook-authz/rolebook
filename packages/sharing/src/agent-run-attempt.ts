/**
 * Attempt handling for one invocation of an agent run, shared by the SQL adapters.
 *
 * An invocation is a delegated `managed.update` whose journal key is derived from the run and the
 * invocation ID. The delegated attempt token stays on the server: the caller holds the same payload
 * sealed under a second label whose associated data also names the audience, run, restore epoch and
 * invocation, so a handle opens only for the invocation that produced it.
 */
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { invokeKey, isAgentRunKey } from "./agent-run-key.js";
import { createAgentRunAttemptCursorSealer, createAttemptCursorSealer } from "./cursors.js";
import { bindAttemptAuthority, type DelegatedAttemptHandle } from "./delegated-attempt.js";
import { captureUntrusted } from "./delegated-capture.js";
import { captureOutcomeIdentity, type DelegatedOutcomeIdentity } from "./delegated-outcome.js";
import { prepareWriteAttempt } from "./delegated-write.js";
import { toRestoreEpochGate, type RestoreEpochAuthority } from "./restore-epoch.js";

/** Everything one invocation is bound to. Built by the facade from a verified run. */
export interface AgentRunAttemptScope {
	readonly tenantId: string;
	/** The verified agent, acting for `representedSubject`. */
	readonly actor: ResourceRef;
	readonly representedSubject: ResourceRef;
	readonly audience: string;
	readonly runId: string;
	readonly restoreEpoch: string;
	readonly invocationId: string;
}

export function createAgentRunAttemptRuntime(options: {
	readonly key: unknown;
	readonly source: RestoreEpochAuthority;
	readonly now: () => number;
	readonly application: string;
	readonly environment: string;
	readonly authoritySet: string;
}) {
	const { key, source, now, application, environment, authoritySet } = options;
	const inner = createAttemptCursorSealer(key);
	const outer = createAgentRunAttemptCursorSealer(key);
	const authorityOf = (tenant: string) => ({ application, environment, tenant, authoritySet });
	const captureScope = (scope: AgentRunAttemptScope) =>
		captureUntrusted(scope) as unknown as AgentRunAttemptScope;
	const identityOf = (scope: AgentRunAttemptScope): DelegatedOutcomeIdentity => ({
		tenantId: scope.tenantId,
		actor: scope.actor,
		representedSubject: scope.representedSubject,
		profile: "managed.update",
		idempotencyKey: invokeKey(scope),
	});
	const lookupKeyOf = (scope: AgentRunAttemptScope) =>
		captureOutcomeIdentity(identityOf(scope), isAgentRunKey).lookupKey;
	/** The payload belongs to exactly this invocation. Throws on anything unreadable. */
	const assertPayload = (payload: string, scope: AgentRunAttemptScope) => {
		const {
			originatingAuthority,
			originatingRestoreEpoch,
			originatingEpochSequence: _sequence,
			intentDigest: _digest,
			...identity
		} = JSON.parse(payload);
		if (
			captureOutcomeIdentity(identity, isAgentRunKey).lookupKey !== lookupKeyOf(scope) ||
			originatingRestoreEpoch !== scope.restoreEpoch ||
			canonicalValueJson(originatingAuthority) !== canonicalValueJson(authorityOf(scope.tenantId))
		)
			throw new TypeError("Agent run attempt belongs to another invocation");
	};
	return Object.freeze({
		admitRestoreEpoch: (tenantId: string) =>
			toRestoreEpochGate({ authority: authorityOf(tenantId), source, now }),
		/** Re-seals the payload of a delegated token for the caller; `undefined` when it does not match. */
		sealAttempt(value: AgentRunAttemptScope, token: DelegatedAttemptHandle): string | undefined {
			try {
				const scope = captureScope(value);
				const payload = inner.unseal(token, scope);
				assertPayload(payload, scope);
				return outer.seal(payload, scope);
			} catch {
				return undefined;
			}
		},
		/** The reverse: a fresh delegated token that must stay on the server. */
		openAttempt(value: AgentRunAttemptScope, handle: string): DelegatedAttemptHandle | undefined {
			try {
				const scope = captureScope(value);
				const payload = outer.unseal(handle, scope);
				assertPayload(payload, scope);
				return inner.seal(payload, scope) as DelegatedAttemptHandle;
			} catch {
				return undefined;
			}
		},
		/** Prepares and opens attempts for one invocation, and for no other key or profile. */
		forInvocation(value: AgentRunAttemptScope) {
			const scope = captureScope(value);
			const { tenantId, actor, representedSubject, audience, runId } = scope;
			const context = Object.freeze({ tenantId, actor });
			const idempotencyKey = invokeKey(scope);
			const lookupKey = lookupKeyOf(scope);
			const sealer = bindAttemptAuthority(
				inner,
				{ authority: authorityOf(tenantId), source, now },
				isAgentRunKey,
			);
			return Object.freeze({
				idempotencyKey,
				prepare: (epoch: string, intent: unknown) =>
					prepareWriteAttempt(sealer, context, epoch, "managed.update", idempotencyKey, intent, {
						dispatch: { mode: "delegated", representedSubject, actor, grantId: runId, audience },
					}),
				async open(token: DelegatedAttemptHandle) {
					const opened = await sealer.open(token, context);
					return opened?.handle.identity.lookupKey === lookupKey ? opened : null;
				},
			});
		},
	});
}
