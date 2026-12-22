import {
	canonicalValueJson,
	type ResourceRef,
	type RolebookPolicy,
	type TrustedResource,
} from "@rolebook/core";
import {
	actionPermission,
	bindPrincipal,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { isAgentRunKey } from "./agent-run-key.js";
import type { createDelegatedAttemptSealer, DelegatedAttemptHandle } from "./delegated-attempt.js";
import {
	combinePartyDecisions,
	DELEGATION_LIMITS,
	type DelegatedDispatch,
	type DelegationTuple,
	type DelegatedProfile,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import type { DelegationGrantService, DelegationGrantSession } from "./delegated-grant-service.js";
import { captureDelegatedDispatch } from "./delegated-grants.js";
import {
	assertEmptyOutcomeProof,
	beginDelegatedWrite,
	commitDelegatedWrite,
	effectDeadline,
	type DelegatedOutcomeSession,
} from "./delegated-outcome.js";
import type { DelegatedReceiptBinding } from "./delegated-receipt.js";
import type { SharingAccessSnapshot, TenantContext, TenantPrincipal } from "./types.js";

export interface DelegatedWriteOptions {
	readonly dispatch: DelegatedDispatch;
	readonly attemptHandle?: DelegatedAttemptHandle;
}

/** Deployment-owned authority for grants, live incarnations, and classified request facts. */
export interface DelegatedWriteAuthority<Tx> {
	readonly service: DelegationGrantService;
	readonly resolveAnchor: (
		tx: Tx,
		tenantId: string,
		resource: ResourceRef,
	) => Promise<{ readonly incarnationId: string } | undefined>;
	readonly loadDurableContext?: (
		tx: Tx,
		scope: TenantContext,
		loaders: readonly string[],
	) => Promise<Readonly<Record<string, unknown>>>;
}

export class DelegatedWriteError extends Error {
	constructor(
		readonly code: "REFUSED" | "CONFLICT" | "OUTCOME_VOID" | "UNAVAILABLE",
		readonly attemptHandle?: DelegatedAttemptHandle,
	) {
		super(`Delegated write: ${code}`);
		this.name = "DelegatedWriteError";
	}
}

type PrepareWriteAttempt = typeof prepareAttempt;

/**
 * Generic delegated writes. A reserved agent-run key is refused before any handle is issued or
 * opened and before any database access; only the agent-run runtime prepares one.
 */
export const prepareWriteAttempt: PrepareWriteAttempt = async (
	sealer,
	scope,
	epoch,
	profile,
	idempotencyKey,
	intent,
	options,
) => {
	if (isAgentRunKey(idempotencyKey)) throw new DelegatedWriteError("REFUSED");
	return prepareAttempt(sealer, scope, epoch, profile, idempotencyKey, intent, options);
};

/** The unguarded preparation: `sealer` decides which keyspace it admits. */
export async function prepareAttempt(
	sealer: ReturnType<typeof createDelegatedAttemptSealer> | undefined,
	scope: TenantContext,
	epoch: string,
	profile: Exclude<DelegatedProfile, "check">,
	idempotencyKey: string,
	intent: unknown,
	options: DelegatedWriteOptions,
) {
	const captured = captureUntrusted(options, { maxString: 22000 }) as unknown as
		| DelegatedWriteOptions
		| undefined;
	if (
		!captured ||
		!Object.hasOwn(captured, "dispatch") ||
		Object.keys(captured).length !== (Object.hasOwn(captured, "attemptHandle") ? 2 : 1)
	)
		throw new DelegatedWriteError("REFUSED");
	const supplied = Object.hasOwn(captured, "attemptHandle") ? captured.attemptHandle : undefined;
	if (supplied !== undefined && typeof supplied !== "string")
		throw new DelegatedWriteError("UNAVAILABLE");
	const dispatch = captureDelegatedDispatch(captured.dispatch);
	if (!dispatch || canonicalValueJson(dispatch.actor) !== canonicalValueJson(scope.actor))
		throw new DelegatedWriteError("REFUSED");

	const identity = {
		tenantId: scope.tenantId,
		actor: scope.actor,
		representedSubject: dispatch.representedSubject,
		profile,
		idempotencyKey,
	};
	const opened =
		supplied === undefined
			? await sealer?.issueForExecution(identity, intent)
			: await sealer?.openForExecution(supplied, identity, intent);
	if (!opened || opened.gate.epoch !== epoch)
		throw new DelegatedWriteError("UNAVAILABLE", supplied);
	return { ...opened, dispatch };
}

type Attempt = Awaited<ReturnType<typeof prepareWriteAttempt>>;

export interface WriteCheck {
	readonly resource: ResourceRef;
	readonly ancestors: readonly ResourceRef[];
	readonly permission: string;
	readonly field?: string;
	readonly incarnationId?: string;
}

export async function beginWriteTransaction<Tx, Receipt>(
	tx: Tx,
	authority: DelegatedWriteAuthority<Tx>,
	scope: TenantContext,
	attempt: Attempt,
	session: DelegatedOutcomeSession,
	grantSession: () => Promise<DelegationGrantSession>,
) {
	const { handle, gate, token, dispatch } = attempt;

	let grants: DelegationGrantSession | undefined;
	const admission = await beginDelegatedWrite({
		handle,
		gate,
		dispatch,
		session,
		service: authority.service,
		grantSession: async () => {
			grants = await grantSession();
			return grants;
		},
	});
	if (admission.status === "conflict") throw new DelegatedWriteError("CONFLICT", token);
	if (admission.status === "refused") throw new DelegatedWriteError("REFUSED", token);
	if (admission.status === "found") {
		if (admission.kind === "void") throw new DelegatedWriteError("OUTCOME_VOID", token);
		// The native journal authenticated and decoded the same receipt in the pair lookup.
		return { status: "replayed", receipt: admission.receipt as Receipt } as const;
	}
	const events = grants?.decisionEvents;
	if (!events) throw new DelegatedWriteError("UNAVAILABLE", token);
	const proof = admission.proof;
	const assertEmpty = () => assertEmptyOutcomeProof({ session, handle, proof });
	const resolveAnchor = (ref: ResourceRef) => authority.resolveAnchor(tx, scope.tenantId, ref);
	type Locked = Extract<Awaited<ReturnType<typeof admission.lockChain>>, { ok: true }>;
	let locked: Locked | undefined;
	return {
		status: "new" as const,
		selection: admission.selection,
		assertEmpty,
		async lock(checks: readonly WriteCheck[], policy: RolebookPolicy) {
			const tuples: DelegationTuple[] = [];
			const incarnation = async (ref: ResourceRef) => {
				const live = await resolveAnchor(ref);
				if (!live) throw new DelegatedWriteError("UNAVAILABLE", token);
				return live.incarnationId;
			};
			for (const check of checks) {
				const ancestry = [];
				for (const ref of check.ancestors)
					ancestry.push({ ...ref, incarnationId: await incarnation(ref) });
				tuples.push({
					permission: check.permission,
					resource: check.resource,
					incarnationId: check.incarnationId ?? (await incarnation(check.resource)),
					ancestry,
					...(check.field !== undefined && { field: check.field }),
				});
			}
			const loader = authority.loadDurableContext;
			const result = await admission.lockChain({
				tuples,
				policy,
				resolveAnchor,
				...(loader && { loadDurableContext: (names) => loader(tx, scope, names) }),
			});
			if (!result.ok) throw new DelegatedWriteError(result.code, token);
			locked = result;
			return {
				...(result.context && { context: result.context }),
				chainExpiresAt: result.witness.chainExpiresAt,
			};
		},
		async commit<R extends { readonly receiptId: string }>(input: {
			receipt: R;
			resources: readonly ResourceRef[];
			maxLifetimeMs: number;
			seal: () => Promise<string>;
			record: (
				receipt: R & { readonly sealedAt: string },
				binding: DelegatedReceiptBinding,
			) => Promise<void>;
		}) {
			if (!locked) throw new DelegatedWriteError("UNAVAILABLE", token);
			const { sealedAt } = await commitDelegatedWrite(
				{
					session,
					handle,
					gate,
					proof,
					receipt: input.receipt,
					witness: locked.witness,
					startedAt: locked.startedAt,
					deadline: effectDeadline(locked.startedAt, input.maxLifetimeMs, locked.witness),
				},
				{
					resources: input.resources,
					seal: async () => Date.parse(await input.seal()),
					recordProtected: (receipt, binding) =>
						input.record(receipt as R & { readonly sealedAt: string }, binding),
					appendDecision: (event) => events.append(event),
				},
			);
			return Object.freeze({ ...input.receipt, sealedAt: new Date(sealedAt).toISOString() });
		},
	};
}

export function delegatedTargetPermission(access: SharingAccess, type: string, action: string) {
	const permission = actionPermission(resourceConfiguration(access.resources, type), action);
	if (!permission) throw new DelegatedWriteError("REFUSED");
	return permission;
}

export function authorizeWriteParties(input: {
	readonly access: SharingAccess;
	readonly permission: string;
	readonly fields: readonly (string | undefined)[];
	readonly parties: readonly { principal: TenantPrincipal; state: SharingAccessSnapshot }[];
	readonly context: Readonly<Record<string, unknown>> | undefined;
}) {
	const decisions = input.parties.map(({ principal, state }) => {
		const config = resourceConfiguration(input.access.resources, state.resource.ref.type);
		const binding =
			config &&
			bindPrincipal(
				input.access,
				config,
				state,
				principal,
				input.context ? { requestContext: input.context } : {},
			);
		return { binding, resource: state.resource };
	});
	for (const field of input.fields) {
		const [subject, ...delegates] = decisions.map(
			({ binding, resource }) =>
				binding?.bound.check({
					permission: input.permission,
					resource,
					...(field !== undefined && { field }),
				}).code,
		);
		const outcome = combinePartyDecisions(delegates, subject, delegates.length);
		if (outcome !== "ALLOWED") throw new DelegatedWriteError(outcome);
	}
}

interface ParentSnapshot {
	readonly resource: TrustedResource;
	readonly incarnationId: string;
}

export function targetWriteChecks(
	target: TrustedResource,
	incarnationId: string,
	permission: string,
	fields: readonly (string | undefined)[],
	parents?: { source: ParentSnapshot; destination: ParentSnapshot },
	move?: { sourceAction: string; destinationAction: string },
): WriteCheck[] {
	const checks: WriteCheck[] = fields.map((field) => ({
		resource: target.ref,
		ancestors: target.ancestors,
		incarnationId,
		permission,
		...(field !== undefined && { field }),
	}));
	if (parents && move) {
		for (const [parent, action] of [
			[parents.source, move.sourceAction],
			[parents.destination, move.destinationAction],
		] as const)
			checks.push({
				resource: parent.resource.ref,
				ancestors: parent.resource.ancestors,
				incarnationId: parent.incarnationId,
				permission: `${parent.resource.ref.type}:${action}`,
			});
		checks.push({
			resource: target.ref,
			ancestors: [parents.destination.resource.ref],
			incarnationId,
			permission,
		});
	}
	return checks;
}

type CommandDelegation = Awaited<
	ReturnType<
		NonNullable<import("./hierarchy-command-runner.js").HierarchyCommandInput["beginDelegation"]>
	>
>;
export function structuralWriteDelegation(input: {
	delegates: readonly ResourceRef[];
	target: ResourceRef;
	targetAction: string;
	move: boolean;
	lock: (
		checks: readonly WriteCheck[],
		policy: RolebookPolicy,
	) => ReturnType<CommandDelegation["lockChain"]>;
}): CommandDelegation {
	const same = (a: ResourceRef, b: ResourceRef | undefined) => a.type === b?.type && a.id === b.id;
	return {
		delegates: input.delegates,
		targetAction: input.targetAction,
		async lockChain({ checks, position, policy }) {
			const tuples: WriteCheck[] = [];
			for (const check of checks) {
				if (check.kind !== "resource") throw new DelegatedWriteError("REFUSED");
				const onTarget = same(check.at, input.target);
				const ancestors = onTarget
					? position.oldChain
					: same(check.at, position.currentParent ?? undefined)
						? position.oldChain.slice(1)
						: position.newChain.slice(1);
				tuples.push({ resource: check.at, ancestors, permission: check.permission });
				if (input.move && onTarget)
					tuples.push({
						resource: check.at,
						ancestors: position.newChain,
						permission: check.permission,
					});
			}
			return input.lock(tuples, policy);
		},
	};
}

export interface StagedWrite<R> {
	readonly policy: RolebookPolicy;
	readonly checks: readonly WriteCheck[];
	readonly apply: (context: Readonly<Record<string, unknown>> | undefined) => Promise<R>;
}

export async function applyWriteBatch<R>(
	items: readonly StagedWrite<R>[],
	lock: (
		checks: readonly WriteCheck[],
		policy: RolebookPolicy,
	) => Promise<{ readonly context?: Readonly<Record<string, unknown>> }>,
) {
	const first = items[0];
	if (!first) throw new DelegatedWriteError("UNAVAILABLE");
	const checks = items.flatMap((item) => item.checks);
	if (checks.length > DELEGATION_LIMITS.maxTuples) throw new DelegatedWriteError("REFUSED");
	const { context } = await lock(checks, first.policy);
	const receipts: R[] = [];
	for (const item of items) receipts.push(await item.apply(context));
	return receipts;
}
