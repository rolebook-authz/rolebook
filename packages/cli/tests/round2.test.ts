import { describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedResource } from "@rolebook/core";
import { applyChange, type ChangePreview } from "../src/changes.js";
import { createExclusive } from "../src/commands/init.js";
import { resolveServerConfig } from "../src/config.js";
import { createMcpHandler } from "../src/mcp/server.js";
import { loadPolicy } from "../src/policy-file.js";
import type { Client } from "../src/remote.js";
import { START, TENANT } from "./fixture.js";
import { BASE_URL, confirmed, env, isCommandUrl, OWNER_TOKEN, run, testServer } from "./harness.js";
import { POLICY, project } from "./temp.js";

const DATA = JSON.stringify(POLICY);
const caseInsensitive = (() => {
	const probe = mkdtempSync(join(tmpdir(), "rolebook-cli-case-"));
	try {
		writeFileSync(join(probe, "Probe"), "");
		return existsSync(join(probe, "probe"));
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
})();

describe("policy modules", () => {
	test("a .env file beside the module is not loaded into it, and the token is not passed", async () => {
		const dir = project({
			".env": `ROLEBOOK_TOKEN=${OWNER_TOKEN}\nOTHER_SECRET=s3cret\n`,
			"policy.mjs": `export const policy = { ...${DATA}, version: [process.env.ROLEBOOK_TOKEN ?? "none", process.env.OTHER_SECRET ?? "none", process.cwd()].join("|") };`,
		});
		const previous = process.env.ROLEBOOK_TOKEN;
		process.env.ROLEBOOK_TOKEN = OWNER_TOKEN;
		try {
			const policy = await loadPolicy("policy.mjs", dir);
			const [token, other, cwd] = (policy.version as string).split("|");
			expect(token).toBe("none");
			expect(other).toBe("none");
			expect(cwd).not.toBe(dir);
		} finally {
			if (previous === undefined) delete process.env.ROLEBOOK_TOKEN;
			else process.env.ROLEBOOK_TOKEN = previous;
		}
	});

	test("relative imports still resolve from the module's own directory", async () => {
		const dir = project({
			"parts/roles.mjs": `export const roles = ${JSON.stringify(POLICY.roles)};`,
			"policy.mjs": `import { roles } from "./parts/roles.mjs";\nexport const policy = { ...${DATA}, roles };`,
		});
		expect(Object.keys((await loadPolicy("policy.mjs", dir)).roles).sort()).toEqual([
			"editor",
			"viewer",
		]);
	});

	test("a helper process the module starts is killed with it", async () => {
		const dir = project({
			"policy.mjs": `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore", 3] });
writeFileSync(new URL("./helper.pid", import.meta.url), String(helper.pid));
export const policy = ${DATA};`,
		});
		// Under Bun the child closes on exit; under Node the helper holds the pipe until the timeout
		// (bin.test.ts covers that case). Either way the helper must not survive.
		await loadPolicy("policy.mjs", dir, undefined, { timeoutMs: 1500 }).catch(() => undefined);
		const pid = Number(readFileSync(join(dir, "helper.pid"), "utf8"));
		await Bun.sleep(100);
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("a module that never finishes loading times out", async () => {
		const dir = project({ "policy.mjs": "await new Promise(() => {}); export const policy = {};" });
		await expect(
			loadPolicy("policy.mjs", dir, undefined, { timeoutMs: 500 }),
		).rejects.toMatchObject({
			message: "policy.mjs did not finish within 500 ms",
		});
	});

	test("only a plain object is accepted as the exported policy", async () => {
		const dir = project({
			"class.mjs": `class P { constructor() { Object.assign(this, ${DATA}); } }\nexport const policy = new P();`,
			"tojson.mjs": `export const policy = { toJSON: () => (${DATA}) };`,
			"nested.mjs": `export const policy = { ...${DATA}, toJSON() { return ${DATA}; } };`,
		});
		for (const file of ["class.mjs", "tojson.mjs", "nested.mjs"]) {
			await expect(loadPolicy(file, dir)).rejects.toMatchObject({
				code: "POLICY_INVALID",
				message: expect.stringContaining("is not a valid policy"),
			});
		}
	});

	test("a module that imports @rolebook/core where it is not installed reports the missing package", async () => {
		const dir = project({
			"policy.mjs": `import { definePolicy } from "@rolebook/core";\nexport const policy = definePolicy(${DATA});`,
		});
		const result = await run(["policy", "diff", "policy.mjs", "policy.mjs"], { cwd: dir });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("needs @rolebook/core, which is not installed");
		expect(existsSync(join(dir, ".env"))).toBe(false);
	});
});

describe("unknown outcomes", () => {
	const PROJECT_2 = { type: "project", id: "project_2" };
	const VIEWER = { type: "user", id: "viewer" };
	const OWNER = { type: "user", id: "owner" };
	const UNCERTAIN_RETRY =
		"Access to project:project_2 changed after the preview. This retry changed nothing. The earlier attempt's outcome is still unknown. Check current access with describe_access before previewing again.";
	const FIRST_SEND_STALE =
		"Access to project:project_2 changed after the preview. Nothing was changed; preview it again";

	/** Every viewer grant the server ever committed on project_2, across deletions of the item. */
	const viewerGrants = (server: ReturnType<typeof testServer>) =>
		server.fixture.adapter
			.readAudit()
			.filter(
				(event) =>
					event.resourceId === PROJECT_2.id &&
					event.action === "member.granted" &&
					event.subject?.id === VIEWER.id,
			);

	const memberIds = async (server: ReturnType<typeof testServer>) => {
		const access = await server.fixture.sharing
			.forTenant(server.fixture.context(OWNER))
			.describeAccess({ resource: PROJECT_2 });
		return access.ok ? access.access.members.map((member) => member.subject.id) : access.code;
	};

	function session(
		execute: (forward: () => Promise<Response>, attempt: number) => Promise<Response>,
		describeFails: (count: number) => boolean = () => false,
		now?: () => number,
	) {
		const server = testServer();
		let attempts = 0;
		let describes = 0;
		const keys: string[] = [];
		const revisions: string[] = [];
		const fetch = async (input: string, init: RequestInit) => {
			if (isCommandUrl(input)) {
				attempts += 1;
				const body = JSON.parse(init.body as string);
				keys.push(body.command.idempotencyKey);
				revisions.push(body.expectedSharingRevision);
				return execute(() => server.fetch(input, init), attempts);
			}
			if (input.endsWith("sharing.describeAccessDetails")) {
				describes += 1;
				if (describeFails(describes)) throw new TypeError("connection reset");
			}
			return server.fetch(input, init);
		};
		const handle = createMcpHandler({
			config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
			cwd: process.cwd(),
			fetch,
			...(now === undefined ? {} : { now }),
		});
		const tool = async (name: string, args: unknown) =>
			(
				(await handle({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				})) as any
			).result as { structuredContent: Record<string, any>; isError: boolean };
		const restate = (preview: { structuredContent: Record<string, any> }) => ({
			confirmation: preview.structuredContent.confirmation,
			...preview.structuredContent.change,
		});
		return { server, tool, restate, keys, revisions, fetch, describes: () => describes };
	}

	const gateway = () => new Response("<html>502 Bad Gateway</html>", { status: 502 });
	const contract500 = () =>
		new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Internal error" } }), {
			status: 500,
			headers: { "content-type": "application/json" },
		});
	const malformed200 = () => new Response('{"ok":true', { status: 200 });

	for (const [label, answer] of [
		["a gateway 502", gateway],
		["a contract 500", contract500],
		["a malformed 200", malformed200],
	] as const) {
		test(`${label} after the change was applied is an unknown outcome, and the retry finds it applied`, async () => {
			const { tool, restate, server, keys, revisions } = session(async (forward, attempt) => {
				const response = await forward();
				return attempt === 1 ? answer() : response;
			});
			const preview = await tool("grant_role", {
				resource: PROJECT_2,
				subject: VIEWER,
				role: "viewer",
			});
			const first = await tool("apply_change", restate(preview));
			expect(first.structuredContent.code).toBe("OUTCOME_UNKNOWN");
			// The first attempt moved the revision; the retry, still conditional on the previewed one,
			// is answered by the replay of its own commit.
			const retry = await tool("apply_change", restate(preview));
			expect(retry.structuredContent).toMatchObject({ applied: true, code: "ALREADY_APPLIED" });
			expect(keys[0]).toBe(keys[1] as string);
			expect(revisions).toEqual([
				preview.structuredContent.preview.sharingRevision,
				preview.structuredContent.preview.sharingRevision,
			]);
			expect(viewerGrants(server)).toHaveLength(1);
			expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
				"NO_PREVIEW",
			);
		});
	}

	test("a 4xx contract refusal is definite, and the preview is used up", async () => {
		const { tool, restate } = session(
			async () =>
				new Response(JSON.stringify({ error: { code: "INVALID_REQUEST", message: "no" } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		);
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"INVALID_REQUEST",
		);
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"NO_PREVIEW",
		);
	});

	test("apply_change does not read the item again: the server checks the revision", async () => {
		// A read that would fail is never made, so it cannot stand between the preview and the write.
		const { tool, restate, keys, describes } = session(
			(forward) => forward(),
			(count) => count === 2,
		);
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		const applied = await tool("apply_change", restate(preview));
		expect(applied.structuredContent).toMatchObject({ applied: true, code: "APPLIED" });
		expect(keys).toHaveLength(1);
		expect(describes()).toBe(1);
	});

	test("a retry whose item changed meanwhile is refused, and the first attempt stays unknown", async () => {
		const { tool, restate, server, keys } = session(async (forward, attempt) => {
			// The first attempt never reaches the server; the retry does.
			if (attempt === 1) throw new TypeError("socket hang up");
			return forward();
		});
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"OUTCOME_UNKNOWN",
		);
		await server.fixture.sharing.forTenant(server.fixture.context(OWNER)).execute({
			kind: "grantRole",
			resource: PROJECT_2,
			subject: { type: "user", id: "editor" },
			role: "editor",
			idempotencyKey: "elsewhere",
		});
		const retry = await tool("apply_change", restate(preview));
		expect(retry).toMatchObject({
			isError: true,
			structuredContent: { code: "STALE_PREVIEW", message: UNCERTAIN_RETRY },
		});
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1] as string);
		expect(viewerGrants(server)).toHaveLength(0);
		expect(await memberIds(server)).toEqual(["editor"]);
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"NO_PREVIEW",
		);
		expect(keys).toHaveLength(2);
	});

	test("a retry after the item was deleted and created again does not deny the grant that committed", async () => {
		const answers: unknown[] = [];
		let clock = 0;
		const { tool, restate, server, keys } = session(
			async (forward, attempt) => {
				const response = await forward();
				answers.push(await response.clone().json());
				// The first attempt commits, and its reply is lost.
				if (attempt === 1) throw new TypeError("socket hang up");
				return response;
			},
			undefined,
			() => clock,
		);
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"OUTCOME_UNKNOWN",
		);
		expect(answers).toEqual([expect.objectContaining({ ok: true, code: "APPLIED" })]);
		expect(await memberIds(server)).toEqual(["viewer"]);

		// The replay record goes with the item, so the server can no longer recognise the retry.
		const { adapter } = server.fixture;
		expect(
			await adapter.resourceDeleted({
				tenantId: TENANT,
				resourceId: PROJECT_2.id,
				actor: OWNER,
				occurredAt: START,
				idempotencyKey: "delete-project-2",
			}),
		).toBe("applied");
		adapter.seed({
			tenantId: TENANT,
			resourceId: PROJECT_2.id,
			resource: trustedResource(PROJECT_2, [], { visibility: "private" }),
			owner: OWNER,
			createdAt: START,
		});

		// Still within the ten minutes the preview is kept for.
		clock = 9 * 60 * 1000;
		const retry = await tool("apply_change", restate(preview));
		expect(retry).toMatchObject({
			isError: true,
			structuredContent: { code: "STALE_PREVIEW", message: UNCERTAIN_RETRY },
		});
		expect(answers[1]).toMatchObject({ ok: false, code: "SHARING_REVISION_CHANGED" });
		expect(keys).toHaveLength(2);
		expect(keys[0]).toBe(keys[1] as string);
		// One grant on the deleted item, none on the new one.
		expect(viewerGrants(server).map((event) => event.idempotencyKey)).toEqual([keys[0] as string]);
		expect(await memberIds(server)).toEqual([]);
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"NO_PREVIEW",
		);
		expect(keys).toHaveLength(2);
	});

	test("a stale first send says that nothing was changed, and uses up the preview", async () => {
		const { tool, restate, server, keys } = session((forward) => forward());
		const preview = await tool("grant_role", {
			resource: PROJECT_2,
			subject: VIEWER,
			role: "viewer",
		});
		await server.fixture.sharing.forTenant(server.fixture.context(OWNER)).execute({
			kind: "grantRole",
			resource: PROJECT_2,
			subject: { type: "user", id: "editor" },
			role: "editor",
			idempotencyKey: "elsewhere",
		});
		expect(await tool("apply_change", restate(preview))).toMatchObject({
			isError: true,
			structuredContent: { code: "STALE_PREVIEW", message: FIRST_SEND_STALE },
		});
		expect(viewerGrants(server)).toHaveLength(0);
		expect((await tool("apply_change", restate(preview))).structuredContent.code).toBe(
			"NO_PREVIEW",
		);
		expect(keys).toHaveLength(1);
	});

	test("a stale send exits 1, on the first send and on a retry", async () => {
		const stale = {
			execute: async () => ({ ok: false, code: "SHARING_REVISION_CHANGED" }),
		} as unknown as Client;
		const preview: ChangePreview = {
			change: { kind: "grantRole", resource: PROJECT_2, subject: VIEWER, role: "viewer" },
			sharingRevision: "1",
			before: null,
			after: { role: "viewer" },
			summary: "",
			warnings: [],
		};
		for (const [retry, message] of [
			[false, FIRST_SEND_STALE],
			[true, UNCERTAIN_RETRY],
		] as const) {
			await expect(applyChange(stale, preview, "key", retry)).rejects.toMatchObject({
				code: "STALE_PREVIEW",
				exitCode: 1,
				message,
			});
		}
	});

	test("the CLI reports a 5xx on the change as an unknown outcome", async () => {
		const { fetch } = session(async (forward) => {
			await forward();
			return contract500();
		});
		const result = await confirmed(
			[
				"access",
				"grant",
				"--resource",
				"project:project_2",
				"--subject",
				"user:viewer",
				"--role",
				"viewer",
			],
			{ env: env(), fetch },
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("may or may not have been applied");
	});
});

describe("answers checked field by field", () => {
	function answering(body: unknown) {
		return async () =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
	}
	const explanation = (field?: string) => ({
		ok: true,
		code: "EXPLAINED",
		explanation: {
			schema: "rolebook-inspection",
			version: 1,
			inspectionId: "0".repeat(32),
			mode: "current-state",
			evaluatedAt: 0,
			resource: { type: "project", id: "project_1" },
			target: { type: "user", id: "ada" },
			action: "read",
			...(field === undefined ? {} : { field }),
			sharingRevision: "1",
			policyDigest: "a".repeat(64),
			redactionVersion: 1,
			capture: { consistency: "captured-inputs" },
			decision: {
				allowed: true,
				code: "ALLOWED",
				permission: "project:read",
				matched: { effect: "allow", role: "project_viewer", permission: "project:read" },
				trace: [],
				traceTruncated: false,
				conditionTraceTruncated: false,
			},
		},
	});
	const explain = [
		"explain",
		"--resource",
		"project:project_1",
		"--action",
		"read",
		"--subject",
		"user:ada",
	];

	test("an explanation for another field, or for one field when the whole item was asked, is refused", async () => {
		for (const [extra, body] of [
			[["--field", "title"], explanation("budget")],
			[[], explanation("title")],
			[["--field", "title"], explanation()],
		] as const) {
			const result = await run([...explain, ...extra], { env: env(), fetch: answering(body) });
			expect({ extra, code: result.code, stdout: result.stdout }).toEqual({
				extra,
				code: 2,
				stdout: "",
			});
		}
		expect(
			(
				await run([...explain, "--field", "title"], {
					env: env(),
					fetch: answering(explanation("title")),
				})
			).code,
		).toBe(0);
	});

	test("history events about another resource are refused", async () => {
		const event = (resourceId: string) => ({
			id: "e1",
			tenantId: "tenant_a",
			resourceType: "project",
			resourceId,
			actor: { type: "user", id: "owner" },
			action: "member.granted",
			occurredAt: "2025-01-01T00:00:00.000Z",
		});
		const page = (events: unknown[]) => ({
			ok: true,
			code: "LISTED",
			page: { resource: { type: "project", id: "project_1" }, events, exhausted: true },
		});
		const history = ["access", "history", "--resource", "project:project_1"];
		const bad = await run(history, {
			env: env(),
			fetch: answering(page([event("project_1"), event("secret_project")])),
		});
		expect(bad.code).toBe(2);
		expect(bad.stdout).toBe("");
		expect(
			(await run(history, { env: env(), fetch: answering(page([event("project_1")])) })).code,
		).toBe(0);
	});
});

describe("init writes", () => {
	const ops = (link: (from: string, to: string) => Promise<void>, name = () => "fixed") => ({
		link,
		temporaryName: name,
	});
	const fail = (code: string) => async () => {
		throw Object.assign(new Error(code), { code });
	};

	test("without hard links, the file is created directly and the temporary file removed", async () => {
		const dir = project({});
		for (const code of ["EPERM", "ENOTSUP", "EOPNOTSUPP"]) {
			const path = join(dir, `${code}.ts`);
			expect(await createExclusive(path, "contents", ops(fail(code)))).toBe("created");
			expect(readFileSync(path, "utf8")).toBe("contents");
		}
		expect(readdirSync(dir).sort()).toEqual(["ENOTSUP.ts", "EOPNOTSUPP.ts", "EPERM.ts"]);
		// Without links, an existing file is still never replaced.
		expect(await createExclusive(join(dir, "EPERM.ts"), "other", ops(fail("EPERM")))).toBe(
			"exists",
		);
		expect(readFileSync(join(dir, "EPERM.ts"), "utf8")).toBe("contents");
	});

	test("a failure after the temporary file was written leaves nothing, and a retry writes the file", async () => {
		const dir = project({});
		const path = join(dir, "policy.ts");
		await expect(createExclusive(path, "contents", ops(fail("EIO")))).rejects.toMatchObject({
			code: "WRITE_FAILED",
		});
		expect(readdirSync(dir)).toEqual([]);
		expect(await createExclusive(path, "contents")).toBe("created");
		expect(readdirSync(dir)).toEqual(["policy.ts"]);
	});

	test("a temporary name that already exists is someone else's file, and is left alone", async () => {
		const dir = project({ ".policy.ts.fixed.tmp": "not ours" });
		await expect(
			createExclusive(join(dir, "policy.ts"), "contents", ops(link)),
		).rejects.toMatchObject({
			code: "WRITE_FAILED",
		});
		expect(readFileSync(join(dir, ".policy.ts.fixed.tmp"), "utf8")).toBe("not ours");
	});

	// Runs only on a case-insensitive file system, such as the macOS default; Linux CI skips it.
	test.skipIf(!caseInsensitive)(
		"a Src directory on a case-insensitive file system (macOS) is used, not refused",
		async () => {
			const dir = project({ "package.json": {}, "Src/index.ts": "" });
			const result = await run(["init"], { cwd: dir });
			expect(result.code).toBe(0);
			expect(existsSync(join(dir, "Src", "authz", "policy.ts"))).toBe(true);
		},
	);
});

describe("output hygiene", () => {
	test("the MCP frame itself carries no raw control or direction characters", async () => {
		const { serveMcp, MAX_LINE_BYTES } = await import("../src/mcp/server.js");
		const rlo = String.fromCodePoint(0x202e);
		const tag = String.fromCodePoint(0xe0041);
		const out: string[] = [];
		async function* input() {
			yield `${JSON.stringify({ jsonrpc: "2.0", id: `a${rlo}b${tag}`, method: "nope" })}\n`;
			yield `${" ".repeat(MAX_LINE_BYTES + 1)}\n`;
		}
		await serveMcp(
			{
				config: resolveServerConfig({ ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN }),
				cwd: process.cwd(),
			},
			{ input: input(), write: (line) => out.push(line) },
		);
		expect(out.join("")).not.toContain(rlo);
		expect(out.join("")).not.toContain(tag);
		const [first, second] = out.map((line) => JSON.parse(line));
		expect(first.id).toBe(`a${rlo}b${tag}`);
		expect(first.error.code).toBe(-32601);
		// A line of nothing but spaces is still held to the size limit.
		expect(second.error.message).toBe("Message too large");
	});

	test("zero-width, separator and tag characters are shown as escapes in text", async () => {
		const { safeText } = await import("../src/safe.js");
		const hidden = [0x200b, 0x2028, 0x2061, 0x206a, 0xfeff, 0xe0041]
			.map((code) => String.fromCodePoint(code))
			.join("");
		expect(safeText(`a${hidden}b`)).toBe(
			"a\\u{200b}\\u{2028}\\u{2061}\\u{206a}\\u{feff}\\u{e0041}b",
		);
	});
});

describe("init directories", () => {
	// Root ignores directory permissions.
	test.skipIf(process.getuid?.() === 0)(
		"a directory that cannot be created is a clean error",
		async () => {
			const dir = project({ "package.json": {} });
			chmodSync(dir, 0o500);
			try {
				const result = await run(["init"], { cwd: dir });
				expect(result.code).toBe(2);
				expect(result.stderr).toContain("Could not create lib");
			} finally {
				chmodSync(dir, 0o700);
			}
		},
	);
});
