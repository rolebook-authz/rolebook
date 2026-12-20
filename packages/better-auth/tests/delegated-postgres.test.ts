/**
 * Delegated operations (`sharing.delegated.*`) through the Better Auth plugin, on real PostgreSQL:
 * the opt-in allowlist and `404 UNKNOWN_OPERATION` for the rest (`resolveOutcome` always), the six
 * operations over the plugin routes and through the client wrapper, the membership fence against
 * member removal in both orders (synchronized with `pg_blocking_pids()`, never with sleeps) and the
 * SQL a removed member's operation runs, grant cleanup on removal (`revoke` and `retain`) and
 * against a re-add, tenant isolation, restart-stable values, and construction refusals (those
 * that need no database run without one).
 *
 * Every world owns one fresh schema (`pgSetup`), its teardown registered the moment it is
 * acquired, so the file passes under `--randomize`.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { SharingHttpError } from "@rolebook/client";
import { createResponseHeaders } from "@rolebook/server/core";
import {
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createHmacInvitationTokens,
} from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import pg from "pg";
import { sharingClientFor } from "../src/client/transport.js";
import {
	BetterAuthRelationMismatchError,
	kitDelegationCleanup,
	runWithMemberRemovalAbsenceGuard,
} from "../src/factory.js";
import {
	type AnyBetterAuthSharingKit,
	type BetterAuthDelegatedOptions,
	type BetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	RolebookConfigurationError,
	removeMemberAccess,
	rolebook,
} from "../src/index.js";
import { createPostgresBetterAuthSharing } from "../src/postgres.js";
import {
	Agent,
	BASE,
	cleanupAll,
	createAuth,
	createOrganization,
	fileDatabase,
	INVITATION_KEY,
	inviteAndAccept,
	LISTING_KEY,
	onCleanup,
	policy,
	postgresDescriptor,
	resources,
	SECRET,
	setActive,
	signUp,
	sqliteKitOptions,
} from "./harness.js";
import { migrateBetterAuth, POSTGRES_URL, type PgSetup, pgSetup } from "./pg.js";
import { releasePrismaClient } from "./prisma.js";

// The Prisma construction refusal generates a client through pgSetup: remove its directory.
afterAll(releasePrismaClient);

const TIMEOUT = 120_000;
const AUDIENCE = "rolebook-tests";
const ALL = ["check", "issueRoot", "issueChild", "narrow", "revoke", "listGrants"] as const;

afterEach(cleanupAll);

const model = createDelegationGrantModel({
	delegableOperations: [
		{ profile: "check", permission: "project:read" },
		{ profile: "protected.update", permission: "project:update" },
	],
});
const registry = createDelegationFactRegistry({ version: "v1", entries: [] });

/** The workspace (Better Auth organization) anchor, read through the operation's transaction. */
const resolveAnchor: NonNullable<BetterAuthDelegatedOptions["resolveAnchor"]> = async ({
	executor,
	tenantId,
	resource,
}) => {
	if (resource.type !== "workspace" || resource.id !== tenantId) return undefined;
	const { rows } = await executor.query<{ readonly id: string }>(
		'SELECT id FROM "organization" WHERE id = $1',
		[tenantId],
	);
	return rows[0] === undefined ? undefined : { incarnationId: `org:${rows[0].id}` };
};

function delegatedOptions(
	overrides: Partial<BetterAuthDelegatedOptions<typeof resources>> = {},
): BetterAuthDelegatedOptions<typeof resources> {
	return {
		operations: ALL,
		resourceType: "project",
		model,
		registry,
		receivingAudience: AUDIENCE,
		resolveAnchor,
		...overrides,
	};
}

/** One PostgreSQL schema, its teardown registered at acquisition. */
async function acquire(options: Parameters<typeof pgSetup>[0]): Promise<PgSetup> {
	const setup = await pgSetup(options);
	onCleanup(() => setup.teardown());
	return setup;
}

type Ref = { readonly type: "user"; readonly id: string };

/** Alice owns acme and project p1; Bob, Carol and Dave are members; all are active in acme. */
async function world(
	delegated: Partial<BetterAuthDelegatedOptions<typeof resources>> | false = {},
	plugin?: Parameters<typeof rolebook>[1],
	extra: Pick<Parameters<typeof pgSetup>[0] & object, "id"> & {
		readonly kit?: Partial<CreateBetterAuthSharingOptions<typeof resources>>;
	} = {},
) {
	// Everything the kit reports; a refused non-member is an answer, never a report.
	const reported: unknown[] = [];
	const setup = await acquire({
		checked: true,
		policyStore: { qualified: true },
		...(extra.id === undefined ? {} : { id: extra.id }),
		kit: {
			onInternalError: (error) => {
				reported.push(error);
			},
			...(delegated === false ? {} : { delegated: delegatedOptions(delegated) }),
			...extra.kit,
		},
	});
	await setup.migrate();
	// A second Better Auth instance over the same pool, when the plugin options differ.
	const auth =
		plugin === undefined
			? setup.auth
			: createAuth(setup.kit as BetterAuthSharingKit, setup.pool, {
					plugins: [organization(), rolebook(setup.kit, plugin)],
				});
	const agents = {
		alice: new Agent(auth.handler),
		bob: new Agent(auth.handler),
		carol: new Agent(auth.handler),
		dave: new Agent(auth.handler),
	};
	const users: Record<keyof typeof agents, Ref> = {} as never;
	for (const name of Object.keys(agents) as (keyof typeof agents)[]) {
		const user = await signUp(agents[name], name, `${name}@example.com`);
		users[name] = { type: "user", id: user.id };
	}
	const acme = await createOrganization(agents.alice, "Acme", `acme-${crypto.randomUUID()}`);
	await setActive(agents.alice, acme.id);
	for (const name of ["bob", "carol", "dave"] as const) {
		await inviteAndAccept(agents.alice, agents[name], acme.id, `${name}@example.com`);
		await setActive(agents[name], acme.id);
	}
	const project = async (id: string, owner: Ref, tenant = acme.id) => {
		await setup.pool.query("INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')", [
			tenant,
			id,
		]);
		expect(
			await setup.kit.adapters.project.initializeResource({
				tenantId: tenant,
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: new Date(),
			}),
		).toBe("applied");
		const { rows } = await setup.pool.query(
			`SELECT incarnation_id FROM "${setup.prefix}_rolebook_owner" WHERE tenant_id = $1 AND resource_id = $2`,
			[tenant, id],
		);
		return { ref: { type: "project", id } as const, incarnationId: String(rows[0].incarnation_id) };
	};
	const p1 = await project("p1", users.alice);
	return { setup, auth, agents, users, acme, project, p1, reported };
}

type World = Awaited<ReturnType<typeof world>>;

const grants = (setup: PgSetup) =>
	`"${setup.schema}"."${setup.prefix}_rolebook_delegation_grant_v1"`;
const audits = (setup: PgSetup) =>
	`"${setup.schema}"."${setup.prefix}_rolebook_delegation_audit_v1"`;

function bounds(
	target: {
		readonly ref: { readonly type: string; readonly id: string };
		readonly incarnationId: string;
	},
	overrides: Record<string, unknown> = {},
) {
	return {
		operations: [{ profile: "check", permission: "project:read", fields: { resourceWide: true } }],
		modes: ["check"],
		anchors: [{ resource: target.ref, incarnationId: target.incarnationId, appliesTo: "self" }],
		notBefore: 0,
		expiresAt: Date.now() + 3_600_000,
		...overrides,
	};
}

/** A root grant from `issuer` to `delegate` through the plugin route. */
async function issueRoot(
	w: World,
	issuer: Agent,
	delegate: Ref,
	options: {
		readonly hops?: number;
		readonly audience?: string;
		readonly target?: World["p1"];
	} = {},
): Promise<string> {
	const { status, body } = await issuer.sharing("sharing.delegated.issueRoot", {
		delegate,
		audience: options.audience ?? AUDIENCE,
		bounds: bounds(options.target ?? w.p1),
		maxOnwardHops: options.hops ?? 1,
		idempotencyKey: crypto.randomUUID(),
	});
	expect(status).toBe(200);
	expect(body).toMatchObject({ ok: true, code: "APPLIED" });
	return body.grantId as string;
}

function checkBody(w: World, grantId: string, represented: Ref, audience = AUDIENCE) {
	return {
		dispatch: { grantId, representedSubject: represented, audience },
		resource: w.p1.ref,
		permission: "project:read",
	};
}

async function count(setup: PgSetup, table: string, where = "TRUE", values: unknown[] = []) {
	const { rows } = await setup.admin.query(
		`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
		values,
	);
	return rows[0].n as number;
}

/** A raw connection to the world's schema, closed at cleanup. */
async function connect(setup: PgSetup): Promise<pg.Client & { readonly pid: number }> {
	const client = new pg.Client({
		connectionString: POSTGRES_URL,
		options: `-c search_path=${setup.schema}`,
	});
	await client.connect();
	onCleanup(() => client.end());
	const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
	return Object.assign(client, { pid: rows[0].pid as number });
}

/** Repeated catalog reads (no timer) until `read` answers a value. */
async function until<T>(what: string, read: () => Promise<T | undefined>): Promise<T> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
	}
}

/**
 * The backend `blocker` blocks while waiting in a statement matching `statement`. The activity row
 * and the lock graph are read in one query but not atomically (the row's text can still be the
 * previous statement), so the match is part of the wait, not a separate assertion.
 */
function blockedBy(watcher: pg.Client, blocker: number, statement = "") {
	return until(`a backend blocked by ${blocker} in ${statement || "any statement"}`, async () => {
		const { rows } = await watcher.query(
			"SELECT pid, query FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock' AND strpos(query, $2) > 0",
			[blocker, statement],
		);
		return rows[0] as { readonly pid: number; readonly query: string } | undefined;
	});
}

/**
 * One operation of `actor` raced against the removal of `actor`'s member row, in a fixed order.
 *
 * - `removal-first`: a transaction holds `EXCLUSIVE` on Better Auth's member table, the operation
 *   starts and blocks on the membership fence (`FOR SHARE`), the transaction deletes the member row
 *   and commits, then the operation finishes.
 * - `operation-first`: a transaction holds `ACCESS EXCLUSIVE` on `lock`, a table the operation
 *   reads only after its fence; the operation blocks there, holding the member row; the removal
 *   then blocks on the operation; the lock is released, the operation finishes, then the removal.
 *
 * The member row is restored afterwards, so the next race starts from the same world.
 */
async function race<T>(
	w: World,
	order: "removal-first" | "operation-first",
	actor: Ref,
	lock: string,
	operation: () => Promise<T>,
): Promise<T> {
	const [locker, remover, watcher] = [
		await connect(w.setup),
		await connect(w.setup),
		await connect(w.setup),
	];
	const memberRow = (
		await watcher.query(
			'SELECT row_to_json(m) AS row FROM "member" m WHERE "organizationId" = $1 AND "userId" = $2',
			[w.acme.id, actor.id],
		)
	).rows[0].row;
	const remove = 'DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2';
	let result: T;
	if (order === "removal-first") {
		await locker.query("BEGIN");
		await locker.query('LOCK TABLE "member" IN EXCLUSIVE MODE');
		const running = operation();
		// The operation waits in the membership fence (`... "member" ... FOR SHARE`), before
		// anything else of its transaction.
		const blocked = await blockedBy(watcher, locker.pid, "FOR SHARE");
		expect(blocked.query).toContain('"member"');
		expect((await locker.query(remove, [w.acme.id, actor.id])).rowCount).toBe(1);
		await locker.query("COMMIT");
		result = await running;
	} else {
		await locker.query("BEGIN");
		await locker.query(`LOCK TABLE ${lock} IN ACCESS EXCLUSIVE MODE`);
		const running = operation();
		// The operation reached the locked table, which it reads only after its fence.
		const blocked = await blockedBy(
			watcher,
			locker.pid,
			(lock.split(".").pop() as string).replaceAll('"', ""),
		);
		const removal = remover.query(remove, [w.acme.id, actor.id]);
		// The removal waits for the operation: the operation holds the member row it fenced.
		const waiting = await blockedBy(watcher, blocked.pid, "DELETE");
		expect(waiting.pid).toBe(remover.pid);
		await locker.query("COMMIT");
		result = await running;
		expect((await removal).rowCount).toBe(1);
	}
	await watcher.query(
		'INSERT INTO "member" SELECT * FROM json_populate_record(NULL::"member", $1)',
		[memberRow],
	);
	return result;
}

/** The client wrapper over the plugin routes, as `agent` (its cookies, its origin). */
function clientFor(w: World, agent: Agent, actor: Ref, onUnauthenticated = () => {}) {
	return sharingClientFor(
		{ actor: actor.id, tenant: w.acme.id, policy: "label" },
		`${BASE}/rolebook`,
		onUnauthenticated,
		(input, init) =>
			agent.request(input.slice(BASE.length), {
				method: "POST",
				rawBody: init.body as string,
				headers: Object.fromEntries(new Headers(init.headers).entries()),
			}),
	);
}

const SPOOFED = { tenantId: "other", actor: { type: "user", id: "x" } };
const REFUSED = { ok: false, code: "REFUSED" };

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL: delegated operations", () => {
	test(
		"the six operations through the plugin routes; resolveOutcome is UNKNOWN_OPERATION",
		async () => {
			const w = await world();
			const { alice, bob, carol } = w.agents;
			const issueRequest = {
				delegate: w.users.bob,
				audience: AUDIENCE,
				bounds: bounds(w.p1),
				maxOnwardHops: 1,
				idempotencyKey: crypto.randomUUID(),
			};
			const root = await alice.sharing("sharing.delegated.issueRoot", issueRequest);
			expect(root.status).toBe(200);
			expect(root.body).toMatchObject({ ok: true, code: "APPLIED" });
			const rootId = root.body.grantId as string;
			// The idempotent replay, and a conflicting reuse of the key.
			expect((await alice.sharing("sharing.delegated.issueRoot", issueRequest)).body).toEqual({
				ok: true,
				code: "ALREADY_APPLIED",
				grantId: rootId,
			});
			expect(
				(await alice.sharing("sharing.delegated.issueRoot", { ...issueRequest, maxOnwardHops: 0 }))
					.body,
			).toEqual({ ok: false, code: "CONFLICT" });
			const check = await bob.sharing(
				"sharing.delegated.check",
				checkBody(w, rootId, w.users.alice),
			);
			expect(check.status).toBe(200);
			expect(check.body.code).toBe("ALLOWED");
			// Another member is not the delegate.
			expect(
				(await carol.sharing("sharing.delegated.check", checkBody(w, rootId, w.users.alice))).body,
			).toEqual({ code: "REFUSED" });
			const child = await bob.sharing("sharing.delegated.issueChild", {
				parentGrantId: rootId,
				delegate: w.users.carol,
				bounds: bounds(w.p1, { expiresAt: Date.now() + 1_800_000 }),
				idempotencyKey: crypto.randomUUID(),
			});
			expect(child.body).toMatchObject({ ok: true, code: "APPLIED" });
			const listed = await alice.sharing("sharing.delegated.listGrants", {
				role: "issuer",
				limit: 10,
			});
			expect(listed.status).toBe(200);
			expect(listed.body.ok).toBe(true);
			expect(listed.body.grants.map((grant: { id: string }) => grant.id)).toEqual([rootId]);
			const represented = await alice.sharing("sharing.delegated.listGrants", {
				role: "representedSubject",
				limit: 10,
			});
			expect(represented.body.grants).toHaveLength(2);
			const narrowed = await alice.sharing("sharing.delegated.narrow", {
				grantId: rootId,
				expectedRevision: 1,
				maxOnwardHops: 0,
			});
			expect(narrowed.body).toEqual({ ok: true, code: "APPLIED", grantId: rootId });
			// Narrowing below the child's hop revoked the child.
			expect(
				await count(w.setup, grants(w.setup), "id = $1 AND revoked_at IS NOT NULL", [
					child.body.grantId,
				]),
			).toBe(1);
			// Not served through the plugin: the core's 404, after admission.
			const outcome = await bob.sharing("sharing.delegated.resolveOutcome", {
				attemptHandle: "handle",
				intent: {},
			});
			expect(outcome.status).toBe(404);
			expect(outcome.body.error.code).toBe("UNKNOWN_OPERATION");
			// Only the issuer or the represented subject may revoke.
			expect((await carol.sharing("sharing.delegated.revoke", { grantId: rootId })).body).toEqual(
				REFUSED,
			);
			expect((await alice.sharing("sharing.delegated.revoke", { grantId: rootId })).body).toEqual({
				ok: true,
				code: "APPLIED",
				grantId: rootId,
			});
			expect(
				(await bob.sharing("sharing.delegated.check", checkBody(w, rootId, w.users.alice))).body,
			).toEqual({ code: "REFUSED" });
		},
		TIMEOUT,
	);

	test(
		"the client wrapper: 401 handling, and 404 UNKNOWN_OPERATION for an operation not served",
		async () => {
			const w = await world();
			const unauthenticated: string[] = [];
			const alice = clientFor(w, w.agents.alice, w.users.alice, () =>
				unauthenticated.push("alice"),
			);
			const bob = clientFor(w, w.agents.bob, w.users.bob, () => unauthenticated.push("bob"));
			const root = await alice.delegated.issueRoot({
				delegate: w.users.bob,
				audience: AUDIENCE,
				bounds: bounds(w.p1),
				maxOnwardHops: 1,
				idempotencyKey: crypto.randomUUID(),
			} as never);
			if (!root.ok) throw new Error(root.code);
			expect(
				(await bob.delegated.check(checkBody(w, root.grantId, w.users.alice) as never)).code,
			).toBe("ALLOWED");
			expect(
				await bob.delegated.issueChild({
					parentGrantId: root.grantId,
					delegate: w.users.carol,
					bounds: bounds(w.p1, { expiresAt: Date.now() + 1_800_000 }),
					idempotencyKey: crypto.randomUUID(),
				} as never),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await alice.delegated.listGrants({ role: "issuer", limit: 5 })).toMatchObject({
				ok: true,
				grants: [{ id: root.grantId, status: "active" }],
			});
			expect(
				await alice.delegated.narrow({
					grantId: root.grantId,
					expectedRevision: 1,
					maxOnwardHops: 0,
				}),
			).toEqual({ ok: true, code: "APPLIED", grantId: root.grantId });
			const outcome = await bob.delegated
				.resolveOutcome({ attemptHandle: "handle", intent: {} })
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			expect(outcome).toBeInstanceOf(SharingHttpError);
			expect((outcome as SharingHttpError).status).toBe(404);
			expect((outcome as SharingHttpError).code).toBe("UNKNOWN_OPERATION");
			expect(await alice.delegated.revoke({ grantId: root.grantId })).toEqual({
				ok: true,
				code: "APPLIED",
				grantId: root.grantId,
			});
			// A signed-out session: 401, the listener called, the error rethrown unchanged.
			await w.agents.bob.json("/sign-out", { body: {} });
			for (const call of [
				() => bob.delegated.check(checkBody(w, root.grantId, w.users.alice) as never),
				() => bob.delegated.listGrants({ role: "issuer", limit: 1 }),
				() => bob.delegated.resolveOutcome({ attemptHandle: "handle", intent: {} }),
			]) {
				const error = await call().then(
					() => undefined,
					(caught: unknown) => caught,
				);
				expect(error).toBeInstanceOf(SharingHttpError);
				expect((error as SharingHttpError).status).toBe(401);
			}
			expect(unauthenticated).toEqual(["bob", "bob", "bob"]);
			// An operation the server leaves out: the client's ordinary error with the server's code,
			// never a retry elsewhere.
			const narrow = await world({ operations: ["check"] });
			const limited = clientFor(narrow, narrow.agents.alice, narrow.users.alice);
			const missing = await limited.delegated
				.issueRoot({
					delegate: narrow.users.bob,
					audience: AUDIENCE,
					bounds: bounds(narrow.p1),
					maxOnwardHops: 0,
					idempotencyKey: crypto.randomUUID(),
				} as never)
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			expect(missing).toBeInstanceOf(SharingHttpError);
			expect((missing as SharingHttpError).status).toBe(404);
			expect((missing as SharingHttpError).code).toBe("UNKNOWN_OPERATION");
		},
		TIMEOUT,
	);

	test(
		"authentication, active organization and spoofed fields",
		async () => {
			const w = await world();
			const root = await issueRoot(w, w.agents.alice, w.users.bob);
			// Undeclared keys, at the top level or nested, are 400 before any dispatch.
			for (const [operation, body] of [
				["sharing.delegated.check", { ...checkBody(w, root, w.users.alice), ...SPOOFED }],
				[
					"sharing.delegated.check",
					{
						...checkBody(w, root, w.users.alice),
						dispatch: { ...checkBody(w, root, w.users.alice).dispatch, actor: w.users.alice },
					},
				],
				["sharing.delegated.listGrants", { role: "issuer", limit: 1, receivingAudience: "x" }],
				["sharing.delegated.revoke", { grantId: root, onBehalfOf: w.users.alice }],
			] as const) {
				const answer = await w.agents.bob.sharing(operation, body);
				expect(answer.status).toBe(400);
				expect(answer.body.error.code).toBe("INVALID_REQUEST");
			}
			// No session, and a session without an active organization: 401.
			const anonymous = new Agent(w.auth.handler);
			expect(
				(await anonymous.sharing("sharing.delegated.listGrants", { role: "issuer", limit: 1 }))
					.status,
			).toBe(401);
			const eve = new Agent(w.auth.handler);
			await signUp(eve, "eve", "eve@example.com");
			const inactive = await eve.sharing("sharing.delegated.listGrants", {
				role: "issuer",
				limit: 1,
			});
			expect(inactive.status).toBe(401);
			expect(inactive.body.error.code).toBe("UNAUTHENTICATED");
			// The expected-scope headers refuse a stale client.
			expect(
				(
					await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, root, w.users.alice), {
						"x-rolebook-tenant": "another-organization",
					})
				).status,
			).toBe(401);
		},
		TIMEOUT,
	);

	test(
		"off by default: no route, no table, the core's 404, no kit.delegated",
		async () => {
			const w = await world(false);
			expect(w.setup.kit.delegated).toBeUndefined();
			const response = await w.agents.alice.request("/rolebook/v1/sharing.delegated.check", {
				method: "POST",
				body: {},
			});
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("");
			expect(w.setup.kit.migrations.steps.some((step) => /delegat|protected/.test(step.name))).toBe(
				false,
			);
			expect(
				Object.values(w.setup.kit.schema).some((model) =>
					/delegat|protected/.test(model.modelName),
				),
			).toBe(false);
			const core = await w.setup.kit.core.run({
				operation: "sharing.delegated.check",
				request: new Request(`${BASE}/rolebook/v1/sharing.delegated.check`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{}",
				}),
				context: { tenantId: w.acme.id, actor: w.users.alice },
				headers: createResponseHeaders(),
			});
			expect(core.status).toBe(404);
			expect((await core.json()).error.code).toBe("UNKNOWN_OPERATION");
		},
		TIMEOUT,
	);

	test(
		"the allowlist: only the listed operations are dispatched; the rest are UNKNOWN_OPERATION",
		async () => {
			const w = await world({ operations: ["check", "listGrants"] });
			expect(w.setup.kit.delegated?.operations).toEqual(["check", "listGrants"]);
			for (const operation of ["issueRoot", "issueChild", "narrow", "revoke", "resolveOutcome"]) {
				// Routed and admitted, then the standard error body, as a server without dispatch.
				const response = await w.agents.alice.sharing(`sharing.delegated.${operation}`, {});
				expect(response.status).toBe(404);
				expect(response.body).toEqual({
					error: { code: "UNKNOWN_OPERATION", message: expect.any(String) },
				});
				const anonymous = await new Agent(w.auth.handler).sharing(
					`sharing.delegated.${operation}`,
					{},
				);
				expect(anonymous.status).toBe(401);
				// The kit's core answers an operation left out exactly as a core without dispatch.
				const core = await w.setup.kit.core.run({
					operation: `sharing.delegated.${operation}` as never,
					request: new Request(`${BASE}/rolebook/v1/sharing.delegated.${operation}`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: "{}",
					}),
					context: { tenantId: w.acme.id, actor: w.users.alice },
					headers: createResponseHeaders(),
				});
				expect(core.status).toBe(404);
				expect((await core.json()).error.code).toBe("UNKNOWN_OPERATION");
			}
			expect(
				(await w.agents.alice.sharing("sharing.delegated.listGrants", { role: "issuer", limit: 1 }))
					.body,
			).toEqual({ ok: true, grants: [] });
			expect(
				(
					await w.agents.bob.sharing(
						"sharing.delegated.check",
						checkBody(w, "missing-grant", w.users.alice),
					)
				).body,
			).toEqual({ code: "REFUSED" });
			// Direct operations are untouched.
			expect(
				(
					await w.agents.alice.sharing("sharing.authorize", {
						resource: w.p1.ref,
						action: "read",
					})
				).body,
			).toMatchObject({ allowed: true });
		},
		TIMEOUT,
	);

	test(
		"tenant isolation: a grant of one organization is nothing in another",
		async () => {
			const w = await world();
			const root = await issueRoot(w, w.agents.alice, w.users.bob);
			const globex = await createOrganization(
				w.agents.alice,
				"Globex",
				`globex-${crypto.randomUUID()}`,
			);
			await inviteAndAccept(w.agents.alice, w.agents.bob, globex.id, "bob@example.com");
			await w.project("p1", w.users.alice, globex.id);
			await setActive(w.agents.alice, globex.id);
			await setActive(w.agents.bob, globex.id);
			// Same project id, same users, another tenant: the grant does not exist there.
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, root, w.users.alice)))
					.body,
			).toEqual({ code: "REFUSED" });
			for (const role of ["issuer", "representedSubject"]) {
				expect(
					(await w.agents.alice.sharing("sharing.delegated.listGrants", { role, limit: 10 })).body,
				).toEqual({ ok: true, grants: [] });
			}
			expect(
				(await w.agents.alice.sharing("sharing.delegated.revoke", { grantId: root })).body,
			).toEqual(REFUSED);
			expect(await count(w.setup, grants(w.setup), "id = $1 AND revoked_at IS NULL", [root])).toBe(
				1,
			);
			await setActive(w.agents.bob, w.acme.id);
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, root, w.users.alice)))
					.body.code,
			).toBe("ALLOWED");
		},
		TIMEOUT,
	);
});

/**
 * One race per operation: who acts, which table the operation reaches only after its fence, the
 * operation itself, and what each order must leave behind.
 */
interface RaceCase {
	readonly actor: (w: World) => Ref;
	readonly lock: (w: World) => string;
	readonly prepare: (w: World) => Promise<Record<string, string>>;
	readonly run: (w: World, prepared: Record<string, string>) => Promise<{ readonly body: any }>;
	readonly refused: (w: World, prepared: Record<string, string>, body: any) => Promise<void>;
	readonly applied: (w: World, prepared: Record<string, string>, body: any) => Promise<void>;
}

const owner = (w: World) => `"${w.setup.prefix}_rolebook_owner"`;

const RACES: Readonly<Record<(typeof ALL)[number], RaceCase>> = {
	check: {
		actor: (w) => w.users.bob,
		lock: owner,
		prepare: async (w) => ({ root: await issueRoot(w, w.agents.alice, w.users.bob) }),
		run: (w, p) =>
			w.agents.bob.sharing(
				"sharing.delegated.check",
				checkBody(w, p.root as string, w.users.alice),
			),
		refused: async (_w, _p, body) => expect(body).toEqual({ code: "REFUSED" }),
		applied: async (_w, _p, body) => expect(body.code).toBe("ALLOWED"),
	},
	issueRoot: {
		actor: (w) => w.users.alice,
		lock: (w) => grants(w.setup),
		prepare: async () => ({}),
		run: (w) =>
			w.agents.alice.sharing("sharing.delegated.issueRoot", {
				delegate: w.users.carol,
				audience: AUDIENCE,
				bounds: bounds(w.p1),
				maxOnwardHops: 0,
				idempotencyKey: crypto.randomUUID(),
			}),
		refused: async (w, _p, body) => {
			expect(body).toEqual(REFUSED);
			expect(await count(w.setup, grants(w.setup))).toBe(0);
		},
		applied: async (w, _p, body) => {
			expect(body).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await count(w.setup, grants(w.setup))).toBe(1);
		},
	},
	issueChild: {
		actor: (w) => w.users.bob,
		lock: (w) => grants(w.setup),
		prepare: async (w) => ({ root: await issueRoot(w, w.agents.alice, w.users.bob) }),
		run: (w, p) =>
			w.agents.bob.sharing("sharing.delegated.issueChild", {
				parentGrantId: p.root,
				delegate: w.users.carol,
				bounds: bounds(w.p1, { expiresAt: Date.now() + 1_800_000 }),
				idempotencyKey: crypto.randomUUID(),
			}),
		refused: async (w, _p, body) => {
			expect(body).toEqual(REFUSED);
			expect(await count(w.setup, grants(w.setup))).toBe(1);
		},
		applied: async (w, _p, body) => {
			expect(body).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await count(w.setup, grants(w.setup))).toBe(2);
		},
	},
	narrow: {
		actor: (w) => w.users.alice,
		lock: (w) => grants(w.setup),
		prepare: async (w) => ({ root: await issueRoot(w, w.agents.alice, w.users.bob) }),
		run: (w, p) =>
			w.agents.alice.sharing("sharing.delegated.narrow", {
				grantId: p.root,
				expectedRevision: 1,
				maxOnwardHops: 0,
			}),
		refused: async (w, p, body) => {
			expect(body).toEqual(REFUSED);
			expect(await count(w.setup, grants(w.setup), "id = $1 AND revision = 1", [p.root])).toBe(1);
		},
		applied: async (w, p, body) => {
			expect(body).toEqual({ ok: true, code: "APPLIED", grantId: p.root });
			expect(await count(w.setup, grants(w.setup), "id = $1 AND revision = 2", [p.root])).toBe(1);
		},
	},
	revoke: {
		actor: (w) => w.users.alice,
		lock: (w) => grants(w.setup),
		prepare: async (w) => ({ root: await issueRoot(w, w.agents.alice, w.users.bob) }),
		run: (w, p) => w.agents.alice.sharing("sharing.delegated.revoke", { grantId: p.root }),
		refused: async (w, p, body) => {
			expect(body).toEqual(REFUSED);
			expect(
				await count(w.setup, grants(w.setup), "id = $1 AND revoked_at IS NULL", [p.root]),
			).toBe(1);
		},
		applied: async (w, p, body) => {
			expect(body).toEqual({ ok: true, code: "APPLIED", grantId: p.root });
			expect(
				await count(w.setup, grants(w.setup), "id = $1 AND revoked_at IS NOT NULL", [p.root]),
			).toBe(1);
		},
	},
	listGrants: {
		actor: (w) => w.users.alice,
		lock: (w) => grants(w.setup),
		prepare: async (w) => ({ root: await issueRoot(w, w.agents.alice, w.users.bob) }),
		run: (w) =>
			w.agents.alice.sharing("sharing.delegated.listGrants", { role: "issuer", limit: 5 }),
		refused: async (_w, _p, body) => expect(body).toEqual(REFUSED),
		applied: async (_w, p, body) =>
			expect(body).toMatchObject({ ok: true, grants: [{ id: p.root }] }),
	},
};

describe.skipIf(POSTGRES_URL === undefined)(
	"PostgreSQL: the membership fence races member removal",
	() => {
		for (const [operation, race_] of Object.entries(RACES))
			for (const order of ["removal-first", "operation-first"] as const)
				test(
					`${operation}: ${order}`,
					async () => {
						const w = await world();
						const prepared = await race_.prepare(w);
						const answer = await race(w, order, race_.actor(w), race_.lock(w), () =>
							race_.run(w, prepared),
						);
						if (order === "removal-first") await race_.refused(w, prepared, answer.body);
						else await race_.applied(w, prepared, answer.body);
						expect(w.reported).toEqual([]);
					},
					TIMEOUT,
				);
	},
);

/** A child grant of `parent` from `issuer` to `delegate`, through the plugin route. */
async function issueChild(w: World, issuer: Agent, parent: string, delegate: Ref, target = w.p1) {
	const { body } = await issuer.sharing("sharing.delegated.issueChild", {
		parentGrantId: parent,
		delegate,
		bounds: bounds(target, { expiresAt: Date.now() + 1_800_000 }),
		idempotencyKey: crypto.randomUUID(),
	});
	expect(body).toMatchObject({ ok: true, code: "APPLIED" });
	return body.grantId as string;
}

async function live(w: World, ids: readonly string[]): Promise<readonly string[]> {
	const { rows } = await w.setup.admin.query(
		`SELECT id FROM ${grants(w.setup)} WHERE id = ANY($1::text[]) AND revoked_at IS NULL ORDER BY id`,
		[ids],
	);
	return rows.map((row) => row.id as string).sort();
}

async function removeThroughBetterAuth(w: World, email: string) {
	const removed = await w.agents.alice.json("/organization/remove-member", {
		body: { memberIdOrEmail: email, organizationId: w.acme.id },
	});
	expect(removed.status).toBe(200);
}

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL: grants after member removal", () => {
	for (const retryBeforeRejoin of [true, false]) {
		test(
			`failed grant cleanup: retry ${retryBeforeRejoin ? "before" : "after"} rejoining`,
			async () => {
				const w = await world();
				const { alice, bob } = w.agents;
				const grant = await issueRoot(w, alice, w.users.bob);
				const target = { organizationId: w.acme.id, userId: w.users.bob.id };
				const check = async () =>
					(await bob.sharing("sharing.delegated.check", checkBody(w, grant, w.users.alice))).body
						.code;
				// Force PostgreSQL to roll back the hook's revocation after Better Auth commits removal.
				const alter = `ALTER TABLE ${grants(w.setup)}`;
				await w.setup.admin.query(
					`${alter} ADD CONSTRAINT block_cleanup CHECK (revoked_at IS NULL)`,
				);
				try {
					await removeThroughBetterAuth(w, "bob@example.com");
				} finally {
					await w.setup.admin.query(`${alter} DROP CONSTRAINT block_cleanup`);
				}
				expect(w.reported).toHaveLength(1);
				expect(w.reported[0]).toMatchObject({ result: { delegationGrantsRevoked: 0 } });
				expect(await live(w, [grant])).toEqual([grant]);
				expect(await check()).toBe("REFUSED");
				if (retryBeforeRejoin) {
					expect(await removeMemberAccess(w.setup.kit, target)).toMatchObject({
						delegationGrantsRevoked: 1,
						refused: {},
					});
					expect(await live(w, [grant])).toEqual([]);
				}
				await inviteAndAccept(alice, bob, w.acme.id, "bob@example.com");
				await setActive(bob, w.acme.id);
				if (!retryBeforeRejoin) {
					expect(await removeMemberAccess(w.setup.kit, target)).toMatchObject({
						delegationGrantsRevoked: 0,
						refused: { MEMBER_ACTIVE: 1 },
					});
					expect(await live(w, [grant])).toEqual([grant]);
				}
				expect(await check()).toBe(retryBeforeRejoin ? "REFUSED" : "ALLOWED");
			},
			TIMEOUT,
		);
	}

	test(
		'"revoke": every grant of the removed user goes, in each role, and a re-add revives none',
		async () => {
			const w = await world();
			const { alice, bob, carol } = w.agents;
			// R1 alice→bob (Bob the delegate), C1 bob→carol (Bob the issuer), R5 bob→carol on Bob's
			// project (Bob issuer and represented subject), C5 carol→dave under R5 (Bob only the
			// represented subject), R3 alice→carol (Bob nowhere), C3 carol→bob under R3 (Bob the
			// delegate of a child).
			const r1 = await issueRoot(w, alice, w.users.bob);
			const c1 = await issueChild(w, bob, r1, w.users.carol);
			const p2 = await w.project("p2", w.users.bob);
			const r5 = await issueRoot(w, bob, w.users.carol, { target: p2 });
			const c5 = await issueChild(w, carol, r5, w.users.dave, p2);
			const r3 = await issueRoot(w, alice, w.users.carol, { hops: 1 });
			const c3 = await issueChild(w, carol, r3, w.users.bob);
			await removeThroughBetterAuth(w, "bob@example.com");
			expect(await live(w, [r1, c1, r5, c5, r3, c3])).toEqual([r3]);
			// The audit: one grant.revoked per grant the cleanup revoked itself, the shallowest live
			// grant first, attributed to that grant's issuer (Carol for C3, though Alice removed Bob).
			// C1 and C5 went with their roots' subtrees and have no event of their own.
			const { rows: revokedEvents } = await w.setup.admin.query(
				`SELECT grant_id, actor_id FROM ${audits(w.setup)} WHERE kind = 'grant.revoked' ORDER BY grant_id`,
			);
			expect(revokedEvents).toEqual(
				[
					{ grant_id: r1, actor_id: w.users.alice.id },
					{ grant_id: r5, actor_id: w.users.bob.id },
					{ grant_id: c3, actor_id: w.users.carol.id },
				].sort((a, b) => (a.grant_id < b.grant_id ? -1 : 1)),
			);
			// Better Auth 1.7 clears activeOrganizationId only on the remover's own session: Bob's
			// sessions still name Acme. The fence, not the session, refuses him.
			const { rows } = await w.setup.admin.query(
				`SELECT DISTINCT "activeOrganizationId" AS active FROM "${w.setup.schema}"."session" WHERE "userId" = $1`,
				[w.users.bob.id],
			);
			expect(rows).toEqual([{ active: w.acme.id }]);
			expect(
				(await bob.sharing("sharing.delegated.listGrants", { role: "issuer", limit: 5 })).body,
			).toEqual(REFUSED);
			expect(
				(await bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice))).body,
			).toEqual({ code: "REFUSED" });
			// Re-added: still revoked, and listed as such.
			await inviteAndAccept(alice, bob, w.acme.id, "bob@example.com");
			await setActive(bob, w.acme.id);
			expect(
				(await bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice))).body,
			).toEqual({ code: "REFUSED" });
			const listed = await alice.sharing("sharing.delegated.listGrants", {
				role: "issuer",
				limit: 10,
				includeRevoked: true,
			});
			expect(listed.body.grants.find((grant: { id: string }) => grant.id === r1)?.status).toBe(
				"revoked",
			);
			// A cleanup that finds the user a member again changes nothing.
			expect(
				await removeMemberAccess(w.setup.kit, {
					organizationId: w.acme.id,
					userId: w.users.carol.id,
				}),
			).toEqual({
				revoked: 0,
				owned: 0,
				refused: { MEMBER_ACTIVE: 1 },
				delegationGrantsRevoked: 0,
			});
			expect(await live(w, [r3])).toEqual([r3]);
			// Carol's member row deleted some other way: the documented manual call revokes R3.
			await w.setup.admin.query(
				`DELETE FROM "${w.setup.schema}"."member" WHERE "organizationId" = $1 AND "userId" = $2`,
				[w.acme.id, w.users.carol.id],
			);
			expect(
				await removeMemberAccess(w.setup.kit, {
					organizationId: w.acme.id,
					userId: w.users.carol.id,
				}),
			).toEqual({
				revoked: 0,
				owned: 0,
				refused: {},
				delegationGrantsRevoked: 1,
			});
			expect(await live(w, [r3])).toEqual([]);
		},
		TIMEOUT,
	);

	test(
		"betterAuthTables.schema: an operation's or a cleanup's own connection that resolves other user and member tables reads no grant and revokes nothing",
		async () => {
			const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
			const schema = `rb17_${id}`;
			const shadow = `${schema}_sh`;
			const w = await world({}, undefined, { id, kit: { betterAuthTables: { schema } } });
			// Every connection of the pool (Better Auth's and the kit's), held at once and given a
			// session search_path: unqualified names then resolve in `shadow` first.
			const everyConnection = async (sql: string) => {
				const clients = await Promise.all(Array.from({ length: 12 }, () => w.setup.pool.connect()));
				try {
					for (const client of clients) await client.query(sql);
				} finally {
					for (const client of clients) client.release();
				}
			};
			onCleanup(async () => {
				await w.setup.admin.query(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
			});
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			const r3 = await issueRoot(w, w.agents.alice, w.users.carol);
			// Bob also holds a direct resource membership on p1.
			const asAlice = () =>
				w.setup.kit.sharing.forTenant({ tenantId: w.acme.id, actor: w.users.alice });
			expect(
				await asAlice().execute({
					kind: "grantRole",
					resource: w.p1.ref,
					subject: w.users.bob,
					role: "viewer",
					idempotencyKey: crypto.randomUUID(),
				} as never),
			).toMatchObject({ ok: true });
			const bobOnP1 = async () => {
				const [snapshot] = await w.setup.kit.adapters.project.readAccessBatch({
					tenantId: w.acme.id,
					resourceIds: [w.p1.ref.id],
					requiredEligibleSubjects: [],
				});
				return snapshot?.memberships.some((membership) => membership.subject.id === w.users.bob.id);
			};
			expect(await bobOnP1()).toBe(true);
			// Stale copies: Bob (and Dave) still members there, Carol not; every user is there.
			await w.setup.admin.query(`CREATE SCHEMA "${shadow}"`);
			for (const table of ["user", "member"])
				await w.setup.admin.query(
					`CREATE TABLE "${shadow}"."${table}" (LIKE "${schema}"."${table}" INCLUDING ALL)`,
				);
			await w.setup.admin.query(`INSERT INTO "${shadow}"."user" SELECT * FROM "${schema}"."user"`);
			await w.setup.admin.query(
				`INSERT INTO "${shadow}"."member" SELECT * FROM "${schema}"."member" WHERE "userId" <> $1`,
				[w.users.carol.id],
			);
			await w.setup.admin.query(
				`DELETE FROM "${schema}"."member" WHERE "organizationId" = $1 AND "userId" = $2`,
				[w.acme.id, w.users.bob.id],
			);
			await everyConnection(`SET search_path TO "${shadow}", "${schema}"`);
			const mismatch = /are not the ones betterAuthTables\.schema/;
			// The operation: UNAVAILABLE and reported, not a decision from the stale member row.
			const core = await w.setup.kit.core.run({
				operation: "sharing.delegated.check",
				request: new Request(`${BASE}/rolebook/v1/sharing.delegated.check`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(checkBody(w, r1, w.users.alice)),
				}),
				context: { tenantId: w.acme.id, actor: w.users.bob },
				headers: createResponseHeaders(),
			});
			expect(await core.json()).toEqual({ code: "UNAVAILABLE" });
			expect(w.reported.some((error) => mismatch.test(String((error as Error)?.message)))).toBe(
				true,
			);
			// The cleanup: Carol is a member in the schema's table, absent from the stale one. Nothing
			// is revoked and the removal fails with the mismatch.
			const failed = await removeMemberAccess(w.setup.kit, {
				organizationId: w.acme.id,
				userId: w.users.carol.id,
			}).then(
				() => undefined,
				(error: unknown) => error as Error & { readonly result?: unknown },
			);
			expect(String((failed?.cause as Error | undefined)?.message)).toMatch(mismatch);
			expect(failed?.result).toEqual({
				revoked: 0,
				owned: 0,
				refused: {},
				delegationGrantsRevoked: 0,
			});
			expect(await live(w, [r1, r3])).toEqual([r1, r3].sort());
			// Bob is still a member in the table Better Auth reads, absent from the schema's: the
			// cleanup stops at the mismatch and revokes neither his grant nor his direct membership.
			const stopped = await removeMemberAccess(w.setup.kit, {
				organizationId: w.acme.id,
				userId: w.users.bob.id,
			}).then(
				() => undefined,
				(error: unknown) => error as Error & { readonly result?: unknown },
			);
			expect(stopped?.message).toMatch(/^Member access removal stopped for /);
			expect(stopped?.cause).toBeInstanceOf(BetterAuthRelationMismatchError);
			expect(stopped?.result).toEqual({
				revoked: 0,
				owned: 0,
				refused: {},
				delegationGrantsRevoked: 0,
			});
			expect(await bobOnP1()).toBe(true);
			expect(await live(w, [r1])).toEqual([r1]);
			// The direct revocation's own transaction checks the relations before any membership read.
			const revocation = await runWithMemberRemovalAbsenceGuard(
				w.setup.kit,
				w.acme.id,
				w.users.bob.id,
				() =>
					asAlice().execute({
						kind: "revokeMember",
						resource: w.p1.ref,
						subject: w.users.bob,
						idempotencyKey: crypto.randomUUID(),
					} as never),
			).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(revocation).toBeInstanceOf(BetterAuthRelationMismatchError);
			expect(String((revocation as Error).message)).toMatch(mismatch);
			expect(await bobOnP1()).toBe(true);
			// Through Better Auth: Dave's removal commits in the table it reaches, and the cleanup
			// after it stops at the mismatch, reported exactly once.
			const before = w.reported.length;
			await removeThroughBetterAuth(w, "dave@example.com");
			const stops = w.reported
				.slice(before)
				.filter((error) => (error as Error)?.cause instanceof BetterAuthRelationMismatchError);
			expect(stops).toHaveLength(1);
			expect(w.reported.slice(before)).toEqual(stops);
			// Back on the schema's tables: Bob's grant and membership go with the ordinary cleanup.
			await everyConnection("RESET search_path");
			expect(
				await removeMemberAccess(w.setup.kit, {
					organizationId: w.acme.id,
					userId: w.users.bob.id,
				}),
			).toEqual({ revoked: 1, owned: 0, refused: {}, delegationGrantsRevoked: 1 });
			expect(await bobOnP1()).toBe(false);
			expect(await live(w, [r1, r3])).toEqual([r3]);
		},
		TIMEOUT,
	);

	test(
		"betterAuthTables.schema: tables that first differ partway stop the member-removal cleanup there, keep what earlier transactions committed, and report it in result",
		async () => {
			const id = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
			const schema = `rb17_${id}`;
			const shadow = `${schema}_sh`;
			const w = await world({}, undefined, { id, kit: { betterAuthTables: { schema } } });
			onCleanup(async () => {
				await w.setup.admin.query(`DROP SCHEMA IF EXISTS "${shadow}" CASCADE`);
			});
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			expect(
				await w.setup.kit.sharing.forTenant({ tenantId: w.acme.id, actor: w.users.alice }).execute({
					kind: "grantRole",
					resource: w.p1.ref,
					subject: w.users.bob,
					role: "viewer",
					idempotencyKey: crypto.randomUUID(),
				} as never),
			).toMatchObject({ ok: true });
			const bobOnP1 = async () => {
				const [snapshot] = await w.setup.kit.adapters.project.readAccessBatch({
					tenantId: w.acme.id,
					resourceIds: [w.p1.ref.id],
					requiredEligibleSubjects: [],
				});
				return snapshot?.memberships.some((membership) => membership.subject.id === w.users.bob.id);
			};
			// A stale copy of user and member in which Bob is still a member; Bob removed from the
			// schema's member table, which the kit names.
			await w.setup.admin.query(`CREATE SCHEMA "${shadow}"`);
			for (const table of ["user", "member"])
				await w.setup.admin.query(
					`CREATE TABLE "${shadow}"."${table}" (LIKE "${schema}"."${table}" INCLUDING ALL)`,
				);
			await w.setup.admin.query(`INSERT INTO "${shadow}"."user" SELECT * FROM "${schema}"."user"`);
			await w.setup.admin.query(
				`INSERT INTO "${shadow}"."member" SELECT * FROM "${schema}"."member"`,
			);
			await w.setup.admin.query(
				`DELETE FROM "${schema}"."member" WHERE "organizationId" = $1 AND "userId" = $2`,
				[w.acme.id, w.users.bob.id],
			);
			// The tables first differ after the cleanup's first transaction (the delegation-grant
			// cleanup) commits: every connection checked out after that COMMIT resolves the
			// unqualified names in the stale copy first.
			const pool = w.setup.pool as unknown as {
				connect: (...args: unknown[]) => unknown;
			};
			const original = pool.connect.bind(pool);
			let armed = false;
			let diverged = false;
			const watched = new WeakSet<object>();
			const prepare = async (client: pg.PoolClient) => {
				if (!watched.has(client)) {
					watched.add(client);
					const query = client.query.bind(client) as (...args: unknown[]) => unknown;
					(client as unknown as { query: unknown }).query = (...args: unknown[]) => {
						const text =
							typeof args[0] === "string" ? args[0] : (args[0] as { text?: unknown })?.text;
						const result = query(...args);
						if (armed && typeof text === "string" && /^\s*COMMIT\b/i.test(text)) {
							armed = false;
							return Promise.resolve(result).then((value) => {
								diverged = true;
								return value;
							});
						}
						return result;
					};
				}
				await client.query(
					diverged ? `SET search_path TO "${shadow}", "${schema}"` : "RESET search_path",
				);
			};
			pool.connect = (...args: unknown[]) => {
				const callback = args[0] as
					| ((error: unknown, client?: pg.PoolClient, done?: unknown) => void)
					| undefined;
				if (typeof callback !== "function")
					return (original() as Promise<pg.PoolClient>).then(async (client) => {
						await prepare(client);
						return client;
					});
				return original((error: unknown, client: pg.PoolClient, done: unknown) => {
					if (error) return callback(error, client, done);
					prepare(client).then(
						() => callback(undefined, client, done),
						(cause: unknown) => callback(cause, client, done),
					);
				});
			};
			onCleanup(() => {
				pool.connect = original;
			});
			armed = true;
			const stopped = await removeMemberAccess(w.setup.kit, {
				organizationId: w.acme.id,
				userId: w.users.bob.id,
			}).then(
				() => undefined,
				(error: unknown) => error as Error & { readonly result?: unknown },
			);
			pool.connect = original;
			expect(diverged).toBe(true);
			expect(stopped?.message).toMatch(/^Member access removal stopped for /);
			expect(stopped?.cause).toBeInstanceOf(BetterAuthRelationMismatchError);
			// The grant cleanup committed before the tables differed: its revocation stays and is
			// counted. The direct revocation's transaction saw the mismatch and revoked nothing.
			expect(stopped?.result).toEqual({
				revoked: 0,
				owned: 0,
				refused: {},
				delegationGrantsRevoked: 1,
			});
			expect(await live(w, [r1])).toEqual([]);
			expect(await bobOnP1()).toBe(true);
		},
		TIMEOUT,
	);

	test(
		'"retain": grants stay, the fence refuses the removed user, and a re-add restores them',
		async () => {
			const w = await world({}, { memberRemoval: "retain" });
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			await removeThroughBetterAuth(w, "bob@example.com");
			expect(await live(w, [r1])).toEqual([r1]);
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice)))
					.body,
			).toEqual({ code: "REFUSED" });
			await inviteAndAccept(w.agents.alice, w.agents.bob, w.acme.id, "bob@example.com");
			await setActive(w.agents.bob, w.acme.id);
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice)))
					.body.code,
			).toBe("ALLOWED");
		},
		TIMEOUT,
	);
});

/** Bob's member row, to restore it as a re-add would. */
async function memberRow(w: World, user: Ref): Promise<unknown> {
	const { rows } = await w.setup.admin.query(
		`SELECT row_to_json(m) AS row FROM "${w.setup.schema}"."member" m WHERE "organizationId" = $1 AND "userId" = $2`,
		[w.acme.id, user.id],
	);
	return rows[0].row;
}

const READD = 'INSERT INTO "member" SELECT * FROM json_populate_record(NULL::"member", $1)';

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL: grant cleanup races a re-add", () => {
	test(
		"cleanup first: it holds SHARE on member, the re-add waits, and the grants stay revoked",
		async () => {
			const w = await world();
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			const row = await memberRow(w, w.users.bob);
			await w.setup.admin.query(
				`DELETE FROM "${w.setup.schema}"."member" WHERE "organizationId" = $1 AND "userId" = $2`,
				[w.acme.id, w.users.bob.id],
			);
			const [locker, readder, watcher] = [
				await connect(w.setup),
				await connect(w.setup),
				await connect(w.setup),
			];
			// Hold the cleanup after it took its lock: it reads the grant table only after LOCK TABLE.
			await locker.query("BEGIN");
			await locker.query(`LOCK TABLE ${grants(w.setup)} IN ACCESS EXCLUSIVE MODE`);
			const cleanup = removeMemberAccess(w.setup.kit, {
				organizationId: w.acme.id,
				userId: w.users.bob.id,
			});
			const held = await blockedBy(watcher, locker.pid, "_rolebook_delegation_grant_v1");
			// The re-add waits for the cleanup's backend, not for the locker.
			const readding = readder.query(READD, [row]);
			const waiting = await blockedBy(watcher, held.pid, "json_populate_record");
			expect(waiting.pid).toBe(readder.pid);
			await locker.query("COMMIT");
			expect(await cleanup).toEqual({
				revoked: 0,
				owned: 0,
				refused: {},
				delegationGrantsRevoked: 1,
			});
			expect((await readding).rowCount).toBe(1);
			// Bob is a member again; the grant he had stays revoked.
			expect(await live(w, [r1])).toEqual([]);
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice)))
					.body,
			).toEqual({ code: "REFUSED" });
			expect(w.reported).toEqual([]);
		},
		TIMEOUT,
	);

	test(
		"re-add first: the cleanup waits for it, then finds a member and revokes nothing",
		async () => {
			const w = await world();
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			const row = await memberRow(w, w.users.bob);
			await w.setup.admin.query(
				`DELETE FROM "${w.setup.schema}"."member" WHERE "organizationId" = $1 AND "userId" = $2`,
				[w.acme.id, w.users.bob.id],
			);
			const [readder, watcher] = [await connect(w.setup), await connect(w.setup)];
			await readder.query("BEGIN");
			expect((await readder.query(READD, [row])).rowCount).toBe(1);
			const cleanup = removeMemberAccess(w.setup.kit, {
				organizationId: w.acme.id,
				userId: w.users.bob.id,
			});
			// The cleanup's first statement, LOCK TABLE ... IN SHARE MODE, waits for the re-add.
			await blockedBy(watcher, readder.pid, "IN SHARE MODE");
			await readder.query("COMMIT");
			expect(await cleanup).toEqual({
				revoked: 0,
				owned: 0,
				refused: { MEMBER_ACTIVE: 1 },
				delegationGrantsRevoked: 0,
			});
			expect(await live(w, [r1])).toEqual([r1]);
			expect(
				(await w.agents.bob.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice)))
					.body.code,
			).toBe("ALLOWED");
		},
		TIMEOUT,
	);
});

/** The relations of the grant store: a removed member's operation must name none of them. */
function delegationRelations(setup: PgSetup): RegExp {
	return new RegExp(
		`${setup.prefix}_rolebook_(delegation_grant|delegated_outcome|delegation_audit|delegation_write_idempotency|decision_event)_v1`,
	);
}

/**
 * Every SQL text any `pg` client of this process sends while `run` runs. Parameters are not
 * recorded: a relation can only be read by naming it in the statement text.
 */
async function recordSql<T>(
	run: () => Promise<T>,
): Promise<{ readonly result: T; readonly statements: readonly string[] }> {
	const original = pg.Client.prototype.query;
	const statements: string[] = [];
	pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
		const first = args[0] as string | { readonly text?: unknown } | undefined;
		statements.push(typeof first === "string" ? first : String(first?.text ?? ""));
		return (original as (...rest: unknown[]) => unknown).apply(this, args);
	} as typeof original;
	try {
		return { result: await run(), statements };
	} finally {
		pg.Client.prototype.query = original;
	}
}

describe.skipIf(POSTGRES_URL === undefined)(
	"PostgreSQL: a removed member's operation reads no grant row",
	() => {
		test(
			"each of the six operations, a keyed replay of each issue, and a continued listing",
			async () => {
				const w = await world();
				const { alice, bob } = w.agents;
				const rootRequest = {
					delegate: w.users.bob,
					audience: AUDIENCE,
					bounds: bounds(w.p1),
					maxOnwardHops: 1,
					idempotencyKey: crypto.randomUUID(),
				};
				const root = await alice.sharing("sharing.delegated.issueRoot", rootRequest);
				const rootId = root.body.grantId as string;
				const childRequest = {
					parentGrantId: rootId,
					delegate: w.users.carol,
					bounds: bounds(w.p1, { expiresAt: Date.now() + 1_800_000 }),
					idempotencyKey: crypto.randomUUID(),
				};
				expect(
					(await bob.sharing("sharing.delegated.issueChild", childRequest)).body,
				).toMatchObject({ ok: true, code: "APPLIED" });
				await issueRoot(w, alice, w.users.carol);
				const first = await alice.sharing("sharing.delegated.listGrants", {
					role: "issuer",
					limit: 1,
				});
				expect(typeof first.body.nextCursor).toBe("string");
				// A member sees its statements touch the grant store: the recorder works.
				const member = await recordSql(() =>
					bob.sharing("sharing.delegated.check", checkBody(w, rootId, w.users.alice)),
				);
				expect(member.result.body.code).toBe("ALLOWED");
				expect(member.statements.some((sql) => delegationRelations(w.setup).test(sql))).toBe(true);
				// Alice and Bob lose their member rows; their sessions still name Acme.
				await w.setup.admin.query(
					`DELETE FROM "${w.setup.schema}"."member" WHERE "organizationId" = $1 AND "userId" = ANY($2::text[])`,
					[w.acme.id, [w.users.alice.id, w.users.bob.id]],
				);
				const cases: readonly [string, Agent, string, Record<string, unknown>, unknown][] = [
					[
						"check",
						bob,
						"sharing.delegated.check",
						checkBody(w, rootId, w.users.alice),
						{ code: "REFUSED" },
					],
					[
						"issueRoot",
						alice,
						"sharing.delegated.issueRoot",
						{ ...rootRequest, idempotencyKey: crypto.randomUUID() },
						REFUSED,
					],
					["issueRoot replay", alice, "sharing.delegated.issueRoot", rootRequest, REFUSED],
					[
						"issueChild",
						bob,
						"sharing.delegated.issueChild",
						{ ...childRequest, idempotencyKey: crypto.randomUUID() },
						REFUSED,
					],
					["issueChild replay", bob, "sharing.delegated.issueChild", childRequest, REFUSED],
					[
						"narrow",
						alice,
						"sharing.delegated.narrow",
						{ grantId: rootId, expectedRevision: 1, maxOnwardHops: 0 },
						REFUSED,
					],
					["revoke", alice, "sharing.delegated.revoke", { grantId: rootId }, REFUSED],
					[
						"listGrants",
						alice,
						"sharing.delegated.listGrants",
						{ role: "issuer", limit: 1 },
						REFUSED,
					],
					[
						"listGrants with a cursor",
						alice,
						"sharing.delegated.listGrants",
						{ role: "issuer", limit: 1, cursor: first.body.nextCursor },
						REFUSED,
					],
				];
				for (const [name, agent, operation, body, expected] of cases) {
					const { result, statements } = await recordSql(() => agent.sharing(operation, body));
					expect({ name, status: result.status, body: result.body }).toEqual({
						name,
						status: 200,
						body: expected,
					});
					expect({
						name,
						touched: statements.filter((sql) => delegationRelations(w.setup).test(sql)),
					}).toEqual({ name, touched: [] });
					// The fence ran: the member table was read in the operation.
					expect(statements.some((sql) => sql.includes('"member"'))).toBe(true);
				}
				expect(await live(w, [rootId])).toEqual([rootId]);
				expect(w.reported).toEqual([]);
			},
			TIMEOUT,
		);
	},
);

/** Another kit and Better Auth instance over the same schema: a restart, or another instance. */
async function restart(
	w: World,
	delegated: Partial<BetterAuthDelegatedOptions<typeof resources>> = {},
) {
	const kit = await createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool: w.setup.pool,
			executor: createPgExecutor(w.setup.pool),
			policyStore: { tablePrefix: `${w.setup.prefix}_pol`, schema: w.setup.schema },
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor(w.setup.schema, w.setup.prefix) },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		delegated: delegatedOptions(delegated),
	});
	const auth = createAuth(kit, w.setup.pool);
	await kit.migrations.apply();
	const as = (agent: Agent) => {
		const next = new Agent(auth.handler);
		for (const [name, value] of agent.cookies) next.cookies.set(name, value);
		return next;
	};
	return { kit, as };
}

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL: restart-stable values", () => {
	test(
		"a restart with the same audience and cursor key honors grants and opens cursors; another audience does not",
		async () => {
			const w = await world();
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			await issueRoot(w, w.agents.alice, w.users.carol);
			const first = await w.agents.alice.sharing("sharing.delegated.listGrants", {
				role: "issuer",
				limit: 1,
			});
			expect(typeof first.body.nextCursor).toBe("string");
			const same = await restart(w);
			const next = await same.as(w.agents.alice).sharing("sharing.delegated.listGrants", {
				role: "issuer",
				limit: 1,
				cursor: first.body.nextCursor,
			});
			expect(next.status).toBe(200);
			expect(next.body.grants).toHaveLength(1);
			expect(
				(
					await same
						.as(w.agents.bob)
						.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice))
				).body.code,
			).toBe("ALLOWED");
			// Another receiving audience: the grant is not honored, and not listed.
			const elsewhere = await restart(w, { receivingAudience: "another-audience" });
			expect(
				(
					await elsewhere
						.as(w.agents.bob)
						.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice))
				).body,
			).toEqual({ code: "REFUSED" });
			expect(
				(
					await elsewhere
						.as(w.agents.bob)
						.sharing("sharing.delegated.check", checkBody(w, r1, w.users.alice, "another-audience"))
				).body,
			).toEqual({ code: "REFUSED" });
			expect(
				(
					await elsewhere
						.as(w.agents.alice)
						.sharing("sharing.delegated.listGrants", { role: "issuer", limit: 5 })
				).body,
			).toEqual({ ok: true, grants: [] });
		},
		TIMEOUT,
	);

	test(
		"two audiences on one grant store: each issues and manages only its own grants, and member removal revokes both",
		async () => {
			const w = await world();
			const r1 = await issueRoot(w, w.agents.alice, w.users.bob);
			const elsewhere = await restart(w, { receivingAudience: "another-audience" });
			const there = { alice: elsewhere.as(w.agents.alice), bob: elsewhere.as(w.agents.bob) };
			// A root for the other service's audience is refused, and leaves no receipt: the same
			// key still applies at the service the audience names.
			const forHere = {
				delegate: w.users.carol,
				audience: AUDIENCE,
				bounds: bounds(w.p1),
				maxOnwardHops: 0,
				idempotencyKey: crypto.randomUUID(),
			};
			expect((await there.alice.sharing("sharing.delegated.issueRoot", forHere)).body).toEqual(
				REFUSED,
			);
			expect(
				(await w.agents.alice.sharing("sharing.delegated.issueRoot", forHere)).body,
			).toMatchObject({ ok: true, code: "APPLIED" });
			// The grant's own delegate and issuer are refused at the other service.
			expect(
				(
					await there.bob.sharing("sharing.delegated.issueChild", {
						parentGrantId: r1,
						delegate: w.users.carol,
						bounds: bounds(w.p1, { expiresAt: Date.now() + 1_800_000 }),
						idempotencyKey: crypto.randomUUID(),
					})
				).body,
			).toEqual(REFUSED);
			for (const expectedRevision of [1, 7])
				expect(
					(
						await there.alice.sharing("sharing.delegated.narrow", {
							grantId: r1,
							expectedRevision,
							maxOnwardHops: 0,
						})
					).body,
				).toEqual(REFUSED);
			expect((await there.alice.sharing("sharing.delegated.revoke", { grantId: r1 })).body).toEqual(
				REFUSED,
			);
			expect(
				await count(w.setup, grants(w.setup), "id = $1 AND revision = 1 AND revoked_at IS NULL", [
					r1,
				]),
			).toBe(1);
			// Its own audience it serves, and the first service refuses that grant in turn.
			const r2 = (
				await there.alice.sharing("sharing.delegated.issueRoot", {
					...forHere,
					delegate: w.users.bob,
					audience: "another-audience",
					idempotencyKey: crypto.randomUUID(),
				})
			).body.grantId as string;
			expect(typeof r2).toBe("string");
			expect(
				(await w.agents.alice.sharing("sharing.delegated.revoke", { grantId: r2 })).body,
			).toEqual(REFUSED);
			expect(await live(w, [r1, r2])).toEqual([r1, r2].sort());
			// Member removal is tenant-wide: the first service's cleanup revokes Bob's grants of
			// both audiences.
			await removeThroughBetterAuth(w, "bob@example.com");
			expect(await live(w, [r1, r2])).toEqual([]);
		},
		TIMEOUT,
	);

	test(
		"the plan, readiness and rollback cover the delegated tables, and no protected-write journal",
		async () => {
			const setup = await acquire({
				checked: true,
				policyStore: { qualified: true },
				kit: { delegated: delegatedOptions() },
			});
			const models = Object.values(setup.kit.schema).map((model) => model.modelName);
			for (const suffix of [
				"_rolebook_delegation_grant_v1",
				"_rolebook_delegated_outcome_v1",
				"_rolebook_delegation_audit_v1",
				"_rolebook_delegation_write_idempotency_v1",
				"_rolebook_decision_event_v1",
			])
				expect(models).toContain(`${setup.prefix}${suffix}`);
			expect(models.some((name) => name.includes("_protected_"))).toBe(false);
			expect(setup.kit.migrations.steps.some((step) => /protected/.test(step.name))).toBe(false);
			await setup.migrate();
			expect(await setup.kit.ready()).toBe(true);
			const kept = setup.kit.migrations.rollback().map((step) => step.name);
			const all = setup.kit.migrations.rollback({ dropAudit: true }).map((step) => step.name);
			expect(kept.slice(0, 3)).toEqual([
				`${setup.prefix}_rolebook_delegation_grant_v1:drop`,
				`${setup.prefix}_rolebook_delegated_outcome_v1:drop`,
				`${setup.prefix}_rolebook_delegation_write_idempotency_v1:drop`,
			]);
			expect(kept).not.toContain(`${setup.prefix}_rolebook_delegation_audit_v1:drop`);
			expect(all.slice(0, 5)).toEqual([
				...kept.slice(0, 3),
				`${setup.prefix}_rolebook_delegation_audit_v1:drop`,
				`${setup.prefix}_rolebook_decision_event_v1:drop`,
			]);
			// The delegated steps run first and leave no delegated relation behind.
			for (const step of setup.kit.migrations.rollback({ dropAudit: true }).slice(0, 5))
				await setup.pool.query(step.sql);
			expect(await setup.kit.ready()).toBe(false);
			const { rows } = await setup.admin.query(
				"SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND relname ~ '(delegat|decision|protected)'",
				[setup.schema],
			);
			expect(rows).toEqual([]);
		},
		TIMEOUT,
	);
});

/** A pool that is never connected: construction refusals happen before any I/O. */
function unconnectedPool(): pg.Pool {
	const pool = new pg.Pool({ connectionString: "postgres://rolebook@127.0.0.1:9/unreachable" });
	onCleanup(() => pool.end());
	return pool;
}

/** Delegated kit options over `pool` and its own `createPgExecutor(pool)`. */
function delegatedKitOptions(
	pool: pg.Pool,
	delegated: BetterAuthDelegatedOptions<typeof resources> | undefined,
) {
	return {
		storage: {
			dialect: "postgres" as const,
			pool,
			executor: createPgExecutor(pool),
			policyStore: { tablePrefix: "rb_pol", schema: "app" },
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "rb") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		...(delegated === undefined ? {} : { delegated }),
	};
}

/** The refusal for `delegated` given exactly as is (not spread), over a matching pool and executor. */
async function delegatedRefusal(delegated: object): Promise<string> {
	const pool = unconnectedPool();
	const error = await createBetterAuthSharing(
		delegatedKitOptions(pool, delegated as never) as never,
	).then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(RolebookConfigurationError);
	expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	return (error as Error).message;
}

/** The refusal `createBetterAuthSharing()` answers, over a pool it must never connect. */
async function refusal(
	given: Partial<BetterAuthDelegatedOptions<typeof resources>> | Record<string, unknown> | null,
	storage: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
): Promise<string> {
	const pool = unconnectedPool();
	let connected = false;
	pool.on("connect", () => {
		connected = true;
	});
	const error = await createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool,
			executor: createPgExecutor(pool),
			policyStore: { tablePrefix: "rb_pol", schema: "app" },
			...storage,
		} as never,
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "rb") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		delegated: (given === null ? null : { ...delegatedOptions(), ...given }) as never,
		...extra,
	}).then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(RolebookConfigurationError);
	expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	expect(connected).toBe(false);
	return (error as Error).message;
}

describe("delegated construction refusals (no database)", () => {
	test("allowlist names, keys, schema, anchors and teams are INVALID_OPTIONS", async () => {
		expect(await refusal({ operations: ["check", "bogus" as never] })).toContain(
			"unknown operation",
		);
		expect(await refusal({ operations: ["check", "resolveOutcome" as never] })).toContain(
			"resolveOutcome is not available through the Better Auth plugin yet",
		);
		expect(await refusal({ operations: ["check", "check"] })).toContain("twice");
		expect(await refusal({ operations: [] })).toContain("at least one");
		expect(await refusal(null)).toContain("delegated must be a plain object");
		for (const key of ["attempts", "environmentId", "authorityEpoch"])
			expect(await refusal({ [key]: "x" })).toContain(`delegated.${key} is not an option`);
		expect(await refusal({ resourceType: "workspace" as never })).toContain("resourceType");
		expect(await refusal({ receivingAudience: undefined as never })).toContain("receivingAudience");
		expect(await refusal({ receivingAudience: "a".repeat(129) })).toContain("receivingAudience");
		expect(await refusal({ model: {} as never })).toContain("delegated is invalid");
		expect(await refusal({ resolveAnchor: undefined as never })).toContain(
			'ancestor type "workspace"',
		);
		expect(await refusal({ resolveAnchor: "x" as never })).toContain("resolveAnchor");
		expect(await refusal({}, { policyStore: undefined })).toContain("policyStore.schema");
		expect(await refusal({}, { policyStore: { tablePrefix: "rb_pol" } })).toContain(
			"policyStore.schema",
		);
		expect(await refusal({}, {}, { teams: { enabled: true } })).toContain("teams");
		expect(
			await refusal({}, {}, { definition: { policy: { ...policy, resources: null }, resources } }),
		).toContain("definition.policy must be a Rolebook policy");
		expect(
			await refusal(
				{},
				{},
				{ descriptors: { project: { ...postgresDescriptor("app", "rb"), table: "project" } } },
			),
		).toContain("schema-qualified");
		expect(
			await refusal(
				{},
				{},
				{
					descriptors: {
						project: { ...postgresDescriptor("app", "rb"), sharingTablePrefix: "p".repeat(40) },
					},
				},
			),
		).toContain("too long");
	});

	test("missing or foreign descriptors are INVALID_OPTIONS, not a TypeError", async () => {
		expect(await refusal({}, {}, { descriptors: undefined })).toContain("descriptors");
		expect(await refusal({}, {}, { descriptors: {} })).toContain("descriptors.project");
	});

	test("an executor that is not createPgExecutor(pool) is refused at construction, before any DDL", async () => {
		const pool = unconnectedPool();
		const checked = createPgExecutor(pool);
		const wrapped = {
			query: checked.query.bind(checked),
			transaction: checked.transaction.bind(checked),
		};

		expect(await refusal({}, { executor: wrapped })).toContain("createPgExecutor(pool) returns");
	});

	test("a genuine createPgExecutor executor of another pool is refused; the matching pair builds", async () => {
		// The executor is checked and frozen, but its fences and grant writes would run on another
		// database than the pool Better Auth authenticates against.
		const other = createPgExecutor(unconnectedPool());
		expect(await refusal({}, { executor: other })).toContain(
			"createPgExecutor(pool) returns for storage.pool",
		);
		const pool = unconnectedPool();
		let connected = false;
		pool.on("connect", () => {
			connected = true;
		});
		const kit = await createBetterAuthSharing(delegatedKitOptions(pool, delegatedOptions()));
		expect(kit.database).toBe(pool);
		expect(kit.delegated?.operations).toEqual([...ALL]);
		expect(connected).toBe(false);
	});

	test("delegated is captured once: a getter or inherited field is refused without being invoked", async () => {
		let invoked = 0;
		const getter = (value: unknown) => ({
			get() {
				invoked += 1;
				return value;
			},
			enumerable: true,
		});
		const withGetter = (key: string, value: unknown) =>
			Object.defineProperty({ ...delegatedOptions() }, key, getter(value));
		for (const key of ["operations", "receivingAudience", "resolveAnchor", "resourceType"]) {
			const given = withGetter(
				key,
				(delegatedOptions() as unknown as Record<string, unknown>)[key],
			);
			expect(await delegatedRefusal(given)).toContain(`delegated.${key} must be a data property`);
		}
		const { receivingAudience: _audience, ...rest } = delegatedOptions();
		expect(
			await delegatedRefusal(Object.assign(Object.create({ receivingAudience: AUDIENCE }), rest)),
		).toContain("delegated must be a plain object");
		const operations = Object.defineProperty([...ALL], 1, getter("issueRoot"));
		expect(await delegatedRefusal(delegatedOptions({ operations: operations as never }))).toContain(
			"delegated.operations.1 must be a data property",
		);
		const holey: unknown[] = ["check"];
		holey[2] = "revoke";
		expect(await delegatedRefusal(delegatedOptions({ operations: holey as never }))).toContain(
			"dense list",
		);
		// The option itself as a getter on the options object.
		const pool = unconnectedPool();
		const outer = Object.defineProperty(
			delegatedKitOptions(pool, undefined),
			"delegated",
			getter(delegatedOptions()),
		);
		const error = await createBetterAuthSharing(outer as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((error as Error).message).toContain("options.delegated must be a data property");
		expect(invoked).toBe(0);
	});

	test("the delegated descriptor is captured once: a getter or inherited field is refused without being invoked", async () => {
		let invoked = 0;
		// Answers ["app","project"] on its first two reads and ["second","project"] after: without
		// one snapshot, decision events landed in "app", grants in "second", rollback in "app".
		const reads: string[][] = [
			["app", "project"],
			["app", "project"],
		];
		const changing = Object.defineProperty({ ...postgresDescriptor("app", "rb") }, "table", {
			get() {
				invoked += 1;
				return reads.shift() ?? ["second", "project"];
			},
			enumerable: true,
		});
		expect(await refusal({}, {}, { descriptors: { project: changing } })).toContain(
			"descriptors.project.table must be a data property",
		);
		// An inherited table, an accessor entry of the tuple, and the map entry itself as a getter.
		const { table: _table, ...withoutTable } = postgresDescriptor("app", "rb");
		expect(
			await refusal(
				{},
				{},
				{
					descriptors: {
						project: Object.assign(Object.create({ table: ["app", "project"] }), withoutTable),
					},
				},
			),
		).toContain("descriptors.project must be a plain object");
		const tuple = Object.defineProperty(["app", "project"], 0, {
			get() {
				invoked += 1;
				return "app";
			},
		});
		expect(
			await refusal(
				{},
				{},
				{ descriptors: { project: { ...postgresDescriptor("app", "rb"), table: tuple } } },
			),
		).toContain("descriptors.project.table.0 must be a data property");
		const entry = Object.defineProperty({}, "project", {
			get() {
				invoked += 1;
				return postgresDescriptor("app", "rb");
			},
			enumerable: true,
		});
		expect(await refusal({}, {}, { descriptors: entry })).toContain(
			"descriptors.project must be a data property",
		);
		const hierarchy = Object.defineProperty({}, "schema", {
			get() {
				invoked += 1;
				return "app";
			},
		});
		expect(
			await refusal(
				{},
				{},
				{
					descriptors: {
						project: { ...postgresDescriptor("app", "rb"), hierarchyControl: hierarchy },
					},
				},
			),
		).toContain("descriptors.project.hierarchyControl.schema must be a data property");
		expect(invoked).toBe(0);
	});

	test("the delegated descriptor is captured once: one schema for the adapter, migrations and rollback", async () => {
		const pool = unconnectedPool();
		const descriptor = { ...postgresDescriptor("app", "rb") } as { table: unknown };
		const table = descriptor.table as string[];
		const options = delegatedKitOptions(pool, delegatedOptions());
		(options as { descriptors: unknown }).descriptors = { project: descriptor };
		const building = createBetterAuthSharing(options as never);
		// Changed after construction captured it, while it awaits: never read.
		table[0] = "second";
		descriptor.table = ["second", "project"];
		const kit = await building;
		const sql = kit.migrations.steps.map((step) => step.sql).join("\n");
		const rollback = kit.migrations
			.rollback({ dropAudit: true })
			.map((step) => step.sql)
			.join("\n");
		expect(sql).toContain('"app"."rb_rolebook_decision_event');
		expect(sql).toContain('"app"."rb_rolebook_delegation_grant');
		expect(rollback).toContain('DROP TABLE IF EXISTS "app"."rb_rolebook_delegation_grant_v1"');
		expect(`${sql}\n${rollback}`).not.toContain('"second"');
	});

	test("delegated is captured once: changing it during or after construction changes nothing", async () => {
		const pool = unconnectedPool();
		const given = delegatedOptions({ operations: ["check", "listGrants"] }) as {
			-readonly [K in keyof BetterAuthDelegatedOptions<typeof resources>]: unknown;
		};
		const operations = given.operations as string[];
		const options = delegatedKitOptions(pool, given as never) as { delegated?: unknown };
		// Construction captured the option synchronously, before its first await: what is changed
		// now, while it awaits, and after it returns is never read.
		const building = createBetterAuthSharing(options as never);
		operations.push("bogus");
		operations[0] = "resolveOutcome";
		given.receivingAudience = "a".repeat(500);
		given.resolveAnchor = "not a function";
		options.delegated = { operations: [] };
		const kit = await building;
		expect(kit.delegated?.operations).toEqual(["check", "listGrants"]);
		expect(Object.isFrozen(kit.delegated?.operations)).toBe(true);
		operations.length = 0;
		expect(kit.delegated?.operations).toEqual(["check", "listGrants"]);
	});

	test("a nested descriptor record must be a plain object of own data properties: getters are never invoked", async () => {
		let invoked = 0;
		const getter = {
			get() {
				invoked += 1;
				return "app";
			},
			enumerable: true,
		};
		const withNested = (nested: Record<string, unknown>) => ({
			descriptors: { project: { ...postgresDescriptor("app", "rb"), ...nested } },
		});
		// An array carrying a `schema` getter: before, it was passed on whole and the getter ran
		// three times while the kit was built.
		const array = Object.defineProperty([], "schema", getter);
		expect(await refusal({}, {}, withNested({ hierarchyControl: array }))).toContain(
			"descriptors.project.hierarchyControl must be a plain object",
		);
		// A record whose prototype is neither Object.prototype nor null, and null itself.
		const inherited = Object.assign(Object.create({ schema: "app" }), {
			prefix: "rolebook_control",
		});
		expect(await refusal({}, {}, withNested({ hierarchyControl: inherited }))).toContain(
			"descriptors.project.hierarchyControl must be a plain object",
		);
		expect(await refusal({}, {}, withNested({ governance: null }))).toContain(
			"descriptors.project.governance must be a plain object",
		);
		// A getter, enumerable or not, on a plain record; a non-enumerable data field; a symbol key.
		expect(
			await refusal(
				{},
				{},
				withNested({ delegation: Object.defineProperty({}, "schema", getter) }),
			),
		).toContain("descriptors.project.delegation.schema must be a data property");
		expect(
			await refusal(
				{},
				{},
				withNested({
					governance: Object.defineProperty({}, "tablePrefix", { value: "rb_gov" }),
				}),
			),
		).toContain("descriptors.project.governance.tablePrefix must be enumerable");
		expect(
			await refusal({}, {}, withNested({ hierarchyControl: { schema: "app", [Symbol("x")]: 1 } })),
		).toContain("descriptors.project.hierarchyControl must have only string keys");
		// A resourceColumns that is an object rather than a list.
		expect(
			await refusal(
				{},
				{},
				withNested({ resourceColumns: Object.defineProperty({}, "0", getter) }),
			),
		).toContain("descriptors.project.resourceColumns must be a list");
		expect(invoked).toBe(0);
		// A null-prototype record is a plain object and is accepted.
		const pool = unconnectedPool();
		const options = delegatedKitOptions(pool, delegatedOptions());
		(options as { descriptors: unknown }).descriptors = {
			project: {
				...postgresDescriptor("app", "rb"),
				hierarchyControl: Object.assign(Object.create(null), { schema: "app" }),
			},
		};
		const kit = await createBetterAuthSharing(options as never);
		expect(kit.delegated?.operations.length).toBeGreaterThan(0);
	});

	test("the selected descriptor entry is read only once; every other entry is read once", async () => {
		const pool = unconnectedPool();
		const reads = new Map<PropertyKey, number>();
		const counting = (target: Record<string, unknown>) =>
			new Proxy(target, {
				get(object, key, receiver) {
					reads.set(key, (reads.get(key) ?? 0) + 1);
					return Reflect.get(object, key, receiver);
				},
			});
		// Delegated: the snapshot reads the selected entry through its property descriptor only.
		const delegatedKit = delegatedKitOptions(pool, delegatedOptions());
		(delegatedKit as { descriptors: unknown }).descriptors = counting({
			project: postgresDescriptor("app", "rb"),
		});
		await createBetterAuthSharing(delegatedKit as never);
		expect(reads.get("project") ?? 0).toBe(0);
		// Without delegated: each entry is read exactly once.
		reads.clear();
		const plain = delegatedKitOptions(pool, undefined);
		(plain as { descriptors: unknown }).descriptors = counting({
			project: postgresDescriptor("app", "rb"),
		});
		await createBetterAuthSharing(plain as never);
		expect(reads.get("project")).toBe(1);
	});

	test("listingCursorKey is copied once: with delegated, a getter or a hole in a key list is refused, unread", async () => {
		let invoked = 0;
		const getterList = () =>
			Object.defineProperty([LISTING_KEY, LISTING_KEY], 1, {
				get() {
					invoked += 1;
					return LISTING_KEY;
				},
				enumerable: true,
			});
		const pool = unconnectedPool();
		const attempt = async (listingCursorKey: unknown, delegated = true) => {
			const error = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
				listingCursorKey,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			return (error as Error).message;
		};
		expect(await attempt(getterList())).toContain("listingCursorKey.1 must be a data property");
		const holed: string[] = [LISTING_KEY, LISTING_KEY, LISTING_KEY];
		delete holed[1];
		expect(await attempt(holed)).toContain("listingCursorKey must be a dense list");
		expect(invoked).toBe(0);
		// Without delegated, as in 1.1.0: the getter runs once and its key is used. A hole is refused.
		await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			listingCursorKey: getterList(),
		} as never);
		expect(invoked).toBe(1);
		expect(await attempt(holed, false)).toContain("listingCursorKey is required");
		// A key list changed while the kit is being built is not read again.
		const keys = [LISTING_KEY];
		const building = createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			listingCursorKey: keys,
		} as never);
		keys[0] = "";
		await building;
	});

	test("a Uint8Array key is copied by its bytes: a subclass's species is never consulted and a Proxy is refused", async () => {
		const pool = unconnectedPool();
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		let species = 0;
		class Hostile extends Uint8Array {
			static get [Symbol.species]() {
				species += 1;
				return Uint8Array;
			}
		}
		for (const delegated of [true, false]) {
			const kit = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
				listingCursorKey: [new Hostile(bytes), new Hostile(bytes)],
			} as never);
			expect(kit.database).toBe(pool);
		}
		expect(species).toBe(0);
		let trapped = 0;
		const proxy = new Proxy(new Uint8Array(bytes), {
			get(target, key) {
				trapped += 1;
				return Reflect.get(target, key);
			},
		});
		for (const delegated of [true, false]) {
			const error = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
				listingCursorKey: proxy,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		}
		expect(trapped).toBe(0);
	});

	test("sharingOptions: with delegated only the declared fields pass, as own data properties; without it, 1.1.0's spread of any value, but definition or identity there is refused", async () => {
		const pool = unconnectedPool();
		let invoked = 0;
		const getterClock = () =>
			Object.defineProperty({}, "clock", {
				get() {
					invoked += 1;
					return { now: () => new Date() };
				},
				enumerable: true,
			});
		const attempt = async (sharingOptions: unknown, delegated = true) => {
			const error = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
				sharingOptions,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			return (error as Error).message;
		};
		expect(await attempt({ definition: { policy, resources } })).toContain(
			"sharingOptions.definition is not an option",
		);
		expect(await attempt({ unknownOption: 1 })).toContain(
			"sharingOptions.unknownOption is not an option",
		);
		expect(await attempt(getterClock())).toContain("sharingOptions.clock must be a data property");
		expect(invoked).toBe(0);
		// Without delegated: a key the kit supplies is refused, never spread over the kit's.
		for (const key of ["definition", "identity", "listingCursorKey"])
			expect(await attempt({ [key]: {} }, false)).toContain(
				`sharingOptions.${key} is supplied by the kit`,
			);
		// Without delegated, as in 1.1.0: an enumerable getter for a declared field is read once and
		// its value used, and another key passes through.
		const kit = await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			sharingOptions: getterClock(),
		} as never);
		expect(kit.database).toBe(pool);
		expect(invoked).toBe(1);
		await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			sharingOptions: { mutationRetries: 2, unknownOption: 1 },
		} as never);
		// Without delegated, any value is spread as in 1.1.0: an array with an extra property,
		// null and a number construct a kit, and a kit-supplied key inside an array is still refused.
		for (const sharingOptions of [Object.assign([], { mutationRetries: 2 }), null, 0])
			expect(
				(
					await createBetterAuthSharing({
						...delegatedKitOptions(pool, undefined),
						sharingOptions,
					} as never)
				).database,
			).toBe(pool);
		expect(await attempt(Object.assign([], { identity: {} }), false)).toContain(
			"sharingOptions.identity is supplied by the kit",
		);
		// With delegated, sharingOptions must be a plain object.
		for (const sharingOptions of [Object.assign([], { mutationRetries: 2 }), null, 0])
			expect(await attempt(sharingOptions)).toContain("sharingOptions must be a plain object");
		// The declared fields pass with delegated too.
		await createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			sharingOptions: { mutationRetries: 2 },
		} as never);
	});

	test("storage.policyStore: with delegated an accessor is refused unread; without it a getter is read once, as in 1.1.0", async () => {
		const pool = unconnectedPool();
		let invoked = 0;
		const storage = () => ({
			dialect: "postgres" as const,
			pool,
			executor: createPgExecutor(pool),
			policyStore: Object.defineProperty({ tablePrefix: "rb_pol" }, "schema", {
				get() {
					invoked += 1;
					return "app";
				},
				enumerable: true,
			}),
		});
		const refused = await createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			storage: storage(),
		} as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((refused as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((refused as Error).message).toContain(
			"storage.policyStore.schema must be a data property",
		);
		expect(invoked).toBe(0);
		const kit = await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			storage: storage(),
		} as never);
		expect(invoked).toBe(1);
		expect(kit.migrations.steps.map((step) => step.sql).join("\n")).toContain('"app"."rb_pol_');
	});

	test("with delegated the options object, storage and betterAuthTables are captured before any read: their getters are refused unread; without delegated they run as in 1.1.0", async () => {
		const pool = unconnectedPool();
		let invoked = 0;
		const getter = (value: unknown) => ({
			get() {
				invoked += 1;
				return value;
			},
			enumerable: true,
		});
		const attempt = async (options: object) => {
			const error = await createBetterAuthSharing(options as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			return (error as Error).message;
		};
		// A getter for `storage` on the options object.
		const storageGetter = (delegated: boolean) => {
			const { storage, ...rest } = delegatedKitOptions(
				pool,
				delegated ? delegatedOptions() : undefined,
			);
			return Object.defineProperty(rest, "storage", getter(storage));
		};
		expect(await attempt(storageGetter(true))).toContain("options.storage must be a data property");
		// A getter on betterAuthTables.schema (a second read could answer another schema).
		const tablesGetter = (delegated: boolean) => ({
			...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
			betterAuthTables: Object.defineProperty({}, "schema", getter("public")),
		});
		expect(await attempt(tablesGetter(true))).toContain(
			"betterAuthTables.schema must be a data property",
		);
		// A getter on a nested name record: betterAuthTables.fields.memberUserId, and the fields
		// record itself.
		const fieldsGetter = (delegated: boolean) => ({
			...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
			betterAuthTables: { fields: Object.defineProperty({}, "memberUserId", getter("userId")) },
		});
		expect(await attempt(fieldsGetter(true))).toContain(
			"betterAuthTables.fields.memberUserId must be a data property",
		);
		expect(
			await attempt({
				...delegatedKitOptions(pool, delegatedOptions()),
				betterAuthTables: Object.defineProperty({}, "fields", getter({})),
			}),
		).toContain("betterAuthTables.fields must be a data property");
		// A getter for `storage.pool`, and for a top-level option read later (`teams`, `definition`).
		const { storage, ...rest } = delegatedKitOptions(pool, delegatedOptions());
		expect(
			await attempt({
				...rest,
				storage: Object.defineProperty({ ...storage }, "pool", getter(pool)),
			}),
		).toContain("storage.pool must be a data property");
		for (const key of ["definition", "descriptors", "teams", "maxBodyBytes"])
			expect(
				await attempt(
					Object.defineProperty(
						{ ...delegatedKitOptions(pool, delegatedOptions()) },
						key,
						getter(undefined),
					),
				),
			).toContain(`options.${key} must be a data property`);
		// An inherited option is not an own data property of the options object either.
		expect(await attempt(Object.assign(Object.create({ storage }), rest) as object)).toContain(
			"options must be a plain object",
		);
		expect(invoked).toBe(0);
		// The options are read from the copy: a caller that swaps storage after the call changes
		// nothing the kit was built from.
		const swapped = delegatedKitOptions(pool, delegatedOptions());
		const building = createBetterAuthSharing(swapped as never);
		(swapped as { storage: unknown }).storage = { dialect: "sqlite" };
		expect((await building).database).toBe(pool);
		// Without delegated, as in 1.1.0: each getter runs, and its value is used.
		expect((await createBetterAuthSharing(storageGetter(false) as never)).database).toBe(pool);
		expect(invoked).toBe(1);
		await createBetterAuthSharing(tablesGetter(false) as never);
		// resolveTables reads betterAuthTables.schema twice, as 1.1.0 did.
		expect(invoked).toBe(3);
		await createBetterAuthSharing(fieldsGetter(false) as never);
		expect(invoked).toBe(4);
	});

	test("whether delegated is given is decided once, by the first read: a getter that adds it later builds a plain kit, and one that removes it cannot weaken the strict path", async () => {
		const pool = unconnectedPool();
		// Absent at entry; the `storage` getter (which runs, as in 1.1.0) adds it.
		const adding = () => {
			let invoked = 0;
			const { storage, ...rest } = delegatedKitOptions(pool, undefined);
			const options: Record<string, unknown> = Object.defineProperty(rest, "storage", {
				get() {
					invoked += 1;
					options.delegated = delegatedOptions();
					return storage;
				},
				enumerable: true,
			});
			return { options, invoked: () => invoked };
		};
		for (const factory of [
			createBetterAuthSharing as (options: never) => Promise<AnyBetterAuthSharingKit>,
			createPostgresBetterAuthSharing as (options: never) => Promise<AnyBetterAuthSharingKit>,
		]) {
			const given = adding();
			const kit = await factory(given.options as never);
			expect(given.invoked()).toBe(1);
			expect(given.options.delegated).toBeDefined();
			// A plain 1.1.0 kit: no kit.delegated (so rolebook(kit) routes no sharing.delegated.*), no
			// delegation tables or models, no grant cleanup.
			expect(kit.delegated).toBeUndefined();
			expect(kitDelegationCleanup(kit)).toBeUndefined();
			expect(kit.migrations.steps.some((step) => /delegat|protected/.test(step.name))).toBe(false);
			expect(
				Object.values(kit.schema).some((model) => /delegat|protected/.test(model.modelName)),
			).toBe(false);
		}
		// Given at entry; removed right after that first read (a Proxy whose target loses it), so a
		// second read would find no `delegated`: the kit is still the delegated one.
		const target: Record<string, unknown> = delegatedKitOptions(
			pool,
			delegatedOptions({ operations: ["check", "listGrants"] }),
		);
		let reads = 0;
		const removing = new Proxy(target, {
			getOwnPropertyDescriptor(object, key) {
				const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
				if (key === "delegated" && reads++ === 0) delete object.delegated;
				return descriptor;
			},
		});
		const strict = await createBetterAuthSharing(removing as never);
		expect(Object.hasOwn(target, "delegated")).toBe(false);
		expect(strict.delegated?.operations).toEqual(["check", "listGrants"]);
		expect(kitDelegationCleanup(strict)).toBeDefined();
	});

	test("with delegated, each top-level option's descriptor is read once from the caller's object, and a throw while reading is INVALID_OPTIONS", async () => {
		const pool = unconnectedPool();
		const given = () =>
			delegatedKitOptions(
				pool,
				delegatedOptions({ operations: ["check", "listGrants"] }),
			) as Record<string, unknown>;
		// Counts every descriptor read per key and every key listing.
		const target = given();
		const reads = new Map<PropertyKey, number>();
		let listings = 0;
		const counting = new Proxy(target, {
			getOwnPropertyDescriptor(object, key) {
				reads.set(key, (reads.get(key) ?? 0) + 1);
				return Reflect.getOwnPropertyDescriptor(object, key);
			},
			ownKeys(object) {
				listings += 1;
				return Reflect.ownKeys(object);
			},
		});
		for (const factory of [
			createBetterAuthSharing as (options: never) => Promise<AnyBetterAuthSharingKit>,
			createPostgresBetterAuthSharing as (options: never) => Promise<AnyBetterAuthSharingKit>,
		]) {
			reads.clear();
			listings = 0;
			const kit = await factory(counting as never);
			expect(kit.delegated?.operations).toEqual(["check", "listGrants"]);
			expect(listings).toBe(1);
			expect(Object.fromEntries(reads)).toEqual(
				Object.fromEntries(Reflect.ownKeys(target).map((key) => [key, 1])),
			);
		}
		// A Proxy whose descriptor reads throw from the second on: never reached, so the kit builds.
		const secondThrows = (() => {
			const seen = new Set<PropertyKey>();
			return new Proxy(given(), {
				getOwnPropertyDescriptor(object, key) {
					if (seen.has(key)) throw new Error(`second read of ${String(key)}`);
					seen.add(key);
					return Reflect.getOwnPropertyDescriptor(object, key);
				},
			});
		})();
		expect((await createBetterAuthSharing(secondThrows as never)).delegated).toBeDefined();
		// A trap that throws while the options are read is INVALID_OPTIONS, the trap's error its cause.
		const refusedBy = async (handler: ProxyHandler<Record<string, unknown>>) => {
			const error = await createBetterAuthSharing(new Proxy(given(), handler) as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			return {
				code: (error as RolebookConfigurationError).code,
				cause: ((error as { cause?: unknown }).cause as Error | undefined)?.message,
			};
		};
		const trap = () => {
			throw new Error("trap");
		};
		expect(await refusedBy({ ownKeys: trap })).toEqual({ code: "INVALID_OPTIONS", cause: "trap" });
		expect(await refusedBy({ getPrototypeOf: trap })).toEqual({
			code: "INVALID_OPTIONS",
			cause: "trap",
		});
		expect(
			await refusedBy({
				getOwnPropertyDescriptor: (object, key) => {
					if (key === "delegated") throw new Error("trap");
					return Reflect.getOwnPropertyDescriptor(object, key);
				},
			}),
		).toEqual({ code: "INVALID_OPTIONS", cause: "trap" });
		// A thrown value that cannot be formatted (no prototype, so no `toString`) is still
		// INVALID_OPTIONS, and stays the cause.
		const unformattable: unknown = Object.create(null);
		const unformattableError = await createBetterAuthSharing(
			new Proxy(given(), {
				ownKeys: () => {
					throw unformattable;
				},
			}) as never,
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(unformattableError).toBeInstanceOf(RolebookConfigurationError);
		expect((unformattableError as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((unformattableError as { cause?: unknown }).cause).toBe(unformattable);
		// So is a thrown value that cannot even be inspected: a revoked Proxy.
		const revocable = Proxy.revocable({}, {});
		revocable.revoke();
		const revokedError = await createBetterAuthSharing(
			new Proxy(given(), {
				ownKeys: () => {
					throw revocable.proxy;
				},
			}) as never,
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(revokedError instanceof RolebookConfigurationError).toBe(true);
		expect((revokedError as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		// The same for a trap of `storage`, captured under the same rule.
		const options = given();
		options.storage = new Proxy(options.storage as object, { ownKeys: trap });
		const storageError = await createBetterAuthSharing(options as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((storageError as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	});

	test("an own __proto__ key in a descriptor or a nested record never gives the snapshot a caller's prototype", async () => {
		const pool = unconnectedPool();
		const planted = { schema: "elsewhere", tablePrefix: "planted" };
		// JSON.parse gives an own __proto__ data property.
		const nested = JSON.parse(`{"schema":"app","__proto__":${JSON.stringify(planted)}}`);
		expect(Object.hasOwn(nested, "__proto__")).toBe(true);
		const error = await createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			descriptors: { project: { ...postgresDescriptor("app", "rb"), hierarchyControl: nested } },
		} as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((error as Error).message).toContain("hierarchyControl.__proto__ is a reserved key");
		// An unknown field and a non-string field are refused too; a missing required one as well.
		for (const [record, message] of [
			[{ governance: { tablePrefix: "rb_gov", extra: "x" } }, "governance.extra is not an option"],
			[{ delegation: { tablePrefix: 1 } }, "delegation.tablePrefix must be a string"],
			[{ hierarchyControl: { prefix: "p" } }, "hierarchyControl.schema is required"],
		] as const) {
			const refused = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegatedOptions()),
				descriptors: { project: { ...postgresDescriptor("app", "rb"), ...record } },
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((refused as Error).message).toContain(message);
		}
		// On the descriptor itself, on the delegated option and on a resource configuration, an own
		// __proto__, constructor or prototype key is refused too.
		const descriptor = JSON.parse(`{"__proto__":${JSON.stringify(planted)}}`);
		Object.assign(descriptor, postgresDescriptor("app", "rb"));
		for (const [options, message] of [
			[{ descriptors: { project: descriptor } }, "descriptors.project.__proto__ is a reserved key"],
			[
				{ descriptors: { project: { ...postgresDescriptor("app", "rb"), constructor: "x" } } },
				"descriptors.project.constructor is a reserved key",
			],
			[
				{
					definition: {
						policy,
						resources: {
							project: {
								...resources.project,
								memberRoles: JSON.parse('{"viewer":"viewer","__proto__":{"editor":"editor"}}'),
							},
						},
					},
				},
				"definition.resources.project.memberRoles.__proto__ is a reserved key",
			],
			[
				{
					definition: {
						policy,
						resources: { project: { ...resources.project, actions: { prototype: "x" } } },
					},
				},
				"definition.resources.project.actions.prototype is a reserved key",
			],
		] as const) {
			const refused = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegatedOptions()),
				...options,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((refused as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			expect((refused as Error).message).toContain(message);
		}
		const reserved = await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			delegated: JSON.parse(`{"__proto__":{"receivingAudience":"${AUDIENCE}"}}`),
		} as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((reserved as Error).message).toContain("delegated.__proto__ is a reserved key");
	});

	test("with delegated, every descriptor and resource configuration is snapshotted before the first await", async () => {
		const pool = unconnectedPool();
		const other = { ...postgresDescriptor("app", "rbo"), resourceType: "note" } as {
			table: unknown;
		};
		const configurations: Record<string, unknown> = { ...resources };
		const building = createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			definition: { policy, resources: configurations },
			// A second descriptor beside the selected one: the kit builds its adapter and migrations too.
			descriptors: { project: postgresDescriptor("app", "rb"), note: other },
		} as never);
		// Changed while construction awaits: neither is read again.
		other.table = ["second", "note"];
		configurations.project = undefined;
		const kit = await building;
		const rollback = kit.migrations
			.rollback({ dropAudit: true })
			.map((step) => step.sql)
			.join("\n");
		const sql = kit.migrations.steps.map((step) => step.sql).join("\n");
		expect(`${sql}\n${rollback}`).not.toContain('"second"');
		expect(rollback).toContain("'note|app.project|");
	});

	test("with delegated, a resource configuration's management, actions and memberRoles are copied before the first await; an accessor there is refused unread", async () => {
		const pool = unconnectedPool();
		const project = {
			...resources.project,
			management: { ...resources.project.management },
			actions: { ...resources.project.actions },
			memberRoles: { ...resources.project.memberRoles },
		};
		const building = createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			definition: { policy, resources: { project } },
		} as never);
		// Changed while construction awaits: Sharing would refuse each of these permissions and roles.
		(project.management as Record<string, string>).members = "project:no_such_permission";
		(project.actions as Record<string, string>).read = "project:no_such_permission";
		(project.memberRoles as Record<string, string>).viewer = "no_such_role";
		const kit = await building;
		expect(kit.database).toBe(pool);
		let invoked = 0;
		for (const key of ["management", "actions", "memberRoles"] as const) {
			const accessor = Object.defineProperty({ ...resources.project[key] }, "extra", {
				get() {
					invoked += 1;
					return "project:read";
				},
				enumerable: true,
			});
			const error = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegatedOptions()),
				definition: { policy, resources: { project: { ...resources.project, [key]: accessor } } },
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			expect((error as Error).message).toContain(
				`definition.resources.project.${key}.extra must be a data property`,
			);
		}
		expect(invoked).toBe(0);
		// A getter for `management` itself, on the resource configuration: refused unread.
		const managementGetter = () =>
			Object.defineProperty({ ...resources.project }, "management", {
				get() {
					invoked += 1;
					return { ...resources.project.management };
				},
				enumerable: true,
			});
		const refusedGetter = await createBetterAuthSharing({
			...delegatedKitOptions(pool, delegatedOptions()),
			definition: { policy, resources: { project: managementGetter() } },
		} as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((refusedGetter as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((refusedGetter as Error).message).toContain(
			"definition.resources.project.management must be a data property",
		);
		expect(invoked).toBe(0);
		// Without delegated, as in 1.1.0: the configuration is spread, so the getter runs once.
		const plain = await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			definition: { policy, resources: { project: managementGetter() } },
		} as never);
		expect(plain.database).toBe(pool);
		expect(invoked).toBe(1);
	});

	test("with delegated, a class instance is refused wherever a plain record is captured; without it, 1.1.0 accepts one", async () => {
		const pool = unconnectedPool();
		class Settings {
			readonly kind = "settings";
		}
		// Own enumerable data fields only; what differs is the prototype (Settings.prototype).
		const instance = (values: object) => {
			const object = new Settings() as unknown as Record<string, unknown>;
			delete object.kind;
			return Object.assign(object, values);
		};
		for (const [options, message] of [
			[
				{
					definition: {
						policy,
						resources: {
							project: { ...resources.project, management: instance(resources.project.management) },
						},
					},
				},
				"definition.resources.project.management must be a plain object",
			],
			[
				{ definition: { policy, resources: { project: instance(resources.project) } } },
				"definition.resources.project must be a plain object",
			],
			[
				{ definition: { policy, resources: instance(resources) } },
				"definition.resources must be a plain object",
			],
			[
				{ descriptors: { project: instance(postgresDescriptor("app", "rb")) } },
				"descriptors.project must be a plain object",
			],
			[
				{
					descriptors: {
						project: {
							...postgresDescriptor("app", "rb"),
							governance: instance({ tablePrefix: "rb_gov" }),
						},
					},
				},
				"descriptors.project.governance must be a plain object",
			],
			[
				{ sharingOptions: instance({ mutationRetries: 2 }) },
				"sharingOptions must be a plain object",
			],
			[
				{
					storage: {
						dialect: "postgres",
						pool,
						executor: createPgExecutor(pool),
						policyStore: instance({ tablePrefix: "rb_pol", schema: "app" }),
					},
				},
				"storage.policyStore must be a plain object",
			],
		] as const) {
			const refused = await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegatedOptions()),
				...options,
			} as never).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect((refused as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
			expect((refused as Error).message).toContain(message);
		}
		expect(await delegatedRefusal(instance(delegatedOptions()) as never)).toContain(
			"delegated must be a plain object",
		);
		// Without delegated nothing changes: class-instance records build a kit, as in 1.1.0.
		const kit = await createBetterAuthSharing({
			...delegatedKitOptions(pool, undefined),
			definition: {
				policy,
				resources: {
					project: { ...resources.project, management: instance(resources.project.management) },
				},
			},
			sharingOptions: instance({ mutationRetries: 2 }),
		} as never);
		expect(kit.database).toBe(pool);
	});

	test("maxBodyBytes outside the core's range is refused while the kit is built, before migrations could write", async () => {
		const pool = unconnectedPool();
		let connected = false;
		pool.on("connect", () => {
			connected = true;
		});
		for (const delegated of [true, false])
			for (const maxBodyBytes of [0, 1.5, 1_048_577, "65536"]) {
				const error = await createBetterAuthSharing({
					...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
					maxBodyBytes,
				} as never).then(
					() => undefined,
					(caught: unknown) => caught,
				);
				expect(error).toBeInstanceOf(TypeError);
				expect((error as Error).message).toBe("maxBodyBytes must be an integer from 1 to 1048576");
			}
		expect(connected).toBe(false);
		// The core's own bounds still pass.
		for (const maxBodyBytes of [1, 1_048_576])
			await createBetterAuthSharing({
				...delegatedKitOptions(pool, delegatedOptions()),
				maxBodyBytes,
			} as never);
	});

	test("options.storage and its dialect are read once, by the dialect entry too", async () => {
		const pool = unconnectedPool();
		const base = delegatedKitOptions(pool, undefined);
		let storageReads = 0;
		let dialectReads = 0;
		const storage = { ...base.storage } as Record<string, unknown>;
		Object.defineProperty(storage, "dialect", {
			get() {
				dialectReads += 1;
				// Any later read would answer SQLite.
				return dialectReads === 1 ? "postgres" : "sqlite";
			},
			enumerable: true,
		});
		const options = { ...base } as Record<string, unknown>;
		Object.defineProperty(options, "storage", {
			get() {
				storageReads += 1;
				return storage;
			},
			enumerable: true,
		});
		const kit = await createPostgresBetterAuthSharing(options as never);
		expect(kit.dialect).toBe("postgres");
		expect({ storageReads, dialectReads }).toEqual({ storageReads: 1, dialectReads: 1 });
	});

	test("without delegated, an accessor policy.resources is refused by Sharing and never invoked", async () => {
		const pool = unconnectedPool();
		let invoked = 0;
		const accessorPolicy = Object.defineProperty({ ...policy }, "resources", {
			get() {
				invoked += 1;
				return policy.resources;
			},
			enumerable: true,
		});
		const options = delegatedKitOptions(pool, undefined);
		const error = await createBetterAuthSharing({
			...options,
			definition: { policy: accessorPolicy, resources },
		} as never).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(Error);
		expect(invoked).toBe(0);
	});

	test("SQLite is refused at construction: PostgreSQL-only for now", async () => {
		const { database } = fileDatabase();
		const sqlite = await createBetterAuthSharing(
			sqliteKitOptions(database, { delegated: delegatedOptions() }),
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(sqlite).toBeInstanceOf(RolebookConfigurationError);
		expect((sqlite as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
		expect((sqlite as Error).message).toContain("PostgreSQL-only for now");
	});
});

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL: delegated construction refusals", () => {
	test(
		"Drizzle and Prisma are refused at construction: PostgreSQL-only for now",
		async () => {
			for (const arm of ["drizzle", "prisma"] as const) {
				const error = await pgSetup({
					arm,
					policyStore: { qualified: true },
					kit: { delegated: delegatedOptions() },
				}).then(
					(setup) => {
						onCleanup(() => setup.teardown());
						return undefined;
					},
					(caught: unknown) => caught,
				);
				expect(error).toBeInstanceOf(RolebookConfigurationError);
				expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
				expect((error as Error).message).toContain("PostgreSQL-only for now");
			}
		},
		TIMEOUT,
	);
});

/** The init refusal (or `undefined`) of a Better Auth instance with `rolebook(kit)`. */
async function initOutcome(
	kit: BetterAuthSharingKit,
	database: unknown,
	options: { readonly user?: object; readonly member?: object } = {},
): Promise<unknown> {
	const auth = betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		telemetry: { enabled: false },
		database: database as never,
		emailAndPassword: { enabled: true },
		...(options.user === undefined ? {} : { user: options.user as never }),
		plugins: [
			organization(
				options.member === undefined ? {} : { schema: { member: options.member as never } },
			),
			rolebook(kit),
		],
	});
	return auth.$context.then(
		() => undefined,
		(caught: unknown) => caught,
	);
}

describe("delegated: the kit's Better Auth tables must be Better Auth's resolved models (init, no I/O)", () => {
	const kitOver = async (
		pool: pg.Pool,
		betterAuthTables: Record<string, unknown> | undefined,
		delegated = true,
	) =>
		(await createBetterAuthSharing({
			...delegatedKitOptions(pool, delegated ? delegatedOptions() : undefined),
			...(betterAuthTables === undefined ? {} : { betterAuthTables }),
		} as never)) as BetterAuthSharingKit;

	test("a renamed member model or field that betterAuthTables does not follow is IDENTITY_SCHEMA_MISMATCH", async () => {
		const pool = unconnectedPool();
		const kit = await kitOver(pool, undefined);
		for (const renames of [
			{ member: { modelName: "org_member" } },
			{ member: { fields: { organizationId: "org_id" } } },
			{ member: { fields: { userId: "account_id" } } },
			{ member: { fields: { role: "member_role" } } },
			{ user: { modelName: "account_user" } },
			{ user: { fields: { email: "mail" } } },
		]) {
			const error = await initOutcome(kit, pool, renames);
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect({ renames, code: (error as RolebookConfigurationError).code }).toEqual({
				renames,
				code: "IDENTITY_SCHEMA_MISMATCH",
			});
		}
		// Without renames the default mapping is Better Auth's.
		expect(await initOutcome(kit, pool)).toBeUndefined();
	});

	test("a betterAuthTables that follows Better Auth's renames is accepted; a stale one is refused", async () => {
		const pool = unconnectedPool();
		const renames = {
			user: { modelName: "account_user", fields: { email: "mail" } },
			member: {
				modelName: "org_member",
				fields: { organizationId: "org_id", role: "member_role" },
			},
		};
		const matching = await kitOver(pool, {
			user: "account_user",
			member: "org_member",
			fields: { userEmail: "mail", memberOrganizationId: "org_id", memberRole: "member_role" },
		});
		expect(await initOutcome(matching, pool, renames)).toBeUndefined();
		// The mapping without the member rename: the kit would fence against the old "member" table.
		const stale = await kitOver(pool, {
			user: "account_user",
			fields: { userEmail: "mail", memberOrganizationId: "org_id", memberRole: "member_role" },
		});
		expect(((await initOutcome(stale, pool, renames)) as RolebookConfigurationError).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
	});

	test("a kit without delegated keeps relying on matching configuration (no init check)", async () => {
		const pool = unconnectedPool();
		const kit = await kitOver(pool, undefined, false);
		expect(await initOutcome(kit, pool, { member: { modelName: "org_member" } })).toBeUndefined();
	});
});

describe.skipIf(POSTGRES_URL === undefined)(
	"PostgreSQL: delegated Better Auth tables, renamed models and schema resolution",
	() => {
		/** Fresh schemas, dropped at cleanup, and a pool whose search_path is `path`. */
		async function schemas(count: number) {
			const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
			const names = Array.from(
				{ length: count },
				() => `rbd_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
			);
			onCleanup(async () => {
				try {
					for (const name of names) await admin.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
				} finally {
					await admin.end();
				}
			});
			for (const name of names) await admin.query(`CREATE SCHEMA "${name}"`);
			const pool = (path: readonly string[]) => {
				const created = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 4,
					options: `-c search_path=${path.join(",")}`,
				});
				onCleanup(() => created.end());
				return created;
			};
			return { admin, names, pool };
		}

		const kitOn = (pool: pg.Pool, schema: string, betterAuthTables: Record<string, unknown>) =>
			createBetterAuthSharing({
				storage: {
					dialect: "postgres",
					pool,
					executor: createPgExecutor(pool),
					policyStore: { tablePrefix: "rbd_pol", schema },
				},
				definition: { policy, resources },
				descriptors: { project: postgresDescriptor(schema, "rbd") },
				invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
				listingCursorKey: LISTING_KEY,
				betterAuthTables: betterAuthTables as never,
				delegated: delegatedOptions(),
			}) as Promise<BetterAuthSharingKit>;

		test(
			"a renamed member model with the old member table left in place is refused at init; the matching mapping is accepted",
			async () => {
				const { names, pool: poolOn } = await schemas(1);
				const [schema] = names as [string];
				const pool = poolOn([schema]);
				// Better Auth's tables before the rename, then after it: the old "member" stays.
				await migrateBetterAuth(pool);
				await migrateBetterAuth(pool, { member: { modelName: "org_member" } });
				const { rows } = await pool.query(
					"SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('member', 'org_member') AND relnamespace = $1::regnamespace",
					[schema],
				);
				expect(rows[0].n).toBe(2);
				const stale = await kitOn(pool, schema, {});
				expect(
					(
						(await initOutcome(stale, pool, {
							member: { modelName: "org_member" },
						})) as RolebookConfigurationError
					).code,
				).toBe("IDENTITY_SCHEMA_MISMATCH");
				const matching = await kitOn(pool, schema, { member: "org_member" });
				expect(
					await initOutcome(matching, pool, { member: { modelName: "org_member" } }),
				).toBeUndefined();
			},
			TIMEOUT,
		);

		test(
			"betterAuthTables.schema must hold the tables Better Auth reaches through the pool: another schema is refused before any DDL, and readiness follows the resolution",
			async () => {
				const { admin, names, pool: poolOn } = await schemas(3);
				const [front, auth, shadow] = names as [string, string, string];
				// Better Auth's tables in `auth`; the pool's search_path leads there after `front`.
				const pool = poolOn([front, auth]);
				await migrateBetterAuth(poolOn([auth]));
				await admin.query(
					`CREATE TABLE "${auth}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
				);
				// A same-named copy elsewhere that Better Auth never reads.
				for (const table of ["user", "member"])
					await admin.query(
						`CREATE TABLE "${shadow}"."${table}" (LIKE "${auth}"."${table}" INCLUDING ALL)`,
					);
				const relations = async () =>
					(
						await admin.query(
							"SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = $1::regnamespace AND relname LIKE 'rbd%'",
							[auth],
						)
					).rows[0].n as number;
				const wrong = await kitOn(pool, auth, { schema: shadow });
				const error = await wrong.migrations.apply().then(
					() => undefined,
					(caught: unknown) => caught,
				);
				expect((error as RolebookConfigurationError).code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(await relations()).toBe(0);
				expect(await wrong.ready()).toBe(false);
				const right = await kitOn(pool, auth, { schema: auth });
				await right.migrations.apply();
				expect(await relations()).toBeGreaterThan(0);
				expect(await right.ready()).toBe(true);
				// A member table that appears earlier on the search_path takes Better Auth's queries
				// there: the delegated kit is no longer ready.
				await admin.query(
					`CREATE TABLE "${front}"."member" (LIKE "${auth}"."member" INCLUDING ALL)`,
				);
				expect(await right.ready()).toBe(false);
			},
			TIMEOUT,
		);
	},
);
