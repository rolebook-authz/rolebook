/**
 * Mandate requests on a real store. The PostgreSQL and SQLite suites run the SAME scenarios over
 * their own persistence. Each suite adds only the races and the lock behavior of its own database.
 */
import { expect, test } from "bun:test";
import { AgentRunBindingConflictError, type AgentRunRef } from "@rolebook/sharing/agent-runs";
import {
	createMandateRequests,
	type MandateRequestsOptions,
	type MandateRequestStore,
	type ProposedMandate,
} from "@rolebook/sharing/mandate-requests";
import {
	agent,
	alice,
	AUDIENCE,
	bob,
	control,
	owner,
	state,
	STOPPED,
	type AgentRunFixture,
	type AgentRunStorage,
} from "./agent-run-scenarios.js";

export const REFUSED = { ok: false, code: "REFUSED" } as const;
export const CONFLICT = { ok: false, code: "CONFLICT" } as const;
export const REJECTED = { ok: true, decision: "reject", code: "APPLIED" } as const;
const CATALOG = {
	operations: [
		{
			profile: "managed.update",
			permission: "document:edit",
			fields: { resourceWide: false, exact: ["title"] },
		},
	],
	anchors: ["self"],
	maxRunTtlMs: 600_000,
} as const;

/** How far each suite's connections report the database clock ahead. Reset it after each test. */
export const databaseClock = { ahead: 0 };
/** Applies `databaseClock` to the answer of the one statement that reads the clock. */
export function readDatabaseClock<Row>(sql: string, rows: readonly Row[]): readonly Row[] {
	if (databaseClock.ahead === 0 || !sql.endsWith("AS now_ms")) return rows;
	return rows.map((row) => ({
		...row,
		now_ms: Number((row as { readonly now_ms: unknown }).now_ms) + databaseClock.ahead,
	}));
}

/** Parts of `AgentRunStorage` that no mandate request scenario reaches. */
export const UNUSED_STORAGE = {
	statements: { count: 0 },
	commitOutcomeUnknown: "unused",
	loseCommitAfter: unused,
	copyGrant: unused,
	lookupReceipt: unused,
	resolveOverHttp: unused,
	recordBinding: unused,
} satisfies Partial<AgentRunStorage<never, never>>;
function unused(): never {
	throw new Error("Not part of these scenarios");
}

export function createMandateRequestFixture<Tx, Receipt extends { readonly receiptId: string }>(
	runs: AgentRunFixture<Tx, Receipt>,
	store: MandateRequestStore<Tx>,
	table: string,
) {
	const { errors, document, start, writes } = runs;
	const { query } = runs.storage;
	const makeRequests = (over: Partial<MandateRequestsOptions<Tx, Receipt>> = {}) =>
		createMandateRequests<Tx, Receipt>({
			authority: writes().agentRunAuthority(),
			store,
			catalog: CATALOG,
			requestTtlMs: 120_000,
			maxPendingPerRun: 5,
			onInternalError: (error) => errors.push(error),
			...over,
		});
	type Doc = Awaited<ReturnType<typeof document>>;
	const proposal = (id: string, over: Partial<ProposedMandate> = {}): ProposedMandate => ({
		anchor: { resource: { type: "document", id }, appliesTo: "self" },
		operations: CATALOG.operations,
		expiresAt: Date.now() + 200_000,
		...over,
	});
	/** A run that may only read its document. */
	const readOnly = async (doc: Doc) => {
		const [check] = doc.mandate().operations;
		if (!check) throw new Error("Missing operation");
		return { ...(await start(doc, { operations: [check] })), agent };
	};
	const stopRun = ({ tenantId, audience, runId, restoreEpoch }: AgentRunRef) =>
		runs.runs.stop(owner, { tenantId, audience, runId, restoreEpoch });
	/** A read-only run on a document, and its pending request to edit the title. */
	const filed = async (requests = makeRequests()) => {
		const doc = await document();
		const origin = await readOnly(doc);
		const ack = await requests.submit(origin, proposal(doc.id), "edit-title");
		if (!ack.ok) throw new Error(`${ack.code}: ${errors.join()}`);
		return { doc, origin, requestId: ack.requestId, ack };
	};
	const stored = async (requestId: string) => {
		const [row] = await query(`SELECT * FROM ${table} WHERE request_id=?`, [requestId]);
		if (!row) throw new Error("Missing request row");
		return row;
	};
	const bindRun = async (ref: AgentRunRef) => {
		const bound = await runs.runs.bind({ ...ref, agent });
		if (!bound.ok) throw new Error(bound.code);
		return bound.run;
	};
	return { table, runs, makeRequests, proposal, readOnly, stopRun, filed, stored, bindRun };
}
export type MandateRequestFixture<Tx, Receipt extends { readonly receiptId: string }> = ReturnType<
	typeof createMandateRequestFixture<Tx, Receipt>
>;

/** One issued mandate next to the origin run: `counts()` of the document. */
export const issued = (over: Parameters<typeof state>[0] = {}) =>
	state({ grants: 2, issues: 2, ...over });

export function mandateRequestScenarios<Tx, Receipt extends { readonly receiptId: string }>(
	fixture: MandateRequestFixture<Tx, Receipt>,
	suite: {
		/** Runs `work` while the database accepts rows its CHECK constraints refuse. */
		withoutChecks(work: () => Promise<unknown>): Promise<void>;
		/** What the store then reports. */
		readonly refusal: string;
		/** An instant as `identity_projection.expires_at` stores it. */
		instant(at: number): string | number;
	},
) {
	const { withoutChecks } = suite;
	const { table, runs, makeRequests, proposal, readOnly, stopRun, filed, stored, bindRun } =
		fixture;
	const { errors, document, addMember, setEligible } = runs;
	const { query, queryIn, tables } = runs.storage;

	test("a refused edit leads to a request, an approval and a new run that commits it", async () => {
		const requests = makeRequests();
		const doc = await document();
		const origin = await readOnly(doc);
		const original = await bindRun(origin);
		const refused = await original.update("turn-1", doc.update());
		if (refused.ok) throw new Error("The read-only run edited its document");
		expect(refused.code).toBe("REFUSED");
		expect(
			requests.nextAction(origin, {
				code: refused.code,
				profile: "managed.update",
				permission: "document:edit",
				fields: ["title"],
				attempt: 1,
			}),
		).toBe("request_mandate");

		const wanted = proposal(doc.id);
		const ack = await requests.submit(origin, wanted, "edit-title");
		if (!ack.ok) throw new Error(ack.code);
		expect(await requests.submit(origin, wanted, "edit-title")).toEqual({
			...ack,
			code: "ALREADY_APPLIED",
		});
		expect(
			await requests.submit(origin, { ...wanted, expiresAt: wanted.expiresAt - 1 }, "edit-title"),
		).toEqual(CONFLICT);

		const { requestId } = ack;
		const listed = await requests.list(owner, { limit: 100 });
		if (!listed.ok) throw new Error(listed.code);
		const entry = listed.requests.find((item) => item.requestId === requestId);
		expect(entry).toMatchObject({ agent, originRunId: origin.runId, expiresAt: ack.expiresAt });
		expect(JSON.stringify(listed)).not.toContain(doc.id);
		expect(await requests.review(owner, requestId)).toEqual({
			ok: true,
			request: {
				...(entry as NonNullable<typeof entry>),
				mandate: {
					agent,
					anchor: { resource: doc.resource, incarnationId: doc.incarnationId, appliesTo: "self" },
					operations: CATALOG.operations,
					expiresAt: wanted.expiresAt,
				},
			},
		});
		expect(await doc.counts()).toEqual(state());

		const decided = await requests.decide(owner, requestId, "issue");
		if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
		expect(decided).toMatchObject({ code: "APPLIED", agent });
		expect(decided.run.runId).not.toBe(origin.runId);
		expect(await requests.decide(owner, requestId, "issue")).toEqual({
			...decided,
			code: "ALREADY_APPLIED",
		});
		expect(await requests.decide(owner, requestId, "reject")).toEqual(CONFLICT);
		expect(await stored(requestId)).toMatchObject({
			state: "issued",
			grant_id: decided.run.runId,
		});
		// The origin run did not widen, and the new one holds only what was asked for.
		expect(await original.update("turn-2", doc.update())).toMatchObject(REFUSED);
		const approved = await bindRun(decided.run);
		expect(await approved.check({ resource: doc.resource, permission: "document:read" })).toEqual({
			allowed: false,
			code: "REFUSED",
		});
		expect(await approved.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
		expect(await doc.counts()).toEqual(
			issued({ outcomes: 1, receipts: 1, decisions: 2, version: "2", title: "edit 1" }),
		);
		expect(errors).toEqual([]);
	}, 60_000);

	test("the agent and the owner get one answer for every target they may not know about", async () => {
		const requests = makeRequests({ maxPendingPerRun: 10 });
		const doc = await document();
		const origin = await readOnly(doc);
		const [denied, inaccessible, foreign] = [
			await document(),
			await document(),
			await document({ tenantId: "tenant-2" }),
		];
		await addMember(denied, alice, "blocked");
		await query(`UPDATE ${tables.owner} SET subject_id=? WHERE resource_id=?`, [
			bob.id,
			inaccessible.id,
		]);
		const shapes = new Set<string>();
		for (const id of [doc.id, "missing", denied.id, inaccessible.id, foreign.id]) {
			const ack = await requests.submit(origin, proposal(id), `ask-${id}`);
			if (!ack.ok) throw new Error(`${id}: ${ack.code}`);
			const { requestId, expiresAt, ...rest } = ack;
			expect(requestId).toHaveLength(36);
			expect(expiresAt).toBeGreaterThan(Date.now());
			shapes.add(JSON.stringify(rest));
			if (id === doc.id) continue;
			expect(await requests.review(owner, requestId)).toEqual(REFUSED);
			expect(await requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
			expect(await stored(requestId)).toMatchObject({ state: "pending", grant_id: null });
		}
		expect([...shapes]).toEqual(['{"ok":true,"code":"APPLIED"}']);
		expect(await doc.counts()).toMatchObject({ grants: 1, issues: 1 });
		expect(errors).toEqual([]);
	}, 60_000);

	test("a copied request ID gives another user, run or tenant nothing", async () => {
		const requests = makeRequests();
		const { doc, origin, requestId } = await filed(requests);
		const elsewhere = { tenantId: "tenant-2", actor: alice };
		for (const id of [requestId, crypto.randomUUID()]) {
			for (const other of [{ ...owner, actor: bob }, elsewhere]) {
				expect(await requests.review(other, id)).toEqual(REFUSED);
				for (const decision of ["issue", "reject"] as const)
					expect(await requests.decide(other, id, decision)).toEqual(REFUSED);
			}
			const second = { ...(await runs.start(doc, { idempotencyKey: id })), agent };
			expect(await requests.cancel(second, id)).toEqual(REFUSED);
			expect(await requests.cancel({ ...origin, tenantId: "tenant-2" }, id)).toEqual(REFUSED);
		}
		for (const other of [{ ...owner, actor: bob }, elsewhere])
			expect(await requests.list(other)).toEqual({ ok: true, requests: [] });
		expect(await stored(requestId)).toMatchObject({ state: "pending" });
		// The same request ID stored in the other tenant is a different request.
		const [row] = await query(`SELECT * FROM ${table} WHERE request_id=?`, [requestId]);
		const copy = { ...row, tenant_id: "tenant-2" } as Record<string, string | number>;
		const names = Object.keys(copy).filter((name) => copy[name] !== null);
		await query(
			`INSERT INTO ${table} (${names.join()}) VALUES (${names.map(() => "?").join()})`,
			names.map((name) => copy[name] as string | number),
		);
		expect(await requests.decide(elsewhere, requestId, "reject")).toEqual(REJECTED);
		expect(await requests.decide(owner, requestId, "issue")).toMatchObject({ code: "APPLIED" });
		expect(errors).toEqual([]);
	}, 60_000);

	test("an approval gives no lasting access: every edit is checked again", async () => {
		for (const lose of [
			(doc: Awaited<ReturnType<typeof document>>) =>
				query(`UPDATE ${tables.owner} SET subject_id=? WHERE resource_id=?`, [bob.id, doc.id]),
			(doc: Awaited<ReturnType<typeof document>>) => addMember(doc, agent, "blocked"),
			(doc: Awaited<ReturnType<typeof document>>) => addMember(doc, alice, "blocked"),
		]) {
			const requests = makeRequests();
			const { doc, requestId } = await filed(requests);
			const decided = await requests.decide(owner, requestId, "issue");
			if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
			const run = await bindRun(decided.run);
			await lose(doc);
			expect(await run.update("turn-1", doc.update())).toMatchObject(REFUSED);
			expect(await doc.counts()).toEqual(issued());
		}
		expect(errors).toEqual([]);
	}, 60_000);

	test("the owner is checked when they decide, not when the agent asked", async () => {
		const requests = makeRequests();
		const { doc, requestId } = await filed(requests);
		const refusedNow = async () => {
			expect(await requests.review(owner, requestId)).toEqual(REFUSED);
			expect(await requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
			expect(await stored(requestId)).toMatchObject({ state: "pending", grant_id: null });
			expect(await doc.counts()).toEqual(state());
		};
		const ownedBy = (id: string) =>
			query(`UPDATE ${tables.owner} SET subject_id=? WHERE resource_id=?`, [id, doc.id]);
		await ownedBy(bob.id);
		await refusedNow();
		await ownedBy(alice.id);
		for (const subject of [alice, agent]) {
			await setEligible(subject, false);
			try {
				expect(await requests.decide(owner, requestId, "issue")).toEqual(REFUSED);
				expect(await doc.counts()).toEqual(state());
			} finally {
				await setEligible(subject, true);
			}
		}
		await addMember(doc, alice, "blocked");
		await refusedNow();
		await query(`DELETE FROM ${tables.member} WHERE resource_id=?`, [doc.id]);
		expect(await requests.decide(owner, requestId, "issue")).toMatchObject({ code: "APPLIED" });
		expect(errors).toEqual([]);
	}, 60_000);

	test("a rejected, cancelled or lapsed request and a stopped origin run issue nothing", async () => {
		const requests = makeRequests();
		const rejected = await filed(requests);
		expect(await requests.decide(owner, rejected.requestId, "reject")).toEqual(REJECTED);
		expect(await requests.decide(owner, rejected.requestId, "reject")).toEqual({
			...REJECTED,
			code: "ALREADY_APPLIED",
		});
		expect(await requests.cancel(rejected.origin, rejected.requestId)).toEqual(REFUSED);
		const cancelled = await filed(requests);
		expect(await requests.cancel(cancelled.origin, cancelled.requestId)).toEqual(STOPPED);
		expect(await requests.decide(owner, cancelled.requestId, "reject")).toEqual(CONFLICT);
		const lapsed = await filed(makeRequests({ requestTtlMs: 1 }));
		await Bun.sleep(20);
		expect(await requests.decide(owner, lapsed.requestId, "reject")).toEqual(CONFLICT);
		const stopped = await filed(requests);
		expect(await stopRun(stopped.origin)).toEqual(STOPPED);
		for (const [{ doc, requestId }, answer] of [
			[rejected, CONFLICT],
			[cancelled, CONFLICT],
			[lapsed, CONFLICT],
			[stopped, REFUSED],
		] as const) {
			expect(await requests.review(owner, requestId)).toEqual(answer);
			expect(await requests.decide(owner, requestId, "issue")).toEqual(answer);
			expect(await stored(requestId)).toMatchObject({ grant_id: null });
			expect(await doc.counts()).toMatchObject({ document: { version: "1", title: "before" } });
		}
		expect(await stopped.doc.counts()).toEqual(state());
		expect(errors).toEqual([]);
	}, 60_000);

	test("a failed binding rolls back the binding, the grant and the decision together", async () => {
		const jobId = crypto.randomUUID();
		const failing = (error: Error) =>
			makeRequests({
				async recordBinding(tx, binding) {
					await queryIn(
						tx,
						"INSERT INTO agent_job(tenant_id,job_id,owner_type,owner_id,mandate) VALUES (?,?,?,?,?)",
						[
							binding.owner.tenantId,
							jobId,
							binding.owner.actor.type,
							binding.owner.actor.id,
							binding.run.runId,
						],
					);
					throw error;
				},
			});
		const { doc, requestId } = await filed();
		for (const [error, code] of [
			[new AgentRunBindingConflictError(), "CONFLICT"],
			[new Error("binding failed"), "UNAVAILABLE"],
		] as const) {
			expect(await failing(error).decide(owner, requestId, "issue")).toEqual({ ok: false, code });
			expect(await query("SELECT job_id FROM agent_job WHERE job_id=?", [jobId])).toEqual([]);
			expect(await stored(requestId)).toMatchObject({ state: "pending", decided_at: null });
			expect(await doc.counts()).toEqual(state());
		}
		expect(errors.splice(0)).toMatchObject([{ message: "binding failed" }]);
		expect(await makeRequests().decide(owner, requestId, "issue")).toMatchObject({
			code: "APPLIED",
		});
	}, 60_000);

	test("time that runs out while the application records the run issues nothing", async () => {
		const expiry = (at: number | null) =>
			at === null
				? query(
						"UPDATE identity_projection SET expires_at=NULL WHERE tenant_id='tenant' AND id='alice'",
					)
				: query(
						"UPDATE identity_projection SET expires_at=? WHERE tenant_id='tenant' AND id='alice'",
						[suite.instant(at)],
					);
		const minute = 60_000;
		for (const [limit, answer] of [
			["the request", CONFLICT],
			["the origin run", REFUSED],
			["the owner's identity", REFUSED],
		] as const) {
			const doc = await document();
			const [check] = doc.mandate().operations;
			if (!check) throw new Error("Missing operation");
			const origin = await runs.start(doc, {
				operations: [check],
				expiresAt: Date.now() + (limit === "the origin run" ? minute : 5 * minute),
			});
			const jobId = crypto.randomUUID();
			let recorded = 0;
			const requests = makeRequests({
				requestTtlMs: limit === "the request" ? minute : 3 * minute,
				async recordBinding(tx, binding) {
					recorded += 1;
					await queryIn(
						tx,
						"INSERT INTO agent_job(tenant_id,job_id,owner_type,owner_id,mandate) VALUES (?,?,?,?,?)",
						["tenant", jobId, "user", binding.owner.actor.id, binding.run.runId],
					);
					databaseClock.ahead = minute;
				},
			});
			const ack = await requests.submit({ ...origin, agent }, proposal(doc.id), "edit-title");
			if (!ack.ok) throw new Error(`${ack.code}: ${errors.join()}`);
			try {
				if (limit === "the owner's identity") await expiry(Date.now() + minute);
				expect([limit, await requests.decide(owner, ack.requestId, "issue")]).toEqual([
					limit,
					answer,
				]);
			} finally {
				databaseClock.ahead = 0;
				await expiry(null);
			}
			expect([limit, recorded]).toEqual([limit, 1]);
			expect(await query("SELECT job_id FROM agent_job WHERE job_id=?", [jobId])).toEqual([]);
			expect(await stored(ack.requestId)).toMatchObject({ state: "pending", grant_id: null });
			expect(await doc.counts()).toEqual(state());
		}
		expect(errors).toEqual([]);
	}, 60_000);

	test("a stored state this version does not know issues nothing", async () => {
		const requests = makeRequests();
		const { doc, origin, requestId } = await filed(requests);
		await withoutChecks(async () => {
			for (const [change, value] of [
				["state=?", "superseded"],
				["state=?", "PENDING"],
				["state='pending',grant_id=?", origin.runId],
				["grant_id=NULL,proposal=?", "{}"],
			] as const) {
				await query(`UPDATE ${table} SET ${change} WHERE request_id=?`, [value, requestId]);
				const unavailable = { ok: false, code: "UNAVAILABLE" } as const;
				expect(await requests.review(owner, requestId)).toEqual(unavailable);
				for (const decision of ["issue", "reject"] as const)
					expect(await requests.decide(owner, requestId, decision)).toEqual(unavailable);
				expect(await requests.cancel(origin, requestId)).toEqual(unavailable);
			}
			await query(`DELETE FROM ${table} WHERE request_id=?`, [requestId]);
		});
		expect(await doc.counts()).toEqual(state());
		expect(new Set(errors.splice(0).map(String))).toEqual(new Set([suite.refusal]));
	}, 60_000);

	test("a restore epoch that moved on stops every operation", async () => {
		const requests = makeRequests();
		const { doc, origin, requestId } = await filed(requests);
		control.epoch = { name: "epoch-2", sequence: "2" };
		try {
			const unavailable = { ok: false, code: "UNAVAILABLE" } as const;
			expect(await requests.submit(origin, proposal(doc.id), "again")).toEqual(unavailable);
			expect(await requests.list(owner)).toEqual(unavailable);
			expect(await requests.review(owner, requestId)).toEqual(unavailable);
			expect(await requests.decide(owner, requestId, "issue")).toEqual(unavailable);
			expect(await requests.cancel(origin, requestId)).toEqual(unavailable);
		} finally {
			control.epoch = { name: "epoch-1", sequence: "1" };
		}
		errors.length = 0;
		expect(await stored(requestId)).toMatchObject({ state: "pending" });
		expect(await doc.counts()).toEqual(state());
		expect(AUDIENCE).toBe(origin.audience);
	}, 60_000);
}
