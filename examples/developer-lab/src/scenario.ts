// The lab's only state: a clock, the grants, the documents and at most one waiting rename. It lives in
// memory, and a reload or reset throws it away. An application keeps these facts in its database and
// checks them again inside the transaction that writes.
import { createToolSession } from "@rolebook/ai";
import { type DecisionExplanation, trustedResource } from "@rolebook/core";
import {
	createDocuments,
	type DocumentId,
	documentIds,
	type Grant,
	grants,
	type LabDocument,
	type PersonId,
	people,
	teamsOf,
} from "./fixture";
import { effectOf } from "./graph";
import { authorizer, type Check, checkById, checks } from "./policy";
import {
	type AdapterId,
	adapters,
	approvalHistory,
	askToConfirm,
	callTool,
	type ToolCall,
	type ToolHost,
} from "./tools";

export const MAX_TITLE = 60;
export const STEP_MINUTES = 10;

export interface Selection {
	readonly person: PersonId;
	readonly document: DocumentId;
	readonly adapter: AdapterId;
}

/** One exact rename that waits for a person. It is frozen and can be used once. */
export interface Proposal {
	readonly call: ToolCall & { readonly input: { readonly id: DocumentId; readonly title: string } };
	readonly selection: Selection;
}

/** How far the tool's own code got. A refusal by the guard comes before it starts. */
export type HandlerState = "not started" | "stopped" | "completed";
export type Operation = "read" | "rename";

export interface Refusal {
	readonly type: "refused";
	readonly operation: Operation;
	/**
	 * Who refused: the application before it made a call, the real guard, or the tool's own check
	 * right before the write.
	 */
	readonly by: "application" | "guard" | "tool";
	/** Whether a revoked or expired grant would have allowed it. */
	readonly accessEnded: boolean;
	/** What the guard answered. An application that makes no call gets no answer. */
	readonly message: string | undefined;
	readonly handler: HandlerState;
}

export type Outcome =
	| { readonly type: "read"; readonly output: unknown; readonly handler: HandlerState }
	| { readonly type: "proposed"; readonly proposal: Proposal }
	| { readonly type: "renamed"; readonly output: unknown; readonly handler: HandlerState }
	| Refusal
	| {
			readonly type: "failed";
			readonly operation: Operation;
			readonly message: string;
			readonly handler: HandlerState;
	  }
	/** The title is empty or too long. */
	| { readonly type: "invalid" }
	/** The call was already used, or was cancelled or overtaken before it had an effect. */
	| { readonly type: "stale" };

const initialSelection: Selection = {
	person: people[0].id,
	document: documentIds[0],
	adapter: adapters[0].id,
};

const refOf = (id: DocumentId) => ({ type: "document", id });
const userRef = (id: PersonId) => ({ type: "user", id });

export interface ScenarioOptions {
	/**
	 * Runs when a tool's own code starts, after the guard allowed the call. Other work can change
	 * access at that moment in an application. The tool makes all of its checks after this.
	 */
	readonly onToolStart?: () => void;
}

export function createScenario({ onToolStart }: ScenarioOptions = {}) {
	let documents = createDocuments();
	let revoked = new Set<string>();
	let minutes = 0;
	let selection = initialSelection;
	let proposal: Proposal | undefined;
	let calls = 0;
	/** Changes when earlier calls must no longer count: a new selection, a cancel or a reset. */
	let epoch = 0;
	/** Changes with every grant and clock change, so a result from older access is not shown. */
	let access = 0;

	const isExpired = ({ expiresAt }: Grant) => expiresAt !== undefined && expiresAt <= minutes;
	const isActive = (grant: Grant) => !revoked.has(grant.id) && !isExpired(grant);
	/** Every grant that names the person or one of their teams, active or not. */
	const grantsOf = (person: PersonId, document?: DocumentId): readonly Grant[] => {
		const held = teamsOf(person).map((team): string => team.id);
		return grants.filter(
			({ holder, document: target }) =>
				(document === undefined || target === document) &&
				(holder.type === "user" ? holder.id === person : held.includes(holder.id)),
		);
	};
	/** What Core and the guards receive. Only active grants are ever in it. */
	const authorityOf = (person: PersonId) => ({
		subject: userRef(person),
		principals: teamsOf(person).map(({ id }) => ({ type: "team", id })),
		assignments: grantsOf(person)
			.filter(isActive)
			.map(({ holder, role, document }) => ({
				subject: { type: holder.type, id: holder.id },
				role,
				scope: { resource: refOf(document), appliesTo: "self" as const },
			})),
	});
	const explain = (
		person: PersonId,
		document: DocumentId,
		{ permission, field }: Check,
	): DecisionExplanation =>
		authorizer.bind(authorityOf(person)).explain({
			permission,
			resource: trustedResource(refOf(document)),
			...(field === undefined ? {} : { field }),
		});

	const canRename = ({ person, document }: Selection) =>
		explain(person, document, checkById("rename")).allowed;

	/** A refusal, with the reason a person needs: no such access, or access that has ended. */
	const refuse = (
		{ person, document }: Selection,
		operation: Operation,
		by: Refusal["by"],
		message: string | undefined,
		handler: HandlerState,
	): Refusal => {
		const wanted = checks.filter(({ permission }) => permission === `document:${operation}`);
		const accessEnded = grantsOf(person, document).some(
			(grant) =>
				!isActive(grant) && wanted.some((check) => effectOf(grant.role, check) === "allow"),
		);
		return { type: "refused", operation, by, accessEnded, message, handler };
	};

	const invalidate = () => {
		epoch += 1;
		proposal = undefined;
	};

	/** The host of one call. Its tools refuse to work once the scenario has moved on. */
	const hostFor = ({ person, document }: Selection, approved?: Proposal) => {
		const started = epoch;
		const data = documents;
		const isCurrent = () => epoch === started;
		/** Whether the title was written. A later cancel or selection cannot undo that. A reset does. */
		const isCommitted = () =>
			approved !== undefined && progress.handler === "completed" && documents === data;
		const progress = { handler: "not started" as HandlerState, accessLost: false };
		const enter = (id: string) => {
			progress.handler = "stopped";
			onToolStart?.();
			if (!isCurrent() || id !== document) throw new Error("The call is no longer current.");
		};
		const host: ToolHost = {
			session: () => createToolSession({ tenantId: "studio", ...authorityOf(person) }),
			resource: (id) =>
				isCurrent() && id === document ? trustedResource(refOf(document)) : undefined,
			execute: {
				readDocument: ({ id }) => {
					enter(id);
					progress.handler = "completed";
					return { ...documents[document] };
				},
				// No await from here to the assignment, so nothing can change between check and write.
				renameDocument: ({ id, title }) => {
					enter(id);
					if (
						!approved ||
						id !== approved.call.input.id ||
						title === undefined ||
						title !== approved.call.input.title
					)
						throw new Error("The input is not the one that was approved.");
					if (!canRename(approved.selection)) {
						progress.accessLost = true;
						throw new Error("Access ended before the write.");
					}
					documents[document].title = title;
					progress.handler = "completed";
					return { status: "renamed" };
				},
			},
		};
		return { host, isCurrent, isCommitted, progress };
	};

	const send = async (
		operation: Operation,
		used: Selection,
		call: ToolCall,
		approved?: Proposal,
	): Promise<Outcome> => {
		const { host, isCurrent, isCommitted, progress } = hostFor(used, approved);
		const before = access;
		const messages = approved && used.adapter === "vercel" ? approvalHistory(call) : [];
		const reply = await callTool(used.adapter, host, call, messages);
		// A read from before a grant or clock change may show fields that are now hidden.
		const isLate = operation === "read" && access !== before;
		if ((!isCurrent() && !isCommitted()) || isLate) return { type: "stale" };
		const { handler, accessLost } = progress;
		if (reply.ok)
			return { type: operation === "read" ? "read" : "renamed", output: reply.output, handler };
		const { refused, message } = reply;
		// The debugger uses live grants. Don't offer an old refusal after access has returned.
		if (operation === "rename" && access !== before && (accessLost || refused) && canRename(used))
			return { type: "stale" };
		if (accessLost) return refuse(used, operation, "tool", message, handler);
		if (refused) return refuse(used, operation, "guard", message, handler);
		return { type: "failed", operation, message, handler };
	};

	const nextCallId = () => {
		calls += 1;
		return `call-${calls}`;
	};

	return {
		get documents(): Readonly<Record<DocumentId, Readonly<LabDocument>>> {
			return documents;
		},
		get minutes() {
			return minutes;
		},
		/** A result can cross another grant or clock change on its way to the page. */
		get accessVersion() {
			return access;
		},
		get selection() {
			return selection;
		},
		get proposal() {
			return proposal;
		},
		canRename,
		grantsOf,
		isActive,
		isExpired,
		isRevoked: (grant: Grant) => revoked.has(grant.id),
		explain,

		/** Changes who is calling, which document or which adapter. Any earlier call stops counting. */
		select(change: Partial<Selection>) {
			invalidate();
			selection = Object.freeze({ ...selection, ...change });
		},
		cancel: invalidate,
		reset() {
			invalidate();
			documents = createDocuments();
			revoked = new Set();
			minutes = 0;
			access += 1;
			selection = initialSelection;
		},
		/** A waiting rename stays, so that running it shows the refusal. */
		advance() {
			minutes += STEP_MINUTES;
			access += 1;
		},
		setRevoked(grantId: string, value: boolean) {
			if (!grants.some(({ id }) => id === grantId)) throw new Error(`Unknown grant ${grantId}`);
			if (value) revoked.add(grantId);
			else revoked.delete(grantId);
			access += 1;
		},

		async read(): Promise<Outcome> {
			// One waiting call at a time. A read would change what the person is looking at.
			if (proposal) return { type: "stale" };
			return send("read", selection, {
				toolName: "readDocument",
				toolCallId: nextCallId(),
				input: { id: selection.document },
			});
		},

		/** Holds one exact rename for a person. Nothing is written. */
		async propose(value: string): Promise<Outcome> {
			if (proposal) return { type: "stale" };
			const title = value.trim();
			if (title === "" || title.length > MAX_TITLE) return { type: "invalid" };
			const used = selection;
			const call = Object.freeze({
				toolName: "renameDocument" as const,
				toolCallId: nextCallId(),
				input: Object.freeze({ id: used.document, title }),
			});
			const { host, isCurrent } = hostFor(used);
			const before = access;
			const answer = await (used.adapter === "vercel" ? askToConfirm(host, call) : undefined);
			// A grant change or another proposal can overtake the check before review begins.
			if (!isCurrent() || proposal || access !== before) return { type: "stale" };
			if (answer?.ok === false)
				return answer.refused
					? refuse(used, "rename", "guard", answer.message, "not started")
					: {
							type: "failed",
							operation: "rename",
							message: answer.message,
							handler: "not started",
						};
			// TanStack and MCP have no prompt. Only those adapters need application preflight.
			if (used.adapter !== "vercel" && !canRename(used))
				return refuse(used, "rename", "application", undefined, "not started");
			proposal = Object.freeze({ call, selection: used });
			return { type: "proposed", proposal };
		},

		/** Runs the waiting rename. It is used up before anything else happens, whatever the result. */
		async confirm(toolCallId: string): Promise<Outcome> {
			const approved = proposal;
			if (!approved || approved.call.toolCallId !== toolCallId) return { type: "stale" };
			proposal = undefined;
			return send("rename", approved.selection, approved.call, approved);
		},
	};
}

export type Scenario = ReturnType<typeof createScenario>;
