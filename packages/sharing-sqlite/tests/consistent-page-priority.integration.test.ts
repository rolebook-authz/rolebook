import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { trustedResource } from "@rolebook/core";
import { generateListingCursorKey, type SharingClock } from "@rolebook/sharing";
import {
	createStrictSharing,
	PROTOTYPE_ACTOR,
	PROTOTYPE_OWNER,
	PROTOTYPE_TENANT,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { APPLICATION_SCHEMA, bunExecutor, temporaryDirectory } from "./support.js";

/*
 * ROLEBOOK-33 SQLite strict pages on a file-backed WAL database through the worker executor:
 * expiry is judged by the database clock only (an adapter `clock` never applies), and every
 * projected expiry of an examined resource must be an exact millisecond (`exactMilliseconds`),
 * past rows included.
 */

const KEY = generateListingCursorKey();
const disposers: Array<() => Promise<void> | void> = [];
afterAll(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const descriptor = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "project", id: String(row.id) },
			[{ type: "workspace", id: String(row.workspace_id) }],
			{ public: row.visibility === "public" },
		),
} as const satisfies SqliteResourceDescriptor;

async function prepare(clock?: SharingClock) {
	const directory = temporaryDirectory();
	const filename = join(directory.path, "strict.db");
	const setup = new Database(filename);
	expect(
		setup.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get()?.journal_mode,
	).toBe("wal");
	setup.close();
	const executor = createBunSqliteQueryExecutor({ filename, maxConnections: 4 });
	const writerDatabase = new Database(filename);
	const writer = bunExecutor(writerDatabase);
	disposers.push(async () => {
		await executor.close();
		writerDatabase.close();
		directory.dispose();
	});
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, descriptor);
	await executor.query(
		`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	for (const subject of [PROTOTYPE_ACTOR, PROTOTYPE_OWNER])
		await executor.query(
			`INSERT INTO identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, '[]', '[]', '{}', NULL)`,
			[PROTOTYPE_TENANT, subject.type, subject.id],
		);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}) {
			return (
				await projection.identity.resolveQueryPrincipalInTransaction({
					executor,
					tenantId: input.tenantId,
					subject: input.subject,
					evaluatedAt: new Date().toISOString(),
				})
			).principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		pageIdentity: { source: identity, resolver: projection.identity },
		...(clock === undefined ? {} : { clock }),
	});
	async function seed(id: string, expiresAt: number | null): Promise<void> {
		await withImmediateTransaction(executor, async (transaction) => {
			await transaction.query(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
				[PROTOTYPE_TENANT, id],
			);
			const initialized = await adapter.initializeResourceInTransaction(transaction, {
				tenantId: PROTOTYPE_TENANT,
				resourceId: id,
				owner: PROTOTYPE_OWNER,
				actor: PROTOTYPE_OWNER,
				occurredAt: new Date(),
			});
			if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
		});
		// The membership row is written raw on the second connection, so its stored expiry can be
		// any INTEGER the column holds.
		await writer.query(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, ?, ?, 'viewer', 0, ?, ?, ?)`,
			[
				PROTOTYPE_TENANT,
				id,
				PROTOTYPE_ACTOR.type,
				PROTOTYPE_ACTOR.id,
				PROTOTYPE_OWNER.type,
				PROTOTYPE_OWNER.id,
				expiresAt,
			],
		);
	}
	const tenant = createStrictSharing({ adapter, identity, listingCursorKey: KEY }).forTenant({
		tenantId: PROTOTYPE_TENANT,
		actor: PROTOTYPE_ACTOR,
	});
	return { seed, tenant };
}

const ids = (page: {
	readonly resources: readonly { readonly resource: { readonly id: string } }[];
}) => page.resources.map((entry) => entry.resource.id);

describe("SQLite strict pages: database clock and exact expiries", () => {
	test("an adapter clock never decides a strict page: the database clock does", async () => {
		const hour = 3_600_000;
		for (const clock of [
			// A day ahead: by this clock the live grant has expired.
			{ now: () => new Date(Date.now() + 24 * hour) },
			// Years behind: by this clock the expired grant is live.
			{ now: () => new Date("2000-01-01T00:00:00.000Z") },
		]) {
			const { seed, tenant } = await prepare(clock);
			await seed("p_live", Date.now() + hour);
			await seed("p_expired", Date.now() - hour);
			expect(ids(await tenant.listAccess({ type: "project", limit: 10 }))).toEqual(["p_live"]);
			expect(
				ids(await tenant.listAccessible({ type: "project", action: "read", limit: 10 })),
			).toEqual(["p_live"]);
		}
	}, 60_000);

	test("an INTEGER expiry outside the Date range is malformed, past or future; a valid past one is dead", async () => {
		for (const expiresAt of [-8_640_000_000_000_001, 8_640_000_000_000_001]) {
			const { seed, tenant } = await prepare();
			await seed("p_ok", null);
			await seed("p_bad", expiresAt);
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 10 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			])
				await expect(call()).rejects.toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "snapshot_unavailable",
				});
		}
		const { seed, tenant } = await prepare();
		await seed("p_ok", null);
		await seed("p_dead", -8_640_000_000_000_000);
		expect(ids(await tenant.listAccess({ type: "project", limit: 10 }))).toEqual(["p_ok"]);
	}, 60_000);
});
