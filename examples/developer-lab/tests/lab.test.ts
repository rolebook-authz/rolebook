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
/** Follows "Inspect the decision" to the debugger and returns its headline, such as `Denied: Rename`. */
async function inspect(lab: ReturnType<typeof start>) {
	const value = /data-value="([^"]+)"[^>]*>Inspect the decision/.exec(page(lab))?.[1];
	if (value === undefined) return undefined;
	await lab.act("inspect", value);
	const headline = /<h2>((?:Allowed|Denied): [^<]+)<\/h2>/.exec(page(lab))?.[1];
	await lab.act("open", "playground");
	return headline;
}
const waitingCall = ({ state }: ReturnType<typeof start>) =>
	state.scenario.proposal?.call.toolCallId ?? "none";

// Hold the real result between the scenario's final check and the lab's continuation.
function beforeDisplay(
	lab: ReturnType<typeof start>,
	action: "read" | "propose" | "confirm",
	change: () => Promise<void>,
) {
	const { scenario } = lab.state;
	const run = scenario[action];
	scenario[action] = async (value: string = "") => {
		const result = await run(value);
		await change();
		return result;
	};
}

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
		expect(page(lab)).toContain("Rename access ended");
		expect(page(lab)).not.toContain("Revoke access first");
		await lab.act("confirm", id);
		expect(page(lab)).toContain("Access ended");
		expect(page(lab)).toContain("The guard refused the call, so the tool did not run.");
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

	test("a restore queued just after a proposal cannot leave a denial", async () => {
		const lab = start();
		await lab.act("adapter", adapter);
		await lab.act("revoke", "maya-editor");
		const running = lab.act("propose");
		queueMicrotask(() => void lab.act("restore", "maya-editor"));
		await running;
		expect(lab.state.outcome?.type).toBe("stale");
		expect(lab.state.scenario.proposal).toBeUndefined();
		expect(await inspect(lab)).toBeUndefined();
	});

	test("a new call hides the previous output and decision while it runs", async () => {
		const lab = start();
		await lab.act("adapter", adapter);
		await lab.act("read");
		const running = lab.act("propose");
		expect(page(lab)).toContain("Checking access");
		expect(page(lab)).not.toContain("Inspect the decision");
		expect(page(lab)).not.toContain("Removed: budget");
		await running;
		const confirming = lab.act("confirm", waitingCall(lab));
		expect(page(lab)).not.toContain("No call yet");
		await confirming;
		expect(page(lab)).toContain("Rename saved");
	});
});

describe.each(adapters.map(({ id }) => id))("%s explanations", (adapter) => {
	const startAs = async (person: string, document = "atlas") => {
		const lab = start();
		await lab.act("adapter", adapter);
		await lab.act("person", person);
		await lab.act("document", document);
		return lab;
	};

	test("a read that lost access before display never reaches the model panel or activity", async () => {
		const lab = await startAs("ari");
		beforeDisplay(lab, "read", () => lab.act("revoke", "ari-owner"));
		await lab.act("read");
		expect(lab.state.outcome).toEqual({ type: "stale" });
		expect(page(lab)).not.toContain("Every field returned");
		expect(lab.state.notice).not.toContain("Returned");
		expect(lab.state.activity.some(({ detail }) => detail.includes("Returned"))).toBe(false);
		expect(await inspect(lab)).toBeUndefined();
		expect(lab.state.busy).toBe(false);
	});

	test("a restore before display supersedes read, proposal and confirmation refusals", async () => {
		for (const action of ["read", "propose", "confirm"] as const) {
			const lab = await startAs(action === "read" ? "ari" : "maya");
			const grant = action === "read" ? "ari-owner" : "maya-editor";
			if (action === "confirm") await lab.act("propose");
			await lab.act("revoke", grant);
			beforeDisplay(lab, action, () => lab.act("restore", grant));
			await lab.act(action, waitingCall(lab));
			expect(lab.state.outcome).toEqual({ type: "stale" });
			expect(lab.state.activity.some(({ detail }) => detail.includes("refused"))).toBe(false);
			expect(lab.state.scenario.documents.atlas.title).toBe("Atlas launch plan");
			expect(lab.state.scenario.proposal).toBeUndefined();
			expect(await inspect(lab)).toBeUndefined();
		}
	});

	test("a cancelled proposal cannot reappear when its result arrives", async () => {
		const lab = await startAs("maya");
		beforeDisplay(lab, "propose", () => lab.act("cancel"));
		await lab.act("propose");
		expect(lab.state.outcome).toBeUndefined();
		expect(lab.state.notice).toContain("Cancelled");
		expect(lab.state.scenario.proposal).toBeUndefined();
		expect(lab.state.busy).toBe(false);
	});

	test("a grant change before a proposal is displayed leaves nothing to approve", async () => {
		const lab = await startAs("maya");
		beforeDisplay(lab, "propose", () => lab.act("advance"));
		await lab.act("propose");
		expect(lab.state.scenario.proposal).toBeUndefined();
		expect(lab.state.outcome?.type).toBe("stale");
		expect(page(lab)).not.toContain('data-do="confirm"');
		expect(await inspect(lab)).toBeUndefined();
	});

	test("the last check preserves a saved title and a denial that still holds", async () => {
		const lab = await startAs("maya");
		await lab.act("propose");
		beforeDisplay(lab, "confirm", () => lab.act("advance"));
		await lab.act("confirm", waitingCall(lab));
		expect(lab.state.outcome?.type).toBe("renamed");
		expect(lab.state.scenario.documents.atlas.title).toBe("Atlas launch plan (final)");
		beforeDisplay(lab, "propose", () => lab.act("advance"));
		await lab.act("draft", "Another title");
		await lab.act("propose");
		expect(lab.state.outcome?.type).toBe("refused");
		expect(await inspect(lab)).toBe("Denied: Rename");
	});

	test("inspects the decision behind each result, and nothing before one", async () => {
		const maya = await startAs("maya");
		expect(await inspect(maya)).toBeUndefined();
		await maya.act("draft", " ");
		await maya.act("propose");
		expect(maya.state.outcome).toEqual({ type: "invalid" });
		expect(await inspect(maya)).toBeUndefined();

		await maya.act("read");
		expect(await inspect(maya)).toBe("Denied: Read budget");
		for (const field of ["title", "status", "budget"])
			expect(page(maya)).toContain(`data-value="maya/atlas/read-${field}"`);

		await maya.act("draft", "New title");
		await maya.act("propose");
		expect(await inspect(maya)).toBe("Allowed: Rename");
		await maya.act("confirm", waitingCall(maya));
		expect(maya.state.outcome?.type).toBe("renamed");
		expect(await inspect(maya)).toBe("Allowed: Rename");

		const ari = await startAs("ari");
		await ari.act("read");
		expect(await inspect(ari)).toBe("Allowed: Read title");
		const stranger = await startAs("ari", "interviews");
		await stranger.act("read");
		expect(page(stranger)).toContain("Access denied");
		expect(await inspect(stranger)).toBe("Denied: Read title");
	});

	test("says who refused a proposal, and shows an answer only if there was a call", async () => {
		const lab = await startAs("jon");
		await lab.act("propose");
		const text = page(lab);
		expect(text).toContain("Access denied");
		if (adapter === "vercel") {
			expect(text).toContain("The guard refused the call");
			expect(text).toContain("This tool call is not allowed.");
		} else {
			expect(text).toContain("The application checked access");
			expect(text).toContain("The application made no call.");
			expect(text).toContain("<code>No call</code>");
			expect(text).not.toContain("This tool call is not allowed.");
			expect(text).not.toContain("The guard refused");
		}
		expect(lab.state.activity[0]?.detail).toContain(
			adapter === "vercel" ? "The guard refused it" : "The application refused it",
		);
		expect(await inspect(lab)).toBe("Denied: Rename");
	});

	test("says that access ended when a grant expired or the tool stopped at the write", async () => {
		const expired = await startAs("maya");
		await expired.act("propose");
		expect(page(expired)).toContain("Revoke access first");
		await expired.act("advance");
		expect(page(expired)).toContain("Rename access ended");
		expect(page(expired)).not.toContain("Rename access revoked");
		expect(page(expired)).not.toContain("Revoke access first");
		await expired.act("confirm", waitingCall(expired));
		expect(page(expired)).toContain("Access ended");
		expect(page(expired)).toContain("The guard refused the call");

		const lab: ReturnType<typeof start> = createLab(releases, () => {}, {
			onToolStart: () => lab.state.scenario.setRevoked("maya-editor", true),
		});
		await lab.act("adapter", adapter);
		await lab.act("propose");
		await lab.act("confirm", waitingCall(lab));
		expect(page(lab)).toContain("Access ended");
		expect(page(lab)).toContain("The guard allowed the call.");
		expect(page(lab)).not.toContain("The guard refused");
		expect(lab.state.activity[0]?.detail).toContain("The tool checked again");
		expect(await inspect(lab)).toBe("Denied: Rename");
	});

	test("a saved rename never links to a later denial", async () => {
		const lab: ReturnType<typeof start> = createLab(releases, () => {}, {
			// Run after the synchronous check and write, before the guard returns.
			onToolStart: () => queueMicrotask(() => lab.state.scenario.advance()),
		});
		await lab.act("adapter", adapter);
		await lab.act("draft", "New title");
		await lab.act("propose");
		await lab.act("confirm", waitingCall(lab));
		expect(lab.state.scenario.documents.atlas.title).toBe("New title");
		expect(page(lab)).toContain("Rename saved");
		expect(await inspect(lab)).toBeUndefined();
	});

	test("a refusal overtaken by a restore has no current decision to inspect", async () => {
		const lab = await startAs("maya");
		await lab.act("propose");
		const id = waitingCall(lab);
		await lab.act("revoke-rename");
		const running = lab.act("confirm", id);
		await lab.act("restore", "maya-editor");
		await running;
		expect(lab.state.outcome).toEqual({ type: "stale" });
		expect(page(lab)).toContain("Call stopped");
		expect(page(lab)).not.toContain("No call yet.");
		expect(await inspect(lab)).toBeUndefined();
		expect(lab.state.scenario.documents.atlas.title).toBe("Atlas launch plan");
		expect(lab.state.scenario.proposal).toBeUndefined();
		await lab.act("propose");
		expect(await inspect(lab)).toBe("Allowed: Rename");
	});
});

test("draws once for each change, and never for an ignored or outdated call", async () => {
	let draws = 0;
	const lab = createLab(releases, () => {
		draws += 1;
	});
	const first = lab.act("read");
	expect(draws).toBe(1);
	const second = lab.act("read");
	expect(draws).toBe(1);
	const other = lab.act("person", "jon");
	expect(draws).toBe(2);
	await Promise.all([first, second, other]);
	expect(draws).toBe(2);
	expect(lab.state.outcome).toBeUndefined();

	await lab.act("read");
	expect(draws).toBe(4);
});

test("a second click keeps the notice", async () => {
	const lab = start();
	await lab.act("propose");
	const running = lab.act("confirm", waitingCall(lab));
	await lab.act("revoke", "maya-notes");
	expect(lab.state.busy).toBe(true);
	const { notice } = lab.state;
	expect(notice).toContain("Grant revoked");
	const ignored = lab.act("read");
	expect(lab.state.notice).toBe(notice);
	await Promise.all([running, ignored]);
	expect(lab.state.outcome?.type).toBe("renamed");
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
	await lab.act("propose");
	const { selection, proposal } = lab.state.scenario;
	const { role, notice } = lab.state;
	for (const [name, value] of [
		["toString", ""],
		["person", "mallory"],
		["document", "other"],
		["check", "other"],
		["revoke", "other"],
		["locate", "admin/rename"],
		["locate", "owner/unknown"],
		["inspect", "ari/atlas/unknown"],
	] as const)
		await expect(lab.act(name, value)).rejects.toThrow("Unknown");
	expect(lab.state.scenario.selection).toBe(selection);
	expect(lab.state.scenario.proposal).toBe(proposal);
	expect(lab.state.role).toBe(role);
	expect(lab.state.notice).toBe(notice);
});
