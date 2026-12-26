import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { lifecycleSchema } from "../src/membership-lifecycle-schema.js";
import { createMembershipAdmitter } from "../src/membership-reconciliation.js";
import { createSharingBindingRuntime } from "../src/membership-runtime.js";
import { turnsOf } from "../src/membership-turns.js";
import {
	createMembershipLifecycle,
	type RolebookLifecycleHooks,
	type RolebookLifecycleApproval,
} from "../src/tenancy-lifecycle.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);

setDefaultTimeout(60000);
const request = { tenantId: "t", subjectId: "alice", operationId: "one" };
const hold = { ...request, holdId: "fraud", reason: "abuse" };
const peer: RolebookLifecycleApproval = {
	actor: "boss",
	actorGeneration: 1n,
	proof: "approval",
	verified: true,
	independentIdentity: true,
	authorityComplete: true,
	targetAliases: [],
	authoritySources: [],
	continuous: true,
	sessionsInvalidated: true,
	freshAuthorization: true,
	ownershipResolved: true,
};
const hooks: RolebookLifecycleHooks = {
	async verify(ctx) {
		return { ...peer, ...("reason" in ctx ? { approvedReason: ctx.reason } : {}) };
	},
	async invalidateSessions() {},
};
function lifecycle(
	w: Fixture,
	h: RolebookLifecycleHooks = hooks,
	pauseAfterStart = false,
	authorize?: () => void,
) {
	if (!w.host) throw Error();
	return createMembershipLifecycle({
		binding: w.c,
		seal: w.seal,
		connection: w.host.connection,
		executor: w.executor,
		hooks: h,
		...(authorize ? { authorize } : {}),
		reconcile: async (phase, m) =>
			pauseAfterStart && phase === "step"
				? { status: "progress" }
				: w.gate[phase](w.request(phase, m)),
	});
}
async function state(w: Fixture) {
	return (
		await w.query(
			`SELECT state,CAST(generation AS text) AS g FROM ${w.app}rb_binding WHERE subject_id='alice'`,
		)
	)[0];
}
for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
	const setup = (twoTenants = false) =>
		fixture(dialect, {
			hosted: true,
			twoTenants,
			account: true,
			armDriver: (q) => {
				let installed = false;
				return async (sql, values) => {
					if (sql.includes("CREATE TABLE") && sql.includes("rblm_rec_lifecycle")) installed = true;
					if (
						!installed &&
						sql.includes("INSERT INTO") &&
						sql.includes("rblm_rec_tenant_counter")
					) {
						for (const ddl of lifecycleSchema(dialect === "postgres")) await q(ddl, []);
						installed = true;
					}
					return q(sql, values);
				};
			},
		});
	const departure: RolebookLifecycleHooks = {
		...hooks,
		async verify(ctx) {
			return {
				...((await hooks.verify(ctx)) as RolebookLifecycleApproval),
				permanentDeparture: true,
			};
		},
	};
	const conflict = { status: "refused", reason: "conflict" } as const;
	const other = { ...request, tenantId: "u", operationId: "other" };
	const retireT = { ...request, operationId: "depart-t" };
	const retireU = { ...other, operationId: "depart-u" };
	const rejoinT = { ...request, operationId: "return-t" };
	const rotation = (w: Fixture) => {
		const account = (u: string) =>
			w.query(`UPDATE ${w.app}"user" SET account=? WHERE id='alice'`, [u]);
		const member = (tenant: string, tenure: string, status = "on") =>
			w.query(`UPDATE ${w.app}member SET tenure=?,status=? WHERE uid='alice' AND tenant=?`, [
				tenure,
				status,
				tenant,
			]);
		const head = () =>
			w.query(
				`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
			);
		return {
			account,
			member,
			head,
			l: lifecycle(w, departure),
			paused: lifecycle(w, departure, true),
		};
	};
	for (const redirect of [false, true])
		run(
			`${dialect}: last retirement clears a divergent published account (redirect=${redirect})`,
			async () => {
				const w = await setup(true);
				try {
					const { account, member, head, l, paused } = rotation(w);
					await account("u2");
					await member("t", "m2");
					expect(await l.readmit(request)).toEqual({ status: "rebound" });
					await member("t", "m2", "off");
					expect(await l.retire(retireT)).toEqual({ status: "retired" });
					if (redirect) {
						await account("u3");
						await member("t", "m9");
						expect(await paused.readmit(rejoinT)).toEqual({ status: "progress" });
						await member("t", "m9", "off");
						expect(await l.retire({ ...request, operationId: "cancel" })).toEqual({
							status: "retired",
						});
					}
					await member("u", "m-alice", "off");
					expect(await l.retire(retireU)).toEqual({ status: "retired" });
					expect(await head()).toEqual([{ state: "active", current_u: null, proposed_u: null }]);
					expect(await l.retire(retireU)).toEqual({ status: "already_applied" });
					if (!redirect) expect(await l.retire(retireT)).toEqual({ status: "already_applied" });
					if (!w.host) throw Error();
					const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
					await member("t", "fresh-t");
					await member("u", "fresh-u");
					await w.query(`INSERT INTO ${w.app}member VALUES ('t3','alice','third','on')`);
					for (const u of ["a-alice", "u2"]) {
						await account(u);
						for (const tenantId of ["t", "u"])
							expect(
								await l.readmit({ ...request, tenantId, operationId: `reuse-${tenantId}-${u}` }),
							).toEqual(conflict);
						expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual(conflict);
					}
					const fresh = redirect ? "u4" : "u3";
					await account(fresh);
					await member("u", "m-alice", "off");
					expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual(conflict);
					const recover = { ...request, operationId: "recover" };
					expect(await l.readmit(recover)).toEqual(conflict);
					expect(await head()).toEqual([{ state: "frozen", current_u: null, proposed_u: fresh }]);
					expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual({
						status: "admitted",
						generation: 2n,
					});
					expect(await l.readmit(recover)).toEqual({ status: "rebound" });
					expect(await head()).toEqual([{ state: "active", current_u: fresh, proposed_u: null }]);
				} finally {
					await w.close();
				}
			},
		);
	run(
		`${dialect}: retirement accepts only recorded successor identities and pins the exact ineligible row`,
		async () => {
			const w = await setup();
			try {
				const { member, l, paused } = rotation(w);
				await member("t", "m2");
				expect(await paused.readmit(request)).toEqual({ status: "progress" });
				await member("t", "unknown", "off");
				expect(await l.retire(retireT)).toEqual(conflict);
				await member("t", "m2", "off");
				expect(await l.retire(retireT)).toEqual({ status: "retired" });
				expect(await l.retire(retireT)).toEqual({ status: "already_applied" });
				await member("t", "m-alice", "off");
				expect(await l.retire(retireT)).toEqual(conflict);
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: retirement rejects successor identities combined from separate jobs`,
		async () => {
			const w = await setup();
			try {
				const { account, member, l, paused } = rotation(w);
				for (const n of [2, 3]) {
					await member("t", `m${n}`);
					await account(`u${n}`);
					expect(await paused.readmit({ ...request, operationId: `replace-${n}` })).toEqual({
						status: "progress",
					});
				}
				await account("u2");
				await member("t", "m3", "off");
				expect(await l.retire(retireT)).toEqual(conflict);
				await member("t", "m2", "off");
				expect(await l.retire(retireT)).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
	);
	for (const absent of [false, true])
		run(
			`${dialect}: cancel an active-head rejoin with ${absent ? "absent" : "ineligible"} membership`,
			async () => {
				const w = await setup(true);
				try {
					const { account, member, l, paused } = rotation(w);
					await member("t", "m-alice", "off");
					expect(await l.retire(retireT)).toEqual({ status: "retired" });
					await account("u2");
					await member("u", "second");
					expect(await l.readmit(other)).toEqual({ status: "rebound" });
					await member("t", "m9");
					expect(await paused.readmit(rejoinT)).toEqual({ status: "progress" });
					if (absent) await w.query(`DELETE FROM ${w.app}member WHERE tenant='t' AND uid='alice'`);
					else await member("t", "m9", "off");
					const cancel = { ...request, operationId: "cancel" };
					expect(await l.retire(cancel)).toEqual({ status: "retired" });
					expect(await l.retire(cancel)).toEqual({ status: "already_applied" });
					await account("u3");
					await member("u", "third");
					expect(await l.readmit({ ...other, operationId: "rotate" })).toEqual({
						status: "rebound",
					});
				} finally {
					await w.close();
				}
			},
		);
	for (const scenario of ["unpublished", "published", "redirected"])
		run(`${dialect}: retire the ${scenario} replacement across a shared freeze`, async () => {
			const w = await setup(true);
			try {
				const { account, member, head, l, paused } = rotation(w);
				await account("u2");
				await member("t", "m2");
				const published = scenario !== "unpublished";
				if (published) {
					expect(await l.readmit(request)).toEqual({ status: "rebound" });
					await account("u3");
					await member("t", "m3");
					expect(await paused.readmit({ ...request, operationId: "redirect" })).toEqual({
						status: "progress",
					});
				} else expect(await paused.readmit(request)).toEqual({ status: "progress" });
				await member("t", published ? "m3" : "m2", "off");
				const next = scenario === "redirected" ? "u4" : "u3";
				await member("u", "other-next");
				if (scenario === "published") {
					expect(await l.retire(retireT)).toEqual({ status: "retired" });
					expect(await l.readmit(other)).toEqual({ status: "rebound" });
				} else {
					expect(await paused.retire(retireT)).toEqual({ status: "progress" });
					await account(next);
					expect(await l.readmit(other)).toEqual({ status: "rebound" });
					expect(await l.retire({ ...request, operationId: "renew" })).toEqual({
						status: "retired",
					});
				}
				expect(await head()).toEqual([{ state: "active", current_u: next, proposed_u: null }]);
			} finally {
				await w.close();
			}
		});
	run(
		`${dialect}: abandoning the last pending replacement keeps the old account and burns the proposal`,
		async () => {
			const w = await setup();
			try {
				const l = lifecycle(w, departure);
				await w.initialize();
				await w.seed("grantRole");
				await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
				await w.query(`UPDATE ${w.app}member SET tenure='m2' WHERE uid='alice'`);
				expect(await l.readmit(request)).toEqual({ status: "progress" });
				expect(
					await w.query(
						`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					),
				).toEqual([{ state: "frozen", current_u: "a-alice", proposed_u: "u2" }]);
				await w.query(`DELETE FROM ${w.app}member WHERE uid='alice'`);
				const retire = { ...request, operationId: "depart" };
				expect(await l.retire(retire)).toEqual({ status: "retired" });
				expect(await l.retire(retire)).toEqual({ status: "already_applied" });
				expect((await lifecycle(w).retire(retire)).status).toBe("refused");
				// Even the original, still-claimed account is not the source of this retirement.
				await w.query(`UPDATE ${w.app}"user" SET account='a-alice' WHERE id='alice'`);
				expect((await l.retire(retire)).status).toBe("refused");
				await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
				expect(await l.retire(retire)).toEqual({ status: "already_applied" });
				if (!w.host) throw Error();
				const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t3','alice','third-tenant','on')`);
				expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual({
					status: "refused",
					reason: "conflict",
				});
				await w.query(`DELETE FROM ${w.app}member WHERE tenant='t3' AND uid='alice'`);
				expect(await state(w)).toEqual({ state: "retired", g: "1" });
				expect(await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='one'`)).toEqual([
					{ state: "superseded" },
				]);
				expect(
					await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
				).toHaveLength(0);
				const head = await w.query(
					`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
				);
				expect(
					await w.query(
						`SELECT operation_id FROM ${w.rec}account_claim WHERE subject_id='alice' AND account='u2'`,
					),
				).toEqual([{ operation_id: "one" }]);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t','alice','different-tenure','on')`);
				const reuse = await l.readmit({ ...request, operationId: "reuse-u2" });
				await w.query(`UPDATE ${w.app}"user" SET account='u3' WHERE id='alice'`);
				await w.query(`UPDATE ${w.app}member SET tenure='m3' WHERE uid='alice'`);
				const fresh = await l.readmit({ ...request, operationId: "fresh-u3" });
				expect({ head, reuse, fresh, binding: await state(w) }).toEqual({
					head: [{ state: "active", current_u: "a-alice", proposed_u: null }],
					reuse: { status: "refused", reason: "conflict" },
					fresh: { status: "rebound" },
					binding: { state: "active", g: "2" },
				});
				expect(
					await w.query(
						`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					),
				).toEqual([{ state: "active", current_u: "u3", proposed_u: null }]);
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: retirement waits for separate admission before publishing a sibling proposal`,
		async () => {
			const w = await setup();
			try {
				if (!w.host) throw Error();
				const l = lifecycle(w, departure);
				const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
				await w.initialize();
				await w.seed("grantRole");
				await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
				await w.query(`UPDATE ${w.app}member SET tenure='m2' WHERE uid='alice'`);
				expect(await l.readmit(request)).toEqual({ status: "progress" });
				await w.query(`DELETE FROM ${w.app}member WHERE uid='alice'`);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t3','alice','third-tenant','on')`);
				const retire = { ...request, operationId: "retire" };
				expect(await l.retire(retire)).toEqual({ status: "refused", reason: "conflict" });
				expect(
					await w.query(
						`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					),
				).toEqual([{ state: "frozen", current_u: "a-alice", proposed_u: "u2" }]);
				expect(await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='retire'`)).toEqual([
					{ state: "pending" },
				]);
				expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual({
					status: "admitted",
					generation: 2n,
				});
				expect(await l.retire(retire)).toEqual({ status: "retired" });
				expect(await l.retire(retire)).toEqual({ status: "already_applied" });
				expect(
					await w.query(
						`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					),
				).toEqual([{ state: "active", current_u: "u2", proposed_u: null }]);
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: abandoning a pending rejoin restores retirement and releases a separately admitted tenant`,
		async () => {
			const w = await setup();
			try {
				if (!w.host) throw Error();
				const l = lifecycle(w, departure);
				const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
				await w.query(`DELETE FROM ${w.app}member WHERE uid='alice'`);
				expect(await l.retire({ ...request, operationId: "original-retirement" })).toEqual({
					status: "retired",
				});
				await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
				await w.query(
					`INSERT INTO ${w.app}member VALUES ('t','alice','m2','on'),('t3','alice','m3','on')`,
				);
				const rejoin = { ...request, operationId: "pending-rejoin" };
				expect(await l.readmit(rejoin)).toEqual({ status: "refused", reason: "conflict" });
				expect(
					await w.query(
						`SELECT origin,intent,state FROM ${w.rec}job WHERE operation_id='pending-rejoin'`,
					),
				).toEqual([{ origin: "retired", intent: "rejoin", state: "pending" }]);
				await w.query(`DELETE FROM ${w.app}member WHERE uid='alice' AND tenant='t'`);
				expect(await l.suspend(hold)).toEqual({ status: "suspended" });
				const third = { tenantId: "t3", subjectId: "alice" };
				expect(await admitter.admit(third)).toEqual({ status: "admitted", generation: 2n });
				const head = () =>
					w.query(
						`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					);
				expect(await head()).toEqual([{ state: "frozen", current_u: "a-alice", proposed_u: "u2" }]);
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
						const target = { tenantId: third.tenantId, subjects: [{ type: "user", id: "alice" }] };
						const read = await runtime.verifier.verify({
							purpose: "read",
							executor: { query: live.raw } as never,
							...target,
						});
						expect(await runtime.verifySharingWrite({}, target)).toEqual(read);
						return read;
					});
				expect(await verify()).toEqual({ verified: false, reason: "binding_inactive" });
				const cancel = { ...request, operationId: "cancel-rejoin" };
				expect(await lifecycle(w).retire(cancel)).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				const result = await l.retire(cancel);
				expect({
					result,
					thirdEligible: (await verify()).verified,
					head: await head(),
					bindings: await w.query(
						`SELECT tenant_id,state,CAST(generation AS text) AS g,user_incarnation FROM ${w.app}rb_binding WHERE subject_id='alice' ORDER BY tenant_id`,
					),
				}).toEqual({
					result: { status: "retired" },
					thirdEligible: true,
					head: [{ state: "active", current_u: "u2", proposed_u: null }],
					bindings: [
						{ tenant_id: "t", state: "retired", g: "1", user_incarnation: "a-alice" },
						{ tenant_id: "t3", state: "active", g: "2", user_incarnation: "u2" },
					],
				});
				expect(await l.retire(cancel)).toEqual({ status: "already_applied" });
				expect(
					await w.query(
						`SELECT operation_id FROM ${w.rec}history WHERE tenant_id='t' AND subject_id='alice' AND phase='retire'`,
					),
				).toEqual([{ operation_id: "original-retirement" }]);
				expect(
					await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='pending-rejoin'`),
				).toEqual([{ state: "superseded" }]);
				expect(
					await w.query(
						`SELECT operation_id FROM ${w.rec}tenure_claim WHERE tenant_id='t' AND subject_id='alice' AND tenure='m2'`,
					),
				).toEqual([{ operation_id: "pending-rejoin" }]);
				expect(
					await w.query(
						`SELECT operation_id FROM ${w.rec}account_claim WHERE subject_id='alice' AND account='u2'`,
					),
				).toEqual([{ operation_id: "pending-rejoin" }]);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t','alice','m2','on')`);
				expect((await l.readmit(rejoin)).status).toBe("refused");
				await w.query(
					`UPDATE ${w.app}member SET tenure='unclaimed' WHERE tenant='t' AND uid='alice'`,
				);
				expect((await l.readmit({ ...request, operationId: "held" })).status).toBe("refused");
				await w.query(`UPDATE ${w.app}member SET tenure='m2' WHERE tenant='t' AND uid='alice'`);
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				expect((await l.readmit({ ...request, operationId: "reuse-tenure" })).status).toBe(
					"refused",
				);
				await w.query(`UPDATE ${w.app}member SET tenure='m3' WHERE tenant='t' AND uid='alice'`);
				expect(await l.readmit({ ...request, operationId: "fresh-rejoin" })).toEqual({
					status: "rebound",
				});
				expect((await l.readmit(rejoin)).status).toBe("refused");
			} finally {
				await w.close();
			}
		},
	);
	for (const admit of [true, false]) {
		run(
			`${dialect}: cancelling a rejoin fences retries and waits for an unbound tenant to be ${admit ? "admitted" : "removed"}`,
			async () => {
				const w = await setup();
				try {
					if (!w.host) throw Error();
					const l = lifecycle(w, departure);
					await w.query(`DELETE FROM ${w.app}member WHERE uid='alice'`);
					expect(await l.retire({ ...request, operationId: "original-retirement" })).toEqual({
						status: "retired",
					});
					await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
					await w.query(
						`INSERT INTO ${w.app}member VALUES ('t','alice','m2','on'),('t3','alice','third','on')`,
					);
					const rejoin = { ...request, operationId: "pending-rejoin" };
					expect(await l.readmit(rejoin)).toEqual({ status: "refused", reason: "conflict" });
					await w.query(`DELETE FROM ${w.app}member WHERE uid='alice' AND tenant='t'`);
					const cancel = { ...request, operationId: "cancel-rejoin" };
					const interrupted = lifecycle(w, {
						...departure,
						async invalidateSessions() {
							throw Error("offline");
						},
					});
					expect(await interrupted.retire(cancel)).toEqual({ status: "invalidation_pending" });
					// Restore the exact proposal. The newer reservation alone must fence the old approval.
					await w.query(`INSERT INTO ${w.app}member VALUES ('t','alice','m2','on')`);
					let invalidated = false;
					const stale = lifecycle(w, {
						...departure,
						async invalidateSessions() {
							invalidated = true;
						},
					});
					expect(await stale.readmit(rejoin)).toEqual({ status: "refused", reason: "conflict" });
					expect(invalidated).toBe(false);
					await w.query(`DELETE FROM ${w.app}member WHERE uid='alice' AND tenant='t'`);
					expect(await l.retire(cancel)).toEqual({ status: "refused", reason: "conflict" });
					expect(
						await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='pending-rejoin'`),
					).toEqual([{ state: "pending" }]);
					expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
					if (admit) {
						const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
						expect(await admitter.admit({ tenantId: "t3", subjectId: "alice" })).toEqual({
							status: "admitted",
							generation: 2n,
						});
					} else await w.query(`DELETE FROM ${w.app}member WHERE tenant='t3' AND uid='alice'`);
					expect(await l.retire(cancel)).toEqual({ status: "retired" });
					expect(await l.retire(cancel)).toEqual({ status: "already_applied" });
					expect(
						await w.query(
							`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
						),
					).toEqual([{ state: "active", current_u: admit ? "u2" : "a-alice", proposed_u: null }]);
				} finally {
					await w.close();
				}
			},
		);
	}
	run(
		`${dialect}: cancelling a rejoin gets a fresh deadline after invalidation and rechecks approval`,
		async () => {
			const w = await setup();
			const originalNow = performance.now;
			try {
				const { account, member, head, l, paused } = rotation(w);
				await member("t", "m-alice", "off");
				expect(await l.retire(retireT)).toEqual({ status: "retired" });
				await account("u2");
				await member("t", "m2");
				expect(await paused.readmit(rejoinT)).toEqual({ status: "progress" });
				await w.query(`DELETE FROM ${w.app}member WHERE tenant='t' AND uid='alice'`);
				const cancel = { ...request, operationId: "cancel-rejoin-budget" };
				const frozen = [{ state: "frozen", current_u: "a-alice", proposed_u: "u2" }];
				expect(await head()).toEqual(frozen);
				let checks = 0;
				const lost = lifecycle(w, {
					...departure,
					async verify(ctx) {
						checks++;
						const result = (await departure.verify(ctx)) as RolebookLifecycleApproval;
						if (checks !== 4) return result;
						const { sessionsInvalidated: _omitted, ...withoutInvalidation } = result;
						return withoutInvalidation;
					},
				});
				expect(await lost.retire(cancel)).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				expect(checks).toBeGreaterThanOrEqual(4);
				expect(
					await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='return-t'`),
				).toEqual([{ state: "pending" }]);
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				expect(await head()).toEqual(frozen);
				let offset = 0;
				performance.now = () => originalNow.call(performance) + offset;
				checks = 0;
				const expired = lifecycle(w, {
					...departure,
					async verify(ctx) {
						checks++;
						const result = (await departure.verify(ctx)) as RolebookLifecycleApproval;
						if (checks === 4) offset += 20000;
						return result;
					},
				});
				expect(await expired.retire(cancel)).toEqual({ status: "refused", reason: "busy" });
				expect(checks).toBeGreaterThanOrEqual(4);
				expect(
					await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='return-t'`),
				).toEqual([{ state: "pending" }]);
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				expect(await head()).toEqual(frozen);
				let open = true;
				offset = 0;
				checks = 0;
				const closing = lifecycle(
					w,
					{
						...departure,
						async verify(ctx) {
							checks++;
							const result = (await departure.verify(ctx)) as RolebookLifecycleApproval;
							if (checks === 4) open = false;
							return result;
						},
					},
					false,
					() => {
						if (!open) throw Error("KIT_CLOSED");
					},
				);
				// Capture explicitly: Bun 1.4.3 expect().rejects hangs on reused worker threads.
				const closed = await closing.retire(cancel).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(closed).toBeInstanceOf(Error);
				expect((closed as Error).message).toBe("KIT_CLOSED");
				expect(checks).toBeGreaterThanOrEqual(4);
				expect(
					await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='return-t'`),
				).toEqual([{ state: "pending" }]);
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				expect(await head()).toEqual(frozen);
				offset = 0;
				const slow = lifecycle(w, {
					...departure,
					async invalidateSessions(ctx) {
						await departure.invalidateSessions(ctx);
						offset += 20000;
					},
				});
				expect(await slow.retire(cancel)).toEqual({ status: "retired" });
				expect(await l.retire(cancel)).toEqual({ status: "already_applied" });
			} finally {
				performance.now = originalNow;
				await w.close();
			}
		},
	);
	run(`${dialect}: closing or expiring during final suspend approval rolls back`, async () => {
		const w = await setup();
		const originalNow = performance.now;
		try {
			let offset = 0;
			performance.now = () => originalNow.call(performance) + offset;
			let checks = 0;
			const expired = lifecycle(w, {
				...hooks,
				async verify(ctx) {
					checks++;
					const result = await hooks.verify(ctx);
					if (checks === 2) offset += 20000;
					return result;
				},
			});
			expect(await expired.suspend(hold)).toEqual({ status: "refused", reason: "busy" });
			expect(checks).toBe(2);
			expect(await state(w)).toEqual({ state: "active", g: "1" });
			expect(await w.query(`SELECT 1 FROM ${w.rec}lifecycle`)).toHaveLength(0);
			let open = true;
			offset = 0;
			checks = 0;
			const closing = lifecycle(
				w,
				{
					...hooks,
					async verify(ctx) {
						checks++;
						const result = await hooks.verify(ctx);
						if (checks === 2) open = false;
						return result;
					},
				},
				false,
				() => {
					if (!open) throw Error("KIT_CLOSED");
				},
			);
			// Capture explicitly: Bun 1.4.3 expect().rejects hangs on reused worker threads.
			const closed = await closing.suspend(hold).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(closed).toBeInstanceOf(Error);
			expect((closed as Error).message).toBe("KIT_CLOSED");
			expect(checks).toBe(2);
			expect(await state(w)).toEqual({ state: "active", g: "1" });
			expect(await w.query(`SELECT 1 FROM ${w.rec}lifecycle`)).toHaveLength(0);
		} finally {
			performance.now = originalNow;
			await w.close();
		}
	});
	run(
		`${dialect}: microtask expiry or kit closure before commit rolls back lifecycle and admission`,
		async () => {
			const w = await setup();
			const originalNow = performance.now;
			try {
				let offset = 0;
				performance.now = () => originalNow.call(performance) + offset;
				const target = dialect === "postgres" ? 5 : 1;
				for (const mode of ["expire", "close"] as const) {
					let checks = 0;
					let armed = false;
					let postVerifyChecks = 0;
					let fired = false;
					let open = true;
					offset = 0;
					const l = lifecycle(
						w,
						{
							...hooks,
							async verify(ctx) {
								checks++;
								const result = await hooks.verify(ctx);
								if (checks === 2) armed = true;
								return result;
							},
						},
						false,
						() => {
							if (armed) postVerifyChecks++;
							if (!open) throw Error("KIT_CLOSED");
							if (armed && postVerifyChecks === target)
								queueMicrotask(() => {
									fired = true;
									if (mode === "expire") offset += 20000;
									else open = false;
								});
						},
					);
					if (mode === "expire")
						expect(await l.suspend(hold)).toEqual({ status: "refused", reason: "busy" });
					else {
						// Capture explicitly: Bun 1.4.3 expect().rejects hangs on reused worker threads.
						const closed = await l.suspend(hold).then(
							() => undefined,
							(error: unknown) => error,
						);
						expect(closed).toBeInstanceOf(Error);
						expect((closed as Error).message).toBe("KIT_CLOSED");
					}
					expect(checks).toBe(2);
					expect(fired).toBe(true);
					expect(postVerifyChecks).toBe(target + 1);
					expect(await state(w)).toEqual({ state: "active", g: "1" });
					expect(await w.query(`SELECT 1 FROM ${w.rec}lifecycle`)).toHaveLength(0);
					expect(await w.query(`SELECT 1 FROM ${w.rec}operation`)).toHaveLength(0);
				}
				if (!w.host) throw Error();
				const runtime = createSharingBindingRuntime(w.c, { live: () => undefined }, true);
				const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t-probe','alice','m-probe','on')`);
				await w.query(`INSERT INTO ${w.app}member VALUES ('t3','alice','m-t3','on')`);
				offset = 0;
				let probeCalls = 0;
				expect(
					await runtime.guardAdmission(
						() => {
							probeCalls++;
						},
						() => admitter.admit({ tenantId: "t-probe", subjectId: "alice" }),
					),
				).toEqual({ status: "admitted", generation: 2n });
				expect(probeCalls).toBeGreaterThan(2);
				for (const mode of ["expire", "close"] as const) {
					let calls = 0;
					let fired = false;
					let open = true;
					offset = 0;
					const guard = () => {
						calls++;
						if (!open) throw Error("KIT_CLOSED");
						if (calls === probeCalls - 1)
							queueMicrotask(() => {
								fired = true;
								if (mode === "expire") offset += 20000;
								else open = false;
							});
					};
					const runAdmit = () =>
						runtime.guardAdmission(guard, () =>
							admitter.admit({ tenantId: "t3", subjectId: "alice" }),
						);
					if (mode === "expire")
						expect(await runAdmit()).toEqual({ status: "refused", reason: "busy" });
					else {
						// Capture explicitly: Bun 1.4.3 expect().rejects hangs on reused worker threads.
						const closed = await runAdmit().then(
							() => undefined,
							(error: unknown) => error,
						);
						expect(closed).toBeInstanceOf(Error);
						expect((closed as Error).message).toBe("KIT_CLOSED");
					}
					expect(fired).toBe(true);
					expect(calls).toBe(probeCalls);
					expect(
						await w.query(`SELECT 1 FROM ${w.app}rb_binding WHERE tenant_id='t3'`),
					).toHaveLength(0);
					expect(await w.query(`SELECT 1 FROM ${w.rec}history WHERE tenant_id='t3'`)).toHaveLength(
						0,
					);
					expect(
						await w.query(`SELECT 1 FROM ${w.rec}tenure_claim WHERE tenant_id='t3'`),
					).toHaveLength(0);
					expect(
						await w.query(`SELECT 1 FROM ${w.rec}tenant_counter WHERE tenant_id='t3'`),
					).toHaveLength(0);
				}
			} finally {
				performance.now = originalNow;
				await w.close();
			}
		},
	);
	run(
		`${dialect}: exact retirement replay succeeds while a sibling later freezes the account`,
		async () => {
			const w = await setup(true);
			try {
				const { account, member, head, l, paused } = rotation(w);
				await account("u2");
				await member("u", "m2");
				expect(await l.readmit(other)).toEqual({ status: "rebound" });
				await w.query(`DELETE FROM ${w.app}member WHERE tenant='t' AND uid='alice'`);
				expect(await l.retire(retireT)).toEqual({ status: "retired" });
				expect(await head()).toEqual([{ state: "active", current_u: "u2", proposed_u: null }]);
				await account("u3");
				await member("u", "m3");
				expect(await paused.readmit({ ...other, operationId: "rotate-u3" })).toEqual({
					status: "progress",
				});
				expect(await head()).toEqual([{ state: "frozen", current_u: "u2", proposed_u: "u3" }]);
				expect(await l.retire(retireT)).toEqual(conflict);
				await account("u2");
				expect(await l.retire(retireT)).toEqual({ status: "already_applied" });
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: retirement needs active peer, resolved ownership and proven invalidation`,
		async () => {
			const w = await setup();
			try {
				await w.query(`DELETE FROM ${w.app}member WHERE uid='alice'`);
				const { sessionsInvalidated, ownershipResolved, ...base } = peer;
				if (!sessionsInvalidated || !ownershipResolved) throw Error();
				for (const decision of [
					null,
					{ ...base, permanentDeparture: true as const, sessionsInvalidated },
					{ ...base, permanentDeparture: true as const, ownershipResolved, actor: "alice" },
					{
						...base,
						permanentDeparture: true as const,
						ownershipResolved,
						actor: "ben",
						actorGeneration: 2n,
					},
					{ ...base, permanentDeparture: true as const, ownershipResolved },
				]) {
					const l = lifecycle(w, {
						...hooks,
						async verify() {
							return decision;
						},
					});
					expect(await l.retire(request)).toEqual({
						status: "refused",
						reason: "authorization_required",
					});
				}
				expect(await w.query(`SELECT state FROM ${w.rec}job`)).toHaveLength(0);
				expect(await state(w)).toEqual({ state: "active", g: "1" });
			} finally {
				await w.close();
			}
		},
	);
	for (const published of [false, true])
		for (const absent of [false, true])
			run(
				`${dialect}: retire ${published ? "published" : "original"} suspended sibling with ${absent ? "absent" : "ineligible"} membership and preserve holds`,
				async () => {
					const w = await setup(true);
					try {
						const l = lifecycle(w, departure);
						const other = { ...request, tenantId: "u", operationId: "other" };
						const retire = { ...request, operationId: "retire" };
						await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
						await w.query(
							`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice' AND tenant='u'`,
						);
						if (published) {
							await w.query(
								`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice' AND tenant='t'`,
							);
							expect(await l.readmit({ ...request, operationId: "publish" })).toEqual({
								status: "rebound",
							});
						} else expect(await l.readmit(other)).toEqual({ status: "rebound" });
						expect(await l.suspend(hold)).toEqual({ status: "suspended" });
						expect((await l.retire(retire)).status).toBe("refused");
						await w.query(
							absent
								? `DELETE FROM ${w.app}member WHERE tenant='t' AND uid='alice'`
								: `UPDATE ${w.app}member SET status='off' WHERE tenant='t' AND uid='alice'`,
						);
						if (published)
							expect(await l.readmit(other)).toEqual({ status: "refused", reason: "conflict" });
						expect((await lifecycle(w).retire(retire)).status).toBe("refused");
						expect(await l.retire(retire)).toEqual({ status: "retired" });
						if (published) expect(await l.readmit(other)).toEqual({ status: "rebound" });
						expect(await l.retire(retire)).toEqual({ status: "already_applied" });
						expect(
							await w.query(
								`SELECT state,current_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
							),
						).toEqual([{ state: "active", current_u: "u2" }]);
						await w.query(
							absent
								? `INSERT INTO ${w.app}member VALUES ('t','alice','third','on')`
								: `UPDATE ${w.app}member SET status='on',tenure='third' WHERE tenant='t' AND uid='alice'`,
						);
						const rejoin = { ...request, operationId: "rejoin" };
						expect((await l.readmit(rejoin)).status).toBe("refused");
						expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({
							status: "cleared",
						});
						expect(
							await w.query(
								`SELECT state FROM ${w.app}rb_binding WHERE tenant_id='t' AND subject_id='alice'`,
							),
						).toEqual([{ state: "retired" }]);
						expect((await l.resume({ ...request, operationId: "resume" })).status).toBe("refused");
						expect(
							(
								await w.gate.start(
									w.request("start", {
										intent: "rejoin",
										oldM: published ? "fresh" : "m-alice",
										oldU: published ? "u2" : "a-alice",
										expectedGeneration: published ? 2n : 1n,
										nextM: "third",
										nextU: "u2",
									}),
								)
							).status,
						).toBe("refused");
						expect(await l.readmit(rejoin)).toEqual({ status: "rebound" });
					} finally {
						await w.close();
					}
				},
			);
	run(
		`${dialect}: retirement rejects changed hidden tenure, proves departure again after cleanup and fences stale attempts`,
		async () => {
			const w = await setup();
			try {
				await w.initialize();
				await w.seed("grantRole");
				const l = lifecycle(w, departure);
				await w.query(
					`UPDATE ${w.app}member SET status='off',tenure='different' WHERE uid='alice'`,
				);
				expect((await l.retire(request)).status).toBe("refused");
				await w.query(`UPDATE ${w.app}member SET tenure='m-alice' WHERE uid='alice'`);
				expect(await l.retire(request)).toEqual({ status: "progress" });
				await w.query(`UPDATE ${w.app}member SET status='on' WHERE uid='alice'`);
				expect((await l.retire(request)).status).toBe("refused");
				await w.query(`UPDATE ${w.app}member SET status='off' WHERE uid='alice'`);
				expect(await l.suspend({ ...hold, operationId: "interrupt" })).toEqual({
					status: "suspended",
				});
				expect((await l.retire(request)).status).toBe("refused");
				const fresh = { ...request, operationId: "fresh" };
				expect(await l.retire(fresh)).toEqual({ status: "retired" });
				expect(await l.retire(fresh)).toEqual({ status: "already_applied" });
				expect(
					await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
				).toHaveLength(0);
			} finally {
				await w.close();
			}
		},
	);
	run(`${dialect}: a hold fences an ordinary replacement even after clearance`, async () => {
		const w = await setup();
		try {
			await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
			const next = { intent: "replace", nextM: "fresh", nextU: "a-alice" } as const;
			expect(await w.gate.start(w.request("start", next))).toEqual({ status: "blocked" });
			const l = lifecycle(w);
			expect(await l.suspend(hold)).toEqual({ status: "suspended" });
			expect((await w.gate.finish(w.request("finish", next))).status).toBe("refused");
			expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
			expect((await w.gate.finish(w.request("finish", next))).status).toBe("refused");
			expect(await l.readmit({ ...request, operationId: "recover" })).toEqual({
				status: "rebound",
			});
		} finally {
			await w.close();
		}
	});
	run(`${dialect}: only revoked clearance may be replaced by a fresh peer`, async () => {
		const w = await setup();
		try {
			const l = lifecycle(w);
			expect(await l.suspend(hold)).toEqual({ status: "suspended" });
			expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
			const other = lifecycle(w, {
				...hooks,
				async verify() {
					return { ...peer, actor: "ben", proof: "changed", approvedReason: "abuse" };
				},
			});
			const replace = { ...hold, operationId: "new" };
			expect((await other.clearHold(replace)).status).toBe("refused");
			await w.query(`UPDATE ${w.app}member SET status='off' WHERE uid='boss'`);
			expect(await other.clearHold(replace)).toEqual({ status: "cleared" });
		} finally {
			await w.close();
		}
	});
	for (const pending of [true, false])
		run(
			`${dialect}: cannot redirect a frozen proposal with a ${pending ? "pending" : "published"} sibling`,
			async () => {
				const w = await setup(true);
				try {
					if (pending) {
						await w.initialize();
						await w.seed("grantRole");
					}
					await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
					await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
					const l = lifecycle(w);
					expect(await l.readmit(request)).toEqual({ status: pending ? "progress" : "rebound" });
					await w.query(`UPDATE ${w.app}"user" SET account='u3' WHERE id='alice'`);
					expect(
						(await l.readmit({ ...request, tenantId: "u", operationId: "redirect" })).status,
					).toBe("refused");
					expect(
						await w.query(`SELECT proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`),
					).toEqual([{ proposed_u: "u2" }]);
				} finally {
					await w.close();
				}
			},
		);
	run(
		`${dialect}: a replacement clearance updates only its hold and fences stale approvals`,
		async () => {
			const w = await setup();
			try {
				const l = lifecycle(w);
				const second = { ...hold, operationId: "second", holdId: "billing", reason: "payment" };
				const original = { ...hold, operationId: "clear" };
				const fresh = { ...hold, operationId: "replace" };
				expect(await l.suspend(hold)).toEqual({ status: "suspended" });
				expect(await l.suspend(second)).toEqual({ status: "suspended" });
				expect(await l.clearHold(original)).toEqual({ status: "cleared" });
				expect(await l.clearHold({ ...second, operationId: "billing-clear" })).toEqual({
					status: "cleared",
				});
				expect((await l.clearHold(fresh)).status).toBe("refused");
				const replacement = lifecycle(w, {
					...hooks,
					async verify(ctx) {
						if (ctx.action === "clearHold" && "holdId" in ctx && ctx.holdId === hold.holdId) {
							return {
								...peer,
								actor: "ben",
								proof: "renewed",
								priorClearanceRevoked: true,
								approvedReason: ctx.reason,
							};
						}
						return hooks.verify(ctx);
					},
				});
				const resume = { ...request, operationId: "resume" };
				expect((await replacement.resume(resume)).status).toBe("refused");
				expect((await replacement.clearHold(original)).status).toBe("refused");
				expect((await replacement.clearHold({ ...fresh, reason: "changed" })).status).toBe(
					"refused",
				);
				expect(await replacement.clearHold(fresh)).toEqual({ status: "cleared" });
				expect(await replacement.clearHold(fresh)).toEqual({ status: "already_applied" });
				expect((await l.resume(resume)).status).toBe("refused");
				expect(
					await w.query(
						`SELECT hold_id,actor,CAST(epoch AS text) AS n FROM ${w.rec}lifecycle WHERE action='clearHold' ORDER BY epoch`,
					),
				).toEqual([
					{ hold_id: "fraud", actor: "boss", n: "3" },
					{ hold_id: "billing", actor: "boss", n: "4" },
					{ hold_id: "fraud", actor: "ben", n: "5" },
				]);
				expect(await replacement.resume(resume)).toEqual({ status: "resumed" });
				expect((await replacement.suspend({ ...hold, operationId: "reuse" })).status).toBe(
					"refused",
				);
			} finally {
				await w.close();
			}
		},
	);
	run(`${dialect}: many replacement clearances do not exhaust a hold cycle`, async () => {
		const w = await setup();
		try {
			const l = lifecycle(w);
			expect(await l.suspend(hold)).toEqual({ status: "suspended" });
			const records = Array.from(
				{ length: 514 },
				(_, i) =>
					`('t','alice',${i + 2},'history-${i}','clearHold','fraud','abuse','boss',1,'proof-${i}','fingerprint','now')`,
			);
			await w.query(`INSERT INTO ${w.rec}lifecycle VALUES ${records.join(",")}`);
			const insert = dialect === "sqlite" ? "INSERT OR REPLACE" : "INSERT";
			await expect(
				w.query(
					`${insert} INTO ${w.rec}lifecycle VALUES ('t','alice',516,'duplicate','suspend','fraud','abuse','boss',1,'proof','fingerprint','now')`,
				),
			).rejects.toThrow();
			expect(
				await lifecycle(w, {
					...hooks,
					async verify() {
						return { ...peer, approvedReason: hold.reason, priorClearanceRevoked: true };
					},
				}).clearHold({ ...hold, operationId: "latest" }),
			).toEqual({ status: "cleared" });
			expect(await l.resume({ ...request, operationId: "resume" })).toEqual({ status: "resumed" });
		} finally {
			await w.close();
		}
	});
	run(`${dialect}: newest suspension retries invalidation for all prior sessions`, async () => {
		const w = await setup();
		try {
			const sessions = new Set(["before-first"]);
			const calls: string[] = [];
			let fail = true;
			const l = lifecycle(w, {
				async verify(ctx) {
					const a = await hooks.verify(ctx);
					return sessions.size && ctx.action === "resume" ? null : a;
				},
				async invalidateSessions(ctx) {
					calls.push(ctx.operationId);
					expect(await state(w)).toEqual({ state: "suspended", g: "1" });
					if (fail) throw Error();
					sessions.clear();
				},
			});
			const second = { ...hold, holdId: "billing", reason: "payment", operationId: "second" };
			expect(await l.suspend(hold)).toEqual({ status: "invalidation_pending" });
			sessions.add("before-second");
			expect(await l.suspend(second)).toEqual({ status: "invalidation_pending" });
			fail = false;
			expect((await l.suspend(hold)).status).toBe("refused");
			expect(sessions.size).toBe(2);
			expect(await l.suspend(second)).toEqual({ status: "already_applied" });
			expect(calls).toEqual(["one", "second", "second"]);
			expect(sessions.size).toBe(0);
			expect((await state(w))?.state).toBe("suspended");
			expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
			expect(await l.clearHold({ ...second, operationId: "clear-second" })).toEqual({
				status: "cleared",
			});
			expect(await l.resume({ ...request, operationId: "resume" })).toEqual({ status: "resumed" });
		} finally {
			await w.close();
		}
	});
	for (const changedPeer of [false, true])
		run(
			`${dialect}: temporary sibling ineligibility rolls back publication until exact restoration (${changedPeer ? "new" : "same"} peer)`,
			async () => {
				const w = await setup(true);
				try {
					const l = lifecycle(w);
					const second = { ...request, tenantId: "u", operationId: "publish-u" };
					const grant = (tenantId: string, phase: string) =>
						w.sharing.forTenant({ tenantId, actor: { type: "user", id: "boss" } }).execute({
							kind: "grantRole",
							resource: { type: "item", id: "r" },
							subject: { type: "user", id: "alice" },
							role: "viewer",
							idempotencyKey: `grant-${phase}-${tenantId}`,
						});
					for (const tenantId of ["t", "u"]) await w.initialize("r", "item", tenantId);
					await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
					await w.query(`UPDATE ${w.app}"user" SET account='u2' WHERE id='alice'`);
					expect(await l.readmit({ ...request, operationId: "publish-t" })).toEqual({
						status: "rebound",
					});
					expect(await l.suspend(hold)).toEqual({ status: "suspended" });
					await w.query(`UPDATE ${w.app}member SET status='off' WHERE uid='alice' AND tenant='t'`);
					expect(await l.readmit(second)).toEqual({
						status: "refused",
						reason: "conflict",
					});
					expect(
						await w.query(
							`SELECT tenant_id,state,CAST(generation AS text) AS g FROM ${w.app}rb_binding WHERE subject_id='alice' ORDER BY tenant_id`,
						),
					).toEqual([
						{ tenant_id: "t", state: "suspended", g: "2" },
						{ tenant_id: "u", state: "reconciling", g: "1" },
					]);
					expect(
						await w.query(
							`SELECT state,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
						),
					).toEqual([{ state: "frozen", proposed_u: "u2" }]);
					expect(
						await w.query(
							`SELECT state,CAST(revision AS text) AS rev FROM ${w.rec}job WHERE operation_id='publish-u'`,
						),
					).toEqual([{ state: "pending", rev: "1" }]);
					expect(
						await w.query(
							`SELECT 1 FROM ${w.rec}lifecycle WHERE action='readmit' AND tenant_id='u' AND subject_id='alice'`,
						),
					).toHaveLength(0);
					for (const tenantId of ["t", "u"])
						expect(await grant(tenantId, "frozen")).toMatchObject({
							ok: false,
							code: "NOT_TENANT_MEMBER",
						});
					// Restore only eligibility. The published tenure and account must still match.
					await w.query(
						`UPDATE ${w.app}member SET status='on' WHERE uid='alice' AND tenant='t' AND tenure='fresh'`,
					);
					const denied = lifecycle(w, {
						...hooks,
						async verify() {
							return null;
						},
					});
					expect(await denied.readmit(second)).toEqual({
						status: "refused",
						reason: "authorization_required",
					});
					const retry = lifecycle(w, {
						...hooks,
						async verify(ctx) {
							expect(ctx.nextM).toBe("fresh");
							expect(ctx.nextU).toBe("u2");
							return changedPeer ? { ...peer, actor: "ben", proof: "renewed" } : peer;
						},
					});
					if (changedPeer)
						expect(await retry.readmit(second)).toEqual({ status: "refused", reason: "conflict" });
					const operationId = changedPeer ? "renew-u" : second.operationId;
					expect(await retry.readmit({ ...second, operationId })).toEqual({ status: "rebound" });
					expect(
						await w.query(
							`SELECT state,current_u,proposed_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
						),
					).toEqual([{ state: "active", current_u: "u2", proposed_u: null }]);
					expect(
						await w.query(
							`SELECT tenant_id,state,CAST(generation AS text) AS g,user_incarnation FROM ${w.app}rb_binding WHERE subject_id='alice' ORDER BY tenant_id`,
						),
					).toEqual([
						{ tenant_id: "t", state: "suspended", g: "2", user_incarnation: "u2" },
						{ tenant_id: "u", state: "active", g: "2", user_incarnation: "u2" },
					]);
					expect(
						await w.query(
							`SELECT action,hold_id,reason FROM ${w.rec}lifecycle WHERE tenant_id='t' AND subject_id='alice' AND hold_id IS NOT NULL`,
						),
					).toEqual([{ action: "suspend", hold_id: hold.holdId, reason: hold.reason }]);
					expect(
						await w.query(
							`SELECT operation_id,actor FROM ${w.rec}lifecycle WHERE tenant_id='u' AND subject_id='alice' AND action='readmit'`,
						),
					).toEqual([{ operation_id: operationId, actor: changedPeer ? "ben" : "boss" }]);
					expect(await grant("t", "recovered")).toMatchObject({
						ok: false,
						code: "NOT_TENANT_MEMBER",
					});
					expect(await grant("u", "recovered")).toMatchObject({ ok: true, code: "APPLIED" });
				} finally {
					await w.close();
				}
			},
		);
	run(`${dialect}: reject malformed lifecycle events and reservations in storage`, async () => {
		const w = await setup();
		try {
			const valid = [
				"'t'",
				"'alice'",
				"1",
				"'op'",
				"'suspend'",
				"'hold'",
				"'reason'",
				"'boss'",
				"1",
				"'proof'",
				"'fingerprint'",
				"'now'",
			];
			for (const [index, value] of [
				[2, "0"],
				[8, "0"],
				[4, "'unknown'"],
				[4, "'resume'"],
				[5, "NULL"],
				[6, "NULL"],
				...[0, 1, 3, 5, 6, 7, 9, 10, 11].map((i) => [i, "''"] as const),
			] as const) {
				const fields = [...valid];
				fields[index] = value;
				await expect(
					w.query(`INSERT INTO ${w.rec}lifecycle VALUES (${fields.join(",")})`),
				).rejects.toThrow();
			}
			await expect(
				w.query(`INSERT INTO ${w.rec}operation VALUES ('op','f','job',-1,'t','alice','key')`),
			).rejects.toThrow();
			await expect(
				w.query(`INSERT INTO ${w.rec}operation VALUES ('op','f','',0,'t','alice','key')`),
			).rejects.toThrow();
		} finally {
			await w.close();
		}
	});
	run(`${dialect}: a new peer takes over cleanup and fences the original operation`, async () => {
		const w = await setup();
		try {
			await w.initialize();
			await w.seed("grantRole");

			await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
			const original = lifecycle(w);
			expect(await original.readmit(request)).toEqual({ status: "progress" });
			let invalidationFails = true;
			const replacement = lifecycle(w, {
				async invalidateSessions() {
					if (invalidationFails) throw Error();
				},
				async verify(ctx) {
					expect(ctx.epoch).toBe(1n);
					return { ...peer, actor: "ben", proof: "fresh-approval" };
				},
			});
			const fresh = { ...request, operationId: "replacement" };
			expect(await replacement.readmit(fresh)).toEqual({ status: "invalidation_pending" });
			invalidationFails = false;
			expect((await original.readmit(request)).status).toBe("refused");
			expect(await replacement.readmit(fresh)).toEqual({ status: "rebound" });
			expect(await replacement.readmit(fresh)).toEqual({ status: "already_applied" });
			expect(
				await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
			).toHaveLength(0);
		} finally {
			await w.close();
		}
	});
	for (const change of ["tenure", "account", "both"]) {
		run(
			`${dialect}: supersede interrupted ${change} replacement without reusing abandoned claims`,
			async () => {
				const w = await setup();
				try {
					await w.initialize();
					await w.seed("grantRole");
					await w.initialize("other");
					await w.seed("grantRole", "other");
					const l = lifecycle(w);
					await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
					await w.query(`UPDATE ${w.app}"user" SET account='new' WHERE id='alice'`);
					expect(await l.readmit(request)).toEqual({ status: "progress" });
					if (change !== "account")
						await w.query(`UPDATE ${w.app}member SET tenure='later' WHERE uid='alice'`);
					if (change !== "tenure")
						await w.query(`UPDATE ${w.app}"user" SET account='later' WHERE id='alice'`);
					const fresh = { ...request, operationId: "replacement" };
					expect(await l.readmit(fresh)).toEqual({ status: "progress" });
					expect(await w.query(`SELECT state FROM ${w.rec}job WHERE operation_id='one'`)).toEqual([
						{ state: "superseded" },
					]);
					expect((await l.readmit(request)).status).toBe("refused");
					expect(await l.readmit(fresh)).toEqual({ status: "rebound" });
					expect(await state(w)).toEqual({ state: "active", g: "2" });
					expect(
						await w.query(
							"SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'",
						),
					).toHaveLength(0);
					await w.query(
						`UPDATE ${w.app}member SET tenure='${change === "account" ? "third" : "fresh"}' WHERE uid='alice'`,
					);
					await w.query(`UPDATE ${w.app}"user" SET account='new' WHERE id='alice'`);
					expect((await l.readmit({ ...request, operationId: "recycle" })).status).toBe("refused");
					if (change === "account") {
						// A matching tenure and generation alone cannot stand in for the
						// superseded job that reserved this claim.
						await w.query(
							`INSERT INTO ${w.rec}history SELECT tenant_id,subject_id,generation,phase,tenure,account,'unrelated',proof,actor,actor_generation,recorded_at FROM ${w.rec}history WHERE phase='admit' AND operation_id='replacement'`,
						);
						expect(await l.suspend({ ...hold, operationId: "tamper" })).toEqual({
							status: "refused",
							reason: "unproven",
						});
					}
				} finally {
					await w.close();
				}
			},
		);
	}
	run(
		`${dialect}: suspended sibling clears and migrates while the shared head is frozen`,
		async () => {
			const w = await setup(true);
			try {
				const l = lifecycle(w);
				const sibling = { ...hold, tenantId: "u" };
				expect(await l.suspend(sibling)).toEqual({ status: "suspended" });
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				await w.query(`UPDATE ${w.app}"user" SET account='new' WHERE id='alice'`);
				expect(await l.readmit({ ...request, operationId: "first" })).toEqual({
					status: "rebound",
				});
				expect(await l.clearHold({ ...sibling, operationId: "clear" })).toEqual({
					status: "cleared",
				});
				expect(await l.readmit({ ...request, tenantId: "u", operationId: "second" })).toEqual({
					status: "rebound",
				});
				expect(
					await w.query(
						`SELECT state,current_u FROM ${w.rec}account_head WHERE subject_id='alice'`,
					),
				).toEqual([{ state: "active", current_u: "new" }]);
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: independent holds, immutable reasons, committed suspension before invalidation, continuous resume`,
		async () => {
			const w = await setup();
			try {
				await w.initialize("r", "item", "t", "alice");
				await expect(lifecycle(w).suspend(request as typeof hold)).rejects.toThrow();
				let fail = true;
				const l = lifecycle(w, {
					...hooks,
					async invalidateSessions() {
						expect((await state(w))?.state).toBe("suspended");
						if (fail) throw Error();
					},
				});
				expect(await l.suspend(hold)).toEqual({ status: "invalidation_pending" });
				fail = false;
				expect(await l.suspend(hold)).toEqual({ status: "already_applied" });
				const second = { ...hold, holdId: "billing", reason: "payment", operationId: "two" };
				expect(await l.suspend(second)).toEqual({ status: "suspended" });
				expect((await l.clearHold({ ...hold, reason: "other", operationId: "three" })).status).toBe(
					"refused",
				);
				expect(await l.clearHold({ ...hold, operationId: "three" })).toEqual({ status: "cleared" });
				expect((await l.resume({ ...request, operationId: "resume" })).status).toBe("refused");
				expect(await l.clearHold({ ...second, operationId: "four" })).toEqual({
					status: "cleared",
				});
				expect((await l.suspend(hold)).status).toBe("refused");
				expect(await l.resume({ ...request, operationId: "resume" })).toEqual({
					status: "resumed",
				});
				expect(await state(w)).toEqual({ state: "active", g: "1" });
				expect(
					await w.query(`SELECT CAST(epoch AS text) AS n FROM ${w.rec}lifecycle ORDER BY epoch`),
				).toEqual(["1", "2", "3", "4", "5"].map((n) => ({ n })));
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: no peer, linked authority and late revocation roll back without a hold`,
		async () => {
			const w = await setup();
			try {
				for (const approval of [
					null,
					{ ...peer, actor: "alice" },
					{ ...peer, targetAliases: ["boss"] },
					{ ...peer, authoritySources: ["ben", "alice"] },
				]) {
					const l = lifecycle(w, {
						...hooks,
						async verify() {
							return approval && { ...approval, approvedReason: "abuse" };
						},
					});
					expect(await l.suspend(hold)).toMatchObject({
						status: "refused",
						reason: "authorization_required",
					});
				}
				let calls = 0;
				const l = lifecycle(w, {
					...hooks,
					async verify(c) {
						return ++calls === 1 ? hooks.verify(c) : null;
					},
				});
				expect(await l.suspend(hold)).toMatchObject({ status: "refused" });
				expect(await state(w)).toEqual({ state: "active", g: "1" });
				expect(await w.query(`SELECT * FROM ${w.rec}lifecycle`)).toHaveLength(0);
				expect(await w.query(`SELECT * FROM ${w.rec}operation`)).toHaveLength(0);
				expect(await lifecycle(w).suspend(hold)).toEqual({ status: "suspended" });
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: interrupted retirement resumes from its journal under the original approval`,
		async () => {
			const w = await setup();
			try {
				await w.initialize();
				await w.seed("grantRole");
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				const l = lifecycle(w);
				expect(await l.readmit(request)).toEqual({ status: "progress" });
				expect((await l.readmit({ ...request, operationId: "unrelated" })).status).toBe("refused");
				if (dialect === "sqlite")
					await expect(
						w.query(
							`INSERT OR REPLACE INTO ${w.rec}operation SELECT 'other',fingerprint,job_id,epoch,tenant_id,subject_id,approval_key FROM ${w.rec}operation`,
						),
					).rejects.toThrow("immutable");
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				const changed = lifecycle(w, {
					...hooks,
					async verify() {
						return { ...peer, proof: "changed" };
					},
				});
				expect((await changed.readmit(request)).status).toBe("refused");
				expect((await changed.readmit({ ...request, operationId: "proof-only" })).status).toBe(
					"refused",
				);
				expect(await lifecycle(w).readmit(request)).toEqual({ status: "rebound" });
				expect(await state(w)).toEqual({ state: "active", g: "2" });
				expect(await lifecycle(w).readmit(request)).toEqual({ status: "already_applied" });
				expect(await l.suspend({ ...hold, operationId: "later" })).toEqual({ status: "suspended" });
				expect((await l.readmit(request)).status).toBe("refused");
				expect(
					await w.query("SELECT subject_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
				).toHaveLength(0);
			} finally {
				await w.close();
			}
		},
	);

	run(
		`${dialect}: holds interrupt frozen readmission and require a new authorization for the same cleanup`,
		async () => {
			const w = await setup();
			try {
				await w.initialize();
				await w.seed("grantRole");
				await w.initialize("other");
				await w.seed("grantRole", "other");
				const l = lifecycle(w);
				expect(await l.suspend(hold)).toEqual({ status: "suspended" });
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				await w.query(`UPDATE ${w.app}"user" SET account='new' WHERE id='alice'`);
				const old = { ...request, operationId: "old" };
				expect(await l.readmit(old)).toEqual({ status: "progress" });
				expect(
					await w.query(`SELECT state FROM ${w.rec}account_head WHERE subject_id='alice'`),
				).toEqual([{ state: "frozen" }]);
				const second = { ...hold, operationId: "second", holdId: "risk", reason: "review" };
				expect(await l.suspend(second)).toEqual({ status: "suspended" });
				expect(await l.suspend(second)).toEqual({ status: "already_applied" });
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				expect((await l.readmit(old)).status).toBe("refused");
				const [job] = await w.query(`SELECT proof FROM ${w.rec}job WHERE operation_id='old'`);
				expect(
					await w.gate.finish(
						w.request("finish", {
							...old,
							proof: String(job?.proof),
							intent: "replace",
							nextM: "fresh",
							nextU: "new",
						}),
					),
				).toEqual({ status: "refused", reason: "conflict" });
				const fresh = { ...request, operationId: "fresh" };
				expect((await l.readmit(fresh)).status).toBe("refused");
				expect(await l.clearHold({ ...second, operationId: "clear-second" })).toEqual({
					status: "cleared",
				});
				expect((await l.readmit(old)).status).toBe("refused");
				expect((await l.resume({ ...request, operationId: "resume" })).status).toBe("refused");
				let invalidated = false;
				const recovery = lifecycle(w, {
					async verify(ctx) {
						expect(ctx.epoch).toBe(4n);
						expect(ctx.holds.map((h) => h.holdId)).toEqual(["fraud", "risk"]);
						if (ctx.action === "clearHold") return hooks.verify(ctx);
						const { sessionsInvalidated, ...rest } = peer;
						return {
							...rest,
							proof: "renewed",
							...(invalidated && sessionsInvalidated ? { sessionsInvalidated } : {}),
						};
					},
					async invalidateSessions(ctx) {
						expect(ctx.operationId).toBe("fresh");
						invalidated = true;
					},
				});
				expect(await recovery.readmit(fresh)).toEqual({ status: "progress" });
				expect((await l.readmit(old)).status).toBe("refused");
				expect(await recovery.readmit(fresh)).toEqual({ status: "rebound" });
				expect(await recovery.readmit(fresh)).toEqual({ status: "already_applied" });
				expect(await state(w)).toEqual({ state: "active", g: "2" });
				expect(await w.query(`SELECT state FROM ${w.rec}job`)).toEqual([{ state: "rebound" }]);
				expect(
					await w.query(`SELECT operation_id,proof FROM ${w.rec}lifecycle WHERE action='readmit'`),
				).toEqual([{ operation_id: "fresh", proof: "renewed" }]);
			} finally {
				await w.close();
			}
		},
	);

	run(
		`${dialect}: a hold after discovery rejects an in-flight finish before publication`,
		async () => {
			const w = await setup();
			try {
				if (!w.host) throw Error();
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				const l = lifecycle(w);
				const interrupted = createMembershipLifecycle({
					binding: w.c,
					seal: w.seal,
					connection: w.host.connection,
					executor: w.executor,
					hooks,
					async reconcile(phase, m) {
						if (phase === "finish") expect(await l.suspend(hold)).toEqual({ status: "suspended" });
						return w.gate[phase](w.request(phase, m));
					},
				});
				expect(await interrupted.readmit({ ...request, operationId: "interrupted" })).toEqual({
					status: "refused",
					reason: "conflict",
				});
				expect(await state(w)).toEqual({ state: "reconciling", g: "1" });
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				expect(await l.readmit({ ...request, operationId: "retry" })).toEqual({
					status: "rebound",
				});
			} finally {
				await w.close();
			}
		},
	);

	run(
		`${dialect}: a hold on a published tenant survives another tenant completing the account freeze`,
		async () => {
			const w = await setup(true);
			try {
				const l = lifecycle(w);
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				await w.query(`UPDATE ${w.app}"user" SET account='new' WHERE id='alice'`);
				expect(await l.readmit({ ...request, operationId: "first" })).toEqual({
					status: "rebound",
				});
				expect(
					await w.query(`SELECT state FROM ${w.rec}account_head WHERE subject_id='alice'`),
				).toEqual([{ state: "frozen" }]);
				expect(await l.suspend(hold)).toEqual({ status: "suspended" });
				expect(await l.readmit({ ...request, tenantId: "u", operationId: "second" })).toEqual({
					status: "rebound",
				});
				expect(
					await w.query(`SELECT state FROM ${w.rec}account_head WHERE subject_id='alice'`),
				).toEqual([{ state: "active" }]);
				expect(
					await w.query(
						`SELECT state FROM ${w.app}rb_binding WHERE subject_id='alice' AND tenant_id='t'`,
					),
				).toEqual([{ state: "suspended" }]);
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				expect(await l.resume({ ...request, operationId: "resume" })).toEqual({
					status: "resumed",
				});
			} finally {
				await w.close();
			}
		},
	);

	run(
		`${dialect}: independent operator can suspend a sole owner but cannot grant recovery or silently transfer ownership`,
		async () => {
			const w = await setup();
			try {
				await w.initialize("r", "item", "t", "alice");
				const operator = lifecycle(w, {
					...hooks,
					async verify(ctx) {
						return {
							...((await hooks.verify(ctx)) as RolebookLifecycleApproval),
							actor: "deployment-operator",
							suspensionOnly: true,
						};
					},
				});
				expect(await operator.suspend(hold)).toEqual({ status: "suspended" });
				expect(await operator.clearHold({ ...hold, operationId: "clear" })).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				const l = lifecycle(w);
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				const noSessions = lifecycle(w, {
					...hooks,
					async verify(ctx) {
						const { sessionsInvalidated, ...a } = (await hooks.verify(
							ctx,
						)) as RolebookLifecycleApproval;
						void sessionsInvalidated;
						return a;
					},
				});
				expect(await noSessions.resume({ ...request, operationId: "resume" })).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				expect((await l.resume({ ...request, operationId: "resume" })).status).toBe("refused");
				expect(await l.readmit({ ...request, operationId: "new" })).toEqual({
					status: "refused",
					reason: "owned",
				});
				expect(await state(w)).toEqual({ state: "suspended", g: "1" });
				expect(await w.query(`SELECT * FROM ${w.rec}job`)).toHaveLength(0);
				if (dialect === "sqlite") {
					for (const name of ["lifecycle", "operation"])
						await expect(
							w.query(`INSERT OR REPLACE INTO ${w.rec}${name} SELECT * FROM ${w.rec}${name}`),
						).rejects.toThrow("immutable");
				}
			} finally {
				await w.close();
			}
		},
	);
	run(
		`${dialect}: failed invalidation binds retry to original successor and refuses missing proof`,
		async () => {
			const w = await setup();
			try {
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				const denied = lifecycle(w, {
					...hooks,
					async invalidateSessions() {
						throw Error();
					},
				});
				expect(await denied.readmit(request)).toEqual({ status: "invalidation_pending" });
				await w.query(`UPDATE ${w.app}member SET tenure='changed' WHERE uid='alice'`);
				expect(await lifecycle(w).readmit(request)).toEqual({
					status: "refused",
					reason: "conflict",
				});
				const noProof = lifecycle(w, {
					...hooks,
					async verify() {
						const { sessionsInvalidated, ...a } = peer;
						void sessionsInvalidated;
						return a;
					},
				});
				expect(await noProof.readmit({ ...request, operationId: "other" })).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				expect(await w.query(`SELECT * FROM ${w.rec}job`)).toHaveLength(0);
			} finally {
				await w.close();
			}
		},
	);

	run(
		`${dialect}: suspension survives revoked clearance and requires fresh admission for a changed membership`,
		async () => {
			const w = await setup();
			try {
				const l = lifecycle(w);
				expect(await l.suspend(hold)).toEqual({ status: "suspended" });
				expect(await l.clearHold({ ...hold, operationId: "clear" })).toEqual({ status: "cleared" });
				let checked = 0;
				const revoked = lifecycle(w, {
					...hooks,
					async verify(ctx) {
						if (ctx.action === "clearHold" && ++checked === 2) return null;
						return hooks.verify(ctx);
					},
				});
				expect(await revoked.resume({ ...request, operationId: "resume" })).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				expect(await state(w)).toEqual({ state: "suspended", g: "1" });
				await w.query(`UPDATE ${w.app}member SET tenure='fresh' WHERE uid='alice'`);
				expect(await l.readmit({ ...request, operationId: "new" })).toEqual({ status: "rebound" });
				expect(await state(w)).toEqual({ state: "active", g: "2" });
			} finally {
				await w.close();
			}
		},
	);
	run(`${dialect}: 20 suspensions apply while four loops provision the same tenant`, async () => {
		const w = await setup();
		try {
			if (!w.host) throw Error();
			const l = lifecycle(w);
			const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
			let done = false;
			const provisioned = new Set<unknown>();
			const loops = Array.from({ length: 4 }, async () => {
				while (!done) {
					const answer = await admitter
						.admit({ tenantId: "t", subjectId: "boss" })
						.catch((error: unknown) => error);
					provisioned.add((answer as { readonly status?: unknown }).status ?? answer);
				}
			});
			const answers: unknown[] = [];
			try {
				for (let i = 0; i < 20; i += 1)
					answers.push(
						await l
							.suspend({ ...hold, operationId: `op-${i}`, holdId: `hold-${i}` })
							.catch((error: unknown) => error),
					);
			} finally {
				done = true;
				await Promise.all(loops);
			}
			expect(answers).toEqual(Array.from({ length: 20 }, () => ({ status: "suspended" })));
			expect([...provisioned]).toEqual(["already_admitted"]);
		} finally {
			await w.close();
		}
	});
	if (dialect === "sqlite") continue;
	run(
		"postgres: slow, queued approvals in one tenant leave another tenant's admissions alone",
		async () => {
			const w = await setup(true);
			try {
				if (!w.host || !w.pool) throw Error();
				const slow = lifecycle(w, {
					...hooks,
					async verify(ctx) {
						await Bun.sleep(150);
						return hooks.verify(ctx);
					},
				});
				const admitter = createMembershipAdmitter(w.c, w.seal, w.host.connection, w.executor);
				const newcomers = Array.from({ length: 6 }, (_, i) => `new-${i}`);
				for (const id of newcomers) {
					await w.query(`INSERT INTO ${w.app}"user" VALUES (?,?)`, [id, `a-${id}`]);
					await w.query(`INSERT INTO ${w.app}member VALUES ('u',?,?,'on')`, [id, `m-${id}`]);
				}
				// More suspensions than the pool has connections, each asking twice for approval.
				let left = 12;
				const suspensions = Array.from({ length: left }, (_, i) =>
					slow.suspend({ ...hold, operationId: `slow-${i}`, holdId: `slow-${i}` }).finally(() => {
						left--;
					}),
				);
				await Bun.sleep(100);
				expect(w.pool.waitingCount).toBe(0);
				expect(turnsOf(w.pool).size).toBe(1);
				for (const subjectId of newcomers)
					expect(await admitter.admit({ tenantId: "u", subjectId })).toEqual({
						status: "admitted",
						generation: 2n,
					});
				// Every admission was answered while the other tenant's queue was still at work.
				expect(left).toBeGreaterThan(0);
				expect(await Promise.all(suspensions)).toEqual(
					Array.from({ length: 12 }, () => ({ status: "suspended" })),
				);
				expect(turnsOf(w.pool).size).toBe(0);
			} finally {
				await w.close();
			}
		},
	);
	run("postgres: cancelling a rejoin waits for its own tenant's turn only", async () => {
		const w = await setup(true);
		const holders: Promise<void>[] = [];
		const release: Record<string, () => void> = {};
		try {
			const { account, member, l, paused } = rotation(w);
			if (!w.pool) throw Error();
			const turns = turnsOf(w.pool);
			await member("t", "m-alice", "off");
			expect(await l.retire(retireT)).toEqual({ status: "retired" });
			await account("u2");
			await member("t", "m2");
			expect(await paused.readmit(rejoinT)).toEqual({ status: "progress" });
			await member("t", "m2", "off");
			const cancelling = lifecycle(w, {
				...departure,
				// Runs between the retirement's planning turn and the cancellation's own turn.
				async invalidateSessions() {
					for (const tenant of ["t", "u"])
						holders.push(
							turns.run(
								tenant,
								() => 15_000,
								() =>
									new Promise<void>((resolve) => {
										release[tenant] = resolve;
									}),
							),
						);
				},
			});
			let answer: unknown;
			const cancelled = cancelling
				.retire({ ...request, operationId: "cancel-in-turn" })
				.then((result) => {
					answer = result;
				});
			await Bun.sleep(400);
			expect(Object.keys(release)).toEqual(["t", "u"]);
			expect(answer).toBeUndefined();
			release.t?.();
			await cancelled;
			expect(answer).toEqual({ status: "retired" });
			expect(turns.size).toBe(1);
		} finally {
			for (const done of Object.values(release)) done();
			await Promise.all(holders);
			await w.close();
		}
	});
}
