import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { generateInvitationTokenKey, generateListingCursorKey } from "@rolebook/sharing";
import { detectFramework } from "../src/project.js";
import { run } from "./harness.js";
import { generateRouteTree, linkBuiltPackages, startApp, typecheck } from "./scaffold-check.js";
import { project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const NODE = process.env.ROLEBOOK_TEST_NODE ?? "node";
const START = { "@tanstack/react-start": "^1.170.3", "@tanstack/react-router": "^1.172.1" };
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function app(
	dependencies: Record<string, string> = START,
	files: Record<string, string | object> = { "src/routes/.keep": "" },
) {
	const cwd = project({ "package.json": { type: "module", dependencies }, ...files });
	scratch.push(cwd);
	return {
		cwd,
		init: (...args: string[]) => run(["init", ...args], { cwd }),
		async plan(...args: string[]) {
			const result = await run(["init", "--json", ...args], { cwd });
			expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
			return JSON.parse(result.stdout) as {
				framework: string;
				choices: Record<string, { value: unknown; source: string }>;
				dependencies: { name: string; range: string; status: string }[];
				files: { path: string; status: string }[];
				conflicts: string[];
				notes: string[];
				nextSteps: string[];
			};
		},
		read: (path: string) => readFileSync(join(cwd, path), "utf8"),
		write(path: string, contents: string) {
			mkdirSync(dirname(join(cwd, path)), { recursive: true });
			writeFileSync(join(cwd, path), contents);
		},
	};
}
const paths = (plan: { files: { path: string }[] }) => plan.files.map((file) => file.path);

function spawn(cwd: string, command: string[], env: Record<string, string> = {}) {
	const result = Bun.spawnSync(command, {
		cwd,
		env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
}
const build = (cwd: string) => spawn(cwd, [NODE, "node_modules/vite/bin/vite.js", "build"]);

function check(result: { code: number | null; output: string }) {
	if (result.code !== 0) throw new Error(result.output);
}

function textUnder(dir: string): string {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
		.join("\n");
}

describe("TanStack Start detection", () => {
	test("@tanstack/react-start is Start, after next and before hono; Router and Query are not", () => {
		const detect = (...names: string[]) =>
			detectFramework({ dependencies: Object.fromEntries(names.map((name) => [name, "*"])) });
		expect(detect("hono", "express", "fastify", "@tanstack/react-start")).toBe("tanstack-start");
		expect(detect("@tanstack/react-start", "next")).toBe("next");
		expect(detect("@tanstack/react-router", "@tanstack/react-query")).toBe("node");
		expect(detect("@tanstack/react-router", "hono")).toBe("hono");
		expect(detectFramework({ devDependencies: { "@tanstack/react-start": "*" } })).toBe(
			"tanstack-start",
		);
	});

	test("Start detects AuthKit and uses Clerk's Vite key for both account models", async () => {
		const workos = app({ ...START, "@workos/authkit-tanstack-react-start": "*" });
		const result = await workos.plan("--mode", "sharing", "--db", "postgres");
		expect(result.choices.auth).toMatchObject({ value: "workos", source: "detected" });
		expect(paths(result)).toContain("src/routes/api/webhooks/workos.ts");
		for (const accounts of [[], ["--accounts", "individual"]]) {
			const clerk = app({ ...START, "@clerk/tanstack-react-start": "*" });
			const plan = await clerk.plan("--mode", "sharing", "--db", "postgres", ...accounts);
			expect(plan.nextSteps.join(" ")).toContain("VITE_CLERK_PUBLISHABLE_KEY");
			expect(clerk.read("src/authz/context.ts")).toContain(
				'requiredEnv("VITE_CLERK_PUBLISHABLE_KEY")',
			);
		}
	});

	test("the plan is the same whether Start is detected or named, also beside Hono", async () => {
		const detected = await app({ ...START, hono: "^5.0.0" }).plan("--dry-run");
		const named = await app({ hono: "^5.0.0" }).plan("--dry-run", "--framework", "tanstack-start");
		expect(detected.choices.framework).toEqual({ value: "tanstack-start", source: "detected" });
		expect(named.choices.framework).toEqual({ value: "tanstack-start", source: "flag" });
		expect(named.files).toEqual(detected.files);
		expect(named.notes.join(" ")).toContain("Install @tanstack/react-start >=1.168.0");
		expect(named.nextSteps.join(" ")).toContain("return a refusal as data");
		expect(paths(detected)).toEqual([
			"src/authz/policy.ts",
			"src/authz/authorizer.ts",
			"src/authz/middleware.ts",
		]);
	});
});

describe("TanStack Start plans", () => {
	const sharing = ["--mode", "sharing", "--db", "postgres"];

	test("routes go to src/routes, or to app/routes when only that exists", async () => {
		const custom = [...sharing, "--auth", "custom"];
		const both = app(START, { "src/routes/.keep": "", "app/routes/.keep": "" });
		expect(paths(await both.plan(...custom))).toContain("src/routes/api/sharing/$.ts");
		const older = app(START, { "app/routes/.keep": "" });
		const plan = await older.plan(...custom);
		expect(paths(plan)).toContain("app/routes/api/sharing/$.ts");
		expect(paths(plan)).toContain("lib/authz/sharing-route.ts");
		expect(older.read("app/routes/api/sharing/$.ts")).toContain(
			'from "../../../../lib/authz/sharing-route"',
		);
		expect(plan.nextSteps.join("\n")).toContain("app/start.ts replaces");
	});

	test("Start checks the route layout even when Core writes no routes", async () => {
		for (const at of ["app/routes", "src/routes", "src/routes/api"]) {
			const { cwd, init } = app(START, at === "src/routes" ? { "app/routes/.keep": "" } : {});
			mkdirSync(dirname(join(cwd, at)), { recursive: true });
			symlinkSync("absent", join(cwd, at));
			const args = at.endsWith("/api") ? [...sharing, "--auth", "custom"] : [];
			const result = await init("--json", ...args);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain(`${at} is a symbolic link`);
			for (const path of ["lib/authz", "src/authz"])
				expect(existsSync(join(cwd, path))).toBe(false);
		}
		const file = app(START, { "app/routes": "not a directory" });
		expect((await file.init("--json")).stderr).toContain(
			"app/routes exists and is not a directory",
		);
	});

	test("a dangling route file still occupies its URL", async () => {
		const { cwd, plan } = app();
		const path = "src/routes/api.auth.$.ts";
		symlinkSync("absent", join(cwd, path));
		expect((await plan(...sharing, "--auth", "better-auth")).conflicts).toEqual([path]);
		expect(existsSync(join(cwd, "src/routes/api/auth/$.ts"))).toBe(false);
	});

	test("Start checks the nearest install and rejects malformed declarations before writing", async () => {
		for (const [name, version, old] of [
			["@tanstack/react-start", "1.170.3", "1.160.0"],
			["@rolebook/server", "1.4.0", "1.3.0"],
		] as const) {
			const nested = `src/node_modules/${name}/package.json`;
			const cases: Record<string, string | object>[] = [
				{ [nested]: {} },
				{ [nested]: "{" },
				{ [nested]: { version: old } },
				{ "package.json": { dependencies: { ...START, [name]: 123 } } },
				{ "package.json": { dependencies: START, peerDependencies: [] } },
			];
			for (const files of cases) {
				const { cwd, init } = app(
					{ ...START, [name]: version },
					{
						[`node_modules/${name}/package.json`]: { version },
						...files,
					},
				);
				const result = await init("--json", ...sharing, "--auth", "custom");
				expect(result.code).toBe(2);
				expect(result.stderr).toContain("The TanStack Start files need");
				expect(existsSync(join(cwd, "src/authz"))).toBe(false);
				expect(existsSync(join(cwd, "src/routes"))).toBe(false);
			}
		}
	});

	test("an index route already serves the webhook URL", async () => {
		for (const path of [
			"src/routes/api/webhooks/clerk/index.ts",
			"src/routes/api.webhooks.clerk.index.tsx",
			"src/routes/api.webhooks.clerk.index.route.ts",
			"src/routes/api/webhooks/clerk/index/route.ts",
		]) {
			const { plan } = app(START, { [path]: "// mine" });
			expect((await plan(...sharing, "--auth", "clerk")).conflicts).toEqual([path]);
		}
	});

	test("a second run finds every file of the first, even when the first created src/", async () => {
		const { cwd, plan } = app(START, {});
		const args = [...sharing, "--auth", "clerk"];
		const first = await plan(...args);
		expect(first.files.every((file) => file.status === "created")).toBe(true);
		const contents = textUnder(cwd);
		const second = await plan(...args);
		expect(paths(second)).toEqual(paths(first));
		expect(second.conflicts).toEqual(paths(first));
		expect(textUnder(cwd)).toBe(contents);
	});

	test("--dry-run writes nothing, and --json and the text name the same files and steps", async () => {
		const { cwd, init, plan } = app();
		const args = [...sharing, "--auth", "workos", "--dry-run"];
		const json = await plan(...args);
		const text = (await init(...args, "--yes")).stdout;
		for (const file of json.files) expect(text).toContain(`${file.path}  would create`);
		for (const step of json.nextSteps) expect(text).toContain(step);
		expect(existsSync(join(cwd, "src/authz"))).toBe(false);
		expect(readdirSync(join(cwd, "src/routes"))).toEqual([".keep"]);
		expect(json.nextSteps.join("\n")).toContain(
			'add createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }) to the requestMiddleware array',
		);
		expect(json.nextSteps.join("\n")).toContain("at /api/webhooks/workos");
	});

	test("existing Start routes are kept across common file and directory conventions", async () => {
		for (const existing of [
			"src/routes/api/auth/$.ts",
			"src/routes/api.auth.$.ts",
			"src/routes/api/auth.$.tsx",
			"src/routes/api.auth.$.route.ts",
			"src/routes/api.Auth.$.ts",
			"src/routes/API/Auth/$.tsx",
			"src/routes/api.auth.$.index.ts",
			"src/routes/api/auth/$/index/route.tsx",
			"src/routes/api.[auth].$.route.ts",
			"src/routes/api.a[u]th.$.ts",
			"src/routes/api/auth/$/route.tsx",
			"src/routes/(backend)/api/auth/$.ts",
			"src/routes/(backend).api.auth.$.route.jsx",
			"src/routes/api/_layout/auth/$.js",
			"src/routes/api_/auth/$.tsx",
		]) {
			const { plan, read } = app(START, { [existing]: "// mine\n" });
			const args = [...sharing, "--auth", "better-auth"];
			expect((await plan(...args, "--dry-run")).conflicts).toEqual([existing]);
			const result = await plan(...args);
			expect(result.conflicts).toEqual([existing]);
			expect(paths(result).filter((path) => path.includes("routes/"))).toEqual([existing]);
			expect(read(existing)).toBe("// mine\n");
			expect(result.nextSteps.join("\n")).toContain(`${existing} already existed`);
		}
	});

	test("a directory route for an existing webhook is kept without suppressing Sharing", async () => {
		const existing = "src/routes/api/webhooks/clerk/route.ts";
		const { plan, read } = app(START, {
			[existing]: "// mine\n",
			"src/routes/-draft/api/sharing/$.ts": "// ignored\n",
			"src/routes/api/sharing/$/details.ts": "// different URL\n",
		});
		const result = await plan(...sharing, "--auth", "clerk");
		expect(result.conflicts).toEqual([existing]);
		expect(paths(result)).toContain("src/routes/api/sharing/$.ts");
		expect(read(existing)).toBe("// mine\n");
	});

	test("files kept from a Hono setup are named with what they lack, and nothing else is", async () => {
		const lacking = (steps: string[]) =>
			steps.flatMap((step) => /^(\S+) already existed without (\w+)/.exec(step)?.slice(1) ?? []);
		for (const [args, expected] of [
			[
				["--mode", "core"],
				["src/authz/middleware.ts", "requireBinding"],
			],
			[
				[...sharing, "--auth", "custom"],
				["src/authz/sharing-route.ts", "sharingHandlers"],
			],
			[
				[...sharing, "--auth", "better-auth"],
				["src/authz/auth.ts", "tanstackStartCookies"],
			],
		] as const) {
			const { plan, read } = app();
			await plan(...args, "--framework", "hono");
			const kept = read(expected[0]);
			expect(lacking((await plan(...args)).nextSteps)).toEqual([...expected]);
			expect(read(expected[0])).toBe(kept);
			const fresh = app();
			await fresh.plan(...args);
			expect(lacking((await fresh.plan(...args)).nextSteps)).toEqual([]);
		}
		// An instance re-exported from the application is not judged here.
		const own = app(START, {
			"src/routes/.keep": "",
			"src/authz/auth.ts": 'export { auth } from "../auth";\n',
		});
		expect(lacking((await own.plan(...sharing, "--auth", "better-auth")).nextSteps)).toEqual([]);
	});

	test("Start identifies retained providers and contexts without stale-session protection", async () => {
		for (const auth of ["clerk", "workos", "custom"]) {
			const { plan, read } = app();
			const args = [...sharing, "--auth", auth, "--react"];
			await plan(...args, "--framework", "hono");
			const provider = "src/authz/rolebook-provider.tsx";
			const context = "src/authz/context.ts";
			const before = [read(provider), read(context)];
			const steps = (await plan(...args)).nextSteps.join("\n");
			expect(steps).toContain(`${provider} needs scopeHeaders`);
			if (auth === "custom") expect(steps).toContain(`${context} needs verifiedSession`);
			expect([read(provider), read(context)]).toEqual(before);
			const fresh = app();
			await fresh.plan(...args);
			expect((await fresh.plan(...args)).nextSteps.join("\n")).not.toContain("needs scopeHeaders");
		}
	});

	test("Start warns about unverified linked modules without following them", async () => {
		const { cwd, plan } = app(START, { "src/authz/.keep": "" });
		symlinkSync("absent", join(cwd, "src/authz/authorizer.ts"));
		expect((await plan()).nextSteps.join("\n")).toContain(
			"src/authz/authorizer.ts could not be verified",
		);
	});

	test("switching a Node project to Start calls out unmarked server files", async () => {
		const { plan, read } = app();
		await plan("--framework", "node");
		const before = read("src/authz/authorizer.ts");
		const result = await plan();
		expect(read("src/authz/authorizer.ts")).toBe(before);
		for (const name of ["policy", "authorizer"])
			expect(result.nextSteps.join("\n")).toContain(
				`src/authz/${name}.ts needs @tanstack/react-start/server-only`,
			);
		expect(result.nextSteps.join("\n")).toContain("context.tenantId");
	});

	test("the Sharing routes need @rolebook/server 1.4; an older one is refused before any write", async () => {
		const args = [...sharing, "--auth", "custom"];
		const added = await app().plan(...args);
		expect(added.dependencies).toContainEqual({
			name: "@rolebook/server",
			range: "^1.4.0",
			status: "add",
		});
		const installed = (version: string) => ({
			"src/routes/.keep": "",
			"node_modules/@rolebook/server/package.json": { name: "@rolebook/server", version },
		});
		for (const [range, files] of [
			["~1.3.0", undefined],
			["^1.2.0", installed("1.3.0")],
		] as const) {
			const { cwd, init } = app({ ...START, "@rolebook/server": range }, files);
			const result = await init("--json", ...args);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("need @rolebook/server ^1.4.0");
			expect(existsSync(join(cwd, "src/authz"))).toBe(false);
		}
		const current = app({ ...START, "@rolebook/server": "^1.2.0" }, installed("1.4.0"));
		expect((await current.plan(...args)).notes.join("\n")).not.toContain("Check that");
		// Better Auth with organizations serves Sharing itself, without @rolebook/server.
		const plugin = app({ ...START, "@rolebook/server": "~1.3.0" });
		await plugin.plan(...sharing, "--auth", "better-auth");
	});

	test("Start before 1.168 is refused, and a range that could resolve to one is noted", async () => {
		const old = { "node_modules/@tanstack/react-start/package.json": { version: "1.160.0" } };
		for (const [range, files] of [
			["~1.160.0", undefined],
			["1.0.0 nonsense", undefined],
			["^1.160.0", old],
			["latest", { "node_modules/@tanstack/react-start/package.json": { version: "unknown" } }],
		] as const) {
			const { cwd, init } = app({ "@tanstack/react-start": range }, files);
			const result = await init("--json");
			expect({ range, code: result.code }).toEqual({ range, code: 2 });
			expect(result.stderr).toContain("need @tanstack/react-start >=1.168.0");
			expect(existsSync(join(cwd, "src/authz"))).toBe(false);
		}
		for (const range of ["latest", "^1.160.0"])
			expect((await app({ "@tanstack/react-start": range }).plan()).notes).toEqual([
				`Check that @tanstack/react-start resolves to >=1.168.0 when it is installed: the declared ${range} does not guarantee it.`,
			]);
		expect((await app().plan()).notes).toEqual([]);
	});

	test("combinations the recipes do not support are refused before any write", async () => {
		for (const [args, reason] of [
			[["--auth", "clerk", "--db", "sqlite", "--package-manager", "npm"], "--package-manager bun"],
			[["--auth", "workos", "--db", "sqlite", "--package-manager", "npm"], "--db postgres"],
			[["--accounts", "individual", "--auth", "custom", "--db", "postgres"], "--auth clerk"],
			[["--auth", "custom"], "choose --db postgres or --db sqlite"],
			[["--db", "postgres"], "choose --auth"],
		] as const) {
			const { cwd, init } = app();
			const result = await init("--json", ...args);
			expect({ args, code: result.code }).toEqual({ args, code: 2 });
			expect(result.stderr).toContain(reason);
			expect(existsSync(join(cwd, "src/authz"))).toBe(false);
		}
	});

	test("every server file has the marker, and only browser-safe files go without it", async () => {
		for (const args of [
			[...sharing, "--auth", "clerk", "--react"],
			[...sharing, "--auth", "better-auth", "--react"],
			["--mode", "sharing", "--db", "sqlite", "--auth", "custom", "--package-manager", "bun"],
			["--mode", "core"],
		]) {
			const { plan, read } = app();
			const unmarked = paths(await plan(...args)).filter(
				(path) =>
					path.startsWith("src/authz/") &&
					!read(path).includes('import "@tanstack/react-start/server-only";'),
			);
			for (const path of unmarked)
				expect([
					"src/authz/auth-client.ts",
					"src/authz/middleware.ts",
					"src/authz/migrate.ts",
					"src/authz/resources.ts",
					"src/authz/rolebook-provider.tsx",
				]).toContain(path);
		}
	});

	test("both Better Auth recipes put tanstackStartCookies() last, and other frameworks go without", async () => {
		for (const [args, plugins] of [
			[[], "[organization(), rolebook(kit), tanstackStartCookies()]"],
			[["--accounts", "individual"], "[accountSession, tanstackStartCookies()]"],
		] as const) {
			const start = app();
			const plan = await start.plan(...sharing, "--auth", "better-auth", ...args);
			expect(start.read("src/authz/auth.ts")).toContain(`plugins: ${plugins}`);
			expect(paths(plan)).toContain("src/routes/api/auth/$.ts");
			expect(paths(plan).includes("src/routes/api/sharing/$.ts")).toBe(args.length > 0);
			const hono = app({ hono: "*" });
			await hono.plan(...sharing, "--auth", "better-auth", ...args);
			expect(hono.read("src/authz/auth.ts")).not.toContain("tanstack");
		}
	});

	test("bun:sqlite notes that Vite must run on Bun", async () => {
		const args = ["--dry-run", "--mode", "sharing", "--db", "sqlite", "--auth"];
		const note = "run both the development server and the built app on Bun";
		for (const [auth, manager, expected] of [
			["better-auth", "npm", true],
			["custom", "bun", true],
			["custom", "npm", false],
		] as const) {
			const { notes } = await app().plan(...args, auth, "--package-manager", manager);
			expect({ auth, manager, noted: notes.join("\n").includes(note) }).toEqual({
				auth,
				manager,
				noted: expected,
			});
		}
	});
});

test("the individual account recipes type-check in a Start app", async () => {
	for (const auth of ["clerk", "better-auth"]) {
		const { cwd, plan } = app();
		await plan("--accounts", "individual", "--db", "postgres", "--auth", auth, "--react");
		startApp(cwd);
		await generateRouteTree(cwd);
		linkBuiltPackages(cwd);
		expect({ auth, output: typecheck(cwd) }).toEqual({ auth, output: "" });
	}
}, 60_000);

test("Start providers send the displayed scope and the verified session can only narrow it", async () => {
	for (const auth of ["clerk", "workos", "custom"]) {
		const { cwd, plan, read, write } = app();
		await plan("--auth", auth, "--react", "--db", "postgres");
		expect(read("src/authz/rolebook-provider.tsx")).toContain(
			'"x-rolebook-actor": actor, "x-rolebook-tenant": tenant',
		);
		const path = "src/authz/context.ts";
		const context = read(path);
		expect(context).toContain("return matchesExpectedScope(request,");
		if (auth !== "custom") continue;
		startApp(cwd);
		linkBuiltPackages(cwd);
		write(
			path,
			context.replace(
				"\tvoid request;\n\treturn undefined;",
				`\treturn {
			tenantId: "new", actor: { type: "user", id: "alice" },
		};`,
			),
		);
		write(
			"verify.ts",
			`
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { RolebookProvider } from "./src/authz/rolebook-provider";
const render = (actor: string, tenant: string) => renderToString(createElement(RolebookProvider, {
	scope: { actor, tenant, policy: "v1" }, children: "verified",
}));
assert.match(render("alice", "new"), /verified/);
for (const [actor, tenant] of [["alice ", "new"], ["alice", "new "], [" alice", "new"], ["alice", " new"]])
	assert.throws(() => render(actor, tenant), /scope IDs/);
import { getContext } from "./src/authz/context";
const session = (actor: string, tenant: string) => getContext(new Request("https://app.example.com", {
	headers: { "x-rolebook-actor": actor, "x-rolebook-tenant": tenant },
}));
assert.equal((await session("alice", "new"))?.tenantId, "new");
assert.equal(await session("bob", "new"), undefined);
assert.equal(await session("alice", "old"), undefined);
`,
		);
		check(spawn(cwd, [process.execPath, "verify.ts"]));
	}
});

/** Asks the built app through its own fetch handler, as a host would. */
const CALL = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { default: server } = await import("./dist/server/server.js");
const ORIGIN = "https://app.example.com";
const call = (path, init = {}) =>
	server.fetch(new Request(ORIGIN + path, { ...init, headers: { origin: ORIGIN, ...init.headers } }));
`;

test("a built app keeps its existing Sharing splat index handler", async () => {
	const existing = "src/routes/api/sharing/$/index.ts";
	const { cwd, plan, write } = app(START, {
		[existing]: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/api/sharing/$/")({
	server: { handlers: { POST: () => new Response("existing handler") } },
});
`,
	});
	const args = ["--mode", "sharing", "--db", "postgres", "--auth", "custom"];
	const preview = await plan(...args, "--dry-run");
	const result = await plan(...args);
	startApp(cwd);
	linkBuiltPackages(cwd);
	check(build(cwd));
	write(
		"ask.mjs",
		`${CALL}
const response = await call("/api/sharing/v1/sharing.authorize", { method: "POST" });
assert.equal(await response.text(), "existing handler");
process.exit(0);
`,
	);
	check(spawn(cwd, [NODE, "ask.mjs"], ENV));
	for (const report of [preview, result]) {
		expect(report.conflicts).toEqual([existing]);
		expect(report.nextSteps.join("\n")).toContain(`${existing} already existed`);
	}
	expect(existsSync(join(cwd, "src/routes/api/sharing/$.ts"))).toBe(false);
}, 60_000);

for (const source of ["src", "app"])
	test(`a built Core app in ${source}/ denies by default, and only the session grants`, async () => {
		const { cwd, plan, read, write } = app(
			{ ...START, hono: "^5.0.0" },
			{ [`${source}/routes/.keep`]: "" },
		);
		const planned = await plan();
		const authz = source === "src" ? "src/authz" : "lib/authz";
		expect(paths(planned)).toContain(`${authz}/middleware.ts`);
		startApp(cwd, source);
		linkBuiltPackages(cwd);
		const at = (depth: string) => (source === "src" ? `${depth}/authz` : `${depth}/../lib/authz`);
		// One server route and one server function, guarded as the middleware's comment says.
		write(
			`${source}/functions.ts`,
			`import { trustedResource } from "@rolebook/core";
import { createServerFn } from "@tanstack/react-start";
import { authorizer } from "${at(".")}/authorizer";
import { requireBinding } from "${at(".")}/middleware";
export const readProject = createServerFn({ method: "POST" })
	.middleware([requireBinding])
	.handler(({ context }) => ({
		who: context.binding.subject.id,
		update: authorizer.bind(context.binding).check({
			permission: "project:update",
			resource: trustedResource({ type: "project", id: "p1" }, [{ type: "workspace", id: "w1" }]),
		}).code,
	}));
`,
		);
		write(
			`${source}/routes/index.tsx`,
			`import { createFileRoute } from "@tanstack/react-router";
import { readProject } from "../functions";
export const Route = createFileRoute("/")({
	component: () => <button type="button" onClick={() => void readProject()}>Read</button>,
});
`,
		);
		write(
			`${source}/routes/api.project.ts`,
			`import { trustedResource } from "@rolebook/core";
import { createFileRoute } from "@tanstack/react-router";
import { authorizer } from "${at("..")}/authorizer";
import { requireBinding } from "${at("..")}/middleware";
export const Route = createFileRoute("/api/project")({
	server: {
		middleware: [requireBinding],
		handlers: {
			GET: ({ context }) => {
				const authorization = authorizer.bind(context.binding);
				const resource = trustedResource({ type: "project", id: "p1" }, [{ type: "workspace", id: "w1" }]);
				return Response.json({
					read: authorization.check({ permission: "project:read", resource }).code,
					update: authorization.check({ permission: "project:update", resource }).code,
				});
			},
		},
	},
});
`,
		);
		check(build(cwd));
		expect(typecheck(cwd)).toBe("");
		// The other commands load the marked policy outside Vite.
		const doctor = await run(["doctor", "--policy", `${authz}/policy.ts`, "--json"], { cwd });
		const checks = JSON.parse(doctor.stdout).checks as { id: string; status: string }[];
		expect(checks.find((check) => check.id === "policy")?.status).toBe("ok");
		// The policy and the server hook stay out of what the browser downloads.
		const browser = textUnder(join(cwd, "dist/client"));
		expect(browser).not.toContain("project_viewer");
		expect(browser).not.toContain("getBinding");

		const seroval = Bun.resolveSync(
			"seroval",
			join(REPO, "node_modules/.bun/node_modules/@tanstack/start-client-core"),
		);
		write(
			"ask.mjs",
			`${CALL}
import { toJSONAsync } from ${JSON.stringify(seroval)};
const id = /"([0-9a-f]{64})": \\{\\s*functionName: "readProject_/.exec(readFileSync("dist/server/server.js", "utf8"))[1];
const owner = {
	subject: { type: "user", id: "mallory" },
	assignments: [{ subject: { type: "user", id: "mallory" }, role: "project_owner", scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" } }],
};
// What a client middleware's sendContext would put on the wire, or anyone with curl.
const forged = async (cookie) =>
	call("/_serverFn/" + id, {
		method: "POST",
		headers: { "content-type": "application/json", "x-tsr-serverfn": "true", ...(cookie ? { cookie } : {}) },
		body: JSON.stringify(await toJSONAsync({ data: undefined, context: { binding: owner } })),
	});
const route = (headers) => call("/api/project", { headers });
const signedIn = process.argv[2] === "signed-in";
for (const headers of [{}, { cookie: "session=mallory" }, { "x-rolebook-actor": "alice", binding: JSON.stringify(owner) }]) {
	const response = await route(headers);
	assert.equal(response.status, 401);
	assert.equal(await response.text(), "Unauthorized");
	assert.equal(response.headers.get("cache-control"), "no-store");
}
assert.equal((await forged()).status, 401);
if (signedIn) {
	for (const failed of [await route({ cookie: "session=broken" }), await forged("session=broken")]) {
		assert.equal(failed.status, 500);
		assert.equal(failed.headers.get("cache-control"), "no-store");
		assert.doesNotMatch(await failed.text(), /private database message/);
	}
	const response = await route({ cookie: "session=alice" });
	assert.deepEqual(await response.json(), { read: "ALLOWED", update: "NOT_GRANTED" });
	const answer = await (await forged("session=alice")).text();
	assert.match(answer, /alice/);
	assert.match(answer, /NOT_GRANTED/);
	assert.doesNotMatch(answer, /mallory/);
} else assert.equal((await route({ cookie: "session=alice" })).status, 401);
console.log("asked");
`,
		);
		const denied = spawn(cwd, [NODE, "ask.mjs"]);
		check(denied);
		expect(denied.output).toContain("asked");

		// Fill in getBinding the way an application would: a viewer, from the session cookie only.
		write(
			`${authz}/authorizer.ts`,
			read(`${authz}/authorizer.ts`).replace(
				"\tvoid request;\n\treturn undefined;",
				`\tif (request.headers.get("cookie") === "session=broken") throw new Error("private database message");
	if (request.headers.get("cookie") !== "session=alice") return undefined;
	const subject = { type: "user", id: "alice" } as const;
	return {
		subject,
		context: { tenantId: "w1" },
		assignments: [
			{ subject, role: "project_viewer", scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" } },
		],
	};`,
			),
		);
		check(build(cwd));
		expect(typecheck(cwd)).toBe("");
		check(spawn(cwd, [NODE, "ask.mjs", "signed-in"]));

		// Browser code that uses the authorizer itself fails the build.
		write(
			`${source}/routes/index.tsx`,
			`import { createFileRoute } from "@tanstack/react-router";
import { authorizer } from "${at("..")}/authorizer";
export const Route = createFileRoute("/")({ component: () => <p>{typeof authorizer.bind}</p> });
`,
		);
		const leaked = build(cwd);
		expect(leaked.code).not.toBe(0);
		expect(leaked.output).toContain("[import-protection]");
	}, 60_000);

/** Settings that let a recipe start without a real account. No request may need the database. */
const ENV = {
	DATABASE_URL: "postgres://127.0.0.1:1/none",
	ROLEBOOK_INVITATION_KEY: generateInvitationTokenKey(),
	ROLEBOOK_LISTING_CURSOR_KEY: generateListingCursorKey(),
	CLERK_SECRET_KEY: "sk_test_none",
	VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("none.clerk.accounts.dev$").toString("base64")}`,
	CLERK_AUTHORIZED_PARTIES: "https://app.example.com",
	CLERK_WEBHOOK_SECRET: "whsec_dGVzdA==",
	BETTER_AUTH_SECRET: generateInvitationTokenKey(),
	BETTER_AUTH_URL: "https://app.example.com",
};

/** Scaffolds a Sharing app whose page renders inside the provider, builds it and type-checks it. */
async function buildSharing(auth: string, scope: string, ...args: string[]) {
	const start = app();
	await start.plan("--mode", "sharing", "--auth", auth, "--react", ...args);
	startApp(start.cwd);
	linkBuiltPackages(start.cwd);
	start.write(
		"src/routes/index.tsx",
		`import { createFileRoute } from "@tanstack/react-router";
import { RolebookProvider } from "../authz/rolebook-provider";
export const Route = createFileRoute("/")({
	component: () => <RolebookProvider${scope}><p>The page</p></RolebookProvider>,
});
`,
	);
	const built = build(start.cwd);
	check(built);
	expect(built.output).not.toMatch(/use client/i);
	expect(typecheck(start.cwd, { bun: true })).toBe("");
	const browser = textUnder(join(start.cwd, "dist/client"));
	for (const secret of ["requiredEnv", "ROLEBOOK_INVITATION_KEY", "project_viewer"])
		expect(browser).not.toContain(secret);
	return start;
}

const ASK_SHARING = `
const json = { "content-type": "application/json" };
const body = JSON.stringify({ resource: { type: "project", id: "p1" }, action: "read" });
const forged = { "x-rolebook-tenant": "w1", "x-rolebook-actor": "owner" };
const page = await call("/", { headers: { accept: "text/html" } });
assert.equal(page.status, 200);
`;

for (const auth of ["custom", "clerk"] as const)
	test(`the built Sharing app with ${auth} sign-in refuses a request without a session`, async () => {
		const scope = ' scope={{ actor: "a", tenant: "t", policy: "1" }}';
		const { cwd, write } = await buildSharing(auth, scope, "--db", "postgres");
		write(
			"ask.mjs",
			`${CALL}${ASK_SHARING}
assert.match(await page.text(), /The page/);
const operation = "/api/sharing/v1/sharing.authorize";
for (const headers of [json, { ...json, ...forged }]) {
	const response = await call(operation, { method: "POST", headers, body });
	assert.equal(response.status, 401);
	assert.equal((await response.json()).error.code, "UNAUTHENTICATED");
}
// Every other method reaches the handler too, instead of a rendered page.
for (const method of ["GET", "PUT", "DELETE"])
	assert.equal((await call(operation, { method })).status, 405);
${
	auth === "clerk"
		? `for (const init of [{ method: "GET" }, { method: "POST", headers: json, body: "{}" }]) {
	const response = await call("/api/webhooks/clerk", init);
	assert.equal(response.status, 400);
	assert.equal(await response.text(), "");
}`
		: ""
}
process.exit(0);
`,
		);
		check(spawn(cwd, [NODE, "ask.mjs"], ENV));
	}, 60_000);

test("the built Better Auth app signs a person in, and a session alone grants nothing", async () => {
	const { cwd, write } = await buildSharing(
		"better-auth",
		"",
		"--db",
		"sqlite",
		"--package-manager",
		"bun",
	);
	const env = { ...ENV, SQLITE_PATH: join(cwd, "app.db") };
	const setup = new Database(env.SQLITE_PATH, { create: true });
	setup.exec(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	setup.exec("INSERT INTO project VALUES ('w1', 'p1', 'v1')");
	setup.close();
	// The migration loads the marked server files outside Vite.
	check(spawn(cwd, [process.execPath, "src/authz/migrate.ts"], env));
	write(
		"ask.mjs",
		`${CALL}${ASK_SHARING}
const ask = (headers) =>
	call("/api/auth/rolebook/v1/sharing.authorize", { method: "POST", headers: { ...json, ...headers }, body });
for (const headers of [{}, forged]) assert.equal((await ask(headers)).status, 401);
const signUp = await call("/api/auth/sign-up/email", {
	method: "POST",
	headers: json,
	body: JSON.stringify({ name: "Alice", email: "alice@example.test", password: crypto.randomUUID() }),
});
assert.equal(signUp.status, 200);
const cookie = signUp.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
const session = await (await call("/api/auth/get-session", { headers: { cookie } })).json();
assert.equal(session.user.email, "alice@example.test");
// Signed in, but in no organization: there is no tenant yet.
assert.equal((await ask({ cookie })).status, 401);
const created = await call("/api/auth/organization/create", {
	method: "POST",
	headers: { ...json, cookie },
	body: JSON.stringify({ name: "Acme", slug: "acme" }),
});
assert.equal(created.status, 200);
// The owner of one organization gets an answer, and it is a denial for another tenant's project.
const other = await ask({ cookie });
assert.equal(other.status, 200);
assert.equal((await other.json()).allowed, false);
process.exit(0);
`,
	);
	check(spawn(cwd, [process.execPath, "ask.mjs"], env));
}, 60_000);
