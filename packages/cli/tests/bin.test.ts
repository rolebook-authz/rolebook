import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { OWNER_TOKEN, testServer } from "./harness.js";

/**
 * The built binary, run by Node as a user's shell would run it, against an in-memory Sharing server
 * on a real loopback HTTP port. `bun run build` comes first, as in the package's verify script.
 */
const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const NODE = process.env.ROLEBOOK_TEST_NODE ?? "node";

let server: ReturnType<typeof Bun.serve>;
let backend: ReturnType<typeof testServer>;
let url: string;

beforeAll(() => {
	if (!existsSync(BIN)) throw new Error("dist/bin.js is missing: run bun run build first");
	backend = testServer();
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => backend.handler(request),
	});
	url = `http://127.0.0.1:${server.port}/api/sharing`;
});

afterAll(() => {
	server.stop(true);
});

async function rolebook(args: string[], env: Record<string, string> = {}, stdin?: string) {
	const child = Bun.spawn([NODE, BIN, ...args], {
		env: { PATH: process.env.PATH ?? "", ROLEBOOK_URL: url, ROLEBOOK_TOKEN: OWNER_TOKEN, ...env },
		stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { code, stdout, stderr };
}

/** Preview, then apply with --confirm and the revision the preview printed. */
async function confirmedBin(args: string[]) {
	const preview = await rolebook([...args, "--json"]);
	const revision = JSON.parse(preview.stdout).confirm as string;
	return rolebook([...args, "--confirm", revision]);
}

describe("the rolebook binary", () => {
	test("runs --version and --help", async () => {
		expect(await rolebook(["--version"])).toEqual({
			code: 0,
			stdout: `${manifest.version}\n`,
			stderr: "",
		});
		expect((await rolebook(["--help"])).stdout).toContain("policy diff");
	});

	test("reads and changes access over HTTP", async () => {
		const describe = await rolebook(["access", "describe", "--resource", "project:project_1"]);
		expect(describe.code).toBe(0);
		expect(describe.stdout).toContain("Owner: user:owner");
		const preview = await rolebook([
			"access",
			"grant",
			"--resource",
			"project:project_2",
			"--subject",
			"user:viewer",
			"--role",
			"viewer",
		]);
		expect(preview.stdout).toContain("Nothing was changed");
		const unchanged = await rolebook([
			"access",
			"describe",
			"--resource",
			"project:project_2",
			"--json",
		]);
		expect(JSON.parse(unchanged.stdout).access.members).toEqual([]);
		const applied = await confirmedBin([
			"access",
			"grant",
			"--resource",
			"project:project_2",
			"--subject",
			"user:viewer",
			"--role",
			"viewer",
		]);
		expect(applied.code).toBe(0);
		const changed = await rolebook([
			"access",
			"describe",
			"--resource",
			"project:project_2",
			"--json",
		]);
		expect(
			JSON.parse(changed.stdout).access.members.map((member: { role: string }) => member.role),
		).toEqual(["viewer"]);
		const explained = await rolebook([
			"explain",
			"--resource",
			"project:project_2",
			"--action",
			"read",
			"--subject",
			"user:viewer",
		]);
		expect(explained.stdout).toContain("ALLOWED");
	});

	test("a session cookie or a custom header identifies the caller end to end", async () => {
		const cookie = await rolebook(["access", "describe", "--resource", "project:project_1"], {
			ROLEBOOK_TOKEN: "",
			ROLEBOOK_COOKIE: `theme=dark; session=${OWNER_TOKEN}`,
		});
		expect(cookie.code).toBe(0);
		expect(cookie.stdout).toContain("Owner: user:owner");
		const header = await rolebook(
			["access", "check", "--resource", "project:project_1", "--action", "read"],
			{
				ROLEBOOK_TOKEN: "",
				ROLEBOOK_HEADERS: JSON.stringify({ "x-session": "viewer-token" }),
			},
		);
		expect(header.code).toBe(0);
		const outsider = await rolebook(
			["access", "check", "--resource", "project:project_1", "--action", "read"],
			{
				ROLEBOOK_TOKEN: "",
				ROLEBOOK_COOKIE: "session=outsider-token",
			},
		);
		expect(outsider.code).toBe(1);
	});

	const nodeMajor = Number(
		Bun.spawnSync([NODE, "-p", "process.versions.node"]).stdout.toString().split(".")[0],
	);
	// Node strips TypeScript types by default from 23.6; older Node cannot load a .ts policy at all.
	test.skipIf(!(nodeMajor >= 24))(
		"compares a TypeScript policy under Node, in a process without the token",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "rolebook-bin-ts-"));
			const policy = {
				resources: { project: { actions: ["read"] } },
				roles: {
					viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
				},
			};
			writeFileSync(join(dir, "a.json"), JSON.stringify({ ...policy, version: "no token" }));
			writeFileSync(
				join(dir, "b.ts"),
				`const policy: Record<string, unknown> = ${JSON.stringify(policy)};\npolicy.version = process.env.ROLEBOOK_TOKEN ?? "no token";\nexport { policy };\n`,
			);
			const child = Bun.spawn([NODE, BIN, "policy", "diff", "a.json", "b.ts"], {
				cwd: dir,
				env: { PATH: process.env.PATH ?? "", ROLEBOOK_TOKEN: OWNER_TOKEN },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			expect({ code, stdout }).toEqual({ code: 0, stdout: "a.json and b.ts are identical.\n" });
		},
	);

	test("under Node, a helper holding the answer pipe open does not delay a complete answer", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-bin-hang-"));
		writeFileSync(
			join(dir, "policy.mjs"),
			`import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore", 3] });
export const policy = { resources: { p: { actions: ["r"] } }, roles: { v: { scope: "p", rules: [{ effect: "allow", permission: "p:r" }] } } };
`,
		);
		const script = join(dir, "load.mjs");
		writeFileSync(
			script,
			`import { loadPolicy } from ${JSON.stringify(fileURLToPath(new URL("../dist/policy-file.js", import.meta.url)))};
const started = Date.now();
const outcome = await loadPolicy("policy.mjs", ${JSON.stringify(dir)}, undefined, { timeoutMs: 10000 }).then(() => "resolved", (error) => error.message);
console.log(JSON.stringify({ outcome, ms: Date.now() - started }));
`,
		);
		const child = Bun.spawn([NODE, script], { stdout: "pipe", stderr: "pipe" });
		const result = JSON.parse(await new Response(child.stdout).text());
		expect(await child.exited).toBe(0);
		expect(result.outcome).toBe("resolved");
		expect(result.ms).toBeLessThan(1500);
	}, 20_000);

	test("a policy module's own output never reaches the binary's stdout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rolebook-bin-noisy-"));
		const policy = {
			resources: { p: { actions: ["r"] } },
			roles: { v: { scope: "p", rules: [{ effect: "allow", permission: "p:r" }] } },
		};
		writeFileSync(join(dir, "package.json"), "{}");
		writeFileSync(
			join(dir, "noisy.mjs"),
			`console.log("NOISE-OUT"); console.error("NOISE-ERR"); process.stdout.write("NOISE-RAW\\n");\nexport const policy = ${JSON.stringify(policy)};\n`,
		);
		const child = Bun.spawn([NODE, BIN, "doctor", "--policy", "noisy.mjs", "--json"], {
			cwd: dir,
			env: { PATH: process.env.PATH ?? "" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(stdout + stderr).not.toContain("NOISE");
		expect(
			JSON.parse(stdout).checks.find((check: { id: string }) => check.id === "policy").status,
		).toBe("ok");
	});

	test("fails closed with a wrong token or an unreachable server", async () => {
		const wrong = await rolebook(["access", "describe", "--resource", "project:project_1"], {
			ROLEBOOK_TOKEN: "nope",
		});
		expect(wrong.code).toBe(2);
		expect(wrong.stderr).toContain("HTTP 401");
		const down = await rolebook(["access", "describe", "--resource", "project:project_1"], {
			ROLEBOOK_URL: "http://127.0.0.1:9/api/sharing",
		});
		expect(down.code).toBe(2);
		expect(down.stderr).toBe("rolebook: Could not reach the Rolebook server\n");
	});

	test("serves MCP over stdio and applies a change only after confirmation", async () => {
		const call = (id: number, name: string, args: unknown) =>
			JSON.stringify({
				jsonrpc: "2.0",
				id,
				method: "tools/call",
				params: { name, arguments: args },
			});
		const first = await rolebook(
			["mcp"],
			{},
			[
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-11-25",
						capabilities: {},
						clientInfo: { name: "test", version: "1" },
					},
				}),
				JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
				call(2, "revoke_member", {
					resource: { type: "project", id: "project_1" },
					subject: { type: "user", id: "viewer" },
				}),
				call(3, "revoke_member", {
					resource: { type: "project", id: "project_1" },
					subject: { type: "user", id: "viewer" },
					tenantId: "tenant_b",
				}),
			]
				.map((line) => `${line}\n`)
				.join(""),
		);
		expect(first.code).toBe(0);
		const answers = first.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(answers.map((answer) => answer.id)).toEqual([1, 2, 3]);
		expect(answers[1].result.structuredContent.applied).toBe(false);
		expect(answers[2].result.isError).toBe(true);
		const stillThere = await rolebook([
			"access",
			"describe",
			"--resource",
			"project:project_1",
			"--json",
		]);
		expect(
			JSON.parse(stillThere.stdout).access.members.map(
				(member: { subject: { id: string } }) => member.subject.id,
			),
		).toContain("viewer");
		// A confirmation lives only in the process that previewed it.
		const elsewhere = await rolebook(
			["mcp"],
			{},
			`${call(1, "apply_change", {
				confirmation: answers[1].result.structuredContent.confirmation,
				...answers[1].result.structuredContent.change,
			})}\n`,
		);
		expect(JSON.parse(elsewhere.stdout).result.structuredContent.code).toBe("NO_PREVIEW");
		expect(first.stdout + elsewhere.stdout).not.toContain(OWNER_TOKEN);
	});

	test("--read-only omits write tools on the stdio transport", async () => {
		const result = await rolebook(
			["mcp", "--read-only"],
			{},
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
		);
		expect(result.code).toBe(0);
		const names = JSON.parse(result.stdout).result.tools.map(
			(entry: { name: string }) => entry.name,
		);
		expect(names).toContain("check_access");
		expect(names).not.toContain("apply_change");
	});

	test("an interactive MCP session previews, then applies on confirmation", async () => {
		const child = Bun.spawn([NODE, BIN, "mcp"], {
			env: { PATH: process.env.PATH ?? "", ROLEBOOK_URL: url, ROLEBOOK_TOKEN: OWNER_TOKEN },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder();
		let pending = "";
		const next = async (): Promise<any> => {
			for (;;) {
				const newline = pending.indexOf("\n");
				if (newline !== -1) {
					const line = pending.slice(0, newline);
					pending = pending.slice(newline + 1);
					return JSON.parse(line);
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("the MCP server closed its output");
				pending += decoder.decode(value, { stream: true });
			}
		};
		const send = (message: unknown) => {
			child.stdin.write(`${JSON.stringify(message)}\n`);
			child.stdin.flush();
		};
		const subject = { type: "user", id: "invitee" };
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "grant_role",
				arguments: { resource: { type: "project", id: "project_2" }, subject, role: "editor" },
			},
		});
		const preview = await next();
		expect(preview.result.structuredContent.applied).toBe(false);
		const before = await rolebook([
			"access",
			"describe",
			"--resource",
			"project:project_2",
			"--json",
		]);
		expect(JSON.stringify(JSON.parse(before.stdout).access.members)).not.toContain("invitee");
		send({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "apply_change",
				arguments: {
					confirmation: preview.result.structuredContent.confirmation,
					...preview.result.structuredContent.change,
				},
			},
		});
		const applied = await next();
		expect(applied.result.structuredContent).toMatchObject({ applied: true, code: "APPLIED" });
		child.stdin.end();
		expect(await child.exited).toBe(0);
		const after = await rolebook([
			"access",
			"describe",
			"--resource",
			"project:project_2",
			"--json",
		]);
		expect(JSON.stringify(JSON.parse(after.stdout).access.members)).toContain("invitee");
	});

	test("refuses to start the MCP server without an identity", async () => {
		const result = await rolebook(["mcp"], { ROLEBOOK_TOKEN: "" }, "");
		expect(result.code).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("No identity is configured");
	});
});
