/**
 * "Make your first change" in the README, on the real app: the same people, roles and sessions, first
 * as the app ships and then with `OPEN_DOCUMENT_ACTION` set to `update`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { deriveKeys, loopbackOrigin } from "../src/config.js";
import type { DocumentAction, DocumentRole } from "../src/document.js";
import { type Example, openExample } from "../src/example.js";
import { migrate } from "../src/migrate.js";
import { SEED_USERS, type SeedResult, type SeedUser, seed } from "../src/seed.js";

const ORIGIN = loopbackOrigin(8787);
const keys = deriveKeys(randomBytes(48).toString("base64"));
const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-first-change-")));
const databaseFile = join(directory, "app.db");

let example: Example;
let seeded: SeedResult;
const people = {} as Record<SeedUser, Agent>;

/** Restarts the app on the same database, as you do after editing the constant. */
async function restart(openDocumentAction: DocumentAction): Promise<void> {
	await example.close();
	example = await openExample({
		databaseFile,
		origin: ORIGIN,
		keys,
		openDocumentAction,
	});
}

async function change(command: {
	readonly kind: string;
	readonly role?: DocumentRole;
}): Promise<void> {
	const { acme } = seeded.organizations;
	const result = await people.alice.sharing<{ ok: boolean; code: string }>(
		"sharing.execute",
		acme,
		{
			command: {
				...command,
				resource: { type: "document", id: seeded.documents.acmeRoadmap },
				subject: { type: "user", id: seeded.users.bob.id },
				idempotencyKey: randomUUID(),
			},
		},
	);
	expect(result.body).toMatchObject({ ok: true });
}

const open = async (person: SeedUser): Promise<number> =>
	(await people[person].readDocument(seeded.organizations.acme, seeded.documents.acmeRoadmap))
		.status;

beforeAll(async () => {
	example = await openExample({ databaseFile, origin: ORIGIN, keys, openDocumentAction: "read" });
	await migrate(example);
	seeded = await seed(example);
	for (const person of ["alice", "bob", "oscar"] as const) {
		people[person] = new Agent(ORIGIN, (request) => example.app.fetch(request));
		await people[person].signIn(SEED_USERS[person].email, keys.seedPassword);
	}
});

afterAll(async () => {
	try {
		await example?.close();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("as shipped, a viewer opens the document", async () => {
	expect(await open("bob")).toBe(404);
	await change({ kind: "grantRole", role: "viewer" });
	expect(await open("bob")).toBe(200);
	await change({ kind: "changeRole", role: "editor" });
	expect(await open("bob")).toBe(200);
	await change({ kind: "changeRole", role: "viewer" });
});

test("after the change, a viewer is refused and an editor is allowed", async () => {
	await restart("update");
	// Bob's session and his viewer role are still there. Only the question changed.
	expect(await open("bob")).toBe(404);
	expect(await open("alice")).toBe(200);
	await change({ kind: "changeRole", role: "editor" });
	expect(await open("bob")).toBe(200);
	await change({ kind: "revokeMember" });
	expect(await open("bob")).toBe(404);
});

test("the change opens nothing to an outsider or an anonymous caller", async () => {
	const { acme, globex } = seeded.organizations;
	const { acmeRoadmap } = seeded.documents;
	expect(await open("oscar")).toBe(403);
	expect((await people.oscar.readDocument(globex, acmeRoadmap)).status).toBe(404);
	const anonymous = new Agent(ORIGIN, (request) => example.app.fetch(request));
	expect((await anonymous.readDocument(acme, acmeRoadmap)).status).toBe(401);
});
