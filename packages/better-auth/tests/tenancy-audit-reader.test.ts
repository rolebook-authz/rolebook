/**
 * The internal audit reader as Sharing's own runtimes reach it, per dialect: by the adapter object
 * of a membership-bound kit and of a versioned instance. A bound kit is always a static runtime:
 * Sharing refuses to bind a versioned one. PostgreSQL reads need `ROLEBOOK_POSTGRES_TEST_URL`; its
 * registration is checked without a server.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingAdapter,
} from "@rolebook/sharing";
import { createPgExecutor, createPostgresSharingAdapter } from "@rolebook/sharing-postgres";
import { createSqliteSharingAdapter } from "@rolebook/sharing-sqlite";
import {
	type AuditReadRequest,
	getStaticTransactionRuntime,
	getVersionedTransactionRuntime,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import pg from "pg";
import { buildTenancyKit } from "../src/tenancy-runtime.js";
import { POSTGRES_URL } from "./pg.js";
import { rejection, type WorldRunner } from "./tenancy-contract.js";
import {
	OTHER_TENANT,
	pgOptions,
	rawPolicy,
	resourceConfiguration,
	sqliteDescriptor,
	TENANT,
	USERS,
	withPostgresWorld,
	withSqliteWorld,
} from "./tenancy-fixture.js";

setDefaultTimeout(120_000);

const request = (values: Partial<AuditReadRequest> = {}): AuditReadRequest => ({
	tenantId: TENANT,
	resourceType: "document",
	range: { from: "2020-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" },
	order: "asc",
	limit: 10,
	...values,
});

/** The adapter as the bound runtime itself holds it. */
const boundAdapter = (sharing: object) =>
	getStaticTransactionRuntime(sharing)?.access.resources.document?.adapter as SharingAdapter;

/** Every resource type of the bound runtime has its own reader, as `auditRead` of the connector needs. */
function expectEveryReader(sharing: object) {
	const resources = getStaticTransactionRuntime(sharing)?.access.resources ?? {};
	const types = Reflect.ownKeys(resources) as string[];
	expect(types).not.toEqual([]);
	for (const type of types)
		expect(sharingAuditReader(resources[type]?.adapter as SharingAdapter)?.resourceType).toBe(type);
}

function boundReads(dialect: string, withWorld: WorldRunner) {
	for (const mode of ["single", "membership-table"] as const)
		test(`${dialect}, ${mode}: the bound adapter's reader reads outside an admission`, () =>
			withWorld({ mode }, async (world) => {
				const adapter = boundAdapter(world.kit.sharing);
				expect(adapter).toBe(world.kit.adapters.document as never);
				expectEveryReader(world.kit.sharing);
				const reader = sharingAuditReader(adapter);
				if (!reader) throw new Error("no reader is registered");
				await world.createDocument("d-1");
				await world.createDocument("d-2");
				// Sharing's own history needs an admitted invocation. The reader's caller authorizes.
				const history = adapter.listAuditEvents as (input: object) => Promise<unknown>;
				const refused = rejection(
					Promise.resolve().then(() => history({ tenantId: TENANT, resourceId: "d-1", limit: 10 })),
				);
				expect((await refused).code).toBe("NO_INVOCATION");

				const page = await reader.read(request());
				expect(page.rows.map((row) => row.event)).toMatchObject(
					["d-1", "d-2"].map((resourceId) => ({
						tenantId: TENANT,
						resourceType: "document",
						resourceId,
						action: "resource.initialized",
						actor: { type: "user", id: USERS.owner },
					})),
				);
				const [first] = page.rows;
				if (!first) throw new Error("no rows");
				const next = await reader.read(request({ after: first.position }));
				expect(next.rows).toEqual(page.rows.slice(1));
				const filtered = await reader.read(request({ resourceId: "d-2", order: "desc" }));
				expect(filtered.rows).toEqual(page.rows.slice(1));
				expect((await reader.read(request({ tenantId: OTHER_TENANT }))).rows).toEqual([]);
			}));
}

describe("the audit reader of a membership-bound kit", () => {
	boundReads("sqlite", withSqliteWorld);
	describe.skipIf(POSTGRES_URL === undefined)("on a PostgreSQL server", () =>
		boundReads("postgres", withPostgresWorld),
	);

	test("postgres: is registered on the adapter the bound runtime holds", async () => {
		// A pool to a closed port: construction must not need a server.
		const pool = new pg.Pool({ connectionString: "postgres://nobody@127.0.0.1:1/none" });
		const kit = await buildTenancyKit(pgOptions(pool, createPgExecutor(pool)));
		try {
			expect(sharingAuditReader(boundAdapter(kit.sharing))?.resourceType).toBe("document");
			expectEveryReader(kit.sharing);
		} finally {
			await kit.close();
			await pool.end();
		}
	});
});

test.each(["postgres", "sqlite"] as const)(
	"%s: a versioned instance holds the adapter with the reader in its definition",
	async (dialect) => {
		const unused = () => Promise.reject(new Error("unused"));
		const store = createMemoryPolicyStore();
		const options = {
			executor: { query: unused, transaction: unused },
			lockEligibleSubjects: async () => true as const,
			fencePolicy: (input: never) => store.fence(input),
		};
		const adapter =
			dialect === "postgres"
				? createPostgresSharingAdapter({
						...options,
						resource: pgOptions(undefined, undefined).descriptors.document,
					} as never)
				: createSqliteSharingAdapter({ ...options, resource: sqliteDescriptor() } as never);
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy(rawPolicy() as never),
				resources: { document: { ...resourceConfiguration(), adapter } },
			} as never),
			policyStore: store,
			identity: { resolvePrincipal: unused, matchesInvitationRecipient: unused },
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const held = getVersionedTransactionRuntime(sharing).definitionResources.document?.adapter;
		expect(held).toBe(adapter);
		expect(sharingAuditReader(held as SharingAdapter)?.resourceType).toBe("document");
	},
);
