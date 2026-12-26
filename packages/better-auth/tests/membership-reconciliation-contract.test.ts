import { afterAll, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	createMembershipBindingVerifier,
	withSqliteBindingWrite,
} from "../src/membership-binding.js";
import { block, inspectJob } from "../src/membership-reconciliation-history.js";
import { authenticate } from "../src/membership-reconciliation-intent.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { barrier } from "../src/membership-reconciliation-plan.js";
import { createMembershipReconciler } from "../src/membership-reconciliation.js";
import { resolveTables } from "../src/tables.js";
import { fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);

const surface = {
	"": ["createMembershipAdmitter", "createMembershipReconciler", "enrollmentWitness"],
	"-actions": ["bindReconciliation"],
	"-admission": ["FIRST_ADMISSION_GENERATION", "admitFirst"],
	"-continuation": ["pinContinuation"],
	"-history": ["block", "inspectJob", "participants", "publish", "settleHead"],
	"-intent": ["authenticate", "captureRequest", "fingerprint", "intentDigest", "removalIssuer"],
	"-inventory": [
		"actionEvidence",
		"completion",
		"discover",
		"invitationEvidence",
		"lockResource",
		"verifyAction",
	],
	"-journal": ["createActionJournal"],
	"-layout": [
		"Refusal",
		"bytes",
		"decimal",
		"digest",
		"digestWriter",
		"layout",
		"max",
		"namespace",
		"one",
		"opaque",
		"relations",
		"requireFact",
		"sealedRelations",
		"session",
		"table",
	],
	"-plan": [
		"LIVE_USER_SQL",
		"barrier",
		"enrollmentWitness",
		"evidence",
		"planReconciliation",
		"profile",
		"replayWitness",
		"verifyActivationIdentity",
		"verifyDeployment",
	],
	"-phase": ["checked", "planPhase"],
	"-postgres": ["postgresLayout", "withPinnedSearchPath"],
	"-sqlite": ["sqliteLayout"],
};
const src = join(import.meta.dir, "..", "src");
const prefix = "membership-reconciliation";
test("closed module and dependency surface, with one Sharing transaction leaf", async () => {
	expect(
		readdirSync(src)
			.filter((f) => f.startsWith(prefix))
			.sort(),
	).toEqual(
		Object.keys(surface)
			.map((s) => `${prefix + s}.ts`)
			.sort(),
	);
	for (const [suffix, expected] of Object.entries(surface)) {
		const module = await import(`../src/${prefix}${suffix}.js`);
		expect(Object.keys(module).sort()).toEqual(expected);
		const source = readFileSync(join(src, `${prefix + suffix}.ts`), "utf8");
		expect(source.includes("@rolebook/sharing/internal/transaction-runtime")).toBe(
			suffix === "-actions",
		);
		expect(source).not.toMatch(
			/(?:import\s*\(|require\s*\(|from ["'](?:pg|bun:sqlite|@rolebook\/sharing-|drizzle|@prisma))/,
		);
	}
	// Keep the runtime, activation, lifecycle and private composition dependencies closed.
	const importers = readdirSync(src)
		.filter((f) => f.endsWith(".ts") && !f.startsWith(prefix))
		.filter((file) => readFileSync(join(src, file), "utf8").includes(`./${prefix}`));
	expect(importers.sort()).toEqual([
		"membership-activation-grants.ts",
		"membership-activation-plan.ts",
		"membership-lifecycle-authority.ts",
		"membership-lifecycle-plan.ts",
		"membership-runtime.ts",
		"membership-turns.ts",
		"tenancy-lifecycle.ts",
		"tenancy-runtime.ts",
	]);
	const lifecycle = {
		"membership-lifecycle-authority": [
			"approval",
			"captureLifecycleHooks",
			"captureLifecycleRequest",
		],
		"membership-lifecycle-plan": [
			"cancelPendingRejoin",
			"checkReadmission",
			"planLifecycle",
			"withReadmission",
		],
		"membership-lifecycle-schema": ["lifecycleSchema", "lifecycleTable", "operationTable"],
		"tenancy-lifecycle": [
			"captureLifecycleHooks",
			"captureLifecycleRequest",
			"createMembershipLifecycle",
		],
	};
	for (const [name, expected] of Object.entries(lifecycle)) {
		const module = await import(`../src/${name}.js`);
		expect(Object.keys(module).sort()).toEqual(expected);
		const source = readFileSync(join(src, `${name}.ts`), "utf8");
		expect(source).not.toContain("@rolebook/sharing/internal/transaction-runtime");
		expect(source).not.toMatch(
			/(?:import\s*\(|require\s*\(|from ["'](?:pg|bun:sqlite|@rolebook\/sharing-|drizzle|@prisma))/,
		);
	}
	expect(readFileSync(join(src, "../package.json"), "utf8")).not.toContain(prefix);
});

test("the journal is the single writer of reconciliation actions and invitation links", () => {
	const writers = readdirSync(src)
		.filter((file) => file.endsWith(".ts"))
		.filter((file) =>
			/(?:INSERT\s+INTO|UPDATE)\s+\$\{(?:s\.)?rec\.(?:action|invitation)\}/.test(
				readFileSync(join(src, file), "utf8"),
			),
		);
	expect(writers).toEqual(["membership-reconciliation-journal.ts"]);
	const journal = readFileSync(join(src, "membership-reconciliation-journal.ts"), "utf8");
	expect(journal).toContain(["INSERT INTO $", "{rec.action}"].join(""));
	expect(journal).toContain(["INSERT INTO $", "{s.rec.invitation}"].join(""));
	expect(journal).toContain(["UPDATE $", "{s.rec.invitation}"].join(""));
	for (const file of readdirSync(src).filter((f) => f.endsWith(".ts")))
		if (file !== "membership-reconciliation-journal.ts")
			expect(readFileSync(join(src, file), "utf8")).not.toMatch(
				/(?:INSERT\s+INTO|UPDATE)\s+\$\{[^}]*rec\.(?:action|invitation)\}/,
			);
});

test("foreign handles, live write leases, callback injections and copies confer no authority", async () => {
	const w = await fixture();
	const other = await fixture();
	try {
		const { c, issuer, executor, seal, sharing, gate } = w;
		expect(w.seal.layout).toBe(other.seal.layout);
		expect(Object.isFrozen(gate)).toBe(true);
		expect(Object.keys(gate).sort()).toEqual(["finish", "start", "step"]);
		expect(Object.keys(w.arm)).toEqual(["arm"]);
		for (const instance of [{ ...sharing }, new Proxy(sharing, {}), other.sharing, {}, executor]) {
			expect(() => createMembershipReconciler(c, seal, issuer, instance, executor)).toThrow(
				TypeError,
			);
		}
		for (const foreign of [other.executor, new Proxy(executor, {}), { ...executor }, sharing]) {
			expect(() => createMembershipReconciler(c, seal, issuer, sharing, foreign)).toThrow(
				TypeError,
			);
		}
		const called: unknown[] = [];
		const callback = (...args: unknown[]) => {
			called.push(...args);
			throw Error();
		};
		const verifier = createMembershipBindingVerifier(
			{
				tenancy: { mode: "single", tenantId: "t" },
				deploymentId: "dep",
				ledger: { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" },
				catalog: {
					resourceTypes: ["item"],
					descriptors: {
						item: {
							resourceType: "item",
							table: "items",
							tenantColumn: "tenant_id",
							idColumn: "id",
							resourceVersionColumn: "version",
							sharingTablePrefix: "rb_item",
							resourceFromRow: callback,
						},
					},
				},
			},
			{ dialect: "sqlite", tables: resolveTables(undefined) },
		);
		if (!w.db) throw Error();
		await withSqliteBindingWrite(w.db, verifier, async (lease) => {
			for (const suffix of Object.keys(surface)) {
				const module = await import(`../src/${prefix}${suffix}.js`);
				for (const fn of Object.values(module)) {
					if (typeof fn !== "function") continue;
					for (const args of [
						[lease, "sqlite"],
						[w.db, callback],
						[w.db, verifier, callback],
						[w.db, callback, "commit"],
					]) {
						let result: unknown;
						try {
							result = await Reflect.apply(fn, undefined, args);
						} catch {
							continue;
						}
						expect(typeof (result as { query?: unknown } | undefined)?.query).not.toBe("function");
					}
				}
			}
			const response = await gate.start({ ...w.request("start"), authority: lease } as never);
			expect(response).toEqual({ status: "refused", reason: "invalid_authority" });
			expect(Object.isFrozen(response)).toBe(true);
		});
		expect(called).toEqual([]);
		expect(w.db.inTransaction).toBe(false);
	} finally {
		await other.close();
		await w.close();
	}
});

for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
	const app = dialect === "postgres" ? "app." : "";
	run(`${dialect} cannot arm after losing a paired enrollment row`, async () => {
		await expect(
			fixture(dialect, {
				async beforeArm(q) {
					await q(`DELETE FROM ${app}member WHERE uid='alice'`, []);
					await q(`DELETE FROM ${app}rb_binding WHERE subject_id='alice'`, []);
				},
			}),
		).rejects.toMatchObject({ reason: "unproven" });
	});

	run(
		`${dialect} ignores unrelated DDL while protecting every class of scoped relation`,
		async () => {
			// The user's incarnation column (`account`) is mapped: an index on it is drift.
			const w = await fixture(dialect, { account: true });
			const other = await w.pool?.connect();
			try {
				const { query, gate, request } = w;
				await other?.query("CREATE TEMP TABLE scratch (id text)");
				await query(`CREATE TABLE ${app}unrelated (id TEXT PRIMARY KEY)`);
				await w.initialize();
				await w.seed("grantRole");
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				await query(`ALTER TABLE ${app}unrelated ADD COLUMN comment TEXT`);
				expect(await gate.step(request("step"))).toEqual({ status: "progress" });
				const anchor = other
					? "rolebook_membership.rblm_deployment_anchor"
					: "rblm_deployment_anchor";
				for (const [relation, column] of [
					[anchor, "deployment_id"],
					[`${app}rb_binding`, "state"],
					[`${app}member`, "tenure"],
					[`${app}"user"`, "account"],
					["rb_item_rolebook_member", "subject_id"],
					[other ? `${w.rec}job` : "rblm_rec_job", "state"],
				] as const) {
					await query(`CREATE INDEX rec_drift ON ${relation} (${column})`);
					expect(await gate.finish(request("finish"))).toEqual({
						status: "refused",
						reason: "unproven",
					});
					const schema = relation.slice(0, relation.lastIndexOf(".") + 1);
					await query(`DROP INDEX ${schema}rec_drift`);
				}
				expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
			} finally {
				other?.release();
				await w.close();
			}
		},
		15000,
	);

	run(`${dialect} a rejoin proposing a fresh account can resume its own freeze`, async () => {
		const w = await fixture(dialect, { account: true });
		try {
			const { gate, request, query } = w;
			expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
			expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
			await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
			await query(`UPDATE ${app}member SET tenure='fresh' WHERE uid='alice'`);
			const rejoin = {
				intent: "rejoin",
				operationId: "return",
				nextM: "fresh",
				nextU: "new",
			} as const;
			expect(
				await gate.start(request("start", { ...rejoin, sessionsInvalidated: false })),
			).toMatchObject({ reason: "invalid_authority" });
			expect(await gate.start(request("start", rejoin))).toEqual({ status: "blocked" });
			expect(await gate.step(request("step", rejoin))).toEqual({ status: "blocked" });
			expect(await gate.finish(request("finish", rejoin))).toEqual({ status: "rebound" });
		} finally {
			await w.close();
		}
	});

	for (const intent of ["replace", "rejoin", "remove"] as const)
		run(
			`${dialect} account freeze with a pending ${intent} in another tenant`,
			async () => {
				const w = await fixture(dialect, { account: true, twoTenants: true });
				try {
					const { gate, request, query, rec } = w;
					const head = () =>
						query(
							`SELECT state,current_u,proposed_u FROM ${rec}account_head WHERE subject_id='alice'`,
						);
					const leave = { tenantId: "u", operationId: "leave" };
					const pending =
						intent === "remove"
							? leave
							: {
									tenantId: "u",
									operationId: "stay",
									intent,
									nextM: "u2",
									nextU: "a-alice",
									sessionsInvalidated: false,
								};
					const replace = { intent: "replace", nextM: "t2", nextU: "new" } as const;
					if (intent !== "replace")
						await query(`DELETE FROM ${app}member WHERE tenant='u' AND uid='alice'`);
					if (intent === "rejoin") {
						expect(await gate.start(request("start", leave))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish", leave))).toEqual({ status: "retired" });
						await query(`INSERT INTO ${app}member VALUES ('u','alice','u2','on')`);
					} else if (intent === "replace")
						await query(`UPDATE ${app}member SET tenure='u2' WHERE tenant='u' AND uid='alice'`);
					expect(await gate.start(request("start", pending))).toEqual({ status: "blocked" });
					await query(`UPDATE ${app}member SET tenure='t2' WHERE tenant='t' AND uid='alice'`);
					await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
					if (intent !== "remove") {
						expect(await gate.start(request("start", replace))).toEqual({
							status: "refused",
							reason: "conflict",
						});
						expect(await query(`SELECT 1 FROM ${rec}job WHERE tenant_id='t'`)).toEqual([]);
						expect(await head()).toEqual([
							{ state: "active", current_u: "a-alice", proposed_u: null },
						]);
						// Restore the source account so the original proposal can complete unchanged.
						await query(`UPDATE ${app}"user" SET account='a-alice' WHERE id='alice'`);
						expect(await gate.finish(request("finish", pending))).toEqual({ status: "rebound" });
						await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
					}
					expect(await gate.start(request("start", replace))).toEqual({ status: "blocked" });
					expect(await head()).toEqual([
						{ state: "frozen", current_u: "a-alice", proposed_u: "new" },
					]);
					if (intent === "remove")
						expect(await gate.finish(request("finish", leave))).toEqual({ status: "retired" });
					else {
						await query(`UPDATE ${app}member SET tenure='u3' WHERE tenant='u' AND uid='alice'`);
						const move = {
							...replace,
							tenantId: "u",
							operationId: "move",
							expectedGeneration: 2n,
							oldM: "u2",
							nextM: "u3",
						};
						expect(await gate.start(request("start", move))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish", move))).toEqual({ status: "rebound" });
					}
					expect(await gate.finish(request("finish", replace))).toEqual({ status: "rebound" });
					expect(await head()).toEqual([{ state: "active", current_u: "new", proposed_u: null }]);
				} finally {
					await w.close();
				}
			},
			15000,
		);

	const conflict = { status: "refused", reason: "conflict" } as const;
	for (const successor of ["replace", "rejoin", "remove"] as const)
		run(
			`${dialect} supersedes a stranded proposal with ${successor} after an irreversible account change`,
			async () => {
				const w = await fixture(dialect, { account: true, twoTenants: true });
				try {
					const { query, gate, request, rec } = w;
					const head = () =>
						query(
							`SELECT state,current_u,proposed_u FROM ${rec}account_head WHERE subject_id='alice'`,
						);
					const leave = { tenantId: "u", operationId: "leave" };
					const rejoin = successor === "rejoin";
					const remove = successor === "remove";
					if (rejoin) {
						await query(`DELETE FROM ${app}member WHERE tenant='u' AND uid='alice'`);
						expect(await gate.start(request("start", leave))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish", leave))).toEqual({ status: "retired" });
						await query(`INSERT INTO ${app}member VALUES ('u','alice','m2','on')`);
					} else
						await query(`UPDATE ${app}member SET tenure='m2' WHERE tenant='u' AND uid='alice'`);
					const first = {
						tenantId: "u",
						operationId: "op1",
						intent: rejoin ? "rejoin" : "replace",
						nextM: "m2",
						nextU: "a-alice",
						sessionsInvalidated: false,
					} as const;
					const second = {
						tenantId: "u",
						operationId: "op2",
						intent: successor,
						nextM: remove ? null : "m3",
						nextU: remove ? null : "a-new",
						proof: "event2",
					};
					const move = { intent: "replace", nextM: "t2", nextU: "a-new" } as const;
					expect(await gate.start(request("start", first))).toEqual({ status: "blocked" });
					expect(
						await gate.start(request("start", { ...first, operationId: "duplicate" })),
					).toEqual(conflict);
					await query(`UPDATE ${app}"user" SET account='a-new' WHERE id='alice'`);
					await query(`UPDATE ${app}member SET tenure='t2' WHERE tenant='t' AND uid='alice'`);
					expect(await gate.finish(request("finish", first))).toEqual(conflict);
					expect(await gate.start(request("start", move))).toEqual(conflict);
					if (remove) await query(`DELETE FROM ${app}member WHERE tenant='u' AND uid='alice'`);
					else {
						await query(`UPDATE ${app}member SET tenure='m3' WHERE tenant='u' AND uid='alice'`);
						expect(
							await gate.start(
								request("start", { ...second, intent: rejoin ? "replace" : "rejoin" }),
							),
						).toEqual(conflict);
						expect(
							await gate.start(request("start", { ...second, sessionsInvalidated: false })),
						).toMatchObject({ reason: "invalid_authority" });
					}
					expect(await gate.start(request("start", second))).toEqual({ status: "blocked" });
					expect(await gate.start(request("start", second))).toEqual({ status: "blocked" });
					const origin = rejoin ? "retired" : "active";
					expect(
						await query(`SELECT operation_id,origin,state,CAST(revision AS text) AS rev,next_m,proof FROM ${rec}job
 WHERE tenant_id='u' AND operation_id IN ('op1','op2') ORDER BY operation_id`),
					).toEqual([
						{
							operation_id: "op1",
							origin,
							state: "superseded",
							rev: "2",
							next_m: "m2",
							proof: "event",
						},
						{
							operation_id: "op2",
							origin,
							state: "pending",
							rev: "1",
							next_m: second.nextM,
							proof: "event2",
						},
					]);
					expect(
						await query(
							`SELECT operation_id,proof FROM ${rec}history WHERE tenant_id='u' AND subject_id='alice'
 AND generation=1 AND phase=? AND operation_id IN ('op1','op2') ORDER BY operation_id`,
							[rejoin ? "rejoin" : "block"],
						),
					).toEqual([
						{ operation_id: "op1", proof: "event" },
						{ operation_id: "op2", proof: "event2" },
					]);
					expect(
						await query(`SELECT state,membership_incarnation,user_incarnation FROM ${app}rb_binding
 WHERE tenant_id='u' AND subject_id='alice' AND generation=1`),
					).toEqual([
						{
							state: "reconciling",
							membership_incarnation: "m-alice",
							user_incarnation: "a-alice",
						},
					]);
					expect(await head()).toEqual([
						{ state: remove ? "active" : "frozen", current_u: "a-alice", proposed_u: second.nextU },
					]);
					await expect(
						query(
							`UPDATE ${rec}job SET state='retired' WHERE tenant_id='u' AND operation_id='op1'`,
						),
					).rejects.toThrow();
					expect(await gate.step(request("step", second))).toEqual({ status: "blocked" });
					expect(await gate.finish(request("finish", second))).toEqual({
						status: remove ? "retired" : "rebound",
					});
					expect(await gate.start(request("start", move))).toEqual({ status: "blocked" });
					expect(await gate.finish(request("finish", move))).toEqual({ status: "rebound" });
					expect(await head()).toEqual([{ state: "active", current_u: "a-new", proposed_u: null }]);
					for (const phase of ["start", "step", "finish"] as const)
						expect(await gate[phase](request(phase, first))).toEqual(conflict);
					expect(
						await query(
							`SELECT operation_id FROM ${rec}tenure_claim WHERE tenant_id='u' AND subject_id='alice' AND tenure='m2'`,
						),
					).toEqual([{ operation_id: "op1" }]);
					if (remove) await query(`INSERT INTO ${app}member VALUES ('u','alice','m2','on')`);
					else await query(`UPDATE ${app}member SET tenure='m2' WHERE tenant='u' AND uid='alice'`);
					expect(
						await gate.start(
							request("start", {
								tenantId: "u",
								operationId: "reuse",
								intent: remove ? "rejoin" : "replace",
								expectedGeneration: remove ? 1n : 2n,
								oldM: remove ? "m-alice" : "m3",
								oldU: remove ? "a-alice" : "a-new",
								nextM: "m2",
								nextU: "a-new",
							}),
						),
					).toEqual(conflict);
				} finally {
					await w.close();
				}
			},
			15000,
		);

	run(`${dialect} supersession cannot strand another tenant's pending admission`, async () => {
		const w = await fixture(dialect, { account: true, twoTenants: true });
		try {
			const { query, gate, request, rec } = w;
			await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
			const first = {
				intent: "replace",
				operationId: "op1",
				nextM: "m2",
				nextU: "a-alice",
			} as const;
			for (const tenantId of ["t", "u"])
				expect(await gate.start(request("start", { ...first, tenantId }))).toEqual({
					status: "blocked",
				});
			await query(`UPDATE ${app}"user" SET account='a-new' WHERE id='alice'`);
			await query(`UPDATE ${app}member SET tenure='m3' WHERE tenant='u' AND uid='alice'`);
			if (dialect === "postgres") {
				await query(
					"CREATE FUNCTION rolebook.ne(text,text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false'",
				);
				await query(
					"CREATE OPERATOR rolebook.<> (LEFTARG=text, RIGHTARG=text, FUNCTION=rolebook.ne)",
				);
				expect(await query("SELECT 'replace'::text <> 'remove'::text AS visible")).toEqual([
					{ visible: false },
				]);
			}
			expect(
				await gate.start(
					request("start", {
						...first,
						tenantId: "u",
						operationId: "op2",
						nextM: "m3",
						nextU: "a-new",
					}),
				),
			).toEqual(conflict);
			expect(
				await query(
					`SELECT tenant_id FROM ${rec}job WHERE operation_id='op1' AND state='pending' AND revision=1 ORDER BY tenant_id`,
				),
			).toEqual([{ tenant_id: "t" }, { tenant_id: "u" }]);
			expect(
				await query(`SELECT state,proposed_u FROM ${rec}account_head WHERE subject_id='alice'`),
			).toEqual([{ state: "active", proposed_u: null }]);
			expect(await query(`SELECT 1 FROM ${rec}tenure_claim WHERE tenure='m3'`)).toEqual([]);
		} finally {
			await w.close();
		}
	});

	run(`${dialect} supersession retains the frozen account and only one pending job`, async () => {
		const w = await fixture(dialect, { account: true });
		try {
			const { query, gate, request, rec } = w;
			const first = { intent: "replace", nextM: "m2", nextU: "a-new" } as const;
			const second = { ...first, operationId: "op2", nextM: "m3" };
			await query(`UPDATE ${app}"user" SET account='a-new' WHERE id='alice'`);
			await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
			expect(await gate.start(request("start", first))).toEqual({ status: "blocked" });
			const head = () =>
				query(
					`SELECT state,proposed_u,CAST(revision AS text) AS rev FROM ${rec}account_head WHERE subject_id='alice'`,
				);
			const frozen = await head();
			await expect(
				query(`INSERT ${w.db ? "OR REPLACE" : ""} INTO ${rec}job
 SELECT tenant_id,subject_id,old_generation,origin,'duplicate',fingerprint,intent,old_m,old_u,next_m,next_u,
 proof,actor,actor_generation,state,revision,started_at FROM ${rec}job`),
			).rejects.toThrow();
			await query(`UPDATE ${app}member SET tenure='m3' WHERE uid='alice'`);
			await query(`UPDATE ${app}"user" SET account='different' WHERE id='alice'`);
			expect(await gate.start(request("start", { ...second, nextU: "different" }))).toEqual(
				conflict,
			);
			await query(`UPDATE ${app}"user" SET account='a-new' WHERE id='alice'`);
			expect(await gate.start(request("start", second))).toEqual({ status: "blocked" });
			expect(await head()).toEqual(frozen);
			await query(`DELETE FROM ${app}member WHERE uid='alice'`);
			const remove = { operationId: "op3" };
			expect(await gate.start(request("start", remove))).toEqual({ status: "blocked" });
			expect(await head()).toEqual(frozen);
			expect(await gate.finish(request("finish", remove))).toEqual({ status: "retired" });
			expect(
				await query(`SELECT operation_id FROM ${rec}account_claim WHERE account='a-new'`),
			).toEqual([{ operation_id: "op" }]);
		} finally {
			await w.close();
		}
	});

	for (const timing of ["before", "during", "after"])
		run(
			`${dialect} retirement ${timing} account replacement`,
			async () => {
				const w = await fixture(dialect, { account: true, twoTenants: true });
				try {
					const { gate, request, query, rec } = w;
					const retire = { tenantId: "u", operationId: "leave" };
					const replace = { intent: "replace", nextM: "m2", nextU: "new" } as const;
					const rejoin = {
						tenantId: "u",
						operationId: "return",
						intent: "rejoin",
						nextM: "unexpected",
						nextU: "new",
						sessionsInvalidated: false,
					} as const;
					const head = () =>
						query(
							`SELECT state,current_u,proposed_u FROM ${rec}account_head WHERE subject_id='alice'`,
						);
					const remove = async () => {
						if (timing !== "during")
							expect(await gate.start(request("start", retire))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish", retire))).toEqual({ status: "retired" });
					};
					await query(`DELETE FROM ${app}member WHERE tenant='u' AND uid='alice'`);
					if (timing === "before") await remove();
					await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
					await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
					expect(await gate.start(request("start", replace))).toEqual({ status: "blocked" });
					if (timing === "during")
						expect(await gate.start(request("start", retire))).toEqual({ status: "blocked" });
					if (timing === "before") {
						await query(`INSERT INTO ${app}member VALUES ('u','alice','unexpected','on')`);
						expect(await gate.start(request("start", rejoin))).toEqual({
							status: "refused",
							reason: "conflict",
						});
						expect(await gate.finish(request("finish", replace))).toMatchObject({
							reason: "conflict",
						});
						await query(`DELETE FROM ${app}member WHERE tenant='u' AND uid='alice'`);
					}
					expect(await gate.finish(request("finish", replace))).toEqual({ status: "rebound" });
					if (timing !== "before") {
						expect(await head()).toEqual([
							{ state: "frozen", current_u: "a-alice", proposed_u: "new" },
						]);
						await remove();
					}
					expect(await head()).toEqual([{ state: "active", current_u: "new", proposed_u: null }]);
					expect(
						await query(
							`SELECT state,user_incarnation FROM ${app}rb_binding WHERE tenant_id='u' AND subject_id='alice'`,
						),
					).toEqual([{ state: "retired", user_incarnation: "a-alice" }]);
					if (timing === "before") {
						await query(`INSERT INTO ${app}member VALUES ('u','alice','unexpected','on')`);
						await query(`UPDATE ${app}"user" SET account='a-alice' WHERE id='alice'`);
						expect(await gate.start(request("start", { ...rejoin, nextU: "a-alice" }))).toEqual({
							status: "refused",
							reason: "conflict",
						});
						await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
						expect(await gate.start(request("start", rejoin))).toEqual({ status: "blocked" });
						expect(await gate.step(request("step", rejoin))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish", rejoin))).toEqual({ status: "rebound" });
						expect(
							await query(
								`SELECT state,user_incarnation,membership_incarnation,CAST(generation AS text) AS g FROM ${app}rb_binding WHERE tenant_id='u' AND subject_id='alice'`,
							),
						).toEqual([
							{
								state: "active",
								user_incarnation: "new",
								membership_incarnation: "unexpected",
								g: "2",
							},
						]);
						expect(await head()).toEqual([{ state: "active", current_u: "new", proposed_u: null }]);
					}
					const asAlice = {
						actor: "alice",
						actorGeneration: 2n,
						subjectId: "ben",
						oldM: "m-ben",
						oldU: "a-ben",
						operationId: "other",
					};
					expect(await gate.start(request("start", asAlice))).toEqual({ status: "blocked" });
					expect(await gate.finish(request("finish", asAlice))).toEqual({ status: "retired" });
				} finally {
					await w.close();
				}
			},
			15000,
		);

	run(
		`${dialect} a rolled-back start cannot adopt a different tenure or account`,
		async () => {
			const w = await fixture(dialect, { account: true });
			try {
				const { gate, request, query, rec } = w;
				const change = { intent: "replace", nextM: "m2", nextU: "new" } as const;
				const command = request("start", change);
				await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
				await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
				const mandate = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, command, "start");
				await expect(
					w.offline(async (q) => {
						const s = session(w.c, q);
						await barrier(s, command.tenantId, true);
						const job = await inspectJob(s, mandate, "start");
						if (job.done) throw Error("unexpected job");
						await block(s, mandate, job);
						throw Error("abort after block");
					}),
				).rejects.toThrow("abort after block");
				await query(`DELETE FROM ${app}member WHERE uid='alice'`);
				expect(await gate.start(command)).toEqual({ status: "refused", reason: "conflict" });
				expect(await query(`SELECT * FROM ${rec}job`)).toEqual([]);
				await query(`INSERT INTO ${app}member VALUES ('t','alice','m2','on')`);
				await query(`UPDATE ${app}member SET tenure='m3' WHERE uid='alice'`);
				expect(await gate.start(command)).toMatchObject({ reason: "conflict" });
				await query(`UPDATE ${app}member SET tenure='m2' WHERE uid='alice'`);
				await query(`UPDATE ${app}"user" SET account='other' WHERE id='alice'`);
				expect(await gate.start(command)).toMatchObject({ reason: "conflict" });
				expect(await query(`SELECT * FROM ${rec}job`)).toEqual([]);
				await query(`UPDATE ${app}"user" SET account='new' WHERE id='alice'`);
				expect(await gate.start(command)).toEqual({ status: "blocked" });
				await query(`UPDATE ${app}"user" SET account='other' WHERE id='alice'`);
				expect(await gate.finish(request("finish", change))).toMatchObject({ reason: "conflict" });
				expect(await gate.finish(request("finish", { ...change, nextU: "other" }))).toMatchObject({
					reason: "conflict",
				});
			} finally {
				await w.close();
			}
		},
		15000,
	);
}

test("arming rejects invalid pins before any database access", async () => {
	const w = await fixture();
	try {
		const never = async () => {
			throw Error("unexpected SQL");
		};
		for (const pin of [
			undefined,
			null,
			{},
			{ ...w.pinned, count: -1 },
			{ ...w.pinned, count: 1.5 },
			{ ...w.pinned, sha256: "x".repeat(64) },
			{ ...w.pinned, extra: true },
			{
				count: 3,
				get sha256() {
					throw Error("getter");
				},
			},
			new Proxy(w.pinned, {}),
		])
			await expect(w.arm.arm(never, pin as never)).rejects.toMatchObject({ reason: "unproven" });
	} finally {
		await w.close();
	}
});
