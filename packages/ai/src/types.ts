/* oxlint-disable typescript/no-explicit-any -- a binding accepts the input type of any tool */
import type { Authorizer, TrustedResource } from "@rolebook/core";
import type { Approvals, Guardrails } from "@rolebook/guardrails";
import type { RunUpdate } from "@rolebook/sharing/agent-runs";
import type { ToolInvocationStore } from "./invocations.js";
import type { ToolSession } from "./session.js";

type MaybePromise<T> = T | Promise<T>;

/** Which record fields may reach the caller and the model. */
export interface ToolOutputRule {
	/** The read permission checked for each field, such as `document:read`. */
	readonly permission: string;
	/** Every field the tool may return, as concrete leaves. Anything else is dropped. */
	readonly fields: readonly string[];
	/** Takes the record, or the records with `each`, out of the tool's raw result. */
	readonly from?: (output: unknown) => unknown;
	/**
	 * For a tool that returns a list: loads the trusted resource of one record. A record without a
	 * resource, or with no allowed field, is left out. It also receives redacted records, so read
	 * only fields that identify, and let every reader see them.
	 */
	readonly each?: (
		record: Readonly<Record<string, unknown>>,
		session: ToolSession,
	) => MaybePromise<TrustedResource | undefined>;
}

/** What every binding has. */
export interface ToolBindingBase<Input = any> {
	/**
	 * The permission the signed-in user needs, such as `document:edit`. An edit needs it for every
	 * changed field. A call needs it for the whole resource or, when it is also the output
	 * permission, for at least one output field.
	 */
	readonly permission: string;
	/** Loads the target from your database for `session.tenantId`. `undefined` refuses the call. */
	readonly resource: (
		input: Input,
		session: ToolSession,
	) => MaybePromise<TrustedResource | undefined>;
	/** Ask the signed-in user to confirm each call. Only the Vercel AI SDK has a prompt for it. */
	readonly confirm?: boolean;
	/** One line shown to an approver before the exact input or change. */
	readonly describe?: (input: Input) => string;
}

/** A tool whose own `execute` runs after the check. */
export interface ToolCallBinding<Input = any> extends ToolBindingBase<Input> {
	/** `"unrestricted"` returns the result unchanged: use it only for results with no record data. */
	readonly output: ToolOutputRule | "unrestricted";
	readonly edit?: never;
}

/**
 * A tool that Rolebook commits through the session's agent run. The tool has no `execute`.
 *
 * `permission` must be the exact permission that `defineSharing` maps the change's `action` to, such
 * as `document:edit` for an action declared as `rename: "document:edit"`. Guardrails and approvals
 * judge `permission`. The commit enforces the mapped permission on its own and runs no guardrails, so
 * a guardrail on the mapped permission misses the edit if the two differ.
 */
export interface ToolEditBinding<Input = any> extends ToolBindingBase<Input> {
	/**
	 * Builds the exact change, with the version it was read at. It must have no side effects: the
	 * check before a call and the call itself may each run it. Its result is saved, and not built
	 * again, once an approval prompt is shown or the commit begins. Set `action` in this code, never
	 * from the model's input.
	 */
	readonly edit: (
		input: Input,
		resource: TrustedResource,
		session: ToolSession,
	) => MaybePromise<RunUpdate>;
	readonly output?: never;
}

export type ToolBinding<Input = any> = ToolCallBinding<Input> | ToolEditBinding<Input>;

/** Identifies the call a session is loaded for. Neither value proves anything. */
export interface ToolCallRef {
	readonly toolName: string;
	readonly toolCallId?: string;
}

export interface ToolGuardOptions {
	readonly authorizer: Pick<Authorizer<any, any>, "bind">;
	/**
	 * The trusted session, or a function that loads it. Prefer a function: it runs for every step,
	 * so a later step sees revoked assignments. Never read it from messages or tool context.
	 */
	readonly session:
		| ToolSession<any>
		| ((call: ToolCallRef) => MaybePromise<ToolSession<any> | undefined>);
	readonly guardrails?: Guardrails | (() => Guardrails);
	/** The approval queue of one tenant. Without it, a call that needs an approval is refused. */
	readonly approvals?: (tenantId: string) => Approvals;
	/** Required when a binding has `edit`. */
	readonly invocations?: ToolInvocationStore;
	/** Receives the errors that results report only as a code. */
	readonly onInternalError?: (error: unknown) => void;
}

/** A frozen record that holds only allowed fields. */
export type RedactedRecord = Readonly<Record<string, unknown>>;
export type RedactedOutput = RedactedRecord | readonly RedactedRecord[] | null;

export interface ToolEditResult<Receipt = unknown> {
	/** `recovered`: recovery confirmed an earlier commit. Check current access separately. */
	readonly status: "committed" | "replayed" | "recovered";
	readonly receipt: Receipt;
}

/** What to tell the framework before a call runs. AI SDK 7 accepts it from `toolApproval`. */
export type ToolGuardApproval =
	| { readonly type: "not-applicable" }
	| { readonly type: "denied" | "user-approval"; readonly reason?: string };
