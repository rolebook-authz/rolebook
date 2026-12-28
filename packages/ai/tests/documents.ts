/**
 * Test documents that the AI packages share. It has no value import of the engine, so each package
 * makes its sessions with the engine copy that it tests.
 */
import { createAuthorizer, definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import type { BoundRun, RunUpdate, RunUpdateResult } from "@rolebook/sharing/agent-runs";
import type { ToolSessionInput } from "../src/index.js";

export const alice = { type: "user", id: "alice" } as const;
export const manager = { type: "user", id: "manager" } as const;
export const policy = definePolicy({
	version: "1",
	resources: { document: { actions: ["read", "edit", "ping"] } },
	roles: {
		editor: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:*" },
				{ effect: "deny", permission: "document:read", fields: ["salary"] },
				{ effect: "deny", permission: "document:edit", fields: ["salary"] },
			],
		},
	},
});
export const authorizer = createAuthorizer(policy);
export const documentRef = (id: string) => ({ type: "document", id });
export const documentOf = (id: string) => trustedResource(documentRef(id), []);
export const roleOn = (...ids: string[]) =>
	ids.map((id) => ({
		subject: alice,
		role: "editor" as const,
		scope: { resource: documentRef(id), appliesTo: "self" as const },
	}));

/** Reporters that fail after they return, and the errors each of them received. */
export const lateReporters = () =>
	(
		[
			["an async reporter that rejects", () => Promise.reject(new Error("RAW-LOGGER"))],
			[
				"a reporter that returns a rejecting thenable",
				() => ({
					// oxlint-disable-next-line unicorn/no-thenable -- the test needs a thenable
					then: (_resolve: unknown, reject: (error: Error) => void) =>
						reject(new Error("RAW-LOGGER")),
				}),
			],
		] as const
	).map(([name, answer]) => {
		const reported: unknown[] = [];
		const onInternalError = (error: unknown): void => {
			reported.push(error);
			return answer() as never;
		};
		return { name, reported, onInternalError };
	});

type Receipt = { receiptId: string };
/** A run whose answers a test scripts. */
export function scriptedRun(
	answers: RunUpdateResult<Receipt>[] = [],
	recovery: unknown = { status: "unknown" },
) {
	const updates: { invocationId: string; update: RunUpdate }[] = [];
	const recoveries: unknown[][] = [];
	const bound = {
		run: {
			tenantId: "acme",
			audience: "ai",
			runId: "run-1",
			restoreEpoch: "e1",
			agent: { type: "agent", id: "writer" },
		},
		async check() {
			return { allowed: true, code: "ALLOWED" } as const;
		},
		async update(invocationId: string, update: RunUpdate) {
			updates.push({ invocationId, update });
			const answer = answers.shift();
			if (!answer) throw new Error("No scripted answer");
			return answer;
		},
		async recover(...args: unknown[]) {
			recoveries.push(args);
			return recovery;
		},
	} as unknown as BoundRun<Receipt>;
	return {
		updates,
		recoveries,
		bound,
		run: { owner: alice as ResourceRef, audience: "ai", bound },
	};
}

export const sessionInput = (over: Partial<ToolSessionInput> = {}): ToolSessionInput => ({
	tenantId: "acme",
	subject: alice,
	principals: [],
	context: {},
	assignments: roleOn("d1"),
	...over,
});

export const records: Record<string, Record<string, unknown>> = {
	d1: { id: "d1", title: "Plan", salary: 900.5, note: "RAW-NOTE" },
	d2: { id: "d2", title: "Other", salary: 901, note: "RAW-NOTE" },
};
