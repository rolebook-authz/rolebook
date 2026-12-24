/**
 * `bun run demo`: the whole flow over real loopback HTTP, on a throwaway database inside `data/`.
 *
 * Starts the server on 127.0.0.1 (a free port), migrates and seeds, signs Alice and Bob in through
 * Better Auth's real handler (keeping their cookies), then: Bob cannot read Alice's document; Alice
 * grants Bob viewer; Bob reads it; Alice revokes; Bob is denied again. Then Alice starts an agent run
 * on a folder; the agent renames a page through its tool; Alice stops the run; the next edit is
 * refused. Exits non-zero on any unexpected answer, and removes its database either way.
 */
import { randomUUID } from "node:crypto";
import { rmdirSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { runCli } from "../src/cli.js";
import { deriveKeys, SECRET_ENV } from "../src/config.js";
import { migrate } from "../src/migrate.js";
import {
	DATA_DIRECTORY_ENV,
	DATA_ROOT,
	databaseFileIn,
	resolveDataDirectory,
} from "../src/paths.js";
import { resetData } from "../src/reset.js";
import { SEED_USERS, seed } from "../src/seed.js";
import { serveExample } from "../src/server.js";

function check(label: string, condition: boolean, detail?: unknown): void {
	if (!condition) {
		throw new Error(
			`demo failed: ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`,
		);
	}
	console.log(`ok - ${label}`);
}

await runCli(async () => {
	const keys = deriveKeys(process.env[SECRET_ENV]);
	const dataDirectory = resolveDataDirectory({
		[DATA_DIRECTORY_ENV]: join(DATA_ROOT, `demo-${randomUUID()}`),
	});
	try {
		const running = await serveExample({
			databaseFile: databaseFileIn(dataDirectory),
			keys,
			port: 0,
		});
		try {
			console.log(`serving ${running.origin}`);
			await migrate(running.example);
			const seeded = await seed(running.example);
			const acme = seeded.organizations.acme;
			const documentId = seeded.documents.acmeRoadmap;
			const resource = { type: "document", id: documentId };

			const alice = new Agent(running.origin);
			const bob = new Agent(running.origin);
			await alice.signIn(SEED_USERS.alice.email, keys.seedPassword);
			await bob.signIn(SEED_USERS.bob.email, keys.seedPassword);
			check("Alice and Bob signed in through Better Auth", true);

			const before = await bob.readDocument(acme, documentId);
			check("Bob, an Acme member, cannot read Alice's document yet", before.status === 404, before);

			const granted = await alice.sharing<{ ok: boolean; code: string }>("sharing.execute", acme, {
				command: {
					kind: "grantRole",
					resource,
					subject: { type: "user", id: seeded.users.bob.id },
					role: "viewer",
					idempotencyKey: randomUUID(),
				},
			});
			check(
				"Alice grants Bob viewer",
				granted.status === 200 && granted.body.code === "APPLIED",
				granted,
			);

			const read = await bob.readDocument<{ document: { title: string } }>(acme, documentId);
			check(
				"Bob reads the document",
				read.status === 200 && read.body.document.title === "Acme roadmap",
				read,
			);

			const active = await bob.sharing<{ allowed: boolean }>("sharing.authorize", acme, {
				resource,
				action: "read",
			});
			check(
				"sharing.authorize allows the active viewer",
				active.status === 200 && active.body.allowed === true,
				active,
			);

			const revoked = await alice.sharing<{ ok: boolean; code: string }>("sharing.execute", acme, {
				command: {
					kind: "revokeMember",
					resource,
					subject: { type: "user", id: seeded.users.bob.id },
					idempotencyKey: randomUUID(),
				},
			});
			check("Alice revokes Bob", revoked.status === 200 && revoked.body.ok === true, revoked);

			const after = await bob.readDocument(acme, documentId);
			check("Bob is denied again", after.status === 404, after);
			const decision = await bob.sharing<{ allowed: boolean }>("sharing.authorize", acme, {
				resource,
				action: "read",
			});
			check(
				"sharing.authorize agrees",
				decision.status === 200 && decision.body.allowed === false,
				decision,
			);

			const jobId = randomUUID();
			const started = await alice.request<{ credential: string }>("/api/agent-runs", {
				organizationId: acme,
				body: { jobId, agentId: seeded.agents.writer, folderId: seeded.folders.launch },
			});
			check(
				"Alice starts an agent run on the Launch folder",
				started.status === 201,
				started.status,
			);
			const rename = (toolCallId: string, title: string) =>
				new Agent(running.origin).request<{ ok: boolean; status?: string; code?: string }>(
					"/api/agent/tools/rename_page",
					{
						origin: null,
						headers: { authorization: `Bearer ${started.body.credential}` },
						body: { toolCallId, pageId: seeded.pages.plan, title },
					},
				);
			const renamed = await rename("call-1", "Launch plan");
			check("the agent renames a page", renamed.body.status === "committed", renamed);
			const repeated = await rename("call-1", "Launch plan");
			check("a repeated tool call applies once", repeated.body.status === "replayed", repeated);
			const stopped = await alice.request<{ ok: boolean }>(`/api/agent-runs/${jobId}/stop`, {
				method: "POST",
				organizationId: acme,
			});
			check("Alice stops the run", stopped.body.ok === true, stopped);
			const refused = await rename("call-2", "Too late");
			check("the agent's next edit is refused", refused.body.code === "REFUSED", refused);
		} finally {
			await running.stop();
		}
	} finally {
		resetData({ dataDirectory, confirm: true });
		rmdirSync(dataDirectory);
	}
	console.log("demo passed");
});
