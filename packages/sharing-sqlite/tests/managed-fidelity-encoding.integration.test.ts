import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { managedWritePolicy } from "@rolebook/sharing-testkit";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	createSqliteProtectedWriteAdapter,
	sharingTables,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";

describe.each([
	["bun", "UTF-16le"],
	["bun", "UTF-16be"],
	["libsql", "UTF-16le"],
	["libsql", "UTF-16be"],
] as const)("fidelity encoding %s %s", (driver, encoding) => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-protected-sqlite-"));
	const path = join(directory, "test.sqlite");
	const db = new Database(path);
	db.exec(
		`PRAGMA encoding="${encoding}"; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE encoding_anchor(value INTEGER)`,
	);
	const client = createClient({ url: `file:${path}` });
	const bun = driver === "bun" ? createBunSqliteExecutor(path) : undefined;
	const executor = bun ?? createLibsqlExecutor(() => client);
	const actor = { type: "user", id: "actor" };
	const owner = { type: "user", id: "owner" };
	const scope = { tenantId: "tenant", actor };
	const descriptor = {
		resourceType: "document",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, [], {
				title: row.title,
				visibility: row.visibility,
				enabled: row.enabled === 1,
				score: row.score,
				note: row.note,
			}),
	};
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const fence = createSqlitePolicyFence();
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: fence,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		async revalidateAuthorizationFacts(input) {
			return projection.revalidateAuthorizationFacts(input);
		},
	});
	const store = createSqlitePolicyStore({ executor });
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	let authority: ReturnType<typeof createSqliteProtectedWriteAdapter>;
	const managedDescriptor = {
		target: {
			schema: "main",
			table: "document",
			userColumns: [
				"tenant_id",
				"id",
				"version",
				"title",
				"visibility",
				"enabled",
				"score",
				"note",
				"rolebook_sharing_revision",
			],
		},
		fields: [
			{ field: "title", column: "title", codec: "text" },
			{ field: "visibility", column: "visibility", codec: "text" },
			{ field: "enabled", column: "enabled", codec: "boolean" },
			{ field: "score", column: "score", codec: "safe-integer" },
			{ field: "note", column: "note", codec: "text", nullable: true },
		],
	} as const;
	const tables = sharingTables(descriptor);
	function buildSharing(
		adapter: ReturnType<typeof createSqliteSharingAdapter>,
		store: ReturnType<typeof createSqlitePolicyStore>,
	) {
		return createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy({
					...managedWritePolicy,
					roles: {
						...managedWritePolicy.roles,
						text_gate: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.title", operator: "equals", value: "before" },
								},
							],
						},
						boolean_editor: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.enabled", operator: "equals", value: true },
								},
							],
						},
						integer_editor: {
							scope: "document",
							rules: [
								{
									effect: "allow",
									permission: "document:update",
									where: { fact: "resource.score", operator: "equals", value: 5 },
								},
							],
						},
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor", blocked: "blocked", title_editor: "title_editor" },
						actions: { update: "document:update", delete: "document:update" },
						management: {
							members: "document:update",
							invitations: "document:update",
							ownership: "document:update",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
	}

	beforeAll(async () => {
		for (const connection of [executor]) {
			await connection.query("PRAGMA foreign_keys=ON");
			await connection.query("PRAGMA synchronous=FULL");
			await connection.query("PRAGMA busy_timeout=0");
		}
		await executor.query(
			"CREATE TABLE document (tenant_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', enabled INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0, note TEXT, PRIMARY KEY(tenant_id,id))",
		);
		await executor.query(
			"CREATE TABLE identity_projection (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL, eligible INTEGER NOT NULL, revision INTEGER NOT NULL, assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY(tenant_id,subject_type,id))",
		);
		for (const subject of [actor, owner])
			await executor.query(
				"INSERT INTO identity_projection VALUES ('tenant','user',?,1,1,'[]','[]','{}',NULL)",
				[subject.id],
			);
		await applyResourceSharingMigrations(executor, descriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		sharing = await buildSharing(adapter, store);
		authority = createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "test",
			journalPrefix: "protected",
			managed: managedDescriptor,
		});
	});
	afterAll(async () => {
		await bun?.close();
		client.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	async function fixture(roles: readonly string[] = ["editor"], wrongScope = false) {
		const id = crypto.randomUUID();
		await executor.query(
			"INSERT INTO document(tenant_id,id,version,title) VALUES ('tenant',?,'1','before')",
			[id],
		);
		await adapter.initializeResource({
			tenantId: "tenant",
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const incarnationId = String(
			(await executor.query(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`, [id]))
				.rows[0]?.incarnation_id,
		);
		await executor.query(
			"UPDATE identity_projection SET revision=revision+1, eligible=1, assignments=?, groups='[]', attributes='{}', expires_at=NULL WHERE id='actor'",
			[
				JSON.stringify(
					roles.map((role) => ({
						subject: actor,
						role,
						scope: {
							resource: { type: "document", id: wrongScope ? "other" : id },
							appliesTo: "self",
						},
					})),
				),
			],
		);
		return {
			resource: { type: "document" as const, id },
			action: "update",
			incarnationId,
			idempotencyKey: crypto.randomUUID(),
			payload: { title: "after" },
			postVersion: "2",
		};
	}

	test("managed update/delete preserve supported database encodings", async () => {
		expect((await executor.query("PRAGMA main.encoding")).rows[0]?.encoding).toBe(encoding);
		for (const text of ["ascii", "東京 🦉", ""]) {
			const input = await fixture();
			const committed = await authority
				.forScope(scope)
				.withManagedUpdate({ ...input, expectedVersion: "1", patch: { note: text } });
			expect(committed.status).toBe("committed");
			expect(
				(await executor.query("SELECT note FROM document WHERE id=?", [input.resource.id])).rows[0]
					?.note,
			).toBe(text);
			expect(
				(
					await authority.forScope(scope).withManagedDelete({
						resource: input.resource,
						action: "delete",
						incarnationId: input.incarnationId,
						idempotencyKey: crypto.randomUUID(),
						expectedVersion: "2",
					})
				).status,
			).toBe("committed");
		}
	});
	test("malformed database-encoded text is rejected before native decoding", async () => {
		const input = await fixture();
		const bytes = encoding === "UTF-16le" ? "00D8" : "D800";
		await executor.query(`UPDATE document SET note=CAST(X'${bytes}' AS TEXT) WHERE id=?`, [
			input.resource.id,
		]);
		await expect(
			authority
				.forScope(scope)
				.withManagedUpdate({ ...input, expectedVersion: "1", patch: { title: "after" } }),
		).rejects.toBeDefined();
		expect(
			(
				await executor.query("SELECT version,hex(note) AS bytes FROM document WHERE id=?", [
					input.resource.id,
				])
			).rows[0],
		).toEqual({ version: "1", bytes });
	});
});
