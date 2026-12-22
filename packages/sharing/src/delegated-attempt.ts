import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { isAgentRunKey } from "./agent-run-key.js";
import { createAttemptCursorSealer } from "./cursors.js";
import { captureUntrusted } from "./delegated-capture.js";
import { delegatedIntentDigest } from "./delegated-grants.js";
import {
	captureOutcomeIdentity,
	delegatedHandleFromDigest,
	prepareDelegatedOutcome,
	type DelegatedOutcomeIdentity,
	type ResolvedOutcome,
} from "./delegated-outcome.js";
import {
	toRestoreEpochGate,
	type AdmittedRestoreEpochGate,
	type RestoreEpochAuthority,
	type RestoreEpochLease,
} from "./restore-epoch.js";

declare const sealed: unique symbol;
export type DelegatedAttemptHandle = string & { readonly [sealed]: true };

export function createDelegatedAttemptSealer(options: {
	readonly key: unknown;
	readonly source: RestoreEpochAuthority;
	readonly authority: RestoreEpochLease["authority"];
	readonly now: () => number;
}) {
	return createAttemptAuthorityBinder(options.key)(options);
}
export type ScopedAuthority = Omit<Parameters<typeof createDelegatedAttemptSealer>[0], "key">;
export function createAttemptAuthorityBinder(key: unknown) {
	let cursor: ReturnType<typeof createAttemptCursorSealer>;
	try {
		cursor = createAttemptCursorSealer(key);
	} catch (cause) {
		throw new TypeError("Invalid delegated attempt sealing key", { cause });
	}
	return (options: ScopedAuthority) =>
		bindAttemptAuthority(cursor, options, (idempotencyKey) => !isAgentRunKey(idempotencyKey));
}
/**
 * `admits` partitions the keyspace: a sealer neither issues nor opens a handle for a key it does
 * not admit. Generic sealers exclude the reserved agent-run keys; the agent-run sealer requires them.
 */
export function bindAttemptAuthority(
	cursor: ReturnType<typeof createAttemptCursorSealer>,
	options: ScopedAuthority,
	admits: (idempotencyKey: string) => boolean,
) {
	const authority = captureUntrusted(options.authority) as RestoreEpochLease["authority"];
	const { source, now } = options;
	const admit: () => Promise<AdmittedRestoreEpochGate | null> = () =>
		toRestoreEpochGate({ authority, source, now });
	const open = async (
		token: DelegatedAttemptHandle,
		trusted: { readonly tenantId: string; readonly actor: ResourceRef },
	) => {
		try {
			const scope = captureUntrusted(trusted) as unknown as typeof trusted;
			const payload = JSON.parse(cursor.unseal(token, scope));
			const {
				originatingAuthority,
				originatingRestoreEpoch,
				originatingEpochSequence,
				intentDigest,
				...identity
			} = payload;
			const captured = captureOutcomeIdentity(identity);
			if (!admits(captured.idempotencyKey)) return null;
			const gate = await admit();
			if (
				!gate ||
				canonicalValueJson(originatingAuthority) !== canonicalValueJson(gate.lease.authority) ||
				originatingRestoreEpoch !== gate.epoch ||
				originatingEpochSequence !== gate.lease.epochSequence ||
				captured.tenantId !== gate.lease.authority.tenant ||
				captured.tenantId !== scope.tenantId ||
				canonicalValueJson(captured.actor) !== canonicalValueJson(scope.actor) ||
				captured.profile === "check" ||
				typeof intentDigest !== "string" ||
				!/^sha256:[a-f0-9]{64}$/.test(intentDigest)
			)
				return null;
			return Object.freeze({
				gate,
				handle: delegatedHandleFromDigest(captured, intentDigest, gate),
			});
		} catch {
			return null;
		}
	};
	const issueForExecution = async (identity: DelegatedOutcomeIdentity, intent: unknown) => {
		const prepared = prepareDelegatedOutcome({ identity, intent });
		const { lookupKey: _key, ...scope } = prepared.identity;
		if (!admits(scope.idempotencyKey)) return null;
		const gate = await admit();
		if (!gate || scope.tenantId !== gate.lease.authority.tenant || scope.profile === "check")
			return null;
		const token = cursor.seal(
			canonicalValueJson({
				...scope,
				originatingAuthority: gate.lease.authority,
				originatingRestoreEpoch: gate.epoch,
				originatingEpochSequence: gate.lease.epochSequence,
				intentDigest: prepared.intentDigest,
			}),
			scope,
		) as DelegatedAttemptHandle;
		return Object.freeze({
			token,
			gate,
			handle: delegatedHandleFromDigest(prepared.identity, prepared.intentDigest, gate),
		});
	};
	return Object.freeze({
		issueForExecution,
		async issue(identity: DelegatedOutcomeIdentity, intent: unknown) {
			return (await issueForExecution(identity, intent))?.token ?? null;
		},
		open,
		async openForExecution(
			token: DelegatedAttemptHandle,
			identity: DelegatedOutcomeIdentity,
			intent: unknown,
		) {
			const captured = captureOutcomeIdentity(identity);
			const digest = delegatedIntentDigest({ profile: captured.profile, intent });
			const opened = await open(token, captured);
			return opened &&
				opened.handle.identity.lookupKey === captured.lookupKey &&
				opened.handle.intentDigest === digest
				? { ...opened, token }
				: null;
		},
	});
}

/** Resolve an attempt on a protected writer already scoped to the authenticated tenant and actor. */
export function resolveOutcome(
	writer: {
		readonly resolveOutcome: (token: DelegatedAttemptHandle) => Promise<ResolvedOutcome>;
	},
	token: DelegatedAttemptHandle,
): Promise<ResolvedOutcome> {
	return writer.resolveOutcome(token);
}
