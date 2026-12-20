import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "./harness.js";
import { linkBuiltPackages, typecheck } from "./scaffold-check.js";
import { project } from "./temp.js";

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function setup(files: Record<string, string | object> = {}) {
	const cwd = project({ "package.json": { type: "module" }, ...files });
	scratch.push(cwd);
	return {
		cwd,
		init: (...args: string[]) => run(["init", "--json", ...args], { cwd }),
		read: (name: string) => readFileSync(join(cwd, "lib/authz", name), "utf8"),
	};
}

const individual = ["--accounts", "individual"];
test("individual accounts require sharing, a supported provider and PostgreSQL", async () => {
	const { init } = setup();
	for (const args of [
		["--accounts", "other"],
		[...individual, "--mode", "core"],
		[...individual, "--auth", "workos", "--db", "postgres"],
		[...individual, "--auth", "custom", "--db", "postgres"],
		[...individual, "--auth", "clerk", "--db", "sqlite"],
	])
		expect((await init(...args)).code).not.toBe(0);
	const oldSharing = setup({
		"package.json": { dependencies: { "@rolebook/sharing": "2.0.0" } },
	});
	expect(
		(await oldSharing.init(...individual, "--auth", "clerk", "--db", "postgres")).stderr,
	).toContain("^2.0.1");
	const pinned = setup({
		"package.json": { dependencies: { "@rolebook/sharing-postgres": "1.2.0" } },
	});
	expect(
		(await pinned.init(...individual, "--auth", "clerk", "--db", "postgres")).stderr,
	).toContain("^1.3.0");
});

for (const provider of ["clerk", "better-auth"]) {
	const args = ["--auth", provider, "--db", "postgres"];
	test(`${provider} refuses mixed scaffolds in both directions and preserves existing files`, async () => {
		const org = setup();
		expect((await org.init(...args)).code).toBe(0);
		expect((await org.init(...args, ...individual, "--dry-run")).stderr).toContain(
			"Incompatible account",
		);
		mkdirSync(join(org.cwd, "src"));
		expect((await org.init(...args, ...individual, "--framework", "next")).stderr).toContain(
			"Incompatible account",
		);
		const route = "app/api/auth/[...all]/route.ts";
		const app = setup({ [route]: "// existing auth" });
		const flags = [...args, ...individual, "--framework", "next"];
		expect((await app.init(...flags)).code).toBe(0);
		expect((await app.init(...flags)).code).toBe(0);
		expect(readFileSync(join(app.cwd, route), "utf8")).toBe("// existing auth");
		expect((await app.init(...args)).stderr).toContain("Incompatible account");
		expect(
			(
				await app.init(
					...individual,
					"--db",
					"postgres",
					"--auth",
					provider === "clerk" ? "better-auth" : "clerk",
				)
			).code,
		).not.toBe(0);
	});

	test(`${provider} generates a typed individual stack and accepts only verified session scope`, async () => {
		const { cwd, init, read } = setup();
		const result = await init(...args, ...individual, "--framework", "next", "--react");
		expect(result.stderr).toBe("");
		const plan = JSON.parse(result.stdout);
		expect(plan.choices.accounts).toEqual({ value: "individual", source: "flag" });
		expect(plan.devDependencies).toContainEqual({
			name: "@rolebook/cli",
			range: "^1.3.0",
			status: "add",
		});
		expect(plan.dependencies).toContainEqual({
			name: "@rolebook/sharing-postgres",
			range: "^1.3.0",
			status: "add",
		});
		expect(result.stdout).not.toMatch(/webhook|@rolebook\/better-auth|sharing-clerk|organization/i);
		expect(read("policy.ts") + read("database.ts")).not.toMatch(/workspace|organization/i);
		expect(read("database.ts")).toContain('"tenant_id"');
		expect(read("sharing-options.ts")).toContain("features: { listing: true }");
		expect(read("rolebook-provider.tsx")).toContain("@rolebook/client");
		expect(read("rolebook-provider.tsx")).toContain(
			'"x-rolebook-actor": actor, "x-rolebook-tenant": tenant',
		);
		expect(read("rolebook-provider.tsx")).toContain("[actor, tenant]");
		expect(read("migrate.ts")).toContain("planPostgresSharingStackMigrations");
		expect(read("identity.ts")).toContain(`provider: "${provider}"`);
		if (provider === "better-auth") expect(read("auth.ts")).not.toContain("organization");
		linkBuiltPackages(cwd);
		expect(typecheck(cwd)).toBe("");

		// Substitute only the session SDK. The generated database descriptor and account
		// identity are real. No SQL should be necessary to construct a request context.
		writeFileSync(
			join(cwd, "lib/authz/context.ts"),
			read("context.ts").replace(
				provider === "clerk" ? '"@clerk/backend"' : '"./auth"',
				'"./session"',
			),
		);
		writeFileSync(
			join(cwd, "lib/authz/session.ts"),
			`
import assert from "node:assert/strict";
export let session;
export function set(value) { session = value; }
export function createClerkClient() {
 return {authenticateRequest(request, options) {
 assert.deepEqual(options, {authorizedParties:["https://app.test","http://localhost:3000"],acceptsToken:"session_token"});
 return {isAuthenticated: !!session,tokenType:session?.tokenType ?? "session_token",toAuth:()=>({userId:session.user.id,orgId:"untrusted",metadata:{tenant:"wrong"}})};
 }};
}
export const createAuthEndpoint = (_path, _options, handler) => handler;
export const isStateful = () => true;
export const getAuthoritativeSessionFromCtx = ({headers}) => {
 assert.equal(headers.get("cookie"),"session=test");
 return session;
};
export const auth = {api:{async rolebookAccountSession(input) {
 const {accountSession} = await import("./account-session");
 return accountSession.endpoints.rolebookAccountSession(input);
}}};
`,
		);
		if (provider === "better-auth")
			writeFileSync(
				join(cwd, "lib/authz/account-session.ts"),
				read("account-session.ts").replace('"better-auth/api"', '"./session"'),
			);
		writeFileSync(
			join(cwd, "verify.ts"),
			`
import assert from "node:assert/strict";
import {getContext} from "./lib/authz/context";
import {set} from "./lib/authz/session";
const context = (headers={})=>getContext(new Request("https://app.test/api/sharing",{headers:{cookie:"session=test",...headers}}));
assert.equal(await context(),undefined);
const signIn = (id,userId=id)=>set({user:{id},session:{userId,activeOrganizationId:"wrong"}});
for(const id of [null,undefined,123,""," user","bad\\nvalue","a".repeat(129)]) {
 signIn(id);
 assert.equal(await context(),undefined);
}
${provider === "better-auth" ? 'signIn("user","other"); assert.equal(await context(),undefined);' : 'set({user:{id:"user"},tokenType:"api_key"}); assert.equal(await context(),undefined);'}
signIn("user");
const tenantId="account:${provider}:test";
const expected = {tenantId,actor:{type:"user",id:"user"}};
assert.deepEqual(await context(),expected);
assert.deepEqual(await context({"x-rolebook-actor":"user","x-rolebook-tenant":tenantId}),expected);
for(const selector of ["workspace","workspaceId","workspace_id"])
 assert.equal(await getContext(new Request("https://app.test/api/sharing?"+selector+"=other",{headers:{cookie:"session=test"}})),undefined);
for (const header of ["x-rolebook-actor","x-rolebook-tenant","x-rolebook-workspace","x-rolebook-workspace-id"])
 for(const value of ["","other"]) assert.equal(await context({[header]:value}),undefined);
`,
		);
		const verify = (origins: string, entry = "verify.ts") =>
			Bun.spawnSync([process.execPath, entry], {
				cwd,
				env: {
					...process.env,
					DATABASE_URL: "postgres://localhost/example",
					ROLEBOOK_ACCOUNT_NAMESPACE: "test",
					CLERK_SECRET_KEY: "test",
					NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "test",
					CLERK_AUTHORIZED_PARTIES: origins,
				},
			});
		const verified = verify("https://app.test,http://localhost:3000");
		expect(verified.stderr.toString()).toBe("");
		expect(verified.exitCode).toBe(0);
		if (provider === "clerk")
			for (const invalid of [
				"",
				"https://app.test,",
				"https://app.test/",
				"ftp://app.test",
				"https://user@app.test",
			])
				expect(verify(invalid, "lib/authz/context.ts").exitCode).not.toBe(0);
	}, 30000);
}

test("Better Auth reads the stored subject even when customSession replaces both IDs", async () => {
	const { cwd, init, read } = setup();
	expect(
		(await init(...individual, "--db", "postgres", "--auth", "better-auth", "--framework", "next"))
			.code,
	).toBe(0);
	linkBuiltPackages(cwd);
	// Keep Sharing on its generated pg executor. Only the test sign-in store is in memory.
	writeFileSync(
		join(cwd, "lib/authz/auth.ts"),
		read("auth.ts")
			.replace(
				'import { pool } from "./database";',
				'import { Database } from "bun:sqlite";\nimport { customSession } from "better-auth/plugins";\nimport { createAuthMiddleware } from "better-auth/api";',
			)
			.replace(
				"database: pool,",
				'database: new Database(":memory:"), baseURL:"http://app.test", hooks:{after:createAuthMiddleware(async ctx => { if(ctx.path === "/rolebook/account-session") return globalThis.replaceAnswer?.(ctx.context.returned); })},',
			)
			.replace(
				"plugins: [accountSession]",
				'plugins: [accountSession, customSession(async ({user,session}) => ({user:{...user,id:"projected"},session:{...session,userId:"projected"}}))]',
			),
	);
	writeFileSync(
		join(cwd, "check-session.ts"),
		`
import assert from "node:assert/strict";
import { auth } from "./lib/authz/auth";
import { getContext } from "./lib/authz/context";
await (await auth.$context).runMigrations();
const origin="http://app.test";
const signUp = await auth.handler(new Request(origin+"/api/auth/sign-up/email",{
    method:"POST", headers:{"content-type":"application/json",origin},
    body:JSON.stringify({name:"Alice",email:"alice@example.test",password:crypto.randomUUID()}),
}));
assert.equal(signUp.status,200);
const {user}=await signUp.json();
const headers={cookie:signUp.headers.getSetCookie().map(s=>s.split(";")[0]).join("; ")};
const projected=await auth.api.getSession({headers});
assert.equal(projected.user.id,"projected");
assert.equal(projected.session.userId,"projected");
const context=await getContext(new Request(origin+"/api/sharing",{headers}));
assert.equal(context.actor.id,user.id);
assert.notEqual(context.actor.id,"projected");
const read = () => getContext(new Request(origin+"/api/sharing",{headers}));
assert.deepEqual(await Promise.all([read(),read()]),[context,context]);
globalThis.replaceAnswer = () => ({userId:"other",sessionUserId:"other"});
assert.equal(await read(),undefined);
globalThis.replaceAnswer = answer => ({...answer});
assert.equal(await read(),undefined);
let second;
// Hold the first hook until the second call has produced its own genuine answer.
let finish;
const other = new Promise(resolve => {finish = resolve;});
globalThis.replaceAnswer = answer => {
 if (!second) { second = answer; return other; }
 finish(answer);
 return answer;
};
const concurrent = await Promise.all([read(),read()]);
assert.equal(concurrent.filter(value => value === undefined).length,1);
assert.equal(concurrent.find(Boolean).actor.id,user.id);
globalThis.replaceAnswer = () => second;
assert.equal(await read(),undefined);
assert.equal((await auth.handler(new Request(origin+"/api/auth/rolebook/account-session",{headers}))).status,404);
`,
	);
	const result = Bun.spawnSync([process.execPath, "check-session.ts"], {
		cwd,
		env: {
			...process.env,
			BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
			DATABASE_URL: "postgres://localhost/example",
			ROLEBOOK_ACCOUNT_NAMESPACE: "test",
		},
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}, 30000);
