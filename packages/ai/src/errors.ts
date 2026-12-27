/** Why a guarded tool did not run. */
export type ToolGuardErrorCode =
	| "INVALID_CONTEXT"
	| "INVALID_INPUT"
	| "REFUSED"
	| "APPROVAL_REQUIRED"
	| "APPROVAL_MISMATCH"
	| "APPROVAL_CONFLICT"
	| "CONFLICT"
	| "NOT_COMMITTED"
	| "OUTCOME_UNKNOWN"
	| "UNAVAILABLE"
	| "TOOL_FAILED";

/** Fixed text that is safe to show a model. */
const MESSAGES: Readonly<Record<ToolGuardErrorCode, string>> = Object.freeze({
	INVALID_CONTEXT: "The server did not supply a trusted session for this tool call.",
	INVALID_INPUT: "The tool input is not valid.",
	REFUSED: "This tool call is not allowed.",
	APPROVAL_REQUIRED: "This tool call needs an approval that has not been given.",
	APPROVAL_MISMATCH: "The approval or saved request does not match this tool call.",
	APPROVAL_CONFLICT: "Another request for this operation is already waiting for an answer.",
	CONFLICT: "This tool call was already settled with a different change.",
	NOT_COMMITTED:
		"The change was not saved and never will be. Read the record again before a new call.",
	OUTCOME_UNKNOWN:
		"It is not known whether the change was saved. Do not repeat it with a new call.",
	// An edit may already have been attempted, so this does not say whether the tool ran.
	UNAVAILABLE: "Access or edit status could not be checked.",
	TOOL_FAILED: "The tool failed.",
});

/** What the model reads in place of a result that current access no longer shows. */
export const RESULT_WITHHELD = "The tool ran, but its result cannot be shown.";

/**
 * The only error a guarded tool throws. It carries no cause, input or record value: AI
 * frameworks send an error's message to the model. The original error goes to `onInternalError`.
 */
export class ToolGuardError extends Error {
	readonly code: ToolGuardErrorCode;
	constructor(code: ToolGuardErrorCode) {
		super(MESSAGES[code]);
		this.name = "ToolGuardError";
		this.code = code;
	}
}
