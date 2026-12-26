import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { authenticate, type Mandate } from "../src/membership-reconciliation-intent.js";
import { completion, discover, type Work } from "../src/membership-reconciliation-inventory.js";
import { createActionJournal } from "../src/membership-reconciliation-journal.js";
import { digest, session, type Session } from "../src/membership-reconciliation-layout.js";
import { fixture as base, type Fixture } from "./membership-reconciliation-fixtures.js";
import { dropScratchTemplates, SETUP_CAPS } from "./pg-setup.js";

// The reconciler's completion: read-only checks, then the journal's single writer.
async function complete(w: Fixture, s: Session, m: Mandate, work: Work, revision: string) {
	const { entry, settlement } = await completion(s, m, work, revision);
	const journal = createActionJournal(w.c, w.seal);
	await journal.complete(w.raw, entry);
	if (settlement) await journal.settleInvitation(w.raw, settlement);
}

// Run the whole action matrix on the adapter's lifecycle owner and on Wave 2's own owner.
export function defineMembershipReconciliationActions(hosted: boolean) {
	setDefaultTimeout(60_000);
	afterAll(dropScratchTemplates, 60_000);
	describe(hosted ? "hosted owner" : "adapter owner", () => {
		const fixture: typeof base = (dialect, options = {}) => base(dialect, { hosted, ...options });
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
				expect(
					await w.query("SELECT subject_id,created_by_id FROM rb_item_rolebook_member"),
				).toEqual([{ subject_id: "ben", created_by_id: "alice" }]);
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
					await w.query(
						"SELECT event_id FROM rb_item_rolebook_audit WHERE action='member.revoked'",
					),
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
				revocations: await query(
					"SELECT 1 FROM rb_item_rolebook_audit WHERE action='member.revoked'",
				),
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

		for (const kind of ["grantRole", "issueInvitation"] as const) {
			test(`SQLite rechecks the resource version bytes before revoking ${kind}`, async () => {
				let armed = false;
				const w = await fixture("sqlite", {
					async beforeResolve(q) {
						if (!armed) return;
						armed = false;
						await q(`UPDATE items SET version=${invalidText}`, []);
					},
				});
				try {
					const { gate, request, query } = w;
					await w.initialize();
					await w.seed(kind);
					await query(`UPDATE items SET version=${replacement}`);
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					// Both values decode to the same string. Change the bytes after discovery.
					armed = true;
					expect(await gate.step(request("step"))).toEqual({
						status: "refused",
						reason: "unproven",
					});
					expect(await query("SELECT hex(version) AS bytes FROM items")).toEqual([
						{ bytes: "FF61" },
					]);
					expect(
						await query("SELECT 1 FROM rb_item_rolebook_audit WHERE action LIKE '%.revoked'"),
					).toEqual([]);
					expect(await query("SELECT 1 FROM rblm_rec_action WHERE operation_id='op'")).toEqual([]);
					const live = kind === "grantRole" ? "member" : "invitation WHERE revoked_at IS NULL";
					expect(await query(`SELECT 1 FROM rb_item_rolebook_${live}`)).toHaveLength(1);

					await query(`UPDATE items SET version=${replacement}`);
					expect(await gate.step(request("step"))).toEqual({ status: "progress" });
					expect(
						await query(
							"SELECT hex(version) AS bytes FROM rblm_rec_action WHERE operation_id='op'",
						),
					).toEqual([{ bytes: "EFBFBD61" }]);
					expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
				} finally {
					await w.close();
				}
			});

			test(`SQLite refuses a malformed resource version in a later ${kind} before cleanup`, async () => {
				const w = await fixture("sqlite", { families: 2 });
				try {
					await w.initialize();
					await w.seed("grantRole");
					await w.initialize("later", "item1");
					await w.seed(kind, "later", "item1");
					expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
					for (const hex of ["FF61", "6100FF61"]) {
						await w.query(`UPDATE item1s SET version=CAST(X'${hex}' AS TEXT)`);
						await expectUntouched(w);
					}
				} finally {
					await w.close();
				}
			});
		}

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
						await w.query(
							"SELECT action FROM rb_item1_rolebook_audit WHERE action LIKE '%.revoked'",
						),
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
				for (let i = 0; i < 257; i++)
					await laterGrant(w, { id: `'é${String(i).padStart(3, "0")}'` });
				await w.query("COMMIT");
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				await w.query("UPDATE rb_item1_rolebook_owner SET subject_id=? WHERE resource_id='é256'", [
					"😀".repeat(65),
				]);
				await expectUntouched(w);
				await w.query(
					"UPDATE rb_item1_rolebook_owner SET subject_id='boss' WHERE resource_id='é256'",
				);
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
								await query(
									"SELECT resource_id FROM rb_item_rolebook_member WHERE subject_id='alice'",
								),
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
						expect(await w.query(`SELECT 1 FROM ${w.rec}action WHERE operation_id='op'`)).toEqual(
							[],
						);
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
							await query(
								`SELECT state FROM ${rec}action WHERE operation_id='op' OR state='pending'`,
							),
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
						expect(await gate.step(request("step"))).toEqual({
							status: "refused",
							reason: "unproven",
						});
						await query(
							"DELETE FROM rb_item1_rolebook_invitation WHERE invitation_id LIKE 'copy%'",
						);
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
 kind,CASE WHEN kind='revokeInvitation' THEN 'copy'||n ELSE target END,state,result_revision,event_id||n,native_fingerprint
 FROM ${rec}action CROSS JOIN seq`);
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

		const journalActor = { type: "user", id: "boss" } as const;

		async function sameOwner(w: Fixture) {
			const tenant = w.sharing.forTenant({ tenantId: "t", actor: journalActor });
			expect(
				await tenant.execute({
					kind: "transferOwnership",
					resource: { type: "item", id: "r" },
					to: journalActor,
					idempotencyKey: "noop",
					expectedSharingRevision: "0",
				}),
			).toMatchObject({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "0" });
			await w.query(`INSERT INTO ${w.rec}action
 SELECT n.tenant_id,'item',n.resource_id,'mutation',n.idempotency_key,'transfer','digest','boss',1,
 'boss',1,o.incarnation_id,'v1',0,'transferOwnership','boss','committed','0',NULL,n.idempotency_fingerprint
 FROM rb_item_rolebook_idempotency n JOIN rb_item_rolebook_owner o USING (tenant_id,resource_id)
 WHERE n.idempotency_key='noop'`);
		}

		async function journalMutation(
			w: Fixture,
			revision: number,
			kind: "transferOwnership" | "grantRole" = "transferOwnership",
		) {
			const actor = { type: "user", id: revision === 0 ? "boss" : "ben" } as const;
			const subject = { type: "user", id: revision === 0 ? "ben" : "boss" } as const;
			const tenant = w.sharing.forTenant({ tenantId: "t", actor });
			const base = {
				resource: { type: "item", id: "r" },
				idempotencyKey: `mutation-${revision}`,
				expectedSharingRevision: String(revision),
			};
			expect(
				await tenant.execute(
					kind === "transferOwnership"
						? { ...base, kind, to: subject }
						: { ...base, kind, subject, role: "viewer" },
				),
			).toMatchObject({ ok: true, code: "APPLIED", sharingRevision: String(revision + 1) });
			await w.query(
				`INSERT INTO ${w.rec}action
 SELECT n.tenant_id,'item',n.resource_id,'mutation',n.idempotency_key,n.idempotency_key,'digest',e.actor_id,1,
 e.subject_id,1,e.incarnation_id,'v1',?,?,e.subject_id,'committed',CAST(n.resulting_sharing_revision AS text),e.event_id,n.idempotency_fingerprint
 FROM rb_item_rolebook_idempotency n JOIN rb_item_rolebook_audit e USING (tenant_id,resource_id,idempotency_key)
 WHERE n.idempotency_key=?`,
				[String(revision), kind, base.idempotencyKey],
			);
		}

		async function claimOwner(w: Fixture, subject: string, revision: number) {
			await w.query(
				`INSERT INTO ${w.rec}action
 SELECT tenant_id,'item',resource_id,'mutation','claim','claim','digest',?,1,?,1,incarnation_id,'v1',?,
 'transferOwnership',?,'committed',?,NULL,'claim-fingerprint' FROM rb_item_rolebook_owner WHERE resource_id='r'`,
				[subject, subject, String(revision), subject, String(revision)],
			);
		}

		async function claimReceipt(w: Fixture) {
			await w.query(`INSERT INTO rb_item_rolebook_idempotency
 (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision)
 VALUES ('t','r','claim','claim-fingerprint',1)`);
		}

		async function lifecycleReceipt(w: Fixture, operation: "delete" | "move", revision = 0) {
			const adapter = w.adapters.get("item");
			if (!adapter) throw Error();
			const input = {
				resourceId: "r",
				actor: journalActor,
				requiredEligibleSubjects: [],
				idempotencyKey: operation,
				idempotencyFingerprint: "receipt-é",
				occurredAt: new Date(),
				expectedResourceVersion: "v1",
				expectedSharingRevision: String(revision),
			};
			const items = w.pool ? "res.items" : "items";
			const where = "WHERE tenant_id='t' AND id='r' AND version='v1' RETURNING 1";
			const result = await adapter.withLifecycleTransaction(async (tx) =>
				operation === "delete"
					? adapter.resourceDeletedInTransaction(tx as never, {
							...input,
							tenantId: "t",
							async deleteResource() {
								const deleted = await tx.query(`DELETE FROM ${items} ${where}`, []);
								return deleted.rows.length === 1 ? "applied" : "conflict";
							},
						})
					: adapter.resourceMovedInTransaction(tx as never, {
							...input,
							fromTenantId: "t",
							toTenantId: "t",
							resultingResourceVersion: "v2",
							async moveResource() {
								const moved = await tx.query(`UPDATE ${items} SET version='v2' ${where}`, []);
								return moved.rows.length === 1 ? "applied" : "conflict";
							},
						}),
			);
			expect(result).toBe("applied");
			await w.query(
				`INSERT INTO ${w.rec}action
 SELECT n.tenant_id,'item',n.resource_id,'lifecycle:' || n.operation,n.idempotency_key,'lifecycle','digest',
 'boss',1,'boss',1,e.incarnation_id,'v1',?,n.operation,'r','committed',?,e.event_id,n.idempotency_fingerprint
 FROM rb_item_rolebook_lifecycle n JOIN rb_item_rolebook_audit e USING (tenant_id,resource_id,idempotency_key)
 WHERE n.operation=?`,
				[String(revision), String(operation === "delete" ? revision : revision + 1), operation],
			);
		}

		function intentRow(w: Fixture, state: "pending" | "void", key = "reserved") {
			return w.query(
				`INSERT INTO ${w.rec}action VALUES ('t','item','r','mutation',?,'intent','digest',
 'boss',1,'ben',1,'inc','v1',0,'grantRole','ben','${state}',NULL,NULL,NULL)`,
				[key],
			);
		}

		async function refuseBoth(w: Fixture, reason: "conflict" | "unproven" | "unsupported") {
			for (const phase of ["step", "finish"] as const)
				expect(await w.gate[phase](w.request(phase))).toEqual({ status: "refused", reason });
		}

		// A retained event can outlive its native receipt. Insert the two witnesses
		// together so malformed results cannot fail merely because a receipt differs.
		async function retainedTransfer(
			w: Fixture,
			result: string,
			kind = "transferOwnership",
			version = "'v1'",
		) {
			await w.query(`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'retained',tenant_id,resource_id,'user','ben','ownership.transferred','user','boss',occurred_at,'retained',incarnation_id
 FROM rb_item_rolebook_audit WHERE action='resource.initialized'`);
			await w.query(
				`INSERT INTO ${w.rec}action
 SELECT tenant_id,'item',resource_id,'mutation','retained','retained','digest','ben',1,'boss',1,incarnation_id,
 ${version},0,?,'boss','committed',?,event_id,'fingerprint' FROM rb_item_rolebook_audit WHERE event_id='retained'`,
				[kind, result],
			);
		}

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			for (const kind of ["transferOwnership", "grantRole"] as const)
				for (const fault of ["action", "actor_type"] as const)
					run(`${dialect} rejects a mismatched ${fault} on a journaled ${kind}`, async () => {
						const w = await fixture(dialect);
						try {
							await w.initialize();
							await journalMutation(w, 0, kind);
							const transfer = kind === "transferOwnership";
							const edit =
								fault === "actor_type"
									? "actor_type='group'"
									: transfer
										? "action='member.granted'"
										: "action='ownership.transferred'";
							await w.query(
								`UPDATE rb_item_rolebook_audit SET ${edit} WHERE idempotency_key='mutation-0'`,
							);
							if (transfer && fault === "action") {
								// Hiding the transfer must not let the original owner claim revision one.
								await claimOwner(w, "boss", 1);
								await claimReceipt(w);
							}
							expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
							await refuseBoth(w, "unproven");
						} finally {
							await w.close();
						}
					});

			for (const [history, revision, owner] of [
				["transfer", 0, "boss"],
				["transfer", 1, "ben"],
				["grant", 1, "ben"],
				["grant", 2, "ben"],
				["round trip", 0, "boss"],
				["round trip", 1, "ben"],
				["round trip", 2, "boss"],
			] as const)
				for (const subject of ["boss", "ben"])
					run(
						`${dialect} ${history} ownership claim by ${subject} at revision ${revision}`,
						async () => {
							const w = await fixture(dialect);
							try {
								await w.initialize();
								await journalMutation(w, 0);
								if (history !== "transfer")
									await journalMutation(
										w,
										1,
										history === "grant" ? "grantRole" : "transferOwnership",
									);
								await claimOwner(w, subject, revision);
								expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
								if (history === "transfer" && revision === 1 && subject === "boss") {
									// Even a matching replay receipt cannot establish ownership.
									await claimReceipt(w);
									await refuseBoth(w, "unproven");
								}
								await lifecycleReceipt(w, "delete", history === "transfer" ? 1 : 2);
								expect(await w.query("SELECT 1 FROM rb_item_rolebook_idempotency")).toEqual([]);
								if (subject !== owner) await refuseBoth(w, "unproven");
								else {
									expect(await w.gate.step(w.request("step"))).toEqual({ status: "blocked" });
									expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
								}
							} finally {
								await w.close();
							}
						},
						15000,
					);

			for (const result of [
				"0",
				"01",
				"+1",
				"-1",
				" 1",
				"1\n",
				"1.0",
				"1e2",
				"9223372036854775808",
				"10000000000000000000",
				...(dialect === "sqlite" ? ["1\0x"] : []),
			])
				run(`${dialect} rejects transfer result ${JSON.stringify(result)}`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await retainedTransfer(w, result);
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				});

			for (const fault of ["kind", "subject", "type", "tied transfers", "tied origins"])
				run(`${dialect} rejects conflicting ownership evidence: ${fault}`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						if (fault === "tied origins") {
							await sameOwner(w);
							await w.query(`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'duplicate',tenant_id,resource_id,actor_type,actor_id,action,'user','ben',occurred_at,'duplicate',incarnation_id
 FROM rb_item_rolebook_audit WHERE action='resource.initialized'`);
						} else {
							await retainedTransfer(w, "1", fault === "kind" ? "grantRole" : "transferOwnership");
							if (fault === "tied transfers") {
								await journalMutation(w, 0);
								await claimOwner(w, "ben", 1);
								await lifecycleReceipt(w, "delete", 1);
							} else if (fault === "subject" || fault === "type") {
								const edit = fault === "subject" ? "subject_id='ben'" : "subject_type='group'";
								await w.query(
									`UPDATE rb_item_rolebook_audit SET ${edit} WHERE event_id='retained'`,
								);
							}
						}
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				});
		}

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			for (const kind of ["noop", "delete", "move", "pending", "void"] as const)
				run(
					`${dialect} unrelated retirement with ${kind} journal evidence`,
					async () => {
						const w = await fixture(dialect);
						try {
							await w.initialize();
							await w.initialize("other");
							await w.seed("grantRole", "other");
							const { gate, request, query, rec } = w;
							expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
							const other = { subjectId: "ben", oldM: "m-ben", operationId: "ben-leaving" };
							expect(await gate.start(request("start", other))).toEqual({ status: "blocked" });
							if (kind === "noop") await sameOwner(w);
							else if (kind === "delete" || kind === "move") await lifecycleReceipt(w, kind);
							else await intentRow(w, kind);
							if (kind === "pending") {
								await refuseBoth(w, "conflict");
								expect(await gate.finish(request("finish", other))).toEqual({
									status: "refused",
									reason: "conflict",
								});
								expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
									{ subject_id: "alice" },
								]);
								await query(`UPDATE ${rec}action SET state='void' WHERE state='pending'`);
							}
							expect(
								await Promise.all([
									gate.step(request("step")),
									gate.finish(request("finish", other)),
								]),
							).toEqual([{ status: "progress" }, { status: "retired" }]);
							expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
						} finally {
							await w.close();
						}
					},
					15000,
				);
		}

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			run(`${dialect} action identity is fixed and only pending can settle once`, async () => {
				const w = await fixture(dialect);
				try {
					const { query, rec } = w;
					const action = `${rec}action`;
					for (const values of [
						"'mutation','delete','pending',NULL,NULL,NULL",
						"'mutation','move','void',NULL,NULL,NULL",
						"'lifecycle:delete','move','committed','0','e','f'",
						"'lifecycle:move','delete','committed','0','e','f'",
						"'other','grantRole','pending',NULL,NULL,NULL",
						"'mutation','grantRole','other',NULL,NULL,NULL",
						"'mutation','grantRole','pending','0',NULL,NULL",
						"'mutation','grantRole','void',NULL,'e',NULL",
						"'mutation','grantRole','pending',NULL,NULL,'f'",
						"'mutation','grantRole','committed',NULL,'e','f'",
						"'mutation','grantRole','committed','1','e',NULL",
						"'mutation','grantRole','committed','1',NULL,'f'",
						"'mutation','transferOwnership','committed','1',NULL,'f'",
						"'lifecycle:delete','delete','committed','0',NULL,'f'",
						"'lifecycle:move','move','committed','1',NULL,'f'",
					])
						await expect(
							query(`INSERT INTO ${action}
 (tenant_id,family,resource_id,native_key,operation_id,digest,actor,actor_generation,subject_id,subject_generation,
 incarnation,version,expected_revision,target,namespace,kind,state,result_revision,event_id,native_fingerprint)
 VALUES ('t','item','r','key','op','digest','boss',1,'ben',1,'inc','v1',0,'ben',${values})`),
						).rejects.toThrow();
					await intentRow(w, "pending");
					const fixed = [
						"tenant_id",
						"family",
						"resource_id",
						"native_key",
						"operation_id",
						"digest",
						"actor",
						"subject_id",
						"incarnation",
						"version",
						"kind",
						"target",
					];
					for (const edit of [
						...fixed.map((field) => `${field}='altered'`),
						"actor_generation=2",
						"subject_generation=2",
						"expected_revision=1",
						"namespace='lifecycle:move',kind='move'",
					])
						await expect(query(`UPDATE ${action} SET state='void',${edit}`)).rejects.toThrow(
							/transition|immutable/,
						);
					await expect(query(`UPDATE ${action} SET state='pending'`)).rejects.toThrow();
					await expect(query(`UPDATE ${action} SET state='committed'`)).rejects.toThrow();
					await expect(query(`DELETE FROM ${action}`)).rejects.toThrow();
					if (w.pool) await expect(query(`TRUNCATE ${action}`)).rejects.toThrow();
					else
						await expect(
							query(`INSERT OR REPLACE INTO ${action} SELECT * FROM ${action}`),
						).rejects.toThrow(/duplicate/);
					await query(
						`UPDATE ${action} SET state='committed',result_revision='1',event_id='e',native_fingerprint='f'`,
					);
					await expect(query(`UPDATE ${action} SET event_id='other'`)).rejects.toThrow();
					await expect(
						query(
							`UPDATE ${action} SET state='void',result_revision=NULL,event_id=NULL,native_fingerprint=NULL`,
						),
					).rejects.toThrow();
					await query(
						`INSERT INTO ${action} VALUES ('t','item','r','lifecycle:move','reserved','more','digest','boss',1,'ben',1,'inc','v1',0,'move','ben','pending',NULL,NULL,NULL)`,
					);
					await query(`UPDATE ${action} SET state='void' WHERE state='pending'`);
					await expect(
						query(`UPDATE ${action} SET state='pending' WHERE state='void'`),
					).rejects.toThrow();
					await expect(
						query(`UPDATE ${action} SET state='void' WHERE state='void'`),
					).rejects.toThrow();
				} finally {
					await w.close();
				}
			});

			run(
				`${dialect} no-op requires its owner origin and exact receipt until deletion`,
				async () => {
					const w = await fixture(dialect);
					try {
						const { query, gate, request } = w;
						await w.initialize();
						await sameOwner(w);
						expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
						await query("UPDATE rb_item_rolebook_audit SET idempotency_key='noop'");
						await refuseBoth(w, "unproven");
						await query(
							"UPDATE rb_item_rolebook_audit SET idempotency_key='resource.initialized',subject_id='ben'",
						);
						await refuseBoth(w, "unproven");
						await query("UPDATE rb_item_rolebook_audit SET subject_id='boss'");
						await query("UPDATE rb_item_rolebook_idempotency SET resulting_sharing_revision=1");
						await refuseBoth(w, "unproven");
						await query("DELETE FROM rb_item_rolebook_idempotency");
						await refuseBoth(w, "unproven");
						await lifecycleReceipt(w, "delete");
						await w.initialize();
						expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
					} finally {
						await w.close();
					}
				},
				15000,
			);

			run(
				`${dialect} another incarnation's deletion cannot witness an unreceipted transfer`,
				async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await sameOwner(w);
						await w.query("DELETE FROM rb_item_rolebook_idempotency");
						await w.query("UPDATE rb_item_rolebook_owner SET incarnation_id='other'");
						await lifecycleReceipt(w, "delete");
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				},
			);

			run(
				`${dialect} lifecycle evidence must agree in both directions and stay in the tenant`,
				async () => {
					const w = await fixture(dialect);
					try {
						const { query, gate, request } = w;
						await w.initialize();
						await lifecycleReceipt(w, "move");
						expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
						for (const assignment of [
							"operation='import'",
							"operation='move',expected_sharing_revision=NULL",
							"expected_sharing_revision=-1",
							"expected_sharing_revision=1",
							"expected_sharing_revision=0,idempotency_fingerprint='other'",
						]) {
							await query(`UPDATE rb_item_rolebook_lifecycle SET ${assignment}`);
							await refuseBoth(w, assignment === "operation='import'" ? "unsupported" : "unproven");
						}
						await query(
							"UPDATE rb_item_rolebook_lifecycle SET idempotency_fingerprint='receipt-é'",
						);
						for (const assignment of [
							"to_tenant_id='u'",
							"to_tenant_id='t',actor_id='ben'",
							"actor_id='boss',action='resource.deleted'",
							"action='resource.moved',incarnation_id='wrong'",
						]) {
							await query(
								`UPDATE rb_item_rolebook_audit SET ${assignment} WHERE idempotency_key='move'`,
							);
							await refuseBoth(w, "unproven");
						}
						await query(
							"UPDATE rb_item_rolebook_audit SET incarnation_id=(SELECT incarnation_id FROM rb_item_rolebook_owner) WHERE idempotency_key='move'",
						);
						expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
						await query("DELETE FROM rb_item_rolebook_lifecycle");
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				},
				30000,
			);

			run(
				`${dialect} import receipts, unbacked lifecycle rows and missing delete events fail closed`,
				async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await w.query(
							"INSERT INTO rb_item_rolebook_import_receipt VALUES ('t','user','boss','i','load',0,'chunk','plan','digest','receipt')",
						);
						await refuseBoth(w, "unsupported");
						await w.query("DELETE FROM rb_item_rolebook_import_receipt");
						await lifecycleReceipt(w, "delete");
						await w.query(
							"INSERT INTO rb_item_rolebook_lifecycle SELECT tenant_id,resource_id,operation,'extra',idempotency_fingerprint,expected_sharing_revision,occurred_at FROM rb_item_rolebook_lifecycle",
						);
						await refuseBoth(w, "unproven");
						await w.query("DELETE FROM rb_item_rolebook_lifecycle WHERE idempotency_key='extra'");
						await w.query("DELETE FROM rb_item_rolebook_audit WHERE action='resource.deleted'");
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				},
				15000,
			);

			run(
				`${dialect} void and pending retain cleanup keys across discovery attempts`,
				async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await w.seed("grantRole");
						const { gate, request, rec, query } = w;
						expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							request("step"),
							"step",
						);
						const work = await discover(session(w.c, w.raw), m);
						if (!work) throw Error();
						await intentRow(w, "pending", work.key);
						await refuseBoth(w, "conflict");
						await query(`UPDATE ${rec}action SET state='void' WHERE state='pending'`);
						await refuseBoth(w, "conflict");
						expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
							{ subject_id: "alice" },
						]);
					} finally {
						await w.close();
					}
				},
				15000,
			);

			for (const key of ["resource.initialized", "move", "noop"])
				run(`${dialect} void intent cannot coexist with native ${key} evidence`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						if (key === "noop") {
							await sameOwner(w);
							await w.query(
								`INSERT INTO ${w.rec}action VALUES ('t','item','r','lifecycle:delete','noop','intent','digest','boss',1,'boss',1,'inc','v1',0,'delete','r','void',NULL,NULL,NULL)`,
							);
						} else {
							if (key === "move") await lifecycleReceipt(w, "move");
							await intentRow(w, "void", key);
						}
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				});
		}

		// Keep every copy byte-identical. An ordinary SQL join cannot detect the loss.
		for (const field of [
			"resource_id",
			"idempotency_key",
			"idempotency_fingerprint",
			"event_id",
			"incarnation",
			"version",
			"revision",
			"result",
			"overflow",
		] as const)
			test(`SQLite refuses invalid lifecycle ${field} even when the receipt and journal agree`, async () => {
				const w = await fixture();
				try {
					const { query, gate, request } = w;
					const id = field === "resource_id" ? invalidText : "'r'";
					const key = field === "idempotency_key" ? invalidText : "'move'";
					const fingerprint = field === "idempotency_fingerprint" ? invalidText : "'fingerprint'";
					const event = field === "event_id" ? invalidText : "'event'";
					const inc = field === "incarnation" ? invalidText : "'inc'";
					const version = field === "version" ? invalidText : "'v1'";
					const revision = field === "overflow" ? "9223372036854775807" : "0";
					const insert = query(
						`INSERT INTO rb_item_rolebook_lifecycle VALUES ('t',${id},'move',${key},${fingerprint},${field === "revision" ? "0.5" : revision},1)`,
					);
					if (field === "revision") {
						await expect(insert).rejects.toThrow(/INTEGER/);
						return;
					}
					await insert;
					await query(`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,from_tenant_id,to_tenant_id,occurred_at,idempotency_key,incarnation_id)
 VALUES (${event},'t',${id},'user','boss','resource.moved','t','t',1,${key},${inc})`);
					await query(
						`INSERT INTO rblm_rec_action VALUES ('t','item',${id},'lifecycle:move',${key},'move','digest',
 'boss',1,'boss',1,${inc},${version},${revision},'move','r','committed',?,${event},${fingerprint})`,
						[field === "result" ? "0" : "1"],
					);
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					await refuseBoth(w, "unproven");
				} finally {
					await w.close();
				}
			});

		test("SQLite checks transfer bytes beyond the first page of completions", async () => {
			const w = await fixture();
			try {
				const { query, gate, request } = w;
				await w.initialize();
				await query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<256)
 INSERT INTO rb_item_rolebook_idempotency (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision)
 SELECT 't','r','clé-' || i,'fingerprint',0 FROM seq`);
				const record = `INSERT INTO rblm_rec_action
 SELECT 't','item','r','mutation',n.idempotency_key,n.idempotency_key,'digest','boss',1,'boss',1,o.incarnation_id,
 'v1',0,'transferOwnership','boss','committed','0',NULL,n.idempotency_fingerprint
 FROM rb_item_rolebook_idempotency n JOIN rb_item_rolebook_owner o USING (tenant_id,resource_id)`;
				await query(record);
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
				await query(`INSERT INTO rb_item_rolebook_idempotency
 (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision)
 VALUES ('t','r','last',${invalidText},0)`);
				await query(`${record} WHERE n.idempotency_key='last'`);
				await refuseBoth(w, "unproven");
			} finally {
				await w.close();
			}
		});

		test("SQLite seals the transition trigger and ignores pending actions in other tenants", async () => {
			const w = await fixture("sqlite", { twoTenants: true });
			try {
				const { gate, query, request } = w;
				await query(`INSERT INTO rblm_rec_action VALUES ('u','item','r','mutation','key','intent','digest',
 'boss',1,'ben',1,'inc','v1',0,'grantRole','ben','pending',NULL,NULL,NULL)`);
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
				await query("DROP TRIGGER rblm_rec_action_transition");
				await refuseBoth(w, "unproven");
			} finally {
				await w.close();
			}
		});

		// Admit a later generation so the sealed enrollment remains unchanged. Keep a
		// matching byte-for-byte claim even for a malformed admission in restored history.
		async function laterParticipant(w: Fixture, id: string, history = replacement) {
			const { query } = w;
			await query(`UPDATE member SET tenure=${replacement} WHERE uid=?`, [id]);
			await query(`UPDATE "user" SET account=${replacement} WHERE id=?`, [id]);
			await query(
				`UPDATE rb_binding SET generation=2,membership_incarnation=${replacement},user_incarnation=${replacement} WHERE subject_id=?`,
				[id],
			);
			await query(
				`UPDATE rblm_rec_account_head SET current_u=${replacement},revision=revision+1 WHERE subject_id=?`,
				[id],
			);
			await query(`INSERT INTO rblm_rec_account_claim VALUES (?,?,${replacement},'later')`, [
				id,
				digest("account-claim", ["\uFFFDa"]),
			]);
			await query(`INSERT INTO rblm_rec_tenure_claim VALUES ('t',?,?,${replacement},2,'later')`, [
				id,
				digest("tenure-claim", ["\uFFFDa"]),
			]);
			if (history !== replacement)
				await query(`INSERT INTO rblm_rec_tenure_claim VALUES ('t',?,?,${history},2,'later')`, [
					id,
					"0".repeat(64),
				]);
			await query(
				`INSERT INTO rblm_rec_history VALUES ('t',?,2,'admit',${history},${replacement},'later','proof','offline',1,'then')`,
				[id],
			);
		}

		async function noCleanup({ query }: Fixture) {
			expect(await query("SELECT 1 FROM rblm_rec_action WHERE operation_id='op'")).toEqual([]);
			expect(
				await query("SELECT 1 FROM rb_item_rolebook_audit WHERE action='member.revoked'"),
			).toEqual([]);
			expect(await query("SELECT 1 FROM rblm_rec_history WHERE phase='retire'")).toEqual([]);
		}

		for (const id of ["boss", "alice"])
			for (const phase of ["start", "step", "finish"] as const)
				test(`SQLite checks original binding bytes for ${id} at ${phase}`, async () => {
					const w = await fixture("sqlite", { account: true });
					try {
						const { gate, request, query } = w;
						await laterParticipant(w, id);
						const scope =
							id === "boss"
								? { actorGeneration: 2n }
								: { expectedGeneration: 2n, oldM: "\uFFFDa", oldU: "\uFFFDa" };
						if (id === "boss" && phase === "step") {
							await w.initialize();
							await w.seed("grantRole");
						}
						if (phase !== "start")
							expect(await gate.start(request("start", scope))).toEqual({ status: "blocked" });
						for (const col of ["membership_incarnation", "user_incarnation"]) {
							await query(`UPDATE rb_binding SET ${col}=${invalidText} WHERE subject_id=?`, [id]);
							expect(await gate[phase](request(phase, scope))).toEqual({
								status: "refused",
								reason: "unproven",
							});
							await noCleanup(w);
							await query(
								`UPDATE rb_binding SET ${col}=CAST(X'EFBFBD61' AS TEXT) WHERE subject_id=?`,
								[id],
							);
						}
						const status =
							phase === "finish"
								? "retired"
								: phase === "step" && id === "boss"
									? "progress"
									: "blocked";
						expect(await gate[phase](request(phase, scope))).toEqual({ status });
					} finally {
						await w.close();
					}
				});

		for (const field of [
			"account head",
			"admission history",
			"job proof",
			"prior operation",
		] as const)
			test(`SQLite checks original bytes of the ${field} before cleanup`, async () => {
				const w = await fixture("sqlite", { account: true });
				try {
					const { query, request, gate } = w;
					await laterParticipant(
						w,
						"boss",
						field === "admission history" ? invalidText : replacement,
					);
					await w.initialize();
					await w.seed("grantRole");
					const scope = { actorGeneration: 2n, proof: "\uFFFDa" };
					if (field === "account head")
						await query(
							`UPDATE rblm_rec_account_head SET current_u=${invalidText},revision=revision+1 WHERE subject_id='boss'`,
						);
					if (field === "job proof" || field === "prior operation") {
						expect(await gate.start(request("start", scope))).toEqual({ status: "blocked" });
						// Model a restored pending job, retaining the exact sealed trigger.
						const [trigger] = await query(
							"SELECT sql FROM sqlite_schema WHERE name='rblm_rec_job_transition'",
						);
						await query("DROP TRIGGER rblm_rec_job_transition");
						await query(
							`UPDATE rblm_rec_job SET ${field === "job proof" ? "proof" : "operation_id"}=${invalidText}`,
						);
						await query(String(trigger?.sql));
					}
					const phases =
						field === "prior operation"
							? (["start"] as const)
							: (["start", "step", "finish"] as const);
					for (const phase of phases)
						expect(await gate[phase](request(phase, scope))).toEqual({
							status: "refused",
							reason: "unproven",
						});
					await noCleanup(w);
					expect(await query("SELECT subject_id FROM rb_item_rolebook_member")).toEqual([
						{ subject_id: "alice" },
					]);
				} finally {
					await w.close();
				}
			});

		test("SQLite reconciliation tables have no hidden replacement key", async () => {
			const w = await fixture();
			try {
				const { query, gate, request } = w;
				await query("PRAGMA recursive_triggers=OFF");
				await intentRow(w, "pending");
				await query("UPDATE rblm_rec_action SET state='void'");
				await expect(
					query(`INSERT OR REPLACE INTO rblm_rec_action
 (rowid,tenant_id,family,resource_id,namespace,native_key,operation_id,digest,actor,actor_generation,subject_id,subject_generation,
 incarnation,version,expected_revision,kind,target,state)
 SELECT rowid,'t','item','r','mutation','other','other','digest','boss',1,'ben',1,'inc','v1',0,'grantRole','ben','pending' FROM rblm_rec_action`),
				).rejects.toThrow(/rowid/);
				await expect(
					query("INSERT OR REPLACE INTO rblm_rec_action SELECT * FROM rblm_rec_action"),
				).rejects.toThrow(/duplicate/);
				await expect(query("UPDATE rblm_rec_action SET state='pending'")).rejects.toThrow(
					/transition/,
				);
				expect(await query("SELECT native_key,state FROM rblm_rec_action")).toEqual([
					{ native_key: "reserved", state: "void" },
				]);
				expect(
					await query(
						"SELECT name FROM pragma_table_list WHERE name GLOB 'rblm_rec_*' AND wr=1 AND strict=1",
					),
				).toHaveLength(9);
				expect(
					await query(
						`SELECT name FROM pragma_index_list('rblm_rec_job') WHERE "unique"=1 AND partial=1`,
					),
				).toEqual([{ name: "rblm_rec_job_one_pending" }]);
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				await expect(
					query(
						`INSERT OR REPLACE INTO rblm_rec_job SELECT tenant_id,subject_id,old_generation,origin,'other',fingerprint,intent,old_m,old_u,next_m,next_u,proof,actor,actor_generation,state,revision,started_at FROM rblm_rec_job`,
					),
				).rejects.toThrow(/duplicate/);
			} finally {
				await w.close();
			}
		});

		for (const [hex, valid] of [
			["FF61", false],
			["7600FF", false],
			["EFBFBD61", true],
			["760061", true],
		] as const)
			test(`SQLite validates retained event version bytes ${hex}`, async () => {
				const w = await fixture();
				try {
					const { gate, request, query } = w;
					await w.initialize();
					await retainedTransfer(w, "1", "transferOwnership", `CAST(X'${hex}' AS TEXT)`);
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					if (valid) {
						expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
						expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
					} else {
						await refuseBoth(w, "unproven");
						await noCleanup(w);
					}
					expect(
						await query(
							"SELECT hex(version) AS bytes FROM rblm_rec_action WHERE event_id='retained'",
						),
					).toEqual([{ bytes: hex }]);
				} finally {
					await w.close();
				}
			});

		for (const field of ["operation_id", "digest", "target", "kind"])
			test(`SQLite checks committed ${field} bytes before retirement`, async () => {
				const w = await fixture();
				try {
					const { gate, request, query } = w;
					await w.initialize();
					await journalMutation(w, 0, "grantRole");
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					const [guard] = await query(
						"SELECT sql FROM sqlite_schema WHERE name='rblm_rec_action_transition'",
					);
					for (const value of [invalidText, field === "kind" ? "'grantRole'" : replacement]) {
						await query("DROP TRIGGER rblm_rec_action_transition");
						await query(`UPDATE rblm_rec_action SET ${field}=${value}`);
						await query(String(guard?.sql));
						if (value === invalidText) {
							await refuseBoth(w, "unproven");
							await noCleanup(w);
						} else {
							expect(await gate.step(request("step"))).toEqual({ status: "blocked" });
							expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
						}
					}
				} finally {
					await w.close();
				}
			});

		test("SQLite checks retained cleanup before touching the second grant", async () => {
			const w = await fixture();
			try {
				const { query, gate, request } = w;
				for (const id of ["a", "b"]) {
					await w.initialize(id);
					await w.seed("grantRole", id);
				}
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				expect(await gate.step(request("step"))).toEqual({ status: "progress" });
				expect(
					await query(
						"UPDATE rb_item_rolebook_audit SET action=CAST(X'80' AS TEXT) WHERE action='member.revoked' RETURNING resource_id",
					),
				).toEqual([{ resource_id: "a" }]);
				const step = await gate.step(request("step"));
				const finish = await gate.finish(request("finish"));
				const grants = await query("SELECT resource_id,subject_id FROM rb_item_rolebook_member");
				const refused = { status: "refused", reason: "unproven" } as const;
				expect({ step, finish, grants }).toEqual({
					step: refused,
					finish: refused,
					grants: [{ resource_id: "b", subject_id: "alice" }],
				});
			} finally {
				await w.close();
			}
		});

		async function cleanOne(w: Fixture, kind: "grantRole" | "issueInvitation") {
			await w.initialize();
			await w.seed(kind);
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
		}

		for (const field of ["action", "subject_id", "subject_type", "invitation_id"])
			test(`SQLite refuses truncated retained cleanup ${field} at retirement`, async () => {
				const w = await fixture();
				try {
					await cleanOne(w, "grantRole");
					await w.query(
						`UPDATE rb_item_rolebook_audit SET ${field}=CAST(X'61C2' AS TEXT) WHERE action='member.revoked'`,
					);
					expect(await w.gate.finish(w.request("finish"))).toEqual({
						status: "refused",
						reason: "unproven",
					});
				} finally {
					await w.close();
				}
			});

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			for (const [action, edit] of [
				["member.revoked", "action='member.granted'"],
				["member.revoked", "subject_id='ben'"],
				["member.revoked", "subject_type='group'"],
				["member.revoked", "invitation_id='unexpected'"],
				["invitation.revoked", "action='invitation.issued'"],
				["invitation.revoked", "invitation_id='other'"],
			] as const)
				run(`${dialect} rejects retained cleanup ${action} with ${edit}`, async () => {
					const w = await fixture(dialect);
					try {
						const invitation = action === "invitation.revoked";
						await cleanOne(w, invitation ? "issueInvitation" : "grantRole");
						// The journal must still prove revocation after settled invitations are pruned.
						if (invitation) await w.query("DELETE FROM rb_item_rolebook_invitation");
						expect(
							await w.query(
								`UPDATE rb_item_rolebook_audit SET ${edit} WHERE action=? RETURNING 1`,
								[action],
							),
						).toHaveLength(1);
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				});

			for (const action of ["member.revoked", "invitation.revoked"])
				run(`${dialect} rejects a false revocation ${action} for a grant`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await journalMutation(w, 0, "grantRole");
						await w.query(
							"UPDATE rb_item_rolebook_audit SET action=? WHERE action='member.granted'",
							[action],
						);
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						await refuseBoth(w, "unproven");
					} finally {
						await w.close();
					}
				});
		}

		for (const field of ["actor", "subject_id"])
			test(`SQLite checks committed participant ${field} even when admission bytes match`, async () => {
				const w = await fixture();
				try {
					const { query, gate, request } = w;
					await admitLater(w, invalidText);
					const actor = field === "actor" ? invalidText : "'boss'";
					const subject = field === "subject_id" ? invalidText : "'ben'";
					await query(`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 VALUES ('event','t','r','user',${actor},'member.granted','user',${subject},1,'grant','inc')`);
					await query(`INSERT INTO rblm_rec_action VALUES ('t','item','r','mutation','grant','seed','digest',
 ${actor},${field === "actor" ? 2 : 1},${subject},${field === "subject_id" ? 2 : 1},'inc','v1',0,
 'grantRole','ben','committed','1','event','fingerprint')`);
					expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
					await refuseBoth(w, "unproven");
				} finally {
					await w.close();
				}
			});

		test("SQLite checks retained audit bytes across a page of tied event IDs", async () => {
			const w = await fixture();
			try {
				const { query, gate, request } = w;
				await query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<257)
 INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,occurred_at,idempotency_key)
 SELECT 'event','t',printf('r%03d',i),'user','boss','resource.initialized',1,'init' FROM seq`);
				expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
				for (const value of [invalidText, replacement]) {
					await query(
						`UPDATE rb_item_rolebook_audit SET subject_id=${value} WHERE resource_id='r257'`,
					);
					if (value === invalidText) await refuseBoth(w, "unproven");
					else expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
				}
			} finally {
				await w.close();
			}
		});

		for (const field of [
			"event_id",
			"resource_id",
			"actor_type",
			"actor_id",
			"idempotency_key",
			"incarnation_id",
			"subject_type",
			"subject_id",
			"invitation_id",
			"from_tenant_id",
			"to_tenant_id",
			"source",
			"plan_digest",
			"lineage_direct",
			"lineage_witness",
		])
			test(`SQLite checks retained audit ${field} on initialization without a journal row`, async () => {
				const w = await fixture();
				try {
					await w.initialize();
					expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
					await w.query(`UPDATE rb_item_rolebook_audit SET ${field}=${invalidText}`);
					await refuseBoth(w, "unproven");
				} finally {
					await w.close();
				}
			});

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			run(
				`${dialect} proves 10000 committed events without a correlated table scan`,
				async () => {
					const w = await fixture(dialect);
					try {
						const { query, rec, pool } = w;
						await retainedPairs(w, 10000);
						await query("ANALYZE rb_item_rolebook_audit");
						await query(`ANALYZE ${rec}action`);
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							w.request("step"),
							"step",
						);
						// Explain the actual forward and reverse proofs, including their bound values.
						const plans: string[] = [];
						const s = session(w.c, async (sql, values) => {
							if (
								sql.startsWith("SELECT 1 FROM") &&
								sql.includes("x.state='committed'") &&
								sql.includes("NOT EXISTS") &&
								/rolebook_(audit|idempotency|lifecycle)" [en] WHERE/.test(sql)
							) {
								const rows = await w.raw(
									(pool ? "EXPLAIN (COSTS OFF) " : "EXPLAIN QUERY PLAN ") + sql,
									values,
								);
								plans.push(rows.map((r) => r.detail ?? r["QUERY PLAN"]).join("\n"));
							}
							return w.raw(sql, values);
						});
						const start = performance.now();
						expect(await discover(s, m)).toBeUndefined();
						expect(performance.now() - start).toBeLessThan(3000);
						expect(plans).toHaveLength(5);
						for (const plan of plans) {
							if (pool) {
								expect(plan).toContain("Anti Join");
								expect(plan).toMatch(/Hash (Right )?Anti Join|Index (Only )?Scan/);
								expect(plan).not.toContain("SubPlan");
							} else {
								// A single outer scan is fine. Each inner lookup must use a resource key.
								const inner = plan.split("CORRELATED SCALAR SUBQUERY")[1];
								expect(inner).toMatch(/SEARCH [xen] USING .*tenant_id=\?.*resource_id=\?/);
								expect(inner).not.toContain("SCAN ");
							}
						}
					} finally {
						await w.close();
					}
				},
				15000,
			);

			for (const length of [129, 256])
				run(
					`${dialect} accepts ${length} UTF-16 units on initialization and cleanup events`,
					async () => {
						const w = await fixture(dialect);
						try {
							const { gate, request, query } = w;
							await w.initialize();
							const suffix = "😀".repeat(Math.floor((length - 1) / 2)).padEnd(length - 1, "x");
							await query("UPDATE rb_item_rolebook_audit SET event_id=?", [`i${suffix}`]);
							await w.seed("grantRole");
							expect(await gate.start(request("start"))).toEqual({ status: "blocked" });
							const m = authenticate(
								w.issuer,
								w.c.deploymentId,
								w.seal.epoch,
								request("step"),
								"step",
							);
							const s = session(w.c, w.raw);
							const work = await discover(s, m);
							if (!work) throw Error();
							expect(
								await w.sharing.forTenant({ tenantId: "t", actor: journalActor }).execute({
									kind: "revokeMember",
									resource: { type: "item", id: work.id },
									subject: { type: "user", id: work.target },
									idempotencyKey: work.key,
									expectedSharingRevision: work.revision,
								}),
							).toMatchObject({ ok: true, code: "APPLIED", sharingRevision: "2" });
							const update =
								"UPDATE rb_item_rolebook_audit SET event_id=? WHERE action='member.revoked'";
							await query(update, [`${"😀".repeat(128)}x`]);
							await expect(complete(w, s, m, work, "2")).rejects.toMatchObject({
								reason: "unproven",
							});
							expect(await query(`SELECT 1 FROM ${w.rec}action WHERE operation_id='op'`)).toEqual(
								[],
							);
							await query(update, [`e${suffix}`]);
							await complete(w, s, m, work, "2");
							expect(
								await query(`SELECT event_id FROM ${w.rec}action WHERE operation_id='op'`),
							).toEqual([{ event_id: `e${suffix}` }]);
							expect(await gate.finish(request("finish"))).toEqual({ status: "retired" });
						} finally {
							await w.close();
						}
					},
				);

			run(`${dialect} refuses invalid initialization event IDs without a journal row`, async () => {
				const w = await fixture(dialect);
				try {
					await w.initialize();
					expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
					for (const value of [
						"''",
						`'${"😀".repeat(128)}x'`,
						...(w.pool
							? ["chr(65279)||'id'"]
							: ["char(65279)||'id'", "'a'||char(0)||'b'", invalidText]),
					]) {
						await w.query(`UPDATE rb_item_rolebook_audit SET event_id=${value}`);
						await refuseBoth(w, "unproven");
					}
				} finally {
					await w.close();
				}
			});
		}

		async function secondGrant(w: Fixture) {
			await w.initialize("later", "item1");
			await w.seed("grantRole", "later", "item1");
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
		}

		async function checkSecondGrant(w: Fixture) {
			expect(await w.query("SELECT subject_id FROM rb_item1_rolebook_member")).toEqual([
				{ subject_id: "alice" },
			]);
			expect(
				await w.query("SELECT 1 FROM rb_item1_rolebook_audit WHERE action='member.revoked'"),
			).toEqual([]);
		}

		// A pruned first family can have only the committed action and its event left.
		// Exercise both directions of the proof before allowing unrelated cleanup.
		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			for (const [kind, action, edit] of [
				["grantRole", "member.granted", "action='member.role_changed'"],
				["grantRole", "member.granted", "subject_id='ben'"],
				["grantRole", "member.granted", "subject_type='group'"],
				["grantRole", "member.granted", "invitation_id='bad'"],
				["grantRole", "member.granted", "from_tenant_id='t'"],
				["changeRole", "member.role_changed", "action='member.granted'"],
				["leave", "member.left", "subject_id='ben'"],
				["transferOwnership", "ownership.transferred", "invitation_id='bad'"],
				["issueInvitation", "invitation.issued", "subject_type='user',subject_id='ben'"],
				["consumeInvitation", "invitation.consumed", "invitation_id=NULL"],
				["acceptInvitation", "invitation.consumed", "subject_id='ben'"],
				["revokeInvitation", "invitation.revoked", "subject_type='user',subject_id='ben'"],
				["delete", "resource.deleted", "to_tenant_id='t'"],
				["move", "resource.moved", "invitation_id='bad'"],
			] as const)
				run(`${dialect} retained ${kind} blocks the next family on ${edit}`, async () => {
					const w = await fixture(dialect, { families: 2 });
					try {
						const { query } = w;
						if (kind === "delete" || kind === "move") {
							await w.initialize();
							await lifecycleReceipt(w, kind);
						} else {
							const actor = kind === "leave" ? "alice" : "boss";
							const anonymous = kind === "issueInvitation" || kind === "revokeInvitation";
							await query(
								`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,invitation_id,occurred_at,idempotency_key,incarnation_id)
 VALUES ('event','t','r','user',?,?,${anonymous ? "NULL,NULL" : "'user','alice'"},
 ${action.startsWith("invitation.") ? "'invite'" : "NULL"},${w.pool ? "CURRENT_TIMESTAMP" : "1"},'key','inc')`,
								[actor, action],
							);
							await query(
								`INSERT INTO ${w.rec}action VALUES ('t','item','r','mutation','key','seed','digest',?,1,
 'alice',1,'inc','v1',0,?,'invite','committed','1','event','fingerprint')`,
								[actor, kind],
							);
						}
						await secondGrant(w);
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							w.request("step"),
							"step",
						);
						expect((await discover(session(w.c, w.raw), m))?.family.family).toBe("item1");
						expect(
							await query(`UPDATE rb_item_rolebook_audit SET ${edit} WHERE action=? RETURNING 1`, [
								action,
							]),
						).toHaveLength(1);
						await refuseBoth(w, "unproven");
						await checkSecondGrant(w);
					} finally {
						await w.close();
					}
				});

			for (const [kind, edit] of [
				["issueInvitation", "subject_type='user',subject_id='ben'"],
				["issueInvitation", "from_tenant_id='t'"],
				["grantRole", "to_tenant_id='t'"],
			] as const)
				run(`${dialect} refuses cleanup completion for ${kind} with ${edit}`, async () => {
					const w = await fixture(dialect, { families: 2 });
					try {
						await w.initialize();
						await w.seed(kind);
						await secondGrant(w);
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							w.request("step"),
							"step",
						);
						const s = session(w.c, w.raw);
						const work = await discover(s, m);
						if (!work || work.family.family !== "item") throw Error();
						const base = {
							resource: { type: "item", id: work.id },
							idempotencyKey: work.key,
							expectedSharingRevision: work.revision,
						};
						expect(
							await w.sharing
								.forTenant({ tenantId: "t", actor: journalActor })
								.execute(
									work.kind === "revokeInvitation"
										? { ...base, kind: work.kind, invitationId: work.target }
										: { ...base, kind: work.kind, subject: { type: "user", id: work.target } },
								),
						).toMatchObject({ ok: true, code: "APPLIED", sharingRevision: "2" });
						expect(
							await w.query(
								`UPDATE rb_item_rolebook_audit SET ${edit} WHERE idempotency_key=? RETURNING 1`,
								[work.key],
							),
						).toHaveLength(1);
						await expect(complete(w, s, m, work, "2")).rejects.toMatchObject({
							reason: "unproven",
						});
						expect(await w.query(`SELECT 1 FROM ${w.rec}action WHERE operation_id='op'`)).toEqual(
							[],
						);
						expect(
							await w.query(`SELECT 1 FROM ${w.rec}invitation WHERE settlement IS NOT NULL`),
						).toEqual([]);
						await checkSecondGrant(w);
					} finally {
						await w.close();
					}
				});
		}

		// Use the same values in all matching rows, including the admission history, so
		// a missing witness cannot mask a missing length check.
		for (const field of [
			"resource_id",
			"incarnation",
			"operation_id",
			"actor",
			"subject_id",
			"target",
			"audit resource_id",
			"audit incarnation_id",
		])
			test(`retained identifier parity for ${field}`, async () => {
				const valid = "x".repeat(128);
				const long = `${valid}x`;
				for (const dialect of ["sqlite", "postgres"] as const) {
					if (dialect === "postgres" && !SETUP_CAPS.createdb) continue;
					const w = await fixture(dialect, { otherUser: valid });
					try {
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							w.request("step"),
							"step",
						);
						if (field === "actor" || field === "subject_id") await admitLater(w, `'${long}'`);
						await w.offline(async (raw) => {
							const s = session(w.c, raw);
							for (const value of [valid, long]) {
								await s.q("SAVEPOINT evidence", []);
								const id = (column: string) => (field === column ? value : valid);
								const init = field.startsWith("audit ");
								const resource = id(init ? "audit resource_id" : "resource_id");
								const incarnation = id(init ? "audit incarnation_id" : "incarnation");
								const event = "e".repeat(256);
								await s.q(
									`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 VALUES (?,'t',?,'user',?,?,'user',?,${w.pool ? "CURRENT_TIMESTAMP" : "1"},'key',?)`,
									[
										event,
										resource,
										id("actor"),
										init ? "resource.initialized" : "member.granted",
										id("subject_id"),
										incarnation,
									],
								);
								if (!init)
									await s.q(
										`INSERT INTO ${w.rec}action VALUES ('t','item',?,'mutation','key',?,'digest',?,?,?,?,
 ?,'v1',0,'grantRole',?,'committed','1',?,'fingerprint')`,
										[
											resource,
											id("operation_id"),
											id("actor"),
											id("actor") === long ? "2" : "1",
											id("subject_id"),
											id("subject_id") === long ? "2" : "1",
											incarnation,
											id("target"),
											event,
										],
									);
								if (value === valid) expect(await discover(s, m)).toBeUndefined();
								else await expect(discover(s, m)).rejects.toMatchObject({ reason: "unproven" });
								await s.q("ROLLBACK TO evidence", []);
							}
						});
					} finally {
						await w.close();
					}
				}
			});

		async function retainedPairs(w: Fixture, count: number, resource = "'r'||i") {
			await w.query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<${count})
 INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'event'||i,'t',${resource},'user','boss','member.granted','user','ben',${w.pool ? "CURRENT_TIMESTAMP" : "1"},'grant'||i,'inc' FROM seq`);
			await w.query(`INSERT INTO ${w.rec}action
 SELECT tenant_id,'item',resource_id,'mutation',idempotency_key,idempotency_key,'digest','boss',1,'ben',1,incarnation_id,
 'v1',0,'grantRole','ben','committed','1',event_id,'fingerprint' FROM rb_item_rolebook_audit`);
		}

		test("SQLite retained keysets seek across replacement and astral page boundaries", async () => {
			const w = await fixture();
			try {
				// UTF-16 sorts the last two pages in reverse. Each resource has 256 keys.
				await retainedPairs(
					w,
					768,
					"CASE WHEN i<=256 THEN 'a' WHEN i<=512 THEN '\uFFFD' ELSE '😀' END",
				);
				const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, w.request("step"), "step");
				const plans = new Map<string, string>();
				const cursors: string[] = [];
				const s = session(w.c, async (sql, values) => {
					if (sql.includes("LIMIT 256") && /"(rblm_rec_action|rb_item_rolebook_audit)"/.test(sql)) {
						const rows = await w.raw(`EXPLAIN QUERY PLAN ${sql}`, values);
						plans.set(sql, rows.map((r) => r.detail).join("\n"));
						const scope = sql.includes("rblm_rec_action") ? 2 : 1;
						if (values.length > scope) cursors.push(String(values[scope]));
					}
					return w.raw(sql, values);
				});
				expect(await discover(s, m)).toBeUndefined();
				expect(plans.size).toBe(4);
				for (const plan of plans.values()) {
					expect(plan).toMatch(/SEARCH .* USING (PRIMARY KEY|.*INDEX)/);
					expect(plan).not.toMatch(/SCAN |USE TEMP B-TREE/);
				}
				expect(cursors).toEqual(["a", "\uFFFD", "😀", "a", "\uFFFD", "😀"]);
			} finally {
				await w.close();
			}
		});

		test("SQLite retained pairs retire within the deadline at 10k, 40k and 80k", async () => {
			const times: number[] = [];
			for (const count of [10000, 40000, 80000]) {
				const w = await fixture();
				try {
					await retainedPairs(w, count);
					expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
					const start = performance.now();
					const result = await w.gate.finish(w.request("finish"));
					times.push(performance.now() - start);
					expect(result).toEqual({ status: "retired" });
				} finally {
					await w.close();
				}
			}
			const [small, medium, large] = times as [number, number, number];
			expect(medium).toBeLessThan(small * 7 + 250);
			expect(large).toBeLessThan(medium * 3 + 250);
			expect(large).toBeLessThan(12000);
		}, 40000);

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			run(`${dialect} proves settled invitations after resource deletion`, async () => {
				const w = await fixture(dialect, { families: 2 });
				try {
					await w.initialize("other", "item1");
					await w.seed("grantRole", "other", "item1");
					await cleanOne(w, "issueInvitation");
					await lifecycleReceipt(w, "delete", 2);
					expect(await w.query("SELECT 1 FROM rb_item_rolebook_invitation")).toEqual([]);
					const m = authenticate(
						w.issuer,
						w.c.deploymentId,
						w.seal.epoch,
						w.request("step"),
						"step",
					);
					expect((await discover(session(w.c, w.raw), m))?.family.family).toBe("item1");
					const [link] = await w.query(`SELECT invitation_id FROM ${w.rec}invitation`);
					for (const action of ["invitation.issued", "invitation.revoked"]) {
						const update =
							"UPDATE rb_item_rolebook_audit SET invitation_id=? WHERE action=? RETURNING 1";
						expect(await w.query(update, ["different", action])).toHaveLength(1);
						await refuseBoth(w, "unproven");
						await checkSecondGrant(w);
						await w.query(update, [String(link?.invitation_id), action]);
					}
				} finally {
					await w.close();
				}
			});

			for (const fault of ["none", "generation", "creator"])
				run(`${dialect} former-owner viewer grant with ${fault} fault`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize("r", "item", "t", "alice");
						expect(
							await w.sharing
								.forTenant({ tenantId: "t", actor: { type: "user", id: "alice" } })
								.execute({
									kind: "transferOwnership",
									resource: { type: "item", id: "r" },
									to: journalActor,
									formerOwnerRole: "viewer",
									idempotencyKey: "transfer",
									expectedSharingRevision: "0",
								}),
						).toMatchObject({ ok: true, code: "APPLIED" });
						await w.query(
							`INSERT INTO ${w.rec}action
 SELECT n.tenant_id,'item',n.resource_id,'mutation',n.idempotency_key,'transfer','digest',e.actor_id,?,e.subject_id,1,
 e.incarnation_id,'v1',0,'transferOwnership','boss','committed','1',e.event_id,n.idempotency_fingerprint
 FROM rb_item_rolebook_idempotency n JOIN rb_item_rolebook_audit e USING (tenant_id,resource_id,idempotency_key)`,
							[fault === "generation" ? "2" : "1"],
						);
						expect(
							await w.query("SELECT subject_id,created_by_id,role FROM rb_item_rolebook_member"),
						).toEqual([{ subject_id: "alice", created_by_id: "alice", role: "viewer" }]);
						if (fault === "creator")
							await w.query("UPDATE rb_item_rolebook_member SET created_by_id='ben'");
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						if (fault === "none") {
							const m = authenticate(
								w.issuer,
								w.c.deploymentId,
								w.seal.epoch,
								w.request("step"),
								"step",
							);
							await expect(
								discover(session(w.c, w.raw), { ...m, expectedGeneration: 2n }),
							).rejects.toMatchObject({ reason: "unproven" });
							expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
							expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
							expect(await w.query("SELECT 1 FROM rb_item_rolebook_member")).toEqual([]);
						} else {
							await refuseBoth(w, "unproven");
							expect(await w.query("SELECT 1 FROM rb_item_rolebook_member")).toHaveLength(1);
						}
					} finally {
						await w.close();
					}
				});
			for (const kind of ["issueInvitation", "consumeInvitation", "acceptInvitation"])
				run(`${dialect} token-safe retained IDs for ${kind}`, async () => {
					const w = await fixture(dialect);
					try {
						const issue = kind === "issueInvitation";
						await w.query(
							`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,invitation_id,occurred_at,idempotency_key,incarnation_id)
 VALUES ('event','t','r','user','boss',?,${issue ? "NULL,NULL" : "'user','alice'"},?,${w.pool ? "CURRENT_TIMESTAMP" : "1"},'key','inc')`,
							[issue ? "invitation.issued" : "invitation.consumed", "😀".repeat(64)],
						);
						await w.query(
							`INSERT INTO ${w.rec}action VALUES ('t','item','r','mutation','key','seed','digest','boss',1,
 'alice',1,'inc','v1',0,?,'invite','committed','1','event','fingerprint')`,
							[kind],
						);
						await checkRetainedIds(w);
					} finally {
						await w.close();
					}
				});
		}
		async function checkRetainedIds(w: Fixture) {
			expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
			const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, w.request("step"), "step");
			expect(await discover(session(w.c, w.raw), m)).toBeUndefined();
			for (const id of ["a.b", "x".repeat(129), "", `${"😀".repeat(64)}x`]) {
				await w.query("UPDATE rb_item_rolebook_audit SET invitation_id=?", [id]);
				await refuseBoth(w, "unproven");
			}
			// Construct the BOM in SQL so the driver cannot strip it on input.
			await w.query(
				`UPDATE rb_item_rolebook_audit SET invitation_id=${w.pool ? "chr" : "char"}(65279)||'id'`,
			);
			await refuseBoth(w, "unproven");
			if (!w.pool) {
				for (const value of ["'a'||char(0)||'b'", invalidText]) {
					await w.query(`UPDATE rb_item_rolebook_audit SET invitation_id=${value}`);
					await refuseBoth(w, "unproven");
				}
			}
			await w.query("UPDATE rb_item_rolebook_audit SET invitation_id=?", ["x".repeat(128)]);
			expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
		}

		async function consumeIssued(
			w: Fixture,
			kind: "acceptInvitation" | "consumeInvitation",
			actor = "alice",
			subject = "alice",
			actorGeneration = 1,
			subjectGeneration = 1,
		) {
			const token = await w.seed("issueInvitation");
			if (!token) throw Error("missing issued token");
			expect(
				await w.sharing.forTenant({ tenantId: "t", actor: { type: "user", id: "alice" } }).execute({
					kind: "acceptInvitation",
					resource: { type: "item", id: "r" },
					token,
					idempotencyKey: "accept",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			// Keep the event and committed action consistent with each other, even when
			// they disagree with the original recipient retained across deletion.
			await w.query(
				"UPDATE rb_item_rolebook_audit SET actor_id=?,subject_id=? WHERE action='invitation.consumed'",
				[actor, subject],
			);
			await w.query(
				`INSERT INTO ${w.rec}action
 SELECT n.tenant_id,'item',n.resource_id,'mutation',n.idempotency_key,'accept','digest',e.actor_id,?,e.subject_id,?,
 e.incarnation_id,'v1',1,?,e.invitation_id,'committed','2',e.event_id,n.idempotency_fingerprint
 FROM rb_item_rolebook_idempotency n JOIN rb_item_rolebook_audit e USING (tenant_id,resource_id,idempotency_key)
 WHERE e.action='invitation.consumed'`,
				[String(actorGeneration), String(subjectGeneration), kind],
			);
			await w.query(
				`UPDATE ${w.rec}invitation SET settlement=(SELECT event_id FROM rb_item_rolebook_audit WHERE action='invitation.consumed')`,
			);
		}

		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			for (const [fault, kind, actor, subject, ag, sg] of [
				["none", "consumeInvitation", "alice", "alice", 1, 1],
				["none", "acceptInvitation", "alice", "alice", 1, 1],
				["recipient", "consumeInvitation", "ben", "ben", 1, 1],
				["generation", "acceptInvitation", "alice", "alice", 2, 2],
				["actor", "acceptInvitation", "ben", "alice", 1, 1],
				["actor generation", "consumeInvitation", "alice", "alice", 2, 1],
				["subject generation", "consumeInvitation", "alice", "alice", 1, 2],
			] as const)
				run(
					`${dialect} retained settlement for ${kind} after deletion, fault ${fault}`,
					async () => {
						const w = await fixture(dialect);
						try {
							await w.initialize();
							await consumeIssued(w, kind, actor, subject, ag, sg);
							await lifecycleReceipt(w, "delete", 2);
							expect(await w.query("SELECT 1 FROM rb_item_rolebook_invitation")).toEqual([]);
							// Both generations are admitted. Retire a different user so the
							// participant check cannot mask an invalid settlement.
							await w.query(`UPDATE ${w.app}member SET tenure='later' WHERE uid='alice'`);
							await w.query(
								`UPDATE ${w.app}rb_binding SET generation=2,membership_incarnation='later' WHERE subject_id='alice'`,
							);
							await w.query(
								`INSERT INTO ${w.rec}tenure_claim VALUES ('t','alice',?,'later',2,'later')`,
								[digest("tenure-claim", ["later"])],
							);
							await w.query(
								`INSERT INTO ${w.rec}history VALUES ('t','alice',2,'admit','later',NULL,'later','proof','offline',1,'then')`,
							);
							const other = { subjectId: "ben", oldM: "m-ben" };
							expect(await w.gate.start(w.request("start", other))).toEqual({ status: "blocked" });
							if (fault === "none") {
								expect(await w.gate.finish(w.request("finish", other))).toEqual({
									status: "retired",
								});
							} else {
								for (const phase of ["step", "finish"] as const)
									expect(await w.gate[phase](w.request(phase, other))).toEqual({
										status: "refused",
										reason: "unproven",
									});
							}
						} finally {
							await w.close();
						}
					},
				);

			for (const state of ["open", "revoked", "consumed"] as const)
				run(`${dialect} native settlement principals on ${state} invitations`, async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						if (state === "consumed") await consumeIssued(w, "acceptInvitation");
						else await w.seed("issueInvitation");
						expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
						if (state === "revoked")
							expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
						for (const transition of ["revoked", "consumed"]) {
							for (const [field, wrong, valid] of [
								["type", "team", "user"],
								["id", "ben", state === "revoked" ? "boss" : "alice"],
							] as const) {
								const column = `${transition}_by_${field}`;
								await w.query(`UPDATE rb_item_rolebook_invitation SET ${column}=?`, [wrong]);
								await refuseBoth(w, "unproven");
								if (transition === state) {
									await w.query(`UPDATE rb_item_rolebook_invitation SET ${column}=NULL`);
									await refuseBoth(w, "unproven");
									await w.query(`UPDATE rb_item_rolebook_invitation SET ${column}=?`, [valid]);
								} else await w.query(`UPDATE rb_item_rolebook_invitation SET ${column}=NULL`);
							}
						}
						if (state !== "revoked")
							expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
						expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
					} finally {
						await w.close();
					}
				});
		}

		const uuidTenant = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
		const pgRun = test.skipIf(!SETUP_CAPS.createdb);
		pgRun("PostgreSQL requires canonical UUID evidence", async () => {
			const w = await fixture("postgres", { uuidTenant });
			try {
				const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, w.request("step"), "step");
				const s = session(w.c, w.raw);
				for (const id of [uuidTenant.toUpperCase(), "invalid"]) {
					await expect(discover(s, { ...m, tenantId: id })).rejects.toMatchObject({
						reason: "unproven",
					});
					await w.offline(async (raw) => {
						const tx = session(w.c, raw);
						for (const relation of ["action", "invitation"]) {
							await tx.q("SAVEPOINT evidence", []);
							await tx.q(
								relation === "action"
									? `INSERT INTO ${w.rec}action VALUES (?,'item',?,'mutation','key','seed','digest','boss',1,'alice',1,'inc','v1',0,'grantRole','alice','committed','1','e','fp')`
									: `INSERT INTO ${w.rec}invitation VALUES (?,'item',?,'inc','inv','boss',1,'alice',1,'key','e')`,
								[uuidTenant, id],
							);
							await expect(discover(tx, m)).rejects.toMatchObject({ reason: "unproven" });
							await tx.q("ROLLBACK TO evidence", []);
						}
					});
				}
				// Exercise the same casts through the live grant and invitation witnesses.
				const grant = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
				const invite = "cccccccc-cccc-cccc-cccc-cccccccccccc";
				await w.initialize(grant);
				await w.seed("grantRole", grant);
				await w.initialize(invite);
				await w.seed("issueInvitation", invite);
				expect(await w.gate.start(w.request("start"))).toEqual({ status: "blocked" });
				for (let i = 0; i < 2; i++)
					expect(await w.gate.step(w.request("step"))).toEqual({ status: "progress" });
				expect(await w.gate.finish(w.request("finish"))).toEqual({ status: "retired" });
			} finally {
				await w.close();
			}
		});

		for (const count of [10000, 32000])
			pgRun(
				`PostgreSQL probes native UUID keys for ${count} retained pairs`,
				async () => {
					const w = await fixture("postgres", { uuidTenant });
					try {
						await w.query(
							`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'event'||i,?,md5(i::text)::uuid,'user','boss','member.granted','user','ben',CURRENT_TIMESTAMP,'grant'||i,'inc' FROM generate_series(1,${count}) i`,
							[uuidTenant],
						);
						await w.query(`INSERT INTO ${w.rec}action
 SELECT tenant_id::text,'item',resource_id::text,'mutation',idempotency_key,idempotency_key,'digest','boss',1,'ben',1,incarnation_id,
 'v1',0,'grantRole','ben','committed','1',event_id,'fingerprint' FROM rb_item_rolebook_audit`);
						await w.query("ANALYZE rb_item_rolebook_audit");
						await w.query(`ANALYZE ${w.rec}action`);
						const m = authenticate(
							w.issuer,
							w.c.deploymentId,
							w.seal.epoch,
							w.request("step"),
							"step",
						);
						await w.offline(async (raw) => {
							await raw("SET LOCAL statement_timeout='15s'", []);
							const plans: string[] = [];
							const s = session(w.c, async (sql, values) => {
								if (
									sql.startsWith(`SELECT 1 FROM "rolebook_reconciliation"."rblm_rec_action" x`) &&
									sql.includes("x.event_id IS NOT NULL") &&
									sql.includes("NOT EXISTS")
								) {
									const rows = await raw(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`, values);
									const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");

									plans.push(plan);
								}
								return raw(sql, values);
							});
							const start = performance.now();
							expect(await discover(s, m)).toBeUndefined();
							const elapsed = performance.now() - start;

							expect(plans).toHaveLength(2);
							for (const plan of plans) {
								expect(plan).not.toContain("Materialize");
								expect(plan).not.toMatch(/Join Filter:[^\n]*resource_id[^\n]*::text/);
								if (plan.includes("Nested Loop"))
									expect(plan).not.toMatch(/Seq Scan on rb_item_rolebook_(audit|lifecycle)/);
								expect(plan).toMatch(/Index (Only )?Scan|Hash (Right )?Anti Join/);
							}
							expect(elapsed).toBeLessThan(8000);
						});
					} finally {
						await w.close();
					}
				},
				30000,
			);

		test("SQLite retained invitation keyset seeks on the full primary key", async () => {
			const w = await fixture();
			try {
				await w.query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<257)
 INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,invitation_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'event'||i,'t','r','user','boss','invitation.issued','inv'||i,1,'issue'||i,'inc' FROM seq`);
				await w.query(`INSERT INTO rb_item_rolebook_audit
 (event_id,tenant_id,resource_id,actor_type,actor_id,action,invitation_id,occurred_at,idempotency_key,incarnation_id)
 SELECT 'end'||event_id,'t','r','user','boss','invitation.revoked',invitation_id,2,'end'||idempotency_key,'inc' FROM rb_item_rolebook_audit`);
				await w.query(`INSERT INTO ${w.rec}action
 SELECT tenant_id,'item',resource_id,'mutation',idempotency_key,idempotency_key,'digest','boss',1,'alice',1,incarnation_id,
 'v1',0,CASE WHEN action='invitation.issued' THEN 'issueInvitation' ELSE 'revokeInvitation' END,invitation_id,'committed','1',event_id,'fp' FROM rb_item_rolebook_audit`);
				await w.query(`INSERT INTO ${w.rec}invitation
 SELECT tenant_id,'item',resource_id,incarnation_id,invitation_id,'boss',1,'alice',1,idempotency_key,'end'||event_id
 FROM rb_item_rolebook_audit WHERE action='invitation.issued'`);
				const plans: string[] = [];
				const m = authenticate(w.issuer, w.c.deploymentId, w.seal.epoch, w.request("step"), "step");
				const s = session(w.c, async (sql, values) => {
					if (
						sql.includes('rblm_rec_invitation"') &&
						(sql.includes("LIMIT 256") || sql.includes("settled.event_id"))
					) {
						const plan = (await w.raw(`EXPLAIN QUERY PLAN ${sql}`, values))
							.map((r) => r.detail)
							.join("\n");

						plans.push(plan);
					}
					return w.raw(sql, values);
				});
				expect(await discover(s, m)).toBeUndefined();
				expect(plans).toHaveLength(3);
				for (const plan of plans) {
					expect(plan).toMatch(/SEARCH .* USING (PRIMARY KEY|.*INDEX)/);
					expect(plan).not.toMatch(/SCAN |TEMP B-TREE/);
				}
			} finally {
				await w.close();
			}
		});

		// Freeze B E6: deleting a resource cascades its pending native invitation. The retained
		// link stays unsettled, proved by the committed deletion of that exact incarnation.
		for (const dialect of ["sqlite", "postgres"] as const) {
			const run = test.skipIf(dialect === "postgres" && !SETUP_CAPS.createdb);
			const items = dialect === "postgres" ? "res.items" : "items";
			const remove = (w: Fixture, subjectId: string, phase: "start" | "step" | "finish") =>
				w.request(phase, { subjectId, oldM: `m-${subjectId}`, operationId: `op-${subjectId}` });

			run(`${dialect} a deletion with a pending invitation reconciles every subject`, async () => {
				const w = await fixture(dialect);
				try {
					await w.initialize();
					await w.seed("issueInvitation");
					await lifecycleReceipt(w, "delete", 1);
					expect(await w.query("SELECT 1 FROM rb_item_rolebook_invitation")).toEqual([]);
					expect(
						await w.query(`SELECT 1 FROM ${w.rec}invitation WHERE settlement IS NULL`),
					).toHaveLength(1);
					// An unrelated subject, then the recipient of the cascaded invitation.
					for (const subject of ["ben", "alice"]) {
						expect(await w.gate.start(remove(w, subject, "start"))).toEqual({ status: "blocked" });
						expect(await w.gate.step(remove(w, subject, "step"))).toEqual({ status: "blocked" });
						expect(await w.gate.finish(remove(w, subject, "finish"))).toEqual({
							status: "retired",
						});
					}
				} finally {
					await w.close();
				}
			});

			run(
				`${dialect} an orphaned unsettled invitation without a deletion stays unproven`,
				async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await w.seed("issueInvitation");
						await w.query("DELETE FROM rb_item_rolebook_invitation");
						for (const subject of ["ben", "alice"]) {
							expect(await w.gate.start(remove(w, subject, "start"))).toEqual({
								status: "blocked",
							});
							for (const phase of ["step", "finish"] as const)
								expect(await w.gate[phase](remove(w, subject, phase))).toEqual({
									status: "refused",
									reason: "unproven",
								});
						}
					} finally {
						await w.close();
					}
				},
			);

			run(
				`${dialect} a deletion cannot settle an invitation whose native row survives`,
				async () => {
					const w = await fixture(dialect);
					try {
						await w.initialize();
						await w.seed("issueInvitation");
						await w.query("CREATE TABLE saved AS SELECT * FROM rb_item_rolebook_invitation");
						await lifecycleReceipt(w, "delete", 1);
						await w.query(`INSERT INTO ${items} (tenant_id,id,version) VALUES ('t','r','v2')`);
						await w.query("INSERT INTO rb_item_rolebook_invitation SELECT * FROM saved");
						await w.query(
							"UPDATE rb_item_rolebook_invitation SET revoked_at=created_at,revoked_by_type='user',revoked_by_id='boss'",
						);
						expect(await w.gate.start(remove(w, "ben", "start"))).toEqual({ status: "blocked" });
						await refuseBoth(
							{ ...w, request: (phase) => remove(w, "ben", phase as never) } as Fixture,
							"unproven",
						);
					} finally {
						await w.close();
					}
				},
			);
		}
	});
}
