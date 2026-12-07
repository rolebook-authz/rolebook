import { copyInput, inputLength } from "./input.js";
import { readLimits } from "./limits.js";
import { parseDocument } from "./parse.js";
import type { P1ErrorCode, P1Limits, P1Result } from "./types.js";
import { isValidUtf8 } from "./utf8.js";

export {
	P1_ERROR_CODES,
	P1_MAX_EXPONENT_DIGITS,
	P1_MAX_MAGNITUDE,
	P1_MAX_NUMBER_TOKEN_BYTES,
	P1_SCALAR_PROFILE,
	type P1Error,
	type P1ErrorCode,
	type P1Limits,
	type P1Result,
	type P1Value,
} from "./types.js";

function failure(code: P1ErrorCode): P1Result {
	return { ok: false, error: { code } };
}

/**
 * Parses one JSON text under the `rolebook/scalars-p1/v1` profile. Never throws for malformed
 * bytes or limits; every rejection is a typed error. Checks, first failure wins: input type,
 * limits, total bytes (before copying), UTF-8 of the whole copied input, then one forward pass in
 * document order. The returned value shares nothing with the caller's bytes or with other calls.
 *
 * A detached view passes the type check (its internal-slot length reads as 0), so it is only
 * discovered when the copy fails, after the limits and byte checks. Invalid limits with a detached
 * view are therefore `invalid_limits`; with valid limits a detached view is `input_type`.
 */
export function parseP1(bytes: Uint8Array, limits: P1Limits): P1Result {
	const length = inputLength(bytes);
	if (length === undefined) return failure("input_type");
	const budgets = readLimits(limits);
	if (budgets === undefined) return failure("invalid_limits");
	if (length > budgets.maxBytes) return failure("byte_limit");
	const copy = copyInput(bytes, length);
	if (copy === undefined) return failure("input_type");
	if (!isValidUtf8(copy)) return failure("invalid_utf8");
	const parsed = parseDocument(copy, budgets);
	return parsed.ok ? { ok: true, value: parsed.value } : failure(parsed.code);
}
