import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "../../../dist/index.js";

import {
	createPgExecutor,
	createPostgresSharingStack,
	planPostgresSharingStackMigrations,
	type PgPoolSource,
	type ParameterizedSqlExecutor,
	type createPostgresLocalIdentityProjection,
} from "../../../packages/sharing-postgres/dist/index.js";
import { createBunSqliteQueryExecutor } from "../../../packages/sharing-sqlite/dist/bun-query.js";
import {
	createSqliteSharingStack,
	planSqliteSharingStackMigrations,
	type ParameterizedSqliteExecutor,
	type createSqliteLocalIdentityProjection,
} from "../../../packages/sharing-sqlite/dist/index.js";
import { generateListingCursorKey } from "../../../packages/sharing/dist/index.js";
import type {
	ProjectionOptions,
	ProjectionKit,
} from "../../../packages/sharing/dist/internal/identity-sync.js";

function present<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing test fixture");
	return value;
}
async function failure(work: Promise<unknown>): Promise<string> {
	try {
		await work;
	} catch (error) {
		return String(error);
	}
	throw new Error("Expected operation to fail");
}
type Provider = "clerk" | "workos";
const now = Date.now(),
	expiry = now + 86400000;
function events(provider: Provider) {
	const clerk = provider === "clerk";
	function sign(type: string, data: object, version: number, at = now) {
		const eventId = crypto.randomUUID();
		const body = JSON.stringify(
			clerk
				? { type, timestamp: version, data }
				: { id: eventId, event: type, created_at: new Date(version).toISOString(), data },
		);
		const t = clerk ? Math.floor(at / 1000) : at;
		const digest = createHmac("sha256", "test-key")
			.update(clerk ? `${eventId}.${t}.${body}` : `${t}.${body}`)
			.digest(clerk ? "base64" : "hex");
		const headers: Record<string, string> = clerk
			? { "svix-id": eventId, "svix-timestamp": String(t), "svix-signature": `v1,${digest}` }
			: { "workos-signature": `t=${t}, v1=${digest}` };
		return { body, headers };
	}
	return {
		sign,
		member: (tenant: string, id: string, v: number, deleted = false) =>
			sign(
				(clerk ? "organizationMembership." : "organization_membership.") +
					(deleted ? "deleted" : "updated"),
				clerk
					? { organization: { id: tenant }, public_user_data: { user_id: id } }
					: { user_id: id, organization_id: tenant, status: "active" },
				v,
			),
		user: (id: string, v: number, state: string) =>
			sign(
				state === "deleted" ? "user.deleted" : "user.updated",
				{ id, banned: state === "banned", locked: state === "locked" },
				v,
			),
	};
}
export function projectionContract(
	provider: Provider,
	pgFactory: (
		options: ProjectionOptions & { schema?: string; executor: ParameterizedSqlExecutor },
	) => ProjectionKit<ReturnType<typeof createPostgresLocalIdentityProjection>>,
	sqliteFactory: (
		options: ProjectionOptions & { executor: ParameterizedSqliteExecutor },
	) => ProjectionKit<ReturnType<typeof createSqliteLocalIdentityProjection>>,
	poolFor: (schema: string) => PgPoolSource & { end(): Promise<void> },
) {
	const secret = provider === "clerk" ? "whsec_dGVzdC1rZXk=" : "test-key";
	test("PostgreSQL migration compilation is offline and failed opens propagate", async () => {
		const executor = createPgExecutor({
			async connect() {
				throw new Error("offline");
			},
		});
		const kit = pgFactory({ executor, webhookSecret: secret });
		expect(kit.migrations.compile()).toContain("TIMESTAMPTZ");
		expect(await failure(kit.migrations.apply())).toContain("offline");
	});
	for (const pg of [false, true])
		test.skipIf(pg && !process.env.ROLEBOOK_POSTGRES_TEST_URL)(
			`${provider} signed synchronization and stack fences on ${pg ? "PostgreSQL" : "SQLite"}`,
			async () => {
				const dir = mkdtempSync(join(tmpdir(), "rb-identity-")),
					filename = join(dir, "db");
				const schema = `e2_${crypto.randomUUID().replaceAll("-", "")}`;
				const pool = pg ? poolFor(schema) : undefined;
				const postgres = pool && createPgExecutor(pool);
				if (!pg) {
					const db = new Database(filename);
					db.run("PRAGMA journal_mode=WAL");
					db.close();
				}
				const sqlite = pg ? undefined : createBunSqliteQueryExecutor({ filename });
				const sql = postgres ?? present(sqlite);
				let page: NonNullable<ProjectionOptions["listPage"]> = async () => ({
					members: [],
					nextCursor: null,
				});
				const options: ProjectionOptions = {
					webhookSecret: secret,
					now: () => now,
					tablePrefix: "sync",
					mapMembership: () => ({
						expiresAtMs: [expiry + 1000, expiry],
						attributes: { local: true },
					}),
					listPage: (input) => page(input),
					getGroupMemberOrganizations: async ({ groupId, membershipId }) => ({
						groupId,
						membershipId,
						groupTenantId: "c",
						membershipTenantId: "c",
					}),
					getUser: async ({ userId }) => ({ id: userId, locked: false, banned: false }),
					getMembership: async ({ tenantId, userId }) => ({
						tenantId,
						id: userId,
						eligible: true,
						sourceVersionMs: 200,
					}),
				};
				let beforeCommit: (() => Promise<void>) | undefined;
				async function holdCommit<T>(work: Promise<T>) {
					const value = await work;
					const hold = beforeCommit;
					beforeCommit = undefined;
					await hold?.();
					return value;
				}
				let onRead: (() => Promise<void>) | undefined;
				// Use the same database. Interpose only on the ordinary source's fresh read at page return.
				async function beforeRead() {
					const action = onRead;
					onRead = undefined;
					await action?.();
				}
				const kit = postgres
					? pgFactory({
							...options,
							schema,
							executor: {
								transaction: (opts, run) => postgres.transaction(opts, (tx) => holdCommit(run(tx))),
								async query(...args) {
									await beforeRead();
									return postgres.query(...args);
								},
							},
						})
					: sqliteFactory({
							...options,
							executor: {
								transaction: (opts, run) =>
									present(sqlite).transaction(opts, (tx) => holdCommit(run(tx))),
								async query(...args) {
									await beforeRead();
									return present(sqlite).query(...args);
								},
							},
						});
				const e = events(provider),
					send = kit.handleWebhook,
					actor = { type: "user", id: "u" };
				const eligible = async (tenantId: string, id = "u") =>
					(await kit.source.resolvePrincipal({ tenantId, subject: { type: "user", id } })).eligible;
				const row = async (table: string, where: string) =>
					(await sql.query(`SELECT * FROM sync_identity_${table} WHERE ${where}`)).rows[0];
				const revision = async () =>
					Number((await row("projection", "tenant_id='a' AND id='u'"))?.revision);
				const status = async (id = "u") =>
					(await row("sync_global_revocations", `id='${id}'`))?.state;
				try {
					if (postgres) await postgres.query(`CREATE SCHEMA ${schema}`);
					await kit.migrations.apply();
					expect(kit.pageIdentity.source).toBe(kit.source);
					expect(kit.pageIdentity.resolver).toBe(kit.identity);
					const first = e.member("a", "u", 1);
					for (const invalid of [
						{ ...first, body: `${first.body} ` },
						{ ...first, headers: {} },
						e.sign("user.deleted", { id: "u" }, 2, now - 360000),
						e.sign("user.deleted", {}, 2),
					]) {
						expect(await failure(send(invalid))).toMatch(/Invalid/);
					}
					for (const table of [
						"projection",
						"sync_events",
						"sync_state",
						"sync_sweeps",
						"sync_global_revocations",
					])
						expect(await row(table, "TRUE")).toBeUndefined();
					expect(await send(first)).toBe("accepted");
					expect(await send(first)).toBe("duplicate");
					expect(await revision()).toBe(1);
					const end = (await row("projection", "id='u'"))?.expires_at;
					expect(end instanceof Date ? end.getTime() : end).toBe(expiry);
					await send(e.member("b", "u", 2));
					await send(e.member("a", "u", 4, true));
					await send(e.member("a", "u", 3));
					expect(await eligible("a")).toBe(false);
					expect(await revision()).toBe(2);
					expect(await eligible("b")).toBe(true);
					await send(e.member("a", "u", 5));
					await send(e.user("u", 10, "deleted"));
					await send(e.user("u", 9, "banned"));
					await send(e.user("u", 11, "active"));
					expect(await status()).toBe("deleted");
					for (const tenant of ["a", "b"]) expect(await eligible(tenant)).toBe(false);
					await send(e.user("new", 8, "deleted"));
					await send(e.member("c", "new", 15));
					expect(await eligible("c", "new")).toBe(false);
					await send(e.member("a", "u", 190, true));
					await kit.refetchUser("u", "a");
					expect(await eligible("a")).toBe(true);
					// Refetch preserves provider watermarks even when app clock `now` is far ahead.
					await send(e.user("u", 11, "banned"));
					expect(await status()).toBe("banned");
					expect(await eligible("a")).toBe(false);
					await send(e.user("u", 13, "active"));
					await send(e.user("u", 12, "locked"));
					expect(await status()).toBe("active");
					expect(await eligible("a")).toBe(true);
					for (const [i, order] of [
						["active", "banned"],
						["banned", "active"],
					].entries()) {
						for (const state of order) await send(e.user("u", 15 + i, state));
						expect(await status()).toBe("banned");
						expect(await eligible("a")).toBe(false);
						await send(e.member("a", "u", 201 + i));
						expect(await eligible("a")).toBe(false);
						await kit.refetchUser("u");
						expect(await status()).toBe("active");
						expect(await eligible("a")).toBe(true);
					}
					await send(e.member("a", "u", 205, true));
					expect(await eligible("a")).toBe(false);
					await send(e.member("a", "u", 206));
					expect(await eligible("a")).toBe(true);
					// A revocation tied at the exact same millisecond as an active update wins conservatively
					// in either delivery order; only a strictly newer grant restores eligibility.
					await send(e.member("a", "u", 206, true));
					expect(await eligible("a")).toBe(false);
					await send(e.member("a", "u", 206));
					expect(await eligible("a")).toBe(false);
					await send(e.member("a", "u", 207));
					expect(await eligible("a")).toBe(true);
					await send(e.member("c", "absent", 8));
					await send(e.member("c", "stale", 30, true));
					page = async ({ cursor, tenantId }) => {
						if (cursor) throw new Error("pagination interrupted");
						return {
							members: [
								{ tenantId, id: "stale", eligible: true, sourceVersionMs: 25 },
								{ tenantId, id: "new", eligible: true, sourceVersionMs: 26 },
							],
							nextCursor: "next",
						};
					};
					expect(await failure(kit.reconcileTenant("c"))).toContain("pagination interrupted");
					expect(await eligible("c", "stale")).toBe(false);
					expect(await eligible("c", "new")).toBe(false);
					expect(await eligible("c", "absent")).toBe(true);
					expect(Number((await row("sync_sweeps", "tenant_id='c'"))?.completed_sweep_epoch)).toBe(
						0,
					);
					page = async () => ({
						members: [{ tenantId: "b", id: "foreign", eligible: true, sourceVersionMs: 99 }],
						nextCursor: null,
					});
					expect(await failure(kit.reconcileTenant("c"))).toContain("tenant");
					expect(await row("projection", "id='foreign'")).toBeUndefined();
					// A webhook accepted while an empty final page is in flight survives absence detection.
					page = async () => {
						await send(e.member("c", "arrived", 9));
						return { members: [], nextCursor: null };
					};
					await kit.reconcileTenant("c");
					expect(await eligible("c", "arrived")).toBe(true);
					expect(await eligible("c", "absent")).toBe(false);
					expect(Number((await row("projection", "id='absent'"))?.revision)).toBe(2);
					expect(Number((await row("sync_state", "id='absent'"))?.tombstone_at_ms)).toBe(now);
					// Absence tombstones keep provider watermarks so stale events stay dropped while re-adds below local `now` succeed.
					await send(e.member("c", "absent", 8));
					expect(await eligible("c", "absent")).toBe(false);
					await send(e.member("c", "absent", 9));
					expect(await eligible("c", "absent")).toBe(true);
					await send(e.member("c", "stale", 30));
					expect(await eligible("c", "stale")).toBe(false);
					await send(e.member("c", "stale", 31));
					expect(await eligible("c", "stale")).toBe(true);
					// An older scan cannot publish its delayed final page after another scan completes.
					const started = Promise.withResolvers<boolean>(),
						release = Promise.withResolvers<boolean>();
					page = async () => {
						started.resolve(true);
						await release.promise;
						return {
							members: [{ tenantId: "c", id: "ghost", eligible: true, sourceVersionMs: now + 8 }],
							nextCursor: null,
						};
					};
					const obsolete = failure(kit.reconcileTenant("c"));
					await started.promise;
					page = async () => ({ members: [], nextCursor: null });
					await kit.reconcileTenant("c");
					release.resolve(true);
					expect(await obsolete).toContain("Superseded");
					expect(await eligible("c", "ghost")).toBe(false);
					if (provider === "workos") {
						expect(
							await failure(
								send(
									e.sign(
										"dsync.group.user_removed",
										{ user: { organization_id: "a" }, group: { organization_id: "b" } },
										12,
									),
								),
							),
						).toContain("tenant mismatch");
						page = async ({ tenantId }) => ({
							members: [
								{
									tenantId,
									id: "new",
									eligible: true,
									sourceVersionMs: now + 50,
									groups: [{ type: "team", id: "staff" }],
								},
								{
									tenantId,
									subjectType: "team",
									id: "new",
									eligible: true,
									sourceVersionMs: now + 50,
								},
							],
							nextCursor: null,
						});
						await send(
							e.sign(
								"group.member_removed",
								{ group_id: "g", organization_membership_id: "m" },
								now + 48,
							),
						);
						await send(e.sign("dsync.group.updated", { id: "g", organization_id: "c" }, now + 50));
						expect(
							(
								await kit.source.resolvePrincipal({
									tenantId: "c",
									subject: { type: "team", id: "new" },
								})
							).group,
						).toBe(true);
						expect(await eligible("c", "new")).toBe(false);
					}
					const descriptor = {
						resourceType: "document",
						table: pg ? [schema, "document"] : "document",
						tenantColumn: "tenant_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						sharingTablePrefix: "document",
						resourceFromRow: (r: Readonly<Record<string, unknown>>) =>
							trustedResource({ type: "document", id: String(r.id) }, [], { title: r.title }),
					};
					const definition = {
						policy: definePolicy({
							version: "e2-fixture",
							resources: { document: { actions: ["update"] } },
							roles: {
								reader: { scope: "document", rules: [] },
								owner: {
									scope: "document",
									rules: [{ effect: "allow", permission: "document:update" }],
								},
							},
						}),
						resources: {
							document: {
								ownershipRole: "owner",
								memberRoles: { reader: "reader" },
								actions: { update: "document:update" },
								management: {
									members: "document:update",
									invitations: "document:update",
									ownership: "document:update",
								},
							},
						},
					};
					const shared = {
						definition,
						descriptors: { document: descriptor },
						identity: kit,
						listingCursorKey: generateListingCursorKey(),
						features: {
							listing: true,
							protectedWrites: {
								document: {
									environmentId: "test",
									authorityEpoch: "v1",
									journalPrefix: "e2journal",
									managed: {
										target: {
											schema: pg ? schema : "main",
											table: "document",
											userColumns: [
												"tenant_id",
												"id",
												"title",
												"version",
												"rolebook_sharing_revision",
											],
										},
										fields: [{ field: "title", column: "title", codec: "text" as const }],
									},
								},
							},
						},
						requireCapabilities: ["listing", "protectedWrites"] as const,
					};
					await sql.query(
						"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
					);
					const stack = postgres
						? await (async () => {
								const opts = {
									...shared,
									storage: { executor: postgres, policyStore: { schema } },
								};
								await planPostgresSharingStackMigrations(opts).apply();
								return createPostgresSharingStack(opts);
							})()
						: await (async () => {
								const opts = {
									...shared,
									descriptors: { document: { ...descriptor, table: "document" } },
									storage: { executor: present(sqlite) },
								};
								await planSqliteSharingStackMigrations(opts).apply();
								return createSqliteSharingStack(opts);
							})();
					await sql.query(
						"INSERT INTO document(tenant_id,id,title,version) VALUES('a','d','before','1')",
					);
					await present(stack.adapters.document).initializeResource({
						tenantId: "a",
						resourceId: "d",
						owner: actor,
						actor,
						occurredAt: new Date(),
					});
					const scope = { tenantId: "a", actor };
					const tenant = stack.sharing.forTenant(scope);
					const list = () =>
						tenant.listAccessible({ type: "document", action: "update", limit: 5 });
					expect((await list()).resources.length).toBe(1);
					const incarnationId = String(
						(await sql.query("SELECT incarnation_id FROM document_rolebook_owner")).rows[0]
							?.incarnation_id,
					);
					const writer = present(stack.protectedWrites?.document).forScope(scope);
					const intent = {
						resource: { type: "document", id: "d" },
						action: "update",
						expectedVersion: "1",
						postVersion: "2",
						incarnationId,
						idempotencyKey: crypto.randomUUID(),
						patch: { title: "after" },
					};
					expect((await writer.withManagedUpdate(intent)).status).toBe("committed");
					// A failing post-commit read on the kit source must surface as a classified listing unavailability, never a raw driver error.
					onRead = async () => {
						throw new Error("raw-driver-secret");
					};
					const readFailure = await failure(list());
					expect(readFailure).toContain("identity_evidence_missing");
					expect(readFailure).not.toContain("raw-driver-secret");
					// Commit the global change after a page reads its candidate, before the final
					// identity check. A fresh, independent write intent must also lose authority.
					const updated = Promise.withResolvers<boolean>(),
						commit = Promise.withResolvers<boolean>();
					beforeCommit = async () => {
						updated.resolve(true);
						await commit.promise;
					};
					onRead = async () => {
						await send(e.user("u", now + 99, "deleted"));
					};
					const listing = list();
					await updated.promise;
					const denied = failure(
						writer.withManagedUpdate({
							...intent,
							expectedVersion: "2",
							postVersion: "3",
							idempotencyKey: crypto.randomUUID(),
						}),
					);
					commit.resolve(true);
					expect((await listing).resources).toEqual([]);
					expect(await denied).toMatch(/denied|conflict/i);
					expect((await sql.query("SELECT version FROM document")).rows[0]?.version).toBe("2");
					for (const stmt of kit.migrations.rollback()) await sql.query(stmt);
				} finally {
					if (postgres) await postgres.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
					await pool?.end();
					await sqlite?.close();
					rmSync(dir, { recursive: true, force: true });
				}
			},
			60000,
		);
}
