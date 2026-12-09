import { describe, expect, test } from "bun:test";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import { getRolebookMigrations, removeMemberAccess } from "../src/index.js";
import { Agent, createOrganization, inviteAndAccept, setActive, signUp } from "./harness.js";
import { expectOwnerHandover } from "./owner-handover.js";
import { ARMS, POSTGRES_URL, type PgSetup, pgSetup } from "./pg.js";

const PROJECT = { type: "project", id: "p1" } as const;
const TIMEOUT = 60_000;

async function withSetup<T>(
	options: Parameters<typeof pgSetup>[0],
	run: (setup: PgSetup) => Promise<T>,
): Promise<T> {
	const setup = await pgSetup(options);
	try {
		return await run(setup);
	} finally {
		await setup.teardown();
	}
}

/** Alice owns p1 in Acme; Bob and Carol are Acme members. */
async function world(setup: PgSetup) {
	await setup.migrate();
	const alice = new Agent(setup.auth.handler);
	const bob = new Agent(setup.auth.handler);
	const carol = new Agent(setup.auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const carolUser = await signUp(carol, "Carol", "carol@example.test");
	const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	await inviteAndAccept(alice, carol, acme.id, "carol@example.test");
	await setActive(bob, acme.id);
	await setActive(carol, acme.id);
	await setup.pool.query("INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')", [
		acme.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: aliceUser.id };
	expect(
		await setup.kit.adapters.project.initializeResource({
			tenantId: acme.id,
			resourceId: PROJECT.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		}),
	).toBe("applied");
	return { alice, bob, carol, aliceUser, bobUser, carolUser, acme };
}

function grant(subject: { type: string; id: string }, role: string, idempotencyKey: string) {
	return { command: { kind: "grantRole", resource: PROJECT, subject, role, idempotencyKey } };
}

/** Run `statement` in a transaction that holds its row locks until `commit()`. */
async function hold(statement: string, values: readonly unknown[]) {
	const client = new pg.Client({ connectionString: POSTGRES_URL });
	await client.connect();
	return {
		client,
		async begin(searchPath: string) {
			await client.query(`SET search_path = "${searchPath}"`);
			await client.query("BEGIN");
			const result = await client.query(statement, values as unknown[]);
			return result.rowCount;
		},
		async commit() {
			await client.query("COMMIT");
			await client.end();
		},
	};
}

// Every test runs on both storage arms: Better Auth's built-in Kysely database on the pool, and Better
// Auth on Drizzle through `createDrizzlePostgresAuthBinding()` with the kit on `{ pool, authBinding }`.
// Teams and a custom executor exist on the Kysely arm only (the Drizzle arm refuses teams and builds
// its own executor).
const eachArm = describe.skipIf(POSTGRES_URL === undefined).each(ARMS);

eachArm("PostgreSQL 18 (%s): plugin, migrations and fences", (arm) => {
	const kyselyOnly = arm === "kysely" ? test : test.skip;
	test(
		"PostgreSQL owner handover checks the revision and preserves stored ownership after removal",
		async () => {
			await withSetup({ checked: true }, async (setup) =>
				expectOwnerHandover(setup.kit, await world(setup)),
			);
		},
		TIMEOUT,
	);
	test(
		"schema registration is never planned; readiness is 503 before apply; apply is idempotent; no DDL on requests",
		async () => {
			await withSetup({ arm }, async (setup) => {
				// Better Auth's own migration planner runs on its built-in Kysely database only.
				if (arm === "kysely") {
					const planned = await getMigrations(setup.auth.options as never);
					const planned_names = new Set(planned.toBeCreated.map((table) => table.table));
					for (const model of Object.values(setup.kit.schema))
						expect(planned_names.has(model.modelName)).toBe(false);
				}
				await setup.migrate(false);
				const alice = new Agent(setup.auth.handler);
				await signUp(alice, "Alice", "alice@example.test");
				await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				const beforeApply = await setup.fingerprint();
				const refused = await alice.sharing("sharing.authorize", {
					resource: PROJECT,
					action: "read",
				});
				expect(refused.status).toBe(503);
				expect(refused.body.error.code).toBe("SHARING_SCHEMA_UNAVAILABLE");
				expect(await setup.fingerprint()).toBe(beforeApply);
				expect(setup.spy.ddl()).toEqual([]);
				await getRolebookMigrations(setup.auth).apply();
				const applied = await setup.fingerprint();
				expect(applied).toContain(`${setup.prefix}_rolebook_owner`);
				await getRolebookMigrations(setup.auth).apply();
				expect(await setup.fingerprint()).toBe(applied);
				setup.spy.reset();
				const answered = await alice.sharing("sharing.authorize", {
					resource: PROJECT,
					action: "read",
				});
				expect(answered.status).toBe(200);
				expect(setup.spy.ddl()).toEqual([]);
				expect(await setup.fingerprint()).toBe(applied);
				// Better Auth's own check still sees a clean schema (Rolebook tables are not diffed).
				if (arm === "kysely") {
					const after = await getMigrations(setup.auth.options as never);
					expect(after.toBeCreated).toEqual([]);
					expect(after.toBeAdded).toEqual([]);
				}
			});
		},
		TIMEOUT,
	);

	test(
		"the composite foreign key restricts a key update; rollback reports data loss and keeps audit by default",
		async () => {
			await withSetup({ arm }, async (setup) => {
				await world(setup);
				let failure: unknown;
				try {
					await setup.pool.query("UPDATE project SET id = 'p2' WHERE id = 'p1'");
				} catch (error) {
					failure = error;
				}
				expect((failure as { code?: string } | undefined)?.code).toBe("23001");
				const keep = setup.kit.migrations.rollback();
				expect(keep.some((step) => (step.dataLoss ?? "").length > 0)).toBe(true);
				expect(
					keep.some(
						(step) =>
							/DROP TABLE/i.test(step.sql) && step.sql.includes(`${setup.prefix}_rolebook_audit`),
					),
				).toBe(false);
				expect(
					setup.kit.migrations
						.rollback({ dropAudit: true })
						.some((step) => step.sql.includes(`${setup.prefix}_rolebook_audit`)),
				).toBe(true);
			});
		},
		TIMEOUT,
	);

	test(
		"share, authorize, revoke; stale headers make zero Rolebook executor calls (after the Better Auth session read); body cannot pick the tenant",
		async () => {
			await withSetup({ arm }, async (setup) => {
				const w = await world(setup);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "editor", "g1"),
						)
					).body,
				).toMatchObject({ ok: true });
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
				).toMatchObject({ allowed: true });
				setup.spy.reset();
				const stale = await w.bob.sharing(
					"sharing.authorize",
					{ resource: PROJECT, action: "update" },
					{ "x-rolebook-tenant": "another-organization" },
				);
				expect(stale.status).toBe(401);
				expect(stale.body.error).toEqual({
					code: "UNAUTHENTICATED",
					message: "Session scope changed",
				});
				expect(setup.spy.statements).toEqual([]);
				expect(setup.spy.transactions.count).toBe(0);
				const eve = new Agent(setup.auth.handler);
				await signUp(eve, "Eve", "eve@example.test");
				await createOrganization(eve, "Evil", `evil-${setup.prefix}`);
				expect(
					(
						await eve.sharing("sharing.authorize", {
							resource: PROJECT,
							action: "read",
							tenantId: w.acme.id,
						})
					).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				expect(
					(
						await w.alice.sharing("sharing.execute", {
							command: {
								kind: "revokeMember",
								resource: PROJECT,
								subject: { type: "user", id: w.bobUser.id },
								idempotencyKey: "r1",
							},
						})
					).body,
				).toMatchObject({ ok: true });
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			});
		},
		TIMEOUT,
	);

	test(
		"a revoked session is refused at once even with Better Auth's cookie cache on",
		async () => {
			await withSetup(
				{ arm, auth: { session: { cookieCache: { enabled: true, maxAge: 300 } } } },
				async (setup) => {
					const w = await world(setup);
					expect(
						(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" }))
							.status,
					).toBe(200);
					// Revoke every Bob session server-side, without touching Bob's cookies.
					await setup.pool.query('DELETE FROM "session" WHERE "userId" = $1', [w.bobUser.id]);
					const refused = await w.bob.sharing("sharing.authorize", {
						resource: PROJECT,
						action: "read",
					});
					expect(refused.status).toBe(401);
					expect((await w.bob.json("/rolebook/scope")).status).toBe(401);
				},
			);
		},
		TIMEOUT,
	);

	test(
		"race: a member removal holding its row lock against a grant to that member — the grant does not commit",
		async () => {
			await withSetup({ arm }, async (setup) => {
				const w = await world(setup);
				const removal = await hold(
					'DELETE FROM "member" WHERE "userId" = $1 AND "organizationId" = $2',
					[w.bobUser.id, w.acme.id],
				);
				expect(await removal.begin(setup.schema)).toBe(1);
				const pending = w.alice.sharing(
					"sharing.execute",
					grant({ type: "user", id: w.bobUser.id }, "editor", "race-member"),
				);
				await Bun.sleep(400);
				await removal.commit();
				const result = await pending;
				expect(result.status).toBe(200);
				expect(result.body.ok).toBe(false);
				const { rows } = await setup.pool.query(
					`SELECT count(*)::int AS n FROM "${setup.prefix}_rolebook_member" WHERE subject_id = $1`,
					[w.bobUser.id],
				);
				expect(rows[0].n).toBe(0);
			});
		},
		TIMEOUT,
	);

	kyselyOnly(
		"teams: team-derived access ends when the member leaves; a team-authorized grant racing the removal does not commit",
		async () => {
			await withSetup({ arm, teams: true }, async (setup) => {
				const w = await world(setup);
				const team = await w.alice.json("/organization/create-team", {
					body: { name: "Design", organizationId: w.acme.id },
				});
				expect(team.status).toBe(200);
				const added = await w.alice.json("/organization/add-team-member", {
					body: { teamId: team.body.id, userId: w.bobUser.id },
				});
				expect(added.status).toBe(200);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "team", id: team.body.id }, "manager", "team-manager"),
						)
					).body,
				).toMatchObject({ ok: true });
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
				).toMatchObject({ allowed: true });
				// Bob, a manager only through the team, grants Carol while his team membership is being removed.
				const removal = await hold(
					'DELETE FROM "teamMember" WHERE "teamId" = $1 AND "userId" = $2',
					[team.body.id, w.bobUser.id],
				);
				expect(await removal.begin(setup.schema)).toBe(1);
				const pending = w.bob.sharing(
					"sharing.execute",
					grant({ type: "user", id: w.carolUser.id }, "viewer", "race-team"),
				);
				await Bun.sleep(400);
				await removal.commit();
				const result = await pending;
				expect(result.status).toBe(200);
				expect(result.body.ok).toBe(false);
				expect(
					(await w.carol.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				// Team-derived access ended with the membership.
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			});
		},
		TIMEOUT,
	);

	kyselyOnly(
		"teams: a team join that commits between preflight and the mutation transaction forces re-authorization",
		async () => {
			await withSetup({ arm, teams: true }, async (setup) => {
				const w = await world(setup);
				const dave = new Agent(setup.auth.handler);
				const daveUser = await signUp(dave, "Dave", "dave@example.test");
				await inviteAndAccept(w.alice, dave, w.acme.id, "dave@example.test");
				// Bob manages p1 directly. Team "Blocked" carries a deny on managing members (only the
				// owner may give a team such a role) and has no members yet.
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "manager", "bob-manager"),
						)
					).body,
				).toMatchObject({ ok: true });
				const team = await w.alice.json("/organization/create-team", {
					body: { name: "Blocked", organizationId: w.acme.id },
				});
				expect(team.status).toBe(200);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "team", id: team.body.id }, "blocked", "team-blocked"),
						)
					).body,
				).toMatchObject({ ok: true });
				// Control: before any join, Bob may hand out viewer.
				expect(
					(
						await w.bob.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.carolUser.id }, "viewer", "control-grant"),
						)
					).body,
				).toMatchObject({ ok: true, code: "APPLIED" });
				const durable = async () => {
					const { rows } = await setup.pool.query(
						`SELECT (SELECT count(*)::int FROM "${setup.prefix}_rolebook_member" WHERE subject_id = $1) AS dave_members,
  (SELECT count(*)::int FROM "${setup.prefix}_rolebook_audit") AS audit,
  (SELECT count(*)::int FROM "${setup.prefix}_rolebook_idempotency" WHERE idempotency_key = 'race-join') AS race_keys`,
						[daveUser.id],
					);
					return rows[0] as { dave_members: number; audit: number; race_keys: number };
				};
				const before = await durable();
				// The race: Bob's grant to Dave reads Bob's (empty) team set outside any transaction; once
				// that query has returned, and before the request continues, Bob joins "Blocked" through
				// Better Auth's own add-team-member route, which commits. The spy records outer statements
				// and every transaction executor's statements, in order, with their values.
				// Bob's team-set read is the directory's query over Better Auth's "teamMember" table.
				const teamSetRead = (sql: string) => /"teamMember"/.test(sql) && /\bDISTINCT\b/.test(sql);
				const isBobs = (values: readonly unknown[] | undefined) =>
					values?.includes(w.bobUser.id) === true;
				let fired = 0;
				let preflightSeq = -1;
				let preflightRows = -1;
				let joinMarker = -1;
				setup.spy.reset();
				setup.spy.afterNextQuery = {
					match: (entry) =>
						entry.scope === "outer" && teamSetRead(entry.sql) && isBobs(entry.values),
					run: async (entry, result) => {
						fired += 1;
						preflightSeq = entry.seq;
						preflightRows = (result as { rows: readonly unknown[] }).rows.length;
						const added = await w.alice.json("/organization/add-team-member", {
							body: { teamId: team.body.id, userId: w.bobUser.id },
						});
						expect(added.status).toBe(200);
						joinMarker = setup.spy.trace.at(-1)?.seq ?? preflightSeq;
					},
				};
				const raced = await w.bob.sharing(
					"sharing.execute",
					grant({ type: "user", id: daveUser.id }, "viewer", "race-join"),
				);
				const armed = setup.spy.afterNextQuery !== undefined;
				setup.spy.afterNextQuery = undefined;
				const trace = setup.spy.trace.filter((entry) => teamSetRead(entry.sql));
				const after = await durable();
				// Printed before the assertions, so a failure still leaves the observed trace.
				console.log(
					`EVIDENCE team-join-race ${JSON.stringify({
						raced: { status: raced.status, body: raced.body },
						fired,
						stillArmed: armed,
						preflightSeq,
						preflightRows,
						joinMarker,
						transactions: setup.spy.transactions.count,
						teamSetReads: trace.map(({ seq, scope, values }) => ({
							seq,
							scope,
							bob: isBobs(values),
						})),
						before,
						after,
					})}`,
				);
				// The barrier fired exactly once, on a completed outer read of Bob's team set that
				// returned no teams; the join committed after it.
				expect(fired).toBe(1);
				expect(preflightRows).toBe(0);
				expect(preflightSeq).toBeGreaterThan(0);
				expect(joinMarker).toBeGreaterThanOrEqual(preflightSeq);
				// After the join, the mutation transaction re-read Bob's team set on its own transaction
				// executor: the team-set fact fence (revalidateAuthorizationFacts).
				const fenced = trace.filter(
					(entry) => entry.scope.startsWith("tx") && entry.seq > joinMarker && isBobs(entry.values),
				);
				expect(fenced.length).toBeGreaterThanOrEqual(1);
				expect(raced.status).toBe(200);
				expect(raced.body).toMatchObject({ ok: false, code: "FORBIDDEN" });
				expect(after).toEqual({ dave_members: 0, audit: before.audit, race_keys: 0 });
				expect(
					(await dave.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				// The committed membership state decides from now on.
				expect(
					(
						await w.bob.sharing(
							"sharing.execute",
							grant({ type: "user", id: daveUser.id }, "viewer", "after-join"),
						)
					).body,
				).toMatchObject({ ok: false, code: "FORBIDDEN" });
			});
		},
		TIMEOUT,
	);

	test(
		"race: removeMemberAccess coordinates with concurrent rejoin on PostgreSQL via SHARE lock on member",
		async () => {
			await withSetup({ arm }, async (setup) => {
				const w = await world(setup);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "viewer", "pg-rejoin-race-grant"),
						)
					).body,
				).toMatchObject({ ok: true });
				await setup.pool.query(
					'DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
					[w.acme.id, w.bobUser.id],
				);

				// Ordering 1: an in-flight rejoin holds ROW EXCLUSIVE on `member` while cleanup starts.
				// Cleanup's `LOCK TABLE member IN SHARE MODE` blocks until the rejoin commits, then sees
				// the newly committed member row and preserves Bob's grant.
				const rejoin = await hold(
					'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ($1, $2, $3, $4, NOW())',
					["pg-rejoin-inflight", w.acme.id, w.bobUser.id, "member"],
				);
				expect(await rejoin.begin(setup.schema)).toBe(1);
				let cleanupSettled = false;
				const cleanup = removeMemberAccess(setup.kit, {
					organizationId: w.acme.id,
					userId: w.bobUser.id,
				}).then((summary) => {
					cleanupSettled = true;
					return summary;
				});
				await Bun.sleep(300);
				expect(cleanupSettled).toBe(false);
				await rejoin.commit();
				expect(await cleanup).toEqual({ revoked: 0, owned: 0, refused: { MEMBER_ACTIVE: 1 } });
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toMatchObject({ allowed: true });

				// Ordering 2: cleanup acquires SHARE and enters applyMutation; a rejoin arriving before
				// applyMutation commits blocks on SHARE until cleanup commits first, so cleanup never
				// revokes after a rejoin commits.
				await setup.pool.query(
					'DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
					[w.acme.id, w.bobUser.id],
				);
				let rejoinCompleted = false;
				let rejoinPromise: Promise<unknown> | undefined;
				setup.spy.afterNextQuery = {
					match: (entry) =>
						entry.scope.startsWith("tx") &&
						entry.sql.includes('"project"') &&
						entry.sql.includes("FOR UPDATE"),
					run: async () => {
						rejoinPromise = setup.pool
							.query(
								'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ($1, $2, $3, $4, NOW())',
								["pg-rejoin-after-lock", w.acme.id, w.bobUser.id, "member"],
							)
							.then((res) => {
								rejoinCompleted = true;
								return res;
							});
						await Bun.sleep(200);
						// While cleanup holds SHARE across applyMutation, the rejoin INSERT must stay blocked.
						expect(rejoinCompleted).toBe(false);
					},
				};
				const summary = await removeMemberAccess(setup.kit, {
					organizationId: w.acme.id,
					userId: w.bobUser.id,
				});
				setup.spy.afterNextQuery = undefined;
				expect(summary).toEqual({ revoked: 1, owned: 0, refused: {} });
				expect(rejoinPromise).toBeDefined();
				await rejoinPromise;
				expect(rejoinCompleted).toBe(true);
				expect(
					(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			});
		},
		TIMEOUT,
	);

	test(
		"removeMemberAccess completes without pool deadlock on a single-connection PostgreSQL pool",
		async () => {
			await withSetup({ arm, poolMax: 1 }, async (setup) => {
				const w = await world(setup);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "viewer", "pg-single-conn-grant"),
						)
					).body,
				).toMatchObject({ ok: true });
				await setup.pool.query(
					'DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
					[w.acme.id, w.bobUser.id],
				);
				expect(
					await removeMemberAccess(setup.kit, {
						organizationId: w.acme.id,
						userId: w.bobUser.id,
					}),
				).toEqual({ revoked: 1, owned: 0, refused: {} });
			});
		},
		TIMEOUT,
	);

	kyselyOnly(
		"race: removeMemberAccess fails closed when a custom PostgreSQL executor takes a snapshot before the lock",
		async () => {
			let injectPreSnapshot = false;
			let onBeforeLockTable: (() => Promise<void>) | undefined;
			let rejoinInserted = false;
			await withSetup(
				{
					wrapExecutor: (inner) => ({
						query: (sql, values) => inner.query(sql, values),
						transaction: (options, operation) =>
							inner.transaction(options, async (tx) => {
								if (injectPreSnapshot) {
									// Simulate a custom executor that runs `SELECT set_config(...)` after BEGIN,
									// establishing the SERIALIZABLE snapshot before Rolebook acquires SHARE.
									await tx.query("SELECT set_config('application_name', 'pre-snapshot', true)");
								}
								return operation({
									query: async (sql, values) => {
										if (sql.includes("LOCK TABLE") && onBeforeLockTable) {
											const hook = onBeforeLockTable;
											onBeforeLockTable = undefined;
											await hook();
										}
										return tx.query(sql, values);
									},
									transaction: tx.transaction.bind(tx),
								} as typeof tx);
							}),
					}),
				},
				async (setup) => {
					const w = await world(setup);
					expect(
						(
							await w.alice.sharing(
								"sharing.execute",
								grant({ type: "user", id: w.bobUser.id }, "viewer", "pg-custom-exec-grant"),
							)
						).body,
					).toMatchObject({ ok: true });
					await setup.pool.query(
						'DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2',
						[w.acme.id, w.bobUser.id],
					);
					injectPreSnapshot = true;
					onBeforeLockTable = async () => {
						// A rejoin commits AFTER the wrapper's pre-snapshot query and BEFORE LOCK TABLE.
						await setup.pool.query(
							'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ($1, $2, $3, $4, NOW())',
							["pg-rejoin-pre-snapshot", w.acme.id, w.bobUser.id, "member"],
						);
						rejoinInserted = true;
					};
					let caught: unknown;
					try {
						await removeMemberAccess(setup.kit, {
							organizationId: w.acme.id,
							userId: w.bobUser.id,
						});
					} catch (error) {
						caught = error;
					} finally {
						injectPreSnapshot = false;
					}
					expect(rejoinInserted).toBe(true);
					expect(caught).toBeInstanceOf(Error);
					// PostgreSQL rejects SET TRANSACTION NOT DEFERRABLE after a snapshot exists (25001),
					// so cleanup aborts fail-closed and preserves the rejoined member's grant.
					const cause = (caught as { readonly cause?: { readonly code?: unknown } }).cause;
					expect(cause?.code).toBe("25001");
					expect(
						(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
					).toMatchObject({ allowed: true });
				},
			);
		},
		TIMEOUT,
	);
});
