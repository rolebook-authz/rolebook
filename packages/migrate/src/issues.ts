/**
 * Every reason an import can be refused. The set is closed: callers can branch on it exhaustively.
 * `NAME_COLLISION` means two different records would share an id.
 */
export type ImportIssueCode =
	| "TOO_LARGE"
	| "POLICY_REJECTED"
	| "ASSIGNMENT_LIMIT"
	| "NAME_COLLISION"
	| "ROW_REJECTED"
	| "ROW_NOT_SELF_ONLY";

/**
 * One reason for a refusal. `line` is a 1-based row index. An issue never carries text from the
 * source.
 */
export interface ImportIssue {
	readonly code: ImportIssueCode;
	readonly line?: number;
}

/** At most this many issues are returned; `truncated` reports that more were found. */
export const MAX_ISSUES = 128;

export interface IssueList {
	add(code: ImportIssueCode, location?: { readonly line?: number }): void;
	readonly empty: boolean;
	result(): {
		readonly ok: false;
		readonly issues: readonly ImportIssue[];
		readonly truncated: boolean;
	};
}

/** Collects at most `MAX_ISSUES` issues, in the order they are found. */
export function issueList(): IssueList {
	const issues: ImportIssue[] = [];
	let truncated = false;
	return {
		add(code, location = {}) {
			if (issues.length >= MAX_ISSUES) {
				truncated = true;
				return;
			}
			issues.push(
				Object.freeze({
					code,
					...(location.line === undefined ? {} : { line: location.line }),
				}),
			);
		},
		get empty() {
			return issues.length === 0;
		},
		result() {
			return Object.freeze({ ok: false as const, issues: Object.freeze([...issues]), truncated });
		},
	};
}
