/**
 * The versioned (PostgreSQL policy store) kit from a fresh schema, through the documented order
 * only: construct the kit and Better Auth, run Better
 * Auth's migration, create the application table, then `getRolebookMigrations(auth).apply()`. No
 * raw policy-store setup call is made anywhere in this file.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	POLICY_DIGEST,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
} from "@rolebook/sharing-postgres";
import pg from "pg";
import { useReadyProbeHook } from "../src/factory.js";
import {
	createBetterAuthSharing,
	getRolebook,
	getRolebookMigrations,
	RolebookConfigurationError,
} from "../src/index.js";
import {
	Agent,
	createAuth,
	createOrganization,
	INVITATION_KEY,
	inviteAndAccept,
	LISTING_KEY,
	policy,
	postgresDescriptor,
	resources,
	setActive,
	signUp,
} from "./harness.js";
import { POSTGRES_URL, type PgSetup, pgSetup } from "./pg.js";

const TIMEOUT = 60_000;
const PROJECT = { type: "project", id: "p1" } as const;
const UNAVAILABLE = {
	error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "Sharing schema unavailable" },
};

async function withSetup<T>(
	run: (setup: PgSetup) => Promise<T>,
	options: { readonly checked?: boolean } = {},
): Promise<T> {
	const setup = await pgSetup({ policyStore: {}, ...options });
	try {
		return await run(setup);
	} finally {
		await setup.teardown();
	}
}

/** The exact pending envelope: status, the three headers and the body. */
async function expectUnavailable(response: Response): Promise<void> {
	expect(response.status).toBe(503);
	expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("x-content-type-options")).toBe("nosniff");
	expect(await response.json()).toEqual(UNAVAILABLE);
}

function post(agent: Agent, operation: string, body: unknown): Promise<Response> {
	return agent.request(`/rolebook/v1/${operation}`, {
		method: "POST",
		rawBody: JSON.stringify(body),
		headers: { "content-type": "application/json" },
	});
}

function scope(agent: Agent): Promise<Response> {
	return agent.request("/rolebook/scope", { method: "GET" });
}

async function policyTables(setup: PgSetup) {
	const { rows } = await setup.admin.query("SELECT to_regclass($1) IS NOT NULL AS present", [
		`"${setup.schema}"."${setup.prefix}_pol_policy_version"`,
	]);
	if (rows[0]?.present !== true) return { present: false, versions: 0 };
	const versions = await setup.admin.query(
		`SELECT count(*)::int AS n FROM "${setup.schema}"."${setup.prefix}_pol_policy_version"`,
	);
	return { present: true, versions: versions.rows[0].n as number };
}

async function pendingCode(read: () => Promise<unknown> | unknown): Promise<string | undefined> {
	try {
		await read();
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error.code;
		throw error;
	}
	return undefined;
}

/** The harness policy with `viewer` no longer granting read. */
const NEXT_POLICY = definePolicy({
	version: "4.0.1",
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
	},
});

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL 18: versioned kit bootstrap", () => {
	test(
		"before apply(): no policy-store I/O, exact 503 on operations and scope, typed helper refusal",
		async () => {
			await withSetup(async (setup) => {
				// Construction and registration (done by pgSetup) ran no Rolebook SQL at all.
				expect(setup.spy.statements).toEqual([]);
				await setup.migrate(false);
				const alice = new Agent(setup.auth.handler);
				const bob = new Agent(setup.auth.handler);
				await signUp(alice, "Alice", "alice@example.test");
				await signUp(bob, "Bob", "bob@example.test");
				await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				// Session authority first: anonymous 401, no active organization 200, unchanged.
				expect((await scope(new Agent(setup.auth.handler))).status).toBe(401);
				const noOrganization = await scope(bob);
				expect(noOrganization.status).toBe(200);
				expect(await noOrganization.json()).toEqual({ status: "no_active_organization" });
				// With an active organization: the exact pending envelope, never a provisional label.
				await expectUnavailable(await scope(alice));
				await expectUnavailable(
					await post(alice, "sharing.authorize", { resource: PROJECT, action: "read" }),
				);
				await expectUnavailable(
					await post(alice, "sharing.execute", {
						command: {
							kind: "grantRole",
							resource: PROJECT,
							subject: { type: "user", id: "nobody" },
							role: "viewer",
							idempotencyKey: "pending",
						},
					}),
				);
				expect(
					await pendingCode(() =>
						getRolebook(setup.auth).forRequest(new Headers({ cookie: alice.cookieHeader() })),
					),
				).toBe("MIGRATIONS_PENDING");
				for (const read of [() => setup.kit.sharing, () => setup.kit.policyLabel()])
					expect(await pendingCode(read)).toBe("MIGRATIONS_PENDING");
				// Still no Rolebook SQL, and no policy table exists.
				expect(setup.spy.statements).toEqual([]);
				expect(await policyTables(setup)).toEqual({ present: false, versions: 0 });
			});
		},
		TIMEOUT,
	);

	test(
		"documented order: one seed, versioned operations, real label, idempotent reapply, next generation",
		async () => {
			await withSetup(async (setup) => {
				await setup.migrate(false);
				const plan = getRolebookMigrations(setup.auth);
				// Concurrent applies are one initialization.
				const first = plan.apply();
				expect(plan.apply()).toBe(first);
				await first;
				expect(await policyTables(setup)).toEqual({ present: true, versions: 1 });
				const alice = new Agent(setup.auth.handler);
				const bob = new Agent(setup.auth.handler);
				const aliceUser = await signUp(alice, "Alice", "alice@example.test");
				const bobUser = await signUp(bob, "Bob", "bob@example.test");
				const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
				await setActive(bob, acme.id);
				const scoped = await scope(alice);
				expect(scoped.status).toBe(200);
				const label = ((await scoped.json()) as { scope: { policy: string } }).scope.policy;
				// `<generation>:<digest>`, the digest being the policy store's canonical `sha256:<hex>`.
				const [generation, ...digestParts] = label.split(":");
				expect(generation).toBe("1"); // exactly one seed, just proved above
				expect(digestParts.join(":")).toMatch(POLICY_DIGEST);
				expect(label.startsWith("static:")).toBe(false);
				await setup.pool.query(
					"INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')",
					[acme.id, PROJECT.id],
				);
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
				expect(
					(
						await alice.sharing("sharing.execute", {
							command: {
								kind: "grantRole",
								resource: PROJECT,
								subject: { type: "user", id: bobUser.id },
								role: "viewer",
								idempotencyKey: "bob-viewer",
							},
						})
					).body,
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(
					(await bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toMatchObject({ allowed: true });
				// Reapply: the same schema, still one seed, the same active label.
				const fingerprint = await setup.fingerprint();
				await getRolebookMigrations(setup.auth).apply();
				expect(await setup.fingerprint()).toBe(fingerprint);
				expect(await policyTables(setup)).toEqual({ present: true, versions: 1 });
				expect(setup.kit.policyLabel()).toBe(label);
				// Publish the next generation through the kit's versioned Sharing: the label changes and
				// operations decide under it (viewer no longer reads), so no static fallback answers.
				const versioned = setup.kit.sharing as VersionedResourceSharing<never>;
				const actor = { type: "user", id: aliceUser.id };
				const saved = await versioned.policies.saveDraft({ policy: NEXT_POLICY, actor });
				expect(saved).toMatchObject({ ok: true });
				const published = await versioned.policies.publish({
					digest: (saved as { digest: string }).digest,
					expectedGeneration: label.split(":")[0] as string,
					actor,
				});
				expect(published).toMatchObject({ ok: true, code: "ACTIVATED" });
				const next = ((await (await scope(alice)).json()) as { scope: { policy: string } }).scope
					.policy;
				expect(next).not.toBe(label);
				expect(next).toBe(
					`${(published as { generation: string }).generation}:${(published as { digest: string }).digest}`,
				);
				expect(
					(await bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toMatchObject({ allowed: false });
				console.log(`EVIDENCE versioned-labels ${JSON.stringify({ label, next })}`);
			});
		},
		TIMEOUT,
	);

	test(
		"a failed apply stays pending and recovers with one seed; a close during apply cannot publish",
		async () => {
			await withSetup(async (setup) => {
				// Better Auth's migration only: the application table is missing, so apply() fails.
				await (await setup.auth.$context).runMigrations();
				const failed = await getRolebookMigrations(setup.auth)
					.apply()
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				expect(failed).toBeInstanceOf(Error);
				expect(await pendingCode(() => setup.kit.sharing)).toBe("MIGRATIONS_PENDING");
				const alice = new Agent(setup.auth.handler);
				await signUp(alice, "Alice", "alice@example.test");
				await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				await expectUnavailable(await scope(alice));
				// The application creates its table; an explicit reapply recovers, with one seed.
				await setup.pool.query(
					"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
				);
				await getRolebookMigrations(setup.auth).apply();
				expect(await policyTables(setup)).toEqual({ present: true, versions: 1 });
				expect((await scope(alice)).status).toBe(200);
			});
			await withSetup(async (setup) => {
				await setup.migrate(false);
				const inFlight = getRolebookMigrations(setup.auth).apply();
				await setup.kit.close();
				const closed = await inFlight.then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(closed).toBeInstanceOf(RolebookConfigurationError);
				expect((closed as RolebookConfigurationError).code).toBe("KIT_CLOSED");
				expect(await pendingCode(() => setup.kit.sharing)).toBe("KIT_CLOSED");
				const alice = new Agent(setup.auth.handler);
				await signUp(alice, "Alice", "alice@example.test");
				await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				await expectUnavailable(await scope(alice));
				await expectUnavailable(
					await post(alice, "sharing.authorize", { resource: PROJECT, action: "read" }),
				);
				expect(await pendingCode(() => getRolebookMigrations(setup.auth).apply())).toBe(
					"KIT_CLOSED",
				);
			});
		},
		TIMEOUT,
	);

	/** A ready versioned kit: Alice owns p1 in Acme, Bob is a member; the durable counts. */
	async function readyWorld(setup: PgSetup) {
		await setup.migrate(false);
		await getRolebookMigrations(setup.auth).apply();
		const alice = new Agent(setup.auth.handler);
		const bob = new Agent(setup.auth.handler);
		const aliceUser = await signUp(alice, "Alice", "alice@example.test");
		const bobUser = await signUp(bob, "Bob", "bob@example.test");
		const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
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
		expect((await scope(alice)).status).toBe(200);
		const durable = async () => {
			const { rows } = await setup.admin.query(
				`SELECT (SELECT count(*)::int FROM "${setup.schema}"."${setup.prefix}_rolebook_member") AS members,
  (SELECT count(*)::int FROM "${setup.schema}"."${setup.prefix}_rolebook_audit") AS audit,
  (SELECT count(*)::int FROM "${setup.schema}"."${setup.prefix}_rolebook_idempotency") AS keys`,
			);
			return rows[0];
		};
		const grantBob = () =>
			post(alice, "sharing.execute", {
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: bobUser.id },
					role: "viewer",
					idempotencyKey: "close-race",
				},
			});
		return { alice, durable, grantBob };
	}

	/**
	 * Hold the next readiness answer (its real probe has completed) until the kit has closed, then
	 * release it. Returns the response of `request`, the Rolebook statements seen while it was held,
	 * and those after.
	 */
	async function closeWhileAwaitingReadiness(setup: PgSetup, request: () => Promise<Response>) {
		let entered!: () => void;
		const inProbe = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		useReadyProbeHook(async () => {
			entered();
			await gate;
		});
		try {
			const pending = request();
			await inProbe;
			const held = setup.spy.statements.length;
			await setup.kit.close();
			release();
			const response = await pending;
			return { response, held, after: setup.spy.statements.length };
		} finally {
			useReadyProbeHook(undefined);
		}
	}

	test(
		"ready kit: a rejected readiness probe, and a close while an operation awaits readiness, answer the exact 503",
		async () => {
			await withSetup(async (setup) => {
				const w = await readyWorld(setup);
				// A rejected probe: scope and operations are schema-unavailable, not internal errors.
				useReadyProbeHook(async () => {
					throw new Error("readiness probe unavailable");
				});
				try {
					await expectUnavailable(await scope(w.alice));
					await expectUnavailable(await w.grantBob());
				} finally {
					useReadyProbeHook(undefined);
				}
				expect((await scope(w.alice)).status).toBe(200);
				// Close while an operation awaits its probe: the exact 503, no core statement, no effect.
				const before = await w.durable();
				const raced = await closeWhileAwaitingReadiness(setup, w.grantBob);
				await expectUnavailable(raced.response);
				expect(raced.after).toBe(raced.held);
				expect(await w.durable()).toEqual(before);
				expect((await w.alice.json("/get-session")).status).toBe(200);
			});
		},
		TIMEOUT,
	);

	test(
		"ready kit: a close while active-organization scope awaits readiness answers the exact 503",
		async () => {
			await withSetup(async (setup) => {
				const w = await readyWorld(setup);
				const before = await w.durable();
				const raced = await closeWhileAwaitingReadiness(setup, () => scope(w.alice));
				await expectUnavailable(raced.response);
				expect(raced.after).toBe(raced.held);
				expect(await w.durable()).toEqual(before);
				expect((await w.alice.json("/get-session")).status).toBe(200);
			});
		},
		TIMEOUT,
	);

	test(
		"strict listing on the production executor follows the published policy generation",
		async () => {
			await withSetup(
				async (setup) => {
					await setup.migrate(false);
					await getRolebookMigrations(setup.auth).apply();
					const alice = new Agent(setup.auth.handler);
					const bob = new Agent(setup.auth.handler);
					const aliceUser = await signUp(alice, "Alice", "alice@example.test");
					const bobUser = await signUp(bob, "Bob", "bob@example.test");
					const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
					await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
					await setActive(bob, acme.id);
					const owner = { type: "user", id: aliceUser.id };
					for (const id of ["p1", "p2"]) {
						await setup.pool.query(
							"INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')",
							[acme.id, id],
						);
						expect(
							await setup.kit.adapters.project.initializeResource({
								tenantId: acme.id,
								resourceId: id,
								owner,
								actor: owner,
								occurredAt: new Date(),
							}),
						).toBe("applied");
					}
					for (const [id, role] of [
						["p1", "viewer"],
						["p2", "editor"],
					] as const) {
						const granted = await post(alice, "sharing.execute", {
							command: {
								kind: "grantRole",
								resource: { type: "project", id },
								subject: { type: "user", id: bobUser.id },
								role,
								idempotencyKey: `bob-${id}`,
							},
						});
						expect(await granted.json()).toMatchObject({ ok: true, code: "APPLIED" });
					}
					const list = async () => {
						const response = await post(bob, "sharing.listAccessible", {
							type: "project",
							action: "read",
							limit: 10,
						});
						const body = (await response.json()) as {
							resources?: { resource: { id: string } }[];
						};
						return {
							status: response.status,
							ids: (body.resources ?? []).map((item) => item.resource.id),
						};
					};
					const label = async () =>
						((await (await scope(bob)).json()) as { scope: { policy: string } }).scope.policy;
					// Generation 1: viewer and editor both read.
					const first = await list();
					const firstLabel = await label();
					expect(first).toEqual({ status: 200, ids: ["p1", "p2"] });
					const [generation, ...digest] = firstLabel.split(":");
					expect(generation).toBe("1");
					expect(digest.join(":")).toMatch(POLICY_DIGEST);
					// Publish generation 2, where viewer no longer reads: the next page follows it.
					const versioned = setup.kit.sharing as VersionedResourceSharing<never>;
					const saved = await versioned.policies.saveDraft({ policy: NEXT_POLICY, actor: owner });
					expect(saved).toMatchObject({ ok: true });
					const published = await versioned.policies.publish({
						digest: (saved as { digest: string }).digest,
						expectedGeneration: "1",
						actor: owner,
					});
					expect(published).toMatchObject({ ok: true, code: "ACTIVATED", generation: "2" });
					const second = await list();
					const secondLabel = await label();
					expect(second).toEqual({ status: 200, ids: ["p2"] });
					expect(secondLabel).toBe(`2:${(published as { digest: string }).digest}`);
					console.log(
						`EVIDENCE versioned-listing ${JSON.stringify({ first, firstLabel, second, secondLabel })}`,
					);
				},
				{ checked: true },
			);
		},
		TIMEOUT,
	);
});

describe.skipIf(POSTGRES_URL === undefined)(
	"PostgreSQL: a policy store schema other than the search_path",
	() => {
		test(
			"migration, readiness and rollback use storage.policyStore.schema, and put no policy-store relation or function on the search_path",
			async () => {
				const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
				const configured = `rbps_${id}`;
				const elsewhere = `rbpe_${id}`;
				const prefix = `rbpp_${id}`;
				const pol = `${prefix}_pol`;
				const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
				// Every Rolebook and Better Auth connection resolves unqualified names in `elsewhere`.
				const pool = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 8,
					options: `-c search_path=${elsewhere}`,
				});
				/** The policy family's relations and functions in `schema`. */
				const family = async (schema: string) =>
					(
						await admin.query(
							`SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND starts_with(c.relname::text, $2)
UNION ALL SELECT p.proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1 AND starts_with(p.proname::text, $2) ORDER BY 1`,
							[schema, `${pol}_`],
						)
					).rows.map((row) => row.name as string);
				try {
					await admin.query(`CREATE SCHEMA "${configured}"; CREATE SCHEMA "${elsewhere}"`);
					const kit = await createBetterAuthSharing({
						storage: {
							dialect: "postgres",
							pool,
							executor: createPgExecutor(pool),
							policyStore: { tablePrefix: pol, schema: configured },
						},
						definition: { policy, resources },
						descriptors: { project: postgresDescriptor(configured, prefix) },
						invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
						listingCursorKey: LISTING_KEY,
					});
					const auth = createAuth(kit, pool);
					await (await auth.$context).runMigrations();
					await admin.query(
						`CREATE TABLE "${configured}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
					);
					expect(kit.migrations.compile()).toContain(`"${configured}"."${pol}_policy_version"`);

					// Migration: the policy family is created in the configured schema only, and the
					// store built on it initializes there.
					await getRolebookMigrations(auth).apply();
					const created = await family(configured);
					for (const table of [
						"policy_version",
						"policy_active",
						"policy_activation",
						"tenant_role",
						"tenant_role_revision",
						"policy_audit",
						"policy_header",
						"policy_catalog",
						"policy_header_guard",
						"policy_catalog_guard",
					])
						expect(created).toContain(`${pol}_${table}`);
					expect(await family(elsewhere)).toEqual([]);
					expect(await kit.ready()).toBe(true);

					// A same-named policy family on the search_path, which no step may touch.
					const decoy = createPgExecutor(admin);
					await applyPostgresMigrations(
						decoy,
						createPolicyStoreMigrations({ tablePrefix: pol, schema: elsewhere }),
					);
					const decoyFamily = await family(elsewhere);
					expect(decoyFamily).toContain(`${pol}_policy_audit`);
					// Readiness probes the whole family in the configured schema: any one table missing
					// there is not ready, even with a same-named table on the search_path.
					for (const table of ["policy_audit", "policy_header", "policy_catalog"]) {
						await admin.query(
							`ALTER TABLE "${configured}"."${pol}_${table}" RENAME TO "${pol}_${table}_moved"`,
						);
						expect({ table, ready: await kit.ready() }).toEqual({ table, ready: false });
						await admin.query(
							`ALTER TABLE "${configured}"."${pol}_${table}_moved" RENAME TO "${pol}_${table}"`,
						);
						expect(await kit.ready()).toBe(true);
					}

					// The default rollback keeps the policy family, which holds the audit history, in
					// both schemas.
					const kept = kit.migrations.rollback();
					expect(kept.some((step) => step.name.startsWith("policy-store:"))).toBe(false);
					for (const step of kept) await pool.query(step.sql);
					expect(await family(configured)).toEqual(created);
					expect(await family(elsewhere)).toEqual(decoyFamily);
					// Rollback with dropAudit, run on the search_path connection, drops the configured
					// family and leaves the same-named family on the search_path alone.
					for (const step of kit.migrations.rollback({ dropAudit: true }))
						await pool.query(step.sql);
					expect(await family(configured)).toEqual([]);
					expect(await family(elsewhere)).toEqual(decoyFamily);
					expect(await kit.ready()).toBe(false);
				} finally {
					await pool.end();
					try {
						await admin.query(
							`DROP SCHEMA IF EXISTS "${configured}" CASCADE; DROP SCHEMA IF EXISTS "${elsewhere}" CASCADE`,
						);
					} finally {
						await admin.end();
					}
				}
			},
			TIMEOUT,
		);
	},
);
