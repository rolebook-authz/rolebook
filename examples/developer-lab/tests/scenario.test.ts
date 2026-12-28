import { describe, expect, test } from "bun:test";
import { createToolSession } from "@rolebook/ai";
import { trustedResource } from "@rolebook/core";
import { type DocumentId, grants, type PersonId, people } from "../src/fixture";
import { checkById, checks } from "../src/policy";
import {
	createScenario,
	MAX_TITLE,
	type Outcome,
	type Refusal,
	type Scenario,
} from "../src/scenario";
import { adapters, approvalHistory, callTool, type ToolHost } from "../src/tools";

const adapterIds = adapters.map(({ id }) => id);
const start = (person: PersonId, adapter = adapterIds[0], document: DocumentId = "atlas") => {
	const scenario = createScenario();
	scenario.select({ person, document, ...(adapter === undefined ? {} : { adapter }) });
	return scenario;
};
const codeOf = (
	scenario: Scenario,
	person: PersonId,
	check: string,
	document: DocumentId = "atlas",
) => scenario.explain(person, document, checkById(check)).code;
async function propose(scenario: Scenario, title = "New title") {
	const outcome = await scenario.propose(title);
	if (outcome.type !== "proposed") throw new Error(`Expected a proposal, got ${outcome.type}`);
	return outcome.proposal.call.toolCallId;
}
const refused = (refusal: Partial<Refusal>): Outcome => ({
	type: "refused",
	operation: "rename",
	by: "guard",
	accessEnded: false,
	message: expect.any(String),
	handler: "not started",
	...refusal,
});
/** Runs `action` at the exact moment that the title has been written, before the guard replies. */
function atWrite(scenario: Scenario, action: () => void) {
	let title = scenario.documents.atlas.title;
	let writes = 0;
	Object.defineProperty(scenario.documents.atlas, "title", {
		enumerable: true,
		get: () => title,
		set: (value: string) => {
			title = value;
			writes += 1;
			action();
		},
	});
	return () => writes;
}

describe.each(adapterIds)("%s guard", (adapter) => {
	test("returns every field, some fields or nothing, as the caller's grants say", async () => {
		expect(await start("ari", adapter).read()).toEqual({
			type: "read",
			handler: "completed",
			output: { title: "Atlas launch plan", status: "In review", budget: "$48,000" },
		});
		// The id is not a declared field, so no caller gets it.
		expect(await start("maya", adapter).read()).toEqual({
			type: "read",
			handler: "completed",
			output: { title: "Atlas launch plan", status: "In review" },
		});
		expect(await start("ari", adapter, "interviews").read()).toEqual(
			refused({ operation: "read" }),
		);
	});

	test("runs a reviewed rename once", async () => {
		const scenario = start("maya", adapter);
		const id = await propose(scenario, "  New title  ");
		expect(scenario.documents.atlas.title).toBe("Atlas launch plan");

		const [first, second] = await Promise.all([scenario.confirm(id), scenario.confirm(id)]);
		expect(first).toEqual({
			type: "renamed",
			handler: "completed",
			output: { status: "renamed" },
		});
		expect(second).toEqual({ type: "stale" });
		expect(await scenario.confirm(id)).toEqual({ type: "stale" });
		expect(scenario.documents.atlas.title).toBe("New title");
	});

	test("holds one proposal at a time", async () => {
		const scenario = start("maya", adapter);
		const both = await Promise.all([scenario.propose("One"), scenario.propose("Two")]);
		expect(both.map(({ type }) => type).sort()).toEqual(["proposed", "stale"]);
		expect(await scenario.propose("Three")).toEqual({ type: "stale" });
		expect(await scenario.read()).toEqual({ type: "stale" });
	});

	test("refuses a rename for a caller who can only read", async () => {
		const scenario = start("jon", adapter);
		// Only the AI SDK guard is asked at this point. The others would see the call later.
		expect(await scenario.propose("New title")).toEqual(
			refused(adapter === "vercel" ? {} : { by: "application", message: undefined }),
		);
		expect(scenario.proposal).toBeUndefined();
	});

	test("refuses the rename when access ends before it runs", async () => {
		const scenario = start("maya", adapter);
		const id = await propose(scenario);
		scenario.setRevoked("maya-editor", true);
		expect(await scenario.confirm(id)).toEqual(refused({ accessEnded: true }));
		expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
		// Restoring access does not bring the used proposal back.
		scenario.setRevoked("maya-editor", false);
		expect(await scenario.confirm(id)).toEqual({ type: "stale" });
	});

	test("refuses the rename when the grant expires before it runs", async () => {
		const scenario = start("maya", adapter);
		const id = await propose(scenario);
		scenario.advance();
		expect(await scenario.confirm(id)).toEqual(refused({ accessEnded: true }));
		expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
	});

	test("a change during a proposal leaves no decision or waiting rename", async () => {
		for (const change of ["revoke", "expire", "restore"]) {
			const scenario = start("maya", adapter);
			if (change === "restore") scenario.setRevoked("maya-editor", true);
			const proposing = scenario.propose("New title");
			if (change === "expire") scenario.advance();
			else scenario.setRevoked("maya-editor", change === "revoke");
			expect(await proposing).toEqual({ type: "stale" });
			expect(scenario.proposal).toBeUndefined();
			expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
			const fresh = await scenario.propose("New title");
			if (change === "restore") expect(fresh.type).toBe("proposed");
			else
				expect(fresh).toMatchObject({
					type: "refused",
					by: adapter === "vercel" ? "guard" : "application",
					accessEnded: true,
				});
		}
	});

	test("reports a refusal if access ends during confirmation and stays lost", async () => {
		const scenario = start("maya", adapter);
		const id = await propose(scenario);
		const running = scenario.confirm(id);
		scenario.setRevoked("maya-editor", true);
		expect(await running).toMatchObject({
			type: "refused",
			by: adapter === "mcp" ? "guard" : "tool",
			accessEnded: true,
		});
		expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
	});

	test("checks again at the write, after the guard has allowed the call", async () => {
		const ends: readonly ((scenario: Scenario) => void)[] = [
			(scenario) => scenario.setRevoked("maya-editor", true),
			(scenario) => scenario.advance(),
		];
		for (const end of ends) {
			let started = 0;
			const scenario: Scenario = createScenario({
				onToolStart: () => {
					started += 1;
					end(scenario);
				},
			});
			scenario.select({ adapter });
			const id = await propose(scenario);
			const writes = atWrite(scenario, () => {});
			expect(await scenario.confirm(id)).toEqual(
				refused({ by: "tool", accessEnded: true, handler: "stopped" }),
			);
			expect(started).toBe(1);
			expect(writes()).toBe(0);
		}
	});

	test("does not write after a cancel, a new caller or a reset between guard and write", async () => {
		for (const stop of [
			(scenario: Scenario) => scenario.cancel(),
			(scenario: Scenario) => scenario.select({ person: "ari" }),
			(scenario: Scenario) => scenario.reset(),
		]) {
			const scenario: Scenario = createScenario({ onToolStart: () => stop(scenario) });
			scenario.select({ adapter });
			const id = await propose(scenario);
			const writes = atWrite(scenario, () => {});
			expect(await scenario.confirm(id)).toEqual({ type: "stale" });
			expect(writes()).toBe(0);
			expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
		}
	});

	test("reports a written title as renamed, also when a cancel or new caller follows it", async () => {
		for (const follow of [
			(scenario: Scenario) => scenario.cancel(),
			(scenario: Scenario) => scenario.select({ person: "ari" }),
			(scenario: Scenario) => scenario.setRevoked("maya-editor", true),
		]) {
			const scenario = start("maya", adapter);
			const id = await propose(scenario);
			const writes = atWrite(scenario, () => follow(scenario));
			expect(await scenario.confirm(id)).toEqual({
				type: "renamed",
				handler: "completed",
				output: { status: "renamed" },
			});
			expect(writes()).toBe(1);
			expect(scenario.documents.atlas.title).toBe("New title");
		}
	});

	test("a reset after the write leaves neither the title nor its result", async () => {
		const scenario = start("maya", adapter);
		const id = await propose(scenario);
		const writes = atWrite(scenario, () => scenario.reset());
		expect(await scenario.confirm(id)).toEqual({ type: "stale" });
		expect(writes()).toBe(1);
		expect(scenario.documents.atlas.title).toBe("Atlas launch plan");
	});

	test("drops a waiting or running call when the caller, document or adapter changes", async () => {
		const other = adapterIds.find((id) => id !== adapter) ?? adapter;
		for (const change of [
			{ person: "ari" },
			{ document: "interviews" },
			{ adapter: other },
		] as const) {
			const scenario = start("maya", adapter);
			const waiting = await propose(scenario);
			scenario.select(change);
			expect(scenario.proposal).toBeUndefined();
			expect(await scenario.confirm(waiting)).toEqual({ type: "stale" });

			const running = start("maya", adapter);
			const confirmed = running.confirm(await propose(running));
			running.select(change);
			expect(await confirmed).toEqual({ type: "stale" });
			expect(running.documents.atlas.title).toBe("Atlas launch plan");
		}
	});

	test("drops a waiting or running call on cancel and reset", async () => {
		for (const stop of ["cancel", "reset"] as const) {
			const scenario = start("maya", adapter);
			const waiting = await propose(scenario);
			scenario[stop]();
			expect(await scenario.confirm(waiting)).toEqual({ type: "stale" });

			const running = start("maya", adapter);
			const calls = [running.read(), running.propose("New title")];
			running[stop]();
			expect(await Promise.all(calls)).toEqual([{ type: "stale" }, { type: "stale" }]);
			expect(running.proposal).toBeUndefined();
		}
	});

	test("does not return a read from before a grant or clock change", async () => {
		const changes: readonly ((scenario: Scenario) => void)[] = [
			(scenario) => scenario.setRevoked("maya-editor", true),
			(scenario) => scenario.advance(),
		];
		for (const change of changes) {
			const scenario = start("maya", adapter);
			const reading = scenario.read();
			change(scenario);
			expect(await reading).toEqual({ type: "stale" });
		}
	});
});

test("only accepts a title of a useful length", async () => {
	const scenario = start("maya");
	expect(await scenario.propose("   ")).toEqual({ type: "invalid" });
	expect(await scenario.propose("x".repeat(MAX_TITLE + 1))).toEqual({ type: "invalid" });
	expect((await scenario.propose("x".repeat(MAX_TITLE))).type).toBe("proposed");
});

test("a proposal cannot be changed", async () => {
	const scenario = start("maya");
	await propose(scenario);
	const proposal = scenario.proposal;
	expect(Object.isFrozen(proposal)).toBe(true);
	expect(Object.isFrozen(proposal?.call)).toBe(true);
	expect(Object.isFrozen(proposal?.call.input)).toBe(true);
});

test("reset restores the documents, grants, clock and selection", async () => {
	const scenario = start("ari", "mcp");
	await scenario.confirm(await propose(scenario));
	scenario.setRevoked("ari-owner", true);
	scenario.advance();
	scenario.reset();
	const fresh = createScenario();
	expect(scenario.documents).toEqual(fresh.documents);
	expect(scenario.selection).toEqual(fresh.selection);
	expect(scenario.minutes).toBe(0);
	expect(grants.filter(scenario.isRevoked)).toEqual([]);
});

describe("AI SDK confirmation", () => {
	const call = {
		toolName: "renameDocument",
		toolCallId: "call-1",
		input: { id: "atlas", title: "New title" },
	} as const;
	const hostOf = (): { host: ToolHost; written: () => number } => {
		let writes = 0;
		// The scenario's own checks are left out here, so only the guard can refuse.
		const subject = { type: "user", id: "ari" };
		const resource = { type: "document", id: "atlas" };
		const assignments = [
			{ subject, role: "owner", scope: { resource, appliesTo: "self" as const } },
		];
		return {
			written: () => writes,
			host: {
				session: () => createToolSession({ tenantId: "studio", subject, assignments }),
				resource: () => trustedResource(resource),
				execute: {
					readDocument: () => ({}),
					renameDocument: () => {
						writes += 1;
						return { status: "renamed" };
					},
				},
			},
		};
	};

	test("the guard runs a rename only with an approval of that call", async () => {
		const { host, written } = hostOf();
		expect((await callTool("vercel", host, call)).ok).toBe(false);
		const other = approvalHistory({ ...call, toolCallId: "call-2" });
		expect((await callTool("vercel", host, call, other)).ok).toBe(false);
		expect(written()).toBe(0);
		expect((await callTool("vercel", host, call, approvalHistory(call))).ok).toBe(true);
		expect(written()).toBe(1);
	});
});

describe("grants", () => {
	test("an owner who also has a team's viewer role keeps the viewer's budget deny", () => {
		const scenario = createScenario();
		const budget = () => scenario.explain("sam", "atlas", checkById("read-budget"));
		expect(budget()).toMatchObject({
			allowed: false,
			code: "EXPLICIT_DENY",
			matched: { role: "viewer", via: { type: "team", id: "design" } },
		});
		expect(codeOf(scenario, "sam", "archive")).toBe("ALLOWED");

		scenario.setRevoked("design-viewer", true);
		expect(budget().code).toBe("ALLOWED");
		expect(codeOf(scenario, "maya", "read-title")).toBe("ALLOWED");
	});

	test("the team grant still gives read access after the direct one ends", () => {
		for (const end of [
			(scenario: Scenario) => scenario.setRevoked("maya-editor", true),
			(scenario: Scenario) => scenario.advance(),
		]) {
			const scenario = createScenario();
			expect(codeOf(scenario, "maya", "rename")).toBe("ALLOWED");
			end(scenario);
			expect(codeOf(scenario, "maya", "rename")).toBe("NOT_GRANTED");
			const read = scenario.explain("maya", "atlas", checkById("read-title"));
			expect(read).toMatchObject({ allowed: true, matched: { via: { id: "design" } } });
			expect(read.trace.length).toBeGreaterThan(0);
		}
	});

	test("a grant ends at its exact minute, and restoring it does not bring it back", () => {
		const scenario = createScenario();
		scenario.advance();
		expect(codeOf(scenario, "jon", "read-title")).toBe("ALLOWED");
		scenario.advance();
		expect(codeOf(scenario, "jon", "read-title")).toBe("NOT_GRANTED");
		scenario.setRevoked("jon-viewer", true);
		scenario.setRevoked("jon-viewer", false);
		expect(codeOf(scenario, "jon", "read-title")).toBe("NOT_GRANTED");
	});

	test("with every grant revoked, nobody can do anything", async () => {
		const scenario = createScenario();
		for (const { id } of grants) scenario.setRevoked(id, true);
		for (const { id } of people)
			for (const document of ["atlas", "interviews"] as const)
				for (const check of checks)
					expect(scenario.explain(id, document, check).allowed).toBe(false);
		const outcome: Outcome = await scenario.read();
		expect(outcome).toEqual(refused({ operation: "read", accessEnded: true }));
	});

	test("an unknown grant is an error", () => {
		expect(() => createScenario().setRevoked("nobody", true)).toThrow("Unknown grant");
	});
});
