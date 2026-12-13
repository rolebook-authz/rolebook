/**
 * The built plugin against a published `@rolebook/sharing` 1.x, installed: not a simulation.
 * Sharing 1.x is supported on the SQLite kit only, without `delegated` (the PostgreSQL adapter needs
 * Sharing 2.0.0). A private `node_modules` holds a copy of the released Sharing package and copies
 * of the built workspace packages that import it (`@rolebook/better-auth`, `@rolebook/server`,
 * `@rolebook/http`, `@rolebook/sharing-better-auth`, `@rolebook/sharing-sqlite`), so every
 * `@rolebook/sharing` import resolves to the released 1.x; `@rolebook/sharing-postgres` is absent.
 * A child Bun process then, on one SQLite file:
 *
 * - builds the SQLite kit without `delegated`, runs Better Auth's and the kit's migrations, and
 *   initializes a resource, verifies the owner's read access and checks that the adapter omits
 *   the owner inventory method introduced in Sharing 2.x;
 * - builds it with `delegated` and gets `INVALID_OPTIONS`, "need @rolebook/sharing 2.0.0 or later":
 *   the factory checks the installed Sharing before the dialect, so the version refusal comes
 *   first, and nothing is created.
 *
 * The released package is read from `ROLEBOOK_SHARING_1_DIR` (an unpacked `@rolebook/sharing` 1.x,
 * such as `npm pack --ignore-scripts @rolebook/sharing@1.0.0`) or from Bun's install cache. Nothing
 * is downloaded: without either, the test skips, and `delegated-sharing-version.test.ts` still
 * covers the refusal by simulation. Run it after `bun run build:packages`.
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
import { INVITATION_KEY, LISTING_KEY, PROJECT_TABLE_SQLITE, resources } from "./harness.js";

const ROOT = join(import.meta.dir, "../../..");
const PACKAGES = join(ROOT, "packages");

function released(): { readonly dir: string; readonly version: string } | undefined {
	const cache = process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache");
	const candidates = [
		process.env.ROLEBOOK_SHARING_1_DIR,
		join(cache, "@rolebook/sharing@1.1.0@@@1"),
		join(cache, "@rolebook/sharing@1.0.0@@@1"),
	];
	for (const dir of candidates) {
		if (dir === undefined || !existsSync(join(dir, "package.json"))) continue;
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
			readonly name?: unknown;
			readonly version?: unknown;
		};
		if (
			manifest.name === "@rolebook/sharing" &&
			typeof manifest.version === "string" &&
			/^1\.\d+\.\d+$/.test(manifest.version)
		)
			return { dir, version: manifest.version };
	}
	return undefined;
}

const SHARING_1 = released();
const BUILT = [
	"better-auth/dist/sqlite.js",
	"server/dist/index.js",
	"http/dist/index.js",
	"sharing-better-auth/dist/index.js",
	"sharing-sqlite/dist/index.js",
].every((file) => existsSync(join(PACKAGES, file)));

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

/** Packages in the fixture that import `@rolebook/sharing`: each must resolve the released copy. */
const IMPORTERS = [
	["@rolebook/better-auth", "better-auth"],
	["@rolebook/server", "server"],
	["@rolebook/http", "http"],
	["@rolebook/sharing-better-auth", "sharing-better-auth"],
	["@rolebook/sharing-sqlite", "sharing-sqlite"],
] as const;

const PROBE = `
import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { rolebook, RolebookConfigurationError } from "@rolebook/better-auth";
import { createSqliteBetterAuthSharing } from "@rolebook/better-auth/sqlite";
import { createHmacInvitationTokens } from "@rolebook/sharing";

const modules = realpathSync(join(import.meta.dir, "node_modules"));
const out = { resolved: {} };
// Every importer resolves @rolebook/sharing to the released copy in this fixture.
for (const name of ${JSON.stringify(IMPORTERS.map(([name]) => name))}) {
	const from = join(modules, name, "package.json");
	out.resolved[name] = realpathSync(Bun.resolveSync("@rolebook/sharing/package.json", dirname(from)));
}
out.expected = realpathSync(join(modules, "@rolebook/sharing/package.json"));
out.sharing = (await import(out.expected, { with: { type: "json" } })).default.version;
out.postgresAbsent = (() => {
	try { Bun.resolveSync("@rolebook/sharing-postgres", join(modules, "@rolebook/better-auth")); return false; }
	catch { return true; }
})();

const configure = (database) => {
	database.exec("PRAGMA journal_mode = WAL");
	database.exec("PRAGMA foreign_keys = ON");
	database.exec("PRAGMA synchronous = FULL");
	database.exec("PRAGMA busy_timeout = 0");
	return database;
};
const tables = (database) =>
	database.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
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
const descriptor = {
	resourceType: "project", table: "project", tenantColumn: "workspace_id", idColumn: "id",
	resourceVersionColumn: "version", sharingTablePrefix: "project", resourceColumns: [],
	resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }, [{ type: "workspace", id: String(row.workspace_id) }], {}),
};
const options = (database, extra = {}) => ({
	storage: { dialect: "sqlite", database },
	definition: { policy, resources },
	descriptors: { project: descriptor },
	invitationTokens: createHmacInvitationTokens(${JSON.stringify(INVITATION_KEY)}),
	listingCursorKey: ${JSON.stringify(LISTING_KEY)},
	sharingOptions: { mutationBackoffMs: () => 0 },
	...extra,
});

// Without delegated: the kit builds, migrates and serves its owner.
const database = configure(new Database(join(import.meta.dir, "app.db"), { create: true }));
const kit = await createSqliteBetterAuthSharing(options(database));
try {
	const auth = betterAuth({
		baseURL: "http://app.test/api/auth",
		secret: "rolebook-better-auth-test-secret-0123456789abcdef",
		logger: { disabled: true },
		database,
		emailAndPassword: { enabled: true },
		plugins: [organization(), rolebook(kit)],
	});
	await (await auth.$context).runMigrations();
	database.exec(${JSON.stringify(PROJECT_TABLE_SQLITE)});
	const before = tables(database);
	out.steps = kit.migrations.steps.length;
	await kit.migrations.apply();
	const after = tables(database);
	out.created = after.filter((name) => !before.includes(name));
	out.removed = before.filter((name) => !after.includes(name));
	// A second apply on the migrated file is a no-op.
	await kit.migrations.apply();
	out.reapplied = JSON.stringify(tables(database)) === JSON.stringify(after);
	const now = new Date().toISOString();
	database.run("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Alice', 'alice@example.test', 1, ?, ?)", [now, now]);
	database.run("INSERT INTO organization (id, name, slug, createdAt) VALUES ('w1', 'Acme', 'acme', ?)", [now]);
	database.run("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m1', 'w1', 'u1', 'owner', ?)", [now]);
	database.run("INSERT INTO project (workspace_id, id, version) VALUES ('w1', 'p1', '1')");
	const owner = { type: "user", id: "u1" };
	out.initialized = await kit.adapters.project.initializeResource({
		tenantId: "w1", resourceId: "p1", owner, actor: owner, occurredAt: new Date(),
	});
	out.owned = database.query("SELECT COUNT(*) AS n FROM project_rolebook_owner WHERE tenant_id = 'w1' AND resource_id = 'p1'").get().n;
	const decision = await kit.sharing.forTenant({ tenantId: "w1", actor: owner }).authorize({
		resource: { type: "project", id: "p1" }, action: "read",
	});
	out.ownerCanRead = decision.allowed;
	out.hasOwnerInventory = "readOwnerInventory" in kit.adapters.project;
} finally {
	await kit.close();
}

// With delegated: refused while the kit is built, before anything is created.
const schema = tables(database);
try {
	await createSqliteBetterAuthSharing(options(database, {
		delegated: { operations: ["check"], resourceType: "project", receivingAudience: "svc" },
	}));
	out.delegated = "built";
} catch (error) {
	out.delegated = error instanceof RolebookConfigurationError ? error.code + ": " + error.message : String(error);
}
out.delegatedCreatedNothing = JSON.stringify(tables(database)) === JSON.stringify(schema);
database.close(false);
console.log(JSON.stringify(out));
`;

describe.skipIf(SHARING_1 === undefined || !BUILT)(
	`the built SQLite plugin on an installed @rolebook/sharing ${SHARING_1?.version ?? "1.x"}`,
	() => {
		test("a kit without delegated builds, migrates and initializes a resource; delegated is refused for Sharing 1.x", () => {
			const work = realpathSync(mkdtempSync(join(tmpdir(), "rb-sharing-1-")));
			try {
				const modules = join(work, "node_modules");
				// The released Sharing 1.x, copied so its own imports resolve here, and its dependencies.
				cpSync((SHARING_1 as { dir: string }).dir, join(modules, "@rolebook/sharing"), {
					recursive: true,
				});
				const sharing = join(PACKAGES, "sharing");
				for (const name of ["jose", "canonicalize", "jsonc-parser"])
					link(modules, name, installed(sharing, name));
				// Every built workspace package that imports @rolebook/sharing, copied beside it.
				for (const [name, directory] of IMPORTERS) copyBuilt(modules, name, directory);
				// Packages that do not import @rolebook/sharing, linked to their installed copies.
				const plugin = join(PACKAGES, "better-auth");
				for (const name of ["@rolebook/core", "better-auth"])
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
					readonly resolved?: Record<string, string>;
					readonly expected?: string;
					readonly sharing?: string;
					readonly postgresAbsent?: boolean;
					readonly steps?: number;
					readonly created?: readonly string[];
					readonly removed?: readonly string[];
					readonly reapplied?: boolean;
					readonly initialized?: string;
					readonly owned?: number;
					readonly ownerCanRead?: boolean;
					readonly hasOwnerInventory?: boolean;
					readonly delegated?: string;
					readonly delegatedCreatedNothing?: boolean;
				};
				expect(out.sharing).toBe((SHARING_1 as { version: string }).version);
				expect(out.expected).toBe(join(modules, "@rolebook/sharing/package.json"));
				for (const [name] of IMPORTERS) expect(out.resolved?.[name]).toBe(out.expected as string);
				expect(out.postgresAbsent).toBe(true);
				expect(out.steps).toBeGreaterThan(0);
				expect(out.created).toEqual(
					expect.arrayContaining(
						["owner", "member", "invitation", "audit"].map((table) => `project_rolebook_${table}`),
					),
				);
				expect(out.removed).toEqual([]);
				expect(out.reapplied).toBe(true);
				expect(out.initialized).toBe("applied");
				expect(out.owned).toBe(1);
				expect(out.ownerCanRead).toBe(true);
				expect(out.hasOwnerInventory).toBe(false);
				expect(out.delegated).toStartWith("INVALID_OPTIONS: ");
				expect(out.delegated).toContain("need @rolebook/sharing 2.0.0 or later");
				expect(out.delegated).not.toContain("PostgreSQL-only");
				expect(out.delegatedCreatedNothing).toBe(true);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		}, 90_000);
	},
);
