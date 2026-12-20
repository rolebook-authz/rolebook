import { expect, test, setDefaultTimeout } from "bun:test";
import { lifecycleSchema } from "../src/membership-lifecycle-schema.js";
import {
	createMembershipLifecycle,
	type RolebookLifecycleHooks,
	type RolebookLifecycleApproval,
} from "../src/tenancy-lifecycle.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
import { SETUP_CAPS } from "./pg-setup.js";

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
function lifecycle(w: Fixture, h: RolebookLifecycleHooks = hooks) {
	if (!w.host) throw Error();
	return createMembershipLifecycle({
		binding: w.c,
		seal: w.seal,
		connection: w.host.connection,
		executor: w.executor,
		hooks: h,
		reconcile: (phase, m) => w.gate[phase](w.request(phase, m)),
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
}
