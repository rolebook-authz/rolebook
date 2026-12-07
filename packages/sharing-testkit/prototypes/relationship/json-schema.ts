/**
 * A deliberately small JSON Schema (2020-12) validator for the relationship corpus. It supports
 * only the keywords the corpus schema uses and refuses any other keyword, so the schema cannot
 * silently ask for a check this code does not make. Test-only research code.
 */

export type JsonSchema = boolean | { readonly [keyword: string]: unknown };

const SUPPORTED = new Set([
	"$schema",
	"$id",
	"$defs",
	"$ref",
	"title",
	"description",
	"type",
	"const",
	"enum",
	"properties",
	"required",
	"additionalProperties",
	"items",
	"minItems",
	"minLength",
	"pattern",
	"minimum",
	"oneOf",
]);

type JsonType = "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";

function typeOf(value: unknown): JsonType | "other" {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	if (typeof value === "string" || typeof value === "boolean") return typeof value as JsonType;
	if (typeof value === "object") return "object";
	return "other";
}

function matchesType(value: unknown, type: unknown): boolean {
	const actual = typeOf(value);
	const types = Array.isArray(type) ? type : [type];
	return types.some((entry) => entry === actual || (entry === "number" && actual === "integer"));
}

function equalJson(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

/** Every problem found, as `path: message`; an empty list means the value is valid. */
export function validateJsonSchema(root: JsonSchema, value: unknown): string[] {
	const defs = typeof root === "object" ? ((root.$defs ?? {}) as Record<string, JsonSchema>) : {};
	const resolveRef = (ref: string): JsonSchema => {
		const name = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref)?.[1];
		if (name === undefined || !Object.hasOwn(defs, name))
			throw new Error(`Unsupported or unknown schema reference ${ref}.`);
		return defs[name] as JsonSchema;
	};
	const visit = (schema: JsonSchema, current: unknown, path: string, errors: string[]): void => {
		if (schema === true) return;
		if (schema === false) return void errors.push(`${path}: is not allowed`);
		for (const keyword of Object.keys(schema))
			if (!SUPPORTED.has(keyword)) throw new Error(`Unsupported schema keyword ${keyword}.`);
		if (typeof schema.$ref === "string") visit(resolveRef(schema.$ref), current, path, errors);
		if (schema.type !== undefined && !matchesType(current, schema.type))
			return void errors.push(`${path}: must be ${JSON.stringify(schema.type)}`);
		if (Object.hasOwn(schema, "const") && !equalJson(schema.const, current))
			errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
		if (Array.isArray(schema.enum) && !schema.enum.some((entry) => equalJson(entry, current)))
			errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
		if (typeof current === "string") {
			if (typeof schema.minLength === "number" && current.length < schema.minLength)
				errors.push(`${path}: is too short`);
			if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(current))
				errors.push(`${path}: does not match ${schema.pattern}`);
		}
		if (
			typeof current === "number" &&
			typeof schema.minimum === "number" &&
			current < schema.minimum
		)
			errors.push(`${path}: must be at least ${schema.minimum}`);
		if (Array.isArray(current)) {
			if (typeof schema.minItems === "number" && current.length < schema.minItems)
				errors.push(`${path}: must have at least ${schema.minItems} items`);
			if (schema.items !== undefined)
				for (const [position, entry] of current.entries())
					visit(schema.items as JsonSchema, entry, `${path}/${position}`, errors);
		}
		if (typeOf(current) === "object") {
			const record = current as Record<string, unknown>;
			const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
			for (const key of (schema.required ?? []) as string[])
				if (!Object.hasOwn(record, key)) errors.push(`${path}: is missing ${key}`);
			for (const [key, entry] of Object.entries(record)) {
				if (Object.hasOwn(properties, key))
					visit(properties[key] as JsonSchema, entry, `${path}/${key}`, errors);
				else if (schema.additionalProperties !== undefined)
					visit(schema.additionalProperties as JsonSchema, entry, `${path}/${key}`, errors);
			}
		}
		if (Array.isArray(schema.oneOf)) {
			const passing = schema.oneOf.filter((option: JsonSchema) => {
				const optionErrors: string[] = [];
				visit(option, current, path, optionErrors);
				return optionErrors.length === 0;
			}).length;
			if (passing !== 1)
				errors.push(`${path}: must match exactly one alternative, matched ${passing}`);
		}
	};
	const errors: string[] = [];
	visit(root, value, "", errors);
	return errors;
}
