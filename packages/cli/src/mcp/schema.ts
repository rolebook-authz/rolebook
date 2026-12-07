/**
 * The JSON Schema subset the tool input schemas use. The schema published in tools/list is the
 * one enforced here, so a client and the server cannot disagree about what an argument may be.
 * Objects are closed: an argument the schema does not name (a tenant, an actor, a header) is an
 * error, not something silently dropped.
 */
export type Schema =
	| {
			readonly type: "object";
			readonly properties: Readonly<Record<string, Schema>>;
			readonly required?: readonly string[];
			readonly additionalProperties: false;
			readonly description?: string;
	  }
	| {
			readonly type: "string";
			readonly minLength?: number;
			readonly maxLength?: number;
			readonly pattern?: string;
			readonly enum?: readonly string[];
			readonly description?: string;
	  }
	| {
			readonly type: "integer";
			readonly minimum: number;
			readonly maximum: number;
			readonly description?: string;
	  }
	| { readonly type: "boolean"; readonly description?: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** The problems with `value`, as short paths and reasons. Empty when it matches. */
export function validate(schema: Schema, value: unknown, path = "arguments"): string[] {
	switch (schema.type) {
		case "object": {
			if (!isPlainObject(value)) return [`${path} must be an object`];
			const problems: string[] = [];
			for (const key of Object.keys(value)) {
				if (!Object.hasOwn(schema.properties, key)) problems.push(`${path}.${key} is not accepted`);
			}
			for (const key of schema.required ?? []) {
				if (!Object.hasOwn(value, key)) problems.push(`${path}.${key} is required`);
			}
			for (const [key, property] of Object.entries(schema.properties)) {
				if (Object.hasOwn(value, key))
					problems.push(...validate(property, value[key], `${path}.${key}`));
			}
			return problems;
		}
		case "string": {
			if (typeof value !== "string") return [`${path} must be a string`];
			if (schema.minLength !== undefined && value.length < schema.minLength) {
				return [`${path} must be at least ${schema.minLength} characters`];
			}
			if (schema.maxLength !== undefined && value.length > schema.maxLength) {
				return [`${path} must be at most ${schema.maxLength} characters`];
			}
			if (schema.enum !== undefined && !schema.enum.includes(value)) {
				return [`${path} must be one of ${schema.enum.join(", ")}`];
			}
			if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
				return [`${path} has the wrong format`];
			}
			return [];
		}
		case "integer":
			if (typeof value !== "number" || !Number.isInteger(value))
				return [`${path} must be an integer`];
			if (value < schema.minimum || value > schema.maximum) {
				return [`${path} must be from ${schema.minimum} to ${schema.maximum}`];
			}
			return [];
		case "boolean":
			return typeof value === "boolean" ? [] : [`${path} must be true or false`];
	}
}
