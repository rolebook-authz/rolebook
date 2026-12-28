/**
 * Access that changes while a workflow is paused, between two attempts of its write step, and while
 * no process runs it. Workflow and Rolebook are both real. Only the failures are staged.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { createFixture, type Fixture } from "./fixture.js";
import {
	buildWorkflows,
	createStepHost,
	type EditOutcome,
	openWorkflows,
	type StepCall,
	type Workflows,
} from "./host.js";
import type { WorkerOrders } from "./worker.js";

let fixture: Fixture;
let workflows: Workflows;
/** Every call of the write step, with what Rolebook answered. */
let calls: (StepCall & { readonly outcome: EditOutcome })[] = [];
/** Runs around the edit of the write step. `afterEach` removes it. */
let stage: ((edit: () => Promise<EditOutcome>, call: StepCall) => Promise<EditOutcome>) | undefined;
/** Whether another connection holds SQLite's write lock during each Rolebook update. */
let busy = false;

beforeAll(async () => {
	await buildWorkflows();
	fixture = await createFixture();
	workflows = await openWorkflows(
		join(fixture.directory, "workflow"),
		createStepHost({
			stack: fixture.stack,
			credential: (ref) => fixture.credentials.get(ref),
			async around(edit, call) {
				const recorded = async () => {
					const outcome = await edit();
					calls.push({ ...call, outcome });
					return outcome;
				};
				return stage === undefined ? recorded() : stage(recorded, call);
			},
			async aroundUpdate(update) {
				if (!busy) return update();
				fixture.example.database.exec("BEGIN IMMEDIATE");
				try {
					return await update();
				} finally {
					fixture.example.database.exec("ROLLBACK");
				}
			},
		}),
	);
});
afterEach(() => {
	calls = [];
	stage = undefined;
	busy = false;
});
afterAll(async () => {
	await workflows?.close();
	await fixture?.close();
});

const DRAFT = { title: "draft", version: "1" };
const FINAL = { title: "final", version: "2" };
const edit = (task: { readonly credentialRef: string }, pageId: string, title = "final") => ({
	credentialRef: task.credentialRef,
	pageId,
	title,
});
const eventTypes = async (runId: string) =>
	(await workflows.events(runId)).map((event) => event.eventType);
/** The answer to the first attempt never reaches Workflow. */
const loseFirstAnswer =
	(then: () => Promise<void> = async () => {}): typeof stage =>
	async (run, { attempt }) => {
		const outcome = await run();
		if (attempt > 1) return outcome;
		await then();
		throw new Error("The answer was lost");
	};

test("control: with unchanged access, the resumed workflow makes the edit once", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	expect(fixture.page(task.pageId)).toEqual(DRAFT);
	await workflows.resume(run.token);
	const { checkedBeforePause, outcome } = await workflows.result(run.runId);
	expect(checkedBeforePause).toBe("ALLOWED");
	expect(outcome).toMatchObject({ code: "committed" });
	expect(fixture.page(task.pageId)).toEqual(FINAL);
	expect(fixture.receipts(task.pageId)).toEqual([outcome?.receiptId as string]);
	expect(calls).toHaveLength(1);
	expect(await eventTypes(run.runId)).not.toContain("step_retrying");
});

type Task = Awaited<ReturnType<Fixture["bobsTask"]>>;
const changes: readonly [string, (task: Task) => Promise<void>, (() => Promise<void>)?][] = [
	["the owner stops the run", (task) => task.stop()],
	["the owner loses the role on the page", (task) => fixture.unshare(task.pageId)],
	["the agent is disabled", () => fixture.enableAgent(false), () => fixture.enableAgent(true)],
	["the owner leaves the organization", () => fixture.removeBob(), () => fixture.addBob()],
];
for (const [name, change, undo] of changes)
	test(`changed while paused: ${name}, and the resumed edit is refused`, async () => {
		const task = await fixture.bobsTask();
		const run = await workflows.startPaused(edit(task, task.pageId));
		await change(task);
		try {
			await workflows.resume(run.token);
			// The recorded check still says ALLOWED. The write does not use it.
			expect(await workflows.result(run.runId)).toEqual({
				checkedBeforePause: "ALLOWED",
				outcome: { code: "REFUSED", toolCallId: expect.any(String) },
			});
			expect(calls).toHaveLength(1);
			expect(fixture.page(task.pageId)).toEqual(DRAFT);
			expect(fixture.receipts(task.pageId)).toEqual([]);
		} finally {
			await undo?.();
		}
	});

test("narrowed while paused: the same run still edits the page its owner kept", async () => {
	const task = await fixture.bobsTask();
	const lost = await workflows.startPaused(edit(task, task.pageId));
	const kept = await workflows.startPaused(edit(task, task.ownPageId));
	await fixture.unshare(task.pageId);
	await Promise.all([workflows.resume(lost.token), workflows.resume(kept.token)]);
	expect((await workflows.result(lost.runId)).outcome).toMatchObject({ code: "REFUSED" });
	expect((await workflows.result(kept.runId)).outcome).toMatchObject({ code: "committed" });
	expect(fixture.page(task.pageId)).toEqual(DRAFT);
	expect(fixture.page(task.ownPageId)).toEqual(FINAL);
});

test("another organization: a change in one does not reach the other, and neither does a run", async () => {
	const [bobs, oscars] = [await fixture.bobsTask(), await fixture.oscarsTask()];
	const acme = await workflows.startPaused(edit(bobs, bobs.pageId));
	const globex = await workflows.startPaused(edit(oscars, oscars.pageId, "Globex"));
	const crossing = await workflows.startPaused(edit(bobs, oscars.pageId, "taken"));
	await workflows.resume(crossing.token);
	expect(await workflows.result(crossing.runId)).toMatchObject({
		checkedBeforePause: "REFUSED",
		outcome: { code: "REFUSED" },
	});
	expect(fixture.page(oscars.pageId)).toEqual(DRAFT);
	// Disables Acme's "writer". Globex has an agent with the same ID.
	await fixture.enableAgent(false);
	try {
		await Promise.all([workflows.resume(acme.token), workflows.resume(globex.token)]);
		expect((await workflows.result(acme.runId)).outcome).toMatchObject({ code: "REFUSED" });
		expect((await workflows.result(globex.runId)).outcome).toMatchObject({ code: "committed" });
	} finally {
		await fixture.enableAgent(true);
	}
	expect(fixture.page(bobs.pageId)).toEqual(DRAFT);
	expect(fixture.page(oscars.pageId)).toEqual({ title: "Globex", version: "2" });
});

test("retried after a commit: one effect, and the original receipt", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	stage = loseFirstAnswer();
	await workflows.resume(run.token);
	const { outcome } = await workflows.result(run.runId);
	expect(calls.map(({ attempt, outcome: { code } }) => [attempt, code])).toEqual([
		[1, "committed"],
		[2, "replayed"],
	]);
	const [first, second] = calls;
	expect(second?.toolCallId).toBe(first?.toolCallId as string);
	expect(first?.outcome.receiptId).toBeString();
	expect(outcome).toEqual(second?.outcome as EditOutcome);
	expect(outcome?.receiptId).toBe(first?.outcome.receiptId as string);
	expect(fixture.receipts(task.pageId)).toEqual([outcome?.receiptId as string]);
	expect(fixture.page(task.pageId)).toEqual(FINAL);
	expect(await eventTypes(run.runId)).toContain("step_retrying");
});

test("retried after a commit and a lost role: the receipt replays, and a new edit is refused", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	const next = await workflows.startPaused(edit(task, task.pageId, "newer"));
	stage = loseFirstAnswer(() => fixture.unshare(task.pageId));
	await workflows.resume(run.token);
	const { outcome } = await workflows.result(run.runId);
	expect(outcome).toMatchObject({ code: "replayed" });
	expect(outcome?.receiptId).toBe(calls[0]?.outcome.receiptId as string);
	stage = undefined;
	await workflows.resume(next.token);
	const refused = await workflows.result(next.runId);
	expect(refused.outcome).toMatchObject({ code: "REFUSED" });
	// Another workflow run is another invocation, never a replay of the first one.
	expect(refused.outcome?.toolCallId).not.toBe(outcome?.toolCallId as string);
	expect(fixture.page(task.pageId)).toEqual(FINAL);
	expect(fixture.receipts(task.pageId)).toEqual([outcome?.receiptId as string]);
});

test("retried after a commit and a stopped run: refused, but settled as committed", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	stage = loseFirstAnswer(() => task.stop());
	await workflows.resume(run.token);
	expect((await workflows.result(run.runId)).outcome).toMatchObject({
		code: "REFUSED",
		settled: "receipt",
	});
	expect(fixture.page(task.pageId)).toEqual(FINAL);
	expect(fixture.receipts(task.pageId)).toEqual([calls[0]?.outcome.receiptId as string]);
});

test("retried after a failed write and a lost role: refused, and nothing was written", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	const log = spyOn(console, "error").mockImplementation(() => {});
	stage = async (attemptEdit, { attempt }) => {
		busy = attempt === 1;
		const outcome = await attemptEdit();
		if (attempt === 1) await fixture.unshare(task.pageId);
		return outcome;
	};
	try {
		await workflows.resume(run.token);
		// The first attempt passed its check and saved its update. The second one repeats that update
		// without a check, so only the transaction that writes can have refused it.
		expect((await workflows.result(run.runId)).outcome).toMatchObject({
			code: "REFUSED",
			settled: "void",
		});
	} finally {
		log.mockRestore();
	}
	expect(calls.map(({ outcome }) => outcome.code)).toEqual(["UNAVAILABLE", "REFUSED"]);
	expect(fixture.page(task.pageId)).toEqual(DRAFT);
	expect(fixture.receipts(task.pageId)).toEqual([]);
});

test("a credential that is gone fails the workflow without an edit", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId));
	fixture.credentials.delete(task.credentialRef);
	await workflows.resume(run.token);
	const failure = await workflows.result(run.runId).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(String((failure as Error | undefined)?.cause)).toContain("credential is not available");
	expect(fixture.page(task.pageId)).toEqual(DRAFT);
});

test("Workflow records the input and the outcome of a run, but not its credential", async () => {
	const task = await fixture.bobsTask();
	const run = await workflows.startPaused(edit(task, task.pageId, "a stored title"));
	await workflows.resume(run.token);
	await workflows.result(run.runId);
	const stored = JSON.stringify(await workflows.events(run.runId));
	// Unencrypted here, so the search below would find a credential.
	for (const value of [task.credentialRef, "a stored title", calls[0]?.outcome.receiptId])
		expect(stored).toContain(value as string);
	expect(stored).not.toContain(fixture.credentials.get(task.credentialRef) as string);
});

/** Runs a worker process with its own Workflow storage. */
function worker(name: string, action: WorkerOrders["action"], dieAfterEdit = false) {
	const { databaseFile, secret, credentials, directory } = fixture;
	const orders: WorkerOrders = {
		databaseFile,
		secret,
		dataDir: join(directory, name),
		credentials: Object.fromEntries(credentials),
		action,
		dieAfterEdit,
	};
	const child = Bun.spawn([process.execPath, join(import.meta.dir, "worker.ts")], {
		stdin: new Blob([JSON.stringify(orders)]),
		stdout: "pipe",
		stderr: "inherit",
	});
	const lines = (text: string) =>
		text
			.split("\n")
			.filter((line) => line.startsWith("{"))
			.map((line) => JSON.parse(line));
	return {
		/** Waits for the first message, then kills the process. */
		async killOncePaused(): Promise<{ runId: string }> {
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			let text = "";
			try {
				while (!text.includes("\n")) {
					const { done, value } = await reader.read();
					if (done) throw new Error("The worker ended before it paused");
					text += decoder.decode(value, { stream: true });
				}
			} finally {
				child.kill("SIGKILL");
				await child.exited;
			}
			return lines(text)[0];
		},
		async finished() {
			const messages = lines(await new Response(child.stdout).text());
			await child.exited;
			return { signal: child.signalCode, code: child.exitCode, messages };
		},
	};
}

test("the process dies while paused, access is lost, and a new process refuses the edit", async () => {
	const task = await fixture.bobsTask();
	const first = worker("died-paused", { kind: "start", edit: edit(task, task.pageId) });
	const { runId } = await first.killOncePaused();
	await fixture.unshare(task.pageId);
	const second = await worker("died-paused", { kind: "approve", runId }).finished();
	expect(second.code).toBe(0);
	expect(second.messages.at(-1)).toMatchObject({
		result: { checkedBeforePause: "ALLOWED", outcome: { code: "REFUSED" } },
	});
	expect(fixture.page(task.pageId)).toEqual(DRAFT);
	expect(fixture.receipts(task.pageId)).toEqual([]);
}, 60_000);

test("the process dies after the commit, and a new process replays the original receipt", async () => {
	const task = await fixture.bobsTask();
	const first = worker("died-committed", { kind: "start", edit: edit(task, task.pageId) });
	const { runId } = await first.killOncePaused();
	const killed = await worker("died-committed", { kind: "approve", runId }, true).finished();
	expect(killed.signal).toBe("SIGKILL");
	const [committed] = killed.messages;
	expect(committed).toMatchObject({ attempt: 1, outcome: { code: "committed" } });
	// Even though the role is gone by now, the retry may learn what already happened.
	await fixture.unshare(task.pageId);
	const last = await worker("died-committed", { kind: "continue", runId }).finished();
	expect(last.code).toBe(0);
	const { receiptId, toolCallId } = committed.outcome;
	expect(last.messages.at(-1).result.outcome).toEqual({ code: "replayed", receiptId, toolCallId });
	expect(fixture.receipts(task.pageId)).toEqual([receiptId]);
	expect(fixture.page(task.pageId)).toEqual(FINAL);
}, 60_000);
