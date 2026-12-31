import {
	canonicalValueJson,
	type AuthorizationDecision,
	type BoundAuthorizer,
	type ResourceRef,
	type TrustedResource,
} from "@rolebook/core";
import type { ApprovalGrant, GuardedDecision } from "@rolebook/guardrails";
import type { RunUpdate } from "@rolebook/sharing/agent-runs";
import { ToolGuardError, type ToolGuardErrorCode } from "./errors.js";
import type { ToolInvocation, ToolInvocationKey } from "./invocations.js";
import { redactOutput, type Check } from "./project.js";
import type { ToolRegistration } from "./registration.js";
import { isToolSession, sameRef, text, type ToolSession } from "./session.js";
import type {
	RedactedOutput,
	ToolBinding,
	ToolCallBinding,
	ToolEditBinding,
	ToolEditResult,
	ToolGuardApproval,
	ToolGuardOptions,
} from "./types.js";

/** One tool call as the framework reports it. Only its identity is used, never its context. */
export interface Call {
	readonly toolName: string;
	/** Stable for one intended call, also when it is repeated. Edits and approvals need one. */
	readonly toolCallId?: string;
	/**
	 * The history in the message format of the Vercel AI SDK, where a yes to an approval prompt
	 * confirms this call. Leave it out for every other framework.
	 */
	readonly messages?: unknown;
	readonly abortSignal?: AbortSignal;
}

/** Runs the tool's own function, and says whether that tool itself asks for confirmation. */
export interface Target {
	readonly execute?: (input: unknown) => unknown;
	readonly needsApproval?: (input: unknown) => boolean | PromiseLike<boolean>;
}

type Outcome = "allowed" | "REFUSED" | "APPROVAL_REQUIRED";

interface Judgement {
	readonly outcome: Outcome;
	readonly resource?: TrustedResource;
	readonly bound: BoundAuthorizer;
	/** The approvals that were given for exactly this call. */
	readonly grants: readonly ApprovalGrant[];
	/** Present when a guardrail holds the call for an approval. */
	readonly held?: GuardedDecision;
	/** The text that ties an approval request to this exact call. */
	readonly reason?: string;
	readonly update?: RunUpdate;
}

const fail = (code: ToolGuardErrorCode): never => {
	throw new ToolGuardError(code);
};

/** Capture the framework's fields once, including getters on a class. An empty ID identifies nothing. */
function identified({ toolName, toolCallId, messages, abortSignal }: Call): Call {
	return {
		toolName,
		...(text(toolCallId) ? { toolCallId } : {}),
		...(messages === undefined ? {} : { messages }),
		...(abortSignal === undefined ? {} : { abortSignal }),
	};
}

async function sha256(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return `sha256:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** A private JSON copy, so nothing can change the input between a check and its use. */
function captureInput(input: unknown): { readonly json: string; copy(): unknown } {
	let json: string;
	try {
		json = canonicalValueJson(input);
	} catch {
		return fail("INVALID_INPUT");
	}
	return { json, copy: () => JSON.parse(json) };
}
type Captured = ReturnType<typeof captureInput>;

interface Part {
	readonly type?: unknown;
	readonly toolCallId?: unknown;
	readonly toolName?: unknown;
	readonly input?: unknown;
	readonly approvalId?: unknown;
	readonly approved?: unknown;
	readonly isAutomatic?: unknown;
}
interface Message {
	readonly role?: unknown;
	readonly content?: unknown;
}

/** Whether the message history answers an approval prompt of this exact call, and only with yes. */
function confirmedInHistory(call: Call, input: Captured): boolean {
	if (!Array.isArray(call.messages) || call.toolCallId === undefined) return false;
	const parts = call.messages.flatMap((message: Message | null) =>
		Array.isArray(message?.content)
			? (message.content as (Part | null)[]).map((part) => ({ role: message.role, part }))
			: [],
	);
	const asked = new Set<unknown>();
	const answers: Part[] = [];
	let named = false;
	for (const { role, part } of parts) {
		if (role === "tool" && part?.type === "tool-approval-response") answers.push(part);
		if (role !== "assistant" || part?.toolCallId !== call.toolCallId) continue;
		if (part.type === "tool-call") {
			if (part.toolName !== call.toolName || captureInput(part.input).json !== input.json)
				return false;
			named = true;
		} else if (
			// The SDK marks a request that it answered itself, without asking the user.
			part.type === "tool-approval-request" &&
			part.isAutomatic !== true &&
			text(part.approvalId)
		)
			asked.add(part.approvalId);
	}
	const relevant = answers.filter((part) => asked.has(part.approvalId));
	return named && relevant.length > 0 && relevant.every((part) => part.approved === true);
}

type LoadMatching = (
	subject: ResourceRef,
	permission: string,
	resource: ResourceRef,
	reason: string,
) => Promise<readonly ApprovalGrant[]>;

const MATCHING_GRANTS = Symbol.for("@rolebook/guardrails/matching-grants.v1");

/**
 * The single-read lookup that `createApprovals()` registered for exactly this queue object. A
 * wrapped, copied or custom queue has none, and neither does one of an older guardrails version.
 */
function registeredLoad(queue: object): LoadMatching | undefined {
	const table = (globalThis as { [MATCHING_GRANTS]?: unknown })[MATCHING_GRANTS];
	if (!(table instanceof WeakMap)) return undefined;
	const entry: unknown = table.get(queue);
	if (entry === null || typeof entry !== "object") return undefined;
	const { version, load } = entry as { readonly version?: unknown; readonly load?: unknown };
	return version === 1 && typeof load === "function" ? (load as LoadMatching) : undefined;
}

/** The operations of one set of guarded tools. */
export interface Engine {
	/** The bindings that every operation uses. Read them here, never from the caller's options. */
	readonly bindings: ToolRegistration;
	/**
	 * What to tell the framework before it runs a call. Never rejects. It can save an edit and open
	 * approval requests, but it never lets a call run: `execute` checks the call again.
	 */
	approval(call: Call, input: unknown, target: Target): Promise<ToolGuardApproval>;
	/**
	 * Decides a call before it runs, for a framework without an approval prompt. It saves nothing
	 * and opens no request. It resolves for an edit that was attempted before, also without current
	 * access. So it is never a permission to run a tool, or to commit or settle an edit, yourself.
	 */
	check(call: Call, input: unknown): Promise<void>;
	/**
	 * The only operation that authorizes and runs a call, and that commits or settles an edit. It
	 * rejects only with `ToolGuardError`.
	 */
	execute(call: Call, input: unknown, target: Target): Promise<unknown>;
	/** Redacts an earlier result again, with current access. */
	redactForModel(call: Call, input: unknown, output: unknown): Promise<RedactedOutput>;
	/** Passes an error to `onInternalError`. Never throws, whatever that function does. */
	report(error: unknown): void;
}

/** Unchecked. `createToolEngine()` is the only way for another package to get an engine. */
export function createEngine(options: ToolGuardOptions, bindings: ToolRegistration): Engine {
	const { authorizer, approvals, invocations, guardrails, onInternalError } = options;
	const load = options.session;

	const report = (error: unknown) => {
		try {
			// Observed but not awaited, so a rejected reporter cannot end the process.
			void Promise.resolve(onInternalError?.(error)).catch(() => {});
		} catch {
			// A failing reporter must not change an outcome.
		}
	};
	/** Lets guard errors through and replaces every other error, which may quote record data. */
	const shield = async <T>(code: ToolGuardErrorCode, work: () => T | Promise<T>): Promise<T> => {
		try {
			return await work();
		} catch (error) {
			if (error instanceof ToolGuardError) throw error;
			report(error);
			return fail(code);
		}
	};
	const bindingOf = (toolName: string): ToolBinding => bindings[toolName] ?? fail("REFUSED");

	const loadSession = async ({ toolName, toolCallId }: Call): Promise<ToolSession> => {
		const session =
			typeof load === "function"
				? await load({ toolName, ...(toolCallId === undefined ? {} : { toolCallId }) })
				: load;
		return isToolSession(session) ? session : fail("INVALID_CONTEXT");
	};
	const bindSession = (session: ToolSession): BoundAuthorizer =>
		authorizer.bind({
			subject: session.subject,
			assignments: session.assignments,
			...(session.principals === undefined ? {} : { principals: session.principals }),
			...(session.context === undefined ? {} : { context: session.context }),
		});
	const isAllowed = (decision: AuthorizationDecision) =>
		decision.allowed === true && decision.code === "ALLOWED";
	const guard = (
		session: ToolSession,
		resource: TrustedResource,
		decision: AuthorizationDecision,
		grants: readonly ApprovalGrant[],
	): GuardedDecision | undefined => {
		if (guardrails === undefined) return undefined;
		// Configured guardrails that are missing here throw, so the call fails closed.
		const active = typeof guardrails === "function" ? guardrails() : guardrails;
		return active.decide({
			decision,
			subject: session.subject,
			resource,
			grants,
			...(session.principals === undefined ? {} : { principals: session.principals }),
			...(session.context === undefined ? {} : { context: session.context }),
		});
	};

	/** The subject's approvals that were given for exactly this call, and no other. */
	const matchingGrants = async (
		session: ToolSession,
		permission: string,
		target: ResourceRef,
		reason: string,
	): Promise<readonly ApprovalGrant[]> => {
		if (!approvals) return [];
		const queue = approvals(session.tenantId);
		const subject = { type: session.subject.type, id: session.subject.id };
		const loadMatching = registeredLoad(queue);
		if (loadMatching) return await loadMatching(subject, permission, target, reason);
		const matching: ApprovalGrant[] = [];
		for (const grant of await queue.grantsFor(subject)) {
			if (grant.permission !== permission || !sameRef(grant.resource, target)) continue;
			if ((await queue.get(grant.requestId))?.reason === reason) matching.push(grant);
		}
		return matching;
	};

	/** Ties the tool, its input, the user, the run and the change of one call together. */
	const digestOf = (session: ToolSession, call: Call, input: Captured, update?: RunUpdate) =>
		sha256(
			canonicalValueJson({
				tool: call.toolName,
				toolCallId: call.toolCallId ?? null,
				tenantId: session.tenantId,
				subject: { type: session.subject.type, id: session.subject.id },
				runId: session.run?.bound.run.runId ?? null,
				input: input.copy(),
				update: update ?? null,
			}),
		);

	/** Decides one call from current facts. `saved` is the change an earlier step pinned. */
	const judge = async (
		binding: ToolBinding,
		session: ToolSession,
		call: Call,
		input: Captured,
		saved?: RunUpdate,
	): Promise<Judgement> => {
		const { permission } = binding;
		const bound = bindSession(session);
		const resource = await binding.resource(input.copy(), session);
		if (!resource) return { outcome: "REFUSED", bound, grants: [] };
		let update = saved;
		let decision: AuthorizationDecision | undefined;
		const holds = (field?: string) => {
			decision = bound.check({ permission, resource, ...(field === undefined ? {} : { field }) });
			return isAllowed(decision);
		};
		let held: boolean;
		if (binding.edit) {
			// Copied, so the saved, approved and committed change are the same value.
			update ??= JSON.parse(
				canonicalValueJson(await binding.edit(input.copy(), resource, session)),
			) as RunUpdate;
			const fields = Object.keys(update.patch);
			held =
				sameRef(update.resource, resource.ref) &&
				fields.length > 0 &&
				fields.every((field) => holds(field));
		} else {
			const rule = binding.output;
			// A deny on one field also denies a check of the whole resource. A read needs only one
			// field that it may return, because the result is checked field by field.
			held =
				holds() ||
				(rule !== "unrestricted" &&
					rule.permission === permission &&
					rule.fields.some((field) => holds(field)));
		}
		if (!held) return { outcome: "REFUSED", bound, resource, grants: [] };
		let grants: readonly ApprovalGrant[] = [];
		let guarded = guard(session, resource, decision as AuthorizationDecision, grants);
		const judged = { bound, resource, grants, ...(update === undefined ? {} : { update }) };
		if (guarded?.code !== "APPROVAL_REQUIRED")
			return { ...judged, outcome: !guarded || guarded.allowed ? "allowed" : "REFUSED" };
		// Without a queue no approval can exist, so asking the guardrails again could only lose the hold.
		if (!approvals) return { ...judged, outcome: "APPROVAL_REQUIRED", held: guarded };
		// One line only: a line break in the input could fake the lines that follow it.
		const line = (binding.describe?.(input.copy()) ?? call.toolName).replace(
			/[\r\n\v\f\u0085\u2028\u2029]+/g,
			" ",
		);
		// JSON may hold these three unescaped. Escaped, it is still the same value.
		const shown = canonicalValueJson(update ?? input.copy()).replace(
			/[\u0085\u2028\u2029]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
		const reason = `${line}\n${shown}\n${await digestOf(session, call, input, update)}`;
		// An approval belongs to one call, so a call without a stable ID can never have one.
		if (call.toolCallId !== undefined) {
			grants = await matchingGrants(session, permission, resource.ref, reason);
			guarded = guard(session, resource, decision as AuthorizationDecision, grants);
		}
		if (guarded?.allowed) return { ...judged, grants, outcome: "allowed" };
		if (guarded?.code !== "APPROVAL_REQUIRED") return { ...judged, outcome: "REFUSED" };
		return { ...judged, outcome: "APPROVAL_REQUIRED", held: guarded, reason };
	};

	/**
	 * Checks one field of a result. A guardrail that holds or blocks the read hides the field,
	 * unless the approval of this call is still live and covers the record.
	 */
	const fieldCheck =
		(session: ToolSession, judged: Judgement): Check =>
		(request) => {
			const decision = judged.bound.check(request);
			if (!isAllowed(decision)) return decision;
			const resource = request.resource as TrustedResource;
			const guarded = guard(session, resource, decision, judged.grants);
			return !guarded || guarded.allowed
				? decision
				: { ...decision, allowed: false, code: "EXPLICIT_DENY" };
		};
	const redact = (
		binding: ToolCallBinding,
		session: ToolSession,
		judged: Judgement,
		output: unknown,
	): Promise<unknown> =>
		binding.output === "unrestricted"
			? Promise.resolve(output)
			: redactOutput(
					fieldCheck(session, judged),
					binding.output,
					session,
					output,
					async () => judged.resource as TrustedResource,
				);

	const keyOf = (session: ToolSession, call: Call): ToolInvocationKey => ({
		tenantId: session.tenantId,
		// `createToolSession()` verified that the run has an ID.
		runId: session.run?.bound.run.runId ?? fail("INVALID_CONTEXT"),
		toolCallId: call.toolCallId ?? fail("INVALID_CONTEXT"),
	});
	const store = () => invocations as NonNullable<typeof invocations>;
	/** The saved invocation of a call, only if it was saved for this same call. */
	const loadInvocation = async (
		key: ToolInvocationKey,
		session: ToolSession,
		call: Call,
		input: Captured,
	): Promise<ToolInvocation | undefined> => {
		const stored = await store().load(key);
		if (stored && stored.digest !== (await digestOf(session, call, input, stored.update)))
			return fail("APPROVAL_MISMATCH");
		return stored;
	};
	const reserve = async (
		key: ToolInvocationKey,
		session: ToolSession,
		call: Call,
		input: Captured,
		update: RunUpdate,
	): Promise<ToolInvocation> => {
		const digest = await digestOf(session, call, input, update);
		const stored = await store().reserve(key, {
			invocationId: crypto.randomUUID(),
			digest,
			update,
			attempted: false,
		});
		return stored.digest === digest ? stored : fail("APPROVAL_MISMATCH");
	};

	const asksToConfirm = async (binding: ToolBinding, target: Target, input: Captured) =>
		binding.confirm === true || Boolean(await target.needsApproval?.(input.copy()));

	/** Opens approval requests for a held call. Refuses to share a request with another call. */
	const openRequests = async (session: ToolSession, judged: Judgement) => {
		if (!approvals) return fail("REFUSED");
		const reason = judged.reason as string;
		const decision = judged.held as GuardedDecision;
		const queue = approvals(session.tenantId);
		// One ordinary open cannot leave a partial batch. Older and custom queues can still
		// serve that case, but must support an atomic reason check to open several requests.
		const request = (decision.approvals?.length ?? 0) > 1 ? queue.requestMatching : queue.request;
		if (!request) return fail("UNAVAILABLE");
		const requests = await request.call(queue, { decision, reason });
		if (!requests || requests.some((request) => request.reason !== reason))
			fail("APPROVAL_CONFLICT");
	};

	const approval = async (
		given: Call,
		value: unknown,
		target: Target,
	): Promise<ToolGuardApproval> => {
		try {
			return await shield("UNAVAILABLE", async (): Promise<ToolGuardApproval> => {
				const call = identified(given);
				const binding = bindingOf(call.toolName);
				const input = captureInput(value);
				const session = await loadSession(call);
				const answered = confirmedInHistory(call, input);
				const key = binding.edit ? keyOf(session, call) : undefined;
				const stored = key && (await loadInvocation(key, session, call, input));
				// The call must reach `execute`, which settles the earlier attempt without new access.
				if (stored?.attempted) return { type: answered ? "user-approval" : "not-applicable" };
				// Every prompt for an edit saves the edit first, so this answer belongs to no prompt.
				if (key && answered && !stored) return fail("APPROVAL_MISMATCH");
				const judged = await judge(binding, session, call, input, stored?.update);
				if (judged.outcome === "REFUSED") return fail("REFUSED");
				// The framework runs an answered call only while its tool still asks for approval.
				if (answered) return { type: "user-approval" };
				const held = judged.outcome === "APPROVAL_REQUIRED";
				if (!held && !(await asksToConfirm(binding, target, input)))
					return { type: "not-applicable" };
				if (call.toolCallId === undefined) return fail("APPROVAL_REQUIRED");
				if (key) await reserve(key, session, call, input, judged.update as RunUpdate);
				if (!held) return { type: "user-approval" };
				await openRequests(session, judged);
				return { type: "user-approval", reason: "Waiting for a Rolebook approval." };
			});
		} catch (error) {
			return { type: "denied", reason: (error as ToolGuardError).message };
		}
	};

	const check = (given: Call, value: unknown): Promise<void> =>
		shield("UNAVAILABLE", async () => {
			const call = identified(given);
			const binding = bindingOf(call.toolName);
			const input = captureInput(value);
			const session = await loadSession(call);
			const stored = binding.edit
				? await loadInvocation(keyOf(session, call), session, call, input)
				: undefined;
			// The call must reach `execute`, which settles the earlier attempt without new access.
			if (stored?.attempted) return;
			const { outcome } = await judge(binding, session, call, input, stored?.update);
			if (outcome !== "allowed") fail(outcome);
		});

	/** Settle an earlier attempt after a failed access check or an unavailable answer. */
	const settle = async (
		session: ToolSession,
		{ invocationId, update, attemptHandle }: ToolInvocation,
		refusal: ToolGuardErrorCode,
	): Promise<ToolEditResult> => {
		if (attemptHandle === undefined) return fail("OUTCOME_UNKNOWN");
		const run = (session.run as NonNullable<ToolSession["run"]>).bound;
		const outcome = await run.recover(invocationId, update, attemptHandle);
		if (outcome.status === "receipt") return { status: "recovered", receipt: outcome.receipt };
		// A voided edit can never commit, so an approval would not help it.
		if (outcome.status === "void")
			return fail(refusal === "APPROVAL_REQUIRED" ? "NOT_COMMITTED" : refusal);
		return fail(outcome.status === "conflict" ? "CONFLICT" : "OUTCOME_UNKNOWN");
	};

	const commit = async (
		session: ToolSession,
		key: ToolInvocationKey,
		invocation: ToolInvocation,
		abortSignal?: AbortSignal,
	): Promise<ToolEditResult> => {
		const run = (session.run as NonNullable<ToolSession["run"]>).bound;
		const { invocationId, update } = invocation;
		await store().markAttempted(key);
		let attemptHandle = invocation.attemptHandle;
		// One repeat settles most lost acknowledgements: the same ID commits once or replays.
		for (let attempt = 0; attempt < 2; attempt++) {
			if (attempt === 0) abortSignal?.throwIfAborted();
			else if (abortSignal?.aborted) break;
			const result = await run.update(invocationId, update);
			if (result.attemptHandle !== undefined) {
				attemptHandle = result.attemptHandle;
				try {
					await store().markAttempted(key, attemptHandle);
				} catch (error) {
					// The outcome stands. Only recovery after a later loss of access is affected.
					report(error);
				}
			}
			if (result.ok) return { status: result.status, receipt: result.receipt };
			if (result.code === "OUTCOME_VOID") return fail("NOT_COMMITTED");
			if (result.code === "INVALID_REQUEST") return fail("INVALID_INPUT");
			if (result.code !== "UNAVAILABLE") return fail(result.code);
		}
		return settle(
			session,
			{ ...invocation, ...(attemptHandle === undefined ? {} : { attemptHandle }) },
			"NOT_COMMITTED",
		);
	};

	const executeEdit = async (
		binding: ToolEditBinding,
		session: ToolSession,
		call: Call,
		input: Captured,
		target: Target,
	): Promise<ToolEditResult> => {
		const key = keyOf(session, call);
		const stored = await loadInvocation(key, session, call, input);
		const judged = await judge(binding, session, call, input, stored?.update);
		if (judged.outcome !== "allowed") {
			// Without an attempt, nothing can have been committed.
			return stored?.attempted ? settle(session, stored, judged.outcome) : fail(judged.outcome);
		}
		if (!stored?.attempted && (await asksToConfirm(binding, target, input))) {
			if (!confirmedInHistory(call, input)) return fail("APPROVAL_REQUIRED");
			if (!stored) return fail("APPROVAL_MISMATCH");
		}
		const invocation =
			stored ?? (await reserve(key, session, call, input, judged.update as RunUpdate));
		call.abortSignal?.throwIfAborted();
		return commit(session, key, invocation, call.abortSignal);
	};

	const execute = async (given: Call, value: unknown, target: Target): Promise<unknown> =>
		shield("UNAVAILABLE", async () => {
			const call = identified(given);
			const binding = bindingOf(call.toolName);
			const input = captureInput(value);
			const session = await loadSession(call);
			if (binding.edit) return executeEdit(binding, session, call, input, target);
			const judged = await judge(binding, session, call, input);
			if (judged.outcome !== "allowed") return fail(judged.outcome);
			if ((await asksToConfirm(binding, target, input)) && !confirmedInHistory(call, input))
				return fail("APPROVAL_REQUIRED");
			return shield("TOOL_FAILED", async () => {
				let output = await target.execute?.(input.copy());
				// Earlier parts of a stream are not redacted yet, so only the last one is returned.
				if (
					typeof (output as AsyncIterable<unknown> | null)?.[Symbol.asyncIterator] === "function"
				) {
					let last: unknown;
					for await (const part of output as AsyncIterable<unknown>) last = part;
					output = last;
				}
				const from = binding.output === "unrestricted" ? undefined : binding.output.from;
				return redact(binding, session, judged, from ? from(output) : output);
			});
		});

	const redactForModel = async (
		given: Call,
		value: unknown,
		output: unknown,
	): Promise<RedactedOutput> =>
		shield("UNAVAILABLE", async () => {
			const call = identified(given);
			const binding = bindingOf(call.toolName);
			if (binding.edit || binding.output === "unrestricted") return fail("REFUSED");
			const session = await loadSession(call);
			const judged = await judge(binding, session, call, captureInput(value));
			if (judged.outcome !== "allowed") return fail(judged.outcome);
			return (await redact(binding, session, judged, output)) as RedactedOutput;
		});

	return Object.freeze({ bindings, approval, check, execute, redactForModel, report });
}
