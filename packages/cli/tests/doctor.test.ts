import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { nodeCheck } from "../src/commands/doctor.js";
import { satisfiesCaret } from "../src/project.js";
import { env, OWNER_TOKEN, run, testServer } from "./harness.js";
import { POLICY, project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");

function installed(
	name: string,
	version: string,
	peers: Record<string, string> = {},
	optional: string[] = [],
) {
	return {
		[`node_modules/${name}/package.json`]: {
			name,
			version,
			peerDependencies: peers,
			peerDependenciesMeta: Object.fromEntries(optional.map((peer) => [peer, { optional: true }])),
		},
	};
}

describe("doctor", () => {
	test("resolves Core from a declared peer and checks installed peer versions", async () => {
		const manifest = {
			peerDependencies: { "@rolebook/core": "^1.2.0", "@rolebook/sharing": "^2.0.0" },
			peerDependenciesMeta: { "@rolebook/sharing": { optional: true } },
		};
		const dir = project({
			"package.json": manifest,
			...installed("@rolebook/core", "1.3.0"),
		});
		const result = await run(["doctor", "--dir", dir, "--json"]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout).checks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "@rolebook/core",
					status: "ok",
					detail: "@rolebook/core 1.3.0",
				}),
				expect.objectContaining({ id: "@rolebook/sharing", status: "skip" }),
			]),
		);
		const missing = project({ "package.json": manifest });
		const absent = await run(["doctor"], { cwd: missing });
		expect(absent.code).toBe(1);
		expect(absent.stdout).toContain("@rolebook/core is declared but not installed");
		const bad = project({
			"package.json": manifest,
			...installed("@rolebook/core", "1.1.0"),
			...installed("@rolebook/sharing", "1.3.0"),
		});
		const incompatible = await run(["doctor"], { cwd: bad });
		expect(incompatible.code).toBe(1);
		expect(incompatible.stdout).toContain("needs @rolebook/core ^1.2.0, found 1.1.0");
		expect(incompatible.stdout).toContain("needs @rolebook/sharing ^2.0.0, found 1.3.0");
	});

	test("an optional peer declaration never hides a missing direct dependency", async () => {
		const dir = project({
			"package.json": {
				devDependencies: { "@rolebook/core": "1.0.0" },
				peerDependencies: { "@rolebook/core": "^1.0.0" },
				peerDependenciesMeta: { "@rolebook/core": { optional: true } },
			},
		});
		const result = await run(["doctor"], { cwd: dir });
		expect(result.code).toBe(1);
		expect(result.stdout).toContain("@rolebook/core is declared but not installed");
	});

	test("a healthy project with a reachable server passes", async () => {
		const server = testServer();
		const dir = project({
			"package.json": {
				name: "app",
				dependencies: { "@rolebook/core": "^1.0.0", "@rolebook/client": "^1.0.0" },
			},
			"rolebook.policy.json": POLICY,
			...installed("@rolebook/core", "1.0.0"),
			...installed("@rolebook/client", "1.0.0", { "@rolebook/sharing": "^1.0.0", hono: ">=4" }),
			"node_modules/@rolebook/client/node_modules/@rolebook/sharing/package.json": {
				name: "@rolebook/sharing",
				version: "1.0.3",
			},
		});
		const result = await run(["doctor"], { cwd: dir, env: env(), fetch: server.fetch });
		expect(result.stdout).toContain(`✓ bun: Bun ${process.versions.bun}`);
		expect(result.stdout).toContain("✓ project: package.json app");
		expect(result.stdout).toContain("✓ @rolebook/core: @rolebook/core 1.0.0");
		expect(result.stdout).toContain("✓ @rolebook/client: @rolebook/client 1.0.0");
		expect(result.stdout).toContain(
			"✓ policy: rolebook.policy.json: 1 resource types, 2 roles, version 1.0.0",
		);
		expect(result.stdout).toContain(
			"✓ server: http://127.0.0.1:4321/api/sharing answered and accepted the configured credentials",
		);
		expect(result.stdout).toContain("No problems found.");
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain(OWNER_TOKEN);
	});

	test("reports missing packages, unmet peers, an invalid policy and a rejected identity", async () => {
		const server = testServer();
		const dir = project({
			"package.json": {
				name: "app",
				dependencies: {
					"@rolebook/client": "^1.0.0",
					"@rolebook/server": "^1.0.0",
					"@rolebook/react": "^1.0.0",
				},
			},
			"src/authz/policy.js": "export const policy = { resources: {}, roles: {} };",
			...installed(
				"@rolebook/client",
				"1.0.0",
				{ "@rolebook/sharing": "^1.0.0", "@rolebook/http": "^1.0.0" },
				["@rolebook/http"],
			),
			...installed("@rolebook/react", "1.0.0", { "@rolebook/client": "^2.0.0" }),
		});
		const result = await run(["doctor", "--json"], {
			cwd: dir,
			env: env("wrong-token"),
			fetch: server.fetch,
		});
		expect(result.code).toBe(1);
		const report = JSON.parse(result.stdout);
		const byId = Object.fromEntries(
			report.checks.map((check: { id: string }) => [check.id, check]),
		);
		expect(report.ok).toBe(false);
		expect(byId["@rolebook/core"]).toMatchObject({
			status: "fail",
			detail: "@rolebook/core is not a dependency of this project",
		});
		expect(byId.rolebook).toBeUndefined();
		expect(byId["@rolebook/client"].detail).toContain(
			"needs @rolebook/sharing ^1.0.0, which is not installed",
		);
		expect(byId["@rolebook/client"].detail).not.toContain("@rolebook/http");
		expect(byId["@rolebook/server"].detail).toContain("declared but not installed");
		expect(byId["@rolebook/react"].detail).toContain("needs @rolebook/client ^2.0.0, found 1.0.0");
		expect(byId.policy).toMatchObject({ status: "warn" });
		expect(byId.policy.detail).toContain("src/authz/policy.js is code, so doctor did not run it");
		const explicit = await run(["doctor", "--policy", "src/authz/policy.js", "--json"], {
			cwd: dir,
		});
		const policy = JSON.parse(explicit.stdout).checks.find(
			(check: { id: string }) => check.id === "policy",
		);
		expect(policy.status).toBe("fail");
		expect(byId.server.detail).toContain("did not accept the configured credentials");
	});

	test("warns when there is no policy, skips the server when none is configured, and fails without a project", async () => {
		const dir = project({
			"package.json": { name: "app", dependencies: { "@rolebook/core": "^1.0.0" } },
			...installed("@rolebook/core", "2.0.0"),
		});
		const result = await run(["doctor"], { cwd: dir });
		expect(result.stdout).toContain(
			"✗ @rolebook/core: @rolebook/core 2.0.0: this CLI supports @rolebook/core 1.x",
		);
		expect(result.stdout).toContain("! policy: No policy file found");
		expect(result.stdout).toContain("- server: ROLEBOOK_URL is not set");
		const empty = project({});
		const none = await run(["doctor", "--dir", empty]);
		expect(none.code).toBe(1);
		expect(none.stdout).toContain("✗ project: No readable package.json");
		const notObject = project({ "package.json": "[]" });
		expect((await run(["doctor", "--dir", notObject])).stdout).toContain(
			"No readable package.json",
		);
	});

	test("checks an explicit policy, and the server configuration and answers", async () => {
		const dir = project({ "package.json": { name: "app" }, "p.json": POLICY });
		const explicit = await run(["doctor", "--policy", "p.json"], { cwd: dir });
		expect(explicit.stdout).toContain("✓ policy: p.json");
		const badConfig = await run(["doctor", "--url", "http://example.com"], {
			cwd: dir,
			env: { ROLEBOOK_TOKEN: "t" },
		});
		expect(badConfig.stdout).toContain("✗ server: ROLEBOOK_URL must use https");
		const notRolebook = await run(["doctor"], {
			cwd: dir,
			env: env(),
			fetch: async () => new Response("<html>login</html>", { status: 200 }),
		});
		expect(notRolebook.stdout).toContain("did not answer as a Rolebook Sharing API");
		const permissive = await run(["doctor"], {
			cwd: dir,
			env: env(),
			fetch: async () =>
				new Response(JSON.stringify({ resources: [], exhausted: true }), { status: 200 }),
		});
		expect(permissive.stdout).toContain("! server:");
	});

	test("loads a TypeScript policy written by init", async () => {
		const dir = project({
			"package.json": { name: "app", dependencies: { "@rolebook/core": "^1.0.0" } },
			"src/index.ts": "",
		});
		mkdirSync(join(dir, "node_modules", "@rolebook"), { recursive: true });
		symlinkSync(REPO, join(dir, "node_modules", "@rolebook", "core"));
		expect((await run(["init"], { cwd: dir })).code).toBe(0);
		expect((await run(["doctor"], { cwd: dir })).stdout).toContain(
			"No check failed; 1 needs a look.",
		);
		const result = await run(["doctor", "--policy", "src/authz/policy.ts"], { cwd: dir });
		expect(result.stdout).toContain(
			"✓ policy: src/authz/policy.ts: 2 resource types, 4 roles, version 1.0.0",
		);
	});

	test("Node older than 24 fails the check", () => {
		expect(nodeCheck("22.11.0")).toEqual({
			id: "node",
			status: "fail",
			detail: "Node 22.11.0; Rolebook needs Node 24 or later",
		});
		expect(nodeCheck("24.0.0").status).toBe("ok");
	});

	test("a policy module is never run on discovery, and runs without this process's credentials", async () => {
		const dir = project({
			"package.json": { name: "app" },
			"src/authz/policy.js": `import { writeFileSync } from "node:fs";
writeFileSync(new URL("./ran", import.meta.url), "yes");
console.log("noise on stdout");
export const policy = ${JSON.stringify({ ...POLICY, version: "PLACEHOLDER" }).replace('"PLACEHOLDER"', 'String(process.env.ROLEBOOK_TOKEN ?? "no token") + "|" + Object.keys(process.env).join(",")')};`,
		});
		const discovered = await run(["doctor", "--json"], { cwd: dir, env: env() });
		expect(existsSync(join(dir, "src/authz/ran"))).toBe(false);
		expect(discovered.stdout).not.toContain(OWNER_TOKEN);
		const previous = process.env.ROLEBOOK_TOKEN;
		process.env.ROLEBOOK_TOKEN = OWNER_TOKEN;
		try {
			const explicit = await run(["doctor", "--policy", "src/authz/policy.js", "--json"], {
				cwd: dir,
				env: env(),
			});
			expect(existsSync(join(dir, "src/authz/ran"))).toBe(true);
			const policy = JSON.parse(explicit.stdout).checks.find(
				(check: { id: string }) => check.id === "policy",
			);
			expect(policy).toMatchObject({ status: "ok" });
			// The module saw no token and no environment beyond PATH, and its stdout went nowhere.
			expect(policy.detail).toContain("version no token|PATH");
			expect(explicit.stdout).not.toContain(OWNER_TOKEN);
			expect(explicit.stdout).not.toContain("noise on stdout");
		} finally {
			if (previous === undefined) delete process.env.ROLEBOOK_TOKEN;
			else process.env.ROLEBOOK_TOKEN = previous;
		}
	});

	test("non-caret peer ranges are reported as unchecked, and odd dependency names are ignored", async () => {
		const dir = project({
			"package.json": {
				name: "app",
				dependencies: {
					"@rolebook/core": "^1.0.0",
					"@rolebook/../../evil": "1",
					"@rolebook/client": "^1.0.0",
				},
			},
			...installed("@rolebook/core", "1.0.0"),
			...installed("@rolebook/client", "1.0.0", { "@rolebook/core": ">=1 <2" }),
		});
		const result = await run(["doctor", "--json"], { cwd: dir });
		const checks = JSON.parse(result.stdout).checks as {
			id: string;
			status: string;
			detail: string;
		}[];
		expect(checks.map((check) => check.id)).not.toContain("@rolebook/../../evil");
		expect(checks.find((check) => check.id === "@rolebook/client")).toMatchObject({
			status: "warn",
			detail: "@rolebook/client 1.0.0: could not check the range of @rolebook/core >=1 <2",
		});
	});

	test("the unrelated unscoped rolebook package fails, and does not count as Core", async () => {
		const dir = project({
			"package.json": { name: "app", dependencies: { rolebook: "^0.2.0" } },
			"node_modules/rolebook/package.json": { name: "rolebook", version: "0.2.0" },
		});
		const result = await run(["doctor", "--json"], { cwd: dir });
		expect(result.code).toBe(1);
		const byId = Object.fromEntries(
			(JSON.parse(result.stdout).checks as { id: string }[]).map((check) => [check.id, check]),
		);
		expect(byId.rolebook).toMatchObject({
			status: "fail",
			detail:
				"rolebook on npm is an unrelated package, not Rolebook. Remove it and depend on @rolebook/core",
		});
		expect(byId["@rolebook/core"]).toMatchObject({
			status: "fail",
			detail: "@rolebook/core is not a dependency of this project",
		});
	});

	test("caret ranges", () => {
		expect(satisfiesCaret("4.2.0", "^4.0.0")).toBe(true);
		expect(satisfiesCaret("4.0.0", "^4.1.0")).toBe(false);
		expect(satisfiesCaret("4.1.1", "^4.1.0")).toBe(true);
		expect(satisfiesCaret("5.0.0", "^4.0.0")).toBe(false);
		expect(satisfiesCaret("0.1.4", "^0.1.2")).toBe(true);
		expect(satisfiesCaret("0.2.0", "^0.1.0")).toBe(false);
		expect(satisfiesCaret("0.0.3", "^0.0.3")).toBe(true);
		expect(satisfiesCaret("0.0.4", "^0.0.3")).toBe(false);
		expect(satisfiesCaret("1.0.0-beta.1", "^1.0.0")).toBe(false);
		expect(satisfiesCaret("4.1.0-rc.1", "^4.0.0")).toBe(false);
		expect(satisfiesCaret("garbage", "^1.0.0")).toBe(false);
		expect(satisfiesCaret("4.1.0+build.7", "^4.0.0")).toBe(true);
		expect(satisfiesCaret("1.0.0", ">=1")).toBeUndefined();
		expect(satisfiesCaret("1.0.0", "^latest")).toBeUndefined();
	});

	test("a union of caret ranges is satisfied by any arm", () => {
		const union = "^1.0.0 || ^2.0.0";
		expect(satisfiesCaret("1.0.0", union)).toBe(true);
		expect(satisfiesCaret("1.4.2", union)).toBe(true);
		expect(satisfiesCaret("2.0.0", union)).toBe(true);
		expect(satisfiesCaret("3.0.0", union)).toBe(false);
		expect(satisfiesCaret("0.9.0", union)).toBe(false);
		expect(satisfiesCaret("2.0.0-beta.1", union)).toBe(false);
		expect(satisfiesCaret("1.1.0", "^1.1.0||^2.0.0")).toBe(true);
		expect(satisfiesCaret("1.0.0", "^1.1.0 || ^2.0.0")).toBe(false);
		// A single caret range is unchanged.
		expect(satisfiesCaret("2.0.0", "^2.0.0")).toBe(true);
		expect(satisfiesCaret("3.0.0", "^2.0.0")).toBe(false);
		// An arm that is not a caret range leaves a miss unchecked, but a match still counts.
		expect(satisfiesCaret("3.0.0", "^1.0.0 || >=3")).toBeUndefined();
		expect(satisfiesCaret("1.2.0", "^1.0.0 || >=3")).toBe(true);
		expect(satisfiesCaret("1.0.0", "^1.0.0 || ")).toBe(true);
		expect(satisfiesCaret("3.0.0", "^1.0.0 || ")).toBeUndefined();
	});

	test("doctor fails a package whose union peer range excludes the installed version", async () => {
		const union = "^1.0.0 || ^2.0.0";
		const check = async (sharing: string) => {
			const dir = project({
				"package.json": {
					name: "app",
					dependencies: {
						"@rolebook/core": "^1.0.0",
						"@rolebook/sharing": `^${sharing}`,
						"@rolebook/server": "^1.0.0",
					},
				},
				...installed("@rolebook/core", "1.0.0"),
				...installed("@rolebook/sharing", sharing, { "@rolebook/core": "^1.0.0" }),
				...installed("@rolebook/server", "1.2.0", {
					"@rolebook/core": "^1.0.0",
					"@rolebook/sharing": union,
				}),
			});
			const result = await run(["doctor", "--json"], { cwd: dir });
			return {
				code: result.code,
				server: (JSON.parse(result.stdout).checks as { id: string }[]).find(
					(entry) => entry.id === "@rolebook/server",
				),
			};
		};
		for (const version of ["1.0.0", "2.0.0"])
			expect((await check(version)).server).toMatchObject({ status: "ok" });
		const incompatible = await check("3.0.0");
		expect(incompatible.server).toMatchObject({
			status: "fail",
			detail: `@rolebook/server 1.2.0: needs @rolebook/sharing ${union}, found 3.0.0`,
		});
		expect(incompatible.code).not.toBe(0);
	});
});
