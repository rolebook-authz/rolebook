/**
 * The built plugin against the published `@rolebook/sharing` 1.0.0, installed: not a simulation.
 * A private `node_modules` holds a copy of the released Sharing 1.0.0 package and copies of the
 * built workspace packages that import it (`@rolebook/better-auth`, `@rolebook/server`,
 * `@rolebook/http`, `@rolebook/sharing-better-auth`, `@rolebook/sharing-postgres`), so every
 * `@rolebook/sharing` import resolves to 1.0.0. A child Bun process then builds a versioned
 * PostgreSQL kit without `delegated` (it constructs and compiles its migration plan without SQL)
 * and one with it (`INVALID_OPTIONS`, "need @rolebook/sharing 2.0.0 or later").
 *
 * The released package is read from `ROLEBOOK_SHARING_1_DIR` (an unpacked
 * `@rolebook/sharing@1.0.0`) or from Bun's install cache. Nothing is downloaded: without either, the
 * test skips, and `delegated-sharing-version.test.ts` still covers the refusal by simulation. Run it
 * after `bun run build:packages`.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INVITATION_KEY, LISTING_KEY, resources } from "./harness.js";

const ROOT = join(import.meta.dir, "../../..");
const PACKAGES = join(ROOT, "packages");

function released(): string | undefined {
	const candidates = [
		process.env.ROLEBOOK_SHARING_1_DIR,
		join(
			process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache"),
			"@rolebook/sharing@1.0.0@@@1",
		),
	];
	for (const dir of candidates) {
		if (dir === undefined || !existsSync(join(dir, "package.json"))) continue;
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
			readonly name?: unknown;
			readonly version?: unknown;
		};
		if (manifest.name === "@rolebook/sharing" && manifest.version === "1.0.0") return dir;
	}
	return undefined;
}

const SHARING_1 = released();
const BUILT = existsSync(join(PACKAGES, "better-auth/dist/index.js"));

/** The package's real directory as the workspace installed it for `from`. */
function installed(from: string, name: string): string {
	return realpathSync(join(from, "node_modules", name));
}

function link(modules: string, name: string, target: string): void {
	mkdirSync(dirname(join(modules, name)), { recursive: true });
	symlinkSync(target, join(modules, name), "dir");
}

/** A copy of a workspace package's manifest and build, so its imports resolve in `modules`. */
function copyBuilt(modules: string, name: string, directory: string): void {
	const target = join(modules, name);
	mkdirSync(target, { recursive: true });
	cpSync(join(PACKAGES, directory, "package.json"), join(target, "package.json"));
	cpSync(join(PACKAGES, directory, "dist"), join(target, "dist"), { recursive: true });
}

const PROBE = `
import { createBetterAuthSharing, RolebookConfigurationError } from "@rolebook/better-auth";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import sharingManifest from "@rolebook/sharing/package.json" with { type: "json" };
const pool = { connect: async () => { throw new Error("no connection expected"); } };
import { definePolicy } from "@rolebook/core";
const resources = ${JSON.stringify(resources)};
const policy = definePolicy({ version: "1", resources: {
	workspace: { actions: ["read"] },
	project: { parent: "workspace", actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"] },
}, roles: Object.fromEntries(
	["project_owner", "project_viewer", "project_editor", "project_manager", "project_blocked"].map((role) => [
		role,
		{ scope: "project", rules: [{ effect: role === "project_blocked" ? "deny" : "allow", permission: role === "project_owner" ? "project:*" : "project:read" }] },
	]),
) });
const descriptor = { resourceType: "project", table: ["app", "project"], tenantColumn: "workspace_id", idColumn: "id", resourceVersionColumn: "version", sharingTablePrefix: "unit", resourceFromRow: (row) => row };
const build = (extra) => createBetterAuthSharing({
	storage: { dialect: "postgres", pool, executor: createPgExecutor(pool), policyStore: { tablePrefix: "unit_pol", schema: "app" } },
	definition: { policy, resources },
	descriptors: { project: descriptor },
	invitationTokens: createHmacInvitationTokens(${JSON.stringify(INVITATION_KEY)}),
	listingCursorKey: ${JSON.stringify(LISTING_KEY)},
	...extra,
});
const out = { sharing: sharingManifest.version };
const kit = await build({});
out.compiled = kit.migrations.compile().includes('"app"."unit_pol_policy_version"');
try {
	await build({ delegated: { operations: ["check"], resourceType: "project", receivingAudience: "svc" } });
	out.delegated = "built";
} catch (error) {
	out.delegated = error instanceof RolebookConfigurationError ? error.code + ": " + error.message : String(error);
}
console.log(JSON.stringify(out));
`;

describe.skipIf(SHARING_1 === undefined || !BUILT)(
	"the built plugin on an installed @rolebook/sharing 1.0.0",
	() => {
		test("a kit without delegated builds and compiles; delegated is refused for Sharing 1.x", () => {
			const work = mkdtempSync(join(tmpdir(), "rb-sharing-1-"));
			try {
				const modules = join(work, "node_modules");
				// The released Sharing 1.0.0, copied so its own imports resolve here, and its dependencies.
				cpSync(SHARING_1 as string, join(modules, "@rolebook/sharing"), { recursive: true });
				const sharing = join(PACKAGES, "sharing");
				for (const name of ["jose", "canonicalize", "jsonc-parser"])
					link(modules, name, installed(sharing, name));
				// Every built workspace package that imports @rolebook/sharing, copied beside it.
				for (const [name, directory] of [
					["@rolebook/better-auth", "better-auth"],
					["@rolebook/server", "server"],
					["@rolebook/http", "http"],
					["@rolebook/sharing-better-auth", "sharing-better-auth"],
					["@rolebook/sharing-postgres", "sharing-postgres"],
				] as const)
					copyBuilt(modules, name, directory);
				// Packages that do not import @rolebook/sharing, linked to their installed copies.
				const plugin = join(PACKAGES, "better-auth");
				for (const name of ["@rolebook/core", "better-auth", "pg"])
					link(modules, name, installed(plugin, name));
				writeFileSync(join(work, "package.json"), '{ "type": "module", "private": true }');
				writeFileSync(join(work, "probe.mjs"), PROBE);
				const result = spawnSync(process.execPath, ["probe.mjs"], {
					cwd: work,
					encoding: "utf8",
					env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NO_COLOR: "1" },
					timeout: 60_000,
				});
				expect(result.stderr).toBe("");
				expect(result.status).toBe(0);
				const out = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as {
					readonly sharing?: string;
					readonly compiled?: boolean;
					readonly delegated?: string;
				};
				expect(out.sharing).toBe("1.0.0");
				expect(out.compiled).toBe(true);
				expect(out.delegated).toStartWith("INVALID_OPTIONS: ");
				expect(out.delegated).toContain("need @rolebook/sharing 2.0.0 or later");
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		}, 90_000);
	},
);
