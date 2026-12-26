/**
 * Smoke test: the real Hono app, real Better Auth (email/password + organization + rolebook), the
 * real Rolebook kit and SQLite persistence, on a temporary database file. Requests go through
 * `app.fetch`, exactly as Bun.serve would pass them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "../src/agent.js";
import { ConfigurationError, deriveKeys, loopbackOrigin } from "../src/config.js";
import { openExample, type Example } from "../src/example.js";
import { migrate, schemaSnapshot } from "../src/migrate.js";
import { DATA_DIRECTORY_ENV, DATA_ROOT, resolveDataDirectory } from "../src/paths.js";
import { resetData } from "../src/reset.js";
import { type SeedResult, SEED_USERS, seed } from "../src/seed.js";

const ORIGIN = loopbackOrigin(8787);
const keys = deriveKeys(randomBytes(48).toString("base64"));
const directory = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-hono-sqlite-")));
const databaseFile = join(directory, "app.db");

let example: Example;
let seeded: SeedResult;

type Decision = { allowed: boolean; code?: string };
type Mutation = { ok: boolean; code: string };

function agent(): Agent {
	return new Agent(ORIGIN, (request) => example.app.fetch(request));
}

async function signedIn(user: keyof typeof SEED_USERS): Promise<Agent> {
	const client = agent();
	await client.signIn(SEED_USERS[user].email, keys.seedPassword);
	return client;
}

function grant(owner: Agent, organizationId: string, documentId: string, userId: string) {
	return owner.sharing<Mutation>("sharing.execute", organizationId, {
		command: {
			kind: "grantRole",
			resource: { type: "document", id: documentId },
			subject: { type: "user", id: userId },
			role: "viewer",
			idempotencyKey: randomUUID(),
		},
	});
}

function authorizeRead(client: Agent, organizationId: string, documentId: string) {
	return client.sharing<Decision>("sharing.authorize", organizationId, {
		resource: { type: "document", id: documentId },
		action: "read",
	});
}

beforeAll(async () => {
	example = await openExample({ databaseFile, origin: ORIGIN, keys });
	await migrate(example);
	seeded = await seed(example);
});

afterAll(async () => {
	await example?.close();
	rmSync(directory, { recursive: true, force: true });
});

describe("configuration fails closed", () => {
	/** Fixed bytes whose encoding uses both characters that differ between the two alphabets. */
	const bytes = Buffer.from(Array.from({ length: 48 }, (_, index) => 255 - index));
	const base64 = bytes.toString("base64");
	const base64url = bytes.toString("base64url");

	test("a generated secret is accepted in either base64 alphabet", () => {
		expect(base64).toMatch(/^(?=.*\+)(?=.*\/).{64}$/);
		expect(base64url).toMatch(/^(?=.*-)(?=.*_).{64}$/);
		for (const secret of [base64, base64url]) expect(() => deriveKeys(secret)).not.toThrow();
	});

	test.each([
		["missing", undefined],
		["empty", ""],
		["short", "too-short"],
		["a 45-character passphrase", "smoke-test-secret-0123456789-abcdefghijklmnop"],
		["one repeated character", "x".repeat(64)],
		["padded with a leading space", ` ${base64}`],
		["padded with a trailing newline", `${base64}\n`],
		["base64 with = padding", randomBytes(47).toString("base64")],
		["a mix of both alphabets", base64.slice(0, 32) + base64url.slice(32)],
	])("a secret that is not in the generated form is refused: %s", (_, secret) => {
		expect(() => deriveKeys(secret)).toThrow(ConfigurationError);
	});

	test("the data directory and reset stay inside the example's data/ directory", () => {
		for (const outside of [directory, "/tmp", "../src", join(DATA_ROOT, "..", "src")])
			expect(() => resolveDataDirectory({ [DATA_DIRECTORY_ENV]: outside })).toThrow(
				ConfigurationError,
			);
		expect(() => resetData({ dataDirectory: directory, confirm: true })).toThrow(
			ConfigurationError,
		);
		const scratch = resolveDataDirectory({
			[DATA_DIRECTORY_ENV]: join(DATA_ROOT, `smoke-${randomUUID()}`),
		});
		try {
			// A symlinked directory inside data/ that leads outside is refused too.
			const link = join(scratch, "escape");
			symlinkSync(directory, link);
			expect(() => resolveDataDirectory({ [DATA_DIRECTORY_ENV]: link })).toThrow(
				ConfigurationError,
			);
			expect(() => resetData({ dataDirectory: link, confirm: true })).toThrow(ConfigurationError);
			rmSync(link);
			writeFileSync(join(scratch, "app.db"), "");
			writeFileSync(join(scratch, "keep.txt"), "not a database file");
			expect(() => resetData({ dataDirectory: scratch, confirm: false })).toThrow(
				ConfigurationError,
			);
			expect(resetData({ dataDirectory: scratch, confirm: true })).toEqual([
				join(scratch, "app.db"),
			]);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe("trust flow", () => {
	test("an unauthenticated request is 401", async () => {
		const anonymous = agent();
		const { acme } = seeded.organizations;
		expect((await anonymous.readDocument(acme, seeded.documents.acmeRoadmap)).status).toBe(401);
		const sharing = await authorizeRead(anonymous, acme, seeded.documents.acmeRoadmap);
		expect(sharing.status).toBe(401);
		expect(sharing.body).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
	});

	test("a disallowed browser Origin and a foreign Host are refused", async () => {
		const alice = await signedIn("alice");
		const { acme } = seeded.organizations;
		const evil = "http://evil.example";
		const read = await alice.request(`/api/documents/${seeded.documents.acmeRoadmap}`, {
			organizationId: acme,
			origin: evil,
		});
		expect(read.status).toBe(403);
		expect(read.body).toMatchObject({ error: { code: "CSRF" } });
		const sharing = await alice.sharing(
			"sharing.authorize",
			acme,
			{ resource: { type: "document", id: seeded.documents.acmeRoadmap }, action: "read" },
			{ origin: evil },
		);
		expect(sharing.status).toBe(403);
		const signIn = await agent().request("/api/auth/sign-in/email", {
			body: { email: SEED_USERS.alice.email, password: keys.seedPassword },
			origin: evil,
		});
		expect(signIn.status).toBe(403);
		const crossSite = await alice.request(`/api/documents/${seeded.documents.acmeRoadmap}`, {
			organizationId: acme,
			origin: null,
			headers: { "sec-fetch-site": "cross-site" },
		});
		expect(crossSite.status).toBe(403);
		// A DNS-rebinding name that resolves to 127.0.0.1 does not match the configured origin.
		const rebound = await example.app.fetch(
			new Request(`http://rebind.example:8787/api/documents/${seeded.documents.acmeRoadmap}`),
		);
		expect(rebound.status).toBe(421);
	});

	test("cross-tenant access is denied", async () => {
		const alice = await signedIn("alice");
		const oscar = await signedIn("oscar");
		const { acme, globex } = seeded.organizations;
		const { acmeRoadmap, globexPlans } = seeded.documents;
		// The owner reads her own document in her own organization.
		expect((await alice.readDocument(acme, acmeRoadmap)).status).toBe(200);
		// Oscar may not select Acme: he is not a member.
		expect((await oscar.readDocument(acme, acmeRoadmap)).status).toBe(403);
		expect((await authorizeRead(oscar, acme, acmeRoadmap)).status).toBe(401);
		// Alice may not select Globex, and Globex's document does not exist in Acme.
		expect((await alice.readDocument(globex, globexPlans)).status).toBe(403);
		expect((await alice.readDocument(acme, globexPlans)).status).toBe(404);
		expect((await authorizeRead(alice, acme, globexPlans)).body).toMatchObject({ allowed: false });
		// Membership is re-proved inside the write: Alice cannot grant Oscar, a non-member, access.
		const outsiderGrant = await grant(alice, acme, acmeRoadmap, seeded.users.oscar.id);
		expect(outsiderGrant.status).toBe(200);
		expect(outsiderGrant.body).toEqual({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect((await authorizeRead(oscar, globex, acmeRoadmap)).body).toMatchObject({
			allowed: false,
		});
	});

	test("forged actor and tenant claims in the body or headers are ignored", async () => {
		const bob = await signedIn("bob");
		const { acme, globex } = seeded.organizations;
		const { acmeRoadmap } = seeded.documents;
		const forgedHeaders = {
			"x-rolebook-actor": seeded.users.alice.id,
			"x-rolebook-tenant": acme,
			"x-user-id": seeded.users.alice.id,
		};
		// Bob (no grant) claims to be Alice: the decision is still Bob's.
		const forged = await bob.sharing<Decision>(
			"sharing.authorize",
			acme,
			{
				resource: { type: "document", id: acmeRoadmap },
				action: "read",
				actor: { type: "user", id: seeded.users.alice.id },
				tenantId: acme,
			},
			{ headers: forgedHeaders },
		);
		expect(forged.status).toBe(200);
		expect(forged.body).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		const plain = await bob.readDocument(acme, acmeRoadmap);
		expect(plain.status).toBe(404);
		const withHeaders = await bob.request(`/api/documents/${acmeRoadmap}`, {
			organizationId: acme,
			headers: forgedHeaders,
		});
		expect(withHeaders.status).toBe(404);
		// A forged owner and organization in a create body are ignored: the document is Bob's, in
		// the organization he selected and belongs to.
		const created = await bob.request<{ document: { id: string; organizationId: string } }>(
			"/api/documents",
			{
				organizationId: acme,
				body: {
					title: "Bob's notes",
					organizationId: globex,
					ownerId: seeded.users.alice.id,
					createdBy: seeded.users.alice.id,
				},
			},
		);
		expect(created.status).toBe(201);
		expect(created.body.document.organizationId).toBe(acme);
		const alice = await signedIn("alice");
		expect((await alice.readDocument(acme, created.body.document.id)).status).toBe(404);
		const own = await bob.readDocument<{ document: { createdBy: string } }>(
			acme,
			created.body.document.id,
		);
		expect(own.status).toBe(200);
		expect(own.body.document.createdBy).toBe(seeded.users.bob.id);
	});

	test("access is denied immediately after membership removal", async () => {
		const alice = await signedIn("alice");
		const bob = await signedIn("bob");
		const { acme } = seeded.organizations;
		const { acmeRoadmap } = seeded.documents;
		expect((await grant(alice, acme, acmeRoadmap, seeded.users.bob.id)).body.code).toBe("APPLIED");
		expect((await bob.readDocument(acme, acmeRoadmap)).status).toBe(200);
		const removed = await alice.request("/api/auth/organization/remove-member", {
			body: { memberIdOrEmail: SEED_USERS.bob.email, organizationId: acme },
		});
		expect(removed.status).toBe(200);
		// The next request, with the same session cookie, is refused.
		expect((await bob.readDocument(acme, acmeRoadmap)).status).toBe(403);
		expect((await authorizeRead(bob, acme, acmeRoadmap)).status).toBe(401);
		// Rolebook itself denies, independent of the app's admission check.
		const direct = await example.kit.sharing
			.forTenant({ tenantId: acme, actor: { type: "user", id: seeded.users.bob.id } })
			.authorize({ resource: { type: "document", id: acmeRoadmap }, action: "read" });
		expect(direct.allowed).toBe(false);
		// Restore Bob for the remaining tests.
		await example.auth.api.addMember({
			body: { organizationId: acme, userId: seeded.users.bob.id, role: "member" },
		});
		expect((await bob.readDocument(acme, acmeRoadmap)).status).toBe(404);
	});

	test("a grant persists after closing and reopening the SQLite connections", async () => {
		const alice = await signedIn("alice");
		const bob = await signedIn("bob");
		const { acme } = seeded.organizations;
		const { acmeRoadmap } = seeded.documents;
		expect((await grant(alice, acme, acmeRoadmap, seeded.users.bob.id)).body.code).toBe("APPLIED");
		await example.close();
		example = await openExample({ databaseFile, origin: ORIGIN, keys });
		expect(await example.kit.ready()).toBe(true);
		// Bob's session lives in the database too, so his cookie still works.
		const read = await bob.readDocument<{ document: { title: string } }>(acme, acmeRoadmap);
		expect(read.status).toBe(200);
		expect(read.body.document.title).toBe("Acme roadmap");
		expect((await authorizeRead(bob, acme, acmeRoadmap)).body).toMatchObject({ allowed: true });
	});
});

describe("migrations", () => {
	test("rerunning the migration succeeds and changes nothing", async () => {
		const before = schemaSnapshot(example);
		await migrate(example);
		await migrate(example);
		expect(schemaSnapshot(example)).toBe(before);
		expect(await example.kit.ready()).toBe(true);
	});

	test("the connection policy is the one @rolebook/better-auth/sqlite requires", () => {
		const read = (pragma: string) =>
			Object.values(example.database.query(`PRAGMA ${pragma}`).get() as object)[0];
		expect(read("journal_mode")).toBe("wal");
		expect(read("foreign_keys")).toBe(1);
		expect(read("synchronous")).toBe(2);
		expect(read("busy_timeout")).toBe(0);
	});
});
