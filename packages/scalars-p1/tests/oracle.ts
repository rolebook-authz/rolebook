/**
 * An independent exact-rational oracle for P1 numbers. It shares no code with src/number.ts and
 * uses a different method: instead of computing a rounded result, it checks a proposed binary64
 * against the exact rounding interval around it (the two midpoints to its neighbours, inclusive
 * only when the significand is even). It never consults the host's float parser.
 */

export interface Rational {
	readonly negative: boolean;
	/** Magnitude numerator, >= 0. */
	readonly numerator: bigint;
	/** Magnitude denominator, > 0. */
	readonly denominator: bigint;
}

const TOKEN = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;
/** Exponents beyond this make 10^|e| needlessly large for a test oracle. */
const MAX_ORACLE_EXPONENT = 20_000;
const SCALE = 1077n;
const BOUND = (1n << 53n) - 1n;

/** The exact value of an RFC 8259 number token. Throws for other text or huge exponents. */
export function tokenToRational(token: string): Rational {
	const match = TOKEN.exec(token);
	if (match === null) throw new Error(`not a JSON number: ${token}`);
	const integer = match[2] as string;
	const fraction = match[3] ?? "";
	const negative = match[1] === "-";
	const digits = BigInt(integer + fraction);
	// A zero mantissa is exactly (signed) zero whatever the exponent; never expand 10^exponent.
	if (digits === 0n) return { negative, numerator: 0n, denominator: 1n };
	const exponent = Number.parseInt(match[4] ?? "0", 10);
	if (Math.abs(exponent) > MAX_ORACLE_EXPONENT) throw new Error(`exponent too large: ${token}`);
	const scale = exponent - fraction.length;
	return scale >= 0
		? { negative, numerator: digits * 10n ** BigInt(scale), denominator: 1n }
		: { negative, numerator: digits, denominator: 10n ** BigInt(-scale) };
}

/** Whether the token can be checked by this oracle (zero mantissa, or bounded exponent). */
export function oracleCanCheck(token: string): boolean {
	const match = TOKEN.exec(token);
	if (match === null) return false;
	if (/^0*$/.test((match[2] as string) + (match[3] ?? ""))) return true;
	return Math.abs(Number.parseInt(match[4] ?? "0", 10)) <= MAX_ORACLE_EXPONENT;
}

/** |value| > 2^53 - 1. */
export function exceedsBound(token: string): boolean {
	const value = tokenToRational(token);
	return value.numerator > BOUND * value.denominator;
}

/** A nonzero value whose correctly rounded binary64 is zero: |value| <= 2^-1075. */
export function roundsToZero(token: string): boolean {
	const value = tokenToRational(token);
	return value.numerator > 0n && value.numerator << 1075n <= value.denominator;
}

/**
 * Whether `bits` is the round-to-nearest, ties-to-even binary64 of the token's exact value, for a
 * nonzero, finite result. Zero results are never correct here because P1 rejects them.
 */
export function isCorrectlyRounded(token: string, bits: bigint): boolean {
	const value = tokenToRational(token);
	if (value.numerator === 0n) return false;
	if (bits >> 63n === 1n ? !value.negative : value.negative) return false;
	const field = (bits >> 52n) & 0x7ffn;
	const fraction = bits & ((1n << 52n) - 1n);
	if (field === 0x7ffn || (field === 0n && fraction === 0n)) return false;
	const significand = field === 0n ? fraction : fraction + (1n << 52n);
	const exponent = field === 0n ? -1074n : field - 1075n;
	// Everything below is scaled by 2^SCALE so the quarter-ulp at 2^-1074 is an integer.
	const ulp = 1n << (exponent + SCALE);
	const candidate = significand * ulp;
	// Below a power of two (other than the least normal) the lower neighbour is half an ulp away.
	const lowerGap = fraction === 0n && field > 1n ? ulp / 2n : ulp;
	const twiceLow = 2n * candidate - lowerGap;
	const twiceHigh = 2n * candidate + ulp;
	const twiceValue = (2n * value.numerator) << SCALE;
	const low = twiceLow * value.denominator;
	const high = twiceHigh * value.denominator;
	const even = (significand & 1n) === 0n;
	return even ? twiceValue >= low && twiceValue <= high : twiceValue > low && twiceValue < high;
}
