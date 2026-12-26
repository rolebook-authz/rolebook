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
				let clock = now;
				let getUser: NonNullable<ProjectionOptions["getUser"]> = async ({ userId }) => ({
					id: userId,
					locked: false,
					banned: false,
				});
				let getMembership: NonNullable<ProjectionOptions["getMembership"]> = async ({
					tenantId,
					userId,
				}) => ({ tenantId, id: userId, eligible: true, sourceVersionMs: 200 });
				const options: ProjectionOptions = {
					webhookSecret: secret,
					now: () => clock,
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
					getUser: (input) => getUser(input),
					getMembership: (input) => getMembership(input),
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
				/** Removals learned from authoritative reads, against delayed webhooks and later sweeps. */
				async function orderingContract() {
					const activeUser = getUser,
						activeMembership = getMembership;
					const sweep = async (at: number, members: Readonly<Record<string, number>>) => {
						clock = at;
						page = async ({ tenantId }) => ({
							members: Object.entries(members).map(([id, sourceVersionMs]) => ({
								tenantId,
								id,
								eligible: true,
								sourceVersionMs,
							})),
							nextCursor: null,
						});
						await kit.reconcileTenant("d");
					};
					const deliver = async (id: string, version: number, deleted = false) => {
						await send(e.member("d", id, version, deleted));
						return eligible("d", id);
					};
					/** An event no newer than the last one applied must change neither access nor facts. */
					const ignores = async (id: string, version: number, deleted = false) => {
						const before = await row("projection", `tenant_id='d' AND id='${id}'`);
						await deliver(id, version, deleted);
						expect(await row("projection", `tenant_id='d' AND id='${id}'`)).toEqual(before);
					};

					// Offset paging: a removal between two page reads makes the listing skip a valid member.
					const provider = new Map([
						["leaves", 10],
						["stays", 11],
						["missed", 12],
						["last", 13],
					]);
					let betweenPages: (() => Promise<unknown>) | undefined;
					const offsetPage: typeof page = async ({ tenantId, cursor }) => {
						const offset = Number(cursor ?? 0);
						if (offset) {
							const action = betweenPages;
							betweenPages = undefined;
							await action?.();
						}
						const rows = [...provider].slice(offset, offset + 2);
						return {
							members: rows.map(([id, sourceVersionMs]) => ({
								tenantId,
								id,
								eligible: true,
								sourceVersionMs,
							})),
							nextCursor: rows.length === 2 ? String(offset + 2) : null,
						};
					};
					page = offsetPage;
					await kit.reconcileTenant("d");
					expect(await eligible("d", "missed")).toBe(true);
					clock = now + 10;
					betweenPages = async () => {
						provider.delete("leaves");
						await deliver("leaves", 20, true);
					};
					await kit.reconcileTenant("d");
					expect(await eligible("d", "missed")).toBe(false);
					// A sweep in the same millisecond cannot prove that it began after the absence.
					await kit.reconcileTenant("d");
					expect(await eligible("d", "missed")).toBe(false);
					clock = now + 11;
					await kit.reconcileTenant("d");
					for (const id of ["stays", "missed", "last"]) expect(await eligible("d", id)).toBe(true);
					expect(await eligible("d", "leaves")).toBe(false);

					// A stale listing never restores a member removed by a delivered deletion, before or
					// after another sweep confirms the absence.
					await sweep(now + 12, { leaves: 10 });
					expect(await eligible("d", "leaves")).toBe(false);
					await sweep(now + 13, { leaves: 20 });
					expect(await eligible("d", "leaves")).toBe(false);
					await sweep(now + 14, {});
					await sweep(now + 15, { leaves: 20 });
					expect(await eligible("d", "leaves")).toBe(false);
					// The confirmed absence also outranks a re-add that was itself undone before the sweep.
					expect(await deliver("leaves", 25)).toBe(false);
					await sweep(now + 16, { leaves: 26 });
					expect(await eligible("d", "leaves")).toBe(true);

					// A deletion delivered after the absence does not lower the removal time.
					await deliver("late", 30);
					await sweep(now + 20, {});
					expect(await deliver("late", 40, true)).toBe(false);
					expect(await deliver("late", 50)).toBe(false);
					await sweep(now + 21, { late: 40 });
					expect(await eligible("d", "late")).toBe(false);
					expect(await deliver("late", now + 20)).toBe(true);
					// Without an absence in between, a sweep cannot restore the deleted version either.
					await deliver("deleted-only", 40, true);
					await sweep(now + 22, { "deleted-only": 40 });
					expect(await eligible("d", "deleted-only")).toBe(false);

					// A sweep read before a newer authoritative absence cannot undo it. The next one can.
					await deliver("raced", 30);
					getMembership = async () => undefined;
					clock = now + 30;
					page = async ({ tenantId }) => {
						clock = now + 31;
						await kit.refetchUser("raced", "d");
						return {
							members: [{ tenantId, id: "raced", eligible: true, sourceVersionMs: 35 }],
							nextCursor: null,
						};
					};
					await kit.reconcileTenant("d");
					expect(await eligible("d", "raced")).toBe(false);
					expect(await deliver("raced", 36)).toBe(false);
					expect(await deliver("raced", now + 30)).toBe(false);
					await sweep(now + 32, { raced: 35 });
					expect(await eligible("d", "raced")).toBe(true);

					// An absent member unknown to the projection is ordered in the same way.
					await kit.refetchUser("unknown", "d");
					expect(await deliver("unknown", 60)).toBe(false);
					expect(await deliver("unknown", now + 32)).toBe(true);

					// A lookup that overlaps the start of a sweep finds the member gone after the sweep read
					// its page. The page cannot undo that, even at an unchanged version.
					await deliver("overlapped", 35);
					page = async ({ tenantId }) => {
						clock = now + 33;
						getMembership = async () => {
							clock = now + 35;
							return undefined;
						};
						await kit.refetchUser("overlapped", "d");
						return {
							members: [{ tenantId, id: "overlapped", eligible: true, sourceVersionMs: 35 }],
							nextCursor: null,
						};
					};
					clock = now + 34;
					await kit.reconcileTenant("d");
					expect(await eligible("d", "overlapped")).toBe(false);
					expect(await deliver("overlapped", now + 34)).toBe(false);
					await sweep(now + 36, { overlapped: 35 });
					expect(await eligible("d", "overlapped")).toBe(true);
					getMembership = async () => undefined;

					// Webhook events are stamped after the `updated_at` that a listing reports. A member
					// admitted by webhook and missed by any number of sweeps still returns when listed.
					expect(await deliver("hooked", 1016)).toBe(true);
					await sweep(now + 37, {});
					expect(await eligible("d", "hooked")).toBe(false);
					for (const version of [1001, 1015, 1017, now + 36])
						expect(await deliver("hooked", version)).toBe(false);
					await sweep(now + 38, {});
					expect(await deliver("hooked", now + 37)).toBe(false);
					await sweep(now + 39, { hooked: 1000 });
					expect(await eligible("d", "hooked")).toBe(true);
					// The restore remembers the newest event applied before the absence, so a delayed older
					// event can neither remove the member nor replace the listed facts.
					expect(await deliver("hooked", 1015, true)).toBe(true);
					for (const version of [1015, 1016]) await ignores("hooked", version);
					expect(await deliver("hooked", 1017, true)).toBe(false);
					// The same holds after an authoritative lookup finds the member absent.
					await deliver("looked", 1016);
					await kit.refetchUser("looked", "d");
					expect(await deliver("looked", 1017)).toBe(false);
					await sweep(now + 40, { looked: 1000 });
					expect(await eligible("d", "looked")).toBe(true);
					// A lookup that restores the member remembers that event too, also after a second absence.
					await deliver("refound", 1016);
					await kit.refetchUser("refound", "d");
					await kit.refetchUser("refound", "d");
					expect(await eligible("d", "refound")).toBe(false);
					getMembership = async ({ tenantId, userId }) => ({
						tenantId,
						id: userId,
						eligible: true,
						sourceVersionMs: 1000,
					});
					await kit.refetchUser("refound", "d");
					expect(await eligible("d", "refound")).toBe(true);
					expect(await deliver("refound", 1015, true)).toBe(true);
					for (const version of [1015, 1016]) await ignores("refound", version);
					expect(await deliver("refound", 1017, true)).toBe(false);
					getMembership = async () => undefined;
					// An older deletion that arrives during the absence does not lower that version. One at
					// the same version still wins the tie, so a listing of that version cannot restore it.
					for (const id of ["outdated", "tied"]) await deliver(id, 1016);
					await sweep(now + 40, {});
					await deliver("outdated", 1015, true);
					await deliver("tied", 1016, true);
					await sweep(now + 41, { outdated: 1000, tied: 1016 });
					expect(await eligible("d", "outdated")).toBe(true);
					await ignores("outdated", 1015, true);
					expect(await eligible("d", "tied")).toBe(false);
					// An ineligible answer or a global deletion that is older than the last event keeps it.
					await deliver("suspended", 1016);
					await deliver("erased", 1016);
					await sweep(now + 42, {});
					getMembership = async ({ tenantId, userId }) => ({
						tenantId,
						id: userId,
						eligible: false,
						sourceVersionMs: 1000,
					});
					await kit.refetchUser("suspended", "d");
					await send(e.user("erased", 1000, "deleted"));
					await kit.refetchUser("erased");
					// An older ineligible answer does not turn a delivered deletion into an absence either.
					await deliver("inactive", 1001, true);
					await kit.refetchUser("inactive", "d");
					await sweep(now + 43, { suspended: 1000, erased: 1000, inactive: 1001 });
					expect(await eligible("d", "inactive")).toBe(false);
					for (const [id, version] of [
						["suspended", 1016],
						["erased", 1017],
					] as const) {
						expect(await eligible("d", id)).toBe(false);
						expect(Number((await row("sync_state", `id='${id}'`))?.source_version_or_ts)).toBe(
							version,
						);
					}
					getMembership = async () => undefined;

					// A re-add one millisecond after a deletion, missed by a sweep that starts in that same
					// millisecond, returns with the next sweep. The deleted version itself never does.
					await deliver("readded", now + 40, true);
					await sweep(now + 41, {});
					await sweep(now + 43, { readded: now + 40 });
					expect(await eligible("d", "readded")).toBe(false);
					await sweep(now + 44, { readded: now + 41 });
					expect(await eligible("d", "readded")).toBe(true);
					// The order of arrival does not matter: here the deletion arrives after the absence.
					await deliver("reversed", 100);
					await sweep(now + 45, {});
					await deliver("reversed", now + 44, true);
					await sweep(now + 47, { reversed: now + 44 });
					expect(await eligible("d", "reversed")).toBe(false);
					await sweep(now + 48, { reversed: now + 45 });
					expect(await eligible("d", "reversed")).toBe(true);

					// A webhook that lands during a sweep protects the member from that sweep only if its
					// event is at least as new as the sweep. A late retry of an older event does not.
					for (const id of ["removed", "confirmed", "listed"]) await deliver(id, 100);
					page = async ({ tenantId, cursor }) => {
						if (!cursor)
							return {
								members: [{ tenantId, id: "listed", eligible: true, sourceVersionMs: 100 }],
								nextCursor: "next",
							};
						await deliver("removed", 105);
						await deliver("confirmed", clock);
						await deliver("listed", 105);
						await deliver("unseen", clock - 1);
						return { members: [], nextCursor: null };
					};
					for (const at of [now + 50, now + 51]) {
						clock = at;
						await kit.reconcileTenant("d");
						expect(await eligible("d", "removed")).toBe(false);
						expect(await eligible("d", "unseen")).toBe(false);
						for (const id of ["confirmed", "listed"]) expect(await eligible("d", id)).toBe(true);
					}
					// The protection ends with that sweep.
					await sweep(now + 52, {});
					expect(await eligible("d", "confirmed")).toBe(false);
					// A lookup that confirms the member during a sweep protects them from it at any version.
					await deliver("refetched", 100);
					getMembership = activeMembership;
					page = async () => {
						await kit.refetchUser("refetched", "d");
						return { members: [], nextCursor: null };
					};
					clock = now + 53;
					await kit.reconcileTenant("d");
					expect(await eligible("d", "refetched")).toBe(true);

					// A provider clock ahead of the local one delays the restore but never makes it permanent.
					await deliver("ahead", now + 1000);
					await sweep(now + 60, {});
					expect(await eligible("d", "ahead")).toBe(false);
					await sweep(now + 1001, { ahead: now + 1000 });
					expect(await eligible("d", "ahead")).toBe(false);
					await sweep(now + 1002, { ahead: now + 1000 });
					expect(await eligible("d", "ahead")).toBe(true);
					// While the provider clock is ahead, repeated absences keep rejecting an event that is
					// newer than the local clock but older than the member's last one.
					await deliver("skewed", now + 3000);
					await sweep(now + 1002, {});
					await sweep(now + 1003, {});
					expect(await deliver("skewed", now + 2000)).toBe(false);
					// A second absence dated earlier, by a sweep that started before the first was recorded,
					// keeps the later removal time.
					await deliver("kept", 70);
					getMembership = async () => undefined;
					clock = now + 1010;
					await kit.refetchUser("kept", "d");
					await sweep(now + 1003, {});
					expect(await deliver("kept", now + 1009)).toBe(false);
					expect(await deliver("kept", now + 1010)).toBe(true);
					// Restoring never raises the version to local time, so a removal below it still applies.
					await deliver("healed", 70);
					await sweep(now + 1003, {});
					await sweep(now + 1004, { healed: 70 });
					expect(await eligible("d", "healed")).toBe(true);
					expect(await deliver("healed", 71, true)).toBe(false);

					// A sweep that lists a member as ineligible removes them as of its start, like one that
					// omits them. The listed version can be lower than the stored one, because webhook events
					// are stamped after the `updated_at` that a listing reports.
					await deliver("vanished", 1016);
					await sweep(now + 1100, {});
					for (const id of ["demoted", "early", "timely"]) await deliver(id, 1016);
					await deliver("relapsed", 1016, true);
					for (const id of ["deactivated", "checked"]) await deliver(id, 1000);
					getMembership = activeMembership;
					clock = now + 1102;
					page = async ({ tenantId }) => {
						// Before the page is read, a lookup confirms one member and two events arrive.
						await kit.refetchUser("checked", "d");
						await deliver("early", clock - 1);
						await deliver("timely", clock);
						return {
							members: Object.entries({
								demoted: 1010,
								relapsed: 1010,
								vanished: 1010,
								early: 1010,
								timely: 1010,
								deactivated: 2000,
								checked: 2000,
								invited: 500,
							}).map(([id, sourceVersionMs]) => ({
								tenantId,
								id,
								eligible: false,
								sourceVersionMs,
							})),
							nextCursor: null,
						};
					};
					await kit.reconcileTenant("d");
					getMembership = async () => undefined;
					for (const id of [
						"demoted",
						"relapsed",
						"vanished",
						"early",
						"deactivated",
						"checked",
						"invited",
					])
						expect(await eligible("d", id)).toBe(false);
					// Only an event at least as new as the sweep protects a member from it.
					expect(await eligible("d", "timely")).toBe(true);
					// An event older than the sweep restores none of them, even if it is newer than the
					// listed version. One at the start of the sweep does.
					for (const id of ["demoted", "relapsed", "vanished", "deactivated", "checked", "invited"])
						expect(await deliver(id, now + 1101)).toBe(false);
					expect(await deliver("relapsed", now + 1102)).toBe(true);
					// A later listing restores a member listed as ineligible only above that version. If the
					// stored version was the newer one, the removal is an absence, and any version restores.
					// Repeated ineligible listings keep the version fixed and advance the absence time.
					clock = now + 1103;
					page = async ({ tenantId }) => ({
						members: [
							{ tenantId, id: "deactivated", eligible: true, sourceVersionMs: 2000 },
							{ tenantId, id: "demoted", eligible: true, sourceVersionMs: 1000 },
							{ tenantId, id: "invited", eligible: false, sourceVersionMs: 500 },
						],
						nextCursor: null,
					});
					await kit.reconcileTenant("d");
					expect(await eligible("d", "demoted")).toBe(true);
					expect(await eligible("d", "deactivated")).toBe(false);
					expect(Number((await row("sync_state", "id='invited'"))?.source_version_or_ts)).toBe(501);
					expect(await deliver("invited", now + 1102)).toBe(false);
					expect(await deliver("invited", now + 1103)).toBe(true);
					await sweep(now + 1104, { deactivated: 2001, demoted: 1000 });
					expect(await eligible("d", "deactivated")).toBe(true);
					// A late retry dated before the sweep start cannot protect a member whom an earlier page
					// listed as ineligible, even if a lookup had confirmed them before that page.
					for (const id of ["retried", "rechecked"]) await deliver(id, 100);
					getMembership = async ({ tenantId, userId }) => ({
						tenantId,
						id: userId,
						eligible: true,
						sourceVersionMs: 100,
					});
					clock = now + 1106;
					page = async ({ tenantId, cursor }) => {
						if (!cursor) {
							await kit.refetchUser("rechecked", "d");
							return {
								members: [
									{ tenantId, id: "retried", eligible: false, sourceVersionMs: 500 },
									{ tenantId, id: "rechecked", eligible: false, sourceVersionMs: 500 },
								],
								nextCursor: "next",
							};
						}
						for (const id of ["retried", "rechecked"]) await deliver(id, 600);
						return { members: [], nextCursor: null };
					};
					await kit.reconcileTenant("d");
					getMembership = async () => undefined;
					for (const id of ["retried", "rechecked"]) {
						expect(await eligible("d", id)).toBe(false);
						expect(await deliver(id, now + 1105)).toBe(false);
						expect(await deliver(id, now + 1106)).toBe(true);
					}
					// An authoritative ineligible answer during a sweep does not exempt the member from it,
					// whether the sweep omitted them, listed them ineligible, or listed them active earlier.
					for (const id of [
						"refetchedFalse",
						"refetchedFalseMid",
						"refetchedFalseListed",
						"refetchedFalseAfterTrue",
					])
						await deliver(id, 1000);
					getMembership = async ({ tenantId, userId }) => ({
						tenantId,
						id: userId,
						eligible: false,
						sourceVersionMs: 2000,
					});
					clock = now + 1108;
					page = async ({ tenantId, cursor }) => {
						if (!cursor) {
							return {
								members: [
									{ tenantId, id: "refetchedFalseListed", eligible: false, sourceVersionMs: 2000 },
									{
										tenantId,
										id: "refetchedFalseAfterTrue",
										eligible: true,
										sourceVersionMs: 1000,
									},
								],
								nextCursor: "next",
							};
						}
						for (const id of [
							"refetchedFalse",
							"refetchedFalseMid",
							"refetchedFalseListed",
							"refetchedFalseAfterTrue",
						])
							await kit.refetchUser(id, "d");
						for (const id of [
							"refetchedFalseMid",
							"refetchedFalseListed",
							"refetchedFalseAfterTrue",
						])
							await deliver(id, 2010);
						return { members: [], nextCursor: null };
					};
					await kit.reconcileTenant("d");
					getMembership = async () => undefined;
					for (const id of [
						"refetchedFalse",
						"refetchedFalseMid",
						"refetchedFalseListed",
						"refetchedFalseAfterTrue",
					])
						expect(await eligible("d", id)).toBe(false);
					expect(await deliver("refetchedFalse", 2010)).toBe(false);
					// A removal event that lands after a sweep listed the member is not an absence, because
					// the sweep saw the member. The event for the re-add still restores them.
					await deliver("flapped", 100);
					clock = now + 1110;
					page = async ({ tenantId, cursor }) => {
						if (!cursor)
							return {
								members: [{ tenantId, id: "flapped", eligible: true, sourceVersionMs: now + 1050 }],
								nextCursor: "next",
							};
						await deliver("flapped", now + 1056, true);
						return { members: [], nextCursor: null };
					};
					await kit.reconcileTenant("d");
					expect(await eligible("d", "flapped")).toBe(false);
					expect(await deliver("flapped", now + 1062)).toBe(true);

					// A user deletion dated before a recorded absence stays a deletion. After an active answer
					// clears it, a listing of the deleted version, or of the last event's, restores nothing.
					for (const id of ["purged", "wiped"]) await deliver(id, 1016);
					await sweep(now + 1120, {});
					await send(e.user("purged", 1500, "deleted"));
					// A repeated delivery does not move the version again.
					for (let i = 0; i < 2; i++) await send(e.user("wiped", 1000, "deleted"));
					for (const id of ["purged", "wiped"]) await kit.refetchUser(id);
					await sweep(now + 1121, { purged: 1500, wiped: 1016 });
					for (const id of ["purged", "wiped"]) expect(await eligible("d", id)).toBe(false);
					expect(Number((await row("sync_state", "id='wiped'"))?.source_version_or_ts)).toBe(1017);
					await sweep(now + 1122, { purged: 1501, wiped: 1017 });
					for (const id of ["purged", "wiped"]) expect(await eligible("d", id)).toBe(true);
					// When the absence was only one millisecond above the stored version, the tombstone
					// steps two milliseconds past it so a later empty sweep does not creep the version and
					// a listing one millisecond newer restores once cleared.
					await deliver("pinched", now + 1125);
					await sweep(now + 1126, {});
					await send(e.user("pinched", now + 1100, "deleted"));
					await kit.refetchUser("pinched");
					await sweep(now + 1127, {});
					expect(Number((await row("sync_state", "id='pinched'"))?.source_version_or_ts)).toBe(
						now + 1126,
					);
					await sweep(now + 1128, { pinched: now + 1126 });
					expect(await eligible("d", "pinched")).toBe(true);

					// Without `updatedAtMs`, an authoritative revocation is ordered at the lookup.
					const lookups: Record<string, Awaited<ReturnType<typeof getUser>>> = {
						banned: { id: "banned", banned: true, locked: false },
						locked: { id: "locked", banned: false, locked: true },
						deleted: { id: "deleted", banned: false, locked: false, deleted: true },
					};
					getMembership = activeMembership;
					for (const [id, user] of Object.entries(lookups)) {
						getUser = async () => user;
						await deliver(id, 80);
						await kit.refetchUser(id, "d");
						expect(await status(id)).toBe(id);
						await send(e.user(id, 90, "active"));
						await send(e.user(id, clock, "active"));
						expect(await status(id)).toBe(id);
						expect(await deliver(id, 95)).toBe(false);
						// An authoritative active answer restores access.
						getUser = activeUser;
						await kit.refetchUser(id, "d");
						expect(await eligible("d", id)).toBe(true);
					}
					// A wrong missing answer counts as a deletion in every tenant. Sweeps cannot undo it, and
					// neither can an active answer alone. A lookup per tenant restores access.
					await deliver("mistaken", 80);
					getUser = async () => undefined;
					await kit.refetchUser("mistaken");
					getUser = activeUser;
					await kit.refetchUser("mistaken");
					expect(await status("mistaken")).toBe("active");
					await sweep(clock + 1, { mistaken: 80 });
					expect(await eligible("d", "mistaken")).toBe(false);
					await kit.refetchUser("mistaken", "d");
					expect(await eligible("d", "mistaken")).toBe(true);
					// A provider version is used as given, so a newer event can lift the ban.
					await deliver("versioned", 80);
					getUser = async ({ userId }) => ({
						id: userId,
						banned: true,
						locked: false,
						updatedAtMs: 100,
					});
					await kit.refetchUser("versioned");
					await send(e.user("versioned", 100, "active"));
					expect(await eligible("d", "versioned")).toBe(false);
					await send(e.user("versioned", 101, "active"));
					expect(await eligible("d", "versioned")).toBe(true);
					// Without one, a ban is ordered at the finish of the lookup, so an event stamped during
					// the lookup cannot lift it; only a strictly newer event does.
					await deliver("unbanned", 80);
					const lookupStart = clock;
					getUser = async ({ userId }) => {
						clock = lookupStart + 5;
						return { id: userId, banned: true, locked: false };
					};
					await kit.refetchUser("unbanned");
					expect(await status("unbanned")).toBe("banned");
					await send(e.user("unbanned", lookupStart + 1, "active"));
					expect(await status("unbanned")).toBe("banned");
					expect(await eligible("d", "unbanned")).toBe(false);
					await send(e.user("unbanned", lookupStart + 5, "active"));
					expect(await status("unbanned")).toBe("banned");
					await send(e.user("unbanned", lookupStart + 6, "active"));
					expect(await status("unbanned")).toBe("active");
					expect(await eligible("d", "unbanned")).toBe(true);
					// An active answer keeps the stored version, so a ban below local time still applies.
					getUser = activeUser;
					await kit.refetchUser("versioned");
					await send(e.user("versioned", 102, "banned"));
					expect(await eligible("d", "versioned")).toBe(false);

					clock = now;
				}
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
						await send(e.member("c", "arrived", now + 1));
						return { members: [], nextCursor: null };
					};
					await kit.reconcileTenant("c");
					expect(await eligible("c", "arrived")).toBe(true);
					expect(await eligible("c", "absent")).toBe(false);
					expect(Number((await row("projection", "id='absent'"))?.revision)).toBe(2);
					expect(Number((await row("sync_state", "id='absent'"))?.tombstone_at_ms)).toBe(now);
					// An absence outranks every older event, including one that was never delivered before it.
					for (const version of [8, 9, now - 1]) {
						await send(e.member("c", "absent", version));
						expect(await eligible("c", "absent")).toBe(false);
					}
					await send(e.member("c", "absent", now));
					expect(await eligible("c", "absent")).toBe(true);
					await send(e.member("c", "stale", 30));
					expect(await eligible("c", "stale")).toBe(false);
					// The sweep confirmed this removal, so an event between the two is stale as well.
					await send(e.member("c", "stale", 31));
					expect(await eligible("c", "stale")).toBe(false);
					await send(e.member("c", "stale", now));
					expect(await eligible("c", "stale")).toBe(true);
					await orderingContract();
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
					try {
						await updated.promise;
						const write = () =>
							failure(
								writer.withManagedUpdate({
									...intent,
									expectedVersion: "2",
									postVersion: "3",
									idempotencyKey: crypto.randomUUID(),
								}),
							);
						// PostgreSQL waits for the open identity change. SQLite refuses a second writer at
						// once and does not retry it, so its next write is the one that must lose authority.
						const contended = write();
						if (!pg) expect(await contended).toContain("database is locked");
						commit.resolve(true);
						expect((await listing).resources).toEqual([]);
						expect(await (pg ? contended : write())).toMatch(/denied|conflict/i);
					} finally {
						commit.resolve(true);
						await listing.catch(() => {});
					}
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
