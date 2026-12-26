import {
	projectAllowedFields,
	type AuthorizationDecision,
	type BoundAuthorizer,
	type CheckRequest,
	type TrustedResource,
} from "@rolebook/core";
import { ToolGuardError } from "./errors.js";
import type { ToolSession } from "./session.js";
import type { RedactedOutput, RedactedRecord, ToolOutputRule } from "./types.js";

export type Check = (request: CheckRequest) => AuthorizationDecision;

function redact(check: Check, rule: ToolOutputRule, resource: TrustedResource, record: unknown) {
	const result = projectAllowedFields({ check } as BoundAuthorizer, {
		permission: rule.permission,
		resource,
		fields: rule.fields,
		record: record as object,
	});
	if (!result.valid) throw new Error(`The tool output could not be redacted: ${result.reason}`);
	return result;
}

/**
 * Keeps only allowed declared fields. `target` is loaded only for a single record. An already
 * redacted value passes through again, so replayed history is judged by today's access.
 */
export async function redactOutput(
	check: Check,
	rule: ToolOutputRule,
	session: ToolSession,
	output: unknown,
	target: () => Promise<TrustedResource>,
): Promise<RedactedOutput> {
	if (output === null || output === undefined) return null;
	if (!rule.each) return redact(check, rule, await target(), output).projected;
	if (!Array.isArray(output)) throw new Error("A tool output with `each` must be an array");
	const records: RedactedRecord[] = [];
	for (const record of output) {
		const resource = await rule.each(record, session);
		if (!resource) continue;
		const { allowed, projected } = redact(check, rule, resource, record);
		// Even an empty entry would show that the record exists.
		if (allowed.length > 0) records.push(projected);
	}
	return Object.freeze(records);
}

/**
 * For `output.from`: the `structuredContent` of an MCP tool result. The text content is dropped,
 * because it repeats the record without field checks. A failed MCP result throws.
 */
export function mcpStructuredContent(output: unknown): unknown {
	const result = output as { structuredContent?: unknown; isError?: unknown } | null | undefined;
	if (!result || result.isError || result.structuredContent === undefined)
		throw new ToolGuardError("TOOL_FAILED");
	return result.structuredContent;
}
