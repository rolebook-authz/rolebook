import type { BindInput, ResourceRef, Subject } from "@rolebook/core";
import type { BoundRun } from "@rolebook/sharing/agent-runs";
import { ToolGuardError } from "./errors.js";

/** A delegated agent run, with the owner and audience your server recorded when it started. */
export interface ToolSessionRun<Receipt = unknown> {
	/** The owner of the run, from the record `recordBinding` wrote or the run credential. */
	readonly owner: ResourceRef;
	/** The audience this service accepts runs for. */
	readonly audience: string;
	/** From `agentRuns.bind(credential)`. */
	readonly bound: BoundRun<Receipt>;
}

export interface ToolSessionInput<Receipt = unknown> {
	/** The tenant of the authenticated session. */
	readonly tenantId: string;
	/** The signed-in user the model acts for. */
	readonly subject: Subject;
	readonly principals?: readonly ResourceRef[];
	readonly assignments: BindInput["assignments"];
	readonly context?: Readonly<Record<string, unknown>>;
	/** Required by edit tools. */
	readonly run?: ToolSessionRun<Receipt>;
}

declare const session: unique symbol;
/** Who a tool call acts for. Only `createToolSession()` makes one. */
export interface ToolSession<Receipt = unknown> extends ToolSessionInput<Receipt> {
	readonly [session]: true;
}

const sessions = new WeakSet<object>();

export function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

export const text = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0;

/**
 * Marks authenticated server facts as the authority of a tool call. Throws `INVALID_CONTEXT` when
 * the run has no ID or belongs to another user, tenant or audience. Never build one from tool
 * input, messages or another value a client or model can set.
 */
export function createToolSession<Receipt = unknown>(
	input: ToolSessionInput<Receipt>,
): ToolSession<Receipt> {
	const { tenantId, subject, principals, assignments, context, run } =
		input ?? ({} as Partial<ToolSessionInput<Receipt>>);
	if (!text(tenantId) || !text(subject?.type) || !text(subject.id) || !Array.isArray(assignments))
		throw new ToolGuardError("INVALID_CONTEXT");
	if (run !== undefined) {
		const verified = run?.bound?.run;
		if (
			!verified ||
			!run.owner ||
			!text(verified.runId) ||
			!text(run.audience) ||
			verified.tenantId !== tenantId ||
			verified.audience !== run.audience ||
			!sameRef(run.owner, subject)
		)
			throw new ToolGuardError("INVALID_CONTEXT");
	}
	const created = Object.freeze({
		tenantId,
		subject,
		assignments,
		...(principals === undefined ? {} : { principals }),
		...(context === undefined ? {} : { context }),
		...(run === undefined ? {} : { run: Object.freeze({ ...run }) }),
	});
	sessions.add(created);
	return created as unknown as ToolSession<Receipt>;
}

export function isToolSession(value: unknown): value is ToolSession<never> {
	return typeof value === "object" && value !== null && sessions.has(value);
}
