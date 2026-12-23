import type { Diagnostic, DiagnosticCode } from "../authoring.js";

/** The most diagnostics one operation records; further ones only set `truncated`. */
export const MAX_DIAGNOSTICS = 128;
/** Bounds every diagnostic this module produces, and every one `toEditorDiagnostics` accepts. */
export const MAX_DIAGNOSTIC_MESSAGE = 160;
export const MAX_DIAGNOSTIC_POINTER = 2048;

/**
 * The fixed severity and message for each code. Messages never interpolate a path, literal, value
 * or exception text: the pointer is the only location, and the code is the machine contract.
 */
export const DIAGNOSTIC_DEFINITIONS: Readonly<
	Record<DiagnosticCode, { readonly severity: Diagnostic["severity"]; readonly message: string }>
> = Object.freeze({
	INVALID_SCHEMA: { severity: "error", message: "The fact schema is invalid." },
	INVALID_POLICY: { severity: "error", message: "The policy is invalid." },
	UNKNOWN_FACT: { severity: "error", message: "The fact path is not declared in the fact schema." },
	INCOMPATIBLE_OPERANDS: {
		severity: "error",
		message: "No declared type of the fact is compatible with this operator and operand.",
	},
	POSSIBLY_UNSUPPORTED_OPERANDS: {
		severity: "warning",
		message: "Some declared operand types may not be supported by this operator.",
	},
	DUPLICATE_RULE: {
		severity: "warning",
		message: "This rule duplicates an earlier direct rule of the same role.",
	},
	INVALID_FACTS: { severity: "error", message: "The facts are structurally invalid." },
	MISSING_REQUIRED_FACT: { severity: "error", message: "A required fact is missing." },
	FACT_TYPE_MISMATCH: {
		severity: "error",
		message: "The fact value does not match any declared type.",
	},
});

/** RFC 6901 escaping of one reference token. */
export function escapePointerSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** An RFC 6901 pointer built from unescaped reference tokens. */
export function pointer(segments: readonly (string | number)[]): string {
	return segments.map((segment) => `/${escapePointerSegment(String(segment))}`).join("");
}

/** A frozen diagnostic with the code's fixed severity and message. */
export function diagnostic(code: DiagnosticCode, at: string): Diagnostic {
	const definition = DIAGNOSTIC_DEFINITIONS[code];
	return Object.freeze({
		severity: definition.severity,
		code,
		pointer: at,
		message: definition.message,
	});
}

export interface DiagnosticResult {
	readonly ok: boolean;
	readonly diagnostics: readonly Diagnostic[];
	readonly truncated: boolean;
}

export interface DiagnosticCollector {
	add(code: DiagnosticCode, at: string): void;
	result(): DiagnosticResult;
}

/**
 * Records diagnostics in emission order up to `MAX_DIAGNOSTICS`. Errors are counted whether or not
 * they were recorded, so an omitted error still makes the result fail.
 */
export function createCollector(): DiagnosticCollector {
	const recorded: Diagnostic[] = [];
	let truncated = false;
	let errors = 0;
	return {
		add(code, at) {
			if (DIAGNOSTIC_DEFINITIONS[code].severity === "error") errors++;
			if (recorded.length >= MAX_DIAGNOSTICS) truncated = true;
			else recorded.push(diagnostic(code, at));
		},
		result() {
			return Object.freeze({
				ok: errors === 0,
				diagnostics: Object.freeze([...recorded]),
				truncated,
			});
		},
	};
}

/** A failed result carrying exactly one structural diagnostic at the empty pointer. */
export function structuralFailure(code: DiagnosticCode): DiagnosticResult {
	const collector = createCollector();
	collector.add(code, "");
	return collector.result();
}
