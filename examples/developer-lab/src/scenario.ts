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
import { authorizer, type Check, checkById } from "./policy";
import {
	type AdapterId,
	adapters,
	approvalHistory,
	callTool,
	needsConfirmation,
	REFUSED,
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

export type Outcome =
	| { readonly type: "read"; readonly output: unknown; readonly handler: HandlerState }
	| { readonly type: "proposed"; readonly proposal: Proposal }
	| { readonly type: "renamed"; readonly output: unknown; readonly handler: HandlerState }
	| { readonly type: "refused"; readonly message: string; readonly handler: HandlerState }
	| { readonly type: "failed"; readonly message: string; readonly handler: HandlerState }
	/** The title is empty or too long. */
	| { readonly type: "invalid" }
	/** The call was already used, cancelled, or made before the scenario changed. */
	| { readonly type: "stale" };

const initialSelection: Selection = {
	person: people[0].id,
	document: documentIds[0],
	adapter: adapters[0].id,
};

const refOf = (id: DocumentId) => ({ type: "document", id });
const userRef = (id: PersonId) => ({ type: "user", id });

export function createScenario() {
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

	const invalidate = () => {
		epoch += 1;
		proposal = undefined;
	};

	/** The host of one call. Its tools refuse to work once the scenario has moved on. */
	const hostFor = ({ person, document }: Selection, approved?: Proposal) => {
		const started = epoch;
		const isCurrent = () => epoch === started;
		const progress = { handler: "not started" as HandlerState, accessLost: false };
		const enter = (id: string) => {
			progress.handler = "stopped";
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
					if (!explain(person, document, checkById("rename")).allowed) {
						progress.accessLost = true;
						throw new Error("Access ended before the write.");
					}
					documents[document].title = title;
					progress.handler = "completed";
					return { status: "renamed" };
				},
			},
		};
		return { host, isCurrent, progress };
	};

	const send = async (
		type: "read" | "renamed",
		used: Selection,
		call: ToolCall,
		approved?: Proposal,
	): Promise<Outcome> => {
		const { host, isCurrent, progress } = hostFor(used, approved);
		const before = access;
		const messages = approved && used.adapter === "vercel" ? approvalHistory(call) : [];
		const reply = await callTool(used.adapter, host, call, messages);
		// A read from before a grant or clock change may show fields that are now hidden.
		if (!isCurrent() || (type === "read" && access !== before)) return { type: "stale" };
		const { handler, accessLost } = progress;
		if (reply.ok) return { type, output: reply.output, handler };
		const { refused, message } = reply;
		return { type: refused || accessLost ? "refused" : "failed", message, handler };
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
		get selection() {
			return selection;
		},
		get proposal() {
			return proposal;
		},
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
			const mayRename = () => explain(used.person, used.document, checkById("rename")).allowed;
			// MCP and TanStack AI have no prompt. There the application checks access and asks by itself.
			const asked = await (used.adapter === "vercel" ? needsConfirmation(host, call) : mayRename());
			// Another proposal can have finished first.
			if (!isCurrent() || proposal) return { type: "stale" };
			if (!asked || !mayRename())
				return {
					type: "refused",
					message: REFUSED,
					handler: "not started",
				};
			proposal = Object.freeze({ call, selection: used });
			return { type: "proposed", proposal };
		},

		/** Runs the waiting rename. It is used up before anything else happens, whatever the result. */
		async confirm(toolCallId: string): Promise<Outcome> {
			const approved = proposal;
			if (!approved || approved.call.toolCallId !== toolCallId) return { type: "stale" };
			proposal = undefined;
			return send("renamed", approved.selection, approved.call, approved);
		},
	};
}

export type Scenario = ReturnType<typeof createScenario>;
