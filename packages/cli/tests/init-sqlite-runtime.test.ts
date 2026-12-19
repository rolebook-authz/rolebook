import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { generateInvitationTokenKey, generateListingCursorKey } from "@rolebook/sharing";
import { linkBuiltPackages } from "./scaffold-check.js";
import { project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const CLI = join(REPO, "packages/cli/dist/bin.js");

function command(
	dir: string,
	[program, ...args]: [string, ...string[]],
	env: Record<string, string> = {},
) {
	const result = spawnSync(program, args, {
		cwd: dir,
		env: { ...process.env, ...env },
		encoding: "utf8",
		timeout: 25_000,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr + result.stdout);
	return result.stdout;
}

describe("generated SQLite migrations and server bindings", () => {
	for (const [auth, manager] of [
		["custom", "npm"],
		["custom", "bun"],
		["clerk", "bun"],
		["workos", "bun"],
		["better-auth", "bun"],
		["better-auth", "npm"],
	] as const) {
		test(`${auth} with ${manager} previews offline, applies and starts on a populated file`, () => {
			const dir = project({ "package.json": { type: "module" } });
			try {
				command(dir, [
					"node",
					CLI,
					"init",
					"--mode",
					"sharing",
					"--framework",
					"node",
					"--db",
					"sqlite",
					"--auth",
					auth,
					"--package-manager",
					manager,
					"--no-react",
					"--no-install",
					"--json",
				]);
				const node = manager === "npm" && auth === "custom";
				if (node) {
					// The store also has a pooled 0.18 client for negative adapter tests.
					mkdirSync(join(dir, "node_modules/@libsql"), { recursive: true });
					symlinkSync(
						join(REPO, "packages/sharing-sqlite/node_modules/@libsql/client"),
						join(dir, "node_modules/@libsql/client"),
						"dir",
					);
				}
				linkBuiltPackages(dir);
				const file = join(dir, "application.db");
				const env = {
					SQLITE_PATH: file,
					SQLITE_URL: pathToFileURL(file).href,
					ROLEBOOK_INVITATION_KEY: generateInvitationTokenKey(),
					ROLEBOOK_LISTING_CURSOR_KEY: generateListingCursorKey(),
					CLERK_WEBHOOK_SECRET: "whsec_dGVzdA==",
					WORKOS_WEBHOOK_SECRET: "local-test-secret",
					BETTER_AUTH_SECRET: generateInvitationTokenKey(),
					BETTER_AUTH_URL: "http://localhost:3000",
				};
				if (node)
					command(dir, [
						join(REPO, "node_modules/.bin/tsc"),
						"--target",
						"es2022",
						"--module",
						"nodenext",
						"--skipLibCheck",
						"--types",
						"node",
						"--outDir",
						"compiled",
						"--rootDir",
						"lib/authz",
						"lib/authz/migrate.ts",
						"lib/authz/sharing.ts",
					]);
				const runtime = node ? "node" : process.execPath;
				const entry = node ? "compiled/migrate.js" : "lib/authz/migrate.ts";
				const migrate = (...args: string[]) => command(dir, [runtime, entry, ...args], env);
				const preview = migrate("--print");
				expect(preview).toContain("project_rolebook_owner");
				if (auth === "workos" || auth === "clerk")
					expect(preview).toContain(`${auth}_identity_projection`);
				expect(existsSync(file)).toBe(false);

				const setup = new Database(file, { create: true });
				setup.exec("PRAGMA journal_mode = DELETE");
				setup.exec(
					"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id,id))",
				);
				setup.exec("INSERT INTO project VALUES ('workspace1','project1','v1')");
				setup.close();
				const contents = readFileSync(file);
				const files = readdirSync(dir).sort();
				expect(migrate("--print")).toBe(preview);
				expect(readdirSync(dir).sort()).toEqual(files);
				expect(readFileSync(file).equals(contents)).toBe(true);
				const before = new Database(file, { readonly: true });
				expect(before.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
				before.close();

				migrate();
				migrate();
				const sharing = node ? "./compiled/sharing.js" : "./lib/authz/sharing.ts";
				const database = node ? "./compiled/database.js" : "./lib/authz/database.ts";
				const startup =
					auth === "better-auth"
						? `const { kit } = await import('${sharing}');
						await (await import('./lib/authz/auth.ts')).auth.$context;
						await kit.close();
						(await import('${database}')).database.close();`
						: `const { sharing } = await import('${sharing}');
						const { executor } = await import('${database}');
						const scope = sharing.forTenant({ tenantId: 'workspace1', actor: { type: 'user', id: 'guest' } });
						const answer = await scope.authorize({ resource: { type: 'project', id: 'project1' }, action: 'read' });
						if (answer.allowed !== false) throw Error('unmapped user received access');
						await executor.close();`;
				command(dir, [runtime, "--input-type=module", "-e", startup], env);
				const db = new Database(file, { readwrite: true, create: false });
				try {
					expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
					expect(db.query("SELECT id, version FROM project").all()).toEqual([
						{ id: "project1", version: "v1" },
					]);
					expect(
						db.query("SELECT name FROM sqlite_master WHERE name='project_rolebook_owner'").get(),
					).toBeTruthy();
					if (auth === "clerk" || auth === "workos" || auth === "better-auth")
						expect(
							db
								.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
								.get(auth === "better-auth" ? "member" : `${auth}_identity_projection`),
						).toBeTruthy();
				} finally {
					db.close();
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 60_000);
	}
});
