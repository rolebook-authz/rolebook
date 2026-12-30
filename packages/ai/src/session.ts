import { prepareAssignments, type BindInput, type ResourceRef, type Subject } from "@rolebook/core";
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

function invalid(): never {
	throw new ToolGuardError("INVALID_CONTEXT");
}

/**
 * Copy the plain data Core accepts for a subject, principals or context. Keep Core's per-root
 * bounds, and never turn a malformed binding into a valid one by dropping a hidden key or hole.
 */
function capture<T>(value: T, remainingDepth = 16, budget = { left: 1024 }): T {
	if (remainingDepth < 0 || --budget.left < 0) invalid();
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "string" ||
		(typeof value === "number" && Number.isFinite(value))
	)
		return value;
	if (typeof value !== "object") invalid();
	const child = (key: string) => {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
		return capture(descriptor.value as unknown, remainingDepth - 1, budget);
	};
	if (Array.isArray(value)) {
		const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (
			!Number.isSafeInteger(length) ||
			length < 0 ||
			length > 128 ||
			Reflect.ownKeys(value).length !== length + 1
		)
			invalid();
		return Object.freeze(Array.from({ length }, (_, index) => child(String(index)))) as T;
	}
	const proto = Object.getPrototypeOf(value);
	const keys = Reflect.ownKeys(value);
	if ((proto !== null && proto !== Object.prototype) || keys.length > 64) invalid();
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		if (typeof key !== "string") invalid();
		copy[key] = child(key);
	}
	return Object.freeze(copy) as T;
}

/**
 * Snapshot authenticated server facts for a tool call. Throws `INVALID_CONTEXT` for malformed
 * data or a run with no ID or with another user, tenant or audience. Never build one from tool
 * input, messages or another value a client or model can set.
 */
export function createToolSession<Receipt = unknown>(
	input: ToolSessionInput<Receipt>,
): ToolSession<Receipt> {
	try {
		const { tenantId, subject: given, principals, assignments: roles, context, run } = input;
		// The subject wraps its 16-segment fact tree in attributes.
		const subject = capture(given, 17);
		const assignments = prepareAssignments(roles);
		if (!text(tenantId) || !text(subject?.type) || !text(subject.id) || !assignments) invalid();
		let capturedRun: ToolSessionRun<Receipt> | undefined;
		if (run !== undefined) {
			// A run can expose its fields through getters. Keep the very same bound implementation
			// we verified, including its receiver, but copy the owner's identity.
			const { owner, audience, bound } = run;
			const ref = Object.freeze({ type: owner.type, id: owner.id });
			const verified = bound?.run;
			if (
				!verified ||
				!text(verified.runId) ||
				!text(audience) ||
				verified.tenantId !== tenantId ||
				verified.audience !== audience ||
				!sameRef(ref, subject)
			)
				invalid();
			capturedRun = Object.freeze({ owner: ref, audience, bound });
		}
		const created = Object.freeze({
			tenantId,
			subject,
			assignments,
			...(principals === undefined ? {} : { principals: capture(principals) }),
			...(context === undefined ? {} : { context: capture(context) }),
			...(capturedRun === undefined ? {} : { run: capturedRun }),
		});
		sessions.add(created);
		return created as unknown as ToolSession<Receipt>;
	} catch {
		return invalid();
	}
}

export function isToolSession(value: unknown): value is ToolSession<never> {
	return typeof value === "object" && value !== null && sessions.has(value);
}
