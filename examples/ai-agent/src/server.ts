/**
 * The trusted server side: people, their roles and the documents. Everything here is fictional and in
 * memory. In your app, the person comes from the verified session and the rest from your database.
 */
import { createToolSession, type ToolSession } from "@rolebook/ai";
import { trustedResource, type Subject, type TrustedResource } from "@rolebook/core";
import { authorizer } from "./policy.ts";

/** A signed-in person. The model never chooses one. */
export interface Person {
	readonly tenantId: string;
	readonly subject: Subject;
}
const person = (tenantId: string, id: string): Person => ({
	tenantId,
	subject: { type: "user", id },
});
/** The agent acts for Maya. */
export const maya = person("studio", "maya");
/** Ari approves. Ari has no role on the documents, so approving is all that Ari can do. */
export const ari = person("studio", "ari");

export interface Rename {
	readonly id: string;
	readonly title: string;
}

export function createServer() {
	// Two organizations have a document called `atlas`, so a lookup by ID alone finds the wrong one.
	const documents = [
		{ tenantId: "harbor", id: "atlas", status: "published", title: "Harbor atlas" },
		{ tenantId: "studio", id: "atlas", status: "published", title: "Atlas" },
		{ tenantId: "studio", id: "handbook", status: "published", title: "Handbook" },
		{ tenantId: "studio", id: "budget", status: "draft", title: "Budget" },
	];
	const roles = [
		{ ...maya, documentId: "atlas" },
		{ ...maya, documentId: "handbook" },
		{ ...maya, documentId: "budget" },
		{ ...person("studio", "noor"), documentId: "atlas" },
		{ ...person("harbor", "maya"), documentId: "atlas" },
	];
	const applied = new Map<string, Rename>();
	const count = { toolRuns: 0, writes: 0 };

	const find = (tenantId: string, id: string) =>
		documents.find((row) => row.tenantId === tenantId && row.id === id);

	const samePerson = (row: Person, who: Person) =>
		row.tenantId === who.tenantId &&
		row.subject.type === who.subject.type &&
		row.subject.id === who.subject.id;

	/** The roles this person has right now. */
	const assignmentsOf = (who: Person) =>
		roles
			.filter((row) => samePerson(row, who))
			.map(({ documentId, subject }) => ({
				subject,
				role: "editor" as const,
				scope: { resource: { type: "document", id: documentId }, appliesTo: "self" as const },
			}));

	const resource = (tenantId: string, id: string): TrustedResource | undefined => {
		const row = find(tenantId, id);
		return row && trustedResource({ type: "document", id }, [], { status: row.status });
	};

	return {
		/** `toolRuns` counts how often the tool started, and `writes` how often a title changed. */
		count: count as Readonly<typeof count>,
		resource,
		title: (tenantId: string, id: string) => find(tenantId, id)?.title,

		session: (who: Person): ToolSession =>
			createToolSession({ ...who, assignments: assignmentsOf(who) }),

		/**
		 * Saves a rename once for each call ID. There is no `await` between the check, the lookup of an
		 * earlier result and the write, so nothing can change in between. With a database, do all three
		 * in one transaction.
		 */
		rename(who: Person, callId: string, { id, title }: Rename): Rename {
			count.toolRuns += 1;
			if (!callId.trim()) throw new Error("A tool call ID is required");
			const row = find(who.tenantId, id);
			const target = resource(who.tenantId, id);
			if (!row || !target) throw new Error("The document is gone");
			const access = authorizer.bind({ subject: who.subject, assignments: assignmentsOf(who) });
			if (!access.check({ permission: "document:rename", resource: target }).allowed)
				throw new Error("Access was lost before the write");

			const key = JSON.stringify([who.tenantId, who.subject.type, who.subject.id, callId]);
			const earlier = applied.get(key);
			if (earlier) {
				if (earlier.id !== id || earlier.title !== title)
					throw new Error("This call ID already saved a different rename");
				return earlier;
			}
			const saved = Object.freeze({ id, title });
			row.title = title;
			count.writes += 1;
			applied.set(key, saved);
			return saved;
		},

		/** Takes away the person's role on a document. The returned function gives it back. */
		revoke(who: Person, documentId: string): () => void {
			const at = roles.findIndex((row) => samePerson(row, who) && row.documentId === documentId);
			if (at === -1) throw new Error("There is no such role");
			const removed = roles.splice(at, 1);
			return () => {
				const role = removed.pop();
				if (role) roles.push(role);
			};
		},
	};
}
export type Server = ReturnType<typeof createServer>;
