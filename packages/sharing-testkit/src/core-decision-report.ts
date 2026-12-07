import { createHash } from "node:crypto";
import type { DecisionCode } from "@rolebook/core";

export const CORE_FIXTURE_FORMAT = "rolebook-core-fixtures" as const;
export const CORE_FIXTURE_VERSION = 1 as const;
export const CORE_FIXTURE_REPORT_SCHEMA = "rolebook-fixture-report" as const;
export const CORE_FIXTURE_REPORT_VERSION = 1 as const;

export const MAX_FIXTURE_BYTES = 4_194_304;
export const MAX_FIXTURE_DEPTH = 32;
export const MAX_FIXTURE_NODES = 100_000;
export const MAX_FIXTURE_POLICIES = 64;
export const MAX_FIXTURE_CASES = 1000;
export const SAFE_FIXTURE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * ROLEBOOK-66 / ROLEBOOK-11: Exhaustive runtime map of public Core DecisionCode values to their
 * expected `allowed` boolean. Adding or removing a DecisionCode in Core fails typechecking here.
 */
export const CORE_DECISION_CODE_ALLOWED = Object.freeze({
	ALLOWED: true,
	INVALID_REQUEST: false,
	INVALID_SUBJECT: false,
	INVALID_ASSIGNMENT: false,
	UNKNOWN_ROLE: false,
	RESOURCE_MISMATCH: false,
	EXPLICIT_DENY: false,
	NOT_GRANTED: false,
} satisfies Record<DecisionCode, boolean>);

export type CoreFixtureErrorCode =
	| "CLI_INVALID"
	| "INPUT_IO"
	| "INPUT_INVALID"
	| "VERSION_UNSUPPORTED"
	| "CORE_INTERNAL"
	| "RUNTIME_ERROR"
	| "TIMEOUT"
	| "CANCELLED";

export const CORE_FIXTURE_ERROR_CODES: ReadonlySet<CoreFixtureErrorCode> = new Set([
	"CLI_INVALID",
	"INPUT_IO",
	"INPUT_INVALID",
	"VERSION_UNSUPPORTED",
	"CORE_INTERNAL",
	"RUNTIME_ERROR",
	"TIMEOUT",
	"CANCELLED",
]);

export interface CoreFixtureExpectation {
	readonly allowed: boolean;
	readonly code: DecisionCode;
}

export type CoreFixtureMismatchField = "allowed" | "code";

export interface CoreFixtureCaseReport {
	readonly id: string;
	readonly status: "passed" | "failed";
	readonly expected: CoreFixtureExpectation;
	readonly actual: CoreFixtureExpectation;
	readonly mismatch: readonly CoreFixtureMismatchField[];
}

export interface CoreFixtureCounts {
	readonly total: number;
	readonly passed: number;
	readonly failed: number;
}

export interface CoreFixtureSourceMetadata {
	readonly coreVersion: string;
	readonly sourceRevision: string | null;
	readonly sourceDirty: boolean | null;
}

export interface CoreFixtureNormalReport {
	readonly schema: typeof CORE_FIXTURE_REPORT_SCHEMA;
	readonly version: typeof CORE_FIXTURE_REPORT_VERSION;
	readonly suiteId: string;
	readonly suiteDigest: string;
	readonly coreVersion: string;
	readonly sourceRevision: string | null;
	readonly sourceDirty: boolean | null;
	readonly status: "passed" | "failed";
	readonly counts: CoreFixtureCounts;
	readonly cases: readonly CoreFixtureCaseReport[];
}

export interface CoreFixtureErrorDetail {
	readonly code: CoreFixtureErrorCode;
	readonly caseId?: string;
}

export interface CoreFixtureErrorReport {
	readonly schema: typeof CORE_FIXTURE_REPORT_SCHEMA;
	readonly version: typeof CORE_FIXTURE_REPORT_VERSION;
	readonly status: "error";
	readonly error: CoreFixtureErrorDetail;
}

export type CoreFixtureReport = CoreFixtureNormalReport | CoreFixtureErrorReport;

export class CoreFixtureRunnerError extends Error {
	readonly code: CoreFixtureErrorCode;
	readonly caseId?: string;

	constructor(code: CoreFixtureErrorCode, message: string, caseId?: string) {
		super(message);
		this.name = "CoreFixtureRunnerError";
		this.code = code;
		if (caseId !== undefined) {
			this.caseId = caseId;
		}
	}
}

export function isSafeFixtureId(value: unknown): value is string {
	return typeof value === "string" && SAFE_FIXTURE_ID_PATTERN.test(value);
}

export function isDecisionCode(value: unknown): value is DecisionCode {
	return typeof value === "string" && Object.hasOwn(CORE_DECISION_CODE_ALLOWED, value);
}

export function isValidDecisionPair(allowed: unknown, code: unknown): code is DecisionCode {
	return (
		typeof allowed === "boolean" &&
		isDecisionCode(code) &&
		CORE_DECISION_CODE_ALLOWED[code] === allowed
	);
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

export function sha256HexBytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function createErrorReport(
	code: CoreFixtureErrorCode,
	caseId?: string,
): CoreFixtureErrorReport {
	const error: CoreFixtureErrorDetail =
		caseId !== undefined && isSafeFixtureId(caseId) ? { code, caseId } : { code };
	return {
		schema: CORE_FIXTURE_REPORT_SCHEMA,
		version: CORE_FIXTURE_REPORT_VERSION,
		status: "error",
		error,
	};
}

/**
 * Validates that a worker-returned normal report is internally consistent and matches the
 * declared case list.
 */
export function verifyNormalReportAccounting(
	report: unknown,
	expectedCaseIds?: readonly string[],
): report is CoreFixtureNormalReport {
	if (!isPlainJsonObject(report)) {
		return false;
	}
	const requiredKeys = [
		"schema",
		"version",
		"suiteId",
		"suiteDigest",
		"coreVersion",
		"sourceRevision",
		"sourceDirty",
		"status",
		"counts",
		"cases",
	];
	const keys = Object.keys(report);
	if (keys.length !== requiredKeys.length || !requiredKeys.every((k, idx) => keys[idx] === k)) {
		return false;
	}
	if (
		report.schema !== CORE_FIXTURE_REPORT_SCHEMA ||
		report.version !== CORE_FIXTURE_REPORT_VERSION ||
		!isSafeFixtureId(report.suiteId) ||
		typeof report.suiteDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(report.suiteDigest) ||
		typeof report.coreVersion !== "string" ||
		report.coreVersion.length === 0 ||
		(report.sourceRevision !== null &&
			(typeof report.sourceRevision !== "string" ||
				!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.sourceRevision))) ||
		(report.sourceDirty !== null && typeof report.sourceDirty !== "boolean") ||
		(report.status !== "passed" && report.status !== "failed") ||
		!isPlainJsonObject(report.counts) ||
		!Array.isArray(report.cases)
	) {
		return false;
	}

	const counts = report.counts;
	const countKeys = Object.keys(counts);
	if (
		countKeys.length !== 3 ||
		countKeys[0] !== "total" ||
		countKeys[1] !== "passed" ||
		countKeys[2] !== "failed" ||
		typeof counts.total !== "number" ||
		typeof counts.passed !== "number" ||
		typeof counts.failed !== "number" ||
		!Number.isSafeInteger(counts.total) ||
		!Number.isSafeInteger(counts.passed) ||
		!Number.isSafeInteger(counts.failed) ||
		counts.total < 1 ||
		counts.total > MAX_FIXTURE_CASES ||
		counts.passed < 0 ||
		counts.failed < 0 ||
		counts.passed + counts.failed !== counts.total ||
		report.cases.length !== counts.total
	) {
		return false;
	}

	if (expectedCaseIds !== undefined && expectedCaseIds.length !== report.cases.length) {
		return false;
	}

	const seenIds = new Set<string>();
	let computedPassed = 0;
	let computedFailed = 0;

	for (let idx = 0; idx < report.cases.length; idx += 1) {
		const c = report.cases[idx];
		if (!isPlainJsonObject(c)) {
			return false;
		}
		const cKeys = Object.keys(c);
		if (
			cKeys.length !== 5 ||
			cKeys[0] !== "id" ||
			cKeys[1] !== "status" ||
			cKeys[2] !== "expected" ||
			cKeys[3] !== "actual" ||
			cKeys[4] !== "mismatch" ||
			!isSafeFixtureId(c.id) ||
			seenIds.has(c.id) ||
			(expectedCaseIds !== undefined && expectedCaseIds[idx] !== c.id) ||
			(c.status !== "passed" && c.status !== "failed") ||
			!isPlainJsonObject(c.expected) ||
			!isPlainJsonObject(c.actual) ||
			!Array.isArray(c.mismatch)
		) {
			return false;
		}
		seenIds.add(c.id);

		const expKeys = Object.keys(c.expected);
		const actKeys = Object.keys(c.actual);
		if (
			expKeys.length !== 2 ||
			expKeys[0] !== "allowed" ||
			expKeys[1] !== "code" ||
			actKeys.length !== 2 ||
			actKeys[0] !== "allowed" ||
			actKeys[1] !== "code" ||
			!isValidDecisionPair(c.expected.allowed, c.expected.code) ||
			!isValidDecisionPair(c.actual.allowed, c.actual.code)
		) {
			return false;
		}

		const expectedMismatch: string[] = [];
		if (c.expected.allowed !== c.actual.allowed) {
			expectedMismatch.push("allowed");
		}
		if (c.expected.code !== c.actual.code) {
			expectedMismatch.push("code");
		}
		if (
			c.mismatch.length !== expectedMismatch.length ||
			c.mismatch.some((m, mIdx) => m !== expectedMismatch[mIdx])
		) {
			return false;
		}

		if (expectedMismatch.length === 0) {
			if (c.status !== "passed") return false;
			computedPassed += 1;
		} else {
			if (c.status !== "failed") return false;
			computedFailed += 1;
		}
	}

	if (computedPassed !== counts.passed || computedFailed !== counts.failed) {
		return false;
	}
	if (report.status !== (computedFailed === 0 ? "passed" : "failed")) {
		return false;
	}
	return true;
}

export function serializeReportJson(report: CoreFixtureReport): string {
	if (report.status === "error") {
		const orderedError: Record<string, unknown> = {
			code: report.error.code,
			...(report.error.caseId !== undefined ? { caseId: report.error.caseId } : {}),
		};
		const ordered: CoreFixtureErrorReport = {
			schema: CORE_FIXTURE_REPORT_SCHEMA,
			version: CORE_FIXTURE_REPORT_VERSION,
			status: "error",
			error: orderedError as unknown as CoreFixtureErrorDetail,
		};
		return `${JSON.stringify(ordered)}\n`;
	}

	const ordered: CoreFixtureNormalReport = {
		schema: CORE_FIXTURE_REPORT_SCHEMA,
		version: CORE_FIXTURE_REPORT_VERSION,
		suiteId: report.suiteId,
		suiteDigest: report.suiteDigest,
		coreVersion: report.coreVersion,
		sourceRevision: report.sourceRevision,
		sourceDirty: report.sourceDirty,
		status: report.status,
		counts: {
			total: report.counts.total,
			passed: report.counts.passed,
			failed: report.counts.failed,
		},
		cases: report.cases.map((c) => ({
			id: c.id,
			status: c.status,
			expected: {
				allowed: c.expected.allowed,
				code: c.expected.code,
			},
			actual: {
				allowed: c.actual.allowed,
				code: c.actual.code,
			},
			mismatch: [...c.mismatch],
		})),
	};
	return `${JSON.stringify(ordered)}\n`;
}

export function formatReportText(report: CoreFixtureReport): string {
	if (report.status === "error") {
		const caseSuffix = report.error.caseId !== undefined ? ` caseId=${report.error.caseId}` : "";
		return `rolebook-fixture-report v1 status=error code=${report.error.code}${caseSuffix}\n`;
	}

	const lines: string[] = [
		`rolebook-fixture-report v1 status=${report.status} suite=${report.suiteId}`,
		`digest=${report.suiteDigest} core=${report.coreVersion} revision=${report.sourceRevision ?? "null"} dirty=${report.sourceDirty === null ? "null" : String(report.sourceDirty)}`,
		`counts total=${report.counts.total} passed=${report.counts.passed} failed=${report.counts.failed}`,
	];
	for (const c of report.cases) {
		const mismatchStr = c.mismatch.length === 0 ? "none" : c.mismatch.join(",");
		lines.push(
			`case ${c.id} ${c.status} expected=${String(c.expected.allowed)}:${c.expected.code} actual=${String(c.actual.allowed)}:${c.actual.code} mismatch=${mismatchStr}`,
		);
	}
	return `${lines.join("\n")}\n`;
}
