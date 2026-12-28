import { describe, expect, test } from "bun:test";
import { loadReleases } from "../scripts/build";
import { grants } from "../src/fixture";
import { createLab, type LabState, type ToolId, tools } from "../src/lab";
import { managers, tasks } from "../src/packages";
import { checks, roleIds } from "../src/policy";
import { adapters } from "../src/tools";
import { debuggerView } from "../src/views/debugger";
import { graphView } from "../src/views/graph";
import { packagesView } from "../src/views/packages";
import { playground } from "../src/views/playground";
import { reviewView } from "../src/views/review";

const releases = await loadReleases();
const start = () => createLab(releases, () => {});
const views: Record<ToolId, (state: LabState) => { text: string }> = {
	playground,
	debugger: debuggerView,
	review: reviewView,
	graph: graphView,
	packages: packagesView,
};
const page = ({ state }: ReturnType<typeof start>) => views[state.tool](state).text;
const waitingCall = ({ state }: ReturnType<typeof start>) =>
	state.scenario.proposal?.call.toolCallId ?? "none";

describe.each(adapters.map(({ id }) => id))("%s controls", (adapter) => {
	test("read, propose, revoke, then see the refusal", async () => {
		const lab = start();
		await lab.act("adapter", adapter);
		await lab.act("read");
		expect(page(lab)).toContain("Removed: budget");

		await lab.act("draft", "Hostile <title>");
		await lab.act("propose");
		const id = waitingCall(lab);
		expect(page(lab)).toContain(
			adapter === "vercel" ? "AI SDK confirmation" : "Application review",
		);
		expect(page(lab)).toContain("Hostile &lt;title&gt;");
		expect(page(lab)).not.toContain("<title>");

		await lab.act("revoke-rename");
		expect(page(lab)).toContain("Rename access revoked");
		await lab.act("confirm", id);
		expect(page(lab)).toContain("Access denied");
		expect(lab.state.scenario.documents.atlas.title).toBe("Atlas launch plan");
		// An old button cannot run it again, even with access back.
		await lab.act("restore", "maya-editor");
		await lab.act("confirm", id);
		expect(lab.state.outcome).toEqual({ type: "stale" });
	});

	test("a double click runs one call", async () => {
		const lab = start();
		await lab.act("adapter", adapter);
		await Promise.all([lab.act("propose"), lab.act("propose")]);
		expect(lab.state.activity).toHaveLength(1);
		const id = waitingCall(lab);
		await Promise.all([lab.act("confirm", id), lab.act("confirm", id)]);
		expect(lab.state.activity).toHaveLength(2);
		expect(lab.state.outcome?.type).toBe("renamed");
		expect(lab.state.busy).toBe(false);
	});
});

test("a result disappears when the caller, a grant, the clock or the scenario changes", async () => {
	for (const [name, value] of [
		["person", "ari"],
		["document", "interviews"],
		["adapter", "mcp"],
		["revoke", "maya-editor"],
		["advance", ""],
		["reset", ""],
	] as const) {
		const lab = start();
		await lab.act("read");
		expect(lab.state.outcome?.type).toBe("read");
		await lab.act(name, value);
		expect(lab.state.outcome).toBeUndefined();
	}
});

test("a result that arrives after the caller changed is not shown", async () => {
	const lab = start();
	const reading = lab.act("read");
	await lab.act("person", "ari");
	await reading;
	expect(lab.state.outcome).toBeUndefined();
	expect(lab.state.activity).toEqual([]);
	expect(lab.state.busy).toBe(false);
});

test("a waiting rename survives a visit to another tool, but not another caller", async () => {
	const lab = start();
	await lab.act("propose");
	const id = waitingCall(lab);
	await lab.act("open", "review");
	await lab.act("revoke", "maya-editor");
	await lab.act("inspect", "maya/atlas/rename");
	expect(page(lab)).toContain("NOT_GRANTED");
	expect(waitingCall(lab)).toBe(id);
	await lab.act("inspect", "ari/atlas/rename");
	expect(lab.state.scenario.proposal).toBeUndefined();
	expect(lab.state.notice).toContain("cancelled");
});

test("the review, debugger and graph agree about every person and action", async () => {
	const lab = start();
	await lab.act("open", "review");
	const review = page(lab);
	for (const person of ["maya", "jon", "ari", "sam"])
		for (const check of checks) {
			await lab.act("inspect", `${person}/atlas/${check.id}`);
			const allowed = page(lab).includes("Allowed: ");
			const chip = new RegExp(
				`data-value="${person}/atlas/${check.id}"[^>]*aria-label="[^"]*: (allowed|denied)`,
			).exec(review)?.[1];
			expect(chip).toBe(allowed ? "allowed" : "denied");
			await lab.act("open", "graph");
			expect(/data-live>[^<]*: (allowed|denied)/.exec(page(lab))?.[1]).toBe(chip);
		}
});

test("the graph can be read as text", async () => {
	const lab = start();
	await lab.act("locate", "editor/read-budget");
	const text = page(lab);
	expect(text.split("data-rules")[1]).toContain("Inherited from viewer");
	for (const role of roleIds) expect(text).toContain(`data-key="node:role:${role}"`);
	for (const check of checks) expect(text).toContain(`data-key="node:check:${check.id}"`);
});

test("every tool and every choice draws", async () => {
	const lab = start();
	for (const { id } of tools) {
		await lab.act("open", id);
		expect(page(lab)).toContain("<h1");
	}
	for (const task of tasks) {
		await lab.act("task", task.id);
		for (const stack of task.stacks) {
			await lab.act("stack", stack.id);
			for (const manager of managers) {
				await lab.act("manager", manager.id);
				expect(page(lab)).toContain('id="command"');
			}
		}
	}
	await lab.act("open", "review");
	for (const { id } of grants) await lab.act("revoke", id);
	expect(page(lab)).toContain("Revoked");
	await lab.act("open", "debugger");
	expect(page(lab)).toContain("No rule applies to this caller.");
});

test("an action or value that no control has is an error", async () => {
	const lab = start();
	for (const [name, value] of [
		["toString", ""],
		["person", "mallory"],
		["document", "other"],
		["check", "other"],
		["revoke", "other"],
		["locate", "admin/rename"],
	] as const)
		await expect(lab.act(name, value)).rejects.toThrow("Unknown");
});
