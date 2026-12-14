import { expect, test } from "bun:test";
import { fixture } from "./membership-reconciliation-fixtures.js";
import { SETUP_CAPS } from "./pg-setup.js";
for (const kind of ["grantRole", "issueInvitation"] as const)
	test(`Sharing subtraction ${kind}`, async () => {
		const w = await fixture();
		try {
			await w.initialize();
			await w.seed(kind);
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		} finally {
			await w.close();
		}
	});

test("expired grants are physical work, an unauthorized operator cannot lift a barrier", async () => {
	const w = await fixture("sqlite", { families: 2 });
	try {
		await w.initialize();
		await w.seed("grantRole");
		await w.query("UPDATE rb_item_rolebook_member SET expires_at=1");
		const { gate, request } = w;
		expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
		expect(await gate.finish(request("finish"))).toMatchObject({ reason: "conflict" });
		expect(await gate.step(request("step", { actor: "ben" }))).toMatchObject({
			reason: "authorization_required",
		});
		expect(await w.query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
			{ subject_id: "alice" },
		]);
		expect(await gate.step(request("step"))).toEqual({ status: "progress" });
		expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
		expect(
			await w.query(
				"SELECT actor_id,subject_id FROM rb_item_rolebook_audit WHERE action='member.revoked'",
			),
		).toEqual([{ actor_id: "boss", subject_id: "alice" }]);
		expect(
			await w.query(
				"SELECT result_revision,actor,subject_id FROM rblm_rec_action WHERE operation_id='op'",
			),
		).toEqual([{ result_revision: "2", actor: "boss", subject_id: "alice" }]);
		expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test("a live owner blocks across families without transfer or grant changes", async () => {
	const w = await fixture("sqlite", { families: 2 });
	try {
		await w.initialize("owned", "item1", "t", "alice");
		await w.gate.start(w.request("start"));
		for (const phase of ["step", "finish"] as const)
			expect(await w.gate[phase](w.request(phase))).toMatchObject({ reason: "owned" });
		expect(await w.query("SELECT subject_id FROM rb_item1_rolebook_owner")).toEqual([
			{ subject_id: "alice" },
		]);
		expect(await w.query("SELECT state FROM rb_binding WHERE subject_id='alice'")).toEqual([
			{ state: "reconciling" },
		]);
	} finally {
		await w.close();
	}
});

test("orphan receipts, stale floors and unclassified invitation recipients cannot certify cleanup", async () => {
	const w = await fixture();
	try {
		await w.initialize();
		await w.seed("issueInvitation");
		await w.gate.start(w.request("start"));
		await w.query(
			"UPDATE rb_item_rolebook_invitation SET recipient_subject_type=NULL, recipient_subject_id=NULL,recipient_email='pending@example.test'",
		);
		expect(await w.gate.finish(w.request("finish"))).toMatchObject({ reason: "unsupported" });
		await w.query(
			"UPDATE rb_item_rolebook_invitation SET recipient_subject_type='user', recipient_subject_id='alice',recipient_email=NULL",
		);
		await w.query("UPDATE rb_item_rolebook_revision_floor SET sharing_revision=10");
		expect(await w.gate.step(w.request("step"))).toMatchObject({ reason: "unproven" });
		await expect(w.query("UPDATE rblm_rec_action SET result_revision='99'")).rejects.toThrow();
		await w.query("UPDATE rb_item_rolebook_idempotency SET resulting_sharing_revision=99");
		expect(await w.gate.finish(w.request("finish"))).toMatchObject({ reason: "unproven" });
	} finally {
		await w.close();
	}
});

test("issuer removal settles expired invitations and preserves completed grants to others", async () => {
	const w = await fixture();
	try {
		for (const id of ["grant", "invite"]) {
			await w.initialize(id);
			await w.seed("grantRole", id, "item", "t", false, "manager");
			await w.seed(id === "grant" ? "grantRole" : "issueInvitation", id, "item", "t", true);
		}
		await w.query("UPDATE rb_item_rolebook_invitation SET expires_at=1");
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		for (let i = 0; i < 3; i++)
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		expect(await w.query("SELECT subject_id,created_by_id FROM rb_item_rolebook_member")).toEqual([
			{ subject_id: "ben", created_by_id: "alice" },
		]);
		expect(
			await w.query("SELECT created_by_id,revoked_by_id FROM rb_item_rolebook_invitation"),
		).toEqual([{ created_by_id: "alice", revoked_by_id: "boss" }]);
	} finally {
		await w.close();
	}
});

test("one subtraction wins a concurrent rediscovery, terminal evidence survives native pruning", async () => {
	const w = await fixture();
	try {
		await w.initialize();
		await w.seed("grantRole");
		await w.gate.start(w.request("start"));
		const work = w.request("step");
		const answers = await Promise.all([w.gate.step(work), w.gate.step(work)]);
		expect(answers.filter((x) => x.status === "progress")).toHaveLength(1);
		expect(
			await w.query("SELECT event_id FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
		).toHaveLength(1);
		await w.query("DELETE FROM rb_item_rolebook_idempotency");
		expect(await w.gate.step(work)).toEqual({ status: "blocked" });
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		expect(
			await w.query("SELECT native_key FROM rblm_rec_action WHERE state='committed'"),
		).toHaveLength(2);
	} finally {
		await w.close();
	}
});

test("issuer and recipient jobs settle a shared invitation once, even across rediscovery", async () => {
	const w = await fixture();
	try {
		const { gate, request, query } = w;
		await w.initialize();
		await w.seed("grantRole", "r", "item", "t", false, "manager");
		await w.seed("issueInvitation", "r", "item", "t", true);
		const other = { subjectId: "ben", oldM: "m-ben", operationId: "ben-leaving" };
		expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
		expect(await gate.start(request("start", other))).toEqual({ status: "blocked" });
		expect(await gate.step(request("step"))).toEqual({ status: "progress" });
		const results = await Promise.all([
			gate.step(request("step")),
			gate.step(request("step", other)),
		]);
		expect(results.filter((r) => r.status === "progress")).toHaveLength(1);
		expect(
			await query(
				"SELECT e.actor_id FROM rb_item_rolebook_audit e JOIN rblm_rec_invitation i ON i.settlement=e.event_id WHERE e.action='invitation.revoked'",
			),
		).toEqual([{ actor_id: "boss" }]);
		expect(await gate.finish(request("finish", other))).toEqual({ status: "retired" });
		expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test("a grant without matching creator or incarnation provenance stays fenced", async () => {
	const w = await fixture();
	try {
		const { gate, request, query } = w;
		await w.initialize();
		await w.seed("grantRole");
		await gate.start(request("start"));
		await query("UPDATE rb_item_rolebook_member SET created_by_id='ben'");
		expect(await gate.step(request("step"))).toMatchObject({ reason: "unproven" });
		await query("UPDATE rb_item_rolebook_member SET created_by_id='boss'");
		await query("UPDATE rb_item_rolebook_owner SET incarnation_id='recreated'");
		expect(await gate.finish(request("finish"))).toMatchObject({ reason: "unproven" });
		expect(await query("SELECT state FROM rblm_rec_job")).toEqual([{ state: "pending" }]);
		expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
			{ subject_id: "alice" },
		]);
	} finally {
		await w.close();
	}
});

for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
	run(
		`${dialect} a returned mutation fence refusal leaves no action reservation`,
		async () => {
			let calls = 0,
				deny = false;
			// The first fence checks the preflight read. Refuse the mutation fence after enter.
			const w = await fixture(dialect, { eligible: () => !deny || ++calls !== 2 });
			try {
				const { query, gate, request, rec } = w;
				await w.initialize();
				await w.seed("grantRole");
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				deny = true;
				expect(await gate.step(request("step"))).toEqual({
					status: "refused",
					reason: "authorization_required",
				});
				deny = false;
				expect(calls).toBe(2);
				expect(
					await query(`SELECT state FROM ${rec}action WHERE operation_id='op' OR state='pending'`),
				).toEqual([]);
				expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
					{ subject_id: "alice" },
				]);
				const other = { subjectId: "ben", oldM: "m-ben", operationId: "other" };
				expect(await gate.start(request("start", other))).toEqual({ status: "blocked" });
				expect(await gate.finish(request("finish", other))).toEqual({ status: "retired" });
				expect(await gate.step(request("step"))).toEqual({ status: "progress" });
				expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
				// A second operator has a distinct native key but the same physical cleanup attempt.
				await expect(
					query(`INSERT INTO ${rec}action SELECT tenant_id,family,resource_id,namespace,'another-key',
 operation_id,'another-digest','ben',actor_generation,subject_id,subject_generation,incarnation,version,
 expected_revision,kind,target,state,result_revision,event_id,native_fingerprint
 FROM ${rec}action WHERE operation_id='op'`),
				).rejects.toThrow(/duplicate reconciliation key|unique constraint/);
				expect(await query(`SELECT actor FROM ${rec}action WHERE operation_id='op'`)).toEqual([
					{ actor: "boss" },
				]);
			} finally {
				await w.close();
			}
		},
		15000,
	);

	run(
		`${dialect} checks the tenant invitation limit before returning work from the first family`,
		async () => {
			const w = await fixture(dialect, { families: 2 });
			try {
				const { query, gate, request } = w;
				await w.initialize();
				await w.initialize("other", "item1");
				await w.seed("issueInvitation");
				await w.seed("issueInvitation", "other", "item1");
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				await query(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1023)
 INSERT INTO rb_item1_rolebook_invitation
 SELECT tenant_id,resource_id,'copy'||n,recipient_subject_type,recipient_subject_id,recipient_email,role,
 token_digest||n,expires_at,created_at,created_by_type,created_by_id,consumed_at,consumed_by_type,consumed_by_id,
 revoked_at,revoked_by_type,revoked_by_id,membership_expires_at FROM rb_item1_rolebook_invitation CROSS JOIN seq`);
				expect(await gate.step(request("step"))).toEqual({
					status: "refused",
					reason: "unsupported",
				});
				await query("DELETE FROM rb_item1_rolebook_invitation WHERE invitation_id='copy1023'");
				expect(await gate.step(request("step"))).toEqual({ status: "progress" });
			} finally {
				await w.close();
			}
		},
		15000,
	);

	run(
		`${dialect} only unsettled invitations consume the 1024 row budget`,
		async () => {
			const w = await fixture(dialect);
			try {
				const { query, gate, request, rec } = w;
				await w.initialize();
				await w.seed("issueInvitation");
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				const series =
					"WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1025)";
				const copy = `${series} INSERT INTO rb_item_rolebook_invitation
 SELECT tenant_id,resource_id,'copy'||n,recipient_subject_type,recipient_subject_id,recipient_email,role,
 token_digest||n,expires_at,created_at,created_by_type,created_by_id,consumed_at,consumed_by_type,consumed_by_id,
 revoked_at,revoked_by_type,revoked_by_id,membership_expires_at FROM rb_item_rolebook_invitation CROSS JOIN seq`;
				await query(copy);
				expect(await gate.step(request("step"))).toMatchObject({ reason: "unsupported" });
				await query("DELETE FROM rb_item_rolebook_invitation WHERE invitation_id LIKE 'copy%'");
				expect(await gate.step(request("step"))).toEqual({ status: "progress" });
				// Reproduce a long settled history with separate issue and settlement evidence.
				await query(copy);
				await query(`${series} INSERT INTO rb_item_rolebook_audit
 (tenant_id,resource_id,event_id,actor_type,actor_id,action,invitation_id,occurred_at,idempotency_key,incarnation_id)
 SELECT tenant_id,resource_id,event_id||n,actor_type,actor_id,action,'copy'||n,occurred_at,idempotency_key||n,incarnation_id
 FROM rb_item_rolebook_audit CROSS JOIN seq WHERE invitation_id IS NOT NULL`);
				await query(`${series} INSERT INTO ${rec}action SELECT tenant_id,family,resource_id,namespace,native_key||n,
 operation_id||n,digest,actor,actor_generation,subject_id,subject_generation,incarnation,version,expected_revision,
 kind,target,state,result_revision,event_id||n,native_fingerprint FROM ${rec}action CROSS JOIN seq`);
				await query(`${series} INSERT INTO ${rec}invitation SELECT tenant_id,family,resource_id,incarnation,
 'copy'||n,issuer,issuer_generation,recipient,recipient_generation,issue_key||n,settlement||n FROM ${rec}invitation CROSS JOIN seq`);
				await query(
					"UPDATE rb_item_rolebook_invitation SET consumed_at=created_at WHERE invitation_id='copy1'",
				);
				expect(await gate.finish(request("finish"))).toMatchObject({ reason: "unproven" });
				await query(
					"UPDATE rb_item_rolebook_invitation SET consumed_at=NULL WHERE invitation_id='copy1'",
				);
				expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
		20000,
	);
}
