import { expect } from "bun:test";
import { createGovernanceRequestId, validAuditEventId } from "@rolebook/sharing";

type GovernanceActor = { readonly type: string; readonly id: string };

export function governanceRequestIds(
	tenantId: string,
	actor: GovernanceActor,
): (scope: string) => string {
	const minted = new Map<string, string>();
	return (scope) => {
		const existing = minted.get(scope);
		if (existing !== undefined) return existing;
		const requestId = createGovernanceRequestId({ tenantId, actor });
		minted.set(scope, requestId);
		return requestId;
	};
}

export function governanceExecutionKey(
	rows: ReadonlyArray<{ readonly execution_key?: unknown }>,
	requestId: string,
): string {
	const executionKey = rows[0]?.execution_key;
	if (typeof executionKey !== "string" || executionKey.length === 0) {
		throw new Error("missing execution key");
	}
	expect(executionKey).not.toBe(requestId);
	expect(executionKey).toMatch(/^govx\.[0-9a-f]{64}$/);
	expect(validAuditEventId(executionKey)).toBe(true);
	return executionKey;
}
