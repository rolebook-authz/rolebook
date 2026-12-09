export const MAX_DESCRIBED_INHERITED_ROWS = 4096;

export const SHARING_OPERATIONS = Object.freeze([
	"sharing.authorize",
	"sharing.permissions",
	"sharing.describeAccess",
	"sharing.listAccessible",
	"sharing.auditHistory",
	"sharing.execute",
	"sharing.explain",
	// Appended, so every earlier operation keeps its position.
	"sharing.executeIfUnchanged",
	"sharing.describeInheritedAccess",
	"sharing.delegated.check",
	"sharing.delegated.issueRoot",
	"sharing.delegated.issueChild",
	"sharing.delegated.narrow",
	"sharing.delegated.revoke",
	"sharing.delegated.listGrants",
	"sharing.delegated.resolveOutcome",
	// Appended, so every earlier operation keeps its position.
	"sharing.describeAccessDetails",
] as const);

export type SharingOperation = (typeof SHARING_OPERATIONS)[number];

export function isSharingOperation(value: string): value is SharingOperation {
	return (SHARING_OPERATIONS as readonly string[]).includes(value);
}

/** The body keys copied for each operation, in the order of the wire-contract table. */
export const OPERATION_KEYS: Readonly<Record<SharingOperation, readonly string[]>> = Object.freeze({
	"sharing.authorize": Object.freeze(["resource", "action"]),
	"sharing.permissions": Object.freeze(["resource"]),
	"sharing.describeInheritedAccess": Object.freeze(["resource"]),
	"sharing.describeAccess": Object.freeze(["resource"]),
	"sharing.describeAccessDetails": Object.freeze(["resource"]),
	"sharing.listAccessible": Object.freeze(["type", "action", "limit", "cursor"]),
	"sharing.auditHistory": Object.freeze(["resource", "limit", "cursor"]),
	"sharing.execute": Object.freeze(["command"]),
	/**
	 * A command with a sharing-revision precondition. It is its own operation, not a command field,
	 * so a server that predates it answers 404 `UNKNOWN_OPERATION` instead of ignoring the field and
	 * applying the command unconditionally.
	 */
	"sharing.executeIfUnchanged": Object.freeze(["command", "expectedSharingRevision"]),
	"sharing.explain": Object.freeze(["resource", "action", "subject", "field"]),
	"sharing.delegated.check": Object.freeze(["dispatch", "permission", "resource", "field"]),
	"sharing.delegated.issueRoot": Object.freeze([
		"delegate",
		"audience",
		"bounds",
		"maxOnwardHops",
		"idempotencyKey",
	]),
	"sharing.delegated.issueChild": Object.freeze([
		"parentGrantId",
		"delegate",
		"bounds",
		"idempotencyKey",
	]),
	"sharing.delegated.narrow": Object.freeze([
		"grantId",
		"expectedRevision",
		"bounds",
		"maxOnwardHops",
	]),
	"sharing.delegated.revoke": Object.freeze(["grantId"]),
	"sharing.delegated.listGrants": Object.freeze([
		"role",
		"includeRevoked",
		"includeExpired",
		"limit",
		"cursor",
	]),
	"sharing.delegated.resolveOutcome": Object.freeze(["attemptHandle", "intent"]),
});

/** The two operations that apply a command. */
export type SharingCommandOperation = Extract<
	SharingOperation,
	"sharing.execute" | "sharing.executeIfUnchanged"
>;

export function isCommandOperation(
	operation: SharingOperation,
): operation is SharingCommandOperation {
	return operation === "sharing.execute" || operation === "sharing.executeIfUnchanged";
}

export const DEFAULT_MAX_BODY_BYTES = 65_536;
