/**
 * Agent runs through the real app: jobs started over the owner's session, edits through the
 * `rename_page` tool handler, and the generic Sharing API that must refuse another run's evidence.
 */
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MutationReceipt, sharingTables } from "@rolebook/sharing-sqlite";
import * as queryModule from "@rolebook/sharing-sqlite/bun-query";
import type { RunUpdateResult } from "@rolebook/sharing/agent-runs";
import * as jobsModule from "../src/agent-runs/jobs.js";
import { pageDescriptor } from "../src/agent-runs/pages.js";
import { createFolder, createPage, setAgentEnabled } from "../src/agent-runs/seed.js";
import {
	API_AUDIENCE,
	type AgentStack,
	createAgentStack,
	RUN_AUDIENCE,
} from "../src/agent-runs/stack.js";
import { createPageTools } from "../src/agent-runs/tools.js";
import { Agent } from "../src/agent.js";
import { deriveKeys, loopbackOrigin } from "../src/config.js";
import { openExample, type Example } from "../src/example.js";
import { migrate, schemaSnapshot } from "../src/migrate.js";
import { type SeedResult, SEED_USERS, seed } from "../src/seed.js";

const ORIGIN = loopbackOrigin(8787);
const keys = deriveKeys(randomBytes(48).toString("base64url"));
const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-hono-agent-runs-")));

let example: Example;
let seeded: SeedResult;
let stack: AgentStack;
let acme: string;
let alice: Agent;
let bob: Agent;
/** Each test edits its own folder. */
let folderId: string;
let pageId: string;

type Started = { ok: boolean; code?: string; run: { runId: string }; credential: string };
type Tool = { ok: boolean; status?: string; code?: string };

const client = () => new Agent(ORIGIN, (request) => example.app.fetch(request));
async function signedIn(user: keyof typeof SEED_USERS) {
	const session = client();
	await session.signIn(SEED_USERS[user].email, keys.seedPassword);
	return session;
}
const startJob = (owner: Agent, jobId: string = randomUUID(), folder = folderId) =>
	owner.request<Started>("/api/agent-runs", {
		organizationId: acme,
		body: { jobId, agentId: seeded.agents.writer, folderId: folder },
	});
async function start(owner: Agent, jobId: string = randomUUID()) {
	const response = await startJob(owner, jobId);
	expect(response.status).toBe(201);
	return { jobId, runId: response.body.run.runId, credential: response.body.credential };
}
const stop = (owner: Agent, jobId: string) =>
	owner.request<Tool>(`/api/agent-runs/${jobId}/stop`, { method: "POST", organizationId: acme });
const asAgent = <T>(path: string, token: string, body: unknown) =>
	client().request<T>(path, { body, origin: null, headers: { authorization: `Bearer ${token}` } });
const rename = async (credential: string, toolCallId: string, title: string, page = pageId) =>
	(
		await asAgent<Tool>("/api/agent/tools/rename_page", credential, {
			toolCallId,
			pageId: page,
			title,
		})
	).body;
const settle = async (credential: string, toolCallId: string) =>
	(await asAgent<{ status: string }>("/api/agent/tools/settle", credential, { toolCallId })).body;
const pageNow = (id = pageId) =>
	example.database
		.query<{ title: string; version: string }, [string]>(
			"SELECT title, version FROM page WHERE id = ?",
		)
		.get(id);
const newPage = (title: string, owner = seeded.users.alice.id, folder = folderId) =>
	createPage(stack, { organizationId: acme, folderId: folder, ownerId: owner, title });

/** Commits a cancellation as `stopRun` does first, while the run in Rolebook is not stopped yet. */
const cancelOnly = (jobId: string) => {
	const cancelled = example.database.run(
		"UPDATE agent_job SET cancelled_at = ? WHERE organization_id = ? AND id = ?",
		[new Date().toISOString(), acme, jobId],
	);
	expect(cancelled.changes).toBe(1);
};
/** Runs `work` while another connection holds SQLite's write lock. */
async function whileBusy<T>(work: () => Promise<T>): Promise<T> {
	example.database.exec("BEGIN IMMEDIATE");
	try {
		return await work();
	} finally {
		example.database.exec("ROLLBACK");
	}
}
/** Runs `work` while SQLite fails every write that `event` names, for example `INSERT ON page`. */
async function whileFailing<T>(event: string, work: () => Promise<T>): Promise<T> {
	example.database.exec(
		`CREATE TRIGGER fail_write BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
	);
	try {
		return await work();
	} finally {
		example.database.exec("DROP TRIGGER fail_write");
	}
}
/** Runs `work` with every helper on a second example over the same file, whose stack is not started. */
async function onColdExample(work: () => Promise<void>): Promise<void> {
	const warm = example;
	example = await openExample({ databaseFile: warm.databaseFile, origin: ORIGIN, keys });
	try {
		await work();
	} finally {
		await example.close();
		example = warm;
	}
}
/** What `work` reported as internal errors of agent runs. */
async function reportedDuring(work: () => Promise<void>): Promise<unknown[]> {
	const log = spyOn(console, "error").mockImplementation(() => {});
	try {
		await work();
		return log.mock.calls
			.filter(([message]) => message === "agent run internal error")
			.map(([, error]) => error);
	} finally {
		log.mockRestore();
	}
}
type Update = () => Promise<RunUpdateResult<MutationReceipt>>;
/** The real tools over the real runs, with a test's own step around each `run.update()`. */
const toolsAround = (around: (update: Update) => ReturnType<Update>) =>
	createPageTools(
		stack.executor,
		{
			...stack.runs,
			async bind(credential) {
				const bound = await stack.runs.bind(credential);
				if (!bound.ok) return bound;
				const { run } = bound;
				return {
					ok: true,
					run: { ...run, update: (id, input) => around(() => run.update(id, input)) },
				};
			},
		},
		(error) => {
			throw error;
		},
	);

beforeAll(async () => {
	example = await openExample({ databaseFile: join(directory, "app.db"), origin: ORIGIN, keys });
	await migrate(example);
	const schema = schemaSnapshot(example);
	await migrate(example);
	expect(schemaSnapshot(example)).toBe(schema);
	seeded = await seed(example);
	stack = await example.agentStack();
	acme = seeded.organizations.acme;
	alice = await signedIn("alice");
	bob = await signedIn("bob");
});
beforeEach(async () => {
	folderId = await createFolder(stack, acme, "Drafts");
	pageId = await newPage("draft");
});
afterAll(async () => {
	await example?.close();
	rmSync(directory, { recursive: true, force: true });
});

test("the agent renames a page of its folder through the tool, and nothing else", async () => {
	const { credential } = await start(alice);
	const elsewhere = await newPage(
		"elsewhere",
		seeded.users.alice.id,
		await createFolder(stack, acme, "Other"),
	);
	// Bob's page is in the folder, but the agent acts with Alice's access, and she has none to it.
	const bobs = await newPage("Bob's", seeded.users.bob.id);
	expect(await rename(credential, "call-1", "final")).toEqual({ ok: true, status: "committed" });
	expect(pageNow()).toEqual({ title: "final", version: "2" });
	for (const page of [elsewhere, bobs, randomUUID()])
		expect(await rename(credential, `call-${page}`, "taken", page)).toEqual({
			ok: false,
			code: "REFUSED",
		});
	expect(pageNow(elsewhere)).toEqual({ title: "elsewhere", version: "1" });
	expect(pageNow(bobs)).toEqual({ title: "Bob's", version: "1" });
	const seen = await alice.request<{ page: { title: string } }>(`/api/pages/${pageId}`, {
		organizationId: acme,
	});
	expect(seen.body.page.title).toBe("final");
});

test("a repeated tool call replays, and a reused ID with other arguments conflicts", async () => {
	const { credential } = await start(alice);
	await rename(credential, "call-1", "final");
	expect(await rename(credential, "call-1", "final")).toEqual({ ok: true, status: "replayed" });
	expect(await rename(credential, "call-1", "changed")).toEqual({ ok: false, code: "CONFLICT" });
	expect(pageNow()).toEqual({ title: "final", version: "2" });
	expect(await settle(credential, "call-1")).toEqual({ status: "receipt" });
	const both = await Promise.all([
		rename(credential, "call-2", "again"),
		rename(credential, "call-2", "again"),
	]);
	expect(both.map(({ status }) => status).toSorted()).toEqual(["committed", "replayed"]);
	expect(pageNow()).toEqual({ title: "again", version: "3" });
});

test("a call whose page changed since it was saved is settled, and a new call applies", async () => {
	const { credential } = await start(alice);
	await rename(credential, "call-1", "final");
	// As if a crash had left a call saved for version 1, before "call-1" moved the page to version 2.
	example.database.run(
		"INSERT INTO agent_invocation SELECT organization_id, run_id, 'call-2', ?, page_update, NULL FROM agent_invocation WHERE organization_id = ? AND tool_call_id = 'call-1' AND page_update LIKE ?",
		[randomUUID(), acme, `%${pageId}%`],
	);
	expect(await rename(credential, "call-2", "final")).toEqual({ ok: false, code: "UNAVAILABLE" });
	expect(await settle(credential, "call-2")).toEqual({ status: "void" });
	expect(await rename(credential, "call-2", "final")).toEqual({ ok: false, code: "OUTCOME_VOID" });
	expect(pageNow()).toEqual({ title: "final", version: "2" });
	expect(await rename(credential, "call-3", "newer")).toMatchObject({ status: "committed" });
});

test("a repeated start returns the same run, and replaces its credential", async () => {
	const first = await start(alice);
	const again = await start(alice, first.jobId);
	expect(again.runId).toBe(first.runId);
	expect(await rename(first.credential, "call-1", "final")).toEqual({ ok: false, code: "REFUSED" });
	expect(await rename(again.credential, "call-1", "final")).toMatchObject({ ok: true });
	const other = await createFolder(stack, acme, "Other");
	for (const conflicting of [
		await startJob(alice, first.jobId, other),
		await startJob(bob, first.jobId),
	]) {
		expect(conflicting.status).toBe(409);
		expect(conflicting.body).toEqual({ ok: false, code: "CONFLICT" } as never);
	}
});

test("the application authenticates the run: no other credential works", async () => {
	const { runId, credential } = await start(alice);
	const body = { toolCallId: "call-1", pageId, title: "final" };
	expect((await client().request("/api/agent/tools/rename_page", { body })).status).toBe(401);
	// The owner's session is not a run credential, and neither is the run's name or the agent's key.
	expect((await alice.request("/api/agent/tools/rename_page", { body })).status).toBe(401);
	for (const token of [runId, seeded.agentKeys.writer, `${credential}x`])
		expect(await rename(token, "call-1", "final")).toEqual({ ok: false, code: "REFUSED" });
	expect(pageNow()).toEqual({ title: "draft", version: "1" });
});

test("stopping one run refuses its next edit and leaves the other run usable", async () => {
	const first = await start(alice);
	const second = await start(alice);
	await rename(first.credential, "call-1", "one");
	expect((await stop(bob, first.jobId)).status).toBe(409);
	expect((await stop(alice, first.jobId)).body).toEqual({ ok: true, code: "APPLIED" });
	expect((await stop(alice, first.jobId)).body).toEqual({ ok: true, code: "APPLIED" });
	// A stopped job refuses even a repeat of a committed call. `settle` still finds its receipt.
	expect(await rename(first.credential, "call-1", "one")).toEqual({ ok: false, code: "REFUSED" });
	expect(await settle(first.credential, "call-1")).toEqual({ status: "receipt" });
	expect(await rename(first.credential, "call-2", "two")).toEqual({ ok: false, code: "REFUSED" });
	expect(pageNow()).toEqual({ title: "one", version: "2" });
	expect(await rename(second.credential, "call-2", "two")).toEqual({
		ok: true,
		status: "committed",
	});
	expect((await startJob(alice, first.jobId)).status).toBe(409);
});

test("a partly completed stop refuses new edits, settles earlier ones and can be repeated", async () => {
	const { jobId, credential } = await start(alice);
	expect(await rename(credential, "call-1", "one")).toEqual({ ok: true, status: "committed" });
	// As if `stopRun` had cancelled the job, and then failed before Rolebook stopped the run.
	cancelOnly(jobId);
	expect(await rename(credential, "call-1", "one")).toEqual({ ok: false, code: "REFUSED" });
	expect(await rename(credential, "call-2", "two")).toEqual({ ok: false, code: "REFUSED" });
	expect(pageNow()).toEqual({ title: "one", version: "2" });
	expect(await settle(credential, "call-1")).toEqual({ status: "receipt" });
	expect((await stop(alice, jobId)).body).toEqual({ ok: true, code: "APPLIED" });
});

test("a cancellation between two attempts of one call ends its retries", async () => {
	const { jobId, credential } = await start(alice);
	let attempts = 0;
	const tools = toolsAround(async (update) => {
		attempts += 1;
		const result = await whileBusy(update);
		expect(result).toMatchObject({ ok: false, code: "UNAVAILABLE" });
		cancelOnly(jobId);
		return result;
	});
	const input = { toolCallId: "call-1", pageId, title: "late" };
	expect(await tools.renamePage(credential, input)).toEqual({ ok: false, code: "REFUSED" });
	expect(attempts).toBe(1);
	expect(pageNow()).toEqual({ title: "draft", version: "1" });
	expect(await settle(credential, "call-1")).toEqual({ status: "void" });
	expect((await stop(alice, jobId)).body).toEqual({ ok: true, code: "APPLIED" });
});

test("a cancellation after the last check is refused by the transaction that writes", async () => {
	const { jobId, credential } = await start(alice);
	const other = await start(alice);
	const results: Awaited<ReturnType<Update>>[] = [];
	const tools = toolsAround(async (update) => {
		// The tool has read the job as active, and Rolebook still has a live run.
		cancelOnly(jobId);
		const result = await update();
		results.push(result);
		return result;
	});
	const input = { toolCallId: "call-1", pageId, title: "late" };
	expect(await tools.renamePage(credential, input)).toEqual({ ok: false, code: "REFUSED" });
	expect(results).toEqual([
		{ ok: false, code: "REFUSED", attemptHandle: expect.any(String) as never },
	]);
	expect(pageNow()).toEqual({ title: "draft", version: "1" });
	expect(await settle(credential, "call-1")).toEqual({ status: "void" });
	// Another run is fenced by its own job only.
	expect(await rename(other.credential, "call-1", "other")).toMatchObject({ ok: true });
});

test("a committed edit whose attempt handle is not saved answers UNAVAILABLE, then replays", async () => {
	const { credential } = await start(alice);
	const saved = () =>
		example.database
			.query<{ invocation_id: string; attempt_handle: string | null }, [string]>(
				"SELECT invocation_id, attempt_handle FROM agent_invocation WHERE page_update LIKE ?",
			)
			.all(`%${pageId}%`);
	expect(
		await whileFailing("UPDATE OF attempt_handle ON agent_invocation", () =>
			rename(credential, "call-1", "final"),
		),
	).toEqual({ ok: false, code: "UNAVAILABLE" });
	expect(pageNow()).toEqual({ title: "final", version: "2" });
	const [invocation, ...others] = saved();
	expect(others).toEqual([]);
	expect(invocation?.attempt_handle).toBeNull();
	expect(await settle(credential, "call-1")).toEqual({ status: "unavailable" });

	expect(await rename(credential, "call-1", "final")).toEqual({ ok: true, status: "replayed" });
	expect(saved()).toEqual([
		{ invocation_id: String(invocation?.invocation_id), attempt_handle: expect.any(String) },
	]);
	expect(pageNow()).toEqual({ title: "final", version: "2" });
	expect(await settle(credential, "call-1")).toEqual({ status: "receipt" });
});

test("a failure of the application's own storage answers UNAVAILABLE, and the call can be repeated", async () => {
	const unavailable = { ok: false, code: "UNAVAILABLE" };
	const jobId = randomUUID();
	const failedStarts = [
		await whileBusy(() => startJob(alice, jobId)),
		await whileFailing("INSERT ON agent_job", () => startJob(alice, jobId)),
		await whileFailing("UPDATE OF credential_digest ON agent_job", () => startJob(alice, jobId)),
	];
	for (const failed of failedStarts)
		expect(failed).toEqual({ status: 409, body: unavailable as never });
	const { credential } = await start(alice, jobId);

	expect(
		await whileFailing("INSERT ON agent_invocation", () => rename(credential, "call-1", "final")),
	).toEqual(unavailable as never);
	example.database.exec("ALTER TABLE agent_invocation RENAME TO agent_invocation_away");
	try {
		expect(await rename(credential, "call-1", "final")).toEqual(unavailable as never);
		expect(await settle(credential, "call-1")).toEqual({ status: "unavailable" });
	} finally {
		example.database.exec("ALTER TABLE agent_invocation_away RENAME TO agent_invocation");
	}
	expect(pageNow()).toEqual({ title: "draft", version: "1" });
	expect(await rename(credential, "call-1", "final")).toMatchObject({ status: "committed" });

	for (const failed of [
		await whileBusy(() => stop(alice, jobId)),
		await whileFailing("UPDATE OF cancelled_at ON agent_job", () => stop(alice, jobId)),
	])
		expect(failed).toEqual({ status: 409, body: unavailable as never });
	expect((await stop(alice, jobId)).body).toEqual({ ok: true, code: "APPLIED" });
});

test("a stack that cannot start answers UNAVAILABLE, and starts once storage recovers", async () => {
	const { jobId, credential } = await start(alice);
	const nextJobId = randomUUID();
	const edit = { toolCallId: "call-1", pageId, title: "final" };
	const failure = new Error("unable to open database file");
	await onColdExample(async () => {
		const reported = await reportedDuring(async () => {
			const failing = spyOn(queryModule, "createBunSqliteQueryExecutor").mockImplementation(() => {
				throw failure;
			});
			try {
				const unavailable = { ok: false, code: "UNAVAILABLE" } as never;
				expect(await startJob(alice, nextJobId)).toEqual({ status: 409, body: unavailable });
				expect(await stop(alice, jobId)).toEqual({ status: 409, body: unavailable });
				expect(await asAgent("/api/agent/tools/rename_page", credential, edit)).toEqual({
					status: 200,
					body: unavailable,
				});
				expect(
					await asAgent("/api/agent/tools/settle", credential, { toolCallId: "call-1" }),
				).toEqual({ status: 200, body: { status: "unavailable" } });
				// Refused before the stack is needed, so it reports nothing.
				expect((await stop(alice, "not.an.id")).status).toBe(404);
			} finally {
				failing.mockRestore();
			}
		});
		// Once for each of the four calls: every one tried to start the stack again.
		expect(reported).toHaveLength(4);
		for (const error of reported) expect(error).toBe(failure);
		expect(pageNow()).toEqual({ title: "draft", version: "1" });

		await start(alice, nextJobId);
		expect(await rename(credential, "call-1", "final")).toEqual({ ok: true, status: "committed" });
		expect(await settle(credential, "call-1")).toEqual({ status: "receipt" });
		expect((await stop(alice, jobId)).body).toEqual({ ok: true, code: "APPLIED" });
	});
});

test("a closed example is not reported as unavailable storage", async () => {
	const { credential } = await start(alice);
	await onColdExample(async () => {
		await example.close();
		const reported = await reportedDuring(async () => {
			for (const [tool, body] of [
				["rename_page", { toolCallId: "call-1", pageId, title: "final" }],
				["settle", { toolCallId: "call-1" }],
			] as const)
				expect(await asAgent(`/api/agent/tools/${tool}`, credential, body)).toEqual({
					status: 500,
					body: { error: { code: "INTERNAL", message: "Internal error" } },
				});
		});
		expect(reported).toEqual([]);
	});
});

test("an update that does not name its run is rolled back", async () => {
	const { credential } = await start(alice);
	// The real stack, except that nothing names the run of an update for `assertJobActive`.
	const unfenced = spyOn(jobsModule, "fenceCancellation").mockImplementation(
		(authority) => authority,
	);
	let broken: AgentStack;
	try {
		broken = await createAgentStack({
			databaseFile: example.databaseFile,
			origin: ORIGIN,
			keys,
			getContext: async () => undefined,
		});
	} finally {
		unfenced.mockRestore();
	}
	try {
		const reported = await reportedDuring(async () => {
			expect(
				await broken.tools.renamePage(credential, { toolCallId: "call-1", pageId, title: "final" }),
			).toEqual({ ok: false, code: "UNAVAILABLE" });
		});
		expect(reported.map(String)).toContain("Error: The update does not name its run");
	} finally {
		await broken.close();
	}
	expect(pageNow()).toEqual({ title: "draft", version: "1" });
	// The same saved call commits once the run is named, so nothing else refused it.
	expect(await rename(credential, "call-1", "final")).toEqual({ ok: true, status: "committed" });
});

test("a malformed job ID is refused, and each kind of credential has its own digest", async () => {
	for (const jobId of ["not.an.id", "a".repeat(129)])
		expect(await stop(alice, jobId)).toEqual({
			status: 404,
			body: { error: { code: "NOT_FOUND_OR_DENIED", message: "Not found or denied" } } as never,
		});
	const secret = randomBytes(32).toString("base64url");
	expect(jobsModule.secretDigest("agent-api-key-digest", secret)).not.toBe(
		jobsModule.secretDigest("run-credential-digest", secret),
	);
});

test("disabling the agent refuses new edits in every run", async () => {
	const credentials = [(await start(alice)).credential, (await start(alice)).credential];
	await setAgentEnabled(stack, acme, seeded.agents.writer, false);
	try {
		for (const credential of credentials)
			expect(await rename(credential, "call-1", "final")).toEqual({
				ok: false,
				code: "REFUSED",
			});
		expect(pageNow()).toEqual({ title: "draft", version: "1" });
	} finally {
		await setAgentEnabled(stack, acme, seeded.agents.writer, true);
	}
	expect(await rename(credentials[0] as string, "call-1", "final")).toMatchObject({ ok: true });
});

test("the run ends with its owner's access: a revoked role, then a removed member", async () => {
	const share = (kind: "grantRole" | "revokeMember") =>
		alice.request<Tool>("/api/page-sharing/v1/sharing.execute", {
			organizationId: acme,
			body: {
				command: {
					kind,
					resource: { type: "page", id: pageId },
					subject: { type: "user", id: seeded.users.bob.id },
					...(kind === "grantRole" && { role: "editor" }),
					idempotencyKey: randomUUID(),
				},
			},
		});
	expect((await share("grantRole")).body).toMatchObject({ ok: true });
	const { credential } = await start(bob);
	expect(await rename(credential, "call-1", "one")).toMatchObject({ status: "committed" });
	expect((await share("revokeMember")).body).toMatchObject({ ok: true });
	expect(await rename(credential, "call-2", "two")).toEqual({ ok: false, code: "REFUSED" });

	const bobs = await newPage("Bob's", seeded.users.bob.id);
	expect(await rename(credential, "call-3", "three", bobs)).toMatchObject({ status: "committed" });
	const removed = await alice.request("/api/auth/organization/remove-member", {
		body: { memberIdOrEmail: SEED_USERS.bob.email, organizationId: acme },
	});
	expect(removed.status).toBe(200);
	try {
		expect(await rename(credential, "call-4", "four", bobs)).toEqual({
			ok: false,
			code: "REFUSED",
		});
		expect(pageNow(bobs)).toEqual({ title: "three", version: "2" });
	} finally {
		await example.auth.api.addMember({
			body: { organizationId: acme, userId: seeded.users.bob.id, role: "member" },
		});
	}
	expect(pageNow()).toEqual({ title: "one", version: "2" });
});

test("another run's selector or handle is refused by the facade and the generic HTTP routes", async () => {
	const first = await start(alice);
	const second = await start(alice);
	const bind = async (credential: string) => {
		const bound = await stack.runs.bind(credential);
		if (!bound.ok) throw new Error(bound.code);
		return bound.run;
	};
	const [mine, theirs] = [await bind(first.credential), await bind(second.credential)];
	// The very same page, invocation ID and update in both runs, in both of the states an attempt
	// can be left in: committed, and uncertain with nothing written.
	const owner = example.database
		.query<{ incarnation_id: string }, [string]>(
			`SELECT incarnation_id FROM ${sharingTables(pageDescriptor).owner} WHERE resource_id = ?`,
		)
		.get(pageId);
	const update = (version: number) => ({
		resource: { type: "page", id: pageId },
		action: "update",
		incarnationId: String(owner?.incarnation_id),
		expectedVersion: String(version),
		postVersion: String(version + 1),
		patch: { title: `title ${version}` },
	});
	const committed = await mine.update("call-1", update(1));
	expect(committed).toMatchObject({ ok: true, status: "committed" });
	example.database.exec("BEGIN IMMEDIATE");
	let uncertain: typeof committed;
	try {
		uncertain = await mine.update("call-2", update(2));
	} finally {
		example.database.exec("ROLLBACK");
	}
	expect(uncertain).toMatchObject({ ok: false, code: "UNAVAILABLE" });

	/** The generic page Sharing API, as the agent itself, with its own API key. */
	const generic = <T>(operation: string, body: unknown, token = seeded.agentKeys.writer) =>
		asAgent<T>(`/api/page-sharing/v1/sharing.delegated.${operation}`, token, body);
	const attempts = [
		["call-1", update(1), committed.attemptHandle],
		["call-2", update(2), uncertain.attemptHandle],
	] as const;
	for (const [invocationId, original, handle] of attempts) {
		if (handle === undefined) throw new Error("Missing handle");
		expect(await theirs.recover(invocationId, original, handle)).toEqual({ status: "unavailable" });
		const intent = { ...original, idempotencyKey: invocationId };
		const resolved = await generic("resolveOutcome", { attemptHandle: handle, intent });
		expect(resolved).toEqual({ status: 200, body: { status: "unavailable" } });
	}
	const check = (grantId: string, audience: string, token?: string) =>
		generic<{ code: string }>(
			"check",
			{
				dispatch: {
					grantId,
					audience,
					representedSubject: { type: "user", id: seeded.users.alice.id },
				},
				resource: { type: "page", id: pageId },
				permission: "page:read",
			},
			token,
		);
	for (const runId of [first.runId, second.runId]) {
		for (const audience of [RUN_AUDIENCE, API_AUDIENCE])
			expect(await check(runId, audience)).toEqual({ status: 200, body: { code: "REFUSED" } });
		expect((await generic<Tool>("revoke", { grantId: runId })).body).toEqual({
			ok: false,
			code: "REFUSED",
		});
	}
	// A run credential is not accepted on the generic routes at all.
	expect((await check(first.runId, RUN_AUDIENCE, first.credential)).status).toBe(401);

	// The same routes do serve a grant that Alice issued for them, so the refusals are about runs.
	const now = Date.now();
	const issued = await alice.request<{ ok: boolean; grantId: string }>(
		"/api/page-sharing/v1/sharing.delegated.issueRoot",
		{
			organizationId: acme,
			body: {
				delegate: { type: "agent", id: seeded.agents.writer },
				audience: API_AUDIENCE,
				maxOnwardHops: 0,
				idempotencyKey: randomUUID(),
				bounds: {
					operations: [
						{ profile: "check", permission: "page:read", fields: { resourceWide: true } },
					],
					modes: ["check"],
					anchors: [
						{
							resource: { type: "page", id: pageId },
							incarnationId: String(owner?.incarnation_id),
							appliesTo: "self",
						},
					],
					notBefore: now - 1_000,
					expiresAt: now + 60_000,
				},
			},
		},
	);
	expect(issued.body).toMatchObject({ ok: true });
	expect((await check(issued.body.grantId, API_AUDIENCE)).body).toMatchObject({ code: "ALLOWED" });

	// None of it voided the first run's attempt or changed the page: its owner still settles both.
	expect(pageNow()).toEqual({ title: "title 1", version: "2" });
	expect(await mine.recover("call-1", update(1), attempts[0][2] as never)).toMatchObject({
		status: "receipt",
	});
	expect(await mine.update("call-2", update(2))).toMatchObject({ status: "committed" });
	expect(await theirs.check({ resource: update(1).resource, permission: "page:read" })).toEqual({
		allowed: true,
		code: "ALLOWED",
	});
});
