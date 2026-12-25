/**
 * Seed data, written only through public APIs: Better Auth's server API for users, organizations
 * and members, and the Rolebook adapter's `initializeResourceInTransaction` for ownership.
 *
 * - Acme: Alice (owner) and Bob (member). Alice owns the "Acme roadmap" document.
 *   Alice also has the "Launch" folder with two pages, and Acme has the agent "writer".
 * - Globex: Oscar (owner). Oscar owns the "Globex plans" document. Oscar is an outsider to Acme.
 *
 * Bob is an Acme member, which makes him eligible to be granted a role on Acme documents. It does
 * not let him read any of them.
 */
import { createAgent, createFolder, createPage } from "./agent-runs/seed.js";
import { createDocument } from "./documents.js";
import type { Example } from "./example.js";

export const SEED_USERS = {
	alice: { name: "Alice", email: "alice@example.test" },
	bob: { name: "Bob", email: "bob@example.test" },
	oscar: { name: "Oscar", email: "oscar@example.test" },
} as const;

export type SeedUser = keyof typeof SEED_USERS;

export interface SeedResult {
	readonly users: Readonly<Record<SeedUser, { readonly id: string; readonly email: string }>>;
	readonly organizations: { readonly acme: string; readonly globex: string };
	readonly documents: { readonly acmeRoadmap: string; readonly globexPlans: string };
	readonly folders: { readonly launch: string };
	readonly pages: { readonly plan: string; readonly notes: string };
	readonly agents: { readonly writer: string };
	/** Each agent's API key. Only its digest is stored, so this is the one time it is available. */
	readonly agentKeys: { readonly writer: string };
}

export class AlreadySeededError extends Error {
	override readonly name = "AlreadySeededError";
	constructor() {
		super("The database already has users. Run `bun run reset -- --yes` first.");
	}
}

export async function seed(example: Example): Promise<SeedResult> {
	const existing = example.database.query<{ count: number }, []>(
		'SELECT count(*) AS count FROM "user"',
	);
	if ((existing.get()?.count ?? 0) > 0) throw new AlreadySeededError();
	const password = example.keys.seedPassword;
	const api = example.auth.api;

	const signUp = async (user: SeedUser) => {
		const { name, email } = SEED_USERS[user];
		const result = await api.signUpEmail({ body: { name, email, password } });
		return { id: result.user.id, email };
	};
	const alice = await signUp("alice");
	const bob = await signUp("bob");
	const oscar = await signUp("oscar");

	// Server-side calls name the creator explicitly; over HTTP Better Auth uses the session's user.
	const acme = await api.createOrganization({
		body: { name: "Acme", slug: "acme", userId: alice.id },
	});
	const globex = await api.createOrganization({
		body: { name: "Globex", slug: "globex", userId: oscar.id },
	});
	if (!acme || !globex) throw new Error("Better Auth did not create the organizations");
	await api.addMember({ body: { organizationId: acme.id, userId: bob.id, role: "member" } });

	const acmeRoadmap = await createDocument(example.kit, {
		organizationId: acme.id,
		ownerId: alice.id,
		title: "Acme roadmap",
		body: "Q1: ship the reference app.",
	});
	const globexPlans = await createDocument(example.kit, {
		organizationId: globex.id,
		ownerId: oscar.id,
		title: "Globex plans",
		body: "Not for Acme eyes.",
	});
	const stack = await example.agentStack();
	const launch = await createFolder(stack, acme.id, "Launch");
	const page = (title: string) =>
		createPage(stack, { organizationId: acme.id, folderId: launch, ownerId: alice.id, title });
	const plan = await page("Launch plan (draft)");
	const notes = await page("Launch notes (draft)");
	const writerKey = await createAgent(stack, acme.id, "writer");
	return {
		folders: { launch },
		pages: { plan, notes },
		agents: { writer: "writer" },
		agentKeys: { writer: writerKey },
		users: { alice, bob, oscar },
		organizations: { acme: acme.id, globex: globex.id },
		documents: { acmeRoadmap: acmeRoadmap.id, globexPlans: globexPlans.id },
	};
}
