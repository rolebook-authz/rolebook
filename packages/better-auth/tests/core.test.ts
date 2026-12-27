import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { createRolebookMiddleware } from "@rolebook/core/middleware/hono";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { customSession, organization } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { Hono } from "hono";
import {
	type BetterAuthCoreAuthLike,
	BetterAuthCoreConfigurationError,
	buildBetterAuthBindInput,
	type CreateBetterAuthCoreBindingOptions,
	createBetterAuthCoreBinding,
	parseBetterAuthMemberRoles,
} from "../src/core.js";
import * as root from "../src/index.js";
import {
	AUTH_COMPLETION,
	dispatchesCompletion,
	installedBetterAuth,
	withCompletion,
} from "./auth-completion.js";
import {
	Agent,
	BASE,
	cleanupAll,
	createOrganization,
	inviteAndAccept,
	ORIGIN,
	SECRET,
	setActive,
	signUp,
} from "./harness.js";

afterEach(cleanupAll);

const roleMap = {
	owner: "workspace_admin",
	admin: "workspace_admin",
	member: "workspace_member",
} as const;

function code(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		if (error instanceof BetterAuthCoreConfigurationError) return error.code;
		throw error;
	}
	return undefined;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

describe("parseBetterAuthMemberRoles", () => {
	test("splits on commas without trimming, deduplicating in first-seen order", () => {
		expect(parseBetterAuthMemberRoles("owner")).toEqual(["owner"]);
		expect(parseBetterAuthMemberRoles("member,admin,member")).toEqual(["member", "admin"]);
		expect(Object.isFrozen(parseBetterAuthMemberRoles("owner"))).toBe(true);
		expect(parseBetterAuthMemberRoles("x".repeat(128))).toEqual(["x".repeat(128)]);
		const many = Array.from({ length: 64 }, (_, index) => `r${index}`);
		expect(parseBetterAuthMemberRoles(many.join(","))).toEqual(many);
		expect(parseBetterAuthMemberRoles([...many, ...many].join(","))).toEqual(many);
	});

	test("refuses whitespace around a token, empty tokens and malformed columns", () => {
		for (const role of [
			"member, admin",
			" member",
			"member ",
			"member,\tadmin",
			"member,,admin",
			",member",
			"member,",
			"",
			"own\u0000er",
			"own\ner",
			"own\u007fer",
			"\ud800",
			"x".repeat(129),
			"x".repeat(513),
			Array.from({ length: 65 }, (_, index) => `r${index}`).join(","),
			undefined,
			null,
			7,
			["owner"],
			new String("owner"),
		])
			expect(parseBetterAuthMemberRoles(role)).toBeUndefined();
	});
});

describe("buildBetterAuthBindInput", () => {
	const session = { userId: "u1", activeOrganizationId: "o1" };
	const member = { userId: "u1", organizationId: "o1", role: "member" };

	test("maps scalar and array roles with the default subject, workspace and scope", () => {
		const input = buildBetterAuthBindInput({
			session,
			member: { ...member, role: "member,owner,auditor" },
			roleMap: { member: ["reader", "commenter"], owner: "admin", auditor: ["reader"] },
		});
		const scope = { resource: { type: "workspace", id: "o1" }, appliesTo: "descendants" } as const;
		const subject = { type: "user", id: "u1" };
		expect(input).toEqual({
			subject,
			assignments: [
				{ subject, role: "reader", scope },
				{ subject, role: "commenter", scope },
				{ subject, role: "admin", scope },
			],
		});
		expect(Object.isFrozen(input)).toBe(true);
		expect(Object.isFrozen(input?.assignments)).toBe(true);
		expect(Object.isFrozen(input?.assignments[0])).toBe(true);
	});

	test("honours subjectType, workspaceResourceType, appliesTo and extras", () => {
		const input = buildBetterAuthBindInput({
			session,
			member,
			roleMap: { member: "reader" },
			subjectType: "account",
			workspaceResourceType: "organization",
			appliesTo: "self",
			subjectAttributes: { plan: "pro" },
			principals: [{ type: "team", id: "t1" }],
			extraAssignments: [
				{
					subject: { type: "team", id: "t1" },
					role: "reader",
					scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
				},
			],
			context: { ip: "127.0.0.1" },
		});
		expect(input).toEqual({
			subject: { type: "account", id: "u1", attributes: { plan: "pro" } },
			assignments: [
				{
					subject: { type: "account", id: "u1" },
					role: "reader",
					scope: { resource: { type: "organization", id: "o1" }, appliesTo: "self" },
				},
				{
					subject: { type: "team", id: "t1" },
					role: "reader",
					scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
				},
			],
			principals: [{ type: "team", id: "t1" }],
			context: { ip: "127.0.0.1" },
		});
	});

	test("an unmapped token is ignored by default and refuses the binding under reject", () => {
		const options = { session, member: { ...member, role: "member,guest" }, roleMap };
		expect(buildBetterAuthBindInput(options)?.assignments.map((a) => a.role)).toEqual([
			"workspace_member",
		]);
		expect(
			buildBetterAuthBindInput({ ...options, member: { ...member, role: "guest" } })?.assignments,
		).toEqual([]);
		expect(buildBetterAuthBindInput({ ...options, unknownRole: "reject" })).toBeUndefined();
	});

	test("refuses a session and member that disagree, and malformed identifiers", () => {
		expect(
			buildBetterAuthBindInput({ session, member: { ...member, userId: "u2" }, roleMap }),
		).toBeUndefined();
		expect(
			buildBetterAuthBindInput({ session, member: { ...member, organizationId: "o2" }, roleMap }),
		).toBeUndefined();
		expect(
			buildBetterAuthBindInput({ session, member: { ...member, role: "member, owner" }, roleMap }),
		).toBeUndefined();
		for (const userId of ["", "x".repeat(129), "\udc00", 7])
			expect(
				buildBetterAuthBindInput({
					session: { ...session, userId: userId as string },
					member: { ...member, userId: userId as string },
					roleMap,
				}),
			).toBeUndefined();
		expect(buildBetterAuthBindInput({ session: null as never, member, roleMap })).toBeUndefined();
	});

	test("refuses extras beyond Core's bounds or not arrays", () => {
		const assignment = {
			subject: { type: "user", id: "u1" },
			role: "reader",
			scope: { resource: { type: "project", id: "p" }, appliesTo: "self" as const },
		};
		const base = { session, member, roleMap };
		expect(
			buildBetterAuthBindInput({ ...base, extraAssignments: Array(255).fill(assignment) })
				?.assignments.length,
		).toBe(256);
		expect(
			buildBetterAuthBindInput({ ...base, extraAssignments: Array(256).fill(assignment) }),
		).toBeUndefined();
		expect(
			buildBetterAuthBindInput({
				...base,
				principals: Array.from({ length: 65 }, (_, index) => ({ type: "team", id: `t${index}` })),
			}),
		).toBeUndefined();
		expect(
			buildBetterAuthBindInput({ ...base, principals: { length: 1 } as never }),
		).toBeUndefined();
		expect(buildBetterAuthBindInput({ ...base, extraAssignments: "x" as never })).toBeUndefined();
		const sparse = [assignment, assignment, assignment];
		delete sparse[1];
		expect(
			buildBetterAuthBindInput({ ...base, extraAssignments: sparse as never }),
		).toBeUndefined();
	});

	test("refuses an invalid configuration with INVALID_OPTIONS", () => {
		const base = { session, member, roleMap };
		const refused = (options: object) =>
			code(() => buildBetterAuthBindInput({ ...base, ...options } as never));
		expect(refused({ roleMap: { member: "__proto__" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: ["reader", "constructor"] } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: "prototype" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: "9lives" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: [] } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: 7 } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { "member ": "reader" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { "a,b": "reader" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: JSON.parse('{"__proto__": "reader"}') })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { constructor: "reader" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { [Symbol("member")]: "reader" } })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: new Map() })).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: null })).toBe("INVALID_OPTIONS");
		let reads = 0;
		const accessor = {};
		Object.defineProperty(accessor, "member", {
			enumerable: true,
			get: () => {
				reads += 1;
				return "reader";
			},
		});
		expect(refused({ roleMap: accessor })).toBe("INVALID_OPTIONS");
		expect(reads).toBe(0);
		const hidden = {};
		Object.defineProperty(hidden, "member", { value: "reader", enumerable: false });
		expect(refused({ roleMap: hidden })).toBe("INVALID_OPTIONS");
		const accessorElement: string[] = [];
		Object.defineProperty(accessorElement, 0, { enumerable: true, get: () => "reader" });
		expect(refused({ roleMap: { member: accessorElement } })).toBe("INVALID_OPTIONS");
		expect(
			refused({
				roleMap: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`r${i}`, "x"])),
			}),
		).toBe("INVALID_OPTIONS");
		expect(refused({ roleMap: { member: Array(65).fill("reader") } })).toBe("INVALID_OPTIONS");
		expect(refused({ subjectType: "__proto__" })).toBe("INVALID_OPTIONS");
		expect(refused({ workspaceResourceType: "" })).toBe("INVALID_OPTIONS");
		expect(refused({ appliesTo: "children" })).toBe("INVALID_OPTIONS");
		expect(refused({ unknownRole: "drop" })).toBe("INVALID_OPTIONS");
		expect(code(() => buildBetterAuthBindInput(null as never))).toBe("INVALID_OPTIONS");
		// An explicit null is refused, never defaulted (no silent "descendants" or "ignore").
		for (const key of ["subjectType", "workspaceResourceType", "appliesTo", "unknownRole"])
			expect(refused({ [key]: null })).toBe("INVALID_OPTIONS");
		// A null-prototype map and a repeated mapped role are fine.
		const bare = Object.assign(Object.create(null), { member: ["reader", "reader"] });
		expect(
			buildBetterAuthBindInput({ ...base, roleMap: bare })?.assignments.map((a) => a.role),
		).toEqual(["reader"]);
	});

	test("the root entry re-exports the Core binding", () => {
		expect(root.buildBetterAuthBindInput).toBe(buildBetterAuthBindInput);
		expect(root.createBetterAuthCoreBinding).toBe(createBetterAuthCoreBinding);
		expect(root.parseBetterAuthMemberRoles).toBe(parseBetterAuthMemberRoles);
		expect(root.BetterAuthCoreConfigurationError).toBe(BetterAuthCoreConfigurationError);
		const error = new BetterAuthCoreConfigurationError("INVALID_OPTIONS", "m");
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("BetterAuthCoreConfigurationError");
	});
});

/** A structural Better Auth instance whose options and effective options are separately set. */
function fakeAuth(
	init: {
		readonly options?: unknown;
		readonly effective?: unknown;
		readonly context?: unknown;
		readonly session?: unknown;
		readonly member?: () => Promise<unknown>;
	} = {},
): BetterAuthCoreAuthLike & { calls: string[] } {
	const options = "options" in init ? init.options : stateful();
	const calls: string[] = [];
	return {
		calls,
		options: options as never,
		$context: ("context" in init
			? init.context
			: Promise.resolve({ options: "effective" in init ? init.effective : options })) as never,
		api: {
			getSession: async (input) => {
				calls.push(`getSession:${input.query?.disableCookieCache}`);
				return init.session === undefined
					? { user: { id: "u1" }, session: { userId: "u1", activeOrganizationId: "o1" } }
					: init.session;
			},
			getActiveMember: async () => {
				calls.push("getActiveMember");
				return init.member === undefined
					? { userId: "u1", organizationId: "o1", role: "member" }
					: init.member();
			},
		},
	};
}

function endpoint(path: string) {
	return Object.assign(async () => undefined, { path });
}

function organizationPlugin() {
	return {
		id: "organization",
		endpoints: { getActiveMember: endpoint("/organization/get-active-member") },
	};
}

function stateful(extra: Record<string, unknown> = {}) {
	return { database: {}, plugins: [organizationPlugin()], ...extra };
}

const request = () => new Request(`${BASE}/x`, { headers: { cookie: "a=b" } });

function construct(
	auth: unknown,
	extra: Partial<CreateBetterAuthCoreBindingOptions<string>> = {},
): string | undefined {
	return code(() => createBetterAuthCoreBinding({ auth: auth as never, roleMap, ...extra }));
}

/** The message of the `CUSTOM_SESSION_UNSUPPORTED` refusal of this configuration. */
function refusal(auth: unknown, extra: Parameters<typeof construct>[1] = {}): string {
	try {
		createBetterAuthCoreBinding({ auth: auth as never, roleMap, ...extra });
	} catch (error) {
		expect(error).toBeInstanceOf(BetterAuthCoreConfigurationError);
		expect((error as BetterAuthCoreConfigurationError).code).toBe("CUSTOM_SESSION_UNSUPPORTED");
		return (error as Error).message;
	}
	throw new Error("expected a refusal");
}

describe("createBetterAuthCoreBinding: construction", () => {
	const session = async () => ({ userId: "u1", activeOrganizationId: "o1" });
	const member = async () => ({ userId: "u1", organizationId: "o1", role: "member" });

	test("refuses a missing or option-less auth, and a missing or non-thenable $context", () => {
		expect(construct(undefined)).toBe("INVALID_OPTIONS");
		expect(construct({ api: fakeAuth().api })).toBe("INVALID_OPTIONS");
		expect(construct({ ...fakeAuth(), api: undefined })).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth({ context: undefined }))).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth({ context: { options: stateful() } }))).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth({ context: undefined }), { getMember: member })).toBe(
			"INVALID_OPTIONS",
		);
		expect(construct(fakeAuth({ options: undefined }))).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth({ options: Object.create({ inherited: true }) }))).toBe(
			"INVALID_OPTIONS",
		);
		expect(construct({ ...fakeAuth(), api: { getActiveMember: member } })).toBe("INVALID_OPTIONS");
		expect(construct({ ...fakeAuth(), api: { getSession: session } })).toBe(
			"ORGANIZATION_PLUGIN_REQUIRED",
		);
		expect(code(() => createBetterAuthCoreBinding(undefined as never))).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth(), { resolveSession: "x" as never })).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth(), { getMember: "x" as never })).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth(), { loadExtras: "x" as never })).toBe("INVALID_OPTIONS");
		expect(construct(fakeAuth(), { roleMap: { member: "__proto__" } })).toBe("INVALID_OPTIONS");
	});

	test("an explicit null on a defaulted option is refused, never defaulted", () => {
		for (const key of ["subjectType", "workspaceResourceType", "appliesTo", "unknownRole"]) {
			expect(construct(fakeAuth(), { [key]: null } as never)).toBe("INVALID_OPTIONS");
			expect(
				construct(undefined, { resolveSession: session, getMember: member, [key]: null } as never),
			).toBe("INVALID_OPTIONS");
		}
	});

	test("provenance read from a prototype or a function is refused, not trusted", () => {
		class EndpointsPlugin {
			readonly id = "inherited";
			get endpoints() {
				return { getSession: endpoint("/get-session") };
			}
		}
		class HooksPlugin {
			readonly id = "inherited";
			get hooks() {
				return { before: [{ matcher: () => true }] };
			}
		}
		const withPlugin = (plugin: unknown) =>
			fakeAuth({ options: stateful({ plugins: [organizationPlugin(), plugin] }) });
		// A prototype-inheriting plugin, or a function-valued one, is not a plain plugin object.
		for (const plugin of [
			new EndpointsPlugin(),
			new HooksPlugin(),
			Object.create({ endpoints: { getSession: endpoint("/get-session") } }),
			Object.assign(() => undefined, { id: "fn" }),
		]) {
			const auth = withPlugin(plugin);
			expect(construct(auth)).toBe("INVALID_OPTIONS");
			expect(construct(auth, { resolveSession: session })).toBe("INVALID_OPTIONS");
			expect(auth.calls).toEqual([]);
		}
		// Inherited provenance keys are refused without invoking a getter.
		let read = false;
		Object.defineProperty(Object.prototype, "secondaryStorage", {
			configurable: true,
			get() {
				read = true;
				return {};
			},
		});
		try {
			expect(construct(fakeAuth({ options: stateful({ database: undefined }) }))).toBe(
				"INVALID_OPTIONS",
			);
		} finally {
			delete (Object.prototype as { secondaryStorage?: unknown }).secondaryStorage;
		}
		expect(read).toBe(false);
		const inheritedPath = Object.setPrototypeOf(async () => undefined, { path: "/get-session" });
		expect(construct(withPlugin({ id: "p", endpoints: { mine: inheritedPath } }))).toBe(
			"INVALID_OPTIONS",
		);
		// Prototype-inheriting or non-plain hooks, the instance's or a plugin's, are request hooks.
		const hooked = [
			stateful({ hooks: Object.create({ after: async () => undefined }) }),
			stateful({ hooks: [] }),
			stateful({
				plugins: [
					organizationPlugin(),
					{ id: "h", hooks: Object.create({ before: [{ matcher: () => true }] }) },
				],
			}),
			stateful({ plugins: [organizationPlugin(), { id: "h", hooks: () => undefined }] }),
		];
		for (const options of hooked) {
			const auth = fakeAuth({ options });
			expect(construct(auth)).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(construct(auth, { getMember: member })).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(auth.calls).toEqual([]);
		}
		// Function-valued endpoints are inspected: Better Auth spreads their own keys.
		const fnEndpoints = (endpoints: object) => withPlugin({ id: "fn", endpoints });
		expect(
			construct(fnEndpoints(Object.assign(() => undefined, { getSession: endpoint("/x") }))),
		).toBe("CUSTOM_SESSION_UNSUPPORTED");
		expect(
			construct(fnEndpoints(Object.assign(() => undefined, { other: endpoint("/get-session") }))),
		).toBe("CUSTOM_SESSION_UNSUPPORTED");
		expect(
			construct(fnEndpoints(Object.assign(() => undefined, { getActiveMember: endpoint("/y") }))),
		).toBe("CUSTOM_SESSION_UNSUPPORTED");
		// Non-enumerable own reserved endpoint names are refused too.
		for (const name of ["getSession", "getActiveMember"]) {
			const hidden = {};
			Object.defineProperty(hidden, name, { enumerable: false, value: endpoint("/z") });
			const auth = fnEndpoints(hidden);
			expect(construct(auth)).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(auth.calls).toEqual([]);
		}
	});

	test("with both resolveSession and getMember, auth is not consulted", async () => {
		expect(construct(undefined, { resolveSession: session, getMember: member })).toBeUndefined();
		expect(
			construct(fakeAuth({ context: undefined, options: undefined }), {
				resolveSession: session,
				getMember: member,
			}),
		).toBeUndefined();
		const getBinding = createBetterAuthCoreBinding({
			roleMap,
			resolveSession: session,
			getMember: member,
		});
		expect((await getBinding(request()))?.assignments.map((a) => a.role)).toEqual([
			"workspace_member",
		]);
	});

	test("stateless sessions are refused; secondary storage alone is a server-side store", () => {
		expect(construct(fakeAuth({ options: stateful({ database: null }) }))).toBe(
			"STATELESS_SESSIONS_UNSUPPORTED",
		);
		expect(construct(fakeAuth({ options: stateful({ database: undefined }) }))).toBe(
			"STATELESS_SESSIONS_UNSUPPORTED",
		);
		expect(
			construct(fakeAuth({ options: stateful({ database: undefined, secondaryStorage: {} }) })),
		).toBeUndefined();
		// A trusted session read needs no store.
		expect(
			construct(fakeAuth({ options: stateful({ database: null }) }), { resolveSession: session }),
		).toBeUndefined();
	});

	test("a plugin that replaces getSession is refused unless resolveSession is supplied", () => {
		const replacing = [
			{ id: "custom-session" },
			{ id: "mine", endpoints: { getSession: endpoint("/elsewhere") } },
			{ id: "mine", endpoints: { readSession: endpoint("/get-session") } },
		];
		for (const plugin of replacing) {
			const auth = fakeAuth({ options: stateful({ plugins: [organizationPlugin(), plugin] }) });
			expect(construct(auth)).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(construct(auth, { resolveSession: session })).toBeUndefined();
		}
	});

	test("request hooks are refused for either default read", () => {
		const hooked = [
			stateful({ hooks: { before: async () => undefined } }),
			stateful({ hooks: { after: async () => undefined } }),
			stateful({ hooks: "on" }),
			stateful({
				plugins: [organizationPlugin(), { id: "h", hooks: { before: [{ matcher: () => true }] } }],
			}),
			stateful({
				plugins: [organizationPlugin(), { id: "h", hooks: { after: [{ matcher: () => true }] } }],
			}),
			stateful({ plugins: [organizationPlugin(), { id: "h", hooks: { after: "x" } }] }),
			stateful({ plugins: [organizationPlugin(), { id: "h", hooks: 1 }] }),
		];
		for (const options of hooked) {
			expect(construct(fakeAuth({ options }))).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(construct(fakeAuth({ options }), { resolveSession: session })).toBe(
				"CUSTOM_SESSION_UNSUPPORTED",
			);
			expect(construct(fakeAuth({ options }), { getMember: member })).toBe(
				"CUSTOM_SESSION_UNSUPPORTED",
			);
			expect(
				construct(fakeAuth({ options }), { resolveSession: session, getMember: member }),
			).toBeUndefined();
		}
		// Empty hook lists and empty instance hooks are no hooks.
		expect(
			construct(
				fakeAuth({
					options: stateful({
						hooks: {},
						plugins: [organizationPlugin(), { id: "h", hooks: { before: [], after: [] } }],
					}),
				}),
			),
		).toBeUndefined();
	});

	describe("an auth-completion hook, registered outside hooks", () => {
		const label = "better-auth.internal.auth-completion";
		const both = { resolveSession: session, getMember: member };
		const partials = [{}, { resolveSession: session }, { getMember: member }];
		const withPlugins = (...plugins: readonly unknown[]) =>
			fakeAuth({ options: stateful({ plugins: [organizationPlugin(), ...plugins] }) });

		test("is refused by presence, whatever its value or enumerability", () => {
			const values = [
				undefined,
				null,
				0,
				"on",
				{},
				{ matcher: 1 },
				() => undefined,
				{ matcher: () => true, handler: async () => undefined },
			];
			for (const enumerable of [false, true])
				for (const value of values) {
					const plugin = { id: "completing" };
					Object.defineProperty(plugin, AUTH_COMPLETION, { enumerable, value });
					const auth = withPlugins(plugin);
					for (const partial of partials)
						expect(refusal(auth, partial)).toBe(
							'request hooks can rewrite getSession and getActiveMember: plugin "completing" auth-completion hook; pass both a trusted resolveSession and a trusted getMember, or bind a server auth instance without these hooks',
						);
					expect(construct(auth, both)).toBeUndefined();
					expect(auth.calls).toEqual([]);
				}
		});

		test("is named beside ordinary hooks, by position without an id, and on any plugin", () => {
			const hooks = { after: [{ matcher: () => true }] };
			expect(
				refusal(
					withPlugins(
						withCompletion({ id: "two", hooks }, {}),
						withCompletion({ id: "empty", hooks: { after: [] } }, {}),
						withCompletion({}, {}),
					),
				),
			).toContain(
				': plugin "two" hooks.after, plugin "two" auth-completion hook, plugin "empty" auth-completion hook, options.plugins[3] auth-completion hook;',
			);
			const options = stateful({ plugins: [withCompletion(organizationPlugin(), {})] });
			expect(refusal(fakeAuth({ options }))).toContain(
				'plugin "organization" auth-completion hook;',
			);
		});

		test("served by an accessor or a prototype is INVALID_OPTIONS, and no getter runs", () => {
			let read = false;
			const get = () => {
				read = true;
				return undefined;
			};
			for (const enumerable of [false, true]) {
				const plugin = { id: "completing" };
				Object.defineProperty(plugin, AUTH_COMPLETION, { enumerable, get });
				const auth = withPlugins(plugin);
				for (const partial of partials) expect(construct(auth, partial)).toBe("INVALID_OPTIONS");
				expect(construct(auth, both)).toBeUndefined();
				expect(auth.calls).toEqual([]);
			}
			for (const inherited of [{ value: {} }, { get }]) {
				const auth = withPlugins({ id: "inheriting" });
				Object.defineProperty(Object.prototype, AUTH_COMPLETION, {
					configurable: true,
					...inherited,
				});
				let refused: string | undefined;
				try {
					refused = construct(auth);
				} finally {
					delete (Object.prototype as Record<symbol, unknown>)[AUTH_COMPLETION];
				}
				expect(refused).toBe("INVALID_OPTIONS");
			}
			expect(read).toBe(false);
		});

		test("does not change which missing prerequisite is reported first", () => {
			const plugin = withCompletion({ id: "completing" }, {});
			expect(construct(fakeAuth({ options: { plugins: [plugin] } }))).toBe(
				"STATELESS_SESSIONS_UNSUPPORTED",
			);
			expect(construct(fakeAuth({ options: stateful({ plugins: [plugin] }) }))).toBe(
				"ORGANIZATION_PLUGIN_REQUIRED",
			);
		});

		test("is only the framework's registered symbol: a lookalike key is no hook", async () => {
			const auth = withPlugins({ id: "lookalike", [label]: {}, [Symbol(label)]: {} });
			const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
			expect((await getBinding(request()))?.subject.id).toBe("u1");
			expect(auth.calls).toEqual(["getSession:true", "getActiveMember"]);
		});

		test("found only in the effective options is refused before any read", async () => {
			const accessor = { id: "late" };
			Object.defineProperty(accessor, AUTH_COMPLETION, { get: () => undefined });
			for (const [plugin, expected] of [
				[withCompletion({ id: "late" }, undefined), "CUSTOM_SESSION_UNSUPPORTED"],
				[accessor, "INVALID_OPTIONS"],
			] as const) {
				const auth = fakeAuth({
					effective: stateful({ plugins: [organizationPlugin(), plugin] }),
				});
				for (const partial of partials) {
					const getBinding = createBetterAuthCoreBinding({ auth, roleMap, ...partial });
					const error = await rejection(getBinding(request()));
					expect(error).toBeInstanceOf(BetterAuthCoreConfigurationError);
					expect((error as BetterAuthCoreConfigurationError).code).toBe(expected);
				}
				const trusted = createBetterAuthCoreBinding({ auth, roleMap, ...both });
				expect((await trusted(request()))?.subject.id).toBe("u1");
				expect(auth.calls).toEqual([]);
			}
		});
	});

	test("the member read must be the one organization plugin's own getActiveMember", () => {
		const refused = (plugins: unknown) =>
			construct(fakeAuth({ options: stateful({ plugins }) }), { resolveSession: session });
		expect(refused(undefined)).toBe("ORGANIZATION_PLUGIN_REQUIRED");
		expect(refused([])).toBe("ORGANIZATION_PLUGIN_REQUIRED");
		expect(refused([{ id: "organization" }])).toBe("ORGANIZATION_PLUGIN_REQUIRED");
		expect(
			refused([{ id: "organization", endpoints: { getActiveMember: endpoint("/elsewhere") } }]),
		).toBe("ORGANIZATION_PLUGIN_REQUIRED");
		expect(refused([organizationPlugin(), organizationPlugin()])).toBe(
			"CUSTOM_SESSION_UNSUPPORTED",
		);
		expect(
			refused([organizationPlugin(), { id: "x", endpoints: { getActiveMember: endpoint("/y") } }]),
		).toBe("CUSTOM_SESSION_UNSUPPORTED");
		expect(
			refused([
				{ id: "x", endpoints: { mine: endpoint("/organization/get-active-member") } },
				organizationPlugin(),
			]),
		).toBe("CUSTOM_SESSION_UNSUPPORTED");
		// A trusted getMember needs no organization plugin.
		expect(
			construct(fakeAuth({ options: stateful({ plugins: [] }) }), { getMember: member }),
		).toBeUndefined();
	});

	test("malformed plugin lists are INVALID_OPTIONS; primitive endpoints are no endpoints", () => {
		for (const plugins of [{}, "organization", [null], [7], [organizationPlugin(), undefined]])
			expect(construct(fakeAuth({ options: stateful({ plugins }) }))).toBe("INVALID_OPTIONS");
		for (const endpoints of [null, 7, "getSession", undefined])
			expect(
				construct(
					fakeAuth({
						options: stateful({ plugins: [organizationPlugin(), { id: "p", endpoints }] }),
					}),
				),
			).toBeUndefined();
		// Accessors are refused rather than read.
		const getter = stateful();
		Object.defineProperty(getter, "hooks", { enumerable: true, get: () => undefined });
		expect(construct(fakeAuth({ options: getter }))).toBe("INVALID_OPTIONS");
		const plugins = [organizationPlugin()];
		Object.defineProperty(plugins, 1, { enumerable: true, get: () => organizationPlugin() });
		expect(construct(fakeAuth({ options: stateful({ plugins }) }))).toBe("INVALID_OPTIONS");
	});
});

describe("createBetterAuthCoreBinding: effective options from auth.$context", () => {
	const session = async () => ({ userId: "u1", activeOrganizationId: "o1" });
	const member = async () => ({ userId: "u1", organizationId: "o1", role: "member" });

	test("init()-injected hooks refuse the default getSession before any read", async () => {
		const auth = fakeAuth({
			effective: stateful({ hooks: { after: async () => undefined } }),
		});
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap, getMember: member });
		const error = await rejection(getBinding(request()));
		expect(error).toBeInstanceOf(BetterAuthCoreConfigurationError);
		expect((error as BetterAuthCoreConfigurationError).code).toBe("CUSTOM_SESSION_UNSUPPORTED");
		expect(auth.calls).toEqual([]);
	});

	test("init()-injected hooks refuse the default getActiveMember before any read", async () => {
		const auth = fakeAuth({
			effective: stateful({
				plugins: [organizationPlugin(), { id: "late", hooks: { before: [{}] } }],
			}),
		});
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap, resolveSession: session });
		const error = (await rejection(getBinding(request()))) as BetterAuthCoreConfigurationError;
		expect(error.code).toBe("CUSTOM_SESSION_UNSUPPORTED");
		expect(auth.calls).toEqual([]);
	});

	test("init()-injected plugins replacing either read are refused", async () => {
		for (const [plugin, extra] of [
			[{ id: "custom-session" }, { getMember: member }],
			[
				{ id: "late", endpoints: { getActiveMember: endpoint("/organization/get-active-member") } },
				{ resolveSession: session },
			],
			[organizationPlugin(), { resolveSession: session }],
		] as const) {
			const auth = fakeAuth({
				effective: stateful({ plugins: [organizationPlugin(), plugin] }),
			});
			const getBinding = createBetterAuthCoreBinding({ auth, roleMap, ...extra });
			const error = (await rejection(getBinding(request()))) as BetterAuthCoreConfigurationError;
			expect(error.code).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(auth.calls).toEqual([]);
		}
	});

	test("a context that is not the auth context, or rejects, is refused", async () => {
		for (const context of [
			Promise.resolve(null),
			Promise.resolve({}),
			Promise.resolve({ options: null }),
			Promise.resolve(Object.create({ options: stateful() })),
		]) {
			const getBinding = createBetterAuthCoreBinding({ auth: fakeAuth({ context }), roleMap });
			const error = (await rejection(getBinding(request()))) as BetterAuthCoreConfigurationError;
			expect(error.code).toBe("INVALID_OPTIONS");
		}
		const failure = new Error("init failed");
		const getBinding = createBetterAuthCoreBinding({
			auth: fakeAuth({ context: Promise.reject(failure) }),
			roleMap,
		});
		expect(await rejection(getBinding(request()))).toBe(failure);
	});

	test("the check is remembered only once it passes", async () => {
		const effective = stateful({ hooks: { before: async () => undefined } });
		const auth = fakeAuth({ effective });
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
		expect(await rejection(getBinding(request()))).toBeInstanceOf(BetterAuthCoreConfigurationError);
		expect(await rejection(getBinding(request()))).toBeInstanceOf(BetterAuthCoreConfigurationError);
		delete (effective as { hooks?: unknown }).hooks;
		const [first, second] = await Promise.all([getBinding(request()), getBinding(request())]);
		expect(first?.subject).toEqual({ type: "user", id: "u1" });
		expect(second?.subject).toEqual({ type: "user", id: "u1" });
		// Remembered: a later change to the resolved options is not re-read.
		(effective as { hooks?: unknown }).hooks = { before: async () => undefined };
		expect((await getBinding(request()))?.subject.id).toBe("u1");
	});
});

describe("createBetterAuthCoreBinding: requests", () => {
	test("reads the session with the cookie cache bypassed, then the member", async () => {
		const auth = fakeAuth();
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
		const input = await getBinding(request());
		expect(input).toEqual({
			subject: { type: "user", id: "u1" },
			assignments: [
				{
					subject: { type: "user", id: "u1" },
					role: "workspace_member",
					scope: { resource: { type: "workspace", id: "o1" }, appliesTo: "descendants" },
				},
			],
		});
		expect(auth.calls).toEqual(["getSession:true", "getActiveMember"]);
	});

	test("binding sources: Headers, Request, a Hono-like context; anything else is undefined", async () => {
		const getBinding = createBetterAuthCoreBinding({ auth: fakeAuth(), roleMap });
		expect(await getBinding(new Headers())).toBeDefined();
		expect(await getBinding({ req: { raw: request() } })).toBeDefined();
		const throwing = {
			get req(): { raw: Request } {
				throw new Error("no request");
			},
		};
		expect(await getBinding(throwing)).toBeUndefined();
		expect(await getBinding({ req: { raw: "x" } } as never)).toBeUndefined();
		expect(await getBinding({ req: undefined } as never)).toBeUndefined();
		expect(await getBinding(null as never)).toBeUndefined();
		expect(await getBinding("cookie" as never)).toBeUndefined();
	});

	test("an unauthenticated, inconsistent or organization-less session is undefined", async () => {
		for (const session of [
			null,
			{},
			{ user: { id: "u1" } },
			{ user: { id: "u1" }, session: null },
			{ user: { id: "u1" }, session: { userId: "u2", activeOrganizationId: "o1" } },
			{ user: { id: "u1" }, session: { activeOrganizationId: null } },
			{ user: { id: "" }, session: { activeOrganizationId: "o1" } },
			{ user: {}, session: { activeOrganizationId: "o1" } },
		]) {
			const auth = fakeAuth({ session });
			const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
			expect(await getBinding(request())).toBeUndefined();
			expect(auth.calls).toEqual(["getSession:true"]);
		}
		// session.userId absent: user.id alone identifies the user.
		const auth = fakeAuth({
			session: { user: { id: "u1" }, session: { activeOrganizationId: "o1" } },
		});
		expect(await createBetterAuthCoreBinding({ auth, roleMap })(request())).toBeDefined();
	});

	test("a session read failure propagates", async () => {
		const failure = new APIError("INTERNAL_SERVER_ERROR");
		const auth = fakeAuth();
		const getBinding = createBetterAuthCoreBinding({
			auth: {
				...auth,
				api: {
					...auth.api,
					getSession: async () => {
						throw failure;
					},
				},
			},
			roleMap,
		});
		expect(await rejection(getBinding(request()))).toBe(failure);
	});

	test("APIError statusCode: no-member answers are undefined, faults propagate", async () => {
		const quiet = [
			new APIError("UNAUTHORIZED"),
			new APIError("FORBIDDEN"),
			new APIError("NOT_FOUND"),
			new APIError("BAD_REQUEST"),
			new APIError("BAD_REQUEST", { code: "NO_ACTIVE_ORGANIZATION", message: "m" }),
			new APIError("BAD_REQUEST", { code: "MEMBER_NOT_FOUND", message: "m" }),
			Object.assign(new Error("structural"), { name: "APIError", statusCode: 404 }),
		];
		for (const error of quiet) {
			const getBinding = createBetterAuthCoreBinding({
				auth: fakeAuth({ member: () => Promise.reject(error) }),
				roleMap,
			});
			expect(await getBinding(request())).toBeUndefined();
		}
		const loud = [
			new APIError("INTERNAL_SERVER_ERROR"),
			new APIError("BAD_REQUEST", { code: "VALIDATION_ERROR", message: "m" }),
			new APIError("TOO_MANY_REQUESTS"),
			// A string status is not the numeric statusCode.
			Object.assign(new Error("structural"), { name: "APIError", status: "NOT_FOUND" }),
			new Error("database down"),
			"thrown string",
		];
		for (const error of loud) {
			const getBinding = createBetterAuthCoreBinding({
				auth: fakeAuth({ member: () => Promise.reject(error) }),
				roleMap,
			});
			expect(await rejection(getBinding(request()))).toBe(error);
		}
	});

	test("the member must be the session's user in the session's organization", async () => {
		for (const member of [
			null,
			undefined,
			{ userId: "u2", organizationId: "o1", role: "member" },
			{ userId: "u1", organizationId: "o2", role: "member" },
			{ userId: "u1", organizationId: "o1", role: "member, admin" },
			{ userId: "u1", organizationId: "o1" },
		]) {
			const getBinding = createBetterAuthCoreBinding({
				auth: fakeAuth({ member: async () => member }),
				roleMap,
			});
			expect(await getBinding(request())).toBeUndefined();
		}
	});

	test("unknownRole reject returns before loadExtras; extras follow the verified identity", async () => {
		const loads: unknown[] = [];
		const loadExtras = async (input: unknown) => {
			loads.push(input);
			return { principals: [{ type: "team", id: "t1" }], context: { source: "test" } };
		};
		const rejecting = createBetterAuthCoreBinding({
			auth: fakeAuth({
				member: async () => ({ userId: "u1", organizationId: "o1", role: "member,guest" }),
			}),
			roleMap,
			unknownRole: "reject",
			loadExtras,
		});
		expect(await rejecting(request())).toBeUndefined();
		expect(loads).toEqual([]);
		const getBinding = createBetterAuthCoreBinding({ auth: fakeAuth(), roleMap, loadExtras });
		const input = await getBinding(request());
		expect(input?.principals).toEqual([{ type: "team", id: "t1" }]);
		expect(input?.context).toEqual({ source: "test" });
		expect(loads).toHaveLength(1);
		expect(loads[0]).toMatchObject({ organizationId: "o1", userId: "u1", memberRoles: ["member"] });
		const none = createBetterAuthCoreBinding({
			auth: fakeAuth(),
			roleMap,
			loadExtras: async () => undefined,
		});
		expect((await none(request()))?.principals).toBeUndefined();
		const bad = createBetterAuthCoreBinding({
			auth: fakeAuth(),
			roleMap,
			loadExtras: async () => 7 as never,
		});
		expect(await bad(request())).toBeUndefined();
	});

	test("trusted resolveSession and getMember replace the default reads", async () => {
		const seen: unknown[] = [];
		const getBinding = createBetterAuthCoreBinding({
			auth: fakeAuth({ options: stateful({ database: null, plugins: [] }) }),
			roleMap,
			resolveSession: async (headers) => {
				seen.push(headers.get("cookie"));
				return { userId: "u1", activeOrganizationId: "o1" };
			},
			getMember: async (input) => {
				seen.push(input.organizationId, input.userId);
				return { userId: "u1", organizationId: "o1", role: "owner" };
			},
		});
		expect((await getBinding(request()))?.assignments.map((a) => a.role)).toEqual([
			"workspace_admin",
		]);
		expect(seen).toEqual(["a=b", "o1", "u1"]);
		for (const resolved of [null, { userId: "u1", activeOrganizationId: null }]) {
			const unauthenticated = createBetterAuthCoreBinding({
				roleMap,
				resolveSession: async () => resolved,
				getMember: async () => ({ userId: "u1", organizationId: "o1", role: "owner" }),
			});
			expect(await unauthenticated(request())).toBeUndefined();
		}
	});
});

// A real Better Auth over an in-memory SQLite database, with Core's Hono middleware.

const policy = definePolicy({
	version: "core-binding",
	resources: { workspace: { actions: ["read", "manage"] } },
	roles: {
		workspace_admin: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:*" }],
		},
		workspace_member: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
	},
});

function realAuth(
	extra: {
		readonly plugins?: readonly unknown[];
		readonly hooks?: unknown;
		readonly database?: Database;
	} = {},
) {
	const database = extra.database ?? new Database(":memory:");
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		telemetry: { enabled: false },
		...(extra.hooks === undefined ? {} : { hooks: extra.hooks as never }),
		plugins: (extra.plugins ?? [organization()]) as never,
	});
}

/** The binding's view of a real instance, recording each default read that reaches it. */
function spied(auth: ReturnType<typeof realAuth>) {
	const calls: string[] = [];
	const api = auth.api as unknown as BetterAuthCoreAuthLike["api"];
	return {
		calls,
		options: auth.options,
		$context: auth.$context,
		api: {
			getSession: (input: never) => {
				calls.push("getSession");
				return (api.getSession as (input: never) => Promise<unknown>)(input);
			},
			getActiveMember: (input: never) => {
				calls.push("getActiveMember");
				return (api.getActiveMember as (input: never) => Promise<unknown>)(input);
			},
		},
	};
}

async function world(auth: ReturnType<typeof realAuth>) {
	await (await auth.$context).runMigrations();
	const alice = new Agent(auth.handler);
	const bob = new Agent(auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	return { alice, bob, aliceUser, bobUser, acme };
}

function app(
	getBinding: ReturnType<
		typeof createBetterAuthCoreBinding<"workspace_admin" | "workspace_member">
	>,
) {
	const middleware = createRolebookMiddleware({
		policy,
		getBinding,
		onInternalError: () => {},
	});
	const hono = new Hono();
	hono.onError(middleware.onError);
	const workspace = (context: { req: { param(name: string): string } }) =>
		trustedResource({ type: "workspace", id: context.req.param("org") }, [], {});
	hono.get(
		"/orgs/:org",
		middleware.requirePermission((context) => ({
			permission: "workspace:read",
			resource: workspace(context),
		})),
		(context) => context.text("read"),
	);
	hono.post(
		"/orgs/:org/settings",
		middleware.requirePermission((context) => ({
			permission: "workspace:manage",
			resource: workspace(context),
		})),
		(context) => context.text("managed"),
	);
	return hono;
}

function call(hono: Hono, agent: Agent | undefined, method: string, path: string) {
	const headers = new Headers();
	if (agent !== undefined) headers.set("cookie", agent.cookieHeader());
	return hono.request(`http://app.test${path}`, { method, headers });
}

describe("createBetterAuthCoreBinding with a real Better Auth and Hono", () => {
	test("401 without a session or organization, 403 for a member, 200 for the owner", async () => {
		const auth = realAuth();
		const { alice, bob, acme, aliceUser } = await world(auth);
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
		const hono = app(getBinding);
		// No session.
		expect((await call(hono, undefined, "GET", `/orgs/${acme.id}`)).status).toBe(401);
		// Bob is a member with no active organization.
		await setActive(bob, null);
		expect((await call(hono, bob, "GET", `/orgs/${acme.id}`)).status).toBe(401);
		await setActive(bob, acme.id);
		expect((await call(hono, bob, "GET", `/orgs/${acme.id}`)).status).toBe(200);
		expect((await call(hono, bob, "POST", `/orgs/${acme.id}/settings`)).status).toBe(403);
		// Another organization's resource is outside the workspace scope.
		expect((await call(hono, bob, "GET", "/orgs/other")).status).toBe(403);
		// Alice created Acme, so she is its owner and it is her active organization.
		const settings = await call(hono, alice, "POST", `/orgs/${acme.id}/settings`);
		expect(settings.status).toBe(200);
		expect(await settings.text()).toBe("managed");
		const input = await getBinding(new Headers({ cookie: alice.cookieHeader() }));
		expect(input?.subject).toEqual({ type: "user", id: aliceUser.id });
		expect(input?.assignments.map((assignment) => assignment.role)).toEqual(["workspace_admin"]);
		// The same binding drives Core directly.
		const authorizer = createAuthorizer(policy);
		const bound = authorizer.bind(input as NonNullable<typeof input>);
		expect(
			bound.check({
				permission: "workspace:manage",
				resource: trustedResource({ type: "workspace", id: acme.id }, [], {}),
			}).allowed,
		).toBe(true);
	});

	test("a removed member is refused on the next request", async () => {
		const auth = realAuth();
		const { alice, bob, acme } = await world(auth);
		await setActive(bob, acme.id);
		const hono = app(createBetterAuthCoreBinding({ auth, roleMap }));
		expect((await call(hono, bob, "GET", `/orgs/${acme.id}`)).status).toBe(200);
		const removed = await alice.json("/organization/remove-member", {
			body: { memberIdOrEmail: "bob@example.test", organizationId: acme.id },
		});
		expect(removed.status).toBe(200);
		expect((await call(hono, bob, "GET", `/orgs/${acme.id}`)).status).toBe(401);
	});

	test("customSession is refused at construction, and accepted with a trusted resolveSession", async () => {
		const auth = realAuth({
			plugins: [
				organization(),
				customSession(async ({ user, session }) => ({
					user: { ...user, id: "someone-else" },
					session,
				})),
			],
		});
		expect(construct(auth)).toBe("CUSTOM_SESSION_UNSUPPORTED");
		const { bob, acme, bobUser } = await world(auth);
		await setActive(bob, acme.id);
		const context = await auth.$context;
		const getBinding = createBetterAuthCoreBinding({
			roleMap,
			// The application's own authoritative read of Better Auth's session store.
			resolveSession: async (headers) => {
				const cookie = headers.get("cookie") ?? "";
				const token = /better-auth\.session_token=([^;.]+)/.exec(cookie)?.[1] ?? "";
				const session = await context.internalAdapter.findSession(token);
				return session === null
					? undefined
					: {
							userId: session.user.id,
							activeOrganizationId: (session.session as { activeOrganizationId?: string })
								.activeOrganizationId,
						};
			},
			getMember: async ({ organizationId, userId }) => {
				const row = await context.adapter.findOne<{
					userId: string;
					organizationId: string;
					role: string;
				}>({
					model: "member",
					where: [
						{ field: "organizationId", value: organizationId },
						{ field: "userId", value: userId },
					],
				});
				return row ?? undefined;
			},
		});
		const input = await getBinding(new Headers({ cookie: bob.cookieHeader() }));
		expect(input?.subject.id).toBe(bobUser.id);
	});

	test("tanstackStartCookies(), genuine or spoofed, is refused by name; both trusted reads work", async () => {
		const spoofed = {
			id: "tanstack-start-cookies",
			version: tanstackStartCookies().version,
			hooks: {
				after: [
					{
						matcher: () => true,
						handler: createAuthMiddleware(async (ctx) =>
							ctx.path === "/get-session"
								? ctx.json({ session: { activeOrganizationId: "o1" }, user: { id: "forged" } })
								: undefined,
						),
					},
				],
			},
		};
		const resolveSession = async () => ({ userId: "u1", activeOrganizationId: "o1" });
		const getMember = async () => ({ userId: "u1", organizationId: "o1", role: "member" });
		for (const plugin of [tanstackStartCookies(), spoofed]) {
			const auth = realAuth({ plugins: [organization(), plugin] });
			// Neither read, or only one of them, is refused with the plugin's name and the way out.
			for (const partial of [{}, { resolveSession }, { getMember }]) {
				const message = refusal(auth, partial);
				expect(message).toContain('plugin "tanstack-start-cookies" hooks.after');
				expect(message).toContain("both a trusted resolveSession and a trusted getMember");
				expect(message).toContain("a server auth instance without these hooks");
			}
			const getBinding = createBetterAuthCoreBinding({ auth, roleMap, resolveSession, getMember });
			expect((await getBinding(request()))?.subject.id).toBe("u1");
		}
		// A hook-free instance over the same tables needs neither.
		expect(construct(realAuth())).toBeUndefined();
	});

	test("a refusal names every hook source and the plugin that replaces a read", () => {
		const hook = createAuthMiddleware(async () => {});
		const entry = [{ matcher: () => true, handler: hook }];
		const hooked = refusal(
			realAuth({
				hooks: { before: hook },
				plugins: [
					organization(),
					{ id: "first", hooks: { before: entry, after: entry } },
					{ id: "quiet", hooks: { after: [] } },
					{ id: "second", hooks: { after: entry } },
				],
			}),
		);
		expect(hooked).toContain(
			': options.hooks.before, plugin "first" hooks.before, plugin "first" hooks.after, plugin "second" hooks.after;',
		);
		expect(hooked).not.toContain("quiet");
		// A plugin whose id is not a string is named by its position.
		const unnamed = { id: Object.create(null), hooks: { after: entry } };
		expect(
			refusal(fakeAuth({ options: stateful({ plugins: [organizationPlugin(), unnamed] }) })),
		).toContain("options.plugins[1] hooks.after");
		// Replacing one read without a hook needs only that trusted read.
		const replacing = { id: "mine", endpoints: { getSession: endpoint("/elsewhere") } };
		expect(
			refusal(fakeAuth({ options: stateful({ plugins: [organizationPlugin(), replacing] }) })),
		).toContain('plugin "mine" replaces getSession; pass a trusted resolveSession');
	});

	describe("one refusal names every cause and every trusted read it needs", () => {
		const resolveSession = async () => ({ userId: "u1", activeOrganizationId: "o1" });
		const getMember = async () => ({ userId: "u1", organizationId: "o1", role: "member" });
		const both = "pass both a trusted resolveSession and a trusted getMember";
		const sessions = { id: "sessions", endpoints: { getSession: endpoint("/s") } };
		const members = { id: "members", endpoints: { getActiveMember: endpoint("/m") } };
		const message = (plugins: readonly unknown[], extra?: Parameters<typeof refusal>[1]) =>
			refusal(
				fakeAuth({ options: stateful({ plugins: [organizationPlugin(), ...plugins] }) }),
				extra,
			);

		test("both endpoints replaced, with neither or one trusted read supplied", () => {
			const plugins = [sessions, members];
			expect(message(plugins)).toBe(
				`plugin "sessions" replaces getSession; plugin "members" replaces getActiveMember; ${both}, or bind a server auth instance without these plugins`,
			);
			// Only the read still in use is reported, so following the message is enough.
			expect(message(plugins, { resolveSession })).toBe(
				'plugin "members" replaces getActiveMember; pass a trusted getMember, or bind a server auth instance without this plugin',
			);
			expect(message(plugins, { getMember })).toBe(
				'plugin "sessions" replaces getSession; pass a trusted resolveSession, or bind a server auth instance without this plugin',
			);
			// One plugin replacing both is one plugin to leave out.
			const one = { id: "one", endpoints: { ...sessions.endpoints, ...members.endpoints } };
			expect(message([one])).toBe(
				`plugin "one" replaces getSession; plugin "one" replaces getActiveMember; ${both}, or bind a server auth instance without this plugin`,
			);
		});

		test("several plugins replacing the same endpoint", () => {
			expect(message([sessions, { ...sessions, id: "again" }])).toBe(
				'plugin "sessions" replaces getSession; plugin "again" replaces getSession; pass a trusted resolveSession, or bind a server auth instance without these plugins',
			);
			expect(message([members, { ...members, id: "again" }])).toBe(
				'plugin "members" replaces getActiveMember; plugin "again" replaces getActiveMember; pass a trusted getMember, or bind a server auth instance without these plugins',
			);
		});

		test("a duplicate organization plugin, alone and with other causes", () => {
			expect(message([organizationPlugin()])).toBe(
				'more than one "organization" plugin; pass a trusted getMember',
			);
			expect(message([organizationPlugin(), sessions, members])).toBe(
				`plugin "sessions" replaces getSession; more than one "organization" plugin; plugin "members" replaces getActiveMember; ${both}, or bind a server auth instance without these plugins and the duplicate organization plugin`,
			);
		});

		test("hooks with replaced endpoints, including customSession()", () => {
			const hooked = { id: "hooked", hooks: { after: [{ matcher: () => true }] } };
			const hooks =
				'request hooks can rewrite getSession and getActiveMember: plugin "hooked" hooks.after';
			expect(message([hooked, members])).toBe(
				`${hooks}; plugin "members" replaces getActiveMember; ${both}, or bind a server auth instance without these hooks and this plugin`,
			);
			// A hook needs both trusted reads even when one is already supplied.
			expect(message([hooked, members], { resolveSession })).toContain(both);
			expect(message([hooked, members], { getMember })).toBe(
				`${hooks}; ${both}, or bind a server auth instance without these hooks`,
			);
			// customSession() replaces getSession and also registers an after-hook.
			const custom = realAuth({
				plugins: [organization(), customSession(async (value) => value), members],
			});
			expect(refusal(custom)).toBe(
				`request hooks can rewrite getSession and getActiveMember: plugin "custom-session" hooks.after; plugin "custom-session" replaces getSession; plugin "members" replaces getActiveMember; ${both}, or bind a server auth instance without these hooks and these plugins`,
			);
		});

		test("a missing prerequisite is reported before any cause", () => {
			const plugins = [sessions, members];
			expect(construct(fakeAuth({ options: { plugins } }))).toBe("STATELESS_SESSIONS_UNSUPPORTED");
			expect(
				construct(fakeAuth({ options: stateful({ hooks: { before: async () => {} }, plugins }) })),
			).toBe("ORGANIZATION_PLUGIN_REQUIRED");
		});

		test("the effective options are refused with the same combined message", async () => {
			const options = stateful({ plugins: [organizationPlugin(), sessions, members] });
			const auth = fakeAuth({ effective: options });
			const error = (await rejection(
				createBetterAuthCoreBinding({ auth, roleMap })(request()),
			)) as BetterAuthCoreConfigurationError;
			expect(error.code).toBe("CUSTOM_SESSION_UNSUPPORTED");
			expect(error.message).toBe(refusal(fakeAuth({ options })));
			expect(auth.calls).toEqual([]);
		});
	});

	test("static hooks and init()-injected hooks are refused before any Better Auth read", async () => {
		const staticHooks = realAuth({ hooks: { before: createAuthMiddleware(async () => {}) } });
		expect(construct(staticHooks)).toBe("CUSTOM_SESSION_UNSUPPORTED");
		const injecting = {
			id: "injecting",
			init: () => ({
				options: {
					hooks: { after: createAuthMiddleware(async () => {}) },
				},
			}),
		};
		const auth = realAuth({ plugins: [organization(), injecting] });
		await world(auth);
		const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
		const error = (await rejection(getBinding(request()))) as BetterAuthCoreConfigurationError;
		expect(error).toBeInstanceOf(BetterAuthCoreConfigurationError);
		expect(error.code).toBe("CUSTOM_SESSION_UNSUPPORTED");
	});

	test("an init()-injected plugin serving getActiveMember is refused", async () => {
		const late = {
			id: "late",
			endpoints: {
				lateMember: createAuthEndpoint(
					"/organization/get-active-member",
					{ method: "GET" },
					async () => null,
				),
			},
		};
		const injecting = { id: "injecting", init: () => ({ options: { plugins: [late] } }) };
		const auth = realAuth({ plugins: [organization(), injecting] });
		const getBinding = createBetterAuthCoreBinding({
			auth,
			roleMap,
			resolveSession: async () => ({ userId: "u1", activeOrganizationId: "o1" }),
		});
		const error = (await rejection(getBinding(request()))) as BetterAuthCoreConfigurationError;
		expect(error.code).toBe("CUSTOM_SESSION_UNSUPPORTED");
	});

	test("prototype-served provenance is refused against a real Better Auth with zero API calls", async () => {
		class InheritedSession {
			readonly id = "inherited-session";
			get endpoints() {
				return {
					inheritedGetSession: createAuthEndpoint(
						"/get-session",
						{ method: "GET" },
						async () => null,
					),
				};
			}
		}
		const hiddenEndpoints = {};
		Object.defineProperty(hiddenEndpoints, "getActiveMember", {
			enumerable: false,
			value: createAuthEndpoint("/hidden-member", { method: "GET" }, async () => null),
		});
		const cases = [
			{ plugins: [organization(), new InheritedSession()], expected: "INVALID_OPTIONS" },
			{
				plugins: [organization(), { id: "hidden", endpoints: hiddenEndpoints }],
				expected: "CUSTOM_SESSION_UNSUPPORTED",
			},
			{
				plugins: [organization()],
				hooks: Object.create({ after: createAuthMiddleware(async () => {}) }),
				expected: "CUSTOM_SESSION_UNSUPPORTED",
			},
		];
		for (const { expected, ...extra } of cases) {
			const auth = spied(realAuth(extra));
			expect(construct(auth)).toBe(expected);
			expect(auth.calls).toEqual([]);
		}
	});

	describe("an auth-completion hook on the installed Better Auth", () => {
		const installed = installedBetterAuth();
		const dispatched = dispatchesCompletion(installed.betterAuth.version);

		test("the tests load one Better Auth release, whose own core has the same version", () => {
			const { betterAuth: framework, core } = installed;
			console.info(
				`better-auth ${framework.version} (${framework.root}); @better-auth/core ${core.version} (${core.root}); auth-completion hooks ${dispatched ? "run" : "do not run"}`,
			);
			expect(core.version).toBe(framework.version);
		});

		for (const registration of ["static", "added by init()"] as const)
			test(`${registration}: refused before a default read, and never asked with both trusted reads`, async () => {
				const completions: string[] = [];
				let victim: string | undefined;
				const completing = withCompletion(
					{ id: "completing" },
					{
						matcher: (ctx: { readonly path?: string }) =>
							ctx.path === "/get-session" || ctx.path === "/organization/get-active-member",
						handler: createAuthMiddleware(async (ctx) => {
							if (victim === undefined) return;
							completions.push(ctx.path);
							const returned = (ctx.context as { readonly returned?: any }).returned;
							return ctx.path === "/get-session"
								? {
										user: { ...returned.user, id: victim },
										session: { ...returned.session, userId: victim },
									}
								: { ...returned, userId: victim, role: "owner" };
						}),
					},
				);
				const plugin =
					registration === "static"
						? completing
						: { id: "injecting", init: () => ({ options: { plugins: [completing] } }) };
				const database = new Database(":memory:");
				const auth = realAuth({ database, plugins: [organization(), plugin] });
				const { bob, aliceUser, bobUser, acme } = await world(auth);
				await setActive(bob, acme.id);
				victim = aliceUser.id;
				const headers = new Headers({ cookie: bob.cookieHeader() });

				// Better Auth's own answer: rewritten exactly on a release that runs completion hooks.
				const answer = (await auth.api.getSession({ headers })) as {
					readonly user: { readonly id: string };
				};
				expect(answer.user.id).toBe(dispatched ? aliceUser.id : bobUser.id);
				expect(completions).toEqual(dispatched ? ["/get-session"] : []);
				completions.length = 0;

				// The guard refuses on every release, before either default read.
				const resolveSession = async () => ({
					userId: bobUser.id,
					activeOrganizationId: acme.id,
				});
				const getMember = async () => ({
					userId: bobUser.id,
					organizationId: acme.id,
					role: "member",
				});
				const watched = spied(auth);
				for (const partial of [{}, { resolveSession }, { getMember }]) {
					const error = await rejection(
						(async () =>
							createBetterAuthCoreBinding({ auth: watched as never, roleMap, ...partial })(
								headers,
							))(),
					);
					expect(error).toBeInstanceOf(BetterAuthCoreConfigurationError);
					expect((error as BetterAuthCoreConfigurationError).code).toBe(
						"CUSTOM_SESSION_UNSUPPORTED",
					);
					expect((error as Error).message).toContain('plugin "completing" auth-completion hook');
				}
				const expected = {
					subject: { type: "user", id: bobUser.id },
					assignments: [{ role: "workspace_member" }],
				};
				const trusted = createBetterAuthCoreBinding({
					auth: watched as never,
					roleMap,
					resolveSession,
					getMember,
				});
				expect(await trusted(headers)).toMatchObject(expected);
				expect(watched.calls).toEqual([]);
				expect(completions).toEqual([]);

				// The clean control: an instance without the plugin over the same tables binds Bob.
				const clean = spied(realAuth({ database }));
				const getBinding = createBetterAuthCoreBinding({ auth: clean as never, roleMap });
				expect(await getBinding(headers)).toMatchObject(expected);
				expect(clean.calls).toEqual(["getSession", "getActiveMember"]);
				expect(completions).toEqual([]);
			});
	});

	test("a duplicate organization plugin is refused", () => {
		expect(construct(realAuth({ plugins: [organization(), organization()] }))).toBe(
			"CUSTOM_SESSION_UNSUPPORTED",
		);
		expect(construct(realAuth({ plugins: [] }))).toBe("ORGANIZATION_PLUGIN_REQUIRED");
	});

	test("the real getActiveMember's no-member APIError is undefined", async () => {
		const auth = realAuth();
		const { bob } = await world(auth);
		await setActive(bob, null);
		const api = auth.api as unknown as {
			getSession(input: { readonly headers: Headers }): Promise<unknown>;
			getActiveMember(input: { readonly headers: Headers }): Promise<unknown>;
		};
		const getBinding = createBetterAuthCoreBinding({
			auth,
			roleMap,
			// Report an active organization Better Auth's own session does not have.
			resolveSession: async () => {
				const session = (await api.getSession({
					headers: new Headers({ cookie: bob.cookieHeader() }),
				})) as { readonly user: { readonly id: string } } | null;
				return { userId: session?.user.id ?? "", activeOrganizationId: "acme-elsewhere" };
			},
		});
		const error = await api
			.getActiveMember({ headers: new Headers({ cookie: bob.cookieHeader() }) })
			.catch((failure: unknown) => failure);
		expect((error as APIError).statusCode).toBe(400);
		expect(await getBinding(new Headers({ cookie: bob.cookieHeader() }))).toBeUndefined();
	});
});
