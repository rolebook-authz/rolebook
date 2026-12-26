import { P1_MAX_EXPONENT_DIGITS, P1_MAX_NUMBER_TOKEN_BYTES } from "./types.js";

/** Byte offsets of one lexically valid RFC 8259 number token. Each range is [start, end). */
export interface NumberToken {
	readonly start: number;
	readonly end: number;
	readonly negative: boolean;
	readonly intStart: number;
	readonly intEnd: number;
	readonly fracStart: number;
	readonly fracEnd: number;
	readonly expNegative: boolean;
	readonly expStart: number;
	readonly expEnd: number;
}

export type NumberOutcome = number | "number_limit" | "number_range" | "number_underflow";

const MINUS = 0x2d;
const PLUS = 0x2b;
const DOT = 0x2e;
const ZERO = 0x30;
const NINE = 0x39;
const LOWER_E = 0x65;
const UPPER_E = 0x45;

/** The 16 decimal digits of 2^53 - 1, the admitted magnitude bound. */
const BOUND_DIGITS = "9007199254740991";
/** The decimal exponent of the bound's leading digit. */
const BOUND_ADJUSTED_EXPONENT = 15;
/** Every integer of this many digits is below 2^53 - 1, so binary64 holds it exactly. */
const EXACT_INTEGER_DIGITS = 15;
/**
 * A nonzero value whose leading digit has decimal exponent below this is under 10^-324, which is
 * below 2^-1075 (about 2.47e-324), the midpoint between zero and the least subnormal; it rounds to
 * zero.
 */
const UNDERFLOW_ADJUSTED_EXPONENT = -324;
/** The exponent of the least subnormal ulp, 2^-1074. */
const MIN_ULP_EXPONENT = -1074;
const SIGNIFICAND_BITS = 52;
const TWO_52 = 1n << 52n;
const TWO_53 = 1n << 53n;
const SIGN_BIT = 1n << 63n;
const EXPONENT_BIAS_PLUS_52 = 1075;

function isDigit(byte: number | undefined): boolean {
	return byte !== undefined && byte >= ZERO && byte <= NINE;
}

/**
 * Scans the maximal RFC 8259 number at `start`:
 * `-? (0 | [1-9][0-9]*) (\.[0-9]+)? ([eE][+-]?[0-9]+)?`. Returns undefined when the bytes there do
 * not form one. The caller checks what follows the token.
 */
export function scanNumber(bytes: Uint8Array, start: number): NumberToken | undefined {
	let index = start;
	const negative = bytes[index] === MINUS;
	if (negative) index += 1;
	const intStart = index;
	const first = bytes[index];
	if (first === ZERO) index += 1;
	else if (isDigit(first)) while (isDigit(bytes[index])) index += 1;
	else return undefined;
	const intEnd = index;
	let fracStart = index;
	let fracEnd = index;
	if (bytes[index] === DOT) {
		index += 1;
		fracStart = index;
		while (isDigit(bytes[index])) index += 1;
		fracEnd = index;
		if (fracEnd === fracStart) return undefined;
	}
	let expNegative = false;
	let expStart = index;
	let expEnd = index;
	const marker = bytes[index];
	if (marker === LOWER_E || marker === UPPER_E) {
		index += 1;
		const sign = bytes[index];
		if (sign === PLUS) index += 1;
		else if (sign === MINUS) {
			expNegative = true;
			index += 1;
		}
		expStart = index;
		while (isDigit(bytes[index])) index += 1;
		expEnd = index;
		if (expEnd === expStart) return undefined;
	}
	return {
		start,
		end: index,
		negative,
		intStart,
		intEnd,
		fracStart,
		fracEnd,
		expNegative,
		expStart,
		expEnd,
	};
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
	let text = "";
	for (let index = start; index < end; index++) text += String.fromCharCode(bytes[index] as number);
	return text;
}

/**
 * Applies P1's numeric admission to a scanned token and converts an admitted value to binary64.
 * Checks, in order: token length, exponent digit count, zero mantissa, exact magnitude against
 * 2^53 - 1, guaranteed underflow, then exact conversion. A plain integer of at most 15 digits
 * passes every check after the first two, so it is accumulated directly. See the package README
 * for the proof.
 */
export function convertNumber(bytes: Uint8Array, token: NumberToken): NumberOutcome {
	if (token.end - token.start > P1_MAX_NUMBER_TOKEN_BYTES) return "number_limit";
	if (token.expEnd - token.expStart > P1_MAX_EXPONENT_DIGITS) return "number_limit";

	const integerDigits = token.intEnd - token.intStart;
	if (
		token.fracStart === token.fracEnd &&
		token.expStart === token.expEnd &&
		1 <= integerDigits &&
		integerDigits <= EXACT_INTEGER_DIGITS
	) {
		// Every intermediate is an integer of at most 999_999_999_999_999, so no step rounds.
		let value = 0;
		for (let index = token.intStart; index < token.intEnd; index++)
			value = value * 10 + ((bytes[index] as number) - ZERO);
		return token.negative ? -value : value;
	}

	const mantissa =
		ascii(bytes, token.intStart, token.intEnd) + ascii(bytes, token.fracStart, token.fracEnd);
	let first = 0;
	while (first < mantissa.length && mantissa.charCodeAt(first) === ZERO) first += 1;
	if (first === mantissa.length) return token.negative ? -0 : 0;
	let last = mantissa.length;
	while (mantissa.charCodeAt(last - 1) === ZERO) last -= 1;
	const significand = mantissa.slice(first, last);
	const trailingZeros = mantissa.length - last;

	let exponent = 0;
	for (let index = token.expStart; index < token.expEnd; index++)
		exponent = exponent * 10 + ((bytes[index] as number) - ZERO);
	if (token.expNegative) exponent = -exponent;

	// value = significand * 10^scale exactly; the leading digit has decimal exponent `adjusted`.
	const scale = exponent - (token.fracEnd - token.fracStart) + trailingZeros;
	const adjusted = scale + significand.length - 1;
	if (adjusted > BOUND_ADJUSTED_EXPONENT) return "number_range";
	if (adjusted === BOUND_ADJUSTED_EXPONENT) {
		const prefix = significand.slice(0, 16).padEnd(16, "0");
		if (prefix > BOUND_DIGITS) return "number_range";
		if (prefix === BOUND_DIGITS && significand.length > 16) return "number_range";
	}
	if (adjusted < UNDERFLOW_ADJUSTED_EXPONENT) return "number_underflow";
	return toBinary64(token.negative, BigInt(significand), scale);
}

function bitLength(value: bigint): number {
	return value.toString(2).length;
}

/**
 * Correctly rounded (ties-to-even, gradual underflow) binary64 nearest to
 * `(negative ? -1 : 1) * significand * 10^scale`, computed with exact integer arithmetic.
 * Preconditions from convertNumber: significand > 0, the value is at most 2^53 - 1, and
 * -579 <= scale <= 15.
 */
function toBinary64(negative: boolean, significand: bigint, scale: number): NumberOutcome {
	let numerator = significand;
	let denominator = 1n;
	if (scale >= 0) numerator *= 10n ** BigInt(scale);
	else denominator = 10n ** BigInt(-scale);

	// floor(log2(numerator / denominator)) is estimate or estimate - 1.
	const estimate = bitLength(numerator) - bitLength(denominator);
	const reachesEstimate =
		estimate >= 0
			? numerator >= denominator << BigInt(estimate)
			: numerator << BigInt(-estimate) >= denominator;
	const binaryExponent = reachesEstimate ? estimate : estimate - 1;

	// The exponent of one unit in the last place. Clamping at 2^-1074 is gradual underflow.
	let ulpExponent = binaryExponent - SIGNIFICAND_BITS;
	if (ulpExponent < MIN_ULP_EXPONENT) ulpExponent = MIN_ULP_EXPONENT;

	// The value is below 2^53, so ulpExponent <= 0 and the scaling is a left shift.
	const scaled = numerator << BigInt(-ulpExponent);
	let quotient = scaled / denominator;
	const twiceRemainder = (scaled - quotient * denominator) * 2n;
	if (twiceRemainder > denominator || (twiceRemainder === denominator && (quotient & 1n) === 1n))
		quotient += 1n;
	if (quotient === 0n) return "number_underflow";
	if (quotient === TWO_53) {
		quotient = TWO_52;
		ulpExponent += 1;
	}
	return encode(negative, quotient, ulpExponent);
}

/**
 * The binary64 `quotient * 2^ulpExponent`, built from its bit pattern rather than by host
 * arithmetic. A quotient below 2^52 occurs only at ulpExponent -1074 and is a subnormal.
 */
function encode(negative: boolean, quotient: bigint, ulpExponent: number): number {
	let bits =
		quotient < TWO_52
			? quotient
			: (BigInt(ulpExponent + EXPONENT_BIAS_PLUS_52) << 52n) | (quotient - TWO_52);
	if (negative) bits |= SIGN_BIT;
	const view = new DataView(new ArrayBuffer(8));
	view.setBigUint64(0, bits);
	return view.getFloat64(0);
}
