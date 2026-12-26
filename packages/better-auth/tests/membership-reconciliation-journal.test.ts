import { afterAll, expect, test } from "bun:test";
import { mutationTransactionPort } from "@rolebook/sharing/internal/transaction-runtime";
import { authenticate } from "../src/membership-reconciliation-intent.js";
import { discover } from "../src/membership-reconciliation-inventory.js";
import {
	createActionJournal,
	type ActionJournal,
	type JournalEntry,
	type JournalStatement,
} from "../src/membership-reconciliation-journal.js";
import { session } from "../src/membership-reconciliation-layout.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, SETUP_CAPS } from "./pg-setup.js";

afterAll(dropScratchTemplates, 60_000);

type Facts = Readonly<{
	fingerprint: string;
	revision: string;
	eventId: string | null;
	incarnation: string;
	invitationId: string | null;
}>;

const native = (w: Fixture, sql: string) => {
	let i = 0;
	return w.pool ? sql.replaceAll("?", () => `$${++i}`) : sql;
};

async function facts(w: Fixture, run: JournalStatement, key: string): Promise<Facts> {
	const [receipt] = await run(
		native(
			w,
			"SELECT idempotency_fingerprint AS f,CAST(resulting_sharing_revision AS text) AS rev FROM rb_item_rolebook_idempotency WHERE tenant_id=? AND idempotency_key=?",
		),
		["t", key],
	);
	const [event] = await run(
		native(
			w,
			"SELECT event_id,invitation_id FROM rb_item_rolebook_audit WHERE tenant_id=? AND idempotency_key=?",
		),
		["t", key],
	);
	const [owner] = await run(
		native(
			w,
			"SELECT incarnation_id FROM rb_item_rolebook_audit WHERE tenant_id=? AND resource_id=? LIMIT 1",
		),
		["t", "r"],
	);
	return {
		fingerprint: String(receipt?.f),
		revision: String(receipt?.rev),
		eventId: event ? String(event.event_id) : null,
		incarnation: String(owner?.incarnation_id),
		invitationId: event?.invitation_id ? String(event.invitation_id) : null,
	};
}

function entry(
	f: Facts,
	o: Partial<JournalEntry> & Pick<JournalEntry, "kind" | "nativeKey" | "actor" | "subject">,
): JournalEntry {
	const result = BigInt(f.revision);
	return {
		tenantId: "t",
		family: "item",
		resourceId: "r",
		namespace: "mutation",
		nativeFingerprint: f.fingerprint,
		incarnation: f.incarnation,
		version: "v1",
		expectedRevision: String(f.eventId === null ? result : result - 1n),
		resultRevision: f.revision,
		eventId: f.eventId,
		actorGeneration: 1n,
		subjectGeneration: 1n,
		target: o.subject,
		participants: [
			{ role: "actor", subject: o.actor, generation: 1n },
			{ role: "subject", subject: o.subject, generation: 1n },
		],
		...o,
	};
}

/** One native mutation with the journal completing inside its own transaction. */
async function journaled(
	w: Fixture,
	actor: string,
	command: Record<string, unknown>,
	complete: (run: JournalStatement, facts: Facts) => Promise<void>,
) {
	const tenant = w.sharing.forTenant({ tenantId: "t", actor: { type: "user", id: actor } });
	const port = mutationTransactionPort(tenant);
	if (!port) throw Error();
	return port.execute(
		{ resource: { type: "item", id: "r" }, ...command } as never,
		{
			deadline: { remainingMs: () => 10000 },
			async enter() {},
			async beforeCommit(tx: { query: JournalStatement }, _revision: string) {
				const run: JournalStatement = async (sql, values) =>
					(await (tx.query(sql, values) as unknown as Promise<{ rows: [] }>)).rows;
				await complete(run, await facts(w, run, String(command.idempotencyKey)));
			},
		} as never,
	);
}

/** A lifecycle effect and its journal entry in the adapter's one lifecycle transaction. */
async function lifecycle(
	w: Fixture,
	journal: ActionJournal,
	operation: "delete" | "move",
	expected: string,
	version = "v1",
) {
	const adapter = w.adapters.get("item");
	if (!adapter) throw Error();
	const items = w.pool ? "res.items" : "items";
	const key = `life-${operation}`;
	const input = {
		resourceId: "r",
		actor: { type: "user", id: "boss" } as const,
		requiredEligibleSubjects: [],
		idempotencyKey: key,
		idempotencyFingerprint: `fp-${operation}`,
		occurredAt: new Date(),
		expectedResourceVersion: version,
		expectedSharingRevision: expected,
	};
	const where = `WHERE tenant_id='t' AND id='r' AND version='${version}' RETURNING 1`;
	return adapter.withLifecycleTransaction(async (tx) => {
		const run: JournalStatement = async (sql, values) => (await tx.query(sql, values)).rows;
		const [owner] = await run(
			native(
				w,
				"SELECT incarnation_id FROM rb_item_rolebook_audit WHERE tenant_id=? AND resource_id=? LIMIT 1",
			),
			["t", "r"],
		);
		const applied =
			operation === "delete"
				? await adapter.resourceDeletedInTransaction(tx as never, {
						...input,
						tenantId: "t",
						async deleteResource() {
							const deleted = await tx.query(`DELETE FROM ${items} ${where}`, []);
							return deleted.rows.length === 1 ? "applied" : "conflict";
						},
					})
				: await adapter.resourceMovedInTransaction(tx as never, {
						...input,
						fromTenantId: "t",
						toTenantId: "t",
						resultingResourceVersion: "v2",
						async moveResource() {
							const moved = await tx.query(`UPDATE ${items} SET version='v2' ${where}`, []);
							return moved.rows.length === 1 ? "applied" : "conflict";
						},
					});
		expect(applied).toBe("applied");
		const [event] = await run(
			native(
				w,
				"SELECT event_id FROM rb_item_rolebook_audit WHERE tenant_id=? AND idempotency_key=?",
			),
			["t", key],
		);
		await journal.complete(run, {
			tenantId: "t",
			family: "item",
			resourceId: "r",
			namespace: `lifecycle:${operation}`,
			kind: operation,
			nativeKey: key,
			nativeFingerprint: `fp-${operation}`,
			incarnation: String(owner?.incarnation_id),
			version,
			expectedRevision: expected,
			resultRevision: operation === "delete" ? expected : String(BigInt(expected) + 1n),
			eventId: String(event?.event_id),
			actor: "boss",
			actorGeneration: 1n,
			subject: "boss",
			subjectGeneration: 1n,
			target: "r",
			participants: [{ role: "actor", subject: "boss", generation: 1n }],
		});
		return applied;
	});
}

async function provable(w: Fixture, subjects = ["alice", "ben"]) {
	for (const subjectId of subjects) {
		const request = w.request("step", { subjectId, oldM: `m-${subjectId}` });
		const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, request, "step");
		const outcome = await discover(session(w.c, w.raw), m).then(
			() => "proved",
			(error: { reason?: string }) => error.reason,
		);
		expect([subjectId, outcome]).not.toEqual([subjectId, "unproven"]);
	}
}

/** A complete call in an explicit transaction that a refusal rolls back. */
async function inTransaction(w: Fixture, work: (run: JournalStatement) => Promise<void>) {
	return w
		.offline(async (q) => {
			await work(async (sql, values) => q(sql, values));
		})
		.then(
			() => "ok",
			(error: { reason?: string }) => error.reason ?? String(error),
		);
}

for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);

	run(
		`${dialect} J1/J2: every journaled kind completes and keeps every participant provable`,
		async () => {
			const w = await fixture(dialect, { allowLeave: true });
			try {
				const journal = createActionJournal(w.c, w.seal);
				await w.initialize();
				await provable(w);
				const ok = (answer: unknown) => expect(answer).toMatchObject({ ok: true });
				const simple =
					(kind: JournalEntry["kind"], actor: string, subject: string, extra = {}) =>
					async (run: JournalStatement, f: Facts) => {
						const e = entry(f, { kind, nativeKey: f.fingerprint && key, actor, subject, ...extra });
						await journal.complete(run, e);
						// J2: an equal entry is a no-op.
						await journal.complete(run, e);
					};
				let key = "";
				const step = async (
					actor: string,
					command: Record<string, unknown>,
					complete: (run: JournalStatement, f: Facts) => Promise<void>,
				) => {
					key = String(command.idempotencyKey);
					const answer = await journaled(w, actor, command, complete);
					ok(answer);
					await provable(w);
					return answer;
				};
				const alice = { type: "user", id: "alice" };
				const ben = { type: "user", id: "ben" };
				await step(
					"boss",
					{ kind: "grantRole", subject: alice, role: "viewer", idempotencyKey: "k-grant" },
					simple("grantRole", "boss", "alice"),
				);
				await step(
					"boss",
					{ kind: "changeRole", subject: alice, role: "manager", idempotencyKey: "k-change" },
					simple("changeRole", "boss", "alice"),
				);
				await step(
					"boss",
					{ kind: "revokeMember", subject: alice, idempotencyKey: "k-revoke" },
					simple("revokeMember", "boss", "alice"),
				);
				await step(
					"boss",
					{ kind: "grantRole", subject: alice, role: "viewer", idempotencyKey: "k-regrant" },
					simple("grantRole", "boss", "alice"),
				);
				await step(
					"alice",
					{ kind: "leave", idempotencyKey: "k-leave" },
					simple("leave", "alice", "alice"),
				);
				const link = (f: Facts, issuer: string, recipient: string, issueKey: string) => ({
					tenantId: "t",
					family: "item",
					resourceId: "r",
					incarnation: f.incarnation,
					invitationId: String(f.invitationId),
					issuer,
					issuerGeneration: 1n,
					recipient,
					recipientGeneration: 1n,
					issueKey,
				});
				const settle = (f: Facts, invitationId: string) => ({
					tenantId: "t",
					family: "item",
					resourceId: "r",
					incarnation: f.incarnation,
					invitationId,
					settledBy: String(f.eventId),
				});
				const invite = (recipient: typeof alice, idempotencyKey: string) => ({
					kind: "issueInvitation",
					recipient: { type: "subject", subject: recipient },
					role: "viewer",
					expiresAt: new Date(Date.now() + 360000),
					idempotencyKey,
				});
				let aliceInvitation = "";
				const issued = await step("boss", invite(alice, "k-issue-a"), async (run, f) => {
					await simple("issueInvitation", "boss", "alice", { target: "alice" })(run, f);
					aliceInvitation = String(f.invitationId);
					await journal.linkInvitation(run, link(f, "boss", "alice", "k-issue-a"));
					await journal.linkInvitation(run, link(f, "boss", "alice", "k-issue-a"));
				});
				const token = (issued as { invitation?: { token?: string } }).invitation?.token;
				await step(
					"alice",
					{ kind: "acceptInvitation", token, idempotencyKey: "k-accept" },
					async (run, f) => {
						await simple("acceptInvitation", "alice", "alice")(run, f);
						await journal.settleInvitation(run, settle(f, aliceInvitation));
						await journal.settleInvitation(run, settle(f, aliceInvitation));
					},
				);
				let benInvitation = "";
				await step("boss", invite(ben, "k-issue-b"), async (run, f) => {
					await simple("issueInvitation", "boss", "ben", { target: "ben" })(run, f);
					benInvitation = String(f.invitationId);
					await journal.linkInvitation(run, link(f, "boss", "ben", "k-issue-b"));
				});
				await step(
					"boss",
					{ kind: "revokeInvitation", invitationId: benInvitation, idempotencyKey: "k-revoke-inv" },
					async (run, f) => {
						await simple("revokeInvitation", "boss", "ben", { target: benInvitation })(run, f);
						await journal.settleInvitation(run, settle(f, benInvitation));
					},
				);
				await step(
					"boss",
					{ kind: "transferOwnership", to: ben, idempotencyKey: "k-transfer" },
					simple("transferOwnership", "boss", "ben"),
				);
				// A keyed same-owner no-op: a receipt without an event, at the same revision.
				await step(
					"ben",
					{ kind: "transferOwnership", to: ben, idempotencyKey: "k-noop" },
					async (run, f) => {
						expect(f.eventId).toBeNull();
						await simple("transferOwnership", "ben", "ben")(run, f);
					},
				);
				const [revision] = await w.query(
					"SELECT CAST(sharing_revision AS text) AS rev FROM rb_item_rolebook_revision_floor WHERE tenant_id='t'",
				);
				expect(await lifecycle(w, journal, "move", String(revision?.rev))).toBe("applied");
				await provable(w);
				expect(
					await lifecycle(w, journal, "delete", String(BigInt(String(revision?.rev)) + 1n), "v2"),
				).toBe("applied");
				await provable(w);
				const rows = await w.query(
					`SELECT namespace,kind,operation_id FROM ${w.rec}action WHERE operation_id LIKE 'native_%' ORDER BY expected_revision,namespace,native_key`,
				);
				expect(rows.map((r) => String(r.kind)).sort()).toEqual(
					[
						"grantRole",
						"changeRole",
						"revokeMember",
						"grantRole",
						"leave",
						"issueInvitation",
						"acceptInvitation",
						"issueInvitation",
						"revokeInvitation",
						"transferOwnership",
						"transferOwnership",
						"move",
						"delete",
					].sort(),
				);
				expect(
					await w.query(`SELECT settlement IS NOT NULL AS settled FROM ${w.rec}invitation`),
				).toHaveLength(2);
				// The whole tenant still reconciles through the gate.
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
		30000,
	);

	run(`${dialect} J3-J8: conflicts, missing evidence and keyless entries fail closed`, async () => {
		const w = await fixture(dialect);
		try {
			const journal = createActionJournal(w.c, w.seal);
			await w.initialize();
			let base: JournalEntry | undefined;
			let captured: Facts | undefined;
			const grant = await journaled(
				w,
				"boss",
				{
					kind: "grantRole",
					subject: { type: "user", id: "alice" },
					role: "viewer",
					idempotencyKey: "k1",
				},
				async (run, f) => {
					captured = f;
					base = entry(f, { kind: "grantRole", nativeKey: "k1", actor: "boss", subject: "alice" });
					await journal.complete(run, base);
				},
			);
			expect(grant).toMatchObject({ ok: true });
			if (!base || !captured) throw Error();
			const e: JournalEntry = base;
			const f: Facts = captured;
			const attempt = (value: JournalEntry) =>
				inTransaction(w, (run) => journal.complete(run, value));
			const verify = (value: JournalEntry) => inTransaction(w, (run) => journal.verify(run, value));
			// J2/J7: replay and verification of the equal entry.
			expect(await attempt(e)).toBe("ok");
			expect(await verify(e)).toBe("ok");
			// J3: any different column, participant vector or second key collides.
			for (const changed of [
				{ nativeFingerprint: "other" },
				{ expectedRevision: "1", resultRevision: "2" },
				{ participants: [{ role: "actor", subject: "boss", generation: 1n }] },
				{ attribution: { operationId: "seed", digest: "0".repeat(64) } },
			])
				expect(await attempt({ ...e, ...changed })).toBe("conflict");
			// The second unique key: the same operation, resource, incarnation, kind, target and
			// revision under another native key collides with the stored row.
			const [stored] = await w.query(
				`SELECT operation_id,digest FROM ${w.rec}action WHERE native_key='k1'`,
			);
			const attribution = {
				operationId: String(stored?.operation_id),
				digest: String(stored?.digest),
			};
			expect(await attempt({ ...e, nativeKey: "k-collide", attribution })).toBe("conflict");
			// J7: verify outcomes.
			expect(await verify({ ...e, nativeKey: "missing" })).toBe("unproven");
			expect(await verify({ ...e, target: "ben" })).toBe("conflict");
			expect(await verify({ ...e, attribution: "reconciler" })).toBe("conflict");
			// J4: missing or mismatched native evidence rolls the insert back.
			expect(await attempt({ ...e, nativeKey: "no-receipt" })).toBe("unproven");
			expect(await attempt({ ...e, kind: "changeRole" })).toBe("conflict");
			const none = await w.query(`SELECT 1 FROM ${w.rec}action WHERE native_key='no-receipt'`);
			expect(none).toEqual([]);
			// J5: no admit history for the actor or the subject at that generation.
			expect(await attempt({ ...e, nativeKey: "k5", actorGeneration: 7n })).toBe("unproven");
			expect(await attempt({ ...e, nativeKey: "k5", subjectGeneration: 7n })).toBe("unproven");
			// J6: keyless entries are refused before any SQL (E1).
			for (const keyless of [
				{ nativeKey: "" },
				{ nativeFingerprint: "" },
				{ nativeKey: null },
				{ nativeFingerprint: undefined },
			])
				expect(await attempt({ ...e, ...keyless } as never)).toBe("unproven");
			const { nativeKey: _k, ...withoutKey } = e;
			expect(await attempt(withoutKey as never)).toBe("unproven");
			// An event-less mutation is only a same-owner transfer.
			expect(f.eventId).not.toBeNull();
			// J8: invitation links and settlements.
			const link = {
				tenantId: "t",
				family: "item",
				resourceId: "r",
				incarnation: f.incarnation,
				invitationId: "inv",
				issuer: "boss",
				issuerGeneration: 1n,
				recipient: "alice",
				recipientGeneration: 1n,
				issueKey: "k1",
			};
			expect(await inTransaction(w, (run) => journal.linkInvitation(run, link))).toBe("unproven");
			const settlement = {
				tenantId: "t",
				family: "item",
				resourceId: "r",
				incarnation: f.incarnation,
				invitationId: "inv",
				settledBy: "event",
			};
			expect(await inTransaction(w, (run) => journal.settleInvitation(run, settlement))).toBe(
				"unproven",
			);
			// Issue a real invitation, then settle it twice with the same and a different event.
			let linked: typeof link | undefined;
			const issued = await journaled(
				w,
				"boss",
				{
					kind: "issueInvitation",
					recipient: { type: "subject", subject: { type: "user", id: "ben" } },
					role: "viewer",
					expiresAt: new Date(Date.now() + 360000),
					idempotencyKey: "k-issue",
				},
				async (run, g) => {
					await journal.complete(
						run,
						entry(g, {
							kind: "issueInvitation",
							nativeKey: "k-issue",
							actor: "boss",
							subject: "ben",
						}),
					);
					linked = {
						...link,
						invitationId: String(g.invitationId),
						recipient: "ben",
						issueKey: "k-issue",
					};
					await journal.linkInvitation(run, linked);
				},
			);
			expect(issued).toMatchObject({ ok: true });
			if (!linked) throw Error();
			const invitationId = linked.invitationId;
			expect(
				await inTransaction(w, (run) =>
					journal.linkInvitation(run, { ...(linked as typeof link), issuerGeneration: 2n }),
				),
			).toBe("conflict");
			let settledBy = "";
			const revoked = await journaled(
				w,
				"boss",
				{ kind: "revokeInvitation", invitationId, idempotencyKey: "k-rv" },
				async (run, g) => {
					await journal.complete(
						run,
						entry(g, {
							kind: "revokeInvitation",
							nativeKey: "k-rv",
							actor: "boss",
							subject: "ben",
							target: invitationId,
						}),
					);
					settledBy = String(g.eventId);
					await journal.settleInvitation(run, { ...settlement, invitationId, settledBy });
				},
			);
			expect(revoked).toMatchObject({ ok: true });
			expect(
				await inTransaction(w, (run) =>
					journal.settleInvitation(run, { ...settlement, invitationId, settledBy }),
				),
			).toBe("ok");
			expect(
				await inTransaction(w, (run) =>
					journal.settleInvitation(run, { ...settlement, invitationId, settledBy: "another" }),
				),
			).toBe("conflict");
			await provable(w);
		} finally {
			await w.close();
		}
	});

	run(
		`${dialect} J9: reconciler cleanup writes the R18 action row through the journal`,
		async () => {
			const w = await fixture(dialect);
			try {
				await w.initialize();
				await w.seed("issueInvitation");
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, w.request("step"), "step");
				const work = await discover(session(w.c, w.raw), m);
				if (!work) throw Error();
				expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
				const [event] = await w.query(
					"SELECT event_id FROM rb_item_rolebook_audit WHERE idempotency_key=?",
					[work.key],
				);
				const [receipt] = await w.query(
					"SELECT idempotency_fingerprint AS f FROM rb_item_rolebook_idempotency WHERE idempotency_key=?",
					[work.key],
				);
				const [row] = await w.query(
					`SELECT tenant_id,family,resource_id,namespace,native_key,operation_id,digest,actor,
 CAST(actor_generation AS text) AS ag,subject_id,CAST(subject_generation AS text) AS sg,incarnation,version,
 CAST(expected_revision AS text) AS er,kind,target,state,result_revision,event_id,native_fingerprint
 FROM ${w.rec}action WHERE operation_id='op'`,
				);
				expect(row).toEqual({
					tenant_id: "t",
					family: "item",
					resource_id: work.id,
					namespace: "mutation",
					native_key: work.key,
					operation_id: "op",
					digest: work.digest,
					actor: "boss",
					ag: "1",
					subject_id: "alice",
					sg: "1",
					incarnation: work.incarnation,
					version: work.version,
					er: work.revision,
					kind: "revokeInvitation",
					target: work.target,
					state: "committed",
					result_revision: String(BigInt(work.revision) + 1n),
					event_id: event?.event_id,
					native_fingerprint: receipt?.f,
				});
				expect(
					await w.query(`SELECT settlement FROM ${w.rec}invitation WHERE invitation_id=?`, [
						work.target,
					]),
				).toEqual([{ settlement: event?.event_id }]);
				expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
	);
}

test("J11: malformed journal records are programming errors before any SQL", async () => {
	const w = await fixture();
	try {
		const journal = createActionJournal(w.c, w.seal);
		const statements: string[] = [];
		const run: JournalStatement = async (sql) => {
			statements.push(sql);
			return [];
		};
		const e: JournalEntry = {
			tenantId: "t",
			family: "item",
			resourceId: "r",
			namespace: "mutation",
			kind: "grantRole",
			nativeKey: "k",
			nativeFingerprint: "f",
			incarnation: "inc",
			version: "v1",
			expectedRevision: "0",
			resultRevision: "1",
			eventId: "e",
			actor: "boss",
			actorGeneration: 1n,
			subject: "alice",
			subjectGeneration: 1n,
			target: "alice",
			participants: [{ role: "actor", subject: "boss", generation: 1n }],
		};
		const accessor = { ...e } as Record<string, unknown>;
		Object.defineProperty(accessor, "target", { get: () => "alice", enumerable: true });
		const hidden = { ...e } as Record<string, unknown>;
		Object.defineProperty(hidden, "target", { value: "alice", enumerable: false });
		const tooMany = Array.from({ length: 65 }, (_, i) => ({
			role: "member",
			subject: `s${i}`,
			generation: 1n,
		}));
		const sparse = [] as unknown[];
		sparse.length = 1;
		for (const bad of [
			null,
			"entry",
			new Proxy(e, {}),
			{ ...e, extra: 1 },
			accessor,
			hidden,
			Object.assign(Object.create({}), e),
			{ ...e, family: "nope" },
			{ ...e, namespace: "other" },
			{ ...e, kind: "other" },
			{ ...e, expectedRevision: "01" },
			{ ...e, resultRevision: "x" },
			{ ...e, actorGeneration: 0n },
			{ ...e, subjectGeneration: 2n ** 63n },
			{ ...e, actorGeneration: 1 },
			{ ...e, tenantId: "" },
			{ ...e, version: "" },
			{ ...e, eventId: "" },
			{ ...e, participants: tooMany },
			{ ...e, participants: new Proxy([], {}) },
			{ ...e, participants: sparse },
			{ ...e, participants: [{ role: "", subject: "x", generation: 1n }] },
			{ ...e, participants: [{ role: "a", subject: "x", generation: 1n, extra: 1 }] },
			{
				...e,
				participants: [
					{ role: "a", subject: "x", generation: 1n },
					{ role: "a", subject: "x", generation: 2n },
				],
			},
			{ ...e, namespace: "mutation", kind: "delete" },
			{ ...e, namespace: "lifecycle:delete", kind: "move" },
			{ ...e, namespace: "lifecycle:delete", kind: "delete" },
			{
				...e,
				namespace: "lifecycle:move",
				kind: "move",
				expectedRevision: "0",
				resultRevision: "0",
			},
			{ ...e, namespace: "lifecycle:move", kind: "move", eventId: null },
			{ ...e, resultRevision: "2" },
			{ ...e, eventId: null },
			{ ...e, eventId: null, kind: "transferOwnership" },
			{ ...e, attribution: { operationId: "op", digest: "short" } },
			{ ...e, attribution: { operationId: "op" } },
			{ ...e, attribution: "reconciler" },
		]) {
			const failure = await journal.complete(run, bad as never).catch((error: Error) => error);
			expect([bad, failure]).toEqual([bad, expect.any(TypeError)]);
		}
		// Duplicates with one generation collapse; the vector is sorted by role, then subject.
		const ok = await journal
			.complete(run, {
				...e,
				participants: [
					{ role: "b", subject: "x", generation: 1n },
					{ role: "a", subject: "y", generation: 1n },
					{ role: "a", subject: "y", generation: 1n },
				],
			})
			.catch((error: { reason?: string }) => error.reason);
		expect(ok).toBe("unproven");
		expect(statements.length).toBeGreaterThan(0);
		statements.length = 0;
		for (const bad of [new Proxy(run, {}), "run"])
			expect(await journal.verify(bad as never, e).catch((error: Error) => error)).toBeInstanceOf(
				TypeError,
			);
		expect(
			await journal.linkInvitation(run, { tenantId: "t" } as never).catch((error: Error) => error),
		).toBeInstanceOf(TypeError);
		expect(
			await journal
				.settleInvitation(run, {
					tenantId: "t",
					family: "item",
					resourceId: "r",
					incarnation: "i",
					invitationId: "a.b",
					settledBy: "e",
				})
				.catch((error: Error) => error),
		).toBeInstanceOf(TypeError);
		expect(statements).toEqual([]);
		for (const seal of [new Proxy(w.seal, {}), { ...w.seal }, null])
			expect(() => createActionJournal(w.c, seal as never)).toThrow(TypeError);
	} finally {
		await w.close();
	}
});
