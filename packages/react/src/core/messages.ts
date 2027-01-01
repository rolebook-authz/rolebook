/**
 * Every string the components render, in English. Override any subset through the provider's
 * `messages`, or replace formatting entirely with `formatMessage`. `{name}` placeholders are
 * replaced with the named parameter; nothing else is interpreted, so a parameter is never HTML.
 *
 * Server text never reaches the screen: failures are mapped from their stable code to one of the
 * `error.*` keys below by `failureMessageKey()`, and an unrecognized code shows `error.generic`.
 */
export const DEFAULT_MESSAGES = Object.freeze({
	"access.loading": "Loading access…",
	"access.stale": "Showing the last known access while it is refreshed.",
	"access.denied": "This resource was not found, or you cannot view who has access.",
	"access.unavailable": "Access could not be loaded. Try again.",
	"access.retry": "Reload access",

	"members.title": "People with access",
	"members.caption": "Owner and members of {resource}",
	"members.column.member": "Member",
	"members.column.role": "Role",
	"members.column.expires": "Access ends",
	"members.column.actions": "Actions",
	"members.owner": "Owner",
	"members.never": "Never",
	"members.empty": "No members besides the owner.",
	"members.roleFor": "Role for {member}",
	"members.expiryFor": "Access end for {member}",
	"members.clearExpiryFor": "Remove access end for {member}",
	"members.expiryInvalid": "Enter a valid access end for {member}, or leave it unchanged.",
	"members.save": "Save changes for {member}",
	"members.revoke": "Remove {member}",
	"members.revokeTitle": "Remove {member}?",
	"members.revokeBody": "{member} loses access granted by this membership.",
	"members.invitations": "Pending invitations",
	"members.invitationTo": "Invitation to {recipient} as {role}, expires {expires}",
	"members.revokeInvitation": "Revoke invitation to {recipient}",
	"members.noHint": "Permission could not be confirmed; the server will decide.",
	"members.roleUnavailable": "(role unavailable)",
	"members.inherited": "Inherited access",
	"members.inheritedNote":
		"These roles come from a parent item. The parent role's rules decide what they allow here, and they can only be changed on the parent item.",
	"members.column.source": "From",
	"members.column.depth": "Depth",

	"invite.title": "Invite someone",
	"invite.search": "Search people",
	"invite.searchButton": "Search",
	"invite.results": "Search results",
	"invite.noResults": "No people found.",
	"invite.resultCount": "{count} people found.",
	"invite.recipientConflict": "Choose either a person or an email address, not both.",
	"invite.email": "Email address",
	"invite.role": "Role",
	"invite.expires": "Invitation expires",
	"invite.membershipExpires": "Access ends (optional)",
	"invite.submit": "Send invitation",
	"invite.recipientRequired": "Choose a person or enter an email address.",
	"invite.expiryRequired": "Enter a valid invitation expiry.",
	"invite.membershipExpiryInvalid": "Enter a valid access end, or leave it empty.",
	"invite.sent": "Invitation created.",
	"invite.copyLink": "Copy invitation link",
	"invite.copied": "Invitation link copied. It cannot be shown again.",
	"invite.copyFailed": "The link could not be copied. Revoke this invitation and send a new one.",
	"invite.deliveryFailed":
		"The invitation was created, but its link could not be delivered. Revoke it and send a new one.",
	"invite.tokenLost":
		"The invitation exists, but its link was only available to the first response and cannot be shown. Revoke it from pending invitations and send a new one.",

	"transfer.title": "Transfer ownership",
	"transfer.search": "Search for the new owner",
	"transfer.subjectId": "New owner's user ID",
	"transfer.formerRole": "Your role after the transfer",
	"transfer.formerRoleNone": "No role (lose access)",
	"transfer.submit": "Transfer ownership",
	"transfer.confirmTitle": "Transfer ownership to {member}?",
	"transfer.confirmBody": "Only the new owner can transfer it back.",
	"transfer.recipientRequired": "Choose the new owner.",
	"transfer.done": "Ownership transferred.",

	"audit.title": "Activity",
	"audit.empty": "No activity yet.",
	"audit.loadMore": "Load older activity",
	"audit.loading": "Loading activity…",
	"audit.denied": "You cannot view this resource's activity.",
	"audit.unavailable": "Activity could not be loaded.",
	"audit.event": "{actor} {action}{subject}",
	"audit.subject": " {subject}",
	"audit.action.member.granted": "granted access to",
	"audit.action.member.role_changed": "changed the role of",
	"audit.action.member.revoked": "removed",
	"audit.action.member.left": "left",
	"audit.action.ownership.transferred": "transferred ownership to",
	"audit.action.invitation.issued": "invited",
	"audit.action.invitation.consumed": "accepted an invitation",
	"audit.action.invitation.revoked": "revoked an invitation",
	"audit.action.resource.initialized": "created the resource",
	"audit.action.resource.deleted": "deleted the resource",
	"audit.action.resource.moved": "moved the resource",
	"audit.action.unknown": "made a change",

	"dialog.confirm": "Confirm",
	"dialog.cancel": "Cancel",

	"outcome.applied": "Done.",
	"outcome.alreadyApplied": "This change had already been applied.",
	"outcome.resolvedApplied": "Confirmed: the change was applied.",
	"outcome.notApplied": "The change was not applied.",
	"outcome.unknown":
		"We could not confirm whether the change was applied. It will not be sent again automatically.",
	"outcome.retryRefused":
		"The retry was refused. That does not show whether the original change was applied.",
	"outcome.pending": "Sending…",
	"outcome.recordRetained":
		"The change was applied, but this browser could not record that. Check its status before repeating it.",
	"outcome.abandoned": "Stopped waiting. The same change stays blocked until it is resolved.",
	"outcome.released": "Released. The same change can be sent again.",

	"intent.title": "Changes waiting for confirmation",
	"intent.item": "{kind} — {status}, first sent {sentAt}",
	"intent.status.pending": "sending or unconfirmed",
	"intent.status.unknown": "outcome unknown",
	"intent.status.abandoned": "stopped waiting, unresolved",
	"intent.retry": "Retry {kind}",
	"intent.reconcile": "Check status of {kind}",
	"intent.abandon": "Stop waiting for {kind}",
	"intent.release": "Allow sending {kind} again",
	"intent.abandonTitle": "Stop waiting for this change?",
	"intent.abandonBody":
		"It may already have been applied. It stays recorded and blocks the identical change until its status is checked or you allow it explicitly.",
	"intent.kind.grantRole": "Grant access",
	"intent.kind.changeRole": "Change role",
	"intent.kind.revokeMember": "Remove member",
	"intent.kind.transferOwnership": "Transfer ownership",
	"intent.kind.issueInvitation": "Invitation",
	"intent.kind.revokeInvitation": "Revoke invitation",

	"blocked.UNRESOLVED_INTENT":
		"An identical change is still unconfirmed. Retry it or check its status below instead of sending it again.",
	"blocked.IN_FLIGHT": "This change is already being sent.",
	"blocked.STORAGE_FAULT":
		"This browser's storage could not record an earlier change's status, so nothing more is sent from this page until it can, or that change's status is checked.",
	"outcome.storageFault":
		"The outcome of this change is unknown, and this browser's storage could not record that. Nothing more is sent from this page until it can; check the change's status before repeating it.",
	"intent.storageFault": "not recorded in this browser's storage",
	"blocked.ABANDONED_NEEDS_RESOLUTION":
		"An identical change was abandoned without confirmation. Check its status before sending it again.",
	"blocked.RETRY_WINDOW_UNDECLARED": "Retrying is not enabled for this application.",
	"blocked.RETRY_WINDOW_EXPIRED":
		"This change is too old to retry safely. Check its status instead.",
	"blocked.CLOCK_ROLLBACK": "The device clock moved backwards. Retrying is blocked.",
	"blocked.RETRY_COMMAND_UNAVAILABLE":
		"The original change is not available to retry. Submit the identical change again to retry it.",
	"blocked.COMMAND_MISMATCH": "That is not the same change.",
	"blocked.RESOURCE_UNAVAILABLE":
		"The resource can no longer be reached, so the change is not retried.",
	"blocked.NOT_FOUND": "That change is no longer recorded.",
	"blocked.RESOLVER_MISSING": "Status checks are not available in this application.",
	"blocked.SCOPE_CHANGED": "This view changed or was hidden, so nothing was sent.",
	"blocked.ACKNOWLEDGEMENT_REQUIRED": "Sending this change again was not acknowledged.",

	"unavailable.CRYPTO_UNAVAILABLE": "This browser cannot make changes safely (no Web Crypto).",
	"unavailable.STORAGE_UNAVAILABLE":
		"Changes are unavailable: this browser's storage cannot be used.",
	"unavailable.ATOMICITY_UNAVAILABLE":
		"Changes are unavailable: this browser cannot coordinate them between tabs.",
	"unavailable.INVITATION_CALLBACK_MISSING": "Invitations are not set up in this application.",
	"unavailable.IDEMPOTENCY_KEY_INVALID": "Changes are unavailable: invalid request key.",
	"invalid.COMMAND_INVALID": "Some values are not valid.",

	"error.generic": "Something went wrong.",
	"error.NOT_FOUND_OR_DENIED": "The resource was not found, or you are not allowed to do that.",
	"error.FORBIDDEN": "You are not allowed to do that.",
	"error.NOT_TENANT_MEMBER": "That person is not a member of this workspace.",
	"error.ROLE_NOT_ALLOWED": "That role cannot be given here.",
	"error.SELF_PROMOTION": "You cannot change your own access.",
	"error.OWNER_TRANSFER_REQUIRED":
		"The owner's access can only change through an ownership transfer.",
	"error.GROUP_CANNOT_OWN": "A group cannot own a resource.",
	"error.MEMBER_ALREADY_EXISTS": "That person already has access.",
	"error.INVITATION_EXPIRED": "The invitation expiry must be in the future.",
	"error.INVITATION_RECIPIENT_INVALID": "That recipient is not valid.",
	"error.INVITATION_UNAVAILABLE": "That invitation is no longer available.",
	"error.INVITATION_RECIPIENT_MISMATCH": "That invitation is for someone else.",
	"error.MEMBERSHIP_EXPIRY_INVALID": "The access end date is not valid.",
	"error.CONFLICT": "Something changed at the same time. Reload and try again.",
	"error.SHARING_REVISION_CHANGED": "Access changed. Reload and review it before trying again.",
	"error.POLICY_GENERATION_CHANGED": "Access rules changed. Reload and try again.",
	"error.TENANT_ROLES_CHANGED": "Roles changed. Reload and try again.",
	"error.POLICY_UNAVAILABLE": "Access rules are temporarily unavailable.",
	"error.UNAUTHENTICATED": "Your session has ended. Sign in again.",
	"error.CSRF": "The request was rejected. Reload the page.",
	"error.INVALID_REQUEST": "The request was not valid.",
	"error.TIMEOUT": "The server did not answer in time.",
	"error.NETWORK": "The server could not be reached.",
	"error.UNEXPECTED_RESPONSE": "The server sent an unexpected answer.",
	"error.INTERNAL": "The server had a problem.",
});

export type SharingMessageKey = keyof typeof DEFAULT_MESSAGES;
/**
 * A message catalog. Keys added after the first release are optional, so a complete catalog
 * written before them still compiles; a missing key uses its text in `DEFAULT_MESSAGES`.
 */
export type SharingMessages = {
	readonly [
		K in Exclude<SharingMessageKey, "blocked.SCOPE_CHANGED" | "error.SHARING_REVISION_CHANGED">
	]: string;
} & {
	readonly [K in "blocked.SCOPE_CHANGED" | "error.SHARING_REVISION_CHANGED"]?: string;
};
export type SharingMessageParams = Readonly<Record<string, string | number>>;
export type SharingMessageFormatter = (
	key: SharingMessageKey,
	params: SharingMessageParams,
) => string;

/** Replace `{name}` placeholders with `params[name]`; unknown placeholders are left as written. */
export function interpolate(template: string, params: SharingMessageParams): string {
	return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (match, name: string) =>
		Object.hasOwn(params, name) ? String(params[name]) : match,
	);
}

export function createMessageFormatter(
	overrides: Partial<SharingMessages> = {},
	format?: SharingMessageFormatter,
): SharingMessageFormatter {
	if (format !== undefined) return format;
	const messages: SharingMessages = Object.freeze({ ...DEFAULT_MESSAGES, ...overrides });
	return (key, params) => interpolate(messages[key] ?? DEFAULT_MESSAGES[key], params);
}

const ERROR_CODES: ReadonlySet<string> = new Set(
	Object.keys(DEFAULT_MESSAGES)
		.filter((key) => key.startsWith("error."))
		.map((key) => key.slice("error.".length)),
);

/** The local message for a failure code. A code the kit does not know is `error.generic`. */
export function failureMessageKey(code: string): SharingMessageKey {
	return (
		ERROR_CODES.has(code) && code !== "generic" ? `error.${code}` : "error.generic"
	) as SharingMessageKey;
}
