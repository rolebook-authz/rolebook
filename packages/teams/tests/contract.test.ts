import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { sharingTeamsContract } from "@rolebook/sharing-testkit";
import { createSqlTeamDirectory } from "../src/sql.js";
import { deferredTeamLookupContract } from "./deferred-team-lookup.js";
import {
	createTeamSchema,
	individuals,
	memoryTeamsFactory,
	pgliteDatabases,
	pgliteTeamsFactory,
	postgresTeamsStack,
	tenantA,
} from "./support.js";

// Each contract case opens its own PGlite database; closing after every test keeps memory flat.
async function closePgliteDatabases(): Promise<void> {
	await Promise.all(pgliteDatabases.splice(0).map((database) => database.close()));
}

afterEach(closePgliteDatabases);
afterAll(closePgliteDatabases);

describe("teams contract: memory adapter", () => {
	for (const contract of sharingTeamsContract(memoryTeamsFactory())) {
		test(contract.name, contract.run);
	}
});

for (const store of ["sql", "better-auth"] as const) {
	describe(`teams contract: PGlite PostgreSQL adapter with the ${store} team directory`, () => {
		for (const contract of sharingTeamsContract(pgliteTeamsFactory(store))) {
			test(contract.name, contract.run, 30_000);
		}
	});
}

describe("SQL team directory with a deferred executor", () => {
	deferredTeamLookupContract((executor) => createSqlTeamDirectory({ executor }));
});

// The PGlite contract runs above list through the TEST-ONLY unfenced stub; the production
// wiring over PGlite must refuse a strict page, never answer a weaker one.
for (const store of ["sql", "better-auth"] as const) {
	test(`PGlite ${store} teams stack: strict listing is capability_missing`, async () => {
		const database = new PGlite();
		pgliteDatabases.push(database);
		await createTeamSchema(database, store);
		const tenant = postgresTeamsStack(database, store).sharing.forTenant({
			tenantId: tenantA,
			actor: individuals[0] as (typeof individuals)[number],
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
	}, 30_000);
}
