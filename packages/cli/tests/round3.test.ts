import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { ACCESS_HELP, moreLine } from "../src/commands/access.js";
import { resolveServerConfig } from "../src/config.js";
import { createMcpHandler } from "../src/mcp/server.js";
import {
	endWorker,
	loadPolicy,
	ownProcessSignals,
	readWorkerAnswer,
	watchWorker,
	workerHandlers,
} from "../src/policy-file.js";
import { confirmed, env, isCommandUrl, run, testServer } from "./harness.js";
import { POLICY, project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const DATA = JSON.stringify(POLICY);

describe("--confirm as documented", () => {
	test("the help and the docs name a placeholder, never a value the parser rejects", () => {
		const docs = readFileSync(join(REPO, "docs/site/cli.mdx"), "utf8");
		for (const text of [ACCESS_HELP, docs]) {
			const values = [...text.matchAll(/--confirm[ =]?(\S*)/g)]
				.map((match) => match[1] ?? "")
				.filter((value) => value !== "" && !value.startsWith("`"));
			expect(values.length).toBeGreaterThan(0);
			for (const value of values) expect(value.replace(/[),.]+$/, "")).toBe("<confirmation>");
		}
		expect(ACCESS_HELP).not.toContain("<sharing revision>");
	});

	test("the line the preview prints, copied as it is, applies the change", async () => {
		const server = testServer();
		const argv = [
			"access",
			"grant",
			"--resource",
			"project:project_2",
			"--subject",
			"user:viewer",
			"--role",
			"viewer",
		];
		const preview = await run(argv, { env: env(), fetch: server.fetch });
		const line = preview.stdout
			.split("\n")
			.find((text) => text.trim().startsWith("--confirm ")) as string;
		const applied = await run([...argv, ...line.trim().split(" ")], {
			env: env(),
			fetch: server.fetch,
		});
		expect(applied.code).toBe(0);
		expect(applied.stdout).toContain("Applied.");
	});

	test("a confirmation for the same item and revision but another role, expiry or item is refused", async () => {
		const server = testServer();
		const base = [
			"access",
			"change",
			"--resource",
			"project:project_1",
			"--subject",
			"user:viewer",
		];
		const token = JSON.parse(
			(await run([...base, "--role", "editor", "--json"], { env: env(), fetch: server.fetch }))
				.stdout,
		).confirm as string;
		for (const other of [
			[...base, "--role", "viewer"],
			[...base, "--role", "editor", "--permanent"],
			[...base, "--role", "editor", "--until", "2025-03-01"],
			[
				"access",
				"change",
				"--resource",
				"project:project_2",
				"--subject",
				"user:viewer",
				"--role",
				"editor",
			],
		]) {
			const result = await run([...other, "--confirm", token], { env: env(), fetch: server.fetch });
			expect({ other, code: result.code }).toEqual({ other, code: 1 });
			expect(result.stderr).toMatch(/for a different change|changed since/);
		}
		expect(server.requests.some((request) => isCommandUrl(request.url))).toBe(false);
	});
});

describe("the cursor hint", () => {
	test("a cursor with a single quote or a space is never put on the shell hint", () => {
		for (const cursor of ["a'b", "a b", "a;b", "$(x)"]) {
			expect(moreLine(cursor)).toBe("More results: run with --json to read the next cursor");
		}
	});

	test("a printed cursor, unquoted as a shell would, reaches the next request unchanged", async () => {
		for (const cursor of ["--next", "~/x", "a=b+c/d", "abc"]) {
			const line = moreLine(cursor);
			const argument = /(--cursor='[^']*')/.exec(line)?.[1] as string;
			// What a POSIX shell passes for --cursor='…': the quotes removed, nothing expanded.
			const shellArgument = argument.replace(/^--cursor='(.*)'$/, "--cursor=$1");
			const seen: unknown[] = [];
			const fetch = async (_url: string, init: RequestInit) => {
				seen.push(JSON.parse(init.body as string).cursor);
				return new Response(JSON.stringify({ resources: [], exhausted: true }), { status: 200 });
			};
			const result = await run(
				["access", "list", "--type", "project", "--action", "read", shellArgument],
				{ env: env(), fetch },
			);
			expect({ cursor, code: result.code }).toEqual({ cursor, code: 0 });
			expect(seen).toEqual([cursor]);
		}
	});
});

describe("unknown outcomes", () => {
	test("a 2xx answer with an error body to a change that applied is unknown, not a refusal", async () => {
		const server = testServer();
		let first = true;
		const fetch = async (input: string, init: RequestInit) => {
			const response = await server.fetch(input, init);
			if (!isCommandUrl(input) || !first) return response;
			first = false;
			return new Response(
				JSON.stringify({ error: { code: "INTERNAL", message: "Internal error" } }),
				{
					status: 202,
					headers: { "content-type": "application/json" },
				},
			);
		};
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
			{
				env: env(),
				fetch,
			},
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("may or may not have been applied");
	});
});

describe("policy worker", () => {
	test("a successful close before fd 3 delivers its chunks waits for the full answer, even with no EOF", async () => {
		const child = new EventEmitter();
		const pipe = new PassThrough();
		const response = readWorkerAnswer(child, pipe, "ok.mjs", undefined, 1000);
		child.emit("exit", 0);
		child.emit("close", 0);
		await Promise.resolve();
		const answer = JSON.stringify({ ok: true, json: DATA });
		pipe.write(answer.slice(0, -1));
		await Promise.resolve();
		pipe.write(answer.slice(-1));
		expect(await response).toBe(DATA);
		pipe.destroy();
	});

	test("an answer before exit still requires exit zero, and an incomplete pipe fails promptly", async () => {
		for (const code of [0, 1, null]) {
			const child = new EventEmitter();
			const pipe = new PassThrough();
			const response = readWorkerAnswer(child, pipe, "test.mjs", undefined, 1000);
			pipe.write(JSON.stringify({ ok: true, json: DATA }));
			pipe.emit("end");
			await Promise.resolve();
			child.emit("exit", code);
			if (code === 0) expect(await response).toBe(DATA);
			else await expect(response).rejects.toMatchObject({ code: "POLICY_INVALID" });
			pipe.destroy();
		}
		for (const event of ["end", "close", "error"]) {
			const child = new EventEmitter();
			const pipe = new PassThrough();
			const response = readWorkerAnswer(child, pipe, "test.mjs", undefined, 1000);
			child.emit("close", 0);
			pipe.write('{"ok":');
			pipe.emit(event, new Error("sensitive worker detail"));
			await expect(response).rejects.toMatchObject({
				code: "POLICY_INVALID",
				message: "Could not load test.mjs; run it with Node to see why",
			});
			pipe.destroy();
		}
	});

	test("worker failures do not expose error text and a closed child cannot disable the timeout", async () => {
		const child = new EventEmitter();
		await expect(
			readWorkerAnswer(child, undefined, "test.mjs", undefined, 1000),
		).rejects.toMatchObject({
			code: "POLICY_INVALID",
			message: "Could not load test.mjs; no pipe to the worker",
		});
		const pipe = new PassThrough();
		const failed = readWorkerAnswer(child, pipe, "test.mjs", undefined, 1000);
		child.emit("error", new Error("sensitive worker detail"));
		await expect(failed).rejects.toMatchObject({
			code: "POLICY_INVALID",
			message: "Could not load test.mjs; run it with Node to see why",
		});
		pipe.destroy();
		const silent = new EventEmitter();
		const open = new PassThrough();
		const pending = readWorkerAnswer(silent, open, "silent.mjs", undefined, 1);
		silent.emit("close", 0);
		await expect(pending).rejects.toMatchObject({
			code: "POLICY_INVALID",
			message: "silent.mjs did not finish within 1 ms",
		});
		open.destroy();
	});

	const workerDirs = () =>
		readdirSync(tmpdir())
			.filter((name) => name.startsWith("rolebook-policy-"))
			.sort();

	test("the temporary working directory is removed on success and on failure", async () => {
		const dir = project({
			"ok.mjs": `export const policy = ${DATA};`,
			"bad.mjs": "throw new Error('x');",
		});
		const before = workerDirs();
		await loadPolicy("ok.mjs", dir);
		await expect(loadPolicy("bad.mjs", dir)).rejects.toMatchObject({ code: "POLICY_INVALID" });
		await expect(loadPolicy("ok.mjs", dir, undefined, { timeoutMs: 1 })).rejects.toBeDefined();
		expect(workerDirs()).toEqual(before);
	});

	test("an invalid property below the root is refused as core refuses it, not dropped by JSON", async () => {
		const rules = (rule: string) =>
			`export const policy = { resources: { p: { actions: ["r"] } }, roles: { v: { scope: "p", rules: [${rule}] } } };`;
		const dir = project({
			"undefined-where.mjs": rules(`{ effect: "allow", permission: "p:r", where: undefined }`),
			"nested-tojson.mjs": rules(
				`{ effect: "allow", permission: "p:r", toJSON() { return { effect: "deny", permission: "p:r" }; } }`,
			),
			"getter.mjs": rules(`{ effect: "allow", get permission() { return "p:r"; } }`),
		});
		for (const file of ["undefined-where.mjs", "nested-tojson.mjs", "getter.mjs"]) {
			await expect(loadPolicy(file, dir)).rejects.toMatchObject({
				code: "POLICY_INVALID",
				message: expect.stringContaining(`${file} is not a valid policy`),
			});
		}
	});

	test("a definePolicy() module loads through the worker, with its version", async () => {
		const dir = project({
			"policy.mjs": `import { definePolicy } from "@rolebook/core";\nexport const policy = definePolicy({ ...${DATA}, version: "2.1.0" });`,
		});
		mkdirSync(join(dir, "node_modules", "@rolebook"), { recursive: true });
		symlinkSync(REPO, join(dir, "node_modules", "@rolebook", "core"));
		const policy = await loadPolicy("policy.mjs", dir);
		expect(policy.version).toBe("2.1.0");
		expect(Object.keys(policy.roles).sort()).toEqual(["editor", "viewer"]);
	});

	test("ending a worker never signals a bad pid, and falls back where groups do not exist", () => {
		const kills: string[] = [];
		const fake = (pid: number | undefined) => ({
			pid,
			kill: (signal: string) => kills.push(`${pid}:${signal}`) > 0,
		});
		endWorker(fake(undefined));
		endWorker(fake(0));
		endWorker(fake(Number.NaN));
		endWorker(fake(4242), "win32");
		expect(kills).toEqual(["undefined:SIGKILL", "0:SIGKILL", "NaN:SIGKILL", "4242:SIGKILL"]);
		// A group that is already gone is not an error.
		endWorker(fake(2 ** 30));
	});

	test("one shared handler ends every live worker, and is removed with the last one", async () => {
		const before = { int: process.listenerCount("SIGINT"), exit: process.listenerCount("exit") };
		const kills: string[] = [];
		const raised: string[] = [];
		const worker = (name: string) => ({ pid: undefined, kill: () => kills.push(name) > 0 });
		const releaseA = watchWorker(worker("a"), (signal) => raised.push(signal));
		const releaseB = watchWorker(worker("b"), (signal) => raised.push(signal));
		// One handler per signal, however many workers run.
		expect(process.listenerCount("SIGINT")).toBe(before.int + 1);
		workerHandlers.onExit();
		expect(kills.sort()).toEqual(["a", "b"]);
		releaseA();
		expect(process.listenerCount("SIGINT")).toBe(before.int + 1);
		releaseB();
		releaseB();
		expect({ int: process.listenerCount("SIGINT"), exit: process.listenerCount("exit") }).toEqual(
			before,
		);
		expect(raised).toEqual([]);
	});

	test("a signal is raised again only in the bin, which owns its process", () => {
		const before = process.listenerCount("SIGINT");
		const raised: string[] = [];
		const worker = { pid: undefined, kill: () => true };
		// In-process (runCli inside another program): the workers end, the signal is left to the host.
		watchWorker(worker, (signal) => raised.push(signal));
		workerHandlers.onSignal("SIGTERM");
		expect(raised).toEqual([]);
		ownProcessSignals();
		try {
			watchWorker(worker, (signal) => raised.push(signal));
			workerHandlers.onSignal("SIGTERM");
			expect(raised).toEqual(["SIGTERM"]);
			// The default re-raise signals this process itself; SIGCONT does nothing to a running one.
			watchWorker(worker);
			workerHandlers.onSignal("SIGCONT");
		} finally {
			ownProcessSignals(false);
		}
		expect(process.listenerCount("SIGINT")).toBe(before);
	});

	const hangingModule = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(new URL("./helper.pid", import.meta.url), String(helper.pid));
await new Promise(() => {});`;

	async function helperPid(dir: string): Promise<number> {
		for (let attempt = 0; attempt < 200; attempt += 1) {
			try {
				const pid = Number(readFileSync(join(dir, "helper.pid"), "utf8"));
				if (pid > 0) return pid;
			} catch {}
			await Bun.sleep(50);
		}
		throw new Error("the module never started its helper");
	}

	const HOSTS = {
		on: `process.on("SIGTERM", count);`,
		once: `process.once("SIGTERM", count);`,
		// Registered while the worker runs, ahead of the CLI's handler, and consumed first.
		prependOnce: `setTimeout(() => process.prependOnceListener("SIGTERM", count), 50);`,
		// Registered and removed again before the signal: the host handles nothing itself.
		none: `process.on("SIGTERM", count); process.off("SIGTERM", count);`,
	} as const;
	for (const [style, setup] of Object.entries(HOSTS)) {
		test(`a host program (${style}) is never ended by the CLI's handler, and runCli returns`, async () => {
			const dir = project({ "hang.mjs": hangingModule, "ok.json": DATA });
			const host = join(dir, "host.ts");
			writeFileSync(
				host,
				`import { writeFileSync } from "node:fs";
import { runCli } from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
let calls = 0;
const count = () => { calls += 1; writeFileSync(${JSON.stringify(join(dir, "count"))}, String(calls)); };
${setup}
const io = { stdout: () => {}, stderr: () => {}, env: {}, cwd: ${JSON.stringify(dir)} };
const code = await runCli(["policy", "diff", "ok.json", "hang.mjs"], io);
writeFileSync(${JSON.stringify(join(dir, "after"))}, String(code));
setTimeout(() => process.exit(0), 300);
`,
			);
			const child = spawn(process.execPath, [host], { cwd: dir, stdio: "ignore" });
			const pid = await helperPid(dir);
			await Bun.sleep(100);
			child.kill("SIGTERM");
			const [code, signal] = await new Promise<[number | null, string | null]>((done) =>
				child.on("close", (exit, sig) => done([exit, sig])),
			);
			expect({ code, signal }).toEqual({ code: 0, signal: null });
			if (style === "none") expect(existsSync(join(dir, "count"))).toBe(false);
			else expect(readFileSync(join(dir, "count"), "utf8")).toBe("1");
			expect(readFileSync(join(dir, "after"), "utf8")).toBe("2");
			expect(() => process.kill(pid, 0)).toThrow();
		}, 30_000);
	}

	for (const signal of ["SIGTERM", "SIGHUP"] as const) {
		test(`the bare CLI still dies by ${signal}, and its worker's helpers with it`, async () => {
			const dir = project({ "hang.mjs": hangingModule, "ok.json": DATA });
			const cli = spawn(
				process.execPath,
				[join(import.meta.dir, "../src/bin.ts"), "policy", "diff", "ok.json", "hang.mjs"],
				{
					cwd: dir,
					stdio: "ignore",
				},
			);
			const pid = await helperPid(dir);
			await Bun.sleep(100);
			cli.kill(signal);
			const ended = await new Promise<string | null>((done) =>
				cli.on("close", (_code, sig) => done(sig)),
			);
			expect(ended).toBe(signal);
			await Bun.sleep(100);
			expect(() => process.kill(pid, 0)).toThrow();
		}, 30_000);
	}

	test("Ctrl-C on the CLI ends a running worker's helpers", async () => {
		const dir = project({
			"hang.mjs": `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(new URL("./helper.pid", import.meta.url), String(helper.pid));
await new Promise(() => {});`,
			"ok.json": DATA,
		});
		const cli = spawn(
			process.execPath,
			[join(import.meta.dir, "../src/bin.ts"), "policy", "diff", "ok.json", "hang.mjs"],
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		let pid = 0;
		for (let attempt = 0; attempt < 100 && pid === 0; attempt += 1) {
			await Bun.sleep(50);
			try {
				pid = Number(readFileSync(join(dir, "helper.pid"), "utf8"));
			} catch {}
		}
		expect(pid).toBeGreaterThan(0);
		cli.kill("SIGINT");
		await new Promise((done) => cli.on("close", done));
		await Bun.sleep(100);
		expect(() => process.kill(pid, 0)).toThrow();
	}, 20_000);
});

describe("what crosses the worker boundary", () => {
	const MARKER = "MARKER-7f3a-credential";

	async function outputs(dir: string, file: string): Promise<string[]> {
		const cli = await run(["policy", "diff", "ok.json", file], { cwd: dir });
		const handle = createMcpHandler({
			config: resolveServerConfig({ ROLEBOOK_URL: "https://app.test/api", ROLEBOOK_TOKEN: "t" }),
			cwd: dir,
			policyPath: file,
		});
		const answer = (await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_policy", arguments: {} },
		})) as any;
		expect(cli.code).toBe(2);
		expect(answer.result.isError).toBe(true);
		return [
			cli.stdout,
			cli.stderr,
			answer.result.content[0].text,
			JSON.stringify(answer.result.structuredContent),
		];
	}

	test("an error a module raises while core reads its export never reaches the output", async () => {
		const dir = project({
			"ok.json": POLICY,
			"getter.mjs": `export const policy = { resources: { p: { actions: ["r"] } }, get roles() { throw new Error(${JSON.stringify(MARKER)}); } };`,
			"throws.mjs": `throw new Error(${JSON.stringify(MARKER)});`,
			// Core keeps the message of an error a Proxy trap throws while it snapshots the export.
			"proxy.mjs": `export const policy = { resources: new Proxy({}, { ownKeys() { throw new Error(${JSON.stringify(MARKER)}); } }), roles: {} };`,
		});
		for (const file of ["getter.mjs", "throws.mjs", "proxy.mjs"]) {
			for (const text of await outputs(dir, file)) expect(text).not.toContain(MARKER);
		}
		expect((await run(["policy", "diff", "ok.json", "getter.mjs"], { cwd: dir })).stderr).toMatch(
			/getter\.mjs is not a valid policy( \([A-Z_]+\))?\n/,
		);
	});

	test("an answer the module forges on the pipe is validated again, and its text is not shown", async () => {
		const forged = JSON.stringify({
			ok: true,
			json: JSON.stringify({ resources: { [MARKER]: 1 }, roles: {} }),
		});
		const dir = project({
			"ok.json": POLICY,
			"forged.mjs": `import { writeSync } from "node:fs";\nwriteSync(3, ${JSON.stringify(forged)});\nprocess.exit(0);\n`,
		});
		for (const text of await outputs(dir, "forged.mjs")) expect(text).not.toContain(MARKER);
		expect((await run(["policy", "diff", "ok.json", "forged.mjs"], { cwd: dir })).stderr).toMatch(
			/forged\.mjs is not a valid policy \(MALFORMED_[A-Z]+\)\n/,
		);
	});

	test("a data file still names the part of the file at fault", async () => {
		const dir = project({
			"ok.json": POLICY,
			"bad.json": { resources: { p: { actions: [] } }, roles: {} },
		});
		expect((await run(["policy", "diff", "ok.json", "bad.json"], { cwd: dir })).stderr).toContain(
			"bad.json is not a valid policy: Invalid Rolebook policy",
		);
	});
});

describe("the worker's reply", () => {
	test("a policy error crosses as a fixed code and an allowlisted core code, nothing else", async () => {
		const { POLICY_CODES } = await import("../src/policy-codes.js");
		const dir = project({
			"bad.mjs": `export const policy = { resources: { p: { actions: [] } }, roles: {} };`,
			"proxy.mjs": `export const policy = { resources: new Proxy({}, { ownKeys() { throw new Error("MARKER"); } }), roles: {} };`,
		});
		for (const file of ["bad.mjs", "proxy.mjs"]) {
			const child = spawn(
				process.execPath,
				[join(import.meta.dir, "../src/policy-worker.ts"), join(dir, file), ""],
				{
					stdio: ["ignore", "ignore", "ignore", "pipe"],
				},
			);
			const chunks: Buffer[] = [];
			(child.stdio[3] as NodeJS.ReadableStream).on("data", (chunk: Buffer) => chunks.push(chunk));
			await new Promise((done) => child.on("close", done));
			const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			expect(Object.keys(reply).sort()).toEqual(["code", "ok", "policyCode"]);
			expect(reply).toMatchObject({ ok: false, code: "POLICY_INVALID" });
			expect(POLICY_CODES.has(reply.policyCode)).toBe(true);
			expect(JSON.stringify(reply)).not.toContain("MARKER");
		}
	});
});
