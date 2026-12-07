/**
 * Core's policy error codes: the only detail about a policy module's error that crosses from the
 * worker to the CLI, and the only one the CLI shows. Both sides check it.
 */
export const POLICY_CODES: ReadonlySet<string> = new Set([
	"MALFORMED_POLICY",
	"MALFORMED_RESOURCE",
	"MALFORMED_ROLE",
	"MALFORMED_RULE",
	"MALFORMED_CONDITION",
	"TOO_MANY_ROLES",
	"TOO_MANY_RULES",
	"COMPILED_LIMIT_EXCEEDED",
]);
