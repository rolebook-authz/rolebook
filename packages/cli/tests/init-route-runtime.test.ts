import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createSharingHandler } from "@rolebook/server";
import { run } from "./harness.js";
import { linkBuiltPackages } from "./scaffold-check.js";
import { project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const RUNTIMES = { node: process.env.ROLEBOOK_TEST_NODE ?? "node", bun: process.execPath };
const scratch: string[] = [];
const servers: ChildProcess[] = [];
afterAll(() => {
	for (const server of servers) server.kill("SIGKILL");
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const typescript = new Bun.Transpiler({ loader: "ts" });

async function scaffold(framework: string, auth: string) {
	const dir = project({ "package.json": { type: "module" } });
	scratch.push(dir);
	const argv = ["init", "--json", "--mode", "sharing", "--db", "postgres", "--no-react"];
	const result = await run([...argv, "--auth", auth, "--framework", framework], { cwd: dir });
	expect(result.stderr).toBe("");
	return (name: string) => readFileSync(join(dir, `lib/authz/${name}.ts`), "utf8");
}

/** The mount the generated comment tells the application to write, uncommented. */
function documentedMount(route: string): string {
	const comment = /((?:\/\/ .*\n)+)export async function serveSharing/.exec(route)?.[1] ?? "";
	const code = comment.split("\n").filter((line) => line.startsWith("//   "));
	if (code.length > 0) return code.map((line) => line.slice(5)).join("\n");
	return comment.slice(comment.indexOf("http.createServer")).trim();
}

/** Serves the generated route, unmodified, with the mount from its own comment. */
async function serve(
	framework: "express" | "fastify" | "node",
	runtime: string,
	publicOrigin = "https://app.example.com",
) {
	const read = await scaffold(framework, "custom");
	const route = read("sharing-route");
	const mount = documentedMount(route);
	expect(mount).toContain("serveSharing(request");
	const start = {
		express: `import express from "express"; const app = express();\n${mount}\nconst server = app.listen(0, "127.0.0.1", ready);`,
		fastify: `import Fastify from "fastify"; const app = Fastify();\n${mount}\nawait app.listen({ port: 0, host: "127.0.0.1" }); const server = app.server; ready();`,
		node: `import http from "node:http";\nconst server = ${mount}\nserver.listen(0, "127.0.0.1", ready);`,
	}[framework];
	const dir = project({
		"package.json": { type: "module" },
		"sharing-route.js": typescript.transformSync(route),
		"env.js": typescript.transformSync(read("env")),
		// The delay leaves time to disconnect while the request is being answered.
		"context.js": `export async function getContext(request) {
			const mode = request.headers.get("x-test");
			if (mode === "slow") await new Promise((done) => setTimeout(done, 150));
			return undefined;
		}`,
		"sharing.js": `export const sharing = { forTenant() { throw new Error("not authenticated"); } };`,
		"server.js": `import { serveSharing } from "./sharing-route.js";
			function ready() { console.log("port " + server.address().port); }
			${start}`,
	});
	scratch.push(dir);
	linkBuiltPackages(dir);
	for (const name of ["express", "fastify"])
		if (!existsSync(join(dir, "node_modules", name)))
			symlinkSync(join(REPO, "node_modules", name), join(dir, "node_modules", name), "dir");
	const child = spawn(runtime, ["server.js"], {
		cwd: dir,
		env: { PATH: process.env.PATH, PUBLIC_ORIGIN: publicOrigin },
		stdio: ["ignore", "pipe", "pipe"],
	});
	servers.push(child);
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const port = await new Promise<number>((done, fail) => {
		child.once("close", (code) => fail(new Error(`the server exited with ${code}: ${stderr}`)));
		child.stdout.on("data", (chunk) => {
			const found = /port (\d+)/.exec(String(chunk))?.[1];
			if (found !== undefined) done(Number(found));
		});
	});
	return {
		child,
		stderr: () => stderr,
		/** Sends raw bytes and answers what came back until the connection closed. */
		send: (text: string, disconnectAfter?: number) =>
			new Promise<string>((done) => {
				let received = "";
				const socket = connect(port, "127.0.0.1", () => {
					socket.write(text);
					if (disconnectAfter !== undefined) setTimeout(() => socket.destroy(), disconnectAfter);
				});
				socket.setTimeout(3_000, () => {
					received += "[no answer]";
					socket.destroy();
				});
				socket.on("data", (chunk) => {
					received += chunk;
				});
				socket.on("error", () => {});
				socket.on("close", () => done(received));
			}),
	};
}

const HEAD = "Host: x\r\nConnection: close\r\nContent-Type: application/json\r\n";
const status = (answer: string) => answer.split("\r\n")[0]?.split(" ")[1];

describe("the generated Node route keeps the server running", () => {
	for (const [name, runtime] of Object.entries(RUNTIMES))
		for (const framework of ["node", "express", "fastify"] as const)
			test(`${framework} on ${name}`, async () => {
				const { child, send, stderr } = await serve(framework, runtime);
				const post = (body: string, extra = "", target = "/api/sharing/v1/sharing.execute") =>
					`POST ${target} HTTP/1.1\r\n${HEAD}${extra}Content-Length: ${body.length}\r\n\r\n${body}`;
				const alive = async (after: string) => {
					const answer = await send(post("{}"));
					expect({ after, status: status(answer), exit: child.exitCode, stderr: stderr() }).toEqual(
						{ after, status: "401", exit: null, stderr: "" },
					);
				};
				await alive("start");

				await send(
					`POST /api/sharing/v1/sharing.execute HTTP/1.1\r\n${HEAD}Content-Length: 1000\r\n\r\n{"a":`,
					50,
				);
				await alive("a disconnect inside the body");

				await send(post("{}", "x-test: slow\r\n"), 50);
				await Bun.sleep(200);
				await alive("a disconnect before the answer");

				const trace = await send(`TRACE /api/sharing/v1/sharing.execute HTTP/1.1\r\n${HEAD}\r\n`);
				expect(trace).not.toContain("[no answer]");
				if (name === "node") {
					expect(status(trace)).toBe("400");
					expect(trace).toContain(
						'{"error":{"code":"INVALID_REQUEST","message":"Invalid request"}}',
					);
				}
				await alive("TRACE");

				const slashes = await send(`GET // HTTP/1.1\r\n${HEAD}\r\n`);
				// Only the node:http mount hands every path to the route.
				if (name === "node") expect(status(slashes)).toBe(framework === "node" ? "400" : "404");
				await alive("//");

				// A target that names a host must not replace the public origin, or the Origin header of
				// that host would pass the same-origin check.
				for (const target of ["//evil.example", "/\\evil.example", "https://evil.example"]) {
					const answer = await send(
						post(
							"{}",
							"Origin: https://evil.example\r\n",
							`${target}/api/sharing/v1/sharing.execute`,
						),
					);
					if (name === "node" && framework === "node") {
						expect({ target, status: status(answer) }).toEqual({ target, status: "400" });
						expect(answer).toContain('"code":"INVALID_REQUEST"');
					}
					expect(["400", "403", "404"]).toContain(status(answer) as string);
					await alive(target);
				}

				expect(status(await send(post("a".repeat(70_000))))).toBe("413");
				await alive("a body over the limit");
			}, 30_000);
});

test("the generated Node route refuses a PUBLIC_ORIGIN that is not an HTTP(S) URL at startup", async () => {
	for (const runtime of Object.values(RUNTIMES)) {
		for (const value of ["localhost:3000", "file:///srv/app", "ws://app.example.com"])
			await expect(serve("node", runtime, value)).rejects.toThrow(
				"Set PUBLIC_ORIGIN to an HTTP(S) origin",
			);
		// Only the origin is used, so a trailing slash or a path stays accepted.
		for (const value of ["http://localhost:3000/", "https://app.example.com/app"]) {
			const { send } = await serve("node", runtime, value);
			const origin = `Origin: ${new URL(value).origin}\r\n`;
			const answer = await send(
				`POST /api/sharing/v1/sharing.execute HTTP/1.1\r\n${HEAD}${origin}Content-Length: 2\r\n\r\n{}`,
			);
			expect({ value, status: status(answer) }).toEqual({ value, status: "401" });
		}
	}
}, 30_000);

test("a failure after the request was read answers a fixed 500", async () => {
	const read = await scaffold("node", "custom");
	const source = typescript
		.transformSync(read("sharing-route"))
		.replaceAll(/^import .*$/gm, "")
		.replaceAll(/^export (?=const|async)/gm, "");
	const load = new Function(
		"createSharingHandler",
		"requiredEnv",
		"getContext",
		"sharing",
		"console",
		`${source}; return serveSharing;`,
	);
	const logged: unknown[] = [];
	const failure = new Error("secret detail");
	const serveSharing = load(
		() => async () => {
			throw failure;
		},
		() => "https://app.example.com",
		undefined,
		undefined,
		{ error: (error: unknown) => logged.push(error) },
	);
	const call = async (state: { headersSent: boolean; destroyed: boolean }) => {
		const calls: unknown[] = [];
		const response = {
			...state,
			writeHead: (code: number) => calls.push(code),
			end: (body: string) => calls.push(JSON.parse(body)),
			destroy: () => calls.push("destroy"),
		};
		await serveSharing({ method: "GET", url: "/api/sharing", headers: {} }, response);
		return calls;
	};
	expect(await call({ headersSent: false, destroyed: false })).toEqual([
		500,
		{ error: { code: "INTERNAL", message: "Internal error" } },
	]);
	expect(await call({ headersSent: true, destroyed: false })).toEqual(["destroy"]);
	expect(await call({ headersSent: false, destroyed: true })).toEqual(["destroy"]);
	expect(logged).toEqual([failure, failure, failure]);
});

test("the WorkOS context treats a cookie it cannot decode as no session", async () => {
	const read = await scaffold("hono", "workos");
	const source = typescript.transformSync(read("context"));
	const start = source.indexOf("function readCookie");
	const readCookie = new Function(
		`${source.slice(start, source.indexOf("\n}\n", start) + 2)}; return readCookie;`,
	)() as (header: string | null, name: string) => string | undefined;
	expect(readCookie("a=1; wos-session=x%20y=z", "wos-session")).toBe("x y=z");
	expect(readCookie(null, "wos-session")).toBeUndefined();

	const reported: unknown[] = [];
	const handler = createSharingHandler({
		basePath: "/api/sharing",
		sharing: {
			forTenant() {
				throw new Error("not reached");
			},
		},
		onInternalError: (error) => reported.push(error),
		getContext(request) {
			if (readCookie(request.headers.get("cookie"), "wos-session") === undefined) return undefined;
			throw new Error("a session was read");
		},
	});
	for (const cookie of ["wos-session=%", "wos-session=%E0%A4%A", "other=%; wos-session=%zz"]) {
		const response = await handler(
			new Request("https://app.example.com/api/sharing/v1/sharing.authorize", {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: "{}",
			}),
		);
		expect({ cookie, status: response.status }).toEqual({ cookie, status: 401 });
	}
	expect(reported).toEqual([]);
});

/** The SDK method that seals a new session. Its declaration is private. */
interface Sealer {
	sealSessionDataFromAuthenticationResponse(options: object): Promise<string>;
}

test("the WorkOS context refuses a cookie the SDK cannot parse, and reports real failures", async () => {
	const read = await scaffold("hono", "workos");
	const password = "p".repeat(32);
	const load = async (cookiePassword: string) => {
		const dir = project({
			"package.json": { type: "module" },
			"context.js": typescript.transformSync(read("context")),
			"env.js": `export const requiredEnv = (name) =>
				name === "WORKOS_COOKIE_PASSWORD" ? ${JSON.stringify(cookiePassword)} : "client_test";`,
		});
		scratch.push(dir);
		linkBuiltPackages(dir);
		const { getContext } = (await import(join(dir, "context.js"))) as {
			getContext(request: Request): Promise<unknown>;
		};
		return (cookie: string) =>
			getContext(
				new Request("https://app.example.com", { headers: { cookie: `wos-session=${cookie}` } }),
			);
	};
	const context = await load(password);
	const signature = "A".repeat(43);
	for (const cookie of [
		"garbage",
		// Parsed and refused by the SDK.
		`Fe26.2*1*salt*iv*data**salt*${signature}~2`,
		// The SDK throws for each of these.
		`Fe26.2*1*salt*iv*data*soon*salt*${signature}~2`,
		"Fe26.2*1*salt*iv*data**salt*!~2",
		`Fe26.2*1*salt*iv*data**salt*${"A".repeat(41)}~2`,
		`Fe26.2*__proto__*salt*iv*data**salt*${signature}~2`,
	])
		expect({ cookie, context: await context(cookie) }).toEqual({ cookie, context: undefined });

	// A password the SDK refuses fails for a cookie of the right shape, so it is not hidden as a 401.
	const misconfigured = await load("too short");
	await expect(misconfigured(`Fe26.2*1*salt*iv*data**salt*${signature}~2`)).rejects.toThrow(
		/Password string too short/,
	);

	// So does an unreachable WorkOS, which the SDK reaches only for a cookie it sealed.
	const { WorkOS } = (await import(
		join(REPO, "packages/sharing-workos/node_modules/@workos-inc/node")
	)) as { WorkOS: new (key: string, options: object) => { userManagement: Sealer } };
	const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const accessToken = [
		{ alg: "RS256", kid: "key" },
		{ sub: "user", org_id: "org" },
	]
		.map(segment)
		.join(".")
		.concat(".c2ln");
	const sealed = await new WorkOS("sk_test", {
		clientId: "client_test",
	}).userManagement.sealSessionDataFromAuthenticationResponse({
		authenticationResponse: { accessToken, refreshToken: "refresh", user: { id: "user" } },
		cookiePassword: password,
	});
	const fetching = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unreachable"));
	try {
		await expect(context(sealed)).rejects.toThrow("unreachable");
		expect(fetching).toHaveBeenCalled();
		// The same cookie with another signature never gets that far.
		fetching.mockClear();
		const [body = "", version] = sealed.split("~");
		expect(await context(`${body.slice(0, -43)}${signature}~${version}`)).toBeUndefined();
		expect(fetching).not.toHaveBeenCalled();
	} finally {
		fetching.mockRestore();
	}
});
