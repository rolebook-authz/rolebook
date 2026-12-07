import { describe, expect, test } from "bun:test";
import { createSharingHandler } from "@rolebook/server";
import { resolveServerConfig } from "../src/config.js";
import { createMcpHandler, LEGACY_VERSIONS, MAX_LINE_BYTES, serveMcp } from "../src/mcp/server.js";
import { BASE_URL, isCommandUrl, olderPeer, OWNER_TOKEN, testServer } from "./harness.js";
import { POLICY, project } from "./temp.js";

type ToolCall = {
	readonly content: { readonly text: string }[];
	readonly structuredContent: Record<string, any>;
	readonly isError: boolean;
};

const PROJECT_1 = { type: "project", id: "project_1" };
const PROJECT_2 = { type: "project", id: "project_2" };
const VIEWER = { type: "user", id: "viewer" };

function setup(
	options: {
		readOnly?: boolean;
		token?: string;
		policyPath?: string;
		cwd?: string;
		now?: () => number;
		inspection?: boolean;
		/** Stands between the MCP server and the Sharing server, given the test server. */
		wrap?: (
			server: ReturnType<typeof testServer>,
		) => (input: string, init: RequestInit) => Promise<Response>;
	} = {},
) {
	const server = testServer(options.inspection === false ? { inspection: false } : {});
	const config = resolveServerConfig({
		ROLEBOOK_URL: BASE_URL,
		ROLEBOOK_TOKEN: options.token ?? OWNER_TOKEN,
	});
	const handle = createMcpHandler({
		config,
		readOnly: options.readOnly === true,
		cwd: options.cwd ?? process.cwd(),
		fetch: options.wrap?.(server) ?? server.fetch,
		...(options.policyPath === undefined ? {} : { policyPath: options.policyPath }),
		...(options.now === undefined ? {} : { now: options.now }),
	});
	let next = 0;
	const tool = async (name: string, args: unknown): Promise<ToolCall> => {
		next += 1;
		const answer = (await handle({
			jsonrpc: "2.0",
			id: next,
			method: "tools/call",
			params: { name, arguments: args },
		})) as {
			result: ToolCall;
		};
		return answer.result;
	};
	return { server, handle, tool };
}

/** apply_change arguments: the confirmation plus the previewed change, restated as returned. */
function restate(preview: ToolCall, overrides: Record<string, unknown> = {}) {
	return {
		confirmation: preview.structuredContent.confirmation,
		...preview.structuredContent.change,
		...overrides,
	};
}

function executes(server: ReturnType<typeof testServer>): number {
	return server.requests.filter((request) => isCommandUrl(request.url)).length;
}

async function members(
	tool: (name: string, args: unknown) => Promise<ToolCall>,
	resource = PROJECT_2,
) {
	return (await tool("describe_access", { resource })).structuredContent.access.members;
}

describe("protocol", () => {
	test("read-only mode omits and refuses all change tools", async () => {
		const { handle, tool } = setup({ readOnly: true });
		const list = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any;
		const names = list.result.tools.map((entry: { name: string }) => entry.name);
		expect(names).toContain("describe_access");
		for (const name of ["grant_role", "change_role", "revoke_member", "apply_change"]) {
			expect(names).not.toContain(name);
			expect((await tool(name, {})).structuredContent.code).toBe("UNKNOWN_TOOL");
		}
	});

	test("connection refused before sending preserves the preview", async () => {
		const { tool } = setup({
			wrap: (server) => async (input, init) => {
				if (isCommandUrl(input))
					throw new TypeError("fetch failed", {
						cause: Object.assign(new Error(), { code: "ECONNREFUSED" }),
					});
				return server.fetch(input, init);
			},
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const result = await tool("apply_change", restate(preview));
			expect(result.structuredContent.message).toContain("was not sent");
		}
	});

	test("initialize negotiates a handshake revision", async () => {
		const { handle } = setup();
		const answer = (await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18" },
		})) as any;
		expect(answer.result).toMatchObject({
			protocolVersion: "2025-06-18",
			capabilities: { tools: { listChanged: false } },
			serverInfo: { name: "rolebook" },
		});
		expect(answer.result.instructions).toContain("only preview");
		const unknown = (await handle({
			jsonrpc: "2.0",
			id: 2,
			method: "initialize",
			params: { protocolVersion: "1999-01-01" },
		})) as any;
		expect(unknown.result.protocolVersion).toBe(LEGACY_VERSIONS[0]);
	});

	test("server/discover and per-request versions follow the 2026-07-28 revision", async () => {
		const { handle } = setup();
		const discover = (await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "server/discover",
			params: {},
		})) as any;
		expect(discover.result.resultType).toBe("complete");
		expect(discover.result.supportedVersions).toEqual([
			"2026-07-28",
			"2025-11-25",
			"2025-06-18",
			"2024-11-05",
		]);
		const meta = {
			_meta: {
				"io.modelcontextprotocol/protocolVersion": "2026-07-28",
				"io.modelcontextprotocol/clientCapabilities": {},
			},
		};
		const list = (await handle({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
			params: meta,
		})) as any;
		expect(list.result).toMatchObject({
			resultType: "complete",
			ttlMs: 3_600_000,
			cacheScope: "public",
		});
		const bare = (await handle({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
			params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
		})) as any;
		expect(bare.error.code).toBe(-32602);
		const legacy = (await handle({ jsonrpc: "2.0", id: 3, method: "tools/list" })) as any;
		expect(legacy.result.resultType).toBeUndefined();
		expect(legacy.result.ttlMs).toBeUndefined();
		const unsupported = (await handle({
			jsonrpc: "2.0",
			id: 4,
			method: "ping",
			params: { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
		})) as any;
		expect(unsupported.error).toMatchObject({ code: -32022, data: { requested: "1900-01-01" } });
		const wrongType = (await handle({
			jsonrpc: "2.0",
			id: 5,
			method: "ping",
			params: { _meta: { "io.modelcontextprotocol/protocolVersion": 7 } },
		})) as any;
		expect(wrongType.error.data.requested).toBe("7");
		const objectVersion = (await handle({
			jsonrpc: "2.0",
			id: 5,
			method: "ping",
			params: { _meta: { "io.modelcontextprotocol/protocolVersion": { toString: 1 } } },
		})) as any;
		expect(objectVersion.error).toMatchObject({
			code: -32022,
			data: { requested: '{"toString":1}' },
		});
		expect(await handle({ jsonrpc: "2.0", id: 6, method: "ping", params: meta })).toEqual({
			jsonrpc: "2.0",
			id: 6,
			result: { resultType: "complete" },
		});
	});

	test("malformed messages get JSON-RPC errors and notifications get none", async () => {
		const { handle } = setup();
		expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
		expect(((await handle("nope")) as any).error.code).toBe(-32600);
		expect(((await handle({ jsonrpc: "1.0", id: 1, method: "ping" })) as any).error).toMatchObject({
			code: -32600,
		});
		expect(((await handle({ jsonrpc: "1.0", id: 9, method: "ping" })) as any).id).toBe(9);
		expect(((await handle({ jsonrpc: "2.0", id: {}, method: "ping" })) as any).error.code).toBe(
			-32600,
		);
		expect(
			((await handle({ jsonrpc: "2.0", id: 1, method: "ping", params: [] })) as any).error.code,
		).toBe(-32602);
		expect(
			((await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} })) as any).error
				.code,
		).toBe(-32602);
		expect(
			((await handle({ jsonrpc: "2.0", id: 1, method: "resources/list" })) as any).error.code,
		).toBe(-32601);
	});

	test("tools/list publishes closed schemas and honest hints", async () => {
		const { handle } = setup();
		const tools = ((await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result
			.tools as any[];
		expect(tools.map((tool) => tool.name)).toEqual([
			"describe_access",
			"check_access",
			"explain_access",
			"list_accessible",
			"audit_history",
			"grant_role",
			"change_role",
			"revoke_member",
			"apply_change",
			"what_if_report",
		]);
		for (const tool of tools) {
			expect(tool.inputSchema.additionalProperties).toBe(false);
			expect(JSON.stringify(tool.inputSchema)).not.toMatch(/tenant|actor/i);
		}
		const apply = tools.find((tool) => tool.name === "apply_change");
		expect(apply.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
		for (const name of ["grant_role", "change_role", "revoke_member", "describe_access"]) {
			expect(tools.find((tool) => tool.name === name).annotations.readOnlyHint).toBe(true);
		}
	});
});

describe("read tools", () => {
	test("describe, check, explain, list and history answer through the server", async () => {
		const { tool, server } = setup();
		const described = await tool("describe_access", { resource: PROJECT_1 });
		expect(described.isError).toBe(false);
		expect(described.structuredContent.access.owner.subject).toEqual({ type: "user", id: "owner" });
		expect(JSON.parse(described.content[0]?.text as string)).toEqual(described.structuredContent);
		expect(
			(await tool("check_access", { resource: PROJECT_1, action: "read" })).structuredContent,
		).toEqual({ allowed: true, code: "ALLOWED" });
		expect(
			(await tool("check_access", { resource: PROJECT_1 })).structuredContent.permissions.allowed
				.manage_members,
		).toBe(true);
		const explained = await tool("explain_access", {
			resource: PROJECT_1,
			action: "read",
			subject: VIEWER,
		});
		expect(explained.structuredContent).toMatchObject({
			ok: true,
			code: "EXPLAINED",
			explanation: { target: VIEWER },
		});
		const own = await tool("explain_access", {
			resource: PROJECT_1,
			action: "read",
			field: "title",
		});
		expect(own.isError).toBe(false);
		const listed = await tool("list_accessible", { type: "project", action: "read", limit: 1 });
		expect(listed.structuredContent.resources).toEqual([{ resource: PROJECT_1 }]);
		const rest = await tool("list_accessible", {
			type: "project",
			action: "read",
			cursor: listed.structuredContent.nextCursor,
		});
		expect(rest.structuredContent.resources).toEqual([{ resource: PROJECT_2 }]);
		expect(
			(await tool("audit_history", { resource: PROJECT_1, limit: 5 })).structuredContent,
		).toMatchObject({ ok: true });
		expect(
			(await tool("audit_history", { resource: PROJECT_1, cursor: "bad" })).structuredContent.code,
		).toBe("INVALID_CURSOR");
		expect(executes(server)).toBe(0);
	});

	test("an answer such as NOT_FOUND_OR_DENIED is a result, not an error", async () => {
		const { tool } = setup({ token: "outsider-token" });
		const described = await tool("describe_access", { resource: PROJECT_1 });
		expect(described).toMatchObject({
			isError: false,
			structuredContent: { ok: false, code: "NOT_FOUND_OR_DENIED" },
		});
	});

	test("get_policy and list_roles appear only with a configured policy file", async () => {
		const dir = project({ "policy.json": POLICY });
		const { handle, tool } = setup({ policyPath: "policy.json", cwd: dir });
		const tools = ((await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result
			.tools as any[];
		expect(tools.map((entry) => entry.name)).toContain("list_roles");
		expect((await tool("get_policy", {})).structuredContent).toEqual({
			version: "1.0.0",
			resources: [{ name: "project", actions: ["read", "update"] }],
		});
		expect(Object.keys((await tool("list_roles", {})).structuredContent.roles)).toEqual([
			"viewer",
			"editor",
		]);
		const parented = project({
			"policy.json": {
				resources: { org: { actions: ["read"] }, team: { actions: ["read"], parent: "org" } },
				roles: { r: { scope: "org", rules: [{ effect: "allow", permission: "org:read" }] } },
			},
		});
		const withParent = setup({ policyPath: "policy.json", cwd: parented });
		expect((await withParent.tool("get_policy", {})).structuredContent.resources[1]).toEqual({
			name: "team",
			actions: ["read"],
			parent: "org",
		});
		const broken = setup({ policyPath: "missing.json", cwd: dir });
		expect((await broken.tool("list_roles", {})).structuredContent.code).toBe("POLICY_NOT_FOUND");
		const none = setup();
		expect((await none.tool("get_policy", {})).structuredContent.code).toBe("UNKNOWN_TOOL");
	});
});

describe("write tools change nothing without confirmation", () => {
	test("grant_role previews; apply_change applies exactly once", async () => {
		const { tool, server } = setup();
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "editor",
			expiresAt: "2025-03-01",
		});
		expect(preview.isError).toBe(false);
		expect(preview.structuredContent).toMatchObject({
			applied: false,
			preview: { before: null, after: { role: "editor", expiresAt: "2025-03-01T00:00:00.000Z" } },
		});
		expect(preview.structuredContent.note).toContain("Only after the user agrees");
		expect(executes(server)).toBe(0);
		expect(await members(tool)).toEqual([]);
		const applied = await tool("apply_change", restate(preview));
		expect(applied.structuredContent).toMatchObject({ applied: true, code: "APPLIED" });
		expect(executes(server)).toBe(1);
		expect((await members(tool)).map((member: any) => member.role)).toEqual(["editor"]);
		const replay = await tool("apply_change", restate(preview));
		expect(replay).toMatchObject({ isError: true, structuredContent: { code: "NO_PREVIEW" } });
		expect(executes(server)).toBe(1);
	});

	test("change_role and revoke_member preview first too", async () => {
		const { tool, server } = setup();
		for (const [name, args] of [
			["change_role", { resource: PROJECT_1, subject: VIEWER, role: "editor", permanent: true }],
			[
				"change_role",
				{ resource: PROJECT_1, subject: VIEWER, role: "editor", expiresAt: "2025-06-01T00:00:00Z" },
			],
			["change_role", { resource: PROJECT_1, subject: VIEWER, role: "editor" }],
			["revoke_member", { resource: PROJECT_1, subject: VIEWER }],
		] as const) {
			const preview = await tool(name, args);
			expect({ name, applied: preview.structuredContent.applied }).toEqual({
				name,
				applied: false,
			});
		}
		expect(executes(server)).toBe(0);
		const revoke = await tool("revoke_member", { resource: PROJECT_1, subject: VIEWER });
		expect((await tool("apply_change", restate(revoke))).structuredContent.applied).toBe(true);
		expect((await members(tool, PROJECT_1)).map((member: any) => member.subject.id)).toEqual([
			"editor",
		]);
	});

	test("a guessed, expired or stale confirmation changes nothing", async () => {
		let clock = 0;
		const { tool, server } = setup({ now: () => clock });
		const guessed = await tool("apply_change", {
			confirmation: "00000000-0000-4000-8000-000000000000",
			kind: "revokeMember",
			resource: PROJECT_1,
			subject: VIEWER,
		});
		expect(guessed.structuredContent.code).toBe("NO_PREVIEW");
		const old = await tool("grant_role", { resource: PROJECT_2, subject: VIEWER, role: "viewer" });
		clock += 11 * 60 * 1000;
		expect((await tool("apply_change", restate(old))).structuredContent.code).toBe("NO_PREVIEW");
		const stale = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		// Someone else changes the item after the preview.
		await server.fixture.sharing
			.forTenant(server.fixture.context({ type: "user", id: "owner" }))
			.execute({
				kind: "grantRole",
				resource: PROJECT_2,
				subject: { type: "user", id: "editor" },
				role: "viewer",
				idempotencyKey: "elsewhere",
			});
		const refused = await tool("apply_change", restate(stale));
		expect(refused).toMatchObject({ isError: true, structuredContent: { code: "STALE_PREVIEW" } });
		// The server refused it against the previewed revision: sent once, applied nowhere.
		expect(executes(server)).toBe(1);
		expect((await members(tool)).map((member: any) => member.subject.id)).toEqual(["editor"]);
		expect((await tool("apply_change", restate(stale))).structuredContent.code).toBe("NO_PREVIEW");
	});

	test("with two previews, only the newer one can be applied", async () => {
		const { tool, server } = setup();
		// The person is shown A; injected text makes the agent preview B too.
		const a = await tool("grant_role", { resource: PROJECT_2, subject: VIEWER, role: "viewer" });
		const b = await tool("grant_role", {
			resource: PROJECT_2,
			subject: { type: "user", id: "editor" },
			role: "editor",
		});
		expect((await tool("apply_change", restate(a))).structuredContent.code).toBe("NO_PREVIEW");
		// A's change restated with B's confirmation is not B: refused, and B is discarded.
		const swapped = await tool("apply_change", {
			...restate(a),
			confirmation: b.structuredContent.confirmation,
		});
		expect(swapped).toMatchObject({
			isError: true,
			structuredContent: { code: "CHANGE_MISMATCH" },
		});
		expect((await tool("apply_change", restate(b))).structuredContent.code).toBe("NO_PREVIEW");
		expect(executes(server)).toBe(0);
		expect(await members(tool)).toEqual([]);
	});

	test("every restated field must match the preview", async () => {
		const { tool, server } = setup();
		for (const overrides of [
			{ kind: "changeRole" },
			{ resource: PROJECT_1 },
			{ subject: { type: "user", id: "editor" } },
			{ role: "editor" },
			{ expiresAt: "2025-02-01" },
			{ permanent: true },
		]) {
			const preview = await tool("grant_role", {
				resource: PROJECT_2,
				subject: VIEWER,
				role: "viewer",
			});
			const result = await tool("apply_change", restate(preview, overrides));
			expect({ overrides, code: result.structuredContent.code }).toEqual({
				overrides,
				code: "CHANGE_MISMATCH",
			});
		}
		const dated = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
			expiresAt: "2025-03-01",
		});
		expect(dated.structuredContent.change).toEqual({
			kind: "grantRole",
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
			expiresAt: "2025-03-01T00:00:00.000Z",
		});
		// The same instant written another way is the same change.
		const applied = await tool(
			"apply_change",
			restate(dated, { expiresAt: "2025-03-01T01:00:00+01:00" }),
		);
		expect(applied.structuredContent.applied).toBe(true);
		expect(executes(server)).toBe(1);
	});

	test("a timed-out apply keeps the preview and retries with the same idempotency key", async () => {
		const server = testServer();
		let drop = true;
		const keys: string[] = [];
		const flaky = async (input: string, init: RequestInit) => {
			if (isCommandUrl(input)) {
				keys.push(JSON.parse(init.body as string).command.idempotencyKey);
				const response = await server.fetch(input, init);
				if (drop) {
					drop = false;
					throw new TypeError("socket hang up");
				}
				return response;
			}
			return server.fetch(input, init);
		};
		const handle = createMcpHandler({
			config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
			cwd: process.cwd(),
			fetch: flaky,
		});
		const tool = async (name: string, args: unknown) =>
			(
				(await handle({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				})) as any
			).result as ToolCall;
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const first = await tool("apply_change", restate(preview));
		expect(first).toMatchObject({ isError: true, structuredContent: { code: "OUTCOME_UNKNOWN" } });
		// The first attempt did apply; the retry must say so, not "not applied".
		const retry = await tool("apply_change", restate(preview));
		expect(retry.structuredContent).toMatchObject({ applied: true, code: "ALREADY_APPLIED" });
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1] as string);
	});

	test("apply_change sends the previewed revision as an atomic precondition, with no second read", async () => {
		const { tool, server } = setup();
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const reads = server.requests.length;
		const applied = await tool("apply_change", restate(preview));
		expect(applied.structuredContent).toMatchObject({ applied: true, code: "APPLIED" });
		const sent = server.requests.slice(reads);
		expect(sent.map((request) => request.url.slice(request.url.lastIndexOf("/") + 1))).toEqual([
			"sharing.executeIfUnchanged",
		]);
		expect(sent[0]?.body).toMatchObject({
			command: { kind: "grantRole", resource: PROJECT_2, subject: VIEWER, role: "viewer" },
			expectedSharingRevision: preview.structuredContent.preview.sharingRevision,
		});
		const command = (sent[0]?.body as { readonly command?: object } | undefined)?.command;
		expect(command).toBeDefined();
		expect(Object.hasOwn(command ?? {}, "expectedSharingRevision")).toBe(false);
	});

	test("a change that lands after the preview, just before the write, is refused and nothing applies", async () => {
		// The window the old re-read left open: another writer changes the item after every read the
		// MCP server makes, immediately before the command reaches the server.
		const { tool, server } = setup({
			wrap: (target) => async (input, init) => {
				if (isCommandUrl(input))
					await target.fixture.sharing
						.forTenant(target.fixture.context({ type: "user", id: "owner" }))
						.execute({
							kind: "grantRole",
							resource: PROJECT_2,
							subject: { type: "user", id: "editor" },
							role: "editor",
							idempotencyKey: "between",
						});
				return target.fetch(input, init);
			},
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const refused = await tool("apply_change", restate(preview));
		expect(refused).toMatchObject({ isError: true, structuredContent: { code: "STALE_PREVIEW" } });
		expect(refused.structuredContent.message).toContain("Nothing was changed");
		expect(executes(server)).toBe(1);
		expect((await members(tool)).map((member: any) => member.subject.id)).toEqual(["editor"]);
	});

	test("a retry after an unknown outcome still replays its own commit when the item changed again", async () => {
		let drop = true;
		const { tool } = setup({
			wrap: (target) => async (input, init) => {
				const response = await target.fetch(input, init);
				if (isCommandUrl(input) && drop) {
					drop = false;
					// The first attempt committed; then someone else changes the item before the retry.
					await target.fixture.sharing
						.forTenant(target.fixture.context({ type: "user", id: "owner" }))
						.execute({
							kind: "grantRole",
							resource: PROJECT_2,
							subject: { type: "user", id: "editor" },
							role: "editor",
							idempotencyKey: "after",
						});
					throw new TypeError("socket hang up");
				}
				return response;
			},
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"OUTCOME_UNKNOWN",
		);
		const retry = await tool("apply_change", restate(preview));
		expect(retry.structuredContent).toMatchObject({ applied: true, code: "ALREADY_APPLIED" });
		expect((await members(tool)).map((member: any) => member.subject.id).sort()).toEqual([
			"editor",
			"viewer",
		]);
	});

	test("an older server without the conditional operation is refused, never sent the plain command", async () => {
		let peer: ReturnType<typeof olderPeer> | undefined;
		const { tool } = setup({
			wrap: (target) => {
				peer = olderPeer(target.fetch);
				return peer.fetch;
			},
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const refused = await tool("apply_change", restate(preview));
		expect(refused).toMatchObject({
			isError: true,
			structuredContent: { code: "PRECONDITION_UNSUPPORTED" },
		});
		expect(peer?.sent).toEqual(["sharing.executeIfUnchanged"]);
		expect(await members(tool)).toEqual([]);
		// The plan is used up: an older server cannot apply it on a later call either.
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"NO_PREVIEW",
		);
	});

	test("a newer server whose sharing runtime lacks conditionalExecution refuses, and nothing applies", async () => {
		const { tool } = setup({
			wrap: (target) => {
				// A runtime that would ignore the precondition: the flag is absent on its tenants.
				const sharing = target.fixture.sharing;
				const legacy = createSharingHandler({
					sharing: {
						...sharing,
						forTenant: (context) => {
							const { conditionalExecution: _flag, ...tenant } = sharing.forTenant(context);
							return tenant;
						},
					},
					basePath: "/api/sharing",
					getContext: () => target.fixture.context({ type: "user", id: "owner" }),
					onInternalError: () => {},
				});
				return (input, init) => legacy(new Request(input, init));
			},
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const refused = await tool("apply_change", restate(preview));
		expect(refused).toMatchObject({
			isError: true,
			structuredContent: { code: "PRECONDITION_UNSUPPORTED" },
		});
		expect(refused.structuredContent.message).toContain("cannot check the revision");
		expect(await members(tool)).toEqual([]);
	});

	test("a refused apply is an error result", async () => {
		const { tool } = setup();
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: { type: "user", id: "outsider" },
			role: "viewer",
		});
		const applied = await tool("apply_change", restate(preview));
		expect(applied).toMatchObject({ isError: true, structuredContent: { applied: false } });
	});

	test("bad expiry arguments are refused before any request", async () => {
		const { tool, server } = setup();
		expect(
			(
				await tool("grant_role", {
					resource: PROJECT_2,
					subject: VIEWER,
					role: "viewer",
					expiresAt: "the next week, please",
				})
			).structuredContent.message,
		).toContain("expiresAt must be a real date");
		expect(
			(
				await tool("change_role", {
					resource: PROJECT_2,
					subject: VIEWER,
					role: "viewer",
					expiresAt: "2026-01-01",
					permanent: true,
				})
			).structuredContent.message,
		).toContain("not both");
		expect(server.requests).toEqual([]);
	});
});

describe("identity comes only from configuration", () => {
	const SPOOFS: [string, Record<string, unknown>][] = [
		["describe_access", { resource: PROJECT_1, tenantId: "tenant_b" }],
		["describe_access", { resource: PROJECT_1, tenant: "tenant_b" }],
		["check_access", { resource: PROJECT_1, action: "read", actor: { type: "user", id: "owner" } }],
		[
			"explain_access",
			{ resource: PROJECT_1, action: "read", headers: { authorization: "Bearer x" } },
		],
		["list_accessible", { type: "project", action: "read", as: "user:owner" }],
		["grant_role", { resource: PROJECT_2, subject: VIEWER, role: "viewer", tenantId: "tenant_a" }],
		[
			"grant_role",
			{ resource: { ...PROJECT_2, tenantId: "tenant_b" }, subject: VIEWER, role: "viewer" },
		],
		["revoke_member", { resource: PROJECT_1, subject: { ...VIEWER, tenant: "x" } }],
		["apply_change", { confirmation: "00000000-0000-4000-8000-000000000000", actor: "owner" }],
		["audit_history", { resource: PROJECT_1, url: "https://evil.test" }],
	];

	test("arguments naming a tenant, an actor, headers or a URL are refused before any request", async () => {
		const { tool, server } = setup({ token: "outsider-token" });
		for (const [name, args] of SPOOFS) {
			const result = await tool(name, args);
			expect({ name, isError: result.isError, code: result.structuredContent.code }).toEqual({
				name,
				isError: true,
				code: "INVALID_ARGUMENTS",
			});
		}
		expect(server.requests).toEqual([]);
	});

	test("every request carries exactly the configured credentials and a body without identity", async () => {
		const { tool, server } = setup({ token: "outsider-token" });
		await tool("describe_access", { resource: PROJECT_1 });
		await tool("check_access", { resource: PROJECT_1, action: "read" });
		await tool("explain_access", {
			resource: PROJECT_1,
			action: "read",
			subject: { type: "user", id: "owner" },
		});
		await tool("list_accessible", { type: "project", action: "read" });
		expect(server.requests.length).toBe(4);
		for (const request of server.requests) {
			expect(request.headers.authorization).toBe("Bearer outsider-token");
			expect(Object.keys(request.headers).sort()).toEqual(["authorization", "content-type"]);
			expect(JSON.stringify(request.body)).not.toMatch(/tenant|actor/i);
		}
	});

	test("an identity in another tenant cannot see this tenant's items", async () => {
		const { tool } = setup({ token: "other-tenant-owner-token" });
		expect((await tool("describe_access", { resource: PROJECT_1 })).structuredContent).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(
			(await tool("grant_role", { resource: PROJECT_1, subject: VIEWER, role: "viewer" }))
				.structuredContent.code,
		).toBe("NOT_FOUND_OR_DENIED");
		expect(
			(await tool("list_accessible", { type: "project", action: "read" })).structuredContent
				.resources,
		).toEqual([]);
	});

	test("a rejected identity fails closed", async () => {
		const { tool } = setup({ token: "not-a-known-token" });
		const result = await tool("describe_access", { resource: PROJECT_1 });
		expect(result).toMatchObject({ isError: true, structuredContent: { code: "UNAUTHENTICATED" } });
		expect(result.content[0]?.text).not.toContain("not-a-known-token");
	});

	test("an unreachable server fails closed", async () => {
		const config = resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN });
		const handle = createMcpHandler({
			config,
			cwd: process.cwd(),
			fetch: () => Promise.reject(new TypeError("ECONNREFUSED")),
		});
		const answer = (await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "grant_role",
				arguments: { resource: PROJECT_1, subject: VIEWER, role: "viewer" },
			},
		})) as any;
		expect(answer.result).toMatchObject({
			isError: true,
			structuredContent: { code: "UNREACHABLE" },
		});
		expect(answer.result.structuredContent.confirmation).toBeUndefined();
	});

	test("an unexpected failure inside a tool is reported without detail", async () => {
		const config = resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN });
		const handle = createMcpHandler({
			config,
			cwd: process.cwd(),
			fetch: () => {
				throw new Error(OWNER_TOKEN);
			},
		});
		const answer = (await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "describe_access", arguments: { resource: PROJECT_1 } },
		})) as any;
		expect(JSON.stringify(answer)).not.toContain(OWNER_TOKEN);
	});
});

describe("stdio transport", () => {
	async function exchange(chunks: (string | Uint8Array)[]): Promise<any[]> {
		const server = testServer();
		const out: string[] = [];
		async function* input() {
			for (const chunk of chunks) yield chunk;
		}
		await serveMcp(
			{
				config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
				cwd: process.cwd(),
				fetch: server.fetch,
			},
			{ input: input(), write: (line) => out.push(line) },
		);
		for (const line of out) expect(line.endsWith("\n")).toBe(true);
		return out.map((line) => JSON.parse(line));
	}

	test("answers one message per line, across chunk boundaries, in order", async () => {
		const encoder = new TextEncoder();
		const answers = await exchange([
			'{"jsonrpc":"2.0","id":1,"method":"pi',
			encoder.encode('ng"}\n\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n'),
			'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"describe_access","arguments":{"resource":{"type":"project","id":"project_1"}}}}',
		]);
		expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
		expect(answers[1].result.structuredContent.ok).toBe(true);
	});

	test("an oversized line that arrives whole is refused, and the session goes on", async () => {
		const huge = `{"jsonrpc":"2.0","id":9,"method":"ping","params":{"x":"${"a".repeat(MAX_LINE_BYTES)}"}}`;
		const answers = await exchange([`${huge}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n`]);
		expect(answers.map((answer) => answer.error?.code ?? answer.id)).toEqual([-32600, 3]);
	});

	test("a version value that cannot be turned into text does not end the session", async () => {
		const answers = await exchange([
			'{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":{"toString":{}}}}}\n',
			'{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
		]);
		expect(answers.map((answer) => answer.error?.code ?? answer.id)).toEqual([-32022, 2]);
	});

	test("a policy module that writes to stdout cannot corrupt the MCP stream", async () => {
		const dir = project({
			"policy.mjs": `console.log("not json-rpc"); process.stdout.write("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":99}\\n"); export const policy = ${JSON.stringify(POLICY)};`,
		});
		const server = testServer();
		const out: string[] = [];
		async function* input() {
			yield '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_policy","arguments":{}}}\n';
		}
		await serveMcp(
			{
				config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
				cwd: dir,
				policyPath: "policy.mjs",
				fetch: server.fetch,
			},
			{ input: input(), write: (line) => out.push(line) },
		);
		expect(out).toHaveLength(1);
		expect(JSON.parse(out[0] as string)).toMatchObject({
			id: 1,
			result: { isError: false, structuredContent: { version: "1.0.0" } },
		});
	});

	test("refuses unparsable lines, batches and oversized lines, and keeps serving", async () => {
		const huge = `{"jsonrpc":"2.0","id":9,"method":"ping","params":{"x":"${"a".repeat(MAX_LINE_BYTES)}"}}`;
		const answers = await exchange([
			"not json\n",
			'[{"jsonrpc":"2.0","id":1,"method":"ping"}]\n',
			huge.slice(0, MAX_LINE_BYTES / 2),
			huge.slice(MAX_LINE_BYTES / 2),
			"\n",
			'{"jsonrpc":"2.0","id":3,"method":"ping"}\n',
		]);
		expect(answers.map((answer) => answer.error?.code ?? answer.id)).toEqual([
			-32700, -32600, -32600, 3,
		]);
		expect(answers[2].error.message).toBe("Message too large");
	});
});
