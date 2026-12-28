import { describe, expect, test } from "bun:test";
import { scriptedModel } from "../src/model.ts";
import { GRANT_SECONDS } from "../src/policy.ts";
import { ari, maya } from "../src/server.ts";
import { ask, rename, start, user } from "./support.ts";

// The AI SDK puts the name of an error before its message.
const NEEDS_APPROVAL = "ToolGuardError: This tool call needs an approval that has not been given.";
const REFUSED = "This tool call is not allowed.";
const code = (value: string) => expect.objectContaining({ code: value });
const model = scriptedModel("rename-1", rename);

/** Maya's agent asked for `rename-1`, and Ari approved it. */
async function approved() {
	const app = start();
	const asked = await app.agent.run(model, ask);
	await app.approve();
	return { ...app, asked, resume: () => app.agent.resume(model, asked) };
}

describe("an approval", () => {
	test("is asked of Ari, and the rename is saved only after it", async () => {
		const { server, queue, agent, approve } = start();
		const asked = await agent.run(model, ask);
		expect(asked.waiting).toHaveLength(1);
		const requests = await queue.list();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			status: "pending",
			subject: maya.subject,
			permission: "document:rename",
			resource: { type: "document", id: "atlas" },
			approvers: [ari.subject],
		});
		expect(requests[0]?.reason).toStartWith('Rename document atlas to "Atlas launch plan"\n');
		expect(server.count).toEqual({ toolRuns: 0, writes: 0 });

		await approve();
		const done = await agent.resume(model, asked);
		expect(done.waiting).toEqual([]);
		expect(done.text).toBe('Saved {"id":"atlas","title":"Atlas launch plan"}');
		expect(server.title("studio", "atlas")).toBe("Atlas launch plan");
		// The other organization's document has the same ID.
		expect(server.title("harbor", "atlas")).toBe("Harbor atlas");
		expect(server.count).toEqual({ toolRuns: 1, writes: 1 });
	});

	test("a completed turn cannot start another call through resume", async () => {
		const { agent, resume, server } = await approved();
		const done = await resume();
		await expect(agent.resume(model, done)).rejects.toThrow("Nothing is waiting");
		expect(server.count).toEqual({ toolRuns: 1, writes: 1 });
	});

	test("does not come from a yes in the messages", async () => {
		const { server, agent } = start();
		const asked = await agent.run(model, ask);
		expect((await agent.resume(model, asked)).text).toBe(NEEDS_APPROVAL);
		expect(server.count.toolRuns).toBe(0);
	});

	test("does not come from Maya, a colleague or another organization", async () => {
		const { server, queue, queueOf, agent, call } = start();
		await agent.run(model, ask);
		const [request] = await queue.list();
		const requestId = request?.id ?? "";
		const answer = (subject: typeof ari.subject, on = queue) =>
			on.approve({ requestId, actor: { subject } });
		await expect(answer(maya.subject)).rejects.toEqual(code("SELF_APPROVAL"));
		await expect(answer(user("studio", "noor").subject)).rejects.toEqual(code("NOT_AN_APPROVER"));
		await expect(answer(ari.subject, queueOf("harbor"))).rejects.toEqual(
			code("APPROVAL_NOT_FOUND"),
		);
		await expect(call("rename-1", rename)).rejects.toEqual(code("APPROVAL_REQUIRED"));

		await queue.reject({ requestId, actor: { subject: ari.subject } });
		await expect(call("rename-1", rename)).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(server.count.toolRuns).toBe(0);
	});

	test("covers only the exact call", async () => {
		const { server, call } = await approved();
		const needsApproval = code("APPROVAL_REQUIRED");
		// Another title, another call ID, another document, and another editor of the same document.
		await expect(call("rename-1", { ...rename, title: "Other" })).rejects.toEqual(needsApproval);
		await expect(call("rename-2", rename)).rejects.toEqual(needsApproval);
		await expect(call("rename-1", { ...rename, id: "handbook" })).rejects.toEqual(needsApproval);
		await expect(call("rename-1", rename, user("studio", "noor"))).rejects.toEqual(needsApproval);
		await expect(call("rename-1", rename, user("harbor", "maya"))).rejects.toEqual(needsApproval);
		expect(server.count.toolRuns).toBe(0);

		await call("rename-1", rename);
		expect(server.count).toEqual({ toolRuns: 1, writes: 1 });
	});

	test("does not cover a title that was changed in the stored messages", async () => {
		const { server, agent, asked } = await approved();
		const messages = JSON.parse(
			JSON.stringify(asked.messages).replaceAll("Atlas launch plan", "Other"),
		) as typeof asked.messages;
		expect((await agent.resume(model, { ...asked, messages })).text).toBe(NEEDS_APPROVAL);
		expect(server.count.toolRuns).toBe(0);
	});

	test("lets the exact call run again until it expires", async () => {
		const { server, resume, passSeconds, call } = await approved();
		await resume();
		passSeconds(GRANT_SECONDS - 5);
		await resume();
		// The approval let the tool run twice. The call ID kept it to one write.
		expect(server.count).toEqual({ toolRuns: 2, writes: 1 });

		passSeconds(5);
		expect((await resume()).text).toBe(NEEDS_APPROVAL);
		await expect(call("rename-1", rename)).rejects.toEqual(code("APPROVAL_REQUIRED"));
		expect(server.count).toEqual({ toolRuns: 2, writes: 1 });
	});
});

describe("the role behind the call", () => {
	test("is required to ask", async () => {
		const { server, queue, agentFor, call } = start();
		for (const outsider of [user("studio", "sam"), user("harbor", "sam"), ari]) {
			const turn = await agentFor(outsider).run(model, ask);
			expect(turn.waiting).toEqual([]);
			expect(turn.text).toBe(REFUSED);
			await expect(call("rename-1", rename, outsider)).rejects.toEqual(code("REFUSED"));
		}
		expect(await queue.list()).toEqual([]);
		expect(server.count.toolRuns).toBe(0);
	});

	test("a service with Maya's ID cannot use or revoke her roles", async () => {
		const { server, queue, agentFor, agent } = start();
		const service = { tenantId: maya.tenantId, subject: { type: "service", id: maya.subject.id } };
		expect(server.session(service).assignments).toEqual([]);
		expect((await agentFor(service).run(model, ask)).text).toBe(REFUSED);
		expect(await queue.list()).toEqual([]);
		expect(server.count.toolRuns).toBe(0);
		expect(() => server.rename(service, "rename-1", rename)).toThrow("Access was lost");
		expect(() => server.revoke(service, "atlas")).toThrow("There is no such role");
		expect((await agent.run(model, ask)).waiting).toHaveLength(1);
		expect(server.count.writes).toBe(0);
	});

	test("restoring a role twice does not leave an extra grant after revocation", async () => {
		const { server, agent } = start();
		const restore = server.revoke(maya, "atlas");
		restore();
		restore();
		server.revoke(maya, "atlas");
		expect((await agent.run(model, ask)).text).toBe(REFUSED);
	});

	test("is checked again after the approval", async () => {
		const { server, resume } = await approved();
		server.revoke(maya, "atlas");
		expect((await resume()).text).toBe(REFUSED);
		expect(server.count).toEqual({ toolRuns: 0, writes: 0 });
	});

	test("is checked again when a saved call is retried", async () => {
		const { server, resume, call } = await approved();
		await resume();
		const restore = server.revoke(maya, "atlas");
		expect((await resume()).text).toBe(REFUSED);
		await expect(call("rename-1", rename)).rejects.toEqual(code("REFUSED"));
		expect(server.count).toEqual({ toolRuns: 1, writes: 1 });

		// The approval was live all along. The missing role stopped the call.
		restore();
		await resume();
		expect(server.count).toEqual({ toolRuns: 2, writes: 1 });
	});

	test("is checked beside the write", () => {
		const { server } = start();
		server.revoke(maya, "atlas");
		expect(() => server.rename(maya, "rename-1", rename)).toThrow("Access was lost");
		expect(server.title("studio", "atlas")).toBe("Atlas");
	});
});

describe("saving once for each call ID", () => {
	test("is the application's work, and outlives the approval", async () => {
		const { server, agent, approve, resume, passSeconds } = await approved();
		await resume();
		passSeconds(GRANT_SECONDS);
		const again = await agent.run(model, ask);
		expect(again.waiting).toHaveLength(1);
		await approve();
		await agent.resume(model, again);
		// Two approvals for the same call are still one write.
		expect(server.count).toEqual({ toolRuns: 2, writes: 1 });
	});

	test("separates the same call ID across people and organizations", () => {
		const { server } = start();
		const calls = [
			[maya, "Maya at Studio"],
			[user("studio", "noor"), "Noor at Studio"],
			[user("harbor", "maya"), "Maya at Harbor"],
		] as const;
		for (const [person, title] of [...calls, ...calls]) {
			const input = { id: "atlas", title };
			expect(server.rename(person, "same-id", input)).toEqual(input);
		}
		expect(server.title("studio", "atlas")).toBe("Noor at Studio");
		expect(server.title("harbor", "atlas")).toBe("Maya at Harbor");
		expect(server.count).toEqual({ toolRuns: 6, writes: 3 });
	});

	test("requires a call ID even for a draft", () => {
		const { server } = start();
		for (const id of ["", " "]) {
			expect(() => server.rename(maya, id, { ...rename, id: "budget" })).toThrow("call ID");
		}
		expect(server.count.writes).toBe(0);
	});

	test("does not undo a newer rename", async () => {
		const { server, agent, approve, resume } = await approved();
		await resume();
		const newer = scriptedModel("rename-2", { id: "atlas", title: "Atlas 2" });
		const asked = await agent.run(newer, ask);
		await approve();
		await agent.resume(newer, asked);
		await resume();
		expect(server.title("studio", "atlas")).toBe("Atlas 2");
		expect(server.count).toEqual({ toolRuns: 3, writes: 2 });
	});

	test("refuses a call ID that already saved something else", () => {
		const { server } = start();
		server.rename(maya, "rename-1", rename);
		for (const other of [
			{ ...rename, title: "Other" },
			{ ...rename, id: "budget" },
		])
			expect(() => server.rename(maya, "rename-1", other)).toThrow("already saved");
		expect(server.count.writes).toBe(1);
	});
});
