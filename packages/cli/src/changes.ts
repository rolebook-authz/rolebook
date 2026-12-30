import { createHash } from "node:crypto";
import {
	createIdempotencyKey,
	type ClientDetailedAccessMember,
	SharingHttpError,
} from "@rolebook/client";
import { CliError } from "./io.js";
import { formatRef, type Ref } from "./refs.js";
import { type Client, describeAccess, remoteFailure } from "./remote.js";

/** A change to one member's access, as the user or the agent asked for it. */
export type AccessChange =
	| {
			readonly kind: "grantRole";
			readonly resource: Ref;
			readonly subject: Ref;
			readonly role: string;
			readonly expiresAt?: Date;
	  }
	| {
			readonly kind: "changeRole";
			readonly resource: Ref;
			readonly subject: Ref;
			readonly role: string;
			/** undefined keeps the current expiry; null makes the membership permanent. */
			readonly expiresAt?: Date | null;
	  }
	| { readonly kind: "revokeMember"; readonly resource: Ref; readonly subject: Ref };

export interface MemberState {
	readonly role: string;
	readonly roleUnavailable?: true;
	readonly expiresAt?: string;
}

/** What a change would do, read from the server just before. Nothing has been changed. */
export interface ChangePreview {
	readonly change: AccessChange;
	/** The resource's sharing revision the preview was read at. */
	readonly sharingRevision: string;
	readonly before: MemberState | null;
	/** null when the subject would have no direct membership afterwards. */
	readonly after: MemberState | null;
	readonly summary: string;
	/** Reasons the server is likely to refuse or the change will do nothing. */
	readonly warnings: readonly string[];
}

export type ChangeOutcome =
	| {
			readonly applied: true;
			readonly code: "APPLIED" | "ALREADY_APPLIED";
			readonly sharingRevision: string;
	  }
	| { readonly applied: false; readonly code: string };

function memberState(member: ClientDetailedAccessMember | undefined): MemberState | null {
	if (member === undefined) return null;
	return {
		role: member.role,
		...(member.roleUnavailable ? { roleUnavailable: true } : {}),
		...(member.expiresAt === undefined ? {} : { expiresAt: member.expiresAt.toISOString() }),
	};
}

function describeState(state: MemberState | null, inherited: boolean): string {
	if (state === null) return inherited ? "no direct membership" : "no membership";
	const role = state.roleUnavailable ? `${state.role} (unavailable)` : state.role;
	return state.expiresAt === undefined ? `${role} (permanent)` : `${role} until ${state.expiresAt}`;
}

function afterState(change: AccessChange, before: MemberState | null): MemberState | null {
	if (change.kind === "revokeMember") return null;
	let expiresAt: string | undefined;
	if (change.kind === "grantRole") expiresAt = change.expiresAt?.toISOString();
	else if (change.expiresAt === undefined) expiresAt = before?.expiresAt;
	else expiresAt = change.expiresAt?.toISOString();
	return expiresAt === undefined ? { role: change.role } : { role: change.role, expiresAt };
}

function sameRef(a: Ref, b: Ref): boolean {
	return a.type === b.type && a.id === b.id;
}

/** The access of the change's resource, refused unless the server answered for that resource. */
async function readAccess(sharing: Client, change: AccessChange) {
	const described = await describeAccess(sharing, change.resource);
	if (!described.ok) {
		throw new CliError(
			"NOT_FOUND_OR_DENIED",
			`${formatRef(change.resource)} was not found, or the configured identity cannot read its access`,
			1,
		);
	}
	const access = described.access;
	const member = access.members.find((entry) => sameRef(entry.subject, change.subject));
	const inherited =
		access.inherited?.some((entry) => sameRef(entry.subject, change.subject)) ?? false;
	if (inherited && !member && change.kind !== "grantRole") {
		throw new CliError(
			"NO_DIRECT_MEMBERSHIP",
			`${formatRef(change.subject)} has only inherited memberships on ${formatRef(change.resource)}. Change those on the items where they were granted`,
			1,
		);
	}
	return { access, before: memberState(member), inherited };
}

/**
 * Reads the resource's current access and describes the change. A resource the configured identity
 * cannot read is refused, so nothing is previewed that the caller could not see.
 */
export async function previewChange(sharing: Client, change: AccessChange): Promise<ChangePreview> {
	const { access, before, inherited } = await readAccess(sharing, change);
	const after = afterState(change, before);
	const warnings: string[] = [];
	if (inherited) {
		warnings.push("Only the direct membership changes. Inherited memberships remain in place");
	}
	if (sameRef(access.owner.subject, change.subject)) {
		warnings.push(
			`${formatRef(change.subject)} owns ${formatRef(change.resource)}; the owner's access is not a membership`,
		);
	}
	if (change.kind === "grantRole" && before !== null) {
		warnings.push(`${formatRef(change.subject)} is already a member; use a role change instead`);
	}
	if (change.kind !== "grantRole" && before === null) {
		warnings.push(
			`${formatRef(change.subject)} is not a member, so there is nothing to ${change.kind === "revokeMember" ? "revoke" : "change"}`,
		);
	}
	const verb =
		change.kind === "grantRole" ? "Grant" : change.kind === "changeRole" ? "Change" : "Revoke";
	const summary = `${verb} ${formatRef(change.subject)} on ${formatRef(change.resource)}: ${describeState(before, inherited)} → ${describeState(after, inherited)}`;
	return Object.freeze({
		change,
		sharingRevision: access.sharingRevision,
		before,
		after,
		summary,
		warnings: Object.freeze(warnings),
	});
}

/**
 * The command for a previewed change, conditional on the revision the preview was read at. The
 * client sends it as `sharing.executeIfUnchanged`, which applies it only at that revision.
 */
function commandOf(
	change: AccessChange,
	idempotencyKey: string,
	expectedSharingRevision: string,
): Parameters<Client["execute"]>[0] {
	const { resource, subject } = change;
	const common = { resource, subject, idempotencyKey, expectedSharingRevision };
	if (change.kind === "revokeMember") return { kind: change.kind, ...common };
	if (change.kind === "grantRole") {
		const expiry = change.expiresAt === undefined ? {} : { expiresAt: change.expiresAt };
		return { kind: change.kind, ...common, role: change.role, ...expiry };
	}
	const expiry = change.expiresAt === undefined ? {} : { expiresAt: change.expiresAt };
	return { kind: change.kind, ...common, role: change.role, ...expiry };
}

/**
 * Whether a failed send may still have been applied. Only a 4xx answer whose body is the
 * contract's error is a definite refusal. Anything else may have been applied: no answer (a network
 * failure or a timeout), any other status (a 5xx, or a 2xx or 3xx with an error body from a
 * gateway), or a body that is not the contract (truncated, oversized or malformed).
 */
function outcomeUnknown(error: unknown): boolean {
	if (!(error instanceof SharingHttpError)) return true;
	const refusal = error.status >= 400 && error.status < 500 && error.code !== "UNEXPECTED_RESPONSE";
	return !refusal;
}

/**
 * A server that cannot apply `sharing.executeIfUnchanged`. An older Rolebook handler answers an
 * operation it does not know with 404 `UNKNOWN_OPERATION`, and a host router that has no such
 * route (an older Better Auth plugin) with its own 404 body. A newer handler gives the same
 * `UNKNOWN_OPERATION` when its sharing runtime does not declare `conditionalExecution`, without
 * calling it. Otherwise this operation never answers 404, so in every case nothing was applied, and
 * the change is not sent without its precondition.
 */
function preconditionUnsupported(error: unknown): boolean {
	return (
		error instanceof SharingHttpError &&
		error.status === 404 &&
		(error.code === "UNKNOWN_OPERATION" || error.code === "UNEXPECTED_RESPONSE")
	);
}

/**
 * Applies a previewed change with the idempotency key fixed at preview time, on the condition that
 * the item's sharing revision is still the previewed one. The server checks that condition in the
 * same commit as the write, so a change that lands after the preview, even one between the
 * server's own read and its write, is `STALE_PREVIEW` and nothing is applied.
 *
 * A retry after an unknown outcome sends the same command with the same key and the same revision.
 * While the server still holds the first attempt's record, it answers ALREADY_APPLIED for a commit
 * even though that write moved the revision. Without a record, the change applies only if nothing
 * else changed. A stale answer to a retry says only that the retry changed nothing: the first
 * attempt may have committed and its record gone since, as when the item was deleted and created
 * again. The server still decides whether the configured identity may make the change.
 *
 * A server too old to check the revision refuses the operation, and the change is refused as
 * `PRECONDITION_UNSUPPORTED` rather than sent without its condition.
 *
 * Anything but a contract 4xx refusal while sending is `OUTCOME_UNKNOWN`: the change may have been
 * applied. Retry with the same key, or read the access to find out.
 */
export async function applyChange(
	sharing: Client,
	preview: ChangePreview,
	idempotencyKey: string = createIdempotencyKey(),
	retry = false,
): Promise<ChangeOutcome> {
	const change = preview.change;
	let result;
	try {
		result = await sharing.execute(commandOf(change, idempotencyKey, preview.sharingRevision));
	} catch (error) {
		const cause = error instanceof Error ? error.cause : undefined;
		const connectionFailed = [error, cause].some(
			(failure) =>
				failure instanceof Error &&
				"code" in failure &&
				["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ConnectionRefused"].includes(
					String(failure.code),
				),
		);
		if (connectionFailed)
			throw new CliError(
				"UNREACHABLE",
				retry
					? "This attempt was not sent. The earlier attempt's outcome is still unknown"
					: "The change was not sent because the connection could not be established",
				2,
				true,
			);
		if (preconditionUnsupported(error)) {
			throw new CliError(
				"PRECONDITION_UNSUPPORTED",
				retry
					? "The Rolebook server cannot apply a change only at the previewed revision (it has no sharing.executeIfUnchanged, or its sharing runtime cannot check the revision), so this attempt changed nothing; the earlier attempt's outcome is still unknown. Read the access to find out"
					: "The Rolebook server cannot apply a change only at the previewed revision (it has no sharing.executeIfUnchanged, or its sharing runtime cannot check the revision), so nothing was changed. Upgrade the server or its @rolebook/sharing",
				1,
			);
		}
		if (outcomeUnknown(error)) {
			throw new CliError(
				"OUTCOME_UNKNOWN",
				"The change was sent but no clear answer came back, so it may or may not have been applied. Read the access to find out before trying again",
			);
		}
		throw remoteFailure(error);
	}
	if (!result.ok && result.code === "SHARING_REVISION_CHANGED") {
		throw new CliError(
			"STALE_PREVIEW",
			retry
				? `Access to ${formatRef(change.resource)} changed after the preview. This retry changed nothing. The earlier attempt's outcome is still unknown. Check current access with describe_access before previewing again.`
				: `Access to ${formatRef(change.resource)} changed after the preview. Nothing was changed; preview it again`,
			1,
		);
	}
	if (!result.ok) return { applied: false, code: result.code };
	return { applied: true, code: result.code, sharingRevision: result.sharingRevision };
}

/** A change in the exact form apply_change has to restate it. */
export interface ChangeArgs {
	readonly kind: AccessChange["kind"];
	readonly resource: Ref;
	readonly subject: Ref;
	readonly role?: string;
	readonly expiresAt?: string;
	readonly permanent?: true;
}

/** One canonical form, so a restated change compares equal only when every field is the same. */
export function canonicalChange(change: ChangeArgs): string {
	return JSON.stringify([
		change.kind,
		change.resource.type,
		change.resource.id,
		change.subject.type,
		change.subject.id,
		change.role ?? null,
		change.expiresAt ?? null,
		change.permanent ?? false,
	]);
}

export function changeArgs(change: AccessChange): ChangeArgs {
	const base = { kind: change.kind, resource: change.resource, subject: change.subject };
	if (change.kind === "revokeMember") return base;
	return {
		...base,
		role: change.role,
		...(change.expiresAt === null ? { permanent: true as const } : {}),
		...(change.expiresAt instanceof Date ? { expiresAt: change.expiresAt.toISOString() } : {}),
	};
}

/** A server revision that is safe to print inside a command line and to accept back from one. */
const SAFE_REVISION = /^[A-Za-z0-9._~:-]{1,128}$/;
const TOKEN = /^([0-9a-f]{12})-([A-Za-z0-9._~:-]{1,128})$/;

function digestOf(change: AccessChange): string {
	return createHash("sha256")
		.update(canonicalChange(changeArgs(change)))
		.digest("hex")
		.slice(0, 12);
}

/**
 * The value for `--confirm`: a digest of the change, then the item's sharing revision. It confirms
 * this change on this revision of the item, and nothing else. It is not bound to the tenant or to
 * the server URL. A revision with anything but plain token characters is refused, so the command
 * line a person is told to run can never carry shell syntax from the server.
 */
export function confirmationOf(preview: ChangePreview): string {
	if (!SAFE_REVISION.test(preview.sharingRevision)) {
		throw new CliError(
			"UNSAFE_REVISION",
			"The Rolebook server returned a sharing revision with characters a command line cannot carry safely, so no confirmation was printed",
		);
	}
	return `${digestOf(preview.change)}-${preview.sharingRevision}`;
}

/** Checks a `--confirm` value against the change and the current preview. Throws on any mismatch. */
export function checkConfirmation(value: string, preview: ChangePreview): void {
	// The current revision must be one a command line can carry, as when the preview printed it.
	confirmationOf(preview);
	const match = TOKEN.exec(value);
	if (match === null) {
		throw new CliError(
			"USAGE",
			"--confirm takes the confirmation a preview printed: 12 hexadecimal characters, a dash, and the item's revision",
		);
	}
	if (match[1] !== digestOf(preview.change)) {
		throw new CliError(
			"CHANGE_MISMATCH",
			"That confirmation is for a different change. Nothing was changed; run the command without --confirm to preview this one",
			1,
		);
	}
	if (match[2] !== preview.sharingRevision) {
		throw new CliError(
			"STALE_PREVIEW",
			`Access to ${formatRef(preview.change.resource)} changed since the preview you confirmed. Nothing was changed; run the command without --confirm to see the current preview`,
			1,
		);
	}
}
