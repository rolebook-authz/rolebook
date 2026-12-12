import { validKey } from "./codecs.js";
import { keyExpression, quote } from "./sql.js";
import { type ColumnCodec, ListError, type QueryColumn } from "./types.js";

// PostgreSQL's ISO output has no year zero. BC years use astronomical
// numbering for Gregorian leap days. Native parameter input checks range.
function temporal(text: string, timestamp: boolean, literal: boolean) {
	if (text === "infinity" || text === "-infinity") return true;
	const parts =
		/^([0-9]{4,7})-(\d\d)-(\d\d)(?:([ T])(\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(\+00|Z))?( BC)?$/.exec(
			text,
		);
	if (!parts) return false;
	const [, year, month, day, sep, hour, minute, second, fraction, zone, bc] = parts;
	if (
		!year ||
		Number(year) === 0 ||
		(year.length > 4 && year.startsWith("0")) ||
		!!sep !== timestamp
	)
		return false;
	if (sep === "T") {
		if (!literal || year.length !== 4 || zone !== "Z" || bc) return false;
	} else if (sep && (zone !== "+00" || fraction?.endsWith("0"))) return false;
	if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
	const y = bc ? 1 - Number(year) : Number(year);
	// A cursor must be valid backend output before it reaches any typed
	// parameter. Literal inputs still use PostgreSQL's native range check.
	if (
		!literal &&
		(y < -4713 ||
			(y === -4713 && text.slice(5, 10) < "11-24") ||
			y > (timestamp ? 294276 : 5874897))
	)
		return false;
	const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
	const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return Number(day) > 0 && Number(day) <= (days[Number(month)] ?? 0);
}

export function scalar(codec: ColumnCodec, value: unknown, major: number, literal: boolean) {
	if (codec === "boolean") return typeof value === "boolean";
	if (typeof value !== "string") return false;
	switch (codec) {
		case "int4":
		case "int8":
		case "uuid":
			return validKey(codec, value);
		case "text":
		case "enum":
			return (!literal || value.length <= 512) && !value.includes("\0") && value.isWellFormed();
		case "numeric": {
			if (value === "NaN") return true;
			if (value === "Infinity" || value === "-Infinity") return major >= 14;
			if (value.length > 147457) return false;
			const m = /^-?(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
			return !!m && (m[1]?.length ?? 0) <= 131072 && (m[2]?.length ?? 0) <= 16383;
		}
		case "date":
		case "timestamptz":
			return temporal(value, codec === "timestamptz", literal);
		default:
			return false;
	}
}

export function validLiteral(codec: ColumnCodec, value: unknown, major: number) {
	return scalar(codec, value, major, true);
}

// Only use base expressions in predicates. Project labels through enum_out,
// never an application cast. A bind is typed directly, even on empty input.
export function expression(sql: string, codec: ColumnCodec, enumType?: string): string {
	switch (codec) {
		case "enum":
			return keyExpression(enumType ? `pg_catalog.enum_out(${sql}::${enumType})` : sql, "text");
		case "boolean":
			return `(${sql}::pg_catalog.bool)`;
		case "numeric":
		case "date":
		case "timestamptz":
		case "jsonb":
			return `(${sql}::pg_catalog.${codec})`;
		default:
			return keyExpression(sql, codec);
	}
}

export function projection(column: QueryColumn, index: number, enumType?: string, prefix = "") {
	const base = expression(prefix + quote(column.name), column.codec, enumType);
	const wire =
		column.codec === "boolean"
			? `CASE ${base} WHEN true THEN 'true' WHEN false THEN 'false' END`
			: `${base}::pg_catalog.text`;
	return `${wire} AS "c${index}"`;
}

function frozenJson(text: string): unknown {
	const value: unknown = JSON.parse(text);
	const stack = [value];
	while (stack.length) {
		const node = stack.pop();
		if (node && typeof node === "object") {
			Object.freeze(node);
			for (const item of Object.values(node)) stack.push(item);
		}
	}
	return value;
}

export function decodeScalar(codec: ColumnCodec, raw: unknown, major: number): unknown {
	if (raw === null) return null;
	if (typeof raw === "string") {
		if (codec === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
		if (codec === "jsonb") {
			try {
				return frozenJson(raw);
			} catch {
				throw new ListError("TRANSACTION_FAILED");
			}
		}
		if (scalar(codec, raw, major, false)) return raw;
	}
	throw new ListError("TRANSACTION_FAILED");
}

export function validLength(name: string, id: boolean, prefix = "") {
	return validText(expression(prefix + quote(name), "text"), id);
}
export function validText(x: string, id: boolean) {
	const limit = id ? 128 : 512;
	// One PostgreSQL character may occupy two Core UTF-16 code units.
	return String.raw`CASE WHEN ${x} IS NULL THEN ${id ? "FALSE" : "TRUE"} WHEN octet_length(${x})>${4 * limit} THEN false ELSE char_length(regexp_replace(${x}, U&'[\+010000-\+10FFFF]', 'xx','g')) BETWEEN ${id ? 1 : 0} AND ${limit} END`;
}
