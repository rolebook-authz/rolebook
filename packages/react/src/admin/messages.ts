import { interpolate } from "../core/messages.js";

/**
 * Every text the admin components render, in English. Pass a partial override as `messages` to
 * any admin component to localize it. `{name}` placeholders are filled in; server text is never
 * shown.
 */
export const DEFAULT_ADMIN_MESSAGES = Object.freeze({
	"admin.loading": "Loading…",
	"admin.retry": "Try again",
	"admin.loadMore": "Load more",
	"admin.unavailable": "This information is unavailable right now.",
	"admin.malformed": "The server's answer could not be read, so nothing is shown.",
	"admin.notConfigured": "Not available: this view was not connected to the server.",
	"admin.serverDecides":
		"The server authorizes every action. What is shown here is information, not permission.",

	"inbox.title": "Approvals",
	"inbox.tabs": "Approval kinds",
	"inbox.tab.quorum": "Quorum requests",
	"inbox.tab.holds": "Guardrail holds",
	"inbox.quorum.empty": "No quorum requests to show.",
	"inbox.holds.empty": "No guardrail holds to show.",
	"inbox.quorum.unavailable": "Quorum requests are unavailable right now.",
	"inbox.quorum.incomplete": "More requests may exist, but the server could not continue the list.",
	"inbox.quorum.kind.grantRole": "Grant role",
	"inbox.quorum.kind.changeRole": "Change role",
	"inbox.quorum.kind.revokeMember": "Remove member",
	"inbox.quorum.kind.transferOwnership": "Transfer ownership",
	"inbox.quorum.heading": "{kind} on {resource}",
	"inbox.quorum.status": "Quorum status",
	"inbox.quorum.requester": "Requested by",
	"inbox.quorum.approvals": "Approvals",
	"inbox.quorum.approvalCount": "{count} of {threshold} required",
	"inbox.quorum.created": "Requested",
	"inbox.quorum.expires": "Request expires",
	"inbox.quorum.status.PENDING": "Pending",
	"inbox.quorum.status.APPROVED": "Approved, not yet applied",
	"inbox.quorum.status.REJECTED": "Rejected",
	"inbox.quorum.status.APPLIED": "Applied",
	"inbox.quorum.status.VOID": "Void",
	"inbox.quorum.status.REFUSED": "Refused",
	"inbox.quorum.status.UNAVAILABLE": "Unavailable",
	"inbox.quorum.status.UNKNOWN_REQUEST": "Unknown request",
	"inbox.quorum.approve": "Approve",
	"inbox.quorum.reject": "Reject",
	"inbox.quorum.cancel": "Cancel request",
	"inbox.quorum.apply": "Apply",
	"inbox.quorum.outcome": "The request is now: {status}.",
	"inbox.quorum.refused": "Not done. The server answered: {status}.",
	"inbox.holds.heading": "{permission} on {resource}",
	"inbox.holds.field": "Field",
	"inbox.holds.subject": "Requested for",
	"inbox.holds.status": "Hold status",
	"inbox.holds.reason": "Reason",
	"inbox.holds.approvers": "Approvers",
	"inbox.holds.created": "Requested",
	"inbox.holds.expires": "Request expires",
	"inbox.holds.resolvedBy": "Answered by",
	"inbox.holds.resolvedAt": "Answered",
	"inbox.holds.comment": "Comment",
	"inbox.holds.grantExpires": "Grant usable until",
	"inbox.holds.grantRepeatable":
		"The approved operation can be repeated until this time; the grant is not single-use.",
	"inbox.holds.commentInput": "Comment (optional)",
	"inbox.holds.status.pending": "Pending",
	"inbox.holds.status.approved": "Approved",
	"inbox.holds.status.rejected": "Rejected",
	"inbox.holds.status.cancelled": "Cancelled",
	"inbox.holds.status.expired": "Expired",
	"inbox.holds.approve": "Approve",
	"inbox.holds.reject": "Reject",
	"inbox.holds.cancel": "Cancel hold",
	"inbox.holds.outcome": "The hold is now: {status}.",
	"inbox.action.failed": "The action failed or its outcome is unknown. Reload before trying again.",
	"inbox.action.label": "{action}: {item}",

	"explain.title": "Access explanation",
	"explain.outcome": "Outcome",
	"explain.allowed": "Allowed",
	"explain.denied": "Not allowed",
	"explain.code": "Decision code",
	"explain.resource": "Resource",
	"explain.target": "Subject",
	"explain.action": "Action",
	"explain.field": "Field",
	"explain.evaluatedAt": "Evaluated",
	"explain.sharingRevision": "Sharing revision",
	"explain.policyVersion": "Policy version",
	"explain.policyDigest": "Policy digest",
	"explain.inspectionId": "Inspection",
	"explain.provenance": "Provenance",
	"explain.matched": "Deciding rule",
	"explain.noMatch": "No rule decided this request.",
	"explain.rules": "Rules considered",
	"explain.rule": "{outcome}: {effect} {permission} from role {role}",
	"explain.rule.matched": "Matched",
	"explain.rule.notMatched": "Not matched",
	"explain.via": "through group {via}",
	"explain.direct": "assigned directly",
	"explain.ruleId": "Rule {ruleId}, {reasonCode}",
	"explain.condition.absent": "No condition.",
	"explain.condition.notEvaluated": "Condition not evaluated ({reasonCode}).",
	"explain.condition.evaluated": "Condition result: {result}.",
	"explain.condition.truncated": "The condition trace was shortened.",
	"explain.node.leaf": "{path}: {fact} {operator} → {result} ({reasonCode})",
	"explain.node.logical": "{path}: {operator} → {result}",
	"explain.node.skipped": "Conditions skipped after the result was known: {count}.",
	"explain.traceTruncated": "More rules were evaluated than are shown.",
	"explain.conditionTraceTruncated": "Some condition traces were shortened.",
	"explain.failure.INVALID_REQUEST": "The explanation request is not valid.",
	"explain.failure.NOT_FOUND_OR_DENIED":
		"Inspection may be disabled, the resource or subject may be unavailable, or you may lack permission to inspect the resource.",
	"explain.failure.RATE_LIMITED": "Too many explanations were requested. Try again later.",
	"explain.failure.INSPECTION_UNAVAILABLE": "Explanations are unavailable right now.",

	"person.title": "Access for {subject}",
	"person.eligibility": "Tenant membership",
	"person.eligible": "Current member of this tenant",
	"person.ineligible": "Not a current member of this tenant",
	"person.eligibilityUnknown":
		"Unknown: membership could not be confirmed, so this list may not describe the person.",
	"person.empty": "No resources of this type were found for this person.",
	"person.emptyUnknown": "No entries could be shown. This does not mean the person has no access.",
	"person.caption": "Resources of type {type}",
	"person.resource": "Resource",
	"person.allowed": "Allowed actions",
	"person.notAllowed": "Not allowed",
	"person.reasons": "Why",
	"person.none": "None",
	"person.reason.owner": "Owner",
	"person.reason.member": "Member as {role}",
	"person.reason.memberUntil": "Member as {role} until {until}",
	"person.reason.other": "Other access",

	"roles.title": "Custom role",
	"roles.operatorOnly":
		"Operator console only. Custom-role changes affect every member who holds the role.",
	"roles.resourceType": "Resource type",
	"roles.name": "Role name",
	"roles.nameHint": "Lowercase letters, digits and underscores, starting with a letter.",
	"roles.template": "Template role",
	"roles.permissions": "Permissions (bounded by the template)",
	"roles.remove": "Remove this role",
	"roles.preview": "Preview changes",
	"roles.save": "Save roles",
	"roles.previewing": "Previewing…",
	"roles.saving": "Saving…",
	"roles.unrepresentable":
		"This role has rules this editor cannot show (denies, conditions, fields, or permissions outside its template). Edit it with your policy tooling.",
	"roles.notFound": "The role to edit is not in the supplied role set.",
	"roles.blocked.exists": "A role with this name already exists. Edit that role instead.",
	"roles.noTemplates": "No template roles were supplied, so no custom role can be edited.",
	"roles.blast": "What saving would change",
	"roles.blast.role": "Role",
	"roles.blast.before": "Before",
	"roles.blast.after": "After",
	"roles.blast.gained": "Permissions gained",
	"roles.blast.lost": "Permissions lost",
	"roles.blast.memberships": "Memberships",
	"roles.blast.invitations": "Open invitations",
	"roles.blast.none": "Saving would change nothing.",
	"roles.status.available": "available",
	"roles.status.retired": "retired",
	"roles.status.template_missing": "template missing",
	"roles.status.invalid": "invalid",
	"roles.status.exceeds_template": "exceeds template",
	"roles.status.absent": "absent",
	"roles.blocked.noPreview": "Preview the current draft before saving.",
	// No longer shown: a changed draft has no preview. Kept because complete catalogs carry it.
	"roles.blocked.stale": "The draft changed after the preview. Preview again before saving.",
	"roles.blocked.invalidName": "Enter a valid role name.",
	"roles.blocked.failed": "The preview was refused ({code}). Fix the draft and preview again.",
	"roles.blocked.conflict":
		"The roles or the policy changed after they were loaded ({code}). Reload the roles, then preview again.",
	"roles.blocked.unreadable": "The preview could not be read. Preview again.",
	"roles.blocked.usage": "Who holds the roles could not be counted ({code}).",
	"roles.blocked.change": "{role} would end up {status}. Saving is blocked.",
	"roles.blocked.nothing": "Saving would change nothing.",
	"roles.ready": "Ready to save {count} change(s).",
	"roles.saved": "Saved. Roles revision {revision}.",
	"roles.saveFailed": "Not saved ({code}). Preview again before saving.",
	"roles.saveConflict": "Not saved ({code}). Reload the roles, then preview again.",
	"roles.saveUnknown": "The save outcome is unknown. Reload the roles before trying again.",
});

export type AdminMessageKey = keyof typeof DEFAULT_ADMIN_MESSAGES;
/**
 * A message catalog. Keys added after the first release are optional, so a complete catalog
 * written before them still compiles; a missing key uses its text in `DEFAULT_ADMIN_MESSAGES`.
 */
export type AdminMessages = {
	readonly [K in Exclude<AdminMessageKey, "roles.blocked.conflict" | "roles.saveConflict">]: string;
} & {
	readonly [K in "roles.blocked.conflict" | "roles.saveConflict"]?: string;
};

export type AdminFormatter = (
	key: AdminMessageKey,
	params?: Readonly<Record<string, string | number>>,
) => string;

/** A formatter over the defaults and the caller's overrides. */
export function adminFormatter(overrides: Partial<AdminMessages> = {}): AdminFormatter {
	return (key, params = {}) => {
		const own = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
		return interpolate(typeof own === "string" ? own : DEFAULT_ADMIN_MESSAGES[key], params);
	};
}
