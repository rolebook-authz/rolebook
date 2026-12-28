/** Two synthetic organizations in one temporary database, and the ways the tests take access away. */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOURNAL_PREFIX } from "../../examples/sharing-hono-sqlite/src/agent-runs/pages.js";
import {
	createAgent,
	createFolder,
	createPage,
	setAgentEnabled,
} from "../../examples/sharing-hono-sqlite/src/agent-runs/seed.js";
import { Agent } from "../../examples/sharing-hono-sqlite/src/agent.js";
import { deriveKeys, loopbackOrigin } from "../../examples/sharing-hono-sqlite/src/config.js";
import { openExample } from "../../examples/sharing-hono-sqlite/src/example.js";
import { migrate } from "../../examples/sharing-hono-sqlite/src/migrate.js";
import { seed, SEED_USERS } from "../../examples/sharing-hono-sqlite/src/seed.js";

const ORIGIN = loopbackOrigin(8787);
const WRITER = "writer";

/** Opens the example over an existing or new database. Its secret is random and lives in memory. */
export const openRolebook = (databaseFile: string, secret: string) =>
	openExample({ databaseFile, origin: ORIGIN, keys: deriveKeys(secret) });

export async function createFixture() {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-workflow-")));
	const databaseFile = join(directory, "app.db");
	const secret = randomBytes(48).toString("base64url");
	let opened: Awaited<ReturnType<typeof openRolebook>> | undefined;
	async function close() {
		try {
			await opened?.close();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
	try {
		const example = await openRolebook(databaseFile, secret);
		opened = example;
		return await seedFixture(example, databaseFile, secret, directory, close);
	} catch (error) {
		await close();
		throw error;
	}
}

async function seedFixture(
	example: Awaited<ReturnType<typeof openRolebook>>,
	databaseFile: string,
	secret: string,
	directory: string,
	close: () => Promise<void>,
) {
	await migrate(example);
	const { organizations, users } = await seed(example);
	const stack = await example.agentStack();
	// Both organizations have an agent with the same ID.
	await createAgent(stack, organizations.globex, WRITER);
	const alice = new Agent(ORIGIN, (request) => example.app.fetch(request));
	await alice.signIn(SEED_USERS.alice.email, example.keys.seedPassword);

	/** The application's secret storage. Workflow only ever sees the keys of this map. */
	const credentials = new Map<string, string>();

	const { acme, globex } = organizations;
	/** Alice owns the page, and Bob may edit it. */
	const share = async (kind: "grantRole" | "revokeMember", pageId: string) => {
		const { body } = await alice.request<{ ok: boolean }>("/api/page-sharing/v1/sharing.execute", {
			organizationId: acme,
			body: {
				command: {
					kind,
					resource: { type: "page", id: pageId },
					subject: { type: "user", id: users.bob.id },
					...(kind === "grantRole" && { role: "editor" }),
					idempotencyKey: randomUUID(),
				},
			},
		});
		if (!body.ok) throw new Error(`${kind} failed: ${JSON.stringify(body)}`);
	};
	/** Starts a real agent run for one task of `ownerId` and stores its credential. */
	const startJob = async (tenantId: string, ownerId: string, folderId: string) => {
		const owner = { tenantId, actor: { type: "user", id: ownerId } };
		const jobId = randomUUID();
		const started = await stack.jobs.startRun(owner, { jobId, agentId: WRITER, folderId });
		if (!started.ok) throw new Error(`The run did not start: ${started.code}`);
		const credentialRef = randomUUID();
		credentials.set(credentialRef, started.credential);
		return {
			credentialRef,
			async stop() {
				const stopped = await stack.jobs.stopRun(owner, jobId);
				if (!stopped.ok) throw new Error(`The run did not stop: ${stopped.code}`);
			},
		};
	};
	return {
		directory,
		databaseFile,
		secret,
		example,
		stack,
		credentials,
		/** Bob's task in Acme, on a page that Alice shares with him and on one of his own. */
		async bobsTask() {
			const folderId = await createFolder(stack, acme, "Drafts");
			const page = (ownerId: string) =>
				createPage(stack, { organizationId: acme, folderId, ownerId, title: "draft" });
			const [pageId, ownPageId] = [await page(users.alice.id), await page(users.bob.id)];
			await share("grantRole", pageId);
			return {
				tenantId: acme,
				pageId,
				ownPageId,
				...(await startJob(acme, users.bob.id, folderId)),
			};
		},
		/** Oscar's task in Globex, for the agent that has the same ID there. */
		async oscarsTask() {
			const folderId = await createFolder(stack, globex, "Drafts");
			const ownerId = users.oscar.id;
			const pageId = await createPage(stack, {
				organizationId: globex,
				folderId,
				ownerId,
				title: "draft",
			});
			return { pageId, ...(await startJob(globex, ownerId, folderId)) };
		},
		unshare: (pageId: string) => share("revokeMember", pageId),
		enableAgent: (enabled: boolean) => setAgentEnabled(stack, acme, WRITER, enabled),
		async removeBob() {
			const { status } = await alice.request("/api/auth/organization/remove-member", {
				body: { memberIdOrEmail: SEED_USERS.bob.email, organizationId: acme },
			});
			if (status !== 200) throw new Error(`remove-member answered ${status}`);
		},
		async addBob() {
			await example.auth.api.addMember({
				body: { organizationId: acme, userId: users.bob.id, role: "member" },
			});
		},
		page: (pageId: string) =>
			example.database
				.query<{ title: string; version: string }, [string]>(
					"SELECT title, version FROM page WHERE id = ?",
				)
				.get(pageId),
		/** Every receipt that Rolebook stored for the page. */
		receipts: (pageId: string) =>
			example.database
				.query<{ receipt_id: string }, [string]>(
					`SELECT receipt_id FROM ${JOURNAL_PREFIX}_receipt_v1 WHERE instr(result || metadata, ?) > 0`,
				)
				.all(pageId)
				.map((row) => row.receipt_id),
		close,
	};
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;
