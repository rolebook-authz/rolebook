import { expect, test } from "bun:test";
import { digest } from "../src/membership-reconciliation-layout.js";
import { fixture, type Fixture } from "./membership-reconciliation-fixtures.js";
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

// Use SQL expressions so even malformed text reaches every copy of the identifier
// unchanged. Keep the child, audit, admission and action evidence consistent.
async function laterResource({ query, pool }: Fixture, id: string, owner: string, inc: string) {
	const now = pool ? "CURRENT_TIMESTAMP" : "1";
	await query(`INSERT INTO ${pool ? "res." : ""}item1s VALUES ('t',${id},'v1',1)`);
	await query(`INSERT INTO rb_item1_rolebook_revision_floor VALUES ('t',${id},1)`);
	await query(
		`INSERT INTO rb_item1_rolebook_owner VALUES ('t',${id},'user',${owner},${now},'user','boss',${inc})`,
	);
}

// A later admission keeps the sealed generation-one enrollment intact.
async function admitLater(w: Fixture, actor: string) {
	const { query, rec } = w;
	await query(
		`INSERT INTO ${w.app}rb_binding VALUES ('dep','t','user',${actor},'membership-table',2,'retired','tenure',NULL)`,
	);
	await query(`INSERT INTO ${rec}tenure_claim VALUES ('t',${actor},?,'tenure',2,'seed')`, [
		digest("tenure-claim", ["tenure"]),
	]);
	await query(`INSERT INTO ${rec}account_head VALUES (${actor},NULL,NULL,'active',0)`);
	await query(
		`INSERT INTO ${rec}history VALUES ('t',${actor},2,'admit','tenure',NULL,'seed','proof','offline',1,'then')`,
	);
}

async function laterGrant(
	w: Fixture,
	{ id = "'later'", owner = "'boss'", inc = "'inc'", actor = "'boss'" } = {},
) {
	const { query, rec, pool } = w;
	const now = pool ? "CURRENT_TIMESTAMP" : "1";
	await laterResource(w, id, owner, inc);
	await query(
		`INSERT INTO rb_item1_rolebook_member VALUES ('t',${id},'user','alice','viewer',${now},'user',${actor},NULL)`,
	);
	const generation = actor === "'boss'" ? 1 : 2;
	if (generation === 2) await admitLater(w, actor);
	await query(`INSERT INTO rb_item1_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 VALUES ('event','t',${id},'user',${actor},'member.granted','user','alice',${now},'grant',${inc})`);
	await query(`INSERT INTO ${rec}action VALUES ('t','item1',${id},'mutation','grant','seed','digest',${actor},${generation},
 'alice',1,${inc},'v1',0,'grantRole','alice','committed','1','event','fingerprint')`);
}

async function expectUntouched({ gate, request, query, rec }: Fixture) {
	const finish = await gate.finish(request("finish"));
	const step = await gate.step(request("step"));
	const refused = { status: "refused", reason: "unproven" } as const;
	expect({
		step,
		finish,
		members: await query("SELECT subject_id FROM rb_item_rolebook_member"),
		revocations: await query("SELECT 1 FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
		invitations: await query(
			"SELECT 1 FROM rb_item1_rolebook_invitation WHERE revoked_at IS NOT NULL",
		),
		actions: await query(`SELECT 1 FROM ${rec}action WHERE operation_id='op'`),
	}).toEqual({
		step: refused,
		finish: refused,
		members: [{ subject_id: "alice" }],
		revocations: [],
		invitations: [],
		actions: [],
	});
}

for (const kind of ["grantRole", "issueInvitation"] as const)
	for (const column of ["rolebook_sharing_revision", "version"])
		test(`SQLite rejects a later ${kind} with BLOB ${column} before cleanup`, async () => {
			const w = await fixture("sqlite", { families: 2 });
			try {
				await w.initialize();
				await w.seed("grantRole");
				await w.initialize("later", "item1");
				await w.seed(kind, "later", "item1");
				await w.query(`UPDATE item1s SET ${column}=CAST(CAST(${column} AS TEXT) AS BLOB)`);
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				await expectUntouched(w);
			} finally {
				await w.close();
			}
		});

const malformed = [
	["42 surrogate encodings", "EDA080".repeat(42)],
	["43 surrogate encodings", "EDA080".repeat(43)],
	["invalid lead byte", "FF61"],
	["lone continuation byte", "80"],
	["incomplete BOM", "EFBB61"],
	["out-of-range scalar", "F4908080"],
] as const;

const replacement = "'\uFFFDa'";
const invalidText = "CAST(X'FF61' AS TEXT)";

async function laterInvitation(
	w: Fixture,
	{
		id = "'later'",
		owner = "'boss'",
		inc = "'inc'",
		invitation = "'invite'",
		issuer = "'boss'",
		recipient = "'alice'",
		key = "'issue'",
		malformedLink = "",
	} = {},
) {
	const { query, rec, pool } = w;
	const now = pool ? "CURRENT_TIMESTAMP" : "1";
	const expires = pool ? "CURRENT_TIMESTAMP + interval '1 day'" : "2";
	const ig = issuer === replacement ? 2 : 1;
	const rg = recipient === replacement ? 2 : 1;
	await laterResource(w, id, owner, inc);
	await query(`INSERT INTO rb_item1_rolebook_invitation
 (tenant_id,resource_id,invitation_id,recipient_subject_type,recipient_subject_id,role,token_digest,expires_at,created_at,created_by_type,created_by_id)
 VALUES ('t',${id},${invitation},'user',${recipient},'viewer','digest',${expires},${now},'user',${issuer})`);
	await query(`INSERT INTO rb_item1_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,invitation_id,occurred_at,idempotency_key,incarnation_id)
 VALUES ('event','t',${id},'user',${issuer},'invitation.issued',${invitation},${now},${key},${inc})`);
	await query(`INSERT INTO ${rec}action VALUES ('t','item1',${id},'mutation',${key},'seed','digest',${issuer},${ig},
 ${recipient},${rg},${inc},'v1',0,'issueInvitation',${recipient},'committed','1','event','fingerprint')`);
	const linkIssuer = malformedLink === "issuer" ? invalidText : issuer;
	const linkRecipient = malformedLink === "recipient" ? invalidText : recipient;
	const linkKey = malformedLink === "issue_key" ? invalidText : key;
	await query(
		`INSERT INTO ${rec}invitation VALUES ('t','item1',${id},${inc},${invitation},${linkIssuer},${ig},${linkRecipient},${rg},${linkKey},NULL)`,
	);
}

for (const [field, issuer, recipient] of [
	["created_by_id", replacement, "'alice'"],
	["recipient_subject_id", "'boss'", replacement],
	["created_by_id", replacement, "'ben'"],
	["issuer", replacement, "'alice'"],
	["recipient", "'boss'", replacement],
	["issue_key", replacement, "'alice'"],
] as const)
	test(`SQLite refuses lossy invitation ${field} for ${recipient} before cleanup`, async () => {
		const w = await fixture("sqlite", { families: 2 });
		try {
			await w.initialize();
			await w.seed("grantRole");
			await admitLater(w, replacement);
			await laterInvitation(w, {
				issuer,
				recipient,
				key: replacement,
				malformedLink: field,
			});
			if (field === "created_by_id" || field === "recipient_subject_id")
				await w.query(`UPDATE rb_item1_rolebook_invitation SET ${field}=${invalidText}`);
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			await expectUntouched(w);
			// Even when no work remains for Alice, unrelated malformed evidence blocks retirement.
			if (recipient !== "'alice'") {
				await w.query("DELETE FROM rb_item_rolebook_member");
				expect(await w.gate.finish(w.request("finish"))).toEqual({
					status: "refused",
					reason: "unproven",
				});
			}
		} finally {
			await w.close();
		}
	});

for (const child of ["member", "invitation"] as const)
	test(`SQLite refuses a lossy ${child} creator changed after discovery`, async () => {
		let changed = false;
		const w = await fixture("sqlite", {
			families: 2,
			// Sharing resolves its principal after planning and before the mutation lock.
			async beforeResolve(q) {
				if (changed) return;
				await q(`UPDATE rb_item1_rolebook_${child} SET created_by_id=${invalidText}`, []);
				changed = true;
			},
		});
		try {
			if (child === "member") await laterGrant(w, { actor: replacement });
			else {
				await admitLater(w, replacement);
				await laterInvitation(w, { issuer: replacement });
			}
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(changed).toBe(false);
			const step = await w.gate.step(w.request("step"));
			expect(changed).toBe(true);
			expect(step).toEqual({ status: "refused", reason: "unproven" });
			expect(
				await w.query("SELECT action FROM rb_item1_rolebook_audit WHERE action LIKE '%.revoked'"),
			).toEqual([]);
			expect(await w.query(`SELECT 1 FROM ${w.rec}action WHERE operation_id='op'`)).toEqual([]);
			expect(
				await w.query(
					`SELECT hex(created_by_id) AS actor FROM rb_item1_rolebook_${child} WHERE ${child === "member" ? "subject_id='alice'" : "revoked_at IS NULL"}`,
				),
			).toEqual([{ actor: "FF61" }]);
		} finally {
			await w.close();
		}
	});

for (const field of ["id", "invitation", "owner", "inc"] as const)
	for (const [label, hex] of malformed)
		test(`SQLite rejects later invitation field ${field} with ${label} before cleanup`, async () => {
			const w = await fixture("sqlite", { families: 2 });
			try {
				await w.initialize();
				await w.seed("grantRole");
				await laterInvitation(w, { [field]: `CAST(X'${hex}' AS TEXT)` });
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				await expectUntouched(w);
			} finally {
				await w.close();
			}
		});

test("SQLite retires an invitation containing valid replacement characters", async () => {
	const w = await fixture("sqlite", { families: 2 });
	try {
		const value = "'\uFFFD'";
		await laterInvitation(w, { id: value, invitation: value, inc: value });
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
		expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
	} finally {
		await w.close();
	}
});

test("SQLite checks Unicode grants beyond the first page before cleanup", async () => {
	const w = await fixture("sqlite", { families: 2 });
	try {
		await w.initialize();
		await w.seed("grantRole");
		await w.query("BEGIN");
		for (let i = 0; i < 257; i++) await laterGrant(w, { id: `'é${String(i).padStart(3, "0")}'` });
		await w.query("COMMIT");
		expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		await w.query("UPDATE rb_item1_rolebook_owner SET subject_id=? WHERE resource_id='é256'", [
			"😀".repeat(65),
		]);
		await expectUntouched(w);
		await w.query("UPDATE rb_item1_rolebook_owner SET subject_id='boss' WHERE resource_id='é256'");
		expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
	} finally {
		await w.close();
	}
});

for (const dialect of ["sqlite", "postgres"] as const) {
	const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
	run(
		`${dialect} retires valid replacement characters in grants and invitations`,
		async () => {
			const w = await fixture(dialect, { families: 2 });
			try {
				await laterGrant(w, { id: "'grant'", actor: replacement });
				await laterInvitation(w, { issuer: replacement, key: replacement });
				await laterInvitation(w, {
					id: "'long'",
					invitation: "'second'",
					issuer: replacement,
					key: `'${"k".repeat(129)}'`,
				});
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				for (let i = 0; i < 3; i++)
					expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
				expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
		15000,
	);

	run(
		`${dialect} keeps email invitations unsupported before reading subject bytes`,
		async () => {
			const w = await fixture(dialect);
			try {
				await w.initialize();
				await w.seed("issueInvitation");
				await w.query(
					"UPDATE rb_item_rolebook_invitation SET recipient_subject_type=NULL,recipient_subject_id=NULL,recipient_email='pending@example.test'",
				);
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				for (const phase of ["step", "finish"] as const)
					expect(await w.gate[phase](w.request(phase))).toEqual({
						status: "refused",
						reason: "unsupported",
					});
			} finally {
				await w.close();
			}
		},
		15000,
	);

	const invalid = [
		["65 astral characters", `'${"😀".repeat(65)}'`],
		["129 mixed units", `'${"a".repeat(127)}😀'`],
		["leading BOM", dialect === "postgres" ? "chr(65279) || 'a'" : "char(65279) || 'a'"],
		...(dialect === "sqlite"
			? ([
					["embedded NUL", "'a' || char(0) || 'b'"],
					...malformed.map(([label, hex]) => [label, `CAST(X'${hex}' AS TEXT)`] as const),
				] as const)
			: []),
	] as const;
	for (const field of ["id", "owner", "inc", "actor"] as const)
		for (const [label, value] of invalid)
			run(
				`${dialect} rejects later grant ${field} with ${label} before cleanup`,
				async () => {
					const w = await fixture(dialect, { families: 2 });
					try {
						await w.initialize();
						await w.seed("grantRole");
						await laterGrant(w, { [field]: value });
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await expectUntouched(w);
					} finally {
						await w.close();
					}
				},
				15000,
			);

	run(
		`${dialect} retires Unicode grants at the UTF-16 boundary`,
		async () => {
			const w = await fixture(dialect, { families: 2 });
			try {
				await w.initialize();
				await w.seed("grantRole");
				const valid = [
					"😀".repeat(64),
					`${"a".repeat(126)}😀`,
					"é".repeat(128),
					"€".repeat(128),
					"a\uFEFFb",
				];
				for (const value of valid) {
					const expr = `'${value}'`;
					await laterGrant(w, { id: expr, inc: expr, actor: expr });
				}
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				for (let i = 0; i <= valid.length; i++)
					expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
				expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		},
		20000,
	);

	for (const damage of [
		"restored invitation",
		"unwitnessed grant",
		"stale revision floor",
	] as const)
		run(
			`${dialect} a later family's ${damage} blocks all earlier cleanup`,
			async () => {
				const w = await fixture(dialect, { families: 2 });
				try {
					const { gate, request, query, rec } = w;
					if (damage === "restored invitation") {
						await w.initialize("managed", "item1");
						await w.seed("grantRole", "managed", "item1", "t", false, "manager");
						await w.seed("issueInvitation", "managed", "item1", "t", true);
						const ben = { subjectId: "ben", oldM: "m-ben", operationId: "ben-leaving" };
						expect(await gate.start(request("start", ben))).toEqual({ status: "blocked" });
						expect(await gate.step(request("step", ben))).toEqual({ status: "progress" });
						expect(await gate.finish(request("finish", ben))).toEqual({ status: "retired" });
						expect(
							await query(
								`SELECT recipient FROM ${rec}invitation WHERE family='item1' AND settlement IS NOT NULL`,
							),
						).toEqual([{ recipient: "ben" }]);
					} else {
						// A valid first member in this family cannot stand in for all its grants.
						await w.initialize("first", "item1");
						await w.seed("grantRole", "first", "item1");
					}
					await w.initialize("grant");
					await w.seed("grantRole", "grant");
					await w.initialize("invite");
					await w.seed("issueInvitation", "invite");
					await w.initialize("later", "item1");
					await w.seed("grantRole", "later", "item1");
					if (damage === "unwitnessed grant")
						await query(
							"UPDATE rb_item1_rolebook_member SET created_by_id='ben' WHERE resource_id='later'",
						);
					if (damage === "stale revision floor")
						await query(
							"UPDATE rb_item1_rolebook_revision_floor SET sharing_revision=10 WHERE resource_id='later'",
						);
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					if (damage === "restored invitation")
						await query(
							"UPDATE rb_item1_rolebook_invitation SET revoked_at=NULL,revoked_by_type=NULL,revoked_by_id=NULL",
						);

					for (const phase of ["finish", "step"] as const)
						expect(await gate[phase](request(phase))).toEqual({
							status: "refused",
							reason: "unproven",
						});
					expect(await query(`SELECT 1 FROM ${rec}action WHERE operation_id='op'`)).toEqual([]);
					expect(
						await query("SELECT resource_id FROM rb_item_rolebook_member WHERE subject_id='alice'"),
					).toEqual([{ resource_id: "grant" }]);
					expect(
						await query(
							"SELECT resource_id FROM rb_item1_rolebook_member WHERE subject_id='alice' ORDER BY resource_id",
						),
					).toEqual(
						damage === "restored invitation"
							? [{ resource_id: "later" }, { resource_id: "managed" }]
							: [{ resource_id: "first" }, { resource_id: "later" }],
					);
					expect(
						await query(
							"SELECT recipient_subject_id FROM rb_item_rolebook_invitation WHERE revoked_at IS NULL AND consumed_at IS NULL",
						),
					).toEqual([{ recipient_subject_id: "alice" }]);
					if (damage === "restored invitation")
						expect(
							await query(
								"SELECT recipient_subject_id FROM rb_item1_rolebook_invitation WHERE revoked_at IS NULL AND consumed_at IS NULL",
							),
						).toEqual([{ recipient_subject_id: "ben" }]);
				} finally {
					await w.close();
				}
			},
			15000,
		);

	run(
		`${dialect} validates invitations after the first actionable invitation in a family`,
		async () => {
			const w = await fixture(dialect);
			try {
				const { gate, request, query, rec } = w;
				for (const id of ["first", "last"]) {
					await w.initialize(id);
					await w.seed("issueInvitation", id);
				}
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				await query(
					"UPDATE rb_item_rolebook_invitation SET created_by_id='ben' WHERE resource_id='last'",
				);
				for (const phase of ["finish", "step"] as const)
					expect(await gate[phase](request(phase))).toEqual({
						status: "refused",
						reason: "unproven",
					});
				expect(await query(`SELECT 1 FROM ${rec}action WHERE operation_id='op'`)).toEqual([]);
				expect(
					await query(
						"SELECT 1 FROM rb_item_rolebook_invitation WHERE revoked_at IS NULL AND consumed_at IS NULL",
					),
				).toHaveLength(2);
			} finally {
				await w.close();
			}
		},
		15000,
	);

	run(
		`${dialect} a live owner blocks across families without transfer or grant changes`,
		async () => {
			const w = await fixture(dialect, { families: 2 });
			try {
				await w.initialize("grant", "item");
				await w.seed("grantRole", "grant", "item");
				await w.initialize("owned", "item1", "t", "alice");
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				for (const phase of ["step", "finish"] as const)
					expect(await w.gate[phase](w.request(phase))).toEqual({
						status: "refused",
						reason: "owned",
					});
				expect(await w.query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
					{ subject_id: "alice" },
				]);
				expect(await w.query(`SELECT 1 FROM ${w.rec}action WHERE operation_id='op'`)).toEqual([]);
				expect(await w.query(`SELECT operation_id,kind FROM ${w.rec}action`)).toEqual([
					{ operation_id: "seed", kind: "grantRole" },
				]);
				expect(await w.query("SELECT subject_id FROM rb_item1_rolebook_owner")).toEqual([
					{ subject_id: "alice" },
				]);
				expect(
					await w.query(`SELECT state FROM ${w.app}rb_binding WHERE subject_id='alice'`),
				).toEqual([{ state: "reconciling" }]);
			} finally {
				await w.close();
			}
		},
		15000,
	);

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
				await query(
					"UPDATE rb_item1_rolebook_invitation SET recipient_subject_type=NULL, recipient_subject_id=NULL,recipient_email='pending@example.test'",
				);
				expect(await gate.step(request("step"))).toEqual({
					status: "refused",
					reason: "unsupported",
				});
				await query(
					"UPDATE rb_item1_rolebook_invitation SET recipient_subject_type='user', recipient_subject_id='alice',recipient_email=NULL",
				);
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
				// Exactly 1024 fits the budget, but the copies have no issuance evidence.
				expect(await gate.step(request("step"))).toEqual({ status: "refused", reason: "unproven" });
				await query("DELETE FROM rb_item1_rolebook_invitation WHERE invitation_id LIKE 'copy%'");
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
