import "./setup-dom.js";
import { describe, expect, spyOn, test } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { DEFAULT_MESSAGES } from "../src/core/messages.js";
import * as mutations from "../src/core/mutations.js";
import {
	SharingProvider,
	useOffered,
	useSharingAccess,
	useSharingMessages,
	useSharingMutations,
} from "../src/index.js";
import { project, scope, scriptedClient } from "./helpers.js";

function provided(children: ReactNode, client = scriptedClient()) {
	return (
		<SharingProvider client={client} scope={scope} intentStore={createMemoryIntentStore()}>
			{children}
		</SharingProvider>
	);
}

/** Mount one component that calls `hook`; `current()` is what it returned last. */
async function mounted<T>(hook: () => T, client = scriptedClient()) {
	let latest: T | undefined;
	function Host() {
		latest = hook();
		return null;
	}
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(provided(<Host />, client)));
	return {
		current: () => latest as T,
		unmount: () => act(async () => root.unmount()),
	};
}

test("a server render shows no answer and no unresolved change, and reads nothing", () => {
	const client = scriptedClient();
	const described = spyOn(client, "describeAccess");
	function Host() {
		const { state } = useSharingAccess(project);
		const { unresolved, unresolvedError } = useSharingMutations(project);
		return <output>{JSON.stringify([state, unresolved, unresolvedError ?? null])}</output>;
	}
	const html = renderToString(provided(<Host />, client)).replaceAll("&quot;", '"');
	expect(html).toBe('<output>[{"status":"loading"},[],null]</output>');
	expect(described).not.toHaveBeenCalled();
});

test("reload reads again even when an answer is cached", async () => {
	const client = scriptedClient();
	const described = spyOn(client, "describeAccess");
	const hook = await mounted(() => useSharingAccess(project), client);
	expect(hook.current().state).toEqual({ status: "denied" });
	expect(described).toHaveBeenCalledTimes(1);
	await act(async () => hook.current().reload());
	expect(described).toHaveBeenCalledTimes(2);
	await hook.unmount();
});

test("useSharingMessages formats with the provider's messages", async () => {
	const hook = await mounted(useSharingMessages);
	expect(hook.current()("access.retry")).toBe(DEFAULT_MESSAGES["access.retry"]);
	await hook.unmount();
});

test("useOffered: allowed always, not_allowed never, no_hint only when the provider says so", () => {
	function Host() {
		return (["allowed", "not_allowed", "no_hint"] as const).map(useOffered).join();
	}
	const html = (offerWithoutHint: boolean) =>
		renderToString(
			<SharingProvider client={scriptedClient()} scope={scope} offerWithoutHint={offerWithoutHint}>
				<Host />
			</SharingProvider>,
		);
	expect(html(false)).toBe("true,false,false");
	expect(html(true)).toBe("true,false,true");
});

describe("useSharingMutations", () => {
	test("each operation reaches the runner with this scope and resource, and shows its outcome", async () => {
		const calls: unknown[][] = [];
		const create = mutations.createSharingMutationRunner;
		const created = spyOn(mutations, "createSharingMutationRunner").mockImplementation(
			(options) => {
				const answer =
					(operation: string) =>
					async (...input: unknown[]) => {
						calls.push([operation, ...input]);
						return { status: operation } as never;
					};
				return {
					...create(options),
					submit: answer("submit"),
					retry: answer("retry"),
					reconcile: answer("reconcile"),
					abandon: answer("abandon"),
					release: answer("release"),
				};
			},
		);
		try {
			const hook = await mounted(() => useSharingMutations(project));
			const command = {
				kind: "revokeRole",
				resource: project,
				subject: { type: "user", id: "editor" },
			} as never;
			const shown: unknown[] = [];
			for (const operation of [
				() => hook.current().submit(command),
				() => hook.current().retry("i1"),
				() => hook.current().retry("i1", command),
				() => hook.current().reconcile("i1"),
				() => hook.current().abandon("i1"),
				() => hook.current().release("i1"),
			]) {
				await act(async () => {
					await operation();
				});
				shown.push(hook.current().outcome?.status);
				expect(hook.current().busy).toBe(false);
			}
			expect(calls).toEqual([
				["submit", scope, command],
				["retry", scope, project, "i1", {}],
				["retry", scope, project, "i1", { command }],
				["reconcile", scope, project, "i1"],
				["abandon", scope, project, "i1"],
				["release", scope, project, "i1"],
			]);
			expect(shown).toEqual(calls.map(([operation]) => operation));
			await act(async () => hook.current().clearOutcome());
			expect(hook.current().outcome).toBeUndefined();
			await hook.unmount();
		} finally {
			created.mockRestore();
		}
	});
});
