import type { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mutationTransactionPort } from "@rolebook/sharing/internal/transaction-runtime";
import { FIRST_ADMISSION_GENERATION } from "../src/membership-reconciliation-admission.js";
import {
	createActionJournal,
	type JournalStatement,
} from "../src/membership-reconciliation-journal.js";
import { session, table } from "../src/membership-reconciliation-layout.js";
import { verifyDeployment } from "../src/membership-reconciliation-plan.js";
import {
	createMembershipAdmitter,
	type AdmissionRequest,
	type AdmissionResult,
} from "../src/membership-reconciliation.js";
import { createSharingBindingRuntime } from "../src/membership-runtime.js";
import { fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);

type Options = NonNullable<Parameters<typeof fixture>[1]>;

async function admission(dialect: "sqlite" | "postgres", options: Options = {}) {
	const w = await fixture(dialect, options);
	const host: Database | undefined = w.pool ? undefined : w.openHost();
	const admitter = createMembershipAdmitter(w.c, w.seal, (w.pool ?? host) as never, w.executor);
	const app = w.pool ? "app." : "";
	const admit = (subjectId: string, tenantId = "t") => admitter.admit({ tenantId, subjectId });
	const newUser = async (id: string, tenants: readonly string[] = ["t"], account = `a-${id}`) => {
		await w.query(`INSERT INTO ${app}"user" VALUES (?,?)`, [id, account]);
		if (!options.single)
			for (const t of tenants)
				await w.query(`INSERT INTO ${app}member VALUES (?,?,?,'on')`, [t, id, `m-${id}-${t}`]);
	};
	const counts = async () => {
		const out: Record<string, unknown> = {};
		for (const name of [
			"history",
			"tenure_claim",
			"account_head",
			"account_claim",
			"tenant_counter",
		])
			out[name] = (await w.query(`SELECT count(*) AS n FROM ${w.rec}${name}`))[0]?.n;
		out.binding = (await w.query(`SELECT count(*) AS n FROM ${app}rb_binding`))[0]?.n;
		return JSON.stringify(out);
	};
	const binding = (id: string, tenant = "t") =>
		w.query(
			`SELECT CAST(generation AS text) AS g,state,membership_incarnation AS m,user_incarnation AS u FROM ${app}rb_binding WHERE tenant_id=? AND subject_id=?`,
			[tenant, id],
		);
	const checkDeployment = () => w.offline((q) => verifyDeployment(session(w.c, q), w.seal, true));
	return {
		...w,
		app,
		admit,
		admitter,
		newUser,
		counts,
		binding,
		checkDeployment,
		async close() {
			host?.close();
			await w.close();
		},
	};
}

const refused = (reason: string) => ({ status: "refused" as const, reason }) as AdmissionResult;

for (const dialect of ["sqlite", "postgres"] as const) {
	// Each PostgreSQL case clones, arms and drops its own database before it can finish.
	const run = (label: string, body: () => Promise<void>) =>
		dialect === "postgres"
			? test.skipIf(!SETUP_CAPS.createdb)(label, body, 30_000)
			: test(label, body);
	for (const single of [true, false])
		for (const account of [false, true]) {
			const label = `${dialect} ${single ? "single" : "membership-table"}${account ? " +account" : ""}`;

			run(
				`${label} A1/A3/A4/A6: first admission, repeat, enrolled and missing subjects`,
				async () => {
					const w = await admission(dialect, { single, account });
					try {
						expect(FIRST_ADMISSION_GENERATION).toBe(2n);
						await w.newUser("carol");
						expect(await w.admit("carol")).toEqual({ status: "admitted", generation: 2n });
						expect(await w.binding("carol")).toEqual([
							{
								g: "2",
								state: "active",
								m: single ? null : "m-carol-t",
								u: account ? "a-carol" : null,
							},
						]);
						// Generation one stays exactly the witnessed enrollment set.
						await w.checkDeployment();
						expect(
							await w.query(
								`SELECT CAST(generation AS text) AS g,phase,actor,CAST(actor_generation AS text) AS ag,operation_id,tenure,account FROM ${w.rec}history WHERE subject_id='carol'`,
							),
						).toEqual([
							{
								g: "2",
								phase: "admit",
								actor: "source",
								ag: "1",
								operation_id: expect.stringMatching(/^admit_[0-9a-f]{64}$/),
								tenure: single ? null : "m-carol-t",
								account: account ? "a-carol" : null,
							},
						]);
						expect(
							await w.query(
								`SELECT CAST(generation AS text) AS g FROM ${w.rec}tenure_claim WHERE subject_id='carol'`,
							),
						).toEqual(single ? [] : [{ g: "2" }]);
						expect(
							await w.query(`SELECT account FROM ${w.rec}account_claim WHERE subject_id='carol'`),
						).toEqual(account ? [{ account: "a-carol" }] : []);
						expect(
							await w.query(
								`SELECT state,current_u FROM ${w.rec}account_head WHERE subject_id='carol'`,
							),
						).toEqual([{ state: "active", current_u: account ? "a-carol" : null }]);
						const before = await w.counts();
						expect(await w.admit("carol")).toEqual({ status: "already_admitted", generation: 2n });
						expect(await w.admit("alice")).toEqual({ status: "already_admitted", generation: 1n });
						expect(await w.counts()).toBe(before);
						expect(await w.admit("zed")).toEqual(refused("not_found"));
						// single: a tenant other than the pinned one; membership-table: no membership row.
						expect(await w.admit("carol", "x")).toEqual(refused("not_found"));
						expect(await w.counts()).toBe(before);
					} finally {
						await w.close();
					}
				},
			);

			run(`${label} A5/A9: retired bindings are bound and stray records are unproven`, async () => {
				const w = await admission(dialect, { single, account });
				try {
					await w.initialize();
					expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
					expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
					expect(await w.admit("alice")).toEqual(refused("bound"));
					const stray: [string, string, string[]][] = [
						[
							"history",
							`INSERT INTO ${w.rec}history VALUES (?,?,3,'admit',NULL,NULL,'x','x','source',1,'0')`,
							["t", "h"],
						],
						[
							"job",
							`INSERT INTO ${w.rec}job VALUES (?,?,1,'active','x','f','remove',NULL,NULL,NULL,NULL,'p','boss',1,'pending',1,'0')`,
							["t", "j"],
						],
					];
					if (!single)
						stray.push([
							"tenure_claim",
							`INSERT INTO ${w.rec}tenure_claim VALUES (?,?,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','m',3,'x')`,
							["t", "c"],
						]);
					// A brand-new account subject has no history, claim or binding in any tenant.
					stray.push([
						"account_claim",
						`INSERT INTO ${w.rec}account_claim VALUES (?,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','a','x')`,
						["k"],
					]);
					for (const [name, sql, values] of stray) {
						const id = values[values.length - 1] as string;
						await w.newUser(id);
						await w.query(sql, values);
						const before = await w.counts();
						expect([name, await w.admit(id)]).toEqual([name, refused("unproven")]);
						expect(await w.counts()).toBe(before);
					}
				} finally {
					await w.close();
				}
			});

			run(`${label} A10/A11: enrollment marks are unsupported and counters exhaust`, async () => {
				const w = await admission(dialect, { single, account });
				try {
					await w.newUser("carol");
					const barrier = table(w.c.catalog.control.tables.barrier as never);
					await w.query(`INSERT INTO ${barrier} (tenant_id,revision) VALUES ('t',0)`);
					await w.query(`UPDATE ${barrier} SET enrollment_lifecycle=1 WHERE tenant_id='t'`);
					expect(await w.admit("carol")).toEqual(refused("unsupported"));
					expect(await w.binding("carol")).toEqual([]);
					if (!single) {
						await w.newUser("dan", ["v"]);
						await w.query(`INSERT INTO ${w.rec}tenant_counter VALUES ('v',CAST(? AS bigint))`, [
							"9223372036854775807",
						]);
						expect(await w.admit("dan", "v")).toEqual(refused("exhausted"));
						expect(await w.binding("dan", "v")).toEqual([]);
					}
				} finally {
					await w.close();
				}
			});

			run(`${label} A15: journal entries accept an admitted generation-two subject`, async () => {
				const w = await admission(dialect, { single, account });
				try {
					await w.initialize();
					await w.newUser("carol");
					expect(await w.admit("carol")).toEqual({ status: "admitted", generation: 2n });
					const journal = createActionJournal(w.c, w.seal);
					const port = mutationTransactionPort(
						w.sharing.forTenant({ tenantId: "t", actor: { type: "user", id: "boss" } }),
					);
					if (!port) throw Error();
					const outcome: unknown[] = [];
					const answer = await port.execute(
						{
							kind: "grantRole",
							resource: { type: "item", id: "r" },
							subject: { type: "user", id: "carol" },
							role: "viewer",
							idempotencyKey: "k-carol",
						} as never,
						{
							deadline: { remainingMs: () => 10000 },
							async enter() {},
							async beforeCommit(tx: {
								query: (sql: string, values: readonly string[]) => Promise<{ rows: [] }>;
							}) {
								const run: JournalStatement = async (sql, values) =>
									(await tx.query(sql, values)).rows;
								let i = 0;
								const n = (sql: string) => (w.pool ? sql.replaceAll("?", () => `$${++i}`) : sql);
								i = 0;
								const [receipt] = (await run(
									n(
										"SELECT idempotency_fingerprint AS f FROM rb_item_rolebook_idempotency WHERE tenant_id=? AND idempotency_key=?",
									),
									["t", "k-carol"],
								)) as { f?: string }[];
								i = 0;
								const [event] = (await run(
									n(
										"SELECT event_id,incarnation_id FROM rb_item_rolebook_audit WHERE tenant_id=? AND idempotency_key=?",
									),
									["t", "k-carol"],
								)) as { event_id?: string; incarnation_id?: string }[];
								const entry = (subjectGeneration: bigint) => ({
									tenantId: "t",
									family: "item",
									resourceId: "r",
									namespace: "mutation" as const,
									kind: "grantRole" as const,
									nativeKey: "k-carol",
									nativeFingerprint: String(receipt?.f),
									incarnation: String(event?.incarnation_id),
									version: "v1",
									expectedRevision: "0",
									resultRevision: "1",
									eventId: String(event?.event_id),
									actor: "boss",
									actorGeneration: 1n,
									subject: "carol",
									subjectGeneration,
									target: "carol",
									participants: [
										{ role: "actor", subject: "boss", generation: 1n },
										{ role: "subject", subject: "carol", generation: subjectGeneration },
									],
								});
								outcome.push(
									await journal
										.complete(run, entry(1n))
										.catch((error: { reason?: string }) => error.reason),
								);
								await journal.complete(run, entry(2n));
								outcome.push("completed");
							},
						} as never,
					);
					expect(answer).toMatchObject({ ok: true });
					expect(outcome).toEqual(["unproven", "completed"]);
					expect(
						await w.query(
							`SELECT CAST(subject_generation AS text) AS g FROM ${w.rec}action WHERE native_key='k-carol'`,
						),
					).toEqual([{ g: "2" }]);
				} finally {
					await w.close();
				}
			});
		}

	run(`${dialect} A2/A7: a new membership of an enrolled user and an account change`, async () => {
		const w = await admission(dialect, { account: true });
		try {
			const head = () =>
				w.query(
					`SELECT state,current_u,proposed_u,CAST(revision AS text) AS r FROM ${w.rec}account_head WHERE subject_id='ben'`,
				);
			const before = await head();
			await w.query(`INSERT INTO ${w.app}member VALUES ('v','ben','m-ben-v','on')`);
			expect(await w.admit("ben", "v")).toEqual({ status: "admitted", generation: 2n });
			expect(await head()).toEqual(before);
			expect(
				await w.query(
					`SELECT CAST(revision AS text) AS n FROM ${w.rec}tenant_counter WHERE tenant_id='v'`,
				),
			).toEqual([{ n: "1" }]);
			expect(
				await w.query(
					`SELECT tenure,CAST(generation AS text) AS g FROM ${w.rec}tenure_claim WHERE tenant_id='v'`,
				),
			).toEqual([{ tenure: "m-ben-v", g: "2" }]);
			await w.checkDeployment();
			// A7: the account changed; the existing tenants must be replaced first.
			await w.query(`UPDATE ${w.app}"user" SET account='a-new' WHERE id='ben'`);
			await w.query(`INSERT INTO ${w.app}member VALUES ('w','ben','m-ben-w','on')`);
			expect(await w.admit("ben", "w")).toEqual(refused("conflict"));
			expect(await w.binding("ben", "w")).toEqual([]);
		} finally {
			await w.close();
		}
	});

	run(`${dialect} A8: a frozen head admits only its proposed account, then activates`, async () => {
		const w = await admission(dialect, { account: true });
		try {
			await w.initialize();
			const replace = {
				intent: "replace",
				operationId: "swap",
				nextM: "m2",
				nextU: "a-new",
				permanent: false,
			} as const;
			await w.query(`UPDATE ${w.app}"user" SET account='a-new' WHERE id='alice'`);
			await w.query(`UPDATE ${w.app}member SET tenure='m2' WHERE uid='alice' AND tenant='t'`);
			expect(await w.gate.start(w.request("start", replace))).toEqual({ status: "blocked" });
			expect(
				await w.query(`SELECT state,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`),
			).toEqual([{ state: "frozen", proposed_u: "a-new" }]);
			await w.query(`INSERT INTO ${w.app}member VALUES ('v','alice','m-alice-v','on')`);
			// publish would wait for the separate admission of the new membership.
			expect(await w.gate.finish(w.request("finish", replace))).toMatchObject({
				status: "refused",
			});
			await w.query(`UPDATE ${w.app}"user" SET account='a-other' WHERE id='alice'`);
			expect(await w.admit("alice", "v")).toEqual(refused("conflict"));
			await w.query(`UPDATE ${w.app}"user" SET account='a-new' WHERE id='alice'`);
			expect(await w.admit("alice", "v")).toEqual({ status: "admitted", generation: 2n });
			expect(await w.binding("alice", "v")).toEqual([
				{ g: "2", state: "active", m: "m-alice-v", u: "a-new" },
			]);
			const verify = () =>
				w.offline(async (q) => {
					if (w.pool) await q("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE", []);
					const live = {
						healthy: () => true,
						raw: async (sql: string, values: readonly string[]) => ({
							rows: await q(sql, [...values]),
						}),
					};
					const runtime = createSharingBindingRuntime(w.c, { live: () => live }, true);
					const target = { tenantId: "v", subjects: [{ type: "user", id: "alice" }] };
					const read = await runtime.verifier.verify({
						purpose: "read",
						executor: { query: live.raw } as never,
						...target,
					});
					expect(await runtime.verifySharingWrite({}, target)).toEqual(read);
					return read;
				});
			expect(await verify()).toEqual({ verified: false, reason: "binding_inactive" });
			expect(await w.gate.finish(w.request("finish", replace))).toEqual({ status: "rebound" });
			expect(
				await w.query(
					`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
				),
			).toEqual([{ state: "active", current_u: "a-new", proposed_u: null }]);
			expect((await verify()).verified).toBe(true);
			await w.checkDeployment();
		} finally {
			await w.close();
		}
	});

	run(`${dialect} admitter construction and request capture fail closed`, async () => {
		const w = await admission(dialect);
		try {
			const connection = (w.pool ?? w.openHost()) as never;
			for (const seal of [new Proxy(w.seal, {}), { ...w.seal }])
				expect(() => createMembershipAdmitter(w.c, seal as never, connection, w.executor)).toThrow(
					TypeError,
				);
			expect(() =>
				createMembershipAdmitter(w.c, w.seal, connection, new Proxy(w.executor, {})),
			).toThrow(TypeError);
			const accessor = { tenantId: "t" } as Record<string, unknown>;
			Object.defineProperty(accessor, "subjectId", { get: () => "alice", enumerable: true });
			for (const bad of [
				null,
				{ tenantId: "t" },
				{ tenantId: "t", subjectId: "alice", extra: 1 },
				{ tenantId: "", subjectId: "alice" },
				{ tenantId: "t", subjectId: 1 },
				accessor,
				new Proxy({ tenantId: "t", subjectId: "alice" }, {}),
			])
				expect(
					await w.admitter.admit(bad as unknown as AdmissionRequest).catch((error: Error) => error),
				).toBeInstanceOf(TypeError);
			if (!w.pool) (connection as unknown as Database).close();
		} finally {
			await w.close();
		}
	});
}

test.skipIf(!SETUP_CAPS.createdb)(
	"postgres A14: two tenants admit the same brand-new subject concurrently",
	async () => {
		const w = await admission("postgres", { account: true, twoTenants: true });
		try {
			for (let round = 0; round < 4; round++) {
				const id = `new${round}`;
				await w.newUser(id, ["t", "u"]);
				const results = await Promise.all([w.admit(id, "t"), w.admit(id, "u")]);
				const ok = results.filter(
					(r) => r.status === "admitted" || r.status === "already_admitted",
				).length;
				const conflicts = results.filter(
					(r) => r.status === "refused" && r.reason === "conflict",
				).length;
				expect(ok === 2 || (ok === 1 && conflicts === 1)).toBe(true);
				expect(
					await w.query(
						`SELECT count(*)::text AS n FROM ${w.rec}account_head WHERE subject_id=$1`,
						[id],
					),
				).toEqual([{ n: "1" }]);
				await w.checkDeployment();
			}
		} finally {
			await w.close();
		}
	},
	60000,
);
