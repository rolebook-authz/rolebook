const RFC3339 =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
	if (month === 2) {
		const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
		return leap ? 29 : 28;
	}
	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * A Date when `value` is RFC 3339 with real calendar components; otherwise undefined.
 *
 * The profile matches the Python, Go and Rust SDKs: an upper-case `T`, zero to three fractional
 * digits, and `Z` or a `+hh:mm`/`-hh:mm` offset. Month 01-12, a day that exists in that month
 * (leap years included), hour 00-23, minute and second 00-59 (no leap second), and offset hour
 * 00-23 and minute 00-59. An impossible date such as `2025-02-30` is rejected rather than rolled
 * over into the next month.
 */
export function parseRfc3339(value: string): Date | undefined {
	const match = RFC3339.exec(value);
	if (match === null) return undefined;
	// A "Z" offset leaves groups 7 and 8 undefined; Number(undefined) is NaN, and NaN > n is false.
	const part = (index: number): number => Number(match[index]);
	const month = part(2);
	const day = part(3);
	if (month < 1 || month > 12 || day < 1 || day > daysInMonth(part(1), month)) return undefined;
	if (part(4) > 23 || part(5) > 59 || part(6) > 59) return undefined;
	if (part(7) > 23 || part(8) > 59) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}
