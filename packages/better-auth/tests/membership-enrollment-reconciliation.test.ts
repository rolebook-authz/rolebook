import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createSharing,
	createHmacInvitationTokens,
	defineSharing,
	type SharingAdapter,
} from "@rolebook/sharing";
import {
	createPgExecutor,
	createPostgresSharingAdapter,
	applyPostgresMigrations,
	createResourceSharingMigrations,
} from "@rolebook/sharing-postgres";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import { createMembershipBindingVerifier, type BindingPgPool } from "../src/membership-binding.js";
import { createMembershipEnroller } from "../src/membership-enrollment.js";
import { readText, SQLITE_ENCODING } from "../src/membership-evidence.js";
import type { Dialect, Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import {
	removalIssuer,
	type Phase,
	type Mandate,
} from "../src/membership-reconciliation-intent.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { planReconciliation, verifyDeployment } from "../src/membership-reconciliation-plan.js";
import {
	createMembershipAdmitter,
	createMembershipReconciler,
	enrollmentWitness,
	type ReconcileRequest,
} from "../src/membership-reconciliation.js";
import { resolveTables } from "../src/tables.js";
import { createScratchDatabase, requireSetupCapabilities, SETUP_CAPS } from "./pg-setup.js";

import { created, ledger, MiB, replay } from "./membership-enrollment-fixtures.js";
import { dropScratchDatabase } from "./membership-reconciliation-fixtures.js";
import { onRolebookConnection } from "./sqlite-second-connection.js";

setDefaultTimeout(60_000);
requireSetupCapabilities("membership enrollment and reconciliation");

test("SQLite evidence decodes only complete uppercase bytes, including large values", () => {
	const decode = (hex: string) =>
		readText({ value: hex, [SQLITE_ENCODING]: "41" }, "sqlite", "text", "value");
	expect(decode("")).toBe("");
	expect(decode("30394146C3AB")).toBe("09AFë");
	expect(decode("EFBBBF410042")).toBe("\uFEFFA\0B");
	for (const invalid of ["0", "ABC", "ab", "4a", "4G", "4/", "4:", "4@", "41\0F", "FF"])
		expect(decode(invalid)).toBeUndefined();
	const large = "C3AB".repeat(MiB);
	expect(decode(large)).toBe("ë".repeat(MiB));
	expect(decode(`${large}0G`)).toBeUndefined();
});

const owner = { type: "user", id: "boss" } as const;
const target = { type: "user", id: "alice" } as const;

// Start with just the application and Sharing tables. In particular, do not synthesize
// the ledger or bind the deployment anchor as the isolated reconciliation fixture does.
async function enrolled(
	dialect: Dialect,
	tenants = ["t", "u"],
	initial?: { tenure: string; account: string },
) {
	const incarnations = (id: string) =>
		initial && id === target.id ? initial : { tenure: `m-${id}`, account: `a-${id}` };
	const postgres = dialect === "postgres";
	const scratch = postgres
		? await createScratchDatabase(`rbint_${crypto.randomUUID().replaceAll("-", "")}`)
		: undefined;
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rbrec-")));
	const filename = join(dir, "main.db");
	const db = postgres ? undefined : new Database(filename);
	const pool = scratch
		? new pg.Pool({
				connectionString: scratch.url,
				options: "-c search_path=rolebook,pg_catalog",
				max: 5,
			})
		: undefined;
	const sql = pool ? createPgExecutor(pool) : undefined;
	const app = postgres ? "app." : "";
	const rec = postgres ? "rolebook_reconciliation.rblm_rec_" : "main.rblm_rec_";
	const resource = postgres ? "res." : "";
	const pgq =
		(client: pg.Pool | pg.PoolClient): InspectionQuery =>
		async (text, values) =>
			(await client.query(text, [...values])).rows;
	const raw: InspectionQuery = pool
		? pgq(pool)
		: async (text, values) => {
				if (!db) throw Error();
				const stmt = db.prepare(text);
				try {
					return stmt.all(...values) as Row[];
				} finally {
					stmt.finalize();
				}
			};
	const query = async (text: string, values: string[] = []) => {
		let index = 0;
		return raw(postgres ? text.replaceAll("?", () => `$${++index}`) : text, values);
	};
	const type = "item";
	const descriptor = {
		resourceType: type,
		table: postgres ? ["res", `${type}s`] : `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: `rb_${type}`,
		...(postgres
			? {
					tenantSqlType: "text" as const,
					resourceSqlType: "text" as const,
					hierarchyControl: { schema: "ctl", prefix: "ctl" },
				}
			: {}),
		resourceFromRow: (row: Row) => trustedResource({ type, id: String(row.id) }, []),
	};
	const config = {
		deploymentId: "dep",
		ledger,
		tenancy: {
			mode: "membership-table",
			user: { incarnation: "account" },
			membership: {
				table: "member",
				tenant: "tenant",
				subject: "uid",
				tenure: "tenure",
				eligibility: { column: "status", equals: "on" },
			},
		},
		catalog: {
			resourceTypes: [type],
			descriptors: { item: descriptor },
			...(postgres ? { sharingSchema: "rolebook" } : {}),
		},
	};
	const context = { dialect, tables: resolveTables(postgres ? { schema: "app" } : undefined) };
	const c = captureBinding(config, context);
	const users = ["alice", "boss"];
	let worker: ReturnType<typeof createBunSqliteQueryExecutor> | undefined;
	async function close() {
		try {
			await worker?.close();
			db?.close();
			await pool?.end();
			if (scratch) await dropScratchDatabase(scratch);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	try {
		if (pool)
			await pool.query(
				"CREATE SCHEMA rolebook;CREATE SCHEMA rolebook_membership;CREATE SCHEMA ctl;CREATE SCHEMA app;CREATE SCHEMA res",
			);
		db?.exec(
			"PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA foreign_keys=ON;PRAGMA busy_timeout=0",
		);
		await query(`CREATE TABLE ${app}"user" (id TEXT NOT NULL PRIMARY KEY,account TEXT NOT NULL)`);

		await query(
			`CREATE TABLE ${app}member (tenant TEXT NOT NULL,uid TEXT NOT NULL,tenure TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(tenant,uid))`,
		);
		for (const id of users) {
			const { tenure, account } = incarnations(id);
			await query(`INSERT INTO ${app}"user" VALUES (?,?)`, [id, account]);

			for (const t of tenants)
				await query(`INSERT INTO ${app}member VALUES (?,?,?,'on')`, [t, id, tenure]);
		}
		await query(
			`CREATE TABLE ${resource}${type}s (tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(tenant_id,id))`,
		);
		if (db)
			await onRolebookConnection(db, (executor) =>
				applyResourceSharingMigrations(executor, descriptor as never),
			);
		if (sql)
			await applyPostgresMigrations(sql, createResourceSharingMigrations(descriptor as never), {
				attempts: 1,
			});
		const connection = db ?? (pool as unknown as BindingPgPool);
		expect(await createMembershipEnroller(config, context).enroll(connection)).toEqual(created);
		const offline = async <T>(operation: (q: InspectionQuery) => Promise<T>) => {
			const client = await pool?.connect();
			const q = client ? pgq(client) : raw;
			try {
				await q(
					postgres ? "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE" : "BEGIN IMMEDIATE",
					[],
				);
				const value = await operation(q);
				await q("COMMIT", []);
				return value;
			} catch (error) {
				await q("ROLLBACK", []);
				throw error;
			} finally {
				client?.release();
			}
		};
		const pinned = enrollmentWitness(
			c,
			tenants.flatMap((tenant_id) =>
				users.map((subject_id) => ({
					tenant_id,
					subject_id,
					...incarnations(subject_id),
				})),
			),
		);
		const seal = await offline((q) =>
			planReconciliation(c, "epoch", { bareUser: false }).arm(q, pinned),
		);
		expect(seal).toMatchObject({
			count: String(tenants.length * users.length),
			witness: pinned.sha256,
		});
		expect(seal.layout).toMatch(/^[a-f0-9]{64}$/i);
		if (db) worker = createBunSqliteQueryExecutor({ filename, maxConnections: 1 });
		const executor = sql ?? worker;
		if (!executor) throw Error();
		const adapterConfig = {
			resource: descriptor as never,
			async lockEligibleSubjects(input: {
				tenantId: string;
				subjects: readonly { type: string; id: string }[];
				executor: { query(text: string, values: string[]): Promise<{ rows: readonly Row[] }> };
			}) {
				for (const subject of input.subjects) {
					if (subject.type !== "user") return false;
					const result = await input.executor.query(
						`SELECT subject_id FROM ${app}rb_binding WHERE tenant_id=${postgres ? "$1" : "?"} AND subject_id=${postgres ? "$2" : "?"} AND state='active'`,
						[input.tenantId, subject.id],
					);
					if (result.rows.length !== 1) return false;
				}
				return true;
			},
		};
		const adapter = sql
			? createPostgresSharingAdapter({ ...adapterConfig, executor: sql })
			: createSqliteSharingAdapter({
					...adapterConfig,
					executor: worker as ReturnType<typeof createBunSqliteQueryExecutor>,
				});
		const actions = ["read", "members", "invitations", "ownership"];
		const sharing = createSharing({
			definition: defineSharing({
				policy: definePolicy({
					resources: { item: { actions } },
					roles: {
						item_owner: {
							scope: type,
							rules: actions.map((action) => ({
								effect: "allow" as const,
								permission: `item:${action}` as const,
							})),
						},
						item_viewer: { scope: type, rules: [{ effect: "allow", permission: "item:read" }] },
					},
				}),
				resources: {
					item: {
						memberRoles: { viewer: "item_viewer" },
						ownershipRole: "item_owner",
						actions: {
							read: "item:read",
							members: "item:members",
							invitations: "item:invitations",
							ownership: "item:ownership",
						},
						management: {
							members: "item:members",
							invitations: "item:invitations",
							ownership: "item:ownership",
						},
						adapter: adapter as SharingAdapter,
					},
				},
			}),
			identity: {
				async resolvePrincipal(input) {
					return {
						eligible: true,
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
		});
		const issuer = removalIssuer("dep", "epoch");
		const gate = createMembershipReconciler(c, seal, issuer, sharing, executor);
		const request = (phase: Phase, extra: Partial<Mandate> = {}): ReconcileRequest => {
			const mandate: Mandate = {
				tenantId: "t",
				subjectId: "alice",
				operationId: "op",
				expectedGeneration: 1n,
				intent: "remove",
				nextM: null,
				nextU: null,
				phase,
				actor: "boss",
				actorGeneration: 1n,
				oldM: "m-alice",
				oldU: "a-alice",
				permanent: true,
				proof: "event",
				sessionsInvalidated: true,
				...extra,
			};
			const { tenantId, subjectId, operationId, expectedGeneration, intent } = mandate;
			return Object.freeze({
				tenantId,
				subjectId,
				operationId,
				expectedGeneration,
				intent,
				nextM: mandate.nextM,
				nextU: mandate.nextU,
				authority: issuer.issue(mandate),
			});
		};
		const seed = async (kind: "grantRole" | "issueInvitation", id: string) => {
			const tenantId = "t";
			await query(`INSERT INTO ${resource}items(tenant_id,id,version) VALUES ('t',?,'v1')`, [id]);
			expect(
				await adapter.initializeResource({
					tenantId,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const key = `seed-${kind}`;
			const tenant = sharing.forTenant({ tenantId, actor: owner });
			const role = "viewer";
			const base = { resource: { type, id }, role, idempotencyKey: key } as const;
			const answer = await tenant.execute(
				kind === "grantRole"
					? { ...base, kind, subject: target }
					: {
							...base,
							kind,
							recipient: { type: "subject", subject: target },
							expiresAt: new Date(Date.now() + 360000),
						},
			);
			expect(answer).toMatchObject({ ok: true, code: "APPLIED" });
			// Independently model the original issuing transaction's companion records for Wave 2.
			const prefix = `rb_${type}_rolebook_`;
			const event = (
				await query(`SELECT * FROM ${prefix}audit WHERE tenant_id=? AND idempotency_key=?`, [
					tenantId,
					key,
				])
			)[0];
			const receipt = (
				await query(`SELECT * FROM ${prefix}idempotency WHERE tenant_id=? AND idempotency_key=?`, [
					tenantId,
					key,
				])
			)[0];
			if (!event || !receipt) throw Error("missing fixture evidence");
			await query(
				`INSERT INTO ${rec}action VALUES (?,?,?,'mutation',?,'seed',?,?,1,?,1,?,'v1',0,?,?,'committed',?,?,?)`,
				[
					tenantId,
					type,
					id,
					key,
					String(receipt.idempotency_fingerprint),
					owner.id,
					target.id,
					String(event.incarnation_id),
					kind,
					target.id,
					String(receipt.resulting_sharing_revision),
					String(event.event_id),
					String(receipt.idempotency_fingerprint),
				],
			);
			if (kind === "issueInvitation")
				await query(`INSERT INTO ${rec}invitation VALUES (?,?,?,?,?,?,1,?,1,?,NULL)`, [
					tenantId,
					type,
					id,
					String(event.incarnation_id),
					String(event.invitation_id),
					owner.id,
					target.id,
					key,
				]);
		};
		const verifier = createMembershipBindingVerifier(config, context);
		const verify = (tenantId: string, expectedGeneration = 1n) =>
			verifier.verify({
				purpose: "read",
				tenantId,
				subjects: [{ ...target, expectedGeneration }],
				executor,
			});
		const checkDeployment = () => offline((q) => verifyDeployment(session(c, q), seal, true));
		const admitter = createMembershipAdmitter(c, seal, connection, executor);
		const enroll = () => createMembershipEnroller(config, context).enroll(connection);
		const verifySubject = (tenantId: string, id: string, expectedGeneration: bigint) =>
			verifier.verify({
				purpose: "read",
				tenantId,
				subjects: [{ type: "user", id, expectedGeneration }],
				executor,
			});
		return {
			gate,
			request,
			query,
			verify,
			seed,
			close,
			app,
			rec,
			checkDeployment,
			admitter,
			enroll,
			verifySubject,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

// Repeated padding compresses below PostgreSQL's B-tree limit and hides oversized keys.
function wide(seed: string) {
	return Array.from({ length: 64 }, (_, i) =>
		createHash("sha256").update(`${seed}-${i}`).digest("hex"),
	).join("");
}

for (const dialect of ["sqlite", "postgres"] as const) {
	test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb)(
		`${dialect} reconciles 4096-byte incarnations and rejects reuse and overflow`,
		async () => {
			const tenure = wide("tenure");
			const account = wide("account");
			const w = await enrolled(dialect, ["t"], { tenure, account });
			try {
				const { app, rec, query, gate, request, checkDeployment } = w;
				const update = async (m: string, u: string) => {
					await query(`UPDATE ${app}member SET tenure=? WHERE uid='alice'`, [m]);
					await query(`UPDATE ${app}"user" SET account=? WHERE id='alice'`, [u]);
				};
				const nextM = wide("next-tenure");
				const nextU = wide("next-account");
				const replace = { intent: "replace", oldM: tenure, oldU: account, nextM, nextU } as const;
				await checkDeployment();
				await update(nextM, nextU);
				expect(await gate.start(request("start", replace))).toEqual({ status: "blocked" });
				expect(await gate.finish(request("finish", replace))).toEqual({ status: "rebound" });
				await checkDeployment();
				const retry = {
					intent: "replace",
					operationId: "retry",
					expectedGeneration: 2n,
					oldM: nextM,
					oldU: nextU,
				} as const;
				for (const proposal of [
					{ nextM: tenure, nextU },
					{ nextM: wide("fresh"), nextU: account },
				]) {
					await update(proposal.nextM, proposal.nextU);
					expect(await gate.start(request("start", { ...retry, ...proposal }))).toEqual({
						status: "refused",
						reason: "conflict",
					});
				}
				for (const proposal of [
					{ nextM: `${tenure}x`, nextU },
					{ nextM: wide("fresh"), nextU: `${account}x` },
				]) {
					expect(() => request("start", { ...retry, ...proposal })).toThrow("invalid_authority");
					await update(proposal.nextM, proposal.nextU);
					expect(
						await gate.start(request("start", { ...retry, nextM: wide("fresh"), nextU })),
					).toEqual({
						status: "refused",
						reason: "unproven",
					});
				}
				if (dialect === "sqlite") {
					await expect(
						query(
							`INSERT OR REPLACE INTO ${rec}tenure_claim SELECT tenant_id,subject_id,tenure_digest,'other',generation,operation_id FROM ${rec}tenure_claim WHERE subject_id='alice'`,
						),
					).rejects.toThrow("duplicate reconciliation key");
					await expect(
						query(
							`INSERT OR REPLACE INTO ${rec}account_claim SELECT subject_id,account_digest,'other',operation_id FROM ${rec}account_claim WHERE subject_id='alice'`,
						),
					).rejects.toThrow("duplicate reconciliation key");
				}
			} finally {
				await w.close();
			}
		},
		30000,
	);

	test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb)(
		`${dialect} enrolled bindings reconcile Sharing state and rejoin only the active account`,
		async () => {
			const w = await enrolled(dialect);
			try {
				const { gate, request, verify, seed, query, app, rec } = w;
				const active = (
					generation: bigint,
					membershipIncarnation: string,
					userIncarnation: string,
				) => ({
					verified: true,
					evidence: {
						subjects: [{ ...target, generation, membershipIncarnation, userIncarnation }],
					},
				});
				const inactive = { verified: false, reason: "binding_inactive" } as const;
				for (const tenant of ["t", "u"])
					expect(await verify(tenant)).toMatchObject(active(1n, "m-alice", "a-alice"));
				await seed("grantRole", "grant");
				await seed("issueInvitation", "invite");
				expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
					{ subject_id: "alice" },
				]);
				expect(await query(`SELECT settlement FROM ${rec}invitation`)).toEqual([
					{ settlement: null },
				]);
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				expect(await verify("t")).toEqual(inactive);
				expect(await gate.finish(request("finish"))).toMatchObject({ reason: "conflict" });
				for (let i = 0; i < 2; i++)
					expect(await gate.step(request("step"))).toEqual({ status: "progress" });
				expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
				expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([]);
				expect(
					await query(
						`SELECT e.actor_id FROM rb_item_rolebook_audit e JOIN ${rec}invitation i ON i.settlement=e.event_id WHERE e.action='invitation.revoked'`,
					),
				).toEqual([{ actor_id: "boss" }]);
				expect(
					await query(
						`SELECT actor FROM ${rec}action WHERE operation_id='op' AND subject_id='alice'`,
					),
				).toEqual([{ actor: "boss" }, { actor: "boss" }]);
				expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
				expect(await verify("t")).toEqual(inactive);
				expect(await verify("u")).toMatchObject(active(1n, "m-alice", "a-alice"));
				const counter = () =>
					query(`SELECT CAST(revision AS text) AS n FROM ${rec}tenant_counter WHERE tenant_id='t'`);
				expect(await counter()).toEqual([{ n: "2" }]);
				await query(`DELETE FROM ${app}member WHERE tenant='t' AND uid='alice'`);
				await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
				await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
				expect(await verify("u")).toEqual({ verified: false, reason: "incarnation_mismatch" });
				const replace = {
					tenantId: "u",
					operationId: "change",
					intent: "replace",
					nextM: "m2",
					nextU: "new",
				} as const;
				expect(await gate.start(request("start", replace))).toEqual({ status: "blocked" });
				expect(await verify("u")).toEqual(inactive);
				expect(await gate.finish(request("finish", replace))).toEqual({ status: "rebound" });
				expect(await verify("u")).toEqual({ verified: false, reason: "generation_mismatch" });
				expect(await verify("u", 2n)).toMatchObject(active(2n, "m2", "new"));
				const rejoin = {
					intent: "rejoin",
					operationId: "return",
					nextM: "m3",
					nextU: "new",
					sessionsInvalidated: false,
				} as const;
				await query(`INSERT INTO ${app}member VALUES ('t','alice','m3','on')`);
				await query(`UPDATE ${app}"user" SET account='a-alice' WHERE id='alice'`);
				expect(await gate.start(request("start", { ...rejoin, nextU: "a-alice" }))).toEqual({
					status: "refused",
					reason: "conflict",
				});
				await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
				await query(`UPDATE ${app}member SET tenure='m-alice' WHERE uid='alice' AND tenant='t'`);
				expect(await gate.start(request("start", { ...rejoin, nextM: "m-alice" }))).toMatchObject({
					reason: "conflict",
				});
				await query(`UPDATE ${app}member SET tenure='m3' WHERE uid='alice' AND tenant='t'`);
				expect(await gate.start(request("start", rejoin))).toEqual({ status: "blocked" });
				expect(await gate.finish(request("finish", rejoin))).toEqual({ status: "rebound" });
				expect(await gate.finish(request("finish", rejoin))).toEqual({ status: "already_applied" });
				expect(await counter()).toEqual([{ n: "4" }]);
				expect(await verify("t", 2n)).toMatchObject(active(2n, "m3", "new"));
				expect(
					await query(
						`SELECT tenure FROM ${rec}tenure_claim WHERE tenant_id='t' AND subject_id='alice' ORDER BY tenure`,
					),
				).toEqual([{ tenure: "m-alice" }, { tenure: "m3" }]);
			} finally {
				await w.close();
			}
		},
		30000,
	);

	test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb)(
		`${dialect} first admission composes with enrollment replay and reconciliation`,
		async () => {
			const w = await enrolled(dialect, ["t"]);
			try {
				const { admitter, enroll, verifySubject, query, app, rec, gate, request } = w;
				// Arming already ends the enrollment replay window; admission never reopens it.
				const armed = await enroll();
				expect(armed).toMatchObject({ enrolled: false });
				await query(`INSERT INTO ${app}"user" VALUES ('carol','a-carol')`);
				await query(`INSERT INTO ${app}member VALUES ('t','carol','m-carol','on')`);
				expect(await verifySubject("t", "carol", 2n)).toMatchObject({ verified: false });
				expect(await admitter.admit({ tenantId: "t", subjectId: "carol" })).toEqual({
					status: "admitted",
					generation: 2n,
				});
				expect(await verifySubject("t", "carol", 2n)).toMatchObject({ verified: true });
				await w.checkDeployment();
				// A12: the one-time enrollment proof no longer replays once admission added a binding.
				expect(await enroll()).toEqual(armed);
				expect(await enroll()).not.toEqual(replay);
				expect(await admitter.admit({ tenantId: "t", subjectId: "carol" })).toEqual({
					status: "already_admitted",
					generation: 2n,
				});
				// A13: the admitted generation-2 binding reconciles like an enrolled one.
				const remove = {
					subjectId: "carol",
					expectedGeneration: 2n,
					oldM: "m-carol",
					oldU: "a-carol",
				} as const;
				await query(`DELETE FROM ${app}member WHERE uid='carol'`);
				expect(await gate.start(request("start", remove))).toEqual({ status: "blocked" });
				expect(await gate.finish(request("finish", remove))).toEqual({ status: "retired" });
				expect(await admitter.admit({ tenantId: "t", subjectId: "carol" })).toEqual({
					status: "refused",
					reason: "not_found",
				});
				await query(`INSERT INTO ${app}member VALUES ('t','carol','m-carol2','on')`);
				expect(await admitter.admit({ tenantId: "t", subjectId: "carol" })).toEqual({
					status: "refused",
					reason: "bound",
				});
				const rejoin = {
					subjectId: "carol",
					operationId: "back",
					expectedGeneration: 2n,
					intent: "rejoin",
					oldM: "m-carol",
					oldU: "a-carol",
					nextM: "m-carol2",
					nextU: "a-carol",
					sessionsInvalidated: false,
				} as const;
				expect(await gate.start(request("start", rejoin))).toEqual({ status: "blocked" });
				expect(await gate.finish(request("finish", rejoin))).toEqual({ status: "rebound" });
				expect(await verifySubject("t", "carol", 3n)).toMatchObject({ verified: true });
				expect(
					await query(
						`SELECT CAST(generation AS text) AS g,phase FROM ${rec}history WHERE subject_id='carol' ORDER BY generation,phase`,
					),
				).toEqual([
					{ g: "2", phase: "admit" },
					{ g: "2", phase: "block" },
					{ g: "2", phase: "rejoin" },
					{ g: "2", phase: "retire" },
					{ g: "3", phase: "admit" },
				]);
				await w.checkDeployment();
			} finally {
				await w.close();
			}
		},
		30000,
	);
}
