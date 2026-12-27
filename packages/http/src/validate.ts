import type { SharingOperation } from "./operations.js";
import { parseRfc3339 } from "./rfc3339.js";
import { SCHEMAS } from "./schemas.js";
import { copyWireData } from "./serialize.js";
import { isWellFormed } from "./unicode.js";

export type SharingSchemaName = keyof typeof SCHEMAS;

/** The request schema of each operation, as named in the OpenAPI document. */
export const REQUEST_SCHEMA_NAMES = Object.freeze({
	"sharing.delegated.check": "DelegatedCheckRequest",
	"sharing.delegated.issueRoot": "DelegatedIssueRootRequest",
	"sharing.delegated.issueChild": "DelegatedIssueChildRequest",
	"sharing.delegated.narrow": "DelegatedNarrowRequest",
	"sharing.delegated.revoke": "DelegatedRevokeRequest",
	"sharing.delegated.listGrants": "DelegatedListGrantsRequest",
	"sharing.delegated.resolveOutcome": "DelegatedResolveOutcomeRequest",

	"sharing.authorize": "AuthorizeRequest",
	"sharing.permissions": "ResourceRequest",
	"sharing.describeInheritedAccess": "ResourceRequest",
	"sharing.describeAccess": "ResourceRequest",
	"sharing.describeAccessDetails": "ResourceRequest",
	"sharing.listAccessible": "ListAccessibleRequest",
	"sharing.auditHistory": "AuditHistoryRequest",
	"sharing.execute": "ExecuteRequest",
	"sharing.executeIfUnchanged": "ExecuteIfUnchangedRequest",
	"sharing.explain": "ExplainRequest",
} as const satisfies Record<SharingOperation, SharingSchemaName>);

/** The HTTP 200 result schema of each operation, as named in the OpenAPI document. */
export const RESULT_SCHEMA_NAMES = Object.freeze({
	"sharing.delegated.check": "DelegatedCheckResult",
	"sharing.delegated.issueRoot": "GrantWriteResult",
	"sharing.delegated.issueChild": "GrantWriteResult",
	"sharing.delegated.narrow": "GrantWriteResult",
	"sharing.delegated.revoke": "GrantWriteResult",
	"sharing.delegated.listGrants": "GrantListResult",
	"sharing.delegated.resolveOutcome": "AttemptResult",

	"sharing.authorize": "AuthorizeResult",
	"sharing.permissions": "PermissionsResult",
	"sharing.describeInheritedAccess": "DescribeInheritedAccessResult",
	"sharing.describeAccess": "DescribeAccessResult",
	"sharing.describeAccessDetails": "DescribeAccessDetailsResult",
	"sharing.listAccessible": "ListAccessibleResult",
	"sharing.auditHistory": "AuditHistoryResult",
	"sharing.execute": "ExecuteResult",
	"sharing.executeIfUnchanged": "ExecuteResult",
	"sharing.explain": "ExplainResult",
} as const satisfies Record<SharingOperation, SharingSchemaName>);

const REF_PREFIX = "#/components/schemas/";
const MAX_DEPTH = 64;

type Schema = Readonly<Record<string, unknown>>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function inRange(schema: Schema, length: number, low: string, high: string): boolean {
	const min = schema[low];
	const max = schema[high];
	return (typeof min !== "number" || length >= min) && (typeof max !== "number" || length <= max);
}

function matchesObject(schema: Schema, value: unknown): boolean {
	if (
		!isPlainObject(value) ||
		!inRange(schema, Object.keys(value).length, "minProperties", "maxProperties")
	)
		return false;
	const required = (schema.required ?? []) as readonly string[];
	for (const key of required) if (!Object.hasOwn(value, key)) return false;
	const properties = (schema.properties ?? {}) as Readonly<Record<string, Schema>>;
	const extra = schema.additionalProperties;
	for (const [key, child] of Object.entries(value)) {
		if (Object.hasOwn(properties, key)) {
			if (!matches(properties[key] as Schema, child)) return false;
		} else if (extra === false) {
			return false;
		} else if (isPlainObject(extra) && !matches(extra, child)) {
			return false;
		}
	}
	return true;
}

function matches(schema: Schema, value: unknown): boolean {
	if (Object.keys(schema).length === 0) {
		try {
			copyWireData(value);
			return true;
		} catch {
			return false;
		}
	}
	if (typeof schema.$ref === "string") {
		const name = schema.$ref.slice(REF_PREFIX.length);
		if (!schema.$ref.startsWith(REF_PREFIX) || !Object.hasOwn(SCHEMAS, name)) return false;
		return matches(SCHEMAS[name as SharingSchemaName], value);
	}
	if (Array.isArray(schema.oneOf)) {
		return schema.oneOf.filter((option: Schema) => matches(option, value)).length === 1;
	}
	if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
	if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
	switch (schema.type) {
		case "object":
			return matchesObject(schema, value);
		case "array": {
			if (!Array.isArray(value) || !inRange(schema, value.length, "minItems", "maxItems"))
				return false;
			const items = schema.items as Schema;
			return value.every((item) => matches(items, item));
		}
		case "string":
			return (
				typeof value === "string" &&
				isWellFormed(value) &&
				inRange(schema, value.length, "minLength", "maxLength") &&
				(schema.format !== "date-time" || parseRfc3339(value) !== undefined)
			);
		case "integer":
			return Number.isInteger(value) && inRange(schema, value as number, "minimum", "maximum");
		case "boolean":
			return typeof value === "boolean";
	}
	// Every remaining schema in the contract is { type: "null" }; anything else fails closed.
	return schema.type === "null" && value === null;
}

/**
 * True when `value` (already parsed JSON) matches the named schema of the wire contract. Strict in
 * the same way as the Python, Go and Rust SDKs: wrong types, missing required fields, values out of
 * range, impossible dates, unpaired surrogates and keys the schema does not declare all fail.
 * String lengths are UTF-16 code units, as on the server.
 */
export function matchesSchema(name: SharingSchemaName, value: unknown): boolean {
	return matches(SCHEMAS[name], value);
}

/** True when `value` is a valid HTTP 200 result for `operation`. */
export function isValidResult(operation: SharingOperation, value: unknown): boolean {
	return matchesSchema(RESULT_SCHEMA_NAMES[operation], value);
}

function skipWhitespace(text: string, index: number): number {
	let position = index;
	while (/[ \t\n\r]/.test(text.charAt(position))) position += 1;
	return position;
}

/**
 * Scan JSON text that already parsed, and reject duplicate object keys or nesting deeper than 64.
 * `JSON.parse` keeps the last duplicate, so `{"allowed":false,"allowed":true}` would otherwise read
 * as an allow.
 */
function isStrictJson(text: string): boolean {
	const stack: (Set<string> | undefined)[] = [];
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (char === '"') {
			let end = index + 1;
			let escaped = false;
			while (text[end] !== '"') {
				if (text[end] === "\\") {
					escaped = true;
					end += 2;
				} else {
					end += 1;
				}
			}
			const keys = stack[stack.length - 1];
			if (keys !== undefined && text[skipWhitespace(text, end + 1)] === ":") {
				// Keys are compared decoded, so "a" and "\u0061" are duplicates. Only an escape needs decoding.
				const key = escaped
					? (JSON.parse(text.slice(index, end + 1)) as string)
					: text.slice(index + 1, end);
				if (keys.has(key)) return false;
				keys.add(key);
			}
			index = end + 1;
			continue;
		}
		if (char === "{" || char === "[") {
			stack.push(char === "{" ? new Set() : undefined);
			if (stack.length > MAX_DEPTH) return false;
		} else if (char === "}" || char === "]") {
			stack.pop();
		}
		index += 1;
	}
	return true;
}

/**
 * Parse a response body as JSON with the native SDKs' rules: valid JSON, no duplicate object keys,
 * nesting of at most 64 levels. Returns `{ ok: false }` instead of throwing.
 */
export function parseStrictJson(
	text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false };
	}
	return isStrictJson(text) ? { ok: true, value } : { ok: false };
}
