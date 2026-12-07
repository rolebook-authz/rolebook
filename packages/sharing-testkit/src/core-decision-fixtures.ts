import {
	type BindInput,
	type CheckRequest,
	createAuthorizer,
	definePolicy,
	type ResourceRef,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import {
	CORE_FIXTURE_FORMAT,
	CORE_FIXTURE_REPORT_SCHEMA,
	CORE_FIXTURE_REPORT_VERSION,
	CORE_FIXTURE_VERSION,
	type CoreFixtureCaseReport,
	type CoreFixtureExpectation,
	type CoreFixtureMismatchField,
	type CoreFixtureNormalReport,
	CoreFixtureRunnerError,
	type CoreFixtureSourceMetadata,
	isPlainJsonObject,
	isSafeFixtureId,
	isValidDecisionPair,
	MAX_FIXTURE_BYTES,
	MAX_FIXTURE_CASES,
	MAX_FIXTURE_DEPTH,
	MAX_FIXTURE_NODES,
	MAX_FIXTURE_POLICIES,
} from "./core-decision-report.js";

export * from "./core-decision-report.js";

function isJsonWhitespace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
	return (
		(code >= 0x30 && code <= 0x39) ||
		(code >= 0x41 && code <= 0x46) ||
		(code >= 0x61 && code <= 0x66)
	);
}

const MAX_SAFE_INT_DIGITS = "9007199254740991";

/**
 * Validates a JSON numeric token against R2 rules without allocating exponent-expanded strings:
 * - Standard JSON numeric syntax and finite ECMAScript binary64 conversion
 * - Rejects nonzero mathematical decimal underflow to zero
 * - Rejects any token whose mathematical decimal value is an integer outside
 *   [-9007199254740991, 9007199254740991], including exponent/decimal spellings
 * - Rejects if the converted Number is an integer outside that range
 * - Preserves -0 as Number(-0)
 */
export function parseBoundedJsonNumberToken(
	source: string,
	start: number,
	end: number,
): { readonly value: number; readonly raw: string } {
	const raw = source.slice(start, end);
	let i = start;
	if (i < end && source.charCodeAt(i) === 0x2d /* - */) {
		i += 1;
	}
	const intStart = i;
	if (i >= end) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid numeric token");
	}
	const firstDigit = source.charCodeAt(i);
	if (firstDigit === 0x30 /* 0 */) {
		i += 1;
		if (i < end && isAsciiDigit(source.charCodeAt(i))) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Leading zero in numeric token");
		}
	} else if (firstDigit >= 0x31 && firstDigit <= 0x39) {
		i += 1;
		while (i < end && isAsciiDigit(source.charCodeAt(i))) {
			i += 1;
		}
	} else {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid numeric token");
	}
	const intEnd = i;

	let fracStart = i;
	let fracEnd = i;
	if (i < end && source.charCodeAt(i) === 0x2e /* . */) {
		i += 1;
		fracStart = i;
		if (i >= end || !isAsciiDigit(source.charCodeAt(i))) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid fraction in numeric token");
		}
		while (i < end && isAsciiDigit(source.charCodeAt(i))) {
			i += 1;
		}
		fracEnd = i;
	}

	let expSign = 1;
	let expStart = i;
	let expEnd = i;
	if (i < end && (source.charCodeAt(i) === 0x65 || source.charCodeAt(i) === 0x45)) {
		i += 1;
		if (i < end && (source.charCodeAt(i) === 0x2b || source.charCodeAt(i) === 0x2d)) {
			if (source.charCodeAt(i) === 0x2d) {
				expSign = -1;
			}
			i += 1;
		}
		expStart = i;
		if (i >= end || !isAsciiDigit(source.charCodeAt(i))) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid exponent in numeric token");
		}
		while (i < end && isAsciiDigit(source.charCodeAt(i))) {
			i += 1;
		}
		expEnd = i;
	}

	if (i !== end) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid numeric token");
	}

	const num = Number(raw);
	if (!Number.isFinite(num)) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Non-finite numeric literal");
	}

	// Locate first and last non-zero digits across intPart + fracPart without string concatenation.
	const intLen = intEnd - intStart;
	const fracLen = fracEnd - fracStart;
	const totalMantissaDigits = intLen + fracLen;
	const digitAt = (idx: number): number =>
		idx < intLen
			? source.charCodeAt(intStart + idx)
			: source.charCodeAt(fracStart + (idx - intLen));

	let firstNonZero = -1;
	let lastNonZero = -1;
	for (let idx = 0; idx < totalMantissaDigits; idx += 1) {
		if (digitAt(idx) !== 0x30) {
			if (firstNonZero === -1) {
				firstNonZero = idx;
			}
			lastNonZero = idx;
		}
	}

	if (firstNonZero === -1) {
		// Mathematically zero ( preserves +0 / -0 )
		return { value: num, raw };
	}

	if (num === 0) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Non-zero decimal underflowed to zero");
	}

	// Parse bounded exponent value (clamped to +/- 100_000_000, far above MAX_FIXTURE_BYTES).
	let clampedExpAbs = 0;
	for (let p = expStart; p < expEnd; p += 1) {
		clampedExpAbs = clampedExpAbs * 10 + (source.charCodeAt(p) - 0x30);
		if (clampedExpAbs > 100_000_000) {
			clampedExpAbs = 100_000_000;
			break;
		}
	}
	const expValue = expSign * clampedExpAbs;
	const trailingZeros = totalMantissaDigits - 1 - lastNonZero;
	const sigLen = lastNonZero - firstNonZero + 1;
	const effectiveExp = expValue - fracLen + trailingZeros;

	if (effectiveExp >= 0) {
		// Mathematical value is an exact integer with `intDigits` base-10 digits.
		const intDigits = sigLen + effectiveExp;
		if (intDigits > 16) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Integer literal exceeds safe range");
		}
		if (intDigits === 16) {
			for (let pos = 0; pos < 16; pos += 1) {
				const code = pos < sigLen ? digitAt(firstNonZero + pos) : 0x30;
				const maxCode = MAX_SAFE_INT_DIGITS.charCodeAt(pos);
				if (code > maxCode) {
					throw new CoreFixtureRunnerError("INPUT_INVALID", "Integer literal exceeds safe range");
				}
				if (code < maxCode) {
					break;
				}
			}
		}
	}

	if (Number.isInteger(num) && !Number.isSafeInteger(num)) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Converted integer exceeds safe range");
	}

	return { value: num, raw };
}

export interface ParsedFixtureSuiteEnvelope {
	readonly root: Record<string, unknown>;
	readonly versionRawToken: string | undefined;
}

/**
 * Bounded single-pass JSON tokenizer and builder for Frozen Suite v1.
 * Enforces UTF-8 without BOM, 4 MiB byte cap, container depth <= 32, total nodes <= 100,000,
 * no duplicate object keys after escape decoding, no unpaired UTF-16 surrogates, safe numeric
 * rules, and own-data-property installation on plain objects.
 */
export function parseFixtureSuiteBytes(bytes: Uint8Array): ParsedFixtureSuiteEnvelope {
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_FIXTURE_BYTES) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Input byte length out of bounds");
	}
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "UTF-8 BOM is not permitted");
	}

	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Malformed UTF-8 input");
	}

	const len = source.length;
	let pos = 0;
	let nodeCount = 0;
	let versionRawToken: string | undefined;

	const skipWs = (): void => {
		while (pos < len && isJsonWhitespace(source.charCodeAt(pos))) {
			pos += 1;
		}
	};

	const bumpNode = (): void => {
		nodeCount += 1;
		if (nodeCount > MAX_FIXTURE_NODES) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Maximum JSON node count exceeded");
		}
	};

	const readStringToken = (): string => {
		if (pos >= len || source.charCodeAt(pos) !== 0x22 /* " */) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Expected JSON string");
		}
		pos += 1;
		let out = "";
		let chunkStart = pos;

		while (pos < len) {
			const ch = source.charCodeAt(pos);
			if (ch === 0x22 /* " */) {
				if (pos > chunkStart) {
					out += source.slice(chunkStart, pos);
				}
				pos += 1;
				return out;
			}
			if (ch < 0x20) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Unescaped control character in string");
			}
			if (ch >= 0xd800 && ch <= 0xdfff) {
				if (ch <= 0xdbff && pos + 1 < len) {
					const next = source.charCodeAt(pos + 1);
					if (next >= 0xdc00 && next <= 0xdfff) {
						pos += 2;
						continue;
					}
				}
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Unpaired surrogate in string");
			}
			if (ch === 0x5c /* \ */) {
				if (pos > chunkStart) {
					out += source.slice(chunkStart, pos);
				}
				pos += 1;
				if (pos >= len) {
					throw new CoreFixtureRunnerError("INPUT_INVALID", "Unterminated escape sequence");
				}
				const esc = source.charCodeAt(pos);
				pos += 1;
				switch (esc) {
					case 0x22:
						out += '"';
						break;
					case 0x5c:
						out += "\\";
						break;
					case 0x2f:
						out += "/";
						break;
					case 0x62:
						out += "\b";
						break;
					case 0x66:
						out += "\f";
						break;
					case 0x6e:
						out += "\n";
						break;
					case 0x72:
						out += "\r";
						break;
					case 0x74:
						out += "\t";
						break;
					case 0x75: {
						if (pos + 4 > len) {
							throw new CoreFixtureRunnerError("INPUT_INVALID", "Incomplete unicode escape");
						}
						for (let k = 0; k < 4; k += 1) {
							if (!isHexDigit(source.charCodeAt(pos + k))) {
								throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid unicode escape hex");
							}
						}
						const unit = Number.parseInt(source.slice(pos, pos + 4), 16);
						pos += 4;
						if (unit >= 0xd800 && unit <= 0xdbff) {
							if (
								pos + 6 > len ||
								source.charCodeAt(pos) !== 0x5c ||
								source.charCodeAt(pos + 1) !== 0x75
							) {
								throw new CoreFixtureRunnerError("INPUT_INVALID", "Unpaired high surrogate escape");
							}
							for (let k = 2; k < 6; k += 1) {
								if (!isHexDigit(source.charCodeAt(pos + k))) {
									throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid unicode escape hex");
								}
							}
							const low = Number.parseInt(source.slice(pos + 2, pos + 6), 16);
							if (low < 0xdc00 || low > 0xdfff) {
								throw new CoreFixtureRunnerError("INPUT_INVALID", "Unpaired high surrogate escape");
							}
							pos += 6;
							out += String.fromCharCode(unit, low);
						} else if (unit >= 0xdc00 && unit <= 0xdfff) {
							throw new CoreFixtureRunnerError("INPUT_INVALID", "Unpaired low surrogate escape");
						} else {
							out += String.fromCharCode(unit);
						}
						break;
					}
					default:
						throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid string escape character");
				}
				chunkStart = pos;
				continue;
			}
			pos += 1;
		}
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Unterminated JSON string");
	};

	type ContainerFrame =
		| {
				readonly kind: "object";
				readonly target: Record<string, unknown>;
				readonly seenKeys: Set<string>;
				readonly isRoot: boolean;
				expectKeyOrEnd: boolean;
				expectPropertyAfterComma: boolean;
				currentKey: string | undefined;
		  }
		| {
				readonly kind: "array";
				readonly target: unknown[];
				expectValueOrEnd: boolean;
				expectValueAfterComma: boolean;
		  };

	skipWs();
	if (pos >= len || source.charCodeAt(pos) !== 0x7b /* { */) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Root JSON value must be a plain object");
	}

	bumpNode();
	pos += 1;
	const root: Record<string, unknown> = {};
	const stack: ContainerFrame[] = [
		{
			kind: "object",
			target: root,
			seenKeys: new Set(),
			isRoot: true,
			expectKeyOrEnd: true,
			expectPropertyAfterComma: false,
			currentKey: undefined,
		},
	];

	const attachValue = (frame: ContainerFrame, val: unknown, rawNumToken?: string): void => {
		if (frame.kind === "object") {
			const key = frame.currentKey as string;
			if (frame.isRoot && key === "version" && rawNumToken !== undefined) {
				versionRawToken = rawNumToken;
			}
			Object.defineProperty(frame.target, key, {
				value: val,
				writable: true,
				enumerable: true,
				configurable: true,
			});
			frame.currentKey = undefined;
		} else {
			frame.target.push(val);
		}
	};

	while (stack.length > 0) {
		const top = stack[stack.length - 1] as ContainerFrame;
		skipWs();
		if (pos >= len) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Unexpected end of JSON input");
		}

		if (top.kind === "object" && top.currentKey === undefined) {
			const ch = source.charCodeAt(pos);
			if (ch === 0x7d /* } */ && top.expectKeyOrEnd && !top.expectPropertyAfterComma) {
				pos += 1;
				stack.pop();
				continue;
			}
			if (!top.expectKeyOrEnd && !top.expectPropertyAfterComma) {
				if (ch === 0x2c /* , */) {
					pos += 1;
					top.expectPropertyAfterComma = true;
					skipWs();
				} else if (ch === 0x7d /* } */) {
					pos += 1;
					stack.pop();
					continue;
				} else {
					throw new CoreFixtureRunnerError("INPUT_INVALID", "Expected comma or closing brace");
				}
			}
			const key = readStringToken();
			if (top.seenKeys.has(key)) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Duplicate JSON object key");
			}
			top.seenKeys.add(key);
			skipWs();
			if (pos >= len || source.charCodeAt(pos) !== 0x3a /* : */) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Expected colon after object key");
			}
			pos += 1;
			top.currentKey = key;
			top.expectKeyOrEnd = false;
			top.expectPropertyAfterComma = false;
			skipWs();
		} else if (top.kind === "array" && !top.expectValueOrEnd && !top.expectValueAfterComma) {
			const ch = source.charCodeAt(pos);
			if (ch === 0x2c /* , */) {
				pos += 1;
				top.expectValueAfterComma = true;
				skipWs();
			} else if (ch === 0x5d /* ] */) {
				pos += 1;
				stack.pop();
				continue;
			} else {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Expected comma or closing bracket");
			}
		}

		if (pos >= len) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Unexpected end of JSON input");
		}

		const ch = source.charCodeAt(pos);
		if (top.kind === "array" && ch === 0x5d /* ] */ && top.expectValueOrEnd) {
			pos += 1;
			stack.pop();
			continue;
		}
		if (top.kind === "array") {
			top.expectValueOrEnd = false;
			top.expectValueAfterComma = false;
		}

		if (ch === 0x7b /* { */) {
			bumpNode();
			if (stack.length + 1 > MAX_FIXTURE_DEPTH) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Maximum JSON container depth exceeded");
			}
			pos += 1;
			const childObj: Record<string, unknown> = {};
			attachValue(top, childObj);
			stack.push({
				kind: "object",
				target: childObj,
				seenKeys: new Set(),
				isRoot: false,
				expectKeyOrEnd: true,
				expectPropertyAfterComma: false,
				currentKey: undefined,
			});
		} else if (ch === 0x5b /* [ */) {
			bumpNode();
			if (stack.length + 1 > MAX_FIXTURE_DEPTH) {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Maximum JSON container depth exceeded");
			}
			pos += 1;
			const childArr: unknown[] = [];
			attachValue(top, childArr);
			stack.push({
				kind: "array",
				target: childArr,
				expectValueOrEnd: true,
				expectValueAfterComma: false,
			});
		} else if (ch === 0x22 /* " */) {
			bumpNode();
			const str = readStringToken();
			attachValue(top, str);
		} else if (ch === 0x74 /* t */) {
			bumpNode();
			if (source.slice(pos, pos + 4) !== "true") {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid literal");
			}
			pos += 4;
			attachValue(top, true);
		} else if (ch === 0x66 /* f */) {
			bumpNode();
			if (source.slice(pos, pos + 5) !== "false") {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid literal");
			}
			pos += 5;
			attachValue(top, false);
		} else if (ch === 0x6e /* n */) {
			bumpNode();
			if (source.slice(pos, pos + 4) !== "null") {
				throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid literal");
			}
			pos += 4;
			attachValue(top, null);
		} else if (ch === 0x2d /* - */ || isAsciiDigit(ch)) {
			bumpNode();
			const numStart = pos;
			pos += 1;
			while (pos < len) {
				const c = source.charCodeAt(pos);
				if (isAsciiDigit(c) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d) {
					pos += 1;
				} else {
					break;
				}
			}
			const parsedNum = parseBoundedJsonNumberToken(source, numStart, pos);
			attachValue(top, parsedNum.value, parsedNum.raw);
		} else {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Unexpected token in JSON input");
		}
	}

	skipWs();
	if (pos !== len) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Trailing content after root JSON object");
	}

	return { root, versionRawToken };
}

export interface PreflightedFixtureCase {
	readonly id: string;
	readonly policyId: string;
	readonly binding: BindInput;
	readonly resource: TrustedResource;
	readonly request: Omit<CheckRequest, "resource">;
	readonly expect: CoreFixtureExpectation;
}

export interface PreflightedFixtureSuite {
	readonly suiteId: string;
	readonly policies: ReadonlyMap<string, RolebookPolicy>;
	readonly cases: readonly PreflightedFixtureCase[];
}

const TOP_LEVEL_KEYS = new Set(["format", "version", "suiteId", "policies", "cases"]);
const POLICY_ENTRY_KEYS = new Set(["id", "policy"]);
const CASE_ENTRY_KEYS = new Set(["id", "policyId", "binding", "resource", "request", "expect"]);
const RESOURCE_WRAPPER_KEYS = new Set(["ref", "ancestors", "attributes"]);
const EXPECT_KEYS = new Set(["allowed", "code"]);

function hasExactKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	const keys = Object.keys(obj);
	if (keys.length !== allowed.size) {
		return false;
	}
	for (const k of keys) {
		if (!allowed.has(k)) {
			return false;
		}
	}
	return true;
}

/**
 * Enforces the R2/R3 two-pass envelope validation and preflight construction rules:
 * - Top-level format/version and required top-level fields before version selection
 * - Pass 1: array length bounds (1..64, 1..1000), plain-object check on entries, and syntax +
 *   uniqueness of every policy id and case id in declared order (policies first). Pass 1 errors
 *   never carry `caseId`.
 * - Pass 2: remaining policy-entry fields in declared order, then remaining case fields per case in
 *   schema order (policyId reference, binding, resource, request, expect, unknown-field check).
 *   Pass 2+ errors attributable to a case always carry `caseId`.
 * - Policy construction (`definePolicy`) for all policies in declared order before case resource
 *   construction (`trustedResource`) in declared order.
 */
export function preflightFixtureSuite(parsed: ParsedFixtureSuiteEnvelope): PreflightedFixtureSuite {
	const { root, versionRawToken } = parsed;

	if (!hasExactKeys(root, TOP_LEVEL_KEYS)) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid top-level suite keys");
	}
	if (root.format !== CORE_FIXTURE_FORMAT) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid suite format");
	}
	if (
		typeof root.version !== "number" ||
		!Number.isSafeInteger(root.version) ||
		versionRawToken === undefined ||
		!/^-?(?:0|[1-9][0-9]*)$/.test(versionRawToken)
	) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid suite version token");
	}
	if (!isSafeFixtureId(root.suiteId)) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid suiteId");
	}
	if (!Array.isArray(root.policies) || !Array.isArray(root.cases)) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "policies and cases must be arrays");
	}

	if (root.version !== CORE_FIXTURE_VERSION) {
		throw new CoreFixtureRunnerError("VERSION_UNSUPPORTED", "Unsupported suite version");
	}

	const rawPolicies = root.policies;
	const rawCases = root.cases;

	// Pass 1: array bounds, plain-object check, id syntax & uniqueness (policies first, then cases).
	if (rawPolicies.length < 1 || rawPolicies.length > MAX_FIXTURE_POLICIES) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "policies array length out of bounds");
	}
	if (rawCases.length < 1 || rawCases.length > MAX_FIXTURE_CASES) {
		throw new CoreFixtureRunnerError("INPUT_INVALID", "cases array length out of bounds");
	}

	const policyIds = new Set<string>();
	for (const entry of rawPolicies) {
		if (!isPlainJsonObject(entry) || !isSafeFixtureId(entry.id) || policyIds.has(entry.id)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid or duplicate policy entry id");
		}
		policyIds.add(entry.id);
	}

	const caseIds = new Set<string>();
	for (const entry of rawCases) {
		if (!isPlainJsonObject(entry) || !isSafeFixtureId(entry.id) || caseIds.has(entry.id)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid or duplicate case entry id");
		}
		caseIds.add(entry.id);
	}

	// Pass 2a: remaining policy-entry fields in declared order.
	const validatedPolicyEntries: Array<{
		readonly id: string;
		readonly policy: Record<string, unknown>;
	}> = [];
	for (const entry of rawPolicies as Record<string, unknown>[]) {
		const id = entry.id as string;
		if (!isPlainJsonObject(entry.policy) || !hasExactKeys(entry, POLICY_ENTRY_KEYS)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid policy entry shape");
		}
		validatedPolicyEntries.push({ id, policy: entry.policy });
	}

	// Pass 2b: remaining case fields per case in schema order:
	// (policyId reference, binding, resource, request, expect, unknown-field check).
	interface ValidatedCaseDraft {
		readonly id: string;
		readonly policyId: string;
		readonly binding: Record<string, unknown>;
		readonly resource: {
			readonly ref: unknown;
			readonly ancestors: unknown;
			readonly hasAttributes: boolean;
			readonly attributes?: unknown;
		};
		readonly request: Record<string, unknown>;
		readonly expect: CoreFixtureExpectation;
	}

	const validatedCaseDrafts: ValidatedCaseDraft[] = [];
	for (const entry of rawCases as Record<string, unknown>[]) {
		const caseId = entry.id as string;

		// 1. policyId reference
		if (typeof entry.policyId !== "string" || !policyIds.has(entry.policyId)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Unknown or invalid policyId", caseId);
		}

		// 2. binding
		if (!isPlainJsonObject(entry.binding)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "binding must be a plain object", caseId);
		}

		// 3. resource wrapper
		if (!isPlainJsonObject(entry.resource)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "resource must be a plain object", caseId);
		}
		const resObj = entry.resource;
		const resKeys = Object.keys(resObj);
		if (
			!Object.hasOwn(resObj, "ref") ||
			!Object.hasOwn(resObj, "ancestors") ||
			resKeys.some((k) => !RESOURCE_WRAPPER_KEYS.has(k))
		) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid resource wrapper fields", caseId);
		}
		const hasAttributes = Object.hasOwn(resObj, "attributes");
		if (hasAttributes && !isPlainJsonObject(resObj.attributes)) {
			throw new CoreFixtureRunnerError(
				"INPUT_INVALID",
				"resource.attributes must be a plain object",
				caseId,
			);
		}

		// 4. request
		if (!isPlainJsonObject(entry.request) || Object.hasOwn(entry.request, "resource")) {
			throw new CoreFixtureRunnerError(
				"INPUT_INVALID",
				"request must be a plain object without resource",
				caseId,
			);
		}

		// 5. expect
		if (!isPlainJsonObject(entry.expect) || !hasExactKeys(entry.expect, EXPECT_KEYS)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid expect object shape", caseId);
		}
		const expAllowed = entry.expect.allowed;
		const expCode = entry.expect.code;
		if (!isValidDecisionPair(expAllowed, expCode)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Invalid expect allowed/code pair", caseId);
		}

		// 6. case unknown-field check
		if (!hasExactKeys(entry, CASE_ENTRY_KEYS)) {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Unknown fields on case entry", caseId);
		}

		validatedCaseDrafts.push({
			id: caseId,
			policyId: entry.policyId,
			binding: entry.binding,
			resource: {
				ref: resObj.ref,
				ancestors: resObj.ancestors,
				hasAttributes,
				...(hasAttributes ? { attributes: resObj.attributes } : {}),
			},
			request: entry.request,
			expect: { allowed: expAllowed as boolean, code: expCode },
		});
	}

	// Policy construction in declared order before any case resource construction.
	const compiledPolicies = new Map<string, RolebookPolicy>();
	for (const pol of validatedPolicyEntries) {
		try {
			compiledPolicies.set(
				pol.id,
				definePolicy(pol.policy as unknown as Parameters<typeof definePolicy>[0]),
			);
		} catch {
			throw new CoreFixtureRunnerError("INPUT_INVALID", "Policy definition validation failed");
		}
	}

	// Case resource construction in declared order; retain constructed resource for evaluation.
	const preflightedCases: PreflightedFixtureCase[] = [];
	for (const draft of validatedCaseDrafts) {
		let constructedResource: TrustedResource;
		try {
			constructedResource = draft.resource.hasAttributes
				? trustedResource(
						draft.resource.ref as ResourceRef,
						draft.resource.ancestors as readonly ResourceRef[],
						draft.resource.attributes as Readonly<Record<string, unknown>>,
					)
				: trustedResource(
						draft.resource.ref as ResourceRef,
						draft.resource.ancestors as readonly ResourceRef[],
					);
		} catch {
			throw new CoreFixtureRunnerError(
				"INPUT_INVALID",
				"Resource constructor validation failed",
				draft.id,
			);
		}

		preflightedCases.push({
			id: draft.id,
			policyId: draft.policyId,
			binding: draft.binding as unknown as BindInput,
			resource: constructedResource,
			request: draft.request as unknown as Omit<CheckRequest, "resource">,
			expect: draft.expect,
		});
	}

	return {
		suiteId: root.suiteId,
		policies: compiledPolicies,
		cases: preflightedCases,
	};
}

export interface EvaluateSuiteOptions {
	readonly suiteDigest: string;
	readonly metadata: CoreFixtureSourceMetadata;
	/**
	 * Core entry point used to evaluate each case. Defaults to the public `createAuthorizer`; every
	 * case still goes through `createAuthorizer(policy, { onInternalError }).bind(...).check(...)`.
	 */
	readonly createAuthorizer?: typeof createAuthorizer;
}

/**
 * Evaluates a preflighted v1 suite sequentially in declared order using Core public APIs.
 */
export function evaluatePreflightedSuite(
	suite: PreflightedFixtureSuite,
	options: EvaluateSuiteOptions,
): CoreFixtureNormalReport {
	const caseReports: CoreFixtureCaseReport[] = [];
	let passedCount = 0;
	let failedCount = 0;
	const authorizerFactory = options.createAuthorizer ?? createAuthorizer;

	for (const testCase of suite.cases) {
		const policy = suite.policies.get(testCase.policyId);
		if (!policy) {
			throw new CoreFixtureRunnerError("RUNTIME_ERROR", "Missing compiled policy", testCase.id);
		}

		let internalFault = false;
		const onInternalError = (): void => {
			internalFault = true;
		};

		let rawDecision: unknown;
		try {
			const requestWithResourceObj: Record<string, unknown> = {};
			for (const [key, val] of Object.entries(testCase.request)) {
				Object.defineProperty(requestWithResourceObj, key, {
					value: val,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			}
			Object.defineProperty(requestWithResourceObj, "resource", {
				value: testCase.resource,
				writable: true,
				enumerable: true,
				configurable: true,
			});
			const requestWithResource = requestWithResourceObj as unknown as CheckRequest;

			const authorizer = authorizerFactory(policy, { onInternalError });
			rawDecision = authorizer.bind(testCase.binding).check(requestWithResource);
		} catch {
			if (internalFault) {
				throw new CoreFixtureRunnerError(
					"CORE_INTERNAL",
					"Core internal error reported during evaluation",
					testCase.id,
				);
			}
			throw new CoreFixtureRunnerError(
				"RUNTIME_ERROR",
				"Unexpected throw during evaluation",
				testCase.id,
			);
		}

		if (internalFault) {
			throw new CoreFixtureRunnerError(
				"CORE_INTERNAL",
				"Core internal error reported during evaluation",
				testCase.id,
			);
		}

		if (!rawDecision || typeof rawDecision !== "object") {
			throw new CoreFixtureRunnerError(
				"RUNTIME_ERROR",
				"Malformed decision returned by evaluator",
				testCase.id,
			);
		}
		const candidate = rawDecision as { allowed?: unknown; code?: unknown };
		if (!isValidDecisionPair(candidate.allowed, candidate.code)) {
			throw new CoreFixtureRunnerError(
				"RUNTIME_ERROR",
				"Invalid decision allowed/code returned by evaluator",
				testCase.id,
			);
		}

		const actualAllowed = candidate.allowed as boolean;
		const actualCode = candidate.code;
		const mismatch: CoreFixtureMismatchField[] = [];
		if (actualAllowed !== testCase.expect.allowed) {
			mismatch.push("allowed");
		}
		if (actualCode !== testCase.expect.code) {
			mismatch.push("code");
		}

		const caseStatus = mismatch.length === 0 ? "passed" : "failed";
		if (caseStatus === "passed") {
			passedCount += 1;
		} else {
			failedCount += 1;
		}

		caseReports.push({
			id: testCase.id,
			status: caseStatus,
			expected: {
				allowed: testCase.expect.allowed,
				code: testCase.expect.code,
			},
			actual: {
				allowed: actualAllowed,
				code: actualCode,
			},
			mismatch,
		});
	}

	return {
		schema: CORE_FIXTURE_REPORT_SCHEMA,
		version: CORE_FIXTURE_REPORT_VERSION,
		suiteId: suite.suiteId,
		suiteDigest: options.suiteDigest,
		coreVersion: options.metadata.coreVersion,
		sourceRevision: options.metadata.sourceRevision,
		sourceDirty: options.metadata.sourceDirty,
		status: failedCount === 0 ? "passed" : "failed",
		counts: {
			total: suite.cases.length,
			passed: passedCount,
			failed: failedCount,
		},
		cases: caseReports,
	};
}
