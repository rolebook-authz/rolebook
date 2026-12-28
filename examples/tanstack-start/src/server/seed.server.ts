/**
 * Creates the tables and the demo's data, through Better Auth's server API and Rolebook's own
 * adapter and commands.
 *
 * | Organization | People | `launch-plan` |
 * | --- | --- | --- |
 * | Acme | Alice, Bob | owned by Alice; Bob starts without access |
 * | Globex | Oscar, Alice | owned by Oscar; Alice may read it |
 */
import { applyResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { SEEDED_DOCUMENT_ID } from "../shared/document.ts";
import { PEOPLE, type Person } from "../shared/people.ts";
import { DOCUMENT_TABLE_SQL } from "./database.server.ts";
import { createDocument } from "./documents.server.ts";
import { documentDescriptor } from "./policy.server.ts";
import type { Runtime } from "./runtime.server.ts";

export async function seed(runtime: Runtime) {
	const { auth, database, executor, adapter, sharing, keys } = runtime;
	// Better Auth's tables, then the application's, then Rolebook's, which refer to them.
	await (await auth.$context).runMigrations();
	database.exec(DOCUMENT_TABLE_SQL);
	await applyResourceSharingMigrations(executor, documentDescriptor);
	if (database.prepare('SELECT 1 FROM "user" LIMIT 1').get() !== undefined)
		throw new Error("The database already has people. Run `bun run reset -- --yes` first.");

	const signUp = async (person: Person) => {
		const { name, email } = PEOPLE[person];
		const body = { name, email, password: keys.seedPassword };
		return (await auth.api.signUpEmail({ body })).user.id;
	};
	const people = {
		alice: await signUp("alice"),
		bob: await signUp("bob"),
		oscar: await signUp("oscar"),
	};

	const createOrganization = async (name: string, ownerId: string, memberId: string) => {
		const body = { name, slug: name.toLowerCase(), userId: ownerId };
		const organization = await auth.api.createOrganization({ body });
		if (!organization) throw new Error(`Better Auth did not create ${name}`);
		const organizationId = organization.id;
		await auth.api.addMember({ body: { organizationId, userId: memberId, role: "member" } });
		return organizationId;
	};
	const organizations = {
		acme: await createOrganization("Acme", people.alice, people.bob),
		globex: await createOrganization("Globex", people.oscar, people.alice),
	};

	await createDocument(adapter, {
		organizationId: organizations.acme,
		ownerId: people.alice,
		id: SEEDED_DOCUMENT_ID,
		title: "Acme launch plan",
		body: "Open the Lisbon office on 4 March. Announce it to customers the same morning.",
	});
	await createDocument(adapter, {
		organizationId: organizations.globex,
		ownerId: people.oscar,
		id: SEEDED_DOCUMENT_ID,
		title: "Globex launch plan",
		body: "Ship the solar kiln in June. Keep the supplier's name private until then.",
	});
	const shared = await sharing
		.forTenant({ tenantId: organizations.globex, actor: { type: "user", id: people.oscar } })
		.execute({
			kind: "grantRole",
			resource: { type: "document", id: SEEDED_DOCUMENT_ID },
			subject: { type: "user", id: people.alice },
			role: "viewer",
			idempotencyKey: "seed-globex-alice",
		});
	if (!shared.ok) throw new Error(`Seeding the Globex share failed: ${shared.code}`);
	return { people, organizations };
}

export type Seeded = Awaited<ReturnType<typeof seed>>;
