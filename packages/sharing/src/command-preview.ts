/**
 * `previewCommand`: a read-only dry run of one sharing command. It answers whether the actor may
 * make the change (the same gates `execute` runs, in the same order, with the same refusal codes)
 * and, when it may, the target's Core decision on every configured action before and after the
 * change. Nothing is written or recorded: the mutation is prepared exactly as `execute` prepares it
 * and then discarded, no idempotency record is read or claimed, and the adapter's `applyMutation`
 * is never reached.
 */
import type { ResourceRef } from "@rolebook/core";
import {
	actionPermission,
	canonicalOutcome,
	evaluate,
	principalFor,
	qualifySnapshotPrincipal,
	readState,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { captureSharingCommand, type CapturedSharingCommand } from "./commands.js";
import { previewMutationAuthorization } from "./execution.js";
import { sameRef } from "./refs.js";
import type { SharingRuntimeView } from "./sharing.js";
import type {
	SharingAccessSnapshot,
	SharingMembership,
	SharingResourceConfiguration,
	TenantContext,
} from "./types.js";

/** One side of a previewed change: the target's direct role and its decision on every action. */
export interface SharingCommandPreviewState {
	/** The target's direct role on the resource, the ownership role for the owner, or `null`. */
	readonly role: string | null;
	/** Configured action label → whether Core allows it to the target. */
	readonly allowed: Readonly<Record<string, boolean>>;
}

export type SharingCommandPreviewWarning =
	| "KEEPS_ACCESS_THROUGH_TEAM"
	| "LOSES_OWNERSHIP"
	| "NO_ACCESS_CHANGE";

export type SharingCommandPreviewResult =
	| {
			readonly ok: true;
			/** Whose access the change affects: the member, the new owner, or `null` for invitations. */
			readonly subject: ResourceRef | null;
			readonly before: SharingCommandPreviewState;
			readonly after: SharingCommandPreviewState;
			readonly warnings: readonly SharingCommandPreviewWarning[];
	  }
	| { readonly ok: false; readonly code: string };

const PREVIEW_IDEMPOTENCY_KEY = "rolebook-command-preview";
const EMPTY_STATE: SharingCommandPreviewState = Object.freeze({
	role: null,
	allowed: Object.freeze({}),
});

/** Capture a command for preview. A command without an idempotency key is given a fixed one. */
function capturePreviewCommand(value: unknown): ReturnType<typeof captureSharingCommand> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return captureSharingCommand(value);
	const source = value as Record<string, unknown>;
	return captureSharingCommand(
		Object.hasOwn(source, "idempotencyKey")
			? source
			: { ...source, idempotencyKey: PREVIEW_IDEMPOTENCY_KEY },
	);
}

function targetOf(command: CapturedSharingCommand): ResourceRef | null {
	switch (command.kind) {
		case "grantRole":
		case "changeRole":
		case "revokeMember":
			return command.subject;
		case "transferOwnership":
			return command.to;
		default:
			return null;
	}
}

function directRole(
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	subject: ResourceRef,
): string | null {
	if (sameRef(state.ownership.subject, subject)) return configuration.ownershipRole;
	return state.memberships.find((membership) => sameRef(membership.subject, subject))?.role ?? null;
}

/** The snapshot as it would read once `command` committed, at `now`. */
function appliedSnapshot(
	state: SharingAccessSnapshot,
	command: CapturedSharingCommand,
	actor: ResourceRef,
	now: Date,
): SharingAccessSnapshot {
	const others = (subject: ResourceRef) =>
		state.memberships.filter((membership) => !sameRef(membership.subject, subject));
	const membership = (
		subject: ResourceRef,
		role: string,
		expiresAt: number | null | undefined,
		existing?: SharingMembership,
	): SharingMembership => {
		const expiry =
			expiresAt === undefined
				? existing?.expiresAt
				: expiresAt === null
					? undefined
					: new Date(expiresAt);
		return {
			subject,
			role,
			createdAt: existing?.createdAt ?? now,
			createdBy: existing?.createdBy ?? actor,
			...(expiry === undefined ? {} : { expiresAt: expiry }),
		};
	};
	switch (command.kind) {
		case "grantRole":
			return {
				...state,
				memberships: [
					...others(command.subject),
					membership(command.subject, command.role, command.expiresAt ?? null),
				],
			};
		case "changeRole": {
			const existing = state.memberships.find((entry) => sameRef(entry.subject, command.subject));
			return {
				...state,
				memberships: [
					...others(command.subject),
					membership(command.subject, command.role, command.expiresAt, existing),
				],
			};
		}
		case "revokeMember":
			return { ...state, memberships: others(command.subject) };
		case "transferOwnership": {
			const former = state.ownership.subject;
			// The state holds only the target's membership; the former owner keeps no other role.
			const memberships = state.memberships.filter(
				(entry) => !sameRef(entry.subject, command.to) && !sameRef(entry.subject, former),
			);
			return {
				...state,
				ownership: { subject: command.to, createdAt: now, createdBy: actor },
				memberships:
					command.formerOwnerRole === undefined
						? memberships
						: [...memberships, membership(former, command.formerOwnerRole, null)],
			};
		}
		default:
			return state;
	}
}

function decisions(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: Parameters<typeof evaluate>[3],
): Readonly<Record<string, boolean>> {
	const allowed: Record<string, boolean> = {};
	for (const action of Object.keys(configuration.actions)) {
		const permission = actionPermission(configuration, action);
		// An evaluator fault never reads as allowed.
		allowed[action] =
			permission !== undefined &&
			canonicalOutcome(evaluate(access, configuration, state, principal, permission)) === true;
	}
	return Object.freeze(allowed);
}

/** Read-only dry run of `command` for `context.actor`. Never writes. */
export async function previewCommand(
	runtime: SharingRuntimeView,
	context: TenantContext,
	input: unknown,
): Promise<SharingCommandPreviewResult> {
	const access = runtime.access;
	const refused = (code: string): SharingCommandPreviewResult =>
		Object.freeze({ ok: false as const, code });
	const captured = capturePreviewCommand(input);
	if (!captured.ok) return refused(captured.code);
	const command = captured.command;
	const configuration = resourceConfiguration(access.resources, command.resource.type);
	if (!configuration) return refused("NOT_FOUND_OR_DENIED");
	const gate = await previewMutationAuthorization(
		access,
		context,
		command,
		configuration,
		runtime.execution.prepareMutation,
	);
	if (!gate.authorized) return refused(gate.code);
	const subject = targetOf(command);
	if (subject === null)
		return Object.freeze({
			ok: true as const,
			subject: null,
			before: EMPTY_STATE,
			after: EMPTY_STATE,
			warnings: Object.freeze(["NO_ACCESS_CHANGE" as const]),
		});
	const resolved = await principalFor(gate.access, context, subject, "target");
	if (!resolved) return refused("NOT_TENANT_MEMBER");
	const state = await readState(context, command.resource, configuration, resolved, subject);
	// The target's view must be of the very state the gate authorized.
	if (
		!state ||
		state.sharingRevision !== gate.state.sharingRevision ||
		state.incarnationId !== gate.state.incarnationId
	)
		return refused("CONFLICT");
	const principal = qualifySnapshotPrincipal(resolved, state);
	const now = gate.access.clock.now();
	const after = appliedSnapshot(state, command, context.actor, now);
	const before: SharingCommandPreviewState = Object.freeze({
		role: directRole(configuration, state, subject),
		allowed: decisions(gate.access, configuration, state, principal),
	});
	const afterState: SharingCommandPreviewState = Object.freeze({
		role: directRole(configuration, after, subject),
		allowed: decisions(gate.access, configuration, after, principal),
	});
	const warnings: SharingCommandPreviewWarning[] = [];
	if (afterState.role === null && Object.values(afterState.allowed).some(Boolean))
		warnings.push("KEEPS_ACCESS_THROUGH_TEAM");
	if (command.kind === "transferOwnership" && command.formerOwnerRole === undefined)
		warnings.push("LOSES_OWNERSHIP");
	return Object.freeze({
		ok: true as const,
		subject,
		before,
		after: afterState,
		warnings: Object.freeze(warnings),
	});
}
