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
							`INSERT OR REPLACE INTO ${w.rec}operation SELECT 'other',fingerprint,job_id,epoch FROM ${w.rec}operation`,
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
