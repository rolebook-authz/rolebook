/**
 * The bound tenancy kit on PostgreSQL (Freeze B). Offline: construction guards and the bound
 * identity, with no server. Live: the contract's core path over a scratch database, run only when
 * `ROLEBOOK_POSTGRES_TEST_URL` is set.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import pg from "pg";
import { RolebookConfigurationError } from "../src/errors.js";
import { createBoundKitIdentity } from "../src/identity.js";
import { createBoundPageEligibility } from "../src/page-eligibility.js";
import { admit, boundOperator, kitMode, tenantForAdmission } from "../src/tenancy-kit.js";
import { buildTenancyKit } from "../src/tenancy-runtime.js";
import { POSTGRES_URL } from "./pg.js";
import { defineTenancyContract, rejection } from "./tenancy-contract.js";
import {
	mandate,
	pgOptions,
	selectionFor,
	TENANT,
	type TenancyWorld,
	USERS,
	withPostgresWorld,
} from "./tenancy-fixture.js";

setDefaultTimeout(120_000);

/** A pool to a closed port: construction must not need a server. */
const offlinePool = () =>
	new pg.Pool({
		connectionString: "postgres://nobody@127.0.0.1:1/none",
		max: 1,
		connectionTimeoutMillis: 200,
	});

describe("bound PostgreSQL kit: offline guards", () => {
	test("the executor must be the very createPgExecutor(pool) of the storage pool", async () => {
		const pool = offlinePool();
		const other = new pg.Pool();
		try {
			const fake = await rejection(buildTenancyKit(pgOptions(pool, { query() {} })));
			expect(fake).toBeInstanceOf(RolebookConfigurationError);
			expect(fake.code).toBe("INVALID_OPTIONS");
			const foreign = await rejection(buildTenancyKit(pgOptions(pool, createPgExecutor(other))));
			expect(foreign.code).toBe("INVALID_OPTIONS");
		} finally {
			await pool.end();
			await other.end();
		}
	});

	test("organization mode, Teams and orphaned bound fields are refused by the bound builder", async () => {
		const pool = offlinePool();
		try {
			const executor = createPgExecutor(pool);
			const organization = await rejection(
				buildTenancyKit({ ...pgOptions(pool, executor), tenancy: { mode: "organization" } }),
			);
			expect(organization.code).toBe("INVALID_OPTIONS");
			const teams = await rejection(
				buildTenancyKit({ ...pgOptions(pool, executor), teams: { enabled: true } }),
			);
			expect(teams.code).toBe("INVALID_OPTIONS");
			expect(teams.message).toContain("Teams");
		} finally {
			await pool.end();
		}
	});

	test.each(["single", "membership-table"] as const)(
		"a %s kit builds without a server, registers as bound and closes",
		async (mode) => {
			const pool = offlinePool();
			try {
				const kit = await buildTenancyKit(pgOptions(pool, createPgExecutor(pool), mode));
				expect(kitMode(kit)).toBe(mode);
				await kit.close();
				expect(
					(await rejection(admit(kit, { actor: USERS.owner }, { kind: "session" }))).code,
				).toBe("KIT_CLOSED");
			} finally {
				await pool.end();
			}
		},
	);
});

describe("bound identity (offline)", () => {
	type Call = {
		executor: string;
		tenantId: string;
		subjects: readonly { type: string; id: string }[];
	};
	const executors = {
		kit: { query: async () => ({ rows: [] }), label: "kit" },
		page: { query: async () => ({ rows: [] }), label: "page" },
	};
	function verifier(answer: "eligible" | "ineligible") {
		const calls: Call[] = [];
		return {
			calls,
			verify: async (input: {
				readonly executor: { query(sql: string, values: readonly unknown[]): Promise<unknown> };
				readonly tenantId: string;
				readonly subjects: readonly { readonly type: string; readonly id: string }[];
			}) => {
				// Which executor reached the verifier: the observed wrapper forwards to the real one.
				let reached = "none";
				for (const [label, executor] of Object.entries(executors))
					executor.query = async () => {
						reached = label;
						return { rows: [] };
					};
				await input.executor.query("SELECT 1", []);
				calls.push({ executor: reached, tenantId: input.tenantId, subjects: input.subjects });
				return answer === "eligible"
					? {
							verified: true as const,
							evidence: { subjects: [{ generation: 4n, membershipIncarnation: "tenure-1" }] },
						}
					: { verified: false as const, reason: "source_missing" };
			},
		};
	}
	const identityOf = (v: ReturnType<typeof verifier>, extra: object = {}) =>
		createBoundKitIdentity({
			verifier: v,
			executor: executors.kit as never,
			deploymentId: "deployment-1",
			mode: "membership-table",
			sourceIdentity: "source",
			catalogIdentity: "catalog",
			...extra,
		});
	const subject = { type: "user", id: USERS.owner };

	test("operations read through the kit executor; principals carry no assignment", async () => {
		const v = verifier("eligible");
		const { identity } = identityOf(v);
		const principal = await identity.resolvePrincipal({ tenantId: TENANT, subject });
		expect(principal).toEqual({
			eligible: true,
			subject,
			tenantScope: { type: "workspace", id: TENANT },
			assignments: [],
		});
		expect(Object.isFrozen(principal.assignments)).toBe(true);
		expect(v.calls).toEqual([{ executor: "kit", tenantId: TENANT, subjects: [subject] }]);
		const ineligible = await identityOf(verifier("ineligible")).identity.resolvePrincipal({
			tenantId: TENANT,
			subject,
		});
		expect(ineligible.eligible).toBe(false);
	});

	test("a non-user subject and a foreign pinned tenant are ineligible before any read", async () => {
		const v = verifier("eligible");
		const { identity } = identityOf(v, { mode: "single", tenantId: TENANT });
		expect(
			(await identity.resolvePrincipal({ tenantId: TENANT, subject: { type: "group", id: "g" } }))
				.eligible,
		).toBe(false);
		expect((await identity.resolvePrincipal({ tenantId: "elsewhere", subject })).eligible).toBe(
			false,
		);
		expect(v.calls).toEqual([]);
	});

	test("only subject invitations match, and only the same eligible subject", async () => {
		const { identity } = identityOf(verifier("eligible"));
		const principal = await identity.resolvePrincipal({ tenantId: TENANT, subject });
		const match = (recipient: object, who = principal) =>
			identity.matchesInvitationRecipient({
				tenantId: TENANT,
				principal: who,
				recipient: recipient as never,
			});
		expect(await match({ type: "subject", subject })).toBe(true);
		expect(await match({ type: "subject", subject: { type: "user", id: "u-else" } })).toBe(false);
		expect(await match({ type: "email", email: "owner@example.test" })).toBe(false);
		expect(await match({ type: "subject", subject }, { ...principal, eligible: false })).toBe(
			false,
		);
	});

	test("a page reads through its own transaction and answers one bound projection revision", async () => {
		const v = verifier("eligible");
		const seen: unknown[] = [];
		const { resolver } = identityOf(v, {
			onPageEvidence: (_a: unknown, _i: unknown, e: unknown) => void seen.push(e),
		});
		const input = {
			executor: executors.page as never,
			tenantId: TENANT,
			subject,
			evaluatedAt: "2026-01-01T00:00:00Z",
		};
		const answer = await resolver.resolveQueryPrincipalInTransaction(input);
		expect(v.calls.map((call) => call.executor)).toEqual(["page"]);
		expect(answer.authority).toBe("complete-local-projection");
		expect(answer.expiryDependencies).toEqual([]);
		expect(answer.revisions).toHaveLength(1);
		const [revision] = answer.revisions as [{ domain: string; scope: string; revision: string }];
		expect(revision.domain).toBe("identityProjection");
		expect(revision.revision).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.stringify(answer)).not.toContain("tenure-1");
		expect(seen).toEqual([{ generation: 4n, membershipIncarnation: "tenure-1" }]);
		// Same evidence, same revision; another deployment, another revision.
		expect((await resolver.resolveQueryPrincipalInTransaction(input)).revisions).toEqual(
			answer.revisions,
		);
		const other = identityOf(verifier("eligible"), { deploymentId: "deployment-2" }).resolver;
		expect((await other.resolveQueryPrincipalInTransaction(input)).revisions).not.toEqual(
			answer.revisions,
		);
		await expect(
			resolver.resolveQueryPrincipalInTransaction({ ...input, evaluatedAt: "" }),
		).rejects.toBeInstanceOf(TypeError);
		await expect(
			resolver.resolveQueryPrincipalInTransaction({ ...input, executor: {} as never }),
		).rejects.toBeInstanceOf(TypeError);
		const refused = await identityOf(
			verifier("ineligible"),
		).resolver.resolveQueryPrincipalInTransaction(input);
		expect(refused.principal.eligible).toBe(false);
		expect(refused.revisions).toEqual([]);
	});

	test("page eligibility reads through the page executor; non-users are ineligible", async () => {
		const v = verifier("eligible");
		const eligibility = createBoundPageEligibility(v);
		const input = { executor: executors.page, tenantId: TENANT, subjects: [subject] } as never;
		expect(await eligibility(input)).toEqual({ eligible: true, expiryDependencies: [] });
		expect(v.calls.map((call) => call.executor)).toEqual(["page"]);
		expect(
			await eligibility({
				executor: executors.page,
				tenantId: TENANT,
				subjects: [{ type: "group", id: "g" }],
			} as never),
		).toEqual({ eligible: false, expiryDependencies: [] });
		expect(await createBoundPageEligibility(verifier("ineligible"))(input)).toEqual({
			eligible: false,
			expiryDependencies: [],
		});
		await expect(
			eligibility({ tenantId: TENANT, subjects: [subject] } as never),
		).rejects.toBeInstanceOf(TypeError);
	});
});

// ---------------------------------------------------------------------------------------------
// Live: the whole contract, only with ROLEBOOK_POSTGRES_TEST_URL (required under
// ROLEBOOK_REQUIRE_POSTGRES=1, where a missing server fails rather than skips).
// ---------------------------------------------------------------------------------------------

if (POSTGRES_URL === undefined && process.env.ROLEBOOK_REQUIRE_POSTGRES === "1")
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES=1 needs ROLEBOOK_POSTGRES_TEST_URL");

describe.skipIf(POSTGRES_URL === undefined)("bound PostgreSQL kit: live engine", () => {
	test("the world reports its server version", () =>
		withPostgresWorld({ mode: "single" }, async (world) => {
			expect(world.engineVersion).toMatch(/^\d+\.\d+/);
			console.info(`tenancy world: PostgreSQL ${world.engineVersion}`);
		}));
});

/**
 * Hold `lock` (a statement locking `relation` rows) on a separate connection, start `work`, wait in
 * `pg_locks` until a backend waits behind the holder, close the kit, release the lock and return
 * what `work` settled to.
 */
async function closeDuringLockWait(
	w: TenancyWorld,
	lock: string,
	values: readonly unknown[],
	work: () => Promise<unknown>,
): Promise<{ readonly value?: unknown; readonly error?: Error & { code?: string } }> {
	const holder = await (w.connection as pg.Pool).connect();
	try {
		await holder.query("BEGIN");
		const [{ pid }] = (await holder.query("SELECT pg_catalog.pg_backend_pid() AS pid")).rows as [
			{ pid: number },
		];
		await holder.query(lock, [...values]);
		const pending = work().then(
			(value) => ({ value }),
			(error: Error & { code?: string }) => ({ error }),
		);
		const deadline = Date.now() + 30_000;
		for (;;) {
			const waiting = await w.query(
				"SELECT 1 AS waiting FROM pg_catalog.pg_locks WHERE NOT granted AND ?::int = ANY (pg_catalog.pg_blocking_pids(pid))",
				[pid],
			);
			if (waiting.length > 0) break;
			if (Date.now() > deadline) throw new Error("no backend waited behind the held lock");
			await Bun.sleep(10);
		}
		await w.kit.close();
		await holder.query("COMMIT");
		return await pending;
	} finally {
		holder.release();
	}
}

/** A fresh kit over the same database, closed after `run`. */
async function withFreshKit(
	w: TenancyWorld,
	run: (kit: Awaited<ReturnType<typeof buildTenancyKit>>) => Promise<void>,
): Promise<void> {
	const pool = w.connection as pg.Pool;
	const kit = await buildTenancyKit(pgOptions(pool, createPgExecutor(pool), w.mode));
	try {
		await run(kit);
	} finally {
		await kit.close();
	}
}

describe.skipIf(POSTGRES_URL === undefined)(
	"bound PostgreSQL kit: a close during a lock wait fails closed",
	() => {
		test.each(["single", "membership-table"] as const)(
			"%s: an in-flight write rolls back: no APPLIED, no journal row, no grant",
			(mode) =>
				withPostgresWorld({ mode }, async (w) => {
					const doc = await w.createDocument("d-close-race");
					const owner = (await w.sharing(USERS.owner)) as unknown as {
						execute(command: object): Promise<{ readonly code?: string }>;
					};
					const outcome = await closeDuringLockWait(
						w,
						`SELECT 1 FROM ${w.tables.bindings} FOR UPDATE`,
						[],
						() =>
							owner.execute({
								kind: "grantRole",
								resource: doc,
								subject: { type: "user", id: USERS.member },
								role: "viewer",
								idempotencyKey: "g-close-race",
							}),
					);
					expect(outcome.value).toBeUndefined();
					expect(outcome.error).toBeInstanceOf(Error);
					expect(
						await w.query(`SELECT 1 FROM ${w.tables.rec}action WHERE native_key = ?`, [
							"g-close-race",
						]),
					).toEqual([]);
					await withFreshKit(w, async (kit) => {
						const admission = await admit(kit, { actor: USERS.member }, selectionFor(mode, TENANT));
						if (admission.status !== "ready") throw new Error("member not admitted");
						const member = tenantForAdmission(kit, admission.ticket) as unknown as {
							authorize(input: object): Promise<{ readonly allowed: boolean }>;
						};
						expect((await member.authorize({ resource: doc, action: "read" })).allowed).toBe(false);
					});
				}),
		);

		test.each(["single", "membership-table"] as const)(
			"%s: an in-flight reconciliation rolls back before COMMIT (KIT_CLOSED), no job row",
			(mode) =>
				withPostgresWorld({ mode }, async (w) => {
					const operator = boundOperator(w.kit);
					const [barrier] = (await w.query(
						"SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND c.relname LIKE '%tenant!_writer!_barrier' ESCAPE '!'",
					)) as [{ name: string }];
					await w.query(
						`INSERT INTO ${barrier.name} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
						[TENANT],
					);
					const remove = mandate({
						subjectId: USERS.member,
						...(mode === "single"
							? { oldM: null, oldU: `inc-${USERS.member}` }
							: { oldM: `tenure-${USERS.member}`, oldU: null }),
					});
					const outcome = await closeDuringLockWait(
						w,
						`SELECT 1 FROM ${barrier.name} WHERE tenant_id = $1 FOR UPDATE`,
						[TENANT],
						() => operator.reconcile("start", remove),
					);
					expect(outcome.value).toBeUndefined();
					expect(outcome.error?.code).toBe("KIT_CLOSED");
					expect(await w.query(`SELECT 1 FROM ${w.tables.rec}job`)).toEqual([]);
					await withFreshKit(w, async (kit) => {
						expect(await kit.ready()).toBe(true);
						const admission = await admit(kit, { actor: USERS.member }, selectionFor(mode, TENANT));
						expect(admission.status).toBe("ready");
					});
				}),
		);

		test.each(["single", "membership-table"] as const)(
			"%s: an in-flight first admission rolls back before COMMIT (KIT_CLOSED), no binding row",
			(mode) =>
				withPostgresWorld({ mode, armed: false }, async (w) => {
					const seal = await w.arm();
					await w.writer.addUser("u-new");
					if (mode === "membership-table") await w.writer.addMembership("u-new", TENANT, "t-new");
					const [barrier] = (await w.query(
						"SELECT pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND c.relname LIKE '%tenant!_writer!_barrier' ESCAPE '!'",
					)) as [{ name: string }];
					await w.query(
						`INSERT INTO ${barrier.name} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
						[TENANT],
					);
					const outcome = await closeDuringLockWait(
						w,
						`SELECT 1 FROM ${barrier.name} WHERE tenant_id = $1 FOR UPDATE`,
						[TENANT],
						() => boundOperator(w.kit).admitFirst({ tenantId: TENANT, subjectId: "u-new" }),
					);
					expect(outcome.value).toBeUndefined();
					expect(outcome.error?.code).toBe("KIT_CLOSED");
					expect(
						await w.query(`SELECT 1 FROM ${w.tables.bindings} WHERE subject_id = ?`, ["u-new"]),
					).toEqual([]);
					expect(
						await w.query(`SELECT 1 FROM ${w.tables.rec}history WHERE subject_id = ?`, ["u-new"]),
					).toEqual([]);
					await withFreshKit(w, async (kit) => {
						expect((await admit(kit, { actor: "u-new" }, selectionFor(mode, TENANT))).status).toBe(
							"no_active_organization",
						);
						const freshOperator = boundOperator(kit);
						freshOperator.arm(seal);
						expect(
							await freshOperator.admitFirst({ tenantId: TENANT, subjectId: "u-new" }),
						).toEqual({
							status: "admitted",
							generation: 2n,
						});
					});
				}),
		);
	},
);

if (POSTGRES_URL !== undefined) defineTenancyContract("postgres", withPostgresWorld);
