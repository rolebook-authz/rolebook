import { describe, expect, test } from "bun:test";
import manifest from "../package.json" with { type: "json" };
import { runCli } from "../src/cli.js";
import { BASE_URL, OWNER_TOKEN, run } from "./harness.js";

describe("the rolebook command", () => {
	test("help and version", async () => {
		const bare = await run([]);
		expect(bare.code).toBe(2);
		expect(bare.stdout).toContain("Usage: rolebook <command>");
		for (const flag of ["--help", "-h", "help"]) expect((await run([flag])).code).toBe(0);
		expect((await run(["--version"])).stdout).toBe(`${manifest.version}\n`);
		expect((await run(["-v"])).stdout).toBe(`${manifest.version}\n`);
		for (const command of ["init", "doctor", "explain", "access", "policy", "mcp"]) {
			const help = await run([command, "--help"]);
			expect({ command, code: help.code }).toEqual({ command, code: 0 });
			expect(help.stdout).toContain("Usage: rolebook");
		}
	});

	test("the help never advertises Rolebook Console commands", async () => {
		const help = (await run(["--help"])).stdout;
		expect(help).not.toMatch(/\blogin\b|\bkeys\b|mcp\.rolebook\.dev/);
	});

	test("unknown commands are usage errors", async () => {
		const result = await run(["login"]);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("Unknown command login");
		expect((await run(["toString"])).code).toBe(2);
	});

	test("mcp fails closed without a server or an identity, before reading input", async () => {
		let read = false;
		const input = {
			async *[Symbol.asyncIterator]() {
				read = true;
				yield "";
			},
		};
		const io = (env: Record<string, string>) => {
			let stderr = "";
			return {
				io: {
					stdout: () => {},
					stderr: (text: string) => {
						stderr += text;
					},
					env,
					cwd: process.cwd(),
				},
				stderr: () => stderr,
			};
		};
		const noUrl = io({ ROLEBOOK_TOKEN: OWNER_TOKEN });
		expect(await runCli(["mcp"], noUrl.io, { input, write: () => {} })).toBe(2);
		expect(noUrl.stderr()).toContain("No Rolebook server is configured");
		const noIdentity = io({ ROLEBOOK_URL: BASE_URL });
		expect(await runCli(["mcp"], noIdentity.io, { input, write: () => {} })).toBe(2);
		expect(noIdentity.stderr()).toContain("No identity is configured");
		expect(read).toBe(false);
		expect(await runCli(["mcp"], noIdentity.io)).toBe(2);
	});

	test("mcp serves until its input ends", async () => {
		const lines: string[] = [];
		const code = await runCli(
			["mcp"],
			{
				stdout: () => {},
				stderr: () => {},
				env: { ROLEBOOK_URL: BASE_URL, ROLEBOOK_TOKEN: OWNER_TOKEN, ROLEBOOK_POLICY: "p.json" },
				cwd: process.cwd(),
				fetch: async () => new Response(""),
			},
			{
				input: ['{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'],
				write: (line: string) => lines.push(line),
			} as never,
		);
		expect(code).toBe(0);
		expect(
			JSON.parse(lines[0] as string).result.tools.map((tool: { name: string }) => tool.name),
		).toContain("get_policy");
	});

	test("an unexpected internal failure is reported without detail", async () => {
		let stderr = "";
		const code = await runCli(["doctor"], {
			stdout: () => {
				throw new Error(OWNER_TOKEN);
			},
			stderr: (text) => {
				stderr += text;
			},
			env: {},
			cwd: process.cwd(),
		});
		expect(code).toBe(2);
		expect(stderr).toBe("rolebook: unexpected internal error\n");
	});
});
