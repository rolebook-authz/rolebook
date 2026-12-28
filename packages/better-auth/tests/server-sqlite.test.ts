import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from "better-auth/api";
import { getCookieCache } from "better-auth/cookies";
import { getSchema } from "better-auth/db";
import { getMigrations } from "better-auth/db/migration";
import { customSession, organization } from "better-auth/plugins";
import { observeIdentityReads } from "../src/identity.js";
import {
	createBetterAuthSharing,
	getRolebook,
	getRolebookMigrations,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
	removeMemberAccess,
	rolebook,
} from "../src/index.js";
import {
	type MemberRemovalHandlerProblem,
	memberRemovalEndpoints,
	memberRemovalHandlerProblems,
	routeMayMatch,
} from "../src/member-removal.js";
import {
	Agent,
	BASE,
	type BetterAuthOptionsOverride,
	cleanupAll,
	createAuth,
	createOrganization,
	fileDatabase,
	inviteAndAccept,
	migrateSqlite,
	ORIGIN,
	onCleanup,
	PROJECT_TABLE_SQLITE,
	SECRET,
	setActive,
	signUp,
	sqliteKitOptions,
	sqliteSetup,
} from "./harness.js";
import { expectOwnerHandover } from "./owner-handover.js";

function schemaFingerprint(database: Database): string {
	return JSON.stringify(
		database.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
	);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

const PROJECT = { type: "project", id: "p1" } as const;

afterAll(cleanupAll);

/** Alice owns p1 in Acme; Bob is a plain Acme member. */
async function world(
	auth: BetterAuthOptionsOverride = {},
	plugins?: (kit: Awaited<ReturnType<typeof sqliteSetup>>["kit"]) => readonly unknown[],
	kitOverrides: Parameters<typeof sqliteKitOptions>[1] = {},
) {
	const setup = plugins === undefined ? await sqliteSetup(kitOverrides, auth) : await customSetup();
	async function customSetup() {
		const { database, filename } = fileDatabase();
		const kit = await createBetterAuthSharing(sqliteKitOptions(database, kitOverrides));
		onCleanup(() => kit.close());
		return {
			database,
			filename,
			kit,
			auth: createAuth(kit, database, { ...auth, plugins: plugins?.(kit) as never }),
		};
	}
	await migrateSqlite(setup);
	const alice = new Agent(setup.auth.handler);
	const bob = new Agent(setup.auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	await setActive(bob, acme.id);
	setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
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
	return { ...setup, alice, bob, aliceUser, bobUser, acme };
}

describe("construction and init refusals", () => {
	test("rolebook() accepts only a kit createBetterAuthSharing built", () => {
		const forged = { schema: {}, database: {}, core: {} };
		expect(() => rolebook(forged as never)).toThrow(RolebookConfigurationError);
		expect(() => rolebook(Object.freeze({ ...forged }) as never)).toThrow(/FOREIGN_KIT/);
	});

	test("teams on SQLite are refused at construction", async () => {
		const { database } = fileDatabase();
		const error = await rejection(
			createBetterAuthSharing(sqliteKitOptions(database, { teams: { enabled: true } })),
		);
		expect((error as RolebookConfigurationError).code).toBe("TEAMS_REQUIRE_POSTGRES");
	});

	test("a missing listing cursor key and a descriptor of another type are refused", async () => {
		const { database } = fileDatabase();
		expect(
			(
				(await rejection(
					createBetterAuthSharing(sqliteKitOptions(database, { listingCursorKey: "" as never })),
				)) as RolebookConfigurationError
			).code,
		).toBe("INVALID_OPTIONS");
		const wrong = { ...sqliteKitOptions(database).descriptors.project, resourceType: "folder" };
		expect(
			(
				(await rejection(
					createBetterAuthSharing(sqliteKitOptions(database, { descriptors: { project: wrong } })),
				)) as RolebookConfigurationError
			).code,
		).toBe("INVALID_OPTIONS");
	});

	test("the inspection limit applies only to explain and the general limit covers Sharing operations", async () => {
		const { kit } = await ownKit();
		const [inspection, operations] = rolebook(kit).rateLimit;
		expect(inspection?.pathMatcher("/rolebook/v1/sharing.explain")).toBe(true);
		expect(inspection?.pathMatcher("/rolebook/v1/sharing.authorize")).toBe(false);
		expect(operations?.pathMatcher("/rolebook/v1/sharing.authorize")).toBe(true);
		expect(operations?.pathMatcher("/rolebook/scope")).toBe(false);
	});
	async function ownKit() {
		const { database: own } = fileDatabase();
		const kit = await createBetterAuthSharing(sqliteKitOptions(own));
		onCleanup(() => kit.close());
		return { own, kit };
	}

	async function initError(override: Parameters<typeof createAuth>[2], database?: Database) {
		const { own, kit } = await ownKit();
		const auth = createAuth(kit, database ?? own, override);
		return (await rejection(auth.$context)) as RolebookConfigurationError;
	}

	test("a different database object is refused", async () => {
		// Another canonical file, correctly configured: still a different Better Auth database object.
		expect((await initError({}, fileDatabase().database)).code).toBe("DATABASE_MISMATCH");
	});

	test("an ORM/adapter-backed database is refused", async () => {
		expect((await initError({ database: memoryAdapter({}) })).code).toBe("ADAPTER_UNSUPPORTED");
	});

	test("stateless sessions are refused", async () => {
		const { kit } = await ownKit();
		const auth = betterAuth({
			baseURL: BASE,
			secret: SECRET,
			plugins: [organization(), rolebook(kit)],
		});
		expect(((await rejection(auth.$context)) as RolebookConfigurationError).code).toBe(
			"STATELESS_SESSIONS_UNSUPPORTED",
		);
	});

	test("a missing organization plugin is refused", async () => {
		const { own, kit } = await ownKit();
		expect((await initError({ plugins: [rolebook(kit)] }, own)).code).toBe(
			"ORGANIZATION_PLUGIN_REQUIRED",
		);
	});

	function pluginIds(context: { readonly options: unknown }): string[] {
		const plugins = (context.options as { readonly plugins?: readonly { readonly id: string }[] })
			.plugins;
		return (plugins ?? []).map((plugin) => plugin.id);
	}

	test("the installed organization plugin serves both member-removal paths, so init accepts it", async () => {
		const { own, kit } = await ownKit();
		const served = Object.values(organization().endpoints).map((endpoint) => endpoint.path);
		expect(served).toContain("/organization/remove-member");
		expect(served).toContain("/organization/leave");
		const context = await createAuth(kit, own, { plugins: [organization(), rolebook(kit)] })
			.$context;
		expect(pluginIds(context)).toContain("rolebook");
	});

	test("automatic cleanup needs exactly one organization plugin: two instances, or one twice, are refused", async () => {
		const { own, kit } = await ownKit();
		const single = organization();
		for (const [name, plugins] of [
			["two organization() instances", [organization(), organization()]],
			["the same instance twice", [single, single]],
			["the same instance twice around another plugin", [single, { id: "other" }, single]],
		] as const) {
			const error = (await rejection(
				createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] }).$context,
			)) as RolebookConfigurationError;
			expect({ name, error }).toMatchObject({
				name,
				error: { code: "BETTER_AUTH_INCOMPATIBLE" },
			});
			expect(error).toBeInstanceOf(RolebookConfigurationError);
			expect(error.message).toContain("exactly one Better Auth organization plugin");
			expect(error.message).toContain(
				`but ${plugins.filter((p) => p.id === "organization").length} are registered`,
			);
		}
		// One instance is accepted.
		expect(
			pluginIds(await createAuth(kit, own, { plugins: [single, rolebook(kit)] }).$context),
		).toContain("rolebook");
		// Zero keeps its own code.
		expect(
			(
				(await rejection(
					createAuth(kit, own, { plugins: [rolebook(kit)] }).$context,
				)) as RolebookConfigurationError
			).code,
		).toBe("ORGANIZATION_PLUGIN_REQUIRED");
	});

	test('with memberRemoval: "retain" two organization plugins start as before', async () => {
		const { own, kit } = await ownKit();
		const single = organization();
		for (const plugins of [
			[organization(), organization()],
			[single, single],
		]) {
			const context = await createAuth(kit, own, {
				plugins: [...plugins, rolebook(kit, { memberRemoval: "retain" })],
			}).$context;
			expect(pluginIds(context)).toContain("rolebook");
		}
	});

	/**
	 * The real organization plugin with one endpoint taken away, or served under another path: what
	 * an upstream rename would look like to `init`.
	 */
	const REMOVE_MEMBER = "/organization/remove-member";
	const LEAVE = "/organization/leave";

	/** The real organization plugin's endpoints, each with its key, found by its served path. */
	function organizationEndpoints() {
		const plugin = organization();
		const endpoints: Record<string, unknown> = { ...plugin.endpoints };
		const keyOf = (path: string) => {
			const key = Object.keys(endpoints).find(
				(name) => (endpoints[name] as { readonly path?: unknown }).path === path,
			);
			if (key === undefined) throw new Error(`the organization plugin does not serve ${path}`);
			return key;
		};
		return { plugin, endpoints, keyOf };
	}

	/**
	 * The real organization plugin with the endpoint serving `path` taken away, optionally served
	 * again under `renamedTo`: what an upstream rename of that path would look like to `init`.
	 */
	function organizationWithout(path: string, renamedTo?: string) {
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		const key = keyOf(path);
		delete endpoints[key];
		if (renamedTo !== undefined)
			endpoints[`${key}Renamed`] = createAuthEndpoint(renamedTo, { method: "POST" }, async () => ({
				ok: true,
			}));
		return { ...plugin, endpoints } as unknown as ReturnType<typeof organization>;
	}

	test("an organization plugin that does not serve a member-removal path refuses startup", async () => {
		const { own, kit } = await ownKit();
		const missing = (await rejection(
			createAuth(kit, own, {
				plugins: [organizationWithout(REMOVE_MEMBER), rolebook(kit)],
			}).$context,
		)) as RolebookConfigurationError;
		expect(missing).toBeInstanceOf(RolebookConfigurationError);
		expect(missing.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(missing.message).toContain("/organization/remove-member");
		expect(missing.message).not.toContain("/organization/leave");
		const renamed = (await rejection(
			createAuth(kit, own, {
				plugins: [organizationWithout(LEAVE, "/organization/leave-organization"), rolebook(kit)],
			}).$context,
		)) as RolebookConfigurationError;
		expect(renamed.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(renamed.message).toContain(
			`${LEAVE} (the organization plugin has no handler at that path)`,
		);
		expect(renamed.message).not.toContain("/organization/remove-member");
	});

	test("an organization plugin whose endpoint at a removal path cannot receive POST (the POST moved elsewhere) refuses startup", async () => {
		const { own, kit } = await ownKit();
		// A simulated future release: the leave POST moved to /organization/leave-organization, and a
		// GET left at /organization/leave, still on the organization plugin.
		const moved = (method: unknown) => {
			const { plugin, endpoints, keyOf } = organizationEndpoints();
			const key = keyOf(LEAVE);
			endpoints[key] = createAuthEndpoint(LEAVE, { method } as never, async () => ({ ok: true }));
			endpoints[`${key}Moved`] = createAuthEndpoint(
				"/organization/leave-organization",
				{ method: "POST" },
				async () => ({ ok: true }),
			);
			return { ...plugin, endpoints } as unknown as ReturnType<typeof organization>;
		};
		// What the installed Better Auth router does with each: a plain betterAuth() (no rolebook) with
		// the moved plugin, asked for POST at the old and the new path.
		const routes = async (method: unknown) => {
			const plain = betterAuth({
				baseURL: BASE,
				secret: SECRET,
				logger: { disabled: true },
				database: own as never,
				emailAndPassword: { enabled: true, requireEmailVerification: false },
				trustedOrigins: [ORIGIN],
				rateLimit: { enabled: false },
				plugins: [moved(method)],
			});
			await (await plain.$context).runMigrations();
			const post = async (path: string) =>
				(
					await plain.handler(
						new Request(`${BASE}${path}`, {
							method: "POST",
							headers: { "content-type": "application/json", origin: ORIGIN },
							body: JSON.stringify({ organizationId: "acme" }),
						}),
					)
				).status;
			return { old: await post(LEAVE), moved: await post("/organization/leave-organization") };
		};
		// The router never sends a POST to a GET, a list without POST, "*" (rou3 files it as a literal
		// method name, not a wildcard) or an empty list: the old POST is a 404 and the cleanup would
		// never run.
		for (const method of ["GET", ["GET", "DELETE"], "*", []]) {
			expect({ method, routes: await routes(method) }).toEqual({
				method,
				routes: { old: 404, moved: 200 },
			});
			const plugins = [moved(method)];
			expect({ method, problems: memberRemovalHandlerProblems(plugins) }).toEqual({
				method,
				problems: [{ path: LEAVE, reason: "unsupported" }],
			});
			const error = (await rejection(
				createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] }).$context,
			)) as RolebookConfigurationError;
			expect({ method, code: error.code }).toEqual({ method, code: "BETTER_AUTH_INCOMPATIBLE" });
			expect(error.message).toContain(
				`${LEAVE} (the organization plugin's handler at that path does not accept POST: this Better Auth version's organization plugin is not supported for memberRemoval: "revoke")`,
			);
			expect(error.message).not.toContain(REMOVE_MEMBER);
			// With memberRemoval: "retain" nothing is checked.
			const retained = await createAuth(kit, own, {
				plugins: [...plugins, rolebook(kit, { memberRemoval: "retain" })],
			}).$context;
			expect(pluginIds(retained)).toContain("rolebook");
		}
		// The router does send a POST to "post" (upper-cased when filed), a list naming POST, and no
		// method at all (filed under "", which serves every method): the handler is accepted.
		for (const method of ["post", ["GET", "POST"], undefined]) {
			expect({ method, routes: await routes(method) }).toEqual({
				method,
				routes: { old: 200, moved: 200 },
			});
			const plugins = [moved(method)];
			expect({ method, problems: memberRemovalHandlerProblems(plugins) }).toEqual({
				method,
				problems: [],
			});
			const context = await createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] }).$context;
			expect(pluginIds(context)).toContain("rolebook");
		}
		// The organization plugin serving both a GET and the POST at the path: the POST is the genuine
		// handler, the GET its own endpoint under its own operation id.
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		endpoints.leaveOrganizationStatus = createAuthEndpoint(LEAVE, { method: "GET" }, async () => ({
			ok: true,
		}));
		const both = [{ ...plugin, endpoints } as unknown as ReturnType<typeof organization>];
		expect(memberRemovalEndpoints(both)).toEqual({
			problems: [],
			operations: new Map([
				[REMOVE_MEMBER, new Set([keyOf(REMOVE_MEMBER)])],
				[LEAVE, new Set([keyOf(LEAVE)])],
			]),
		});
	});

	test("a later plugin that replaces an organization endpoint's key with another path refuses startup", async () => {
		const { own, kit } = await ownKit();
		const { keyOf } = organizationEndpoints();
		// Better Auth merges plugin endpoints by key in plugin order: this one wins, and nothing serves
		// /organization/remove-member any more, although the organization plugin still declares it.
		const override = {
			id: "remove-member-override",
			endpoints: {
				[keyOf(REMOVE_MEMBER)]: createAuthEndpoint(
					"/organization/remove-member-v2",
					{ method: "POST" },
					async () => ({ ok: true }),
				),
			},
		};
		const error = (await rejection(
			createAuth(kit, own, { plugins: [organization(), override, rolebook(kit)] }).$context,
		)) as RolebookConfigurationError;
		expect(error.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(error.message).toContain(REMOVE_MEMBER);
		expect(error.message).not.toContain(LEAVE);
		// The same plugin placed before the organization plugin is overridden by it and changes nothing.
		const context = await createAuth(kit, own, {
			plugins: [override, organization(), rolebook(kit)],
		}).$context;
		expect(pluginIds(context)).toContain("rolebook");
	});

	test("a replacement that moves the removal POST and leaves a GET at the old path refuses startup", async () => {
		const { own, kit } = await ownKit();
		const { keyOf } = organizationEndpoints();
		// The path string is still served, but only for GET: the member is now removed by a POST at
		// another path, after which the cleanup hook never runs.
		const override = {
			id: "remove-member-moved",
			endpoints: {
				[keyOf(REMOVE_MEMBER)]: createAuthEndpoint(REMOVE_MEMBER, { method: "GET" }, async () => ({
					ok: true,
				})),
				removeMemberMoved: createAuthEndpoint(
					"/organization/remove-member-v2",
					{ method: "POST" },
					async () => ({ ok: true }),
				),
			},
		};
		const error = (await rejection(
			createAuth(kit, own, { plugins: [organization(), override, rolebook(kit)] }).$context,
		)) as RolebookConfigurationError;
		expect(error.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(error.message).toContain(REMOVE_MEMBER);
		expect(error.message).not.toContain(LEAVE);
		expect(error.message).toContain("a later plugin replaced it");
	});

	test("an unrelated POST that declares a removal path is refused, even beside the genuine handler", async () => {
		const { own, kit } = await ownKit();
		const { keyOf } = organizationEndpoints();
		// The genuine handler moved to another path and an unrelated POST answering { ok: true } now
		// occupies the old one: Better Auth routes a POST there, but it removes nobody.
		const unrelated = createAuthEndpoint(REMOVE_MEMBER, { method: "POST" }, async () => ({
			ok: true,
		}));
		const moved = {
			id: "remove-member-moved",
			endpoints: {
				[keyOf(REMOVE_MEMBER)]: createAuthEndpoint(
					"/organization/remove-member-v2",
					{ method: "POST" },
					async () => ({ ok: true }),
				),
				removeMemberPost: unrelated,
			},
		};
		const replaced = (await rejection(
			createAuth(kit, own, { plugins: [organization(), moved, rolebook(kit)] }).$context,
		)) as RolebookConfigurationError;
		expect(replaced.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(replaced.message).toContain(`${REMOVE_MEMBER} (a later plugin replaced it)`);
		// The same unrelated endpoint beside the untouched genuine handler: both would trigger the
		// cleanup hook, which matches the path alone, so it is ambiguous and refused.
		const beside = { id: "remove-member-beside", endpoints: { removeMemberPost: unrelated } };
		for (const plugins of [
			[organization(), beside],
			[beside, organization()],
		]) {
			const ambiguous = (await rejection(
				createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] }).$context,
			)) as RolebookConfigurationError;
			expect(ambiguous.code).toBe("BETTER_AUTH_INCOMPATIBLE");
			expect(ambiguous.message).toContain(`${REMOVE_MEMBER} (another endpoint declares`);
			expect(ambiguous.message).not.toContain(LEAVE);
		}
	});

	test("an endpoint at a removal path that serves only other methods, under its own operation id, is accepted; POST, *, no method or the genuine operation id is refused", async () => {
		const { own, kit } = await ownKit();
		const { keyOf } = organizationEndpoints();
		const answer = async () => ({ ok: true });
		const at = (path: string, options: Record<string, unknown>) => ({
			id: "removal-path-neighbour",
			endpoints: { neighbour: createAuthEndpoint(path, options as never, answer) },
		});
		// Accepted, at either path: Better Auth dispatches it with its own operation id.
		for (const path of [REMOVE_MEMBER, LEAVE])
			for (const options of [
				{ method: "GET" },
				{ method: ["GET", "DELETE"] },
				{ method: "GET", metadata: { openapi: { operationId: "listNeighbours" } } },
			]) {
				const plugins = [organization(), at(path, options)];
				expect({ path, options, problems: memberRemovalHandlerProblems(plugins) }).toEqual({
					path,
					options,
					problems: [],
				});
				const context = await createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] })
					.$context;
				expect(pluginIds(context)).toContain("rolebook");
			}
		// Refused: anything Better Auth's router could send a POST to, or that would be dispatched
		// with the genuine handler's operation id (its key, or an explicit one).
		for (const [name, options] of [
			["a second POST", { method: "POST" }],
			["a lowercase post", { method: "post" }],
			["a list naming POST", { method: ["GET", "POST"] }],
			["method *", { method: "*" }],
			["no method", {}],
			["an empty method list", { method: [] }],
			["an empty method", { method: "" }],
			["a list with a hole", { method: new Array<string>(1) }],
			["a list naming GET and a hole", { method: Object.assign(new Array<string>(2), ["GET"]) }],
			["a GET with the genuine key as operationId", { method: "GET", operationId: keyOf(LEAVE) }],
			[
				"a GET with the genuine key as OpenAPI operationId",
				{ method: "GET", metadata: { openapi: { operationId: keyOf(LEAVE) } } },
			],
		] as const) {
			const plugins = [organization(), at(LEAVE, options)];
			expect({ name, problems: memberRemovalHandlerProblems(plugins) }).toEqual({
				name,
				problems: [{ path: LEAVE, reason: "ambiguous" }],
			});
			const error = (await rejection(
				createAuth(kit, own, { plugins: [...plugins, rolebook(kit)] }).$context,
			)) as RolebookConfigurationError;
			expect({ name, code: error.code }).toEqual({ name, code: "BETTER_AUTH_INCOMPATIBLE" });
			expect(error.message).toContain(`${LEAVE} (another endpoint declares the same path`);
		}
	});

	test("a POST that Better Auth's router could match to a removal path is refused, whatever its spelling and skipTrailingSlashes: a trailing-slash variant, a param or a wildcard", async () => {
		const { own, kit } = await ownKit();
		const answer = async () => ({ ok: true });
		// createAuthEndpoint refuses a path with "//"; a hand-made endpoint (a function with `path` and
		// `options`, which is all Better Auth's router reads) can still declare one.
		const before = (path: string, options: Record<string, unknown> = { method: "POST" }) => ({
			id: "removal-path-competitor",
			endpoints: {
				competitor: (path.includes("//")
					? Object.assign(async () => ({ ok: true }), { path, options })
					: createAuthEndpoint(path, options as never, answer)) as unknown as ReturnType<
					typeof createAuthEndpoint
				>,
			},
		});
		// The scenario first, without rolebook(kit): with skipTrailingSlashes, a plugin registered
		// before organization() at /organization/leave/ answers POST /organization/leave, and the
		// organization plugin's handler never runs (rou3 files both under one route and serves the
		// first registered; better-call skips its trailing-slash check).
		const plain = betterAuth({
			baseURL: BASE,
			secret: SECRET,
			logger: { disabled: true },
			database: own as never,
			emailAndPassword: { enabled: true, requireEmailVerification: false },
			trustedOrigins: [ORIGIN],
			rateLimit: { enabled: false },
			advanced: { skipTrailingSlashes: true },
			plugins: [before(`${LEAVE}/`), organization()],
		});
		await (await plain.$context).runMigrations();
		const routed = await plain.handler(
			new Request(`${BASE}${LEAVE}`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN },
				body: JSON.stringify({ organizationId: "acme" }),
			}),
		);
		expect({ status: routed.status, body: await routed.json() }).toEqual({
			status: 200,
			body: { ok: true },
		});
		// The guard refuses it, with and without skipTrailingSlashes, before or after organization().
		for (const advanced of [
			undefined,
			{ skipTrailingSlashes: true },
			{ skipTrailingSlashes: false },
		])
			for (const order of ["before", "after"] as const) {
				const competitor = before(`${LEAVE}/`);
				const plugins =
					order === "before" ? [competitor, organization()] : [organization(), competitor];
				expect(memberRemovalHandlerProblems(plugins)).toEqual([
					{ path: LEAVE, reason: "ambiguous" },
				]);
				const error = (await rejection(
					createAuth(kit, own, {
						plugins: [...plugins, rolebook(kit)],
						...(advanced === undefined ? {} : { advanced }),
					}).$context,
				)) as RolebookConfigurationError;
				expect({ advanced, order, code: error.code }).toEqual({
					advanced,
					order,
					code: "BETTER_AUTH_INCOMPATIBLE",
				});
				expect(error.message).toContain(`${LEAVE} (another endpoint declares`);
			}
		// Every pattern the router could match to a removal path is a competitor there: spellings rou3
		// files as the same route, params, wildcards, groups and modifiers covering it, matched segment
		// by segment. A regular expression or a partial-segment wildcard is taken to match any one
		// segment (fail closed), so /organization/lea* and /organization/(leave|join) compete with both.
		const both: MemberRemovalHandlerProblem[] = [
			{ path: REMOVE_MEMBER, reason: "ambiguous" },
			{ path: LEAVE, reason: "ambiguous" },
		];
		const leaveOnly: MemberRemovalHandlerProblem[] = [{ path: LEAVE, reason: "ambiguous" }];
		for (const [path, problems] of [
			[`${LEAVE}/`, leaveOnly],
			[`${LEAVE}//`, leaveOnly],
			["organization/leave", leaveOnly],
			["organization/leave/", leaveOnly],
			["/organization/leave/:rest?", leaveOnly],
			["/organization/leave/*", leaveOnly],
			["/organization/leave/**", leaveOnly],
			["/organization/leave/{:rest}?", leaveOnly],
			["/:area/leave", leaveOnly],
			["/organization/:action", both],
			["/organization/:action?", both],
			["/organization/:action+", both],
			["/organization/*", both],
			["/organization/**", both],
			["/organization/**:rest", both],
			["/**", both],
			["/**/unread", both],
			["/:a/:b", both],
			["/organization/lea*", both],
			["/organization/{leave}", leaveOnly],
			["/organization/(leave|join)", both],
		] as const)
			expect({
				path,
				problems: memberRemovalHandlerProblems([organization(), before(path)]),
			}).toEqual({ path, problems });
		// Patterns the router cannot match to either removal path: another static path (case-sensitive),
		// a param under another prefix, an empty middle segment (better-call refuses a request with
		// //), and a param or wildcard covering the path that serves only GET under its own id.
		for (const [path, options] of [
			["/organization/leaver", { method: "POST" }],
			["/Organization/leave", { method: "POST" }],
			["/organization//leave", { method: "POST" }],
			["/callback/:id", { method: "POST" }],
			["/organization/leave-team", { method: "POST" }],
			["/organization/:action", { method: "GET" }],
			["/**", { method: "GET" }],
			// Dynamic segments that never line up with /organization/leave or /organization/remove-member.
			["/organization/:orgId/invitations", { method: "POST" }],
			["/organization/leave/:x", { method: "POST" }],
			["/organization/leave/**:rest", { method: "POST" }],
			["/organization/:orgId/members/:memberId", { method: "POST" }],
			["/:a/:b/:c", { method: "POST" }],
			["/:a", { method: "POST" }],
			["/team/:action", { method: "POST" }],
			["/:area/join", { method: "POST" }],
		] as const)
			expect({
				path,
				problems: memberRemovalHandlerProblems([organization(), before(path, options)]),
			}).toEqual({ path, problems: [] });
		// Accepted beside the genuine organization plugin by rolebook(kit) too.
		const context = await createAuth(kit, own, {
			plugins: [organization(), before("/organization/:orgId/invitations"), rolebook(kit)],
		}).$context;
		expect(pluginIds(context)).toContain("rolebook");
	});

	test("routeMayMatch agrees with the installed rou3: never a false negative, and exact wherever a segment is modelled exactly", async () => {
		// rou3 as better-call (Better Auth's router) imports it, from Better Auth's own dependencies.
		const betterAuthEntry = fileURLToPath(import.meta.resolve("better-auth"));
		const betterCall = Bun.resolveSync("better-call", dirname(betterAuthEntry));
		const rou3 = (await import(Bun.resolveSync("rou3", dirname(betterCall)))) as {
			createRouter(): object;
			addRoute(router: object, method: string, path: string, data: unknown): void;
			findRoute(router: object, method: string, path: string): unknown;
		};
		// Exactly modelled: static, `:name`, `*`, `**`, `**:name`, escapes, groups and modifiers.
		const exact = [
			"/organization/leave",
			"organization/leave",
			"/organization/leave/",
			"/organization/leave//",
			"/organization//leave",
			"/Organization/leave",
			"/organization/leaver",
			"/organization/:action",
			"/organization/:action?",
			"/organization/:action+",
			"/organization/:action*",
			"/organization/:orgId/invitations",
			"/organization/:orgId/members/:memberId",
			"/organization/leave/:x",
			"/organization/leave/:x?",
			"/organization/leave/:x+",
			"/organization/leave/:x*",
			"/organization/leave/*",
			"/organization/leave/*/more",
			"/organization/leave/**",
			"/organization/leave/**:rest",
			"/organization/*",
			"/organization/*/x",
			"/organization/**",
			"/organization/**:rest",
			"/organization/**/never-read",
			"/*",
			"/*/*",
			"/*/*/*",
			"/**",
			"/**:all",
			"/:a",
			"/:a/:b",
			"/:a/:b/:c",
			"/:a/leave",
			"/:a/remove-member",
			"/:a/join",
			"/organization/{leave}",
			"/organization/{leave}?",
			"/organization{/leave}?",
			"/{organization/}?leave",
			"/organization/leave{/:x}?",
			"/organization/\\:action",
			"/organization/\\*",
			"/organization/\\*\\*",
			"/",
			"",
		];
		// Approximated: a regular expression or a partial-segment wildcard is taken to match any one
		// segment, so routeMayMatch may answer true where rou3 does not, never the reverse.
		const approximated = [
			"/organization/lea*",
			"/organization/*ve",
			"/organization/(leave|join)",
			"/organization/:action(\\d+)",
			"/organization/:a.:b",
			"/organization/{lea}+ve",
			"/organization/x:action",
			"/:area(org.*)/leave",
		];
		const removalPaths = ["/organization/leave", "/organization/remove-member"];
		const routes = (pattern: string, path: string) => {
			const router = rou3.createRouter();
			rou3.addRoute(router, "POST", pattern, { pattern });
			return rou3.findRoute(router, "POST", path) !== undefined;
		};
		// Patterns rou3 cannot file (better-call's createRouter would throw, so nothing is routed).
		const unfiled: string[] = [];
		for (const pattern of [...exact, ...approximated])
			for (const path of removalPaths) {
				let real: boolean;
				try {
					real = routes(pattern, path);
				} catch {
					unfiled.push(pattern);
					continue;
				}
				const modelled = routeMayMatch(pattern, path);
				if (real) expect({ pattern, path, modelled }).toEqual({ pattern, path, modelled: true });
				else if (exact.includes(pattern))
					expect({ pattern, path, modelled }).toEqual({ pattern, path, modelled: false });
			}
		expect([...new Set(unfiled)]).toEqual(["/organization/{lea}+ve"]);
		// The approximations do answer true where rou3 does not (otherwise they would be exact).
		expect(routes("/organization/(leave|join)", "/organization/remove-member")).toBe(false);
		expect(routeMayMatch("/organization/(leave|join)", "/organization/remove-member")).toBe(true);
		// A pattern rou3 refuses to file counts as matching, as does a path that is not a string.
		expect(() => routes("/organization/{a/b}+", "/organization/leave")).toThrow();
		expect(routeMayMatch("/organization/{a/b}+", "/organization/leave")).toBe(true);
		expect(routeMayMatch(42, "/organization/leave")).toBe(true);
		expect(routeMayMatch(undefined, "/organization/leave")).toBe(false);
	});

	test("with skipTrailingSlashes the genuine leave handler reached as /organization/leave/ still runs the cleanup", async () => {
		const w = await world({ advanced: { skipTrailingSlashes: true } });
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-before-trailing-leave",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		const left = await w.bob.json(`${LEAVE}/`, { body: { organizationId: w.acme.id } });
		expect(left.status).toBe(200);
		// The membership row is gone, through Sharing: the cleanup ran for the trailing-slash request.
		const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
		expect(JSON.stringify(described.body)).not.toContain(w.bobUser.id);
		const audit = await w.alice.sharing("sharing.auditHistory", { resource: PROJECT, limit: 10 });
		expect(JSON.stringify(audit.body)).toContain("member.revoked");
	});

	test("the guard records the genuine handlers' operation ids: their keys, every key a handler survives under, or an explicit id", async () => {
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		expect(memberRemovalEndpoints([organization()])).toEqual({
			problems: [],
			operations: new Map([
				[REMOVE_MEMBER, new Set([keyOf(REMOVE_MEMBER)])],
				[LEAVE, new Set([keyOf(LEAVE)])],
			]),
		});
		// The same handler re-exported under a second key by another plugin is dispatched under both.
		const alias = { id: "alias", endpoints: { leaveAlias: endpoints[keyOf(LEAVE)] } };
		expect(memberRemovalEndpoints([plugin, alias]).operations.get(LEAVE)).toEqual(
			new Set([keyOf(LEAVE), "leaveAlias"]),
		);
		// An explicit operationId wins over the key, as in Better Auth's getOperationId.
		const leave = endpoints[keyOf(LEAVE)] as { options: Record<string, unknown> };
		leave.options = { ...leave.options, operationId: "leaveExplicitly" };
		expect(memberRemovalEndpoints([plugin]).operations.get(LEAVE)).toEqual(
			new Set(["leaveExplicitly"]),
		);
		// A problem records no operation for that path.
		expect(memberRemovalEndpoints([organizationWithout(LEAVE)]).operations.has(LEAVE)).toBe(false);
	});

	test("one rolebook(kit) plugin object in two Better Auth instances must see the same removal operation ids", async () => {
		const { own, kit } = await ownKit();
		const shared = rolebook(kit);
		expect(
			pluginIds(await createAuth(kit, own, { plugins: [organization(), shared] }).$context),
		).toContain("rolebook");
		// Same plugin list again: accepted.
		expect(
			pluginIds(await createAuth(kit, own, { plugins: [organization(), shared] }).$context),
		).toContain("rolebook");
		// Renamed keys dispatch under other operation ids: refused for the shared object.
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		const key = keyOf(LEAVE);
		endpoints[`${key}Renamed`] = endpoints[key];
		delete endpoints[key];
		const renamed = { ...plugin, endpoints } as unknown as ReturnType<typeof organization>;
		const error = (await rejection(
			createAuth(kit, own, { plugins: [renamed, shared] }).$context,
		)) as RolebookConfigurationError;
		expect(error.code).toBe("BETTER_AUTH_INCOMPATIBLE");
		expect(error.message).toContain("call rolebook(kit) once per betterAuth()");
		// A fresh plugin object for that instance is accepted.
		expect(
			pluginIds(await createAuth(kit, own, { plugins: [renamed, rolebook(kit)] }).$context),
		).toContain("rolebook");
	});

	test("the guard compares handlers by identity: any replacement under the organization key is refused", async () => {
		const { own, kit } = await ownKit();
		const { keyOf } = organizationEndpoints();
		const replaced = async () => ({ replaced: true });
		// Whatever its route: a lowercase or listed POST, no method, "*", SERVER_ONLY, a bare function,
		// another organization() instance's own handler carried by a plugin that is not an organization
		// plugin (two actual organization plugins are refused earlier, see above), or a non-function.
		const variants: Record<string, unknown> = {
			"lowercase post": createAuthEndpoint(REMOVE_MEMBER, { method: "post" } as never, replaced),
			"a list naming post": createAuthEndpoint(
				REMOVE_MEMBER,
				{ method: ["GET", "post"] } as never,
				replaced,
			),
			"options without a method": createAuthEndpoint(REMOVE_MEMBER, {} as never, replaced),
			"method *": createAuthEndpoint(REMOVE_MEMBER, { method: "*" } as never, replaced),
			SERVER_ONLY: createAuthEndpoint(
				REMOVE_MEMBER,
				{ method: "POST", metadata: { SERVER_ONLY: true } } as never,
				replaced,
			),
			"a top-level method only": Object.assign(async () => ({ replaced: true }), {
				path: REMOVE_MEMBER,
				method: "POST",
			}),
			"a fresh organization() handler": organizationEndpoints().endpoints[keyOf(REMOVE_MEMBER)],
			"an object": { path: REMOVE_MEMBER },
		};
		for (const [name, endpoint] of Object.entries(variants)) {
			const override = {
				id: "remove-member-variant",
				endpoints: { [keyOf(REMOVE_MEMBER)]: endpoint },
			};
			expect({ name, problems: memberRemovalHandlerProblems([organization(), override]) }).toEqual({
				name,
				problems: [{ path: REMOVE_MEMBER, reason: "replaced" }],
			});
			expect({
				name,
				code: (
					(await rejection(
						createAuth(kit, own, { plugins: [organization(), override, rolebook(kit)] }).$context,
					)) as RolebookConfigurationError
				).code,
			}).toEqual({ name, code: "BETTER_AUTH_INCOMPATIBLE" });
		}
		// Better Auth's core ok and error keys are spread after the plugins and replace a plugin's
		// endpoint there.
		const { plugin, endpoints } = organizationEndpoints();
		endpoints.ok = endpoints[keyOf(LEAVE)];
		delete endpoints[keyOf(LEAVE)];
		expect(
			memberRemovalHandlerProblems([{ ...plugin, endpoints } as { readonly id: string }]),
		).toEqual([{ path: LEAVE, reason: "replaced" }]);
		// The genuine plugin passes, and an unrelated plugin's endpoints at other paths change nothing.
		expect(memberRemovalHandlerProblems([organization()])).toEqual([]);
		expect(
			memberRemovalHandlerProblems([
				organization(),
				{
					id: "other",
					endpoints: { other: createAuthEndpoint("/other", { method: "POST" }, replaced) },
				},
			]),
		).toEqual([]);
	});

	/** The organization plugin with its genuine removal and leave handlers marked SERVER_ONLY. */
	function serverOnlyOrganization() {
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		for (const path of [REMOVE_MEMBER, LEAVE]) {
			const endpoint = endpoints[keyOf(path)] as {
				options: { metadata?: Record<string, unknown> };
			};
			endpoint.options = {
				...endpoint.options,
				metadata: { ...endpoint.options.metadata, SERVER_ONLY: true },
			};
		}
		return plugin;
	}

	test("a genuine SERVER_ONLY removal and leave start, and their auth.api calls run the cleanup and audit", async () => {
		for (const path of [REMOVE_MEMBER, LEAVE]) {
			const w = await world({}, (kit) => [serverOnlyOrganization(), rolebook(kit)]);
			const bob = { type: "user", id: w.bobUser.id };
			await w.alice.sharing("sharing.execute", {
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: bob,
					role: "viewer",
					idempotencyKey: `grant-before-server-only-${path}`,
				},
			});
			expect(
				(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
			).toMatchObject({ allowed: true });
			// SERVER_ONLY: Better Auth does not route the path over HTTP.
			const overHttp =
				path === REMOVE_MEMBER
					? await w.alice.request(path, {
							body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
						})
					: await w.bob.request(path, { body: { organizationId: w.acme.id } });
			expect({ path, status: overHttp.status }).toEqual({ path, status: 404 });
			const api = w.auth.api as unknown as {
				removeMember(input: { body: unknown; headers: Headers }): Promise<unknown>;
				leaveOrganization(input: { body: unknown; headers: Headers }): Promise<unknown>;
			};
			if (path === REMOVE_MEMBER)
				await api.removeMember({
					body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
					headers: new Headers({ cookie: w.alice.cookieHeader() }),
				});
			else
				await api.leaveOrganization({
					body: { organizationId: w.acme.id },
					headers: new Headers({ cookie: w.bob.cookieHeader() }),
				});
			const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
			expect({ path, kept: JSON.stringify(described.body).includes(w.bobUser.id) }).toEqual({
				path,
				kept: false,
			});
			const audit = await w.alice.sharing("sharing.auditHistory", {
				resource: PROJECT,
				limit: 10,
			});
			expect({ path, audited: JSON.stringify(audit.body).includes("member.revoked") }).toEqual({
				path,
				audited: true,
			});
		}
	});

	test("a removal path in disabledPaths starts: HTTP answers 404, and an auth.api removal still runs the cleanup", async () => {
		const w = await world({ disabledPaths: [REMOVE_MEMBER] });
		const bob = { type: "user", id: w.bobUser.id };
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: bob,
				role: "viewer",
				idempotencyKey: "grant-before-api-removal",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		const overHttp = await w.alice.request("/organization/remove-member", {
			body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
		});
		expect(overHttp.status).toBe(404);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		// The endpoint is still callable through auth.api, and Better Auth runs its after-hooks there.
		await (
			w.auth.api as unknown as {
				removeMember(input: { body: unknown; headers: Headers }): Promise<unknown>;
			}
		).removeMember({
			body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
			headers: new Headers({ cookie: w.alice.cookieHeader() }),
		});
		const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
		expect(JSON.stringify(described.body)).not.toContain(w.bobUser.id);
		const audit = await w.alice.sharing("sharing.auditHistory", { resource: PROJECT, limit: 10 });
		expect(JSON.stringify(audit.body)).toContain("member.revoked");
	});

	test("an endpoint whose key changes but whose path stays is still served, so init accepts it", async () => {
		const { own, kit } = await ownKit();
		const { plugin, endpoints, keyOf } = organizationEndpoints();
		for (const path of [REMOVE_MEMBER, LEAVE]) {
			const key = keyOf(path);
			endpoints[`${key}Renamed`] = endpoints[key];
			delete endpoints[key];
		}
		const renamedKeys = { ...plugin, endpoints } as unknown as ReturnType<typeof organization>;
		const context = await createAuth(kit, own, { plugins: [renamedKeys, rolebook(kit)] }).$context;
		expect(pluginIds(context)).toContain("rolebook");
	});

	test('with memberRemoval: "retain" the member-removal paths are not required', async () => {
		const { own, kit } = await ownKit();
		const plugin = rolebook(kit, { memberRemoval: "retain" });
		expect(plugin.hooks.after).toEqual([]);
		const context = await createAuth(kit, own, {
			plugins: [organizationWithout(REMOVE_MEMBER), plugin],
		}).$context;
		expect(pluginIds(context)).toContain("rolebook");
	});

	test("better-auth/minimal is refused before any Rolebook I/O, with or without a direct database", async () => {
		const { betterAuth: minimalAuth } = await import("better-auth/minimal");
		// With the kit's raw database: Better Auth 1.7.14 minimal refuses the direct connection in
		// getBaseAdapter, before createAuthContext runs any plugin init (no Rolebook code runs).
		const { own, kit } = await ownKit();
		const before = JSON.stringify(own.query("SELECT type, name FROM sqlite_master").all());
		const direct = minimalAuth({
			baseURL: BASE,
			secret: SECRET,
			database: own as never,
			plugins: [organization(), rolebook(kit)],
		});
		const directError = (await rejection(direct.$context)) as Error;
		expect(directError).not.toBeInstanceOf(RolebookConfigurationError);
		expect(directError.message).toContain("Direct database connection requires Kysely");
		expect(JSON.stringify(own.query("SELECT type, name FROM sqlite_master").all())).toBe(before);
		// With an adapter, or with only secondary storage, plugin init runs and refuses with a stable
		// Rolebook code: no Kysely adapter.
		const withAdapter = minimalAuth({
			baseURL: BASE,
			secret: SECRET,
			database: memoryAdapter({}),
			plugins: [organization(), rolebook(kit)],
		});
		expect(((await rejection(withAdapter.$context)) as RolebookConfigurationError).code).toBe(
			"ADAPTER_UNSUPPORTED",
		);
		const store = new Map<string, string>();
		const secondaryStorage = {
			get: (key: string) => store.get(key) ?? null,
			getAndDelete: (key: string) => {
				const value = store.get(key) ?? null;
				store.delete(key);
				return value;
			},
			increment: (key: string) => {
				const next = Number(store.get(key) ?? 0) + 1;
				store.set(key, String(next));
				return next;
			},
			set: (key: string, value: string) => {
				store.set(key, value);
			},
			delete: (key: string) => {
				store.delete(key);
			},
		};
		for (const factory of [minimalAuth, betterAuth]) {
			const secondaryOnly = factory({
				baseURL: BASE,
				secret: SECRET,
				secondaryStorage,
				plugins: [organization(), rolebook(kit)],
			});
			expect(((await rejection(secondaryOnly.$context)) as RolebookConfigurationError).code).toBe(
				"ADAPTER_UNSUPPORTED",
			);
		}
		expect(JSON.stringify(own.query("SELECT type, name FROM sqlite_master").all())).toBe(before);
	});

	test("a Better Auth model named like a Rolebook table is refused", async () => {
		const { own, kit } = await ownKit();
		const auth = betterAuth({
			baseURL: BASE,
			secret: SECRET,
			database: own,
			verification: { modelName: "project_rolebook_member" },
			plugins: [organization(), rolebook(kit)],
		});
		expect(((await rejection(auth.$context)) as RolebookConfigurationError).code).toBe(
			"MODEL_NAME_COLLISION",
		);
	});
});

describe("schema registration and the explicit migration bridge", () => {
	test("Rolebook tables are registered but never planned, created or diffed by Better Auth", async () => {
		const setup = await sqliteSetup();
		const schema = getSchema(setup.auth.options as never) as Record<
			string,
			{ readonly disableMigrations?: boolean }
		>;
		for (const model of Object.values(setup.kit.schema)) {
			expect(schema[model.modelName]?.disableMigrations).toBe(true);
		}
		const planned = await getMigrations(setup.auth.options as never);
		const names = new Set([
			...planned.toBeCreated.map((table) => table.table),
			...planned.toBeAdded.map((table) => table.table),
		]);
		for (const model of Object.values(setup.kit.schema))
			expect(names.has(model.modelName)).toBe(false);
		await (await setup.auth.$context).runMigrations();
		const tables = setup.database
			.query("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((row) => (row as { name: string }).name);
		for (const model of Object.values(setup.kit.schema))
			expect(tables).not.toContain(model.modelName);
		expect(tables).toContain("member");
	});

	test("readiness answers 503 before migration, apply is idempotent, and init/requests run no DDL", async () => {
		const { database, kit, auth } = await sqliteSetup();
		const initial = schemaFingerprint(database);
		await auth.$context;
		expect(schemaFingerprint(database)).toBe(initial);
		await (await auth.$context).runMigrations();
		database.exec(PROJECT_TABLE_SQLITE);
		const alice = new Agent(auth.handler);
		await signUp(alice, "Alice", "alice@example.test");
		await createOrganization(alice, "Acme", "acme");
		const before = schemaFingerprint(database);
		const refused = await alice.sharing("sharing.authorize", { resource: PROJECT, action: "read" });
		expect(refused.status).toBe(503);
		expect(refused.body).toEqual({
			error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "Sharing schema unavailable" },
		});
		expect(schemaFingerprint(database)).toBe(before);
		expect(await kit.ready()).toBe(false);
		// Better Auth migrate → application table → Rolebook apply, twice.
		await getRolebookMigrations(auth).apply();
		const migrated = schemaFingerprint(database);
		await getRolebookMigrations(auth).apply();
		expect(schemaFingerprint(database)).toBe(migrated);
		const answered = await alice.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(answered.status).toBe(200);
		expect(schemaFingerprint(database)).toBe(migrated);
		const plan = getRolebookMigrations(auth);
		expect(plan.dialect).toBe("sqlite");
		expect(plan.steps.length).toBeGreaterThan(0);
		expect(plan.compile()).toContain("project_rolebook_owner");
	});

	test("the key guard trigger restricts a key update and rollback reports data loss", async () => {
		const w = await world();
		expect(() =>
			w.database.run("UPDATE project SET id = 'p2' WHERE id = ?", [PROJECT.id]),
		).toThrow();
		const keepAudit = w.kit.migrations.rollback();
		expect(
			keepAudit.some((step) => typeof step.dataLoss === "string" && step.dataLoss.length > 0),
		).toBe(true);
		expect(
			keepAudit.some(
				(step) => /project_rolebook_audit/.test(step.sql) && /DROP TABLE/i.test(step.sql),
			),
		).toBe(false);
		const dropAudit = w.kit.migrations.rollback({ dropAudit: true });
		expect(dropAudit.some((step) => /project_rolebook_audit/.test(step.sql))).toBe(true);
	});
});

test("SQLite owner handover checks the revision and preserves stored ownership after removal", async () => {
	const w = await world();
	await expectOwnerHandover(w.kit, w);
}, 60_000);

describe("admission", () => {
	test("the share/authorize/revoke flow answers through the plugin routes", async () => {
		const w = await world();
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
		).toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		const granted = await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "editor",
				idempotencyKey: "grant-bob-editor",
			},
		});
		expect(granted.status).toBe(200);
		expect(granted.body).toMatchObject({ ok: true });
		const replay = await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "editor",
				idempotencyKey: "grant-bob-editor",
			},
		});
		expect(replay.body).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
		).toMatchObject({ allowed: true });
		const revoked = await w.alice.sharing("sharing.execute", {
			command: {
				kind: "revokeMember",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				idempotencyKey: "revoke-bob",
			},
		});
		expect(revoked.body).toMatchObject({ ok: true });
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
		).toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("sharing.executeIfUnchanged applies only at the session's previewed revision", async () => {
		const w = await world();
		const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
		const read = (described.body as { access: { sharingRevision: string } }).access.sharingRevision;
		const grant = (key: string, role: string) => ({
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role,
				idempotencyKey: key,
			},
			expectedSharingRevision: read,
		});
		const applied = await w.alice.sharing(
			"sharing.executeIfUnchanged",
			grant("cond-bob", "editor"),
		);
		expect(applied.status).toBe(200);
		expect(applied.body).toMatchObject({ ok: true, code: "APPLIED" });
		// Its own commit replays, though the revision moved.
		const replay = await w.alice.sharing("sharing.executeIfUnchanged", grant("cond-bob", "editor"));
		expect(replay.body).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		const stale = await w.alice.sharing("sharing.executeIfUnchanged", {
			command: {
				kind: "revokeMember",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				idempotencyKey: "cond-revoke",
			},
			expectedSharingRevision: read,
		});
		expect(stale.body).toEqual({ ok: false, code: "SHARING_REVISION_CHANGED" });
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
		).toMatchObject({ allowed: true });
		const misplaced = await w.alice.sharing("sharing.execute", {
			command: { ...grant("cond-plain", "viewer").command, expectedSharingRevision: read },
		});
		expect(misplaced.status).toBe(400);
	});

	test("Rolebook CSRF refuses cross-site requests even when Better Auth's own check is off", async () => {
		const { database, kit, auth } = await sqliteSetup(
			{},
			{ advanced: { disableCSRFCheck: true, disableOriginCheck: true } },
		);
		await (await auth.$context).runMigrations();
		database.exec(PROJECT_TABLE_SQLITE);
		await kit.migrations.apply();
		const alice = new Agent(auth.handler);
		await signUp(alice, "Alice", "alice@example.test");
		await createOrganization(alice, "Acme", "acme");
		const crossSite = await alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			body: { resource: PROJECT, action: "read" },
			origin: "https://evil.test",
		});
		expect(crossSite.status).toBe(403);
		expect(crossSite.body).toEqual({
			error: { code: "CSRF", message: "Cross-site request refused" },
		});
		const fetchSite = await alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			body: { resource: PROJECT, action: "read" },
			origin: null,
			headers: { "sec-fetch-site": "cross-site" },
		});
		expect(fetchSite.status).toBe(403);
		const scope = await alice.json("/rolebook/scope", { origin: "https://evil.test" });
		expect(scope.status).toBe(403);
		const sameOrigin = await alice.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(sameOrigin.status).toBe(200);
	});

	test("content type, method, body limit and unauthenticated requests are refused before any Sharing call", async () => {
		const w = await world();
		const wrongType = await w.alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			rawBody: JSON.stringify({ resource: PROJECT, action: "read" }),
			headers: { "content-type": "text/plain" },
		});
		expect(wrongType.status).toBe(415);
		expect(wrongType.body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
		const get = await w.alice.request("/rolebook/v1/sharing.authorize");
		expect(get.status).toBe(404);
		const tooLarge = await w.alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			rawBody: JSON.stringify({ resource: PROJECT, action: "x".repeat(70_000) }),
			headers: { "content-type": "application/json" },
		});
		expect(tooLarge.status).toBe(413);
		expect(tooLarge.body.error.code).toBe("PAYLOAD_TOO_LARGE");
		const anonymous = new Agent(w.auth.handler);
		const unauthenticated = await anonymous.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(unauthenticated.status).toBe(401);
		expect(unauthenticated.body.error.code).toBe("UNAUTHENTICATED");
		for (const operation of [
			"sharing.authorize",
			"sharing.permissions",
			"sharing.describeAccess",
			"sharing.listAccessible",
			"sharing.auditHistory",
			"sharing.execute",
			"sharing.explain",
			"sharing.executeIfUnchanged",
		]) {
			expect((await w.alice.request(`/rolebook/v1/${operation}`)).status).toBe(404);
			expect(
				(await w.alice.request(`/rolebook/v1/${operation}`, { method: "PUT", rawBody: "{}" }))
					.status,
			).toBe(404);
		}
		expect((await w.alice.request("/rolebook/scope", { method: "POST", body: {} })).status).toBe(
			404,
		);
	});

	test("a session without an active organization gets 401 on operations and no_active_organization on scope", async () => {
		const w = await world();
		await setActive(w.bob, null);
		const refused = await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" });
		expect(refused.status).toBe(401);
		const scope = await w.bob.json("/rolebook/scope");
		expect(scope.status).toBe(200);
		expect(scope.body).toEqual({ status: "no_active_organization" });
	});

	test("stale expected-scope headers are refused with 401 before any Sharing effect", async () => {
		// The PostgreSQL suite proves zero executor calls with a spy; here the kit owns its worker
		// executor, so the proof is the absence of any effect on the shared file.
		const w = await world();
		const counts = () =>
			w.database
				.query(
					"SELECT (SELECT count(*) FROM project_rolebook_member) AS members, (SELECT count(*) FROM project_rolebook_audit) AS audit, (SELECT count(*) FROM project_rolebook_idempotency) AS keys",
				)
				.get();
		const before = counts();
		for (const headers of [
			{ "x-rolebook-tenant": "another-org" },
			{ "x-rolebook-actor": "another-user" },
			{ "x-rolebook-actor": w.aliceUser.id, "x-rolebook-tenant": "" },
		]) {
			const refused = await w.alice.sharing(
				"sharing.execute",
				{
					command: {
						kind: "grantRole",
						resource: PROJECT,
						subject: { type: "user", id: w.bobUser.id },
						role: "editor",
						idempotencyKey: "stale-header",
					},
				},
				headers,
			);
			expect(refused.status).toBe(401);
			expect(refused.body).toEqual({
				error: { code: "UNAUTHENTICATED", message: "Session scope changed" },
			});
		}
		expect(counts()).toEqual(before);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		const matching = await w.alice.sharing(
			"sharing.authorize",
			{ resource: PROJECT, action: "read" },
			{ "x-rolebook-actor": w.aliceUser.id, "x-rolebook-tenant": w.acme.id },
		);
		expect(matching.status).toBe(200);
	});

	test("the body cannot select another tenant or actor", async () => {
		const w = await world();
		const other = new Agent(w.auth.handler);
		await signUp(other, "Eve", "eve@example.test");
		const evil = await createOrganization(other, "Evil", "evil");
		// Eve names Acme and Alice in the body; the session decides.
		const spoof = await other.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
			tenantId: w.acme.id,
			actor: { type: "user", id: w.aliceUser.id },
		});
		// Unknown body keys are not operation inputs: the decoder copies only the declared keys.
		expect(spoof.status).toBe(200);
		expect(spoof.body).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		const plain = await other.sharing("sharing.authorize", { resource: PROJECT, action: "read" });
		expect(plain.body).toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		expect(evil.id).not.toBe(w.acme.id);
		// A command naming Acme's project from Eve's organization is hidden the same way.
		const command = await other.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "editor",
				idempotencyKey: "eve-grant",
			},
			tenantId: w.acme.id,
		});
		expect(command.body).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("organization switch, leaving and session revocation take effect on the next request", async () => {
		const w = await world();
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-viewer",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		// Bob switches to his own organization: Acme's project is invisible there.
		const bobOrg = await createOrganization(w.bob, "Bobco", "bobco");
		expect((await w.bob.json("/rolebook/scope")).body.scope.tenant).toBe(bobOrg.id);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: false });
		await setActive(w.bob, w.acme.id);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		// Bob leaves Acme while its id is still his active organization: no longer eligible.
		const left = await w.bob.json("/organization/leave", { body: { organizationId: w.acme.id } });
		expect(left.status).toBe(200);
		// Better Auth clears the active organization on leave: 401 and no_active_organization.
		const afterLeave = await w.bob.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(afterLeave.status).toBe(401);
		expect((await w.bob.json("/rolebook/scope")).body).toEqual({
			status: "no_active_organization",
		});
		// Alice's session is revoked: the next request is unauthenticated.
		const session = (await w.alice.json("/get-session")).body;
		await w.alice.json("/revoke-session", { body: { token: session.session.token } });
		const revoked = await w.alice.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(revoked.status).toBe(401);
	});

	test("a warm cookie-cache cookie from before an organization switch follows the stored session, never its cached tenant", async () => {
		const w = await world({ session: { cookieCache: { enabled: true, maxAge: 300 } } });
		const grant = (role: string, subject: { readonly id: string }, idempotencyKey: string) => ({
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: subject.id },
				role,
				idempotencyKey,
			},
		});
		// Carol, an Acme member, is the user none of Bob's changes may affect.
		const carol = new Agent(w.auth.handler);
		const carolUser = await signUp(carol, "Carol", "carol@example.test");
		await inviteAndAccept(w.alice, carol, w.acme.id, "carol@example.test");
		await setActive(carol, w.acme.id);
		await setActive(w.alice, w.acme.id);
		for (const [role, user] of [
			["manager", w.bobUser],
			["viewer", carolUser],
		] as const)
			expect(
				(await w.alice.sharing("sharing.execute", grant(role, user, `acme-${role}`))).body,
			).toMatchObject({ ok: true });
		// Beta has a project with the same id, which Bob may only read.
		const beta = await createOrganization(w.alice, "Beta", "beta");
		await inviteAndAccept(w.alice, w.bob, beta.id, "bob@example.test");
		w.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
			beta.id,
			PROJECT.id,
		]);
		const owner = { type: "user", id: w.aliceUser.id };
		await w.kit.adapters.project.initializeResource({
			tenantId: beta.id,
			resourceId: PROJECT.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		await setActive(w.alice, beta.id);
		expect(
			(await w.alice.sharing("sharing.execute", grant("viewer", w.bobUser, "beta-viewer"))).body,
		).toMatchObject({ ok: true });

		// Every read below sends a saved string through a new agent, so no response cookie refreshes it.
		const replaying = (cookie: string) => {
			const agent = new Agent(w.auth.handler);
			for (const pair of cookie.split("; ")) {
				const index = pair.indexOf("=");
				agent.cookies.set(pair.slice(0, index), pair.slice(index + 1));
			}
			expect(agent.cookieHeader()).toBe(cookie);
			return agent;
		};
		const cachedTenant = async (cookie: string) => {
			const cache = await getCookieCache(new Headers({ cookie }), {
				secret: SECRET,
				isSecure: false,
			});
			return (cache?.session as { activeOrganizationId?: string } | undefined)
				?.activeOrganizationId;
		};
		// What Better Auth itself answers from the still-valid cache: the control that it is warm.
		const cachedRead = async (cookie: string) => {
			const session = await w.auth.api.getSession({ headers: new Headers({ cookie }) });
			return (session?.session as { activeOrganizationId?: string } | undefined)
				?.activeOrganizationId;
		};
		const access = async (cookie: string) => {
			const scope = await getRolebook(w.auth).forRequest(new Headers({ cookie }));
			const http = async (action: string) => {
				const answer = await replaying(cookie).sharing("sharing.authorize", {
					resource: PROJECT,
					action,
				});
				expect(answer.status).toBe(200);
				return answer.body.allowed as boolean;
			};
			const named = (await replaying(cookie).json("/rolebook/scope")).body.scope;
			expect([scope.actor, scope.tenant]).toEqual([named.actor, named.tenant]);
			const allowed = [await scope.can(PROJECT, "read"), await scope.can(PROJECT, "update")];
			expect([await http("read"), await http("update")]).toEqual(allowed);
			return { actor: scope.actor, tenant: scope.tenant, read: allowed[0], update: allowed[1] };
		};
		const signedOut = async (cookie: string) => {
			expect(
				await rejection(getRolebook(w.auth).forRequest(new Headers({ cookie }))),
			).toBeInstanceOf(RolebookUnauthenticatedError);
			const operation = { resource: PROJECT, action: "read" };
			expect((await replaying(cookie).sharing("sharing.authorize", operation)).status).toBe(401);
			expect((await replaying(cookie).json("/rolebook/scope")).status).toBe(401);
		};
		const bob = w.bobUser.id;
		const inAcme = { actor: bob, tenant: w.acme.id, read: true, update: true };
		const inBeta = { actor: bob, tenant: beta.id, read: true, update: false };
		const carolCookie = carol.cookieHeader();
		const carolAccess = { actor: carolUser.id, tenant: w.acme.id, read: true, update: false };

		// Bob's cookies before and after he switches, each caching the organization of its time.
		await setActive(w.bob, w.acme.id);
		const before = w.bob.cookieHeader();
		expect(await cachedTenant(before)).toBe(w.acme.id);
		expect(await access(before)).toEqual(inAcme);
		await setActive(w.bob, beta.id);
		const after = w.bob.cookieHeader();
		expect(await cachedTenant(after)).toBe(beta.id);
		expect(after).not.toBe(before);

		// Better Auth's cached read still names Acme; Rolebook answers with Beta and Beta's grants.
		expect(await cachedRead(before)).toBe(w.acme.id);
		expect(await access(before)).toEqual(inBeta);
		expect(await access(after)).toEqual(inBeta);

		// A page still showing Acme is refused before a write; naming Beta, a viewer cannot grant.
		const stored = () =>
			w.database
				.query(
					"SELECT (SELECT count(*) FROM project_rolebook_member) AS members, (SELECT count(*) FROM project_rolebook_audit) AS audit, (SELECT count(*) FROM project_rolebook_idempotency) AS keys",
				)
				.get();
		const untouched = stored();
		for (const cookie of [before, after]) {
			const stale = await replaying(cookie).sharing(
				"sharing.execute",
				grant("editor", carolUser, "stale-scope"),
				{ "x-rolebook-actor": bob, "x-rolebook-tenant": w.acme.id },
			);
			expect([stale.status, stale.body]).toEqual([
				401,
				{ error: { code: "UNAUTHENTICATED", message: "Session scope changed" } },
			]);
			expect(stored()).toEqual(untouched);
		}
		const members = () =>
			w.database.query("SELECT * FROM project_rolebook_member ORDER BY 1, 2, 3, 4").all();
		const membersBefore = members();
		const current = await replaying(before).sharing(
			"sharing.execute",
			grant("editor", carolUser, "current-scope"),
			{ "x-rolebook-actor": bob, "x-rolebook-tenant": beta.id },
		);
		expect(current.body).toMatchObject({ ok: false });
		expect(members()).toEqual(membersBefore);
		expect(await access(carolCookie)).toEqual(carolAccess);

		// Removed from Beta: the old cookie does not fall back to the Acme membership it caches.
		const removed = await w.alice.json("/organization/remove-member", {
			body: { memberIdOrEmail: "bob@example.test", organizationId: beta.id },
		});
		expect(removed.status).toBe(200);
		expect(await cachedRead(before)).toBe(w.acme.id);
		for (const cookie of [before, after])
			expect(await access(cookie)).toEqual({ ...inBeta, read: false });

		// A second session of Bob's, back in Acme, is revoked while its cookie is still warm.
		const device = new Agent(w.auth.handler);
		const signIn = { email: "bob@example.test", password: "correct-horse-battery-staple" };
		expect((await device.json("/sign-in/email", { body: signIn })).status).toBe(200);
		await setActive(device, w.acme.id);
		const second = device.cookieHeader();
		expect(await access(second)).toEqual(inAcme);
		const { token } = (await device.json("/get-session")).body.session;
		expect((await w.bob.json("/revoke-session", { body: { token } })).status).toBe(200);
		expect(await cachedRead(second)).toBe(w.acme.id);
		await signedOut(second);

		// Signing out over HTTP ends the first session for both of its saved cookies.
		expect((await w.bob.json("/sign-out", { body: {} })).status).toBe(200);
		expect(await cachedRead(before)).toBe(w.acme.id);
		expect(await cachedRead(after)).toBe(beta.id);
		for (const cookie of [before, after]) await signedOut(cookie);
		expect(await access(carolCookie)).toEqual(carolAccess);
	});

	test("a member removed while the session still names the organization loses access at once", async () => {
		const w = await world();
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-before-removal",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		// Removal outside the organization plugin leaves Bob's session pointing at Acme.
		w.database.run("DELETE FROM member WHERE userId = ? AND organizationId = ?", [
			w.bobUser.id,
			w.acme.id,
		]);
		expect((await w.bob.json("/rolebook/scope")).body.scope.tenant).toBe(w.acme.id);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("ROLEBOOK-102: a member removed and re-added does not get their old resource access back", async () => {
		const w = await world();
		const bob = { type: "user", id: w.bobUser.id };
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: bob,
				role: "viewer",
				idempotencyKey: "grant-before-remove",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		const removed = await w.alice.json("/organization/remove-member", {
			body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
		});
		expect(removed.status).toBe(200);
		// The membership row is gone, through Sharing: audited as an ordinary revocation.
		const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
		expect(JSON.stringify(described.body)).not.toContain(w.bobUser.id);
		const audit = await w.alice.sharing("sharing.auditHistory", { resource: PROJECT, limit: 10 });
		expect(JSON.stringify(audit.body)).toContain("member.revoked");
		// Re-added to the organization, Bob is an ordinary member again, not a viewer of p1.
		await inviteAndAccept(w.alice, w.bob, w.acme.id, "bob@example.test");
		await setActive(w.bob, w.acme.id);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		// A later grant and removal revoke again: the cleanup never replays an earlier one.
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: bob,
				role: "viewer",
				idempotencyKey: "grant-after-readd",
			},
		});
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		const left = await w.bob.json("/organization/leave", { body: { organizationId: w.acme.id } });
		expect(left.status).toBe(200);
		await inviteAndAccept(w.alice, w.bob, w.acme.id, "bob@example.test");
		await setActive(w.bob, w.acme.id);
		expect(
			(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("ROLEBOOK-102: removeMemberAccess counts owned resources, and memberRemoval: retain keeps the rows", async () => {
		const w = await world();
		// Alice owns p1: her ownership is counted and never revoked.
		expect(
			await removeMemberAccess(w.kit, { organizationId: w.acme.id, userId: w.aliceUser.id }),
		).toEqual({ revoked: 0, owned: 1, refused: {} });
		// Malformed events are refused before any read.
		expect(
			await rejection(removeMemberAccess(w.kit, { organizationId: "", userId: w.bobUser.id })),
		).toBeInstanceOf(Error);
		expect(() => rolebook(w.kit, { memberRemoval: "drop" as never })).toThrow(TypeError);

		expect(rolebook(w.kit, { memberRemoval: "retain" }).hooks.after).toEqual([]);
		expect(rolebook(w.kit).hooks.after).toHaveLength(1);
	});

	test("ROLEBOOK-102: removeMemberAccess guards rejoined members and concurrent revisions, continues past failing types, and hook reports refusals", async () => {
		const reports: unknown[] = [];
		const { database, filename } = fileDatabase();
		const kit = await createBetterAuthSharing(
			sqliteKitOptions(database, { onInternalError: (error) => reports.push(error) }),
		);
		onCleanup(() => kit.close());
		const auth = createAuth(kit, database);
		await migrateSqlite({ database, filename, kit, auth });
		const alice = new Agent(auth.handler);
		const bob = new Agent(auth.handler);
		const aliceUser = await signUp(alice, "Alice", "alice@example.test");
		const bobUser = await signUp(bob, "Bob", "bob@example.test");
		const acme = await createOrganization(alice, "Acme", "acme");
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
		await setActive(bob, acme.id);
		database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, ?)", [
			acme.id,
			PROJECT.id,
			"1",
		]);
		await kit.adapters.project.initializeResource({
			tenantId: acme.id,
			resourceId: PROJECT.id,
			owner: { type: "user", id: aliceUser.id },
			actor: { type: "user", id: aliceUser.id },
			occurredAt: new Date(),
		});
		await alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-bob-rejoin-guard",
			},
		});
		// A copied/unregistered kit must be refused rather than skipping the membership guard.
		const foreignError = await rejection(
			removeMemberAccess({ ...kit } as never, { organizationId: acme.id, userId: bobUser.id }),
		);
		expect(foreignError).toBeInstanceOf(RolebookConfigurationError);
		expect((foreignError as RolebookConfigurationError).code).toBe("FOREIGN_KIT");

		// Delayed cleanup while Bob is currently an organization member must NOT revoke Bob's access.
		expect(await removeMemberAccess(kit, { organizationId: acme.id, userId: bobUser.id })).toEqual({
			revoked: 0,
			owned: 0,
			refused: { MEMBER_ACTIVE: 1 },
		});
		expect(
			(await bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });

		// Even when Bob's directory lookup fails closed (e.g. duplicate member row making
		// resolvePrincipal().eligible === false), an existing member row still blocks revocation.
		database.run(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
			["dup-member-row", acme.id, bobUser.id, "member", Date.now()],
		);
		expect(await removeMemberAccess(kit, { organizationId: acme.id, userId: bobUser.id })).toEqual({
			revoked: 0,
			owned: 0,
			refused: { MEMBER_ACTIVE: 1 },
		});
		database.run("DELETE FROM member WHERE id = ?", ["dup-member-row"]);

		// A rejoin that commits AFTER the initial absence check and BEFORE `applyMutation` commits
		// must still be caught inside the mutation transaction so Bob's grant survives.
		database.run("DELETE FROM member WHERE organizationId = ? AND userId = ?", [
			acme.id,
			bobUser.id,
		]);
		let rejoinedDuringExecute = false;
		observeIdentityReads(() => {
			if (!rejoinedDuringExecute) {
				rejoinedDuringExecute = true;
				database.run(
					"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
					["rejoin-after-precheck", acme.id, bobUser.id, "member", Date.now()],
				);
			}
		});
		try {
			expect(
				await removeMemberAccess(kit, { organizationId: acme.id, userId: bobUser.id }),
			).toEqual({
				revoked: 0,
				owned: 0,
				refused: { MEMBER_ACTIVE: 1 },
			});
		} finally {
			observeIdentityReads(undefined);
		}
		expect(rejoinedDuringExecute).toBe(true);
		expect(
			(await bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });

		// A concurrent sharing-revision change between snapshot read and revokeMember is refused
		// with SHARING_REVISION_CHANGED (stale expectedSharingRevision).
		database.run("DELETE FROM member WHERE organizationId = ? AND userId = ?", [
			acme.id,
			bobUser.id,
		]);
		let bumped = false;
		observeIdentityReads(() => {
			if (!bumped) {
				bumped = true;
				database.run(
					"UPDATE project SET rolebook_sharing_revision = rolebook_sharing_revision + 1 WHERE workspace_id = ? AND id = ?",
					[acme.id, PROJECT.id],
				);
			}
		});
		try {
			expect(
				await removeMemberAccess(kit, { organizationId: acme.id, userId: bobUser.id }),
			).toEqual({
				revoked: 0,
				owned: 0,
				refused: { SHARING_REVISION_CHANGED: 1 },
			});
		} finally {
			observeIdentityReads(undefined);
		}

		// Same-type partial readAccessBatch failure on a real bound kit: add a second project `p2`,
		// grant Bob viewer on `p2`, then corrupt `p1`'s sharing revision so readAccessBatch fails for
		// `p1` while `p2` is still recovered and revoked via per-resource fallback.
		const PROJECT_2 = { type: "project", id: "p2" } as const;
		database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, ?)", [
			acme.id,
			PROJECT_2.id,
			"1",
		]);
		await kit.adapters.project.initializeResource({
			tenantId: acme.id,
			resourceId: PROJECT_2.id,
			owner: { type: "user", id: aliceUser.id },
			actor: { type: "user", id: aliceUser.id },
			occurredAt: new Date(),
		});
		// Re-add Bob briefly to grant viewer on p2, then remove Bob via SQL again.
		database.run(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
			["temp-bob-member", acme.id, bobUser.id, "member", Date.now()],
		);
		await alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT_2,
				subject: { type: "user", id: bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-bob-p2-partial-batch",
			},
		});
		database.run("DELETE FROM member WHERE organizationId = ? AND userId = ?", [
			acme.id,
			bobUser.id,
		]);
		// Make selecting `version` fail only for `p1` (leaving `p2` healthy) so `readAccessBatch`
		// throws on the [p1, p2] page and per-resource fallback still recovers and revokes `p2`.
		database.run("ALTER TABLE project DROP COLUMN version");
		database.run(
			"ALTER TABLE project ADD COLUMN version GENERATED ALWAYS AS (CASE WHEN id = 'p1' THEN json('bad') ELSE '1' END) VIRTUAL",
		);
		let thrown: (Error & { readonly result?: unknown; readonly cause?: unknown }) | undefined;
		try {
			await removeMemberAccess(kit, {
				organizationId: acme.id,
				userId: bobUser.id,
			});
		} catch (error) {
			thrown = error as Error & { readonly result?: unknown; readonly cause?: unknown };
		} finally {
			database.run("ALTER TABLE project DROP COLUMN version");
			database.run("ALTER TABLE project ADD COLUMN version TEXT NOT NULL DEFAULT '1'");
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown?.cause).toBeInstanceOf(Error);
		expect(thrown?.result).toEqual({ revoked: 1, owned: 0, refused: {} });

		// Re-add Bob, grant Bob viewer on p1, then make Alice leave so p1's owner is no longer eligible:
		// removing Bob now gets a Sharing refusal, which the hook reports via onInternalError without
		// altering Better Auth's 200 response.
		const charlie = new Agent(auth.handler);
		await signUp(charlie, "Charlie", "charlie@example.test");
		await inviteAndAccept(alice, charlie, acme.id, "charlie@example.test", "owner");
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
		await setActive(bob, acme.id);
		await setActive(charlie, acme.id);
		await alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-bob-for-refusal-report",
			},
		});
		// Remove Alice (owner of p1) directly so p1 revocations run as an ineligible owner and are refused.
		database.run("DELETE FROM member WHERE organizationId = ? AND userId = ?", [
			acme.id,
			aliceUser.id,
		]);
		reports.length = 0;
		const removed = await charlie.json("/organization/remove-member", {
			body: { organizationId: acme.id, memberIdOrEmail: "bob@example.test" },
		});
		expect(removed.status).toBe(200);
		expect(reports).toHaveLength(1);
		expect(reports[0]).toBeInstanceOf(Error);
		expect((reports[0] as Error).message).toContain("refused revocations");
	});

	test("a failing session lookup is reported once and answered 500 INTERNAL, after the cheap refusals", async () => {
		const reports: unknown[] = [];
		const { database, filename } = fileDatabase();
		const kit = await createBetterAuthSharing(
			sqliteKitOptions(database, {
				onInternalError: async (error) => {
					reports.push(error);
					throw new Error("report unavailable");
				},
			}),
		);
		onCleanup(() => kit.close());
		// Better Auth's store errors surface as "no session"; what can still throw is the
		// authoritative lookup itself. This hook makes exactly that throw on Rolebook routes.
		const fault = new Error("session lookup failed");
		let failing = false;
		const sessionFault = {
			id: "test-session-fault",
			hooks: {
				before: [
					{
						matcher: (ctx: { readonly path?: string }) =>
							failing && typeof ctx.path === "string" && ctx.path.startsWith("/rolebook/"),
						handler: createAuthMiddleware(async (ctx) => {
							Object.defineProperty(ctx.context, "session", {
								configurable: true,
								get: () => null,
								set: () => {
									throw fault;
								},
							});
						}),
					},
				],
			},
		};
		const auth = createAuth(kit, database, {
			plugins: [organization(), rolebook(kit), sessionFault],
		});
		await migrateSqlite({ database, filename, kit, auth });
		const alice = new Agent(auth.handler);
		await signUp(alice, "Alice", "alice@example.test");
		await createOrganization(alice, "Acme", "acme");
		const authorize = () =>
			alice.sharing("sharing.authorize", { resource: PROJECT, action: "read" });
		const execute = () =>
			alice.sharing("sharing.execute", {
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: "someone" },
					role: "viewer",
					idempotencyKey: "session-down",
				},
			});
		expect((await authorize()).status).toBe(200);
		failing = true;
		// CSRF and content type are still refused first, without a session read or a report.
		const crossSite = await alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			body: { resource: PROJECT, action: "read" },
			origin: "https://evil.test",
		});
		expect(crossSite.status).toBe(403);
		const wrongType = await alice.json("/rolebook/v1/sharing.authorize", {
			method: "POST",
			rawBody: JSON.stringify({ resource: PROJECT, action: "read" }),
			headers: { "content-type": "text/plain" },
		});
		expect(wrongType.status).toBe(415);
		expect(reports).toEqual([]);
		for (const failed of [await authorize(), await execute()]) {
			expect(failed.status).toBe(500);
			expect(failed.body).toEqual({ error: { code: "INTERNAL", message: "Internal error" } });
			expect(failed.response.headers.get("cache-control")).toBe("no-store");
			expect(failed.response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(failed.response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		}
		// Each failure reported exactly once, with the lookup's own error, as `/rolebook/scope` does.
		expect(reports).toEqual([fault, fault]);
		expect((await alice.json("/rolebook/scope")).status).toBe(500);
		expect(reports).toEqual([fault, fault, fault]);
		// After close the session is still read first: a failing lookup stays 500, not the 503.
		await kit.close();
		const closed = await authorize();
		expect(closed.status).toBe(500);
		expect(closed.body.error.code).toBe("INTERNAL");
		expect(reports).toEqual([fault, fault, fault, fault]);
		// With the lookup working again, the closed kit gets its exact admission refusal.
		failing = false;
		const refused = await authorize();
		expect(refused.status).toBe(503);
		expect(refused.body.error.code).toBe("SHARING_SCHEMA_UNAVAILABLE");
		expect(reports).toHaveLength(5);
		expect((reports[4] as Error).message).toBe(
			"Rolebook kit is closed; Sharing operations are refused",
		);
		// No Sharing effect was attempted while the lookup failed.
		expect(database.query("SELECT count(*) AS n FROM project_rolebook_idempotency").get()).toEqual({
			n: 0,
		});
	});

	test("Better Auth response headers (session refresh cookies) reach the client with Rolebook's headers", async () => {
		const { database, kit, auth } = await sqliteSetup({}, { session: { updateAge: 0 } });
		await (await auth.$context).runMigrations();
		database.exec(PROJECT_TABLE_SQLITE);
		await kit.migrations.apply();
		const alice = new Agent(auth.handler);
		await signUp(alice, "Alice", "alice@example.test");
		await createOrganization(alice, "Acme", "acme");
		const response = await alice.request("/rolebook/v1/sharing.authorize", {
			method: "POST",
			body: { resource: PROJECT, action: "read" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(response.headers.getSetCookie().some((line) => line.includes("session_token"))).toBe(
			true,
		);
	});
});

describe("scope endpoint", () => {
	test("answers ready with the session's actor, organization and policy, no-store", async () => {
		const w = await world();
		const scope = await w.alice.json("/rolebook/scope");
		expect(scope.status).toBe(200);
		expect(scope.body).toEqual({
			status: "ready",
			scope: { actor: w.aliceUser.id, tenant: w.acme.id, policy: "static:4.0.0" },
		});
		expect(scope.response.headers.get("cache-control")).toBe("no-store");
		expect(scope.response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(scope.response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		const stale = await w.alice.json("/rolebook/scope", {
			headers: { "x-rolebook-tenant": "stale", "x-rolebook-actor": "stale" },
		});
		expect(stale.status).toBe(200);
		expect(stale.body.scope.tenant).toBe(w.acme.id);
		const anonymous = new Agent(w.auth.handler);
		const unauthenticated = await anonymous.json("/rolebook/scope");
		expect(unauthenticated.status).toBe(401);
		expect(unauthenticated.body).toEqual({
			error: { code: "UNAUTHENTICATED", message: "No authenticated session" },
		});
	});
});

describe("getRolebook(auth).forRequest", () => {
	test("binds the authoritative session's actor and organization", async () => {
		const w = await world();
		const headers = new Headers({ cookie: w.bob.cookieHeader() });
		const scope = await getRolebook(w.auth).forRequest(headers);
		expect(scope.actor).toBe(w.bobUser.id);
		expect(scope.tenant).toBe(w.acme.id);
		expect(await scope.can(PROJECT, "read")).toBe(false);
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "viewer",
				idempotencyKey: "helper-grant",
			},
		});
		expect(await scope.can(PROJECT, "read")).toBe(true);
		expect(await rejection(getRolebook(w.auth).forRequest(new Headers()))).toBeInstanceOf(
			RolebookUnauthenticatedError,
		);
		expect(ORIGIN).toBe("http://app.test");
	});

	test("a customSession projection chooses neither the actor nor the organization", async () => {
		const { database, filename } = fileDatabase();
		const kit = await createBetterAuthSharing(sqliteKitOptions(database));
		onCleanup(() => kit.close());
		let projected: { readonly user: string; readonly organization: string } | undefined;
		const auth = createAuth(kit, database, {
			plugins: [
				organization(),
				rolebook(kit),
				customSession(async ({ user, session }) => ({
					user: projected ? { ...user, id: projected.user } : user,
					session: projected
						? { ...session, activeOrganizationId: projected.organization }
						: session,
				})),
			],
		});
		await migrateSqlite({ database, filename, kit, auth });
		const alice = new Agent(auth.handler);
		const bob = new Agent(auth.handler);
		const aliceUser = await signUp(alice, "Alice", "alice@example.test");
		const bobUser = await signUp(bob, "Bob", "bob@example.test");
		const acme = await createOrganization(alice, "Acme", "acme");
		const other = await createOrganization(alice, "Other", "other");
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
		await setActive(bob, acme.id);
		// The projection answers Alice in an organization Bob does not belong to.
		projected = { user: aliceUser.id, organization: other.id };
		const scope = await getRolebook(auth).forRequest(new Headers({ cookie: bob.cookieHeader() }));
		expect(scope.actor).toBe(bobUser.id);
		expect(scope.tenant).toBe(acme.id);
		// The helper's endpoint is server-only: it is not reachable over HTTP.
		expect((await bob.json("/rolebook/session")).status).toBe(404);
	});

	test("a session whose joined user is not the user its row names is unauthenticated", async () => {
		const w = await world();
		const headers = new Headers({ cookie: w.bob.cookieHeader() });
		expect((await getRolebook(w.auth).forRequest(headers)).actor).toBe(w.bobUser.id);
		// A native join through another relation than session.userId (Better Auth's
		// `advanced.database.joins`) would answer Bob's session with Alice's user row.
		const internal = (await w.auth.$context).internalAdapter as {
			findSession(token: string): Promise<{ session: unknown; user: { id: string } } | null>;
		};
		const findSession = internal.findSession.bind(internal);
		const alice = (
			await findSession(
				decodeURIComponent(
					(w.alice.cookies.get("better-auth.session_token") ?? "").split(".")[0] ?? "",
				),
			)
		)?.user;
		expect(alice?.id).toBe(w.aliceUser.id);
		internal.findSession = async (token) => {
			const found = await findSession(token);
			return found === null ? null : { ...found, user: alice as { id: string } };
		};
		try {
			expect(await rejection(getRolebook(w.auth).forRequest(headers))).toBeInstanceOf(
				RolebookUnauthenticatedError,
			);
			const refused = await w.bob.sharing("sharing.authorize", {
				resource: PROJECT,
				action: "read",
			});
			expect(refused.status).toBe(401);
		} finally {
			internal.findSession = findSession;
		}
	});
});

describe("member-removal cleanup that cannot identify the removed member", () => {
	const SKIPPED =
		"Member-removal cleanup skipped because the response did not identify a removed member.";
	const REMOVAL_PATHS = new Set(["/organization/remove-member", "/organization/leave"]);

	/**
	 * A plugin listed before rolebook(kit) whose after-hook replaces every successful removal answer
	 * with `{ ok: true }`: Rolebook's after-hook runs later and sees only the replacement.
	 */
	const rewriter = {
		id: "removal-rewriter",
		hooks: {
			after: [
				{
					matcher: (context: { readonly path?: string }) =>
						typeof context.path === "string" && REMOVAL_PATHS.has(context.path),
					handler: createAuthMiddleware(async (ctx) => {
						const returned = (ctx.context as { readonly returned?: unknown }).returned;
						if (!isAPIError(returned)) return ctx.json({ ok: true });
					}),
				},
			],
		},
	};

	type Removal = "/organization/remove-member" | "/organization/leave";
	type Via = "http" | "auth.api";

	async function removalWorld(
		plugins: (kit: Awaited<ReturnType<typeof sqliteSetup>>["kit"]) => readonly unknown[],
	) {
		const reports: unknown[] = [];
		const w = await world({}, plugins, { onInternalError: (error) => void reports.push(error) });
		await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "viewer",
				idempotencyKey: "grant-before-unidentified-removal",
			},
		});
		return { ...w, reports };
	}

	/** Removes Bob (Alice removes him, or Bob leaves) over HTTP or through headers-only auth.api. */
	async function remove(
		w: Awaited<ReturnType<typeof removalWorld>>,
		path: Removal,
		via: Via,
		authenticated = true,
	): Promise<{ readonly status: number; readonly body: unknown }> {
		const agent = path === "/organization/remove-member" ? w.alice : w.bob;
		const body =
			path === "/organization/remove-member"
				? { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id }
				: { organizationId: w.acme.id };
		if (via === "http") {
			const caller = authenticated ? agent : new Agent(w.auth.handler);
			const response = await caller.request(path, { body });
			return { status: response.status, body: await response.json().catch(() => undefined) };
		}
		const api = w.auth.api as unknown as Record<
			"removeMember" | "leaveOrganization",
			(input: { body: unknown; headers: Headers }) => Promise<unknown>
		>;
		const headers = new Headers(authenticated ? { cookie: agent.cookieHeader() } : {});
		try {
			const answer = await api[
				path === "/organization/remove-member" ? "removeMember" : "leaveOrganization"
			]({ body, headers });
			return { status: 200, body: answer };
		} catch (error) {
			if (!isAPIError(error)) throw error;
			return { status: (error as { readonly statusCode: number }).statusCode, body: error };
		}
	}

	async function bobStillGranted(w: Awaited<ReturnType<typeof removalWorld>>): Promise<boolean> {
		const described = await w.alice.sharing("sharing.describeAccess", { resource: PROJECT });
		return JSON.stringify(described.body).includes(w.bobUser.id);
	}

	async function revocationAudited(w: Awaited<ReturnType<typeof removalWorld>>): Promise<boolean> {
		const audit = await w.alice.sharing("sharing.auditHistory", { resource: PROJECT, limit: 10 });
		return JSON.stringify(audit.body).includes("member.revoked");
	}

	const cases: [Removal, Via][] = [
		["/organization/remove-member", "http"],
		["/organization/remove-member", "auth.api"],
		["/organization/leave", "http"],
		["/organization/leave", "auth.api"],
	];

	test.each(cases)(
		"%s over %s: an earlier after-hook that replaces the answer is reported once, and the grants remain",
		async (path, via) => {
			const w = await removalWorld((kit) => [organization(), rewriter, rolebook(kit)]);
			const answer = await remove(w, path, via);
			// Better Auth's answer is the rewriter's, untouched by Rolebook.
			expect(answer).toEqual({ status: 200, body: { ok: true } });
			expect(w.reports).toHaveLength(1);
			expect(w.reports[0]).toBeInstanceOf(Error);
			expect((w.reports[0] as Error).message).toBe(SKIPPED);
			// The documented limit: the removal committed, so Bob has no access, but his stored grant was
			// not revoked and no member.revoked event was written.
			expect(
				(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
			).not.toMatchObject({ allowed: true });
			expect(await bobStillGranted(w)).toBe(true);
			expect(await revocationAudited(w)).toBe(false);
			// removeMemberAccess() with the actual IDs completes the cleanup.
			expect(
				await removeMemberAccess(w.kit, { organizationId: w.acme.id, userId: w.bobUser.id }),
			).toEqual({ revoked: 1, owned: 0, refused: {} });
			expect(await bobStillGranted(w)).toBe(false);
			expect(w.reports).toHaveLength(1);
		},
	);

	test.each(cases)("%s over %s: an ordinary refused removal is not reported", async (path, via) => {
		const w = await removalWorld((kit) => [organization(), rolebook(kit)]);
		const answer = await remove(w, path, via, false);
		expect(answer.status).toBe(401);
		expect(w.reports).toEqual([]);
		expect(await bobStillGranted(w)).toBe(true);
	});

	test.each(cases)(
		"%s over %s: a normal removal cleans up and audits without a report",
		async (path, via) => {
			const w = await removalWorld((kit) => [organization(), rolebook(kit)]);
			expect((await remove(w, path, via)).status).toBe(200);
			expect(await bobStillGranted(w)).toBe(false);
			expect(await revocationAudited(w)).toBe(true);
			expect(w.reports).toEqual([]);
		},
	);

	test.each(["http", "auth.api"] as const)(
		"a GET at each member-removal path beside the genuine handlers starts; over %s it is not matched, so it cleans up nothing and reports nothing",
		async (via) => {
			// Answers a plain body, then one naming Bob as a removed member: either would have made the
			// path-only hook report a skipped cleanup or start one for Bob, who is still a member.
			let answer: unknown = { ok: true };
			const gets = {
				id: "removal-path-get",
				endpoints: {
					removeMemberGet: createAuthEndpoint(
						"/organization/remove-member",
						{ method: "GET" },
						async () => answer,
					),
					leaveGet: createAuthEndpoint(
						"/organization/leave",
						{ method: "GET" },
						async () => answer,
					),
				},
			};
			const w = await removalWorld((kit) => [organization(), gets, rolebook(kit)]);
			const api = w.auth.api as unknown as Record<
				"removeMemberGet" | "leaveGet",
				(input: { headers: Headers }) => Promise<unknown>
			>;
			for (const body of [
				{ ok: true },
				{ member: { organizationId: w.acme.id, userId: w.bobUser.id } },
			]) {
				answer = body;
				for (const [path, key] of [
					["/organization/remove-member", "removeMemberGet"],
					["/organization/leave", "leaveGet"],
				] as const) {
					if (via === "http") {
						const response = await w.alice.request(path, { method: "GET" });
						expect({ path, status: response.status }).toEqual({ path, status: 200 });
						expect(await response.json()).toEqual(body);
					} else
						expect(
							await api[key]({ headers: new Headers({ cookie: w.alice.cookieHeader() }) }),
						).toEqual(body);
				}
			}
			expect(w.reports).toEqual([]);
			expect(await bobStillGranted(w)).toBe(true);
			expect(await revocationAudited(w)).toBe(false);
			// The genuine removal beside them still cleans up, without a report.
			expect((await remove(w, "/organization/remove-member", via)).status).toBe(200);
			expect(await bobStillGranted(w)).toBe(false);
			expect(await revocationAudited(w)).toBe(true);
			expect(w.reports).toEqual([]);
		},
	);

	/** A plugin listed before rolebook(kit) whose after-hook answers every removal with `replace()`. */
	const replacing = (replace: (returned: unknown) => unknown) => ({
		id: "removal-replacer",
		hooks: {
			after: [
				{
					matcher: (context: { readonly path?: string }) =>
						typeof context.path === "string" && REMOVAL_PATHS.has(context.path),
					handler: createAuthMiddleware(async (ctx) =>
						ctx.json(replace((ctx.context as { readonly returned?: unknown }).returned) as never),
					),
				},
			],
		},
	});

	test.each(cases)(
		"%s over %s: a refused removal whose APIError an earlier hook replaced with plain JSON is reported, and nothing was removed",
		async (path, via) => {
			const w = await removalWorld((kit) => [
				organization(),
				replacing(() => ({ ok: true })),
				rolebook(kit),
			]);
			// Unauthenticated: Better Auth refuses the removal, and the replacer hides the refusal.
			await remove(w, path, via, false);
			// The report fires although nothing was removed: it describes the response Rolebook saw,
			// not what Better Auth committed.
			expect(w.reports).toHaveLength(1);
			expect((w.reports[0] as Error).message).toBe(SKIPPED);
			const rows = w.database
				.query('SELECT count(*) AS n FROM member WHERE "userId" = ? AND "organizationId" = ?')
				.get(w.bobUser.id, w.acme.id) as { readonly n: number };
			expect(rows.n).toBe(1);
			expect(await bobStillGranted(w)).toBe(true);
		},
	);

	test("a response whose fields throw when read is reported, never thrown, and the answer is Better Auth's", async () => {
		const thrown = new Error("member accessor failed");
		const hostile = Object.defineProperty({ ok: true }, "member", {
			get() {
				throw thrown;
			},
			enumerable: false,
		});
		const w = await removalWorld((kit) => [
			organization(),
			replacing(() => hostile),
			rolebook(kit),
		]);
		const api = w.auth.api as unknown as {
			removeMember(input: { body: unknown; headers: Headers }): Promise<unknown>;
		};
		const answer = await api.removeMember({
			body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
			headers: new Headers({ cookie: w.alice.cookieHeader() }),
		});
		expect(answer).toBe(hostile);
		expect(w.reports).toEqual([thrown]);
	});

	test("an APIError response is recognized before any of its fields is read", async () => {
		let read = 0;
		const w = await removalWorld((kit) => [
			organization(),
			{
				id: "removal-refuser",
				hooks: {
					after: [
						{
							matcher: (context: { readonly path?: string }) =>
								typeof context.path === "string" && REMOVAL_PATHS.has(context.path),
							handler: createAuthMiddleware(async () => {
								// An APIError thrown by an earlier after-hook lets the later hooks run, with
								// the error as the response they see.
								throw Object.defineProperty(new APIError("FORBIDDEN"), "member", {
									get() {
										read += 1;
										return { organizationId: "o", userId: "u" };
									},
								});
							}),
						},
					],
				},
			},
			rolebook(kit),
		]);
		const answer = await remove(w, "/organization/remove-member", "auth.api");
		expect(answer.status).toBe(403);
		expect(read).toBe(0);
		expect(w.reports).toEqual([]);
	});

	test.each(cases)(
		"%s over %s: a replacement naming a still-active member is refused by the cleanup's fence (MEMBER_ACTIVE), and nothing is revoked",
		async (path, via) => {
			let bobId = "";
			let acmeId = "";
			const w = await removalWorld((kit) => [
				organization(),
				// Forges a removed member: Bob, who is still a member (the removal itself is refused).
				replacing(() => ({ member: { organizationId: acmeId, userId: bobId } })),
				rolebook(kit),
			]);
			bobId = w.bobUser.id;
			acmeId = w.acme.id;
			await remove(w, path, via, false);
			expect(w.reports).toHaveLength(1);
			expect((w.reports[0] as { readonly result?: unknown }).result).toEqual({
				revoked: 0,
				owned: 0,
				refused: { MEMBER_ACTIVE: 1 },
			});
			expect(await bobStillGranted(w)).toBe(true);
			expect(await revocationAudited(w)).toBe(false);
			expect(
				(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
			).toMatchObject({ allowed: true });
		},
	);

	test.each(cases)(
		'%s over %s: memberRemoval: "retain" reports nothing, even with a rewriter',
		async (path, via) => {
			const w = await removalWorld((kit) => [
				organization(),
				rewriter,
				rolebook(kit, { memberRemoval: "retain" }),
			]);
			expect(await remove(w, path, via)).toEqual({ status: 200, body: { ok: true } });
			expect(w.reports).toEqual([]);
			expect(await bobStillGranted(w)).toBe(true);
		},
	);
});
