import { posix } from "node:path";
import type { Framework } from "./project.js";
import type { AuthProvider, Database, PackageManager } from "./stack.js";
import { importSuffix, policyTemplate, START_SERVER_ONLY, templatesFor } from "./templates.js";

/**
 * Installer recipes over the existing @rolebook/* packages. A recipe is data: the packages to add
 * and the files to write. Nothing here reads or writes the file system.
 */

export type Mode = "core" | "sharing";

export interface RecipeChoices {
	readonly mode: Mode;
	readonly framework: Framework;
	readonly packageManager: PackageManager;
	/** Sharing only. */
	readonly db?: Database;
	readonly auth?: AuthProvider;
	readonly accounts?: "individual";
	readonly react?: boolean;
	readonly adapterTests?: boolean;
}

/**
 * The version range each package is added with, so the plan is the same on every machine. A new
 * project gets Sharing 2 (audience-bound delegation grant writes); every package added beside it
 * must accept Sharing 2. SQLite recipes also apply the SQLite peer floors below.
 */
export const PACKAGE_RANGES: Readonly<Record<string, string>> = {
	"@rolebook/core": "^1.0.0",
	"@rolebook/cli": "^1.1.0",
	"@rolebook/sharing": "^2.0.0",
	"@rolebook/server": "^1.2.0",
	"@rolebook/client": "^1.2.0",
	"@rolebook/react": "^1.2.0",
	"@rolebook/better-auth": "^1.2.0",
	"@rolebook/sharing-clerk": "^1.1.0",
	"@rolebook/sharing-workos": "^1.1.0",
	"@rolebook/sharing-postgres": "^1.2.0",
	// New projects use checked Bun workers or a factory that creates a local libSQL client.
	"@rolebook/sharing-sqlite": "^2.0.0",
	"@rolebook/sharing-testkit": "^1.2.0",
	"better-auth": "~1.7.14",
	"@clerk/backend": "^3.17.0",
	"@workos-inc/node": "^12.4.2",
	pg: "^8.23.0",
	"@types/pg": "^8.23.1",
	"@libsql/client": "^0.17.0",
	nanostores: "^1.3.0",
};

/** The first @rolebook/server with the /tanstack-start entry that the generated Sharing route imports. */
export const START_SERVER_RANGE = "^1.4.0";

/**
 * The TanStack Start releases the generated files work with. 1.168.0 is the first that exports
 * createCsrfMiddleware and checks the origin of server function requests by default. The server-only
 * marker is older (1.161.0).
 */
export const START_RANGE = ">=1.168.0";

/** First releases whose optional SQLite peer accepts the 2.x adapter. */
export const SQLITE_2_FLOORS: Readonly<Record<string, string>> = Object.freeze({
	"@rolebook/better-auth": "^1.3.0",
	"@rolebook/cli": "^1.2.0",
	"@rolebook/sharing-clerk": "^1.2.0",
	"@rolebook/sharing-workos": "^1.2.0",
	"@rolebook/teams": "^1.2.0",
});

export const SQLITE_PACKAGE_RANGES: Readonly<Record<string, string>> = {
	...PACKAGE_RANGES,
	...SQLITE_2_FLOORS,
};

/**
 * Every `@rolebook/*` package that has had a release for Sharing 1.x, at the first release whose peer
 * accepts Sharing 2.x: an earlier release declared in a project accepts only Sharing 1.x. A recipe
 * adds each at this floor or, as `@rolebook/sharing-sqlite` (`^2.0.0`), at a later release.
 */
export const SHARING_2_FLOORS: Readonly<Record<string, string>> = Object.freeze({
	"@rolebook/better-auth": "^1.2.0",
	"@rolebook/cli": "^1.1.0",
	"@rolebook/client": "^1.2.0",
	// The Console connector's name up to 1.1.0; a project may still declare it.
	"@rolebook/connector": "^1.1.0",
	"@rolebook/console-connector": "^1.2.0",
	"@rolebook/http": "^1.2.0",
	"@rolebook/react": "^1.2.0",
	"@rolebook/server": "^1.2.0",
	"@rolebook/sharing-better-auth": "^1.1.0",
	"@rolebook/sharing-clerk": "^1.1.0",
	"@rolebook/sharing-postgres": "^1.2.0",
	"@rolebook/sharing-sqlite": "^1.2.0",
	"@rolebook/sharing-testkit": "^1.2.0",
	"@rolebook/sharing-workos": "^1.1.0",
	"@rolebook/teams": "^1.1.0",
});

/**
 * `@rolebook/*` packages whose every release needs Sharing 2.x, with the `@rolebook/sharing` range
 * they need themselves or, as the AI adapters, through `@rolebook/ai`. Whatever version a project
 * declares, it never accepts Sharing 1.x.
 */
export const SHARING_2_ONLY_PEERS: Readonly<Record<string, string>> = Object.freeze({
	"@rolebook/ai": "^2.1.0",
	"@rolebook/mcp": "^2.1.0",
	"@rolebook/tanstack-ai": "^2.1.0",
	"@rolebook/vercel-ai-sdk": "^2.1.0",
});

/**
 * The `@rolebook/sharing` range added beside an `@rolebook/*` package the project already declares
 * at a release whose Sharing peer is 1.x only. SQLite accepts this fallback. PostgreSQL requires
 * Sharing ^1.2.0 or ^2.0.0, so that recipe reports the required upgrade instead.
 */
export const SHARING_1_RANGE = "^1.1.0";

export interface RecipePackages {
	readonly dependencies: readonly string[];
	readonly devDependencies: readonly string[];
}

/** SQLite under Bun uses bun:sqlite; everywhere else a local libSQL file. */
function sqliteDriver(choices: RecipeChoices): "bun" | "libsql" {
	return choices.packageManager === "bun" || choices.auth === "better-auth" ? "bun" : "libsql";
}

/** The packages a recipe needs, @rolebook/core first. */
export function recipePackages(choices: RecipeChoices): RecipePackages {
	const devDependencies = ["@rolebook/cli"];
	if (choices.mode === "core") return { dependencies: ["@rolebook/core"], devDependencies };
	const auth = choices.auth ?? "custom";
	const dependencies = ["@rolebook/core", "@rolebook/sharing"];
	if (choices.accounts)
		dependencies.push("@rolebook/server", auth === "clerk" ? "@clerk/backend" : "better-auth");
	else if (auth === "better-auth") dependencies.push("@rolebook/better-auth", "better-auth");
	else {
		dependencies.push("@rolebook/server");
		if (auth === "clerk") dependencies.push("@rolebook/sharing-clerk", "@clerk/backend");
		if (auth === "workos") dependencies.push("@rolebook/sharing-workos", "@workos-inc/node");
	}
	if (choices.db === "sqlite") {
		dependencies.push("@rolebook/sharing-sqlite");
		if (sqliteDriver(choices) === "libsql") dependencies.push("@libsql/client");
	} else {
		dependencies.push("@rolebook/sharing-postgres", "pg");
		devDependencies.push("@types/pg");
	}
	if (choices.react === true) {
		dependencies.push("@rolebook/client", "@rolebook/react");
		if (!choices.accounts && auth === "better-auth") dependencies.push("nanostores");
	}
	if (choices.adapterTests === true) devDependencies.push("@rolebook/sharing-testkit");
	return { dependencies, devDependencies };
}

export interface ScaffoldFile {
	/** Relative to the project directory, with forward slashes. */
	readonly path: string;
	readonly contents: string;
}

export interface Layout {
	/** The authz directory, for example "src/authz". */
	readonly authz: string;
	/** The Next.js app directory, for example "src/app". */
	readonly app: string;
	/** The TanStack Start routes directory, for example "src/routes". */
	readonly routes: string;
}

function importPath(framework: Framework, from: string, to: string): string {
	let path = posix.relative(posix.dirname(from), to);
	if (!path.startsWith(".")) path = `./${path}`;
	return path + importSuffix(framework);
}

const ENV_TEMPLATE = `/**
 * A required server setting. A missing or empty value stops startup instead of running with a
 * default: Rolebook fails closed. Keep these values in your secret store, never in client code.
 */
export function requiredEnv(name: string): string {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(\`Set \${name}\`);
	return value;
}
`;

const RESOURCES_TEMPLATE = `/**
 * The shareable resources, without storage, matching the roles in policy.ts. Rename them with the
 * policy. sharing.ts adds the adapters on the server; browser code imports only this file's type.
 */
export const sharingResources = {
	project: {
		memberRoles: { editor: "project_editor", viewer: "project_viewer" },
		ownershipRole: "project_owner",
		actions: { read: "project:read", update: "project:update" },
		management: {
			members: "project:manage_members",
			invitations: "project:manage_invitations",
			ownership: "project:transfer_ownership",
		},
	},
} as const;

export type SharingResources = typeof sharingResources;
`;

const SERVER_ONLY = `// Server only: this file holds a database connection or a secret. Never import it from a client
// component or any other code that is sent to the browser.`;

function databaseTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	if (choices.db !== "sqlite") {
		return `${SERVER_ONLY}
import { trustedResource } from "@rolebook/core";
import { createPgExecutor, type PostgresResourceDescriptor } from "@rolebook/sharing-postgres";
import pg from "pg";
import { requiredEnv } from "${imp("env")}";

export const pool = new pg.Pool({ connectionString: requiredEnv("DATABASE_URL") });

// Strict listing needs this very executor object: pass it as it is, never a wrapper.
export const executor = createPgExecutor(pool);

// Your application's table for the "project" resource. Its tenant and id columns must be text.
export const projectTable = {
	resourceType: "project",
	table: ["public", "project"],
	tenantColumn: "${choices.accounts ? "tenant_id" : "workspace_id"}",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) =>
		trustedResource({ type: "project", id: String(row.id) }${
			choices.accounts
				? ""
				: `, [
			{ type: "workspace", id: String(row.workspace_id) },
		]`
		}),
} as const satisfies PostgresResourceDescriptor;
`;
	}
	if (sqliteDriver(choices) === "libsql") {
		return `${SERVER_ONLY}
import { createClient } from "@libsql/client";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";
import { requiredEnv } from "${imp("env")}";
export { projectTable } from "${imp("sqlite-schema")}";

// A local file URL, for example file:/srv/app/data/app.db. Keep the process working directory
// fixed for the client's lifetime if you use a relative URL. Use only @libsql/client 0.17.x on this file in this process.
const url = requiredEnv("SQLITE_URL");
if (!url.startsWith("file:")) throw new Error("SQLITE_URL must name a local file: database");
const setup = createClient({ url });
try {
	const journal = await setup.execute("PRAGMA journal_mode = WAL");
	if (journal.rows[0]?.journal_mode !== "wal") throw new Error("SQLite requires a local WAL file");
} finally {
	setup.close();
}

// Each Rolebook transaction owns its connection. Application code creates a separate client.
export const executor = createLibsqlExecutor(() => createClient({ url }));
`;
	}
	const betterAuth = choices.auth === "better-auth";
	return `${SERVER_ONLY}
import { Database } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
${betterAuth ? `import { requiredEnv } from "${imp("env")}";` : `import { filename } from "${imp("sqlite-worker")}";`}
export { projectTable } from "${imp("sqlite-schema")}";

// Use only bun:sqlite on this file in this process. SQLITE_PATH is an absolute canonical filename.
${betterAuth ? `const filename = requiredEnv("SQLITE_PATH");\n` : ""}if (
	filename.trim() !== filename ||
	resolve(filename) !== filename ||
	/[\\x00-\\x1f\\x7f]/.test(filename) ||
	filename.startsWith("\\\\\\\\") ||
	realpathSync(dirname(filename)) !== dirname(filename) ||
	lstatSync(filename, { throwIfNoEntry: false })?.isSymbolicLink()
) throw new Error("Set SQLITE_PATH to an absolute canonical local SQLite filename");

function openDatabase() {
	const db = new Database(filename, { create: true });
	try {
		const main = db.query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name = 'main'").get();
		if (main?.file !== filename || realpathSync(filename) !== filename)
			throw new Error("SQLITE_PATH must name the canonical main database file");
		if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal")
			throw new Error("SQLite requires WAL journal mode");${
				betterAuth
					? `
		db.exec("PRAGMA foreign_keys = ON");
		db.exec("PRAGMA synchronous = FULL");
		db.exec("PRAGMA busy_timeout = 0");`
					: ""
			}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

${
	betterAuth
		? `// Better Auth keeps this handle. The kit owns separate workers for Rolebook transactions.
export const database = openDatabase();`
		: `// The setup connection persists WAL in the file, then the pool opens its own checked connections.
openDatabase().close();
export { executor } from "${imp("sqlite-worker")}";`
}
`;
}

const SQLITE_SCHEMA_TEMPLATE = `import { trustedResource } from "@rolebook/core";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";

// Your application's table for the "project" resource.
export const projectTable = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row) =>
		trustedResource({ type: "project", id: String(row.id) }, [
			{ type: "workspace", id: String(row.workspace_id) },
		]),
} as const satisfies SqliteResourceDescriptor;
`;

const PROVIDER_NAMES = { clerk: "Clerk", workos: "WorkOS" } as const;

function identityTemplate(
	provider: "clerk" | "workos",
	db: Database,
	imp: (to: string) => string,
): string {
	const name = PROVIDER_NAMES[provider];
	const factory = `create${name}${db === "sqlite" ? "Sqlite" : "Postgres"}IdentityProjectionKit`;
	const roles =
		provider === "clerk"
			? `{ "org:admin": "workspace_member", "org:member": "workspace_member" }`
			: `{ admin: "workspace_member", member: "workspace_member" }`;
	const readRole =
		provider === "clerk"
			? `typeof data.role === "string" ? data.role : undefined`
			: `typeof data.role === "object" && data.role !== null && "slug" in data.role && typeof data.role.slug === "string"
			? data.role.slug
			: undefined`;
	const secret = provider === "clerk" ? "CLERK_WEBHOOK_SECRET" : "WORKOS_WEBHOOK_SECRET";
	return `${SERVER_ONLY}
import { ${factory} } from "@rolebook/sharing-${provider}/${db}";
import { executor } from "${imp(db === "sqlite" ? "sqlite-worker" : "database")}";
import { requiredEnv } from "${imp("env")}";

/**
 * Explicit role mapping. A ${name} organization role grants only the Rolebook role listed here, at
 * the organization's workspace. An unlisted role, and membership alone, grant nothing.
 */
const ROLE_MAP: Readonly<Record<string, string>> = ${roles};

/**
 * A local projection of ${name} users and organization memberships, kept current by verified
 * webhooks. Sharing reads identity only from this projection, inside its own transactions, so a
 * removed member cannot race a sharing change. Revocation lags by the webhook delivery time.
 */
export const identity = ${factory}({
	executor,
	webhookSecret: requiredEnv("${secret}"),
	mapMembership: ({ tenantId, id, data }) => {
		const role = ${readRole};
		const mapped = role !== undefined && Object.hasOwn(ROLE_MAP, role) ? ROLE_MAP[role] : undefined;
		return {
			assignments:
				mapped === undefined
					? []
					: [
							{
								subject: { type: "user", id },
								role: mapped,
								scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "self" },
							},
						],
		};
	},
});

/** Serve this on the ${name} webhook endpoint. The signature is checked over the raw bytes. */
export async function handleIdentityWebhook(request: Request): Promise<Response> {
	const body = new Uint8Array(await request.arrayBuffer());
	try {
		await identity.handleWebhook({ body, headers: request.headers });
	} catch {
		// A rejected delivery is retried by ${name}. Nothing about it is echoed back.
		return new Response(null, { status: 400 });
	}
	return new Response(null, { status: 204 });
}
`;
}

const EXPECTED_SCOPE = `/**
 * A client that names the scope it expects must name this session's: a stale tab never acts as
 * another user or in another tenant. These headers can only narrow, never choose, the scope.
 */
function matchesExpectedScope(request: Request, context: TenantContext): TenantContext | undefined {
	const tenant = request.headers.get("x-rolebook-tenant");
	const actor = request.headers.get("x-rolebook-actor");
	if (tenant !== null && tenant !== context.tenantId) return undefined;
	if (actor !== null && actor !== context.actor.id) return undefined;
	return context;
}
`;

const CONTEXT_DOC = `/**
 * The tenant and actor of a Sharing request, from the verified session only: never from the body,
 * the query string or a header the browser controls. undefined answers 401. This must not read the
 * request body: the handler reads it afterwards.
 */`;

function contextTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	const publishable =
		choices.framework === "next"
			? "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"
			: choices.framework === "tanstack-start"
				? "VITE_CLERK_PUBLISHABLE_KEY"
				: "CLERK_PUBLISHABLE_KEY";
	if (choices.accounts) {
		const clerk = choices.auth === "clerk";
		return `${SERVER_ONLY}
import type { TenantContext } from "@rolebook/sharing";
import { accounts } from "${imp("identity")}";
${
	clerk
		? `import { createClerkClient } from "@clerk/backend";
import { requiredEnv } from "${imp("env")}";

const authorizedParties = requiredEnv("CLERK_AUTHORIZED_PARTIES").split(",").map((value) => {
	const url = new URL(value);
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value)
		throw new Error("Set CLERK_AUTHORIZED_PARTIES to comma-separated HTTP(S) origins");
	return value;
});
const clerk = createClerkClient({
	secretKey: requiredEnv("CLERK_SECRET_KEY"),
	publishableKey: requiredEnv("${publishable}"),
});`
		: `import { auth } from "${imp("auth")}";
import { readAccountSession, type AccountEndpoint } from "${imp("account-session")}";

// Better Auth omits server-only endpoints from its public API type.
const readAccount = (auth.api as { rolebookAccountSession?: AccountEndpoint }).rolebookAccountSession;
if (typeof readAccount !== "function") throw new Error("Install the generated accountSession plugin");`
}

${CONTEXT_DOC}
export async function getContext(request: Request): Promise<TenantContext | undefined> {
	const query = new URL(request.url).searchParams;
	if (request.headers.has("x-rolebook-workspace") || request.headers.has("x-rolebook-workspace-id")
		|| query.has("workspace") || query.has("workspaceId") || query.has("workspace_id"))
		return undefined;
${
	clerk
		? `	const state = await clerk.authenticateRequest(request, { authorizedParties, acceptsToken: "session_token" });
	if (state.isAuthenticated !== true || state.tokenType !== "session_token") return undefined;
	const userId = state.toAuth().userId;`
		: `	const session = readAccount && await readAccountSession(readAccount, request.headers);
	if (!session || session.userId !== session.sessionUserId) return undefined;
	const userId = session.userId;`
}
	const context = accounts.contextForUser(userId);
	return context && matchesExpectedScope(request, context);
}

${EXPECTED_SCOPE}`;
	}
	if (choices.auth === "clerk") {
		return `${SERVER_ONLY}
import { createClerkClient } from "@clerk/backend";
import type { TenantContext } from "@rolebook/sharing";
import { requiredEnv } from "${imp("env")}";

const clerk = createClerkClient({
	secretKey: requiredEnv("CLERK_SECRET_KEY"),
	publishableKey: requiredEnv("${publishable}"),
});

// The origins your app is served from, comma-separated. Clerk refuses tokens minted for others.
const authorizedParties = requiredEnv("CLERK_AUTHORIZED_PARTIES").split(",");

${CONTEXT_DOC}
export async function getContext(request: Request): Promise<TenantContext | undefined> {
	const state = await clerk.authenticateRequest(request, { authorizedParties });
	if (!state.isAuthenticated) return undefined;
	const { userId, orgId } = state.toAuth();
	// No active organization means no tenant: nothing is shared outside one.
	if (!userId || !orgId) return undefined;
	return matchesExpectedScope(request, { tenantId: orgId, actor: { type: "user", id: userId } });
}

${EXPECTED_SCOPE}`;
	}
	if (choices.auth === "workos") {
		return `${SERVER_ONLY}
import { WorkOS } from "@workos-inc/node";
import type { TenantContext } from "@rolebook/sharing";
import { requiredEnv } from "${imp("env")}";

const workos = new WorkOS(requiredEnv("WORKOS_API_KEY"), {
	clientId: requiredEnv("WORKOS_CLIENT_ID"),
});
const cookiePassword = requiredEnv("WORKOS_COOKIE_PASSWORD");

// The cookie your AuthKit sign-in stores the sealed session in.
const SESSION_COOKIE = "wos-session";

// The shape of a sealed session: a numeric key ID and expiry, and a base64url SHA-256 signature.
const SEALED_SESSION =
	/^Fe26\\.2\\*\\d*(?:\\*[^*~]*){3}\\*(?:[1-9]\\d*)?\\*[^*~]*\\*[\\w-]{43}(?:~.*)?$/s;

${CONTEXT_DOC}
export async function getContext(request: Request): Promise<TenantContext | undefined> {
	const sessionData = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
	if (sessionData === undefined) return undefined;
	const session = workos.userManagement.loadSealedSession({ sessionData, cookiePassword });
	const result = await session.authenticate().catch((error: unknown) => {
		// The SDK throws, rather than refusing, when it cannot parse a forged cookie: the request
		// answers 401. For a sealed session the failure is a real one, such as an unreachable WorkOS.
		if (SEALED_SESSION.test(sessionData)) throw error;
		return undefined;
	});
	// No active organization means no tenant: nothing is shared outside one.
	if (!result?.authenticated || !result.organizationId) return undefined;
	return matchesExpectedScope(request, {
		tenantId: result.organizationId,
		actor: { type: "user", id: result.user.id },
	});
}

function readCookie(header: string | null, name: string): string | undefined {
	for (const part of (header ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key !== name || value.length === 0) continue;
		try {
			return decodeURIComponent(value.join("="));
		} catch {
			// A value that cannot be decoded is no session: the request answers 401.
			return undefined;
		}
	}
	return undefined;
}

${EXPECTED_SCOPE}`;
	}
	const start = choices.framework === "tanstack-start";
	return `import type { TenantContext } from "@rolebook/sharing";

${CONTEXT_DOC}
${
	start
		? `export async function getContext(request: Request): Promise<TenantContext | undefined> {
	const session = await verifiedSession(request);
	if (!session) return undefined;
	return matchesExpectedScope(request, session);
}

${EXPECTED_SCOPE}
async function verifiedSession`
		: "export async function getContext"
}(request: Request): Promise<TenantContext | undefined> {
	// Verify the request's session with your sign-in system, then return its user and the tenant
	// that session acts in, for example:
	//   return { tenantId: session.organizationId, actor: { type: "user", id: session.userId } };
	// Until this is filled in, every request answers 401.
	void request;
	return undefined;
}
`;
}

function customIdentityBlock(db: Database): string {
	const fence =
		db === "sqlite"
			? `createSqliteMembershipEligibilityFence({
	table: "workspace_member",
	tenantColumn: "workspace_id",
	subjectIdColumn: "user_id",
})`
			: `createPostgresMembershipEligibilityFence({
	table: ["public", "workspace_member"],
	tenantColumn: "workspace_id",
	subjectIdColumn: "user_id",
})`;
	return `/**
 * Your identity source: who is a current member of a tenant. Until it is filled in, nobody is
 * eligible and every sharing call is refused. Membership alone grants nothing: return workspace
 * assignments only for roles you map explicitly.
 */
const identitySource: TenantIdentityAdapter = {
	async resolvePrincipal({ tenantId, subject }) {
		return {
			eligible: false,
			subject,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [],
		};
	},
	// Accept an invitation only for an eligible member it was issued to. Email-bound invitations
	// also need a database-local recipient fence; until you add one, nothing matches.
	async matchesInvitationRecipient() {
		return false;
	},
};

/** Locks the member row inside each sharing transaction, so a removal cannot race a change. */
const lockEligibleSubjects = ${fence};
`;
}

function sharingTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	const db = choices.db ?? "postgres";
	if (!choices.accounts && choices.auth === "better-auth") {
		const storage =
			db === "sqlite"
				? `{ dialect: "sqlite", database }`
				: `{ dialect: "postgres", pool, executor }`;
		const from = db === "sqlite" ? "database, projectTable" : "executor, pool, projectTable";
		return `${SERVER_ONLY}
import { createBetterAuthSharing } from "@rolebook/better-auth";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { ${from} } from "${imp("database")}";
import { requiredEnv } from "${imp("env")}";
import { policy } from "${imp("policy")}";
import { sharingResources } from "${imp("resources")}";

/**
 * The Sharing kit Better Auth serves. Built before betterAuth(); building it runs no SQL. The
 * actor and tenant always come from Better Auth's session and its active organization.
 * Generate both keys once (generateInvitationTokenKey(), generateListingCursorKey()) and keep them
 * as secrets.
 */
export const kit = await createBetterAuthSharing({
	storage: ${storage},
	definition: { policy, resources: sharingResources },
	descriptors: { project: projectTable },
	invitationTokens: createHmacInvitationTokens(requiredEnv("ROLEBOOK_INVITATION_KEY")),
	listingCursorKey: requiredEnv("ROLEBOOK_LISTING_CURSOR_KEY"),
});
`;
	}
	if (db === "sqlite" && sqliteDriver(choices) === "libsql") {
		return `${SERVER_ONLY}
import { createHmacInvitationTokens, defineSharing, type TenantIdentityAdapter } from "@rolebook/sharing";
import { createSqliteMembershipEligibilityFence, createSqliteSharingAdapter } from "@rolebook/sharing-sqlite";
import { executor } from "${imp("database")}";
import { requiredEnv } from "${imp("env")}";
import { policy } from "${imp("policy")}";
import { sharingResources } from "${imp("resources")}";
import { projectTable } from "${imp("sqlite-schema")}";

${customIdentityBlock("sqlite")}
const adapter = createSqliteSharingAdapter({ executor, resource: projectTable, lockEligibleSubjects });
export const sharingOptions = {
	definition: defineSharing({ policy, resources: { project: { ...sharingResources.project, adapter } } }),
	identity: identitySource,
	invitationTokens: createHmacInvitationTokens(requiredEnv("ROLEBOOK_INVITATION_KEY")),
	listingCursorKey: requiredEnv("ROLEBOOK_LISTING_CURSOR_KEY"),
};
`;
	}
	const options = db === "sqlite" ? "SqliteSharingStackOptions" : "PostgresSharingStackOptions";
	const adapter = db === "sqlite" ? "sharing-sqlite" : "sharing-postgres";
	const custom = !choices.accounts && choices.auth !== "clerk" && choices.auth !== "workos";
	const fenceImport =
		db === "sqlite"
			? "createSqliteMembershipEligibilityFence"
			: "createPostgresMembershipEligibilityFence";
	const imports = custom
		? `import { createHmacInvitationTokens, type TenantIdentityAdapter } from "@rolebook/sharing";
import { ${fenceImport}, type ${options} } from "@rolebook/${adapter}";`
		: `import { createHmacInvitationTokens } from "@rolebook/sharing";
import type { ${options} } from "@rolebook/${adapter}";`;
	return `${SERVER_ONLY}
${imports}
import { ${db === "sqlite" ? "executor" : "executor, projectTable"} } from "${imp(db === "sqlite" ? "sqlite-worker" : "database")}";${db === "sqlite" ? `\nimport { projectTable } from "${imp("sqlite-schema")}";` : ""}
import { requiredEnv } from "${imp("env")}";
${custom ? "" : `import { identity } from "${imp("identity")}";\n`}import { policy } from "${imp("policy")}";
import { sharingResources } from "${imp("resources")}";

${custom ? `${customIdentityBlock(db)}\n` : ""}/**
 * One options object for the stack and its migrations (migrate.ts). Generate both keys once
 * (generateInvitationTokenKey(), generateListingCursorKey()) and keep them as secrets.
 */
export const sharingOptions = {
	storage: { executor },
	definition: { policy, resources: sharingResources },
	descriptors: { project: projectTable },
	identity: ${custom ? "{ source: identitySource, fences: { lockEligibleSubjects } }" : "identity"},
	invitationTokens: createHmacInvitationTokens(requiredEnv("ROLEBOOK_INVITATION_KEY")),
	listingCursorKey: requiredEnv("ROLEBOOK_LISTING_CURSOR_KEY"),${
		custom
			? ""
			: `
	// The ${choices.accounts ? "account table" : `${PROVIDER_NAMES[choices.auth as "clerk" | "workos"]} projection`} supplies the evidence strict listing needs.
	features: { listing: true },
	requireCapabilities: ["listing"],`
	}
} satisfies ${options};
`;
}

function migrateTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	const db = choices.db ?? "postgres";
	const header = `// Run once per deploy, as its own step, never at startup or on a request. With --print it
// prints the SQL for review and changes nothing. Create your own resource tables first.`;
	if (db === "sqlite" && (choices.auth === "better-auth" || sqliteDriver(choices) === "libsql")) {
		const betterAuth = choices.auth === "better-auth";
		return `${header}
import { ${betterAuth ? "" : "applyResourceSharingMigrations, "}createResourceSharingMigrations } from "@rolebook/sharing-sqlite";
import { projectTable } from "${imp("sqlite-schema")}";

if (process.argv.includes("--print")) {
	for (const step of createResourceSharingMigrations(projectTable))
		console.log(\`-- \${step.name}\\n\${step.sql.trim().replace(/;?$/, ";")}\`);
} else {
${
	betterAuth
		? `	const { database } = await import("${imp("database")}");
	try {
		const { kit } = await import("${imp("sharing")}");
		try {
			const { auth } = await import("${imp("auth")}");
			const { getRolebookMigrations } = await import("@rolebook/better-auth");
			await (await auth.$context).runMigrations();
			await getRolebookMigrations(auth).apply();
		} finally {
			await kit.close();
		}
	} finally {
		database.close();
	}`
		: `	const { executor } = await import("${imp("database")}");
	try {
		await applyResourceSharingMigrations(executor, projectTable);
	} finally {
		await executor.close();
	}`
}
}
`;
	}

	if (!choices.accounts && choices.auth === "better-auth") {
		return `${SERVER_ONLY}
${header}
import { getRolebookMigrations } from "@rolebook/better-auth";
import { auth } from "${imp("auth")}";

const plan = getRolebookMigrations(auth);
if (process.argv.includes("--print")) console.log(plan.compile());
else {
	// Better Auth's own tables first, then the Rolebook tables.
	await (await auth.$context).runMigrations();
	await plan.apply();
}
`;
	}
	const sqlite = db === "sqlite";
	const planner = sqlite
		? "planSqliteSharingStackMigrations"
		: "planPostgresSharingStackMigrations";
	const adapter = sqlite ? "sharing-sqlite" : "sharing-postgres";
	const provider = !choices.accounts && (choices.auth === "clerk" || choices.auth === "workos");
	const run = `const plan = ${planner}(sharingOptions);
if (process.argv.includes("--print")) {
${provider ? "\tconsole.log(identity.migrations.compile());\n" : ""}	console.log(plan.compile());
} else {
${sqlite ? `	await import("${imp("database")}");\n` : ""}${provider ? "\tawait identity.migrations.apply();\n" : ""}	await plan.apply();
}`;
	return `${SERVER_ONLY}
${header}
import { ${planner} } from "@rolebook/${adapter}";
${provider ? `import { identity } from "${imp("identity")}";\n` : ""}import { sharingOptions } from "${imp("sharing-options")}";
${sqlite ? `import { executor } from "${imp("sqlite-worker")}";\n` : ""}
${
	sqlite
		? `try {
	${run.replaceAll("\n", "\n\t")}
} finally {
	await executor.close();
}`
		: run
}
`;
}

const START_COOKIES_IMPORT = `import { tanstackStartCookies } from "better-auth/tanstack-start";\n`;
const START_COOKIES_NOTE = `	// Keep tanstackStartCookies() last: it copies the cookies that the plugins before it set.\n`;

function authTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	const database = choices.db === "sqlite" ? "database" : "pool";
	const start = choices.framework === "tanstack-start";
	return `${SERVER_ONLY}
import { rolebook } from "@rolebook/better-auth";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
${start ? START_COOKIES_IMPORT : ""}import { ${database} } from "${imp("database")}";
import { kit } from "${imp("sharing")}";

/**
 * Rolebook needs Better Auth's organization plugin, server-side sessions, and Better Auth's own
 * database connection (this very ${database === "pool" ? "pg Pool" : "bun:sqlite Database"}). ORM adapters such as Prisma or Drizzle are
 * refused at startup. Already call betterAuth() elsewhere? Add organization() and rolebook(kit)
 * to that call and its database, and delete this file.
 */
export const auth = betterAuth({
	database: ${database},
	emailAndPassword: { enabled: true },
${start ? START_COOKIES_NOTE : ""}	plugins: [organization(), rolebook(kit)${start ? ", tanstackStartCookies()" : ""}],
});
`;
}

const AUTH_CLIENT_TEMPLATE = `import { rolebookClient } from "@rolebook/better-auth/client";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";

// Browser-safe: no server SDK, database driver or secret. Already create an auth client? Add
// organizationClient() and rolebookClient() to its plugins and delete this file.
export const authClient = createAuthClient({
	plugins: [organizationClient(), rolebookClient()],
});
`;

/** Only a framework with React Server Components has the directive; Vite warns about it elsewhere. */
function clientBoundary(framework: Framework): string {
	const start = framework === "tanstack-start";
	return `${start ? "" : '"use client";\n\n'}// ${start ? "Browser code, also rendered on the server." : "A client component."} It imports only browser packages (@rolebook/client, @rolebook/react) and
// types; database drivers, server SDKs and secrets stay in the server files beside it. The server
// still authorizes every call: what this renders is a hint, never a permission.`;
}

const ACTIONS = `{
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
}`;

function providerTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	if (!choices.accounts && choices.auth === "better-auth") {
		return `${clientBoundary(choices.framework)}
import { RolebookSharingProvider } from "@rolebook/better-auth/react";
import type { ReactNode } from "react";
import { authClient } from "${imp("auth-client")}";

/** Reads the actor and organization from Better Auth's session, and follows it across tabs. */
export function RolebookProvider({ children }: { readonly children: ReactNode }) {
	return (
		<RolebookSharingProvider authClient={authClient} actions={${ACTIONS.replaceAll("\n", "\n\t\t")}}>
			{children}
		</RolebookSharingProvider>
	);
}
`;
	}
	const confirmScope = choices.accounts || choices.framework === "tanstack-start";
	return `${clientBoundary(choices.framework)}
import { createSharingClient } from "@rolebook/client";
import { SharingProvider } from "@rolebook/react";
${
	confirmScope
		? 'import { useMemo, type ReactNode } from "react";'
		: `import type { ReactNode } from "react";

const client = createSharingClient({ baseUrl: "/api/sharing" });`
}

/**
 * Labels for the signed-in session, ${
		choices.framework === "tanstack-start"
			? "returned by a server function"
			: "passed down from a server component"
 } that read the same
 * verified session as getContext. Keep them equal to the session the client sends: they key the
 * caches${confirmScope ? ". Actor and tenant are sent only to confirm the session scope." : ", they are never sent."}
 */
export interface RolebookScope {
	readonly actor: string;
	readonly tenant: string;
	/** The deployed policy version, so cached answers never outlive a policy change. */
	readonly policy: string;
}

${
	choices.framework === "tanstack-start"
		? `// Fetch trims leading and trailing whitespace. Never let a different ID travel in its place.
function scopeHeaders(actor: string, tenant: string) {
	const headers = { "x-rolebook-actor": actor, "x-rolebook-tenant": tenant };
	const sent = new Headers(headers);
	if (sent.get("x-rolebook-actor") !== actor || sent.get("x-rolebook-tenant") !== tenant)
		throw new TypeError("Rolebook scope IDs must survive HTTP header normalization");
	return headers;
}

`
		: ""
}export function RolebookProvider({
	scope,
	children,
}: {
	readonly scope: RolebookScope;
	readonly children: ReactNode;
}) {
${
	confirmScope
		? `	const { actor, tenant } = scope;
	const client = useMemo(() => createSharingClient({
		baseUrl: "/api/sharing",
		headers: ${choices.framework === "tanstack-start" ? "scopeHeaders(actor, tenant)" : '{ "x-rolebook-actor": actor, "x-rolebook-tenant": tenant }'},
	}), [actor, tenant]);
`
		: ""
}	return (
		<SharingProvider client={client} scope={scope} actions={${ACTIONS.replaceAll("\n", "\n\t\t")}}>
			{children}
		</SharingProvider>
	);
}
`;
}

function nodeRouteTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	const mount = {
		express: `// Express: mount it before any body parser, so the raw body reaches the handler unread:
//   app.all("/api/sharing/*splat", (request, response) => void serveSharing(request, response));`,
		fastify: `// Fastify: register it in its own plugin whose content-type parser leaves the body unread:
//   app.register(async (scope) => {
//     scope.removeAllContentTypeParsers();
//     scope.addContentTypeParser("*", (_request, _payload, done) => done(null));
//     scope.all("/api/sharing/*", (request, reply) => {
//       reply.hijack();
//       return serveSharing(request.raw, reply.raw);
//     });
//   });`,
		node: `// node:http: http.createServer((request, response) => void serveSharing(request, response));`,
	}[choices.framework as "express" | "fastify" | "node"];
	return `${SERVER_ONLY}
import type { IncomingMessage, ServerResponse } from "node:http";
import { createSharingHandler } from "@rolebook/server";
import { getContext } from "${imp("context")}";
import { requiredEnv } from "${imp("env")}";
import { sharing } from "${imp("sharing")}";

export const sharingHandler = createSharingHandler({ basePath: "/api/sharing", sharing, getContext });

// Your public origin, for example https://app.example.com. Requests are built against it rather
// than the Host header, so the same-origin CSRF check compares with the origin you serve.
const publicUrl = new URL(requiredEnv("PUBLIC_ORIGIN"));
if (publicUrl.protocol !== "https:" && publicUrl.protocol !== "http:")
	throw new Error("Set PUBLIC_ORIGIN to an HTTP(S) origin, for example https://app.example.com");
const PUBLIC_ORIGIN = publicUrl.origin;

${mount}
export async function serveSharing(request: IncomingMessage, response: ServerResponse): Promise<void> {
	// Never rejects: the mount does not await it, and Node ends the process on an unhandled rejection.
	let received = false;
	try {
		const url = new URL(request.url ?? "/", PUBLIC_ORIGIN);
		// A target such as //evil.example/path names its own host, which would replace the origin.
		if (url.origin !== PUBLIC_ORIGIN)
			return refuse(response, 400, "INVALID_REQUEST", "Invalid request");
		const headers = new Headers();
		for (const [name, value] of Object.entries(request.headers)) {
			for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
				headers.append(name, item);
		}
		const method = request.method ?? "GET";
		const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request);
		if (body === null) return refuse(response, 413, "PAYLOAD_TOO_LARGE", "Payload too large");
		const input = new Request(url, {
			method,
			headers,
			...(body === undefined ? {} : { body }),
		});
		received = true;
		const answer = await sharingHandler(input);
		const content = Buffer.from(await answer.arrayBuffer());
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(content);
	} catch (error) {
		// Before the request is complete, the client is at fault: it disconnected, or sent a method
		// or target that a web Request cannot hold.
		if (!received) return refuse(response, 400, "INVALID_REQUEST", "Invalid request");
		console.error(error);
		refuse(response, 500, "INTERNAL", "Internal error");
	}
}

function refuse(response: ServerResponse, status: number, code: string, message: string): void {
	if (response.headersSent || response.destroyed) {
		response.destroy();
		return;
	}
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify({ error: { code, message } }));
}

// The handler's own default limit. A longer body is refused before it is held in memory.
const MAX_BODY_BYTES = 65_536;

async function readBody(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) return null;
		chunks.push(chunk);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.length;
	}
	return body;
}
`;
}

function honoRouteTemplate(imp: (to: string) => string): string {
	return `${SERVER_ONLY}
import { createSharingHonoHandler } from "@rolebook/server/hono";
import { getContext } from "${imp("context")}";
import { sharing } from "${imp("sharing")}";

// Mount it with app.all("/api/sharing/*", sharingRoute).
export const sharingRoute = createSharingHonoHandler({
	basePath: "/api/sharing",
	sharing,
	getContext: (context) => getContext(context.req.raw),
});
`;
}

function nextSharingRoute(imp: (to: string) => string): string {
	return `import { createSharingRouteHandlers } from "@rolebook/server/next";
import { getContext } from "${imp("context")}";
import { sharing } from "${imp("sharing")}";

// The Sharing HTTP API at /api/sharing/v1/<operation>. Server only: route handlers never reach the browser.
export const { POST, OPTIONS } = createSharingRouteHandlers({
	basePath: "/api/sharing",
	sharing,
	getContext,
});
`;
}

function nextWebhookRoute(provider: "clerk" | "workos", imp: (to: string) => string): string {
	return `import { handleIdentityWebhook } from "${imp("identity")}";

// Point the ${PROVIDER_NAMES[provider]} webhook for users and organization memberships at this route.
export const POST = handleIdentityWebhook;
`;
}

function nextAuthRoute(imp: (to: string) => string, individual = false): string {
	return `import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "${imp("auth")}";

${individual ? "// Sharing is served separately at /api/sharing." : "// Better Auth, with the Rolebook endpoints under /api/auth/rolebook/."}
export const { GET, POST } = toNextJsHandler(auth);
`;
}

function startSharingHandlers(imp: (to: string) => string): string {
	return `${SERVER_ONLY}
import { createSharingRouteHandlers } from "@rolebook/server/tanstack-start";
import { getContext } from "${imp("context")}";
import { sharing } from "${imp("sharing")}";

// { ANY }: the route passes on every method, because Start answers one it leaves out with a page.
export const sharingHandlers = createSharingRouteHandlers({
	basePath: "/api/sharing",
	sharing,
	getContext,
});
`;
}

function startSharingRoute(imp: (to: string) => string): string {
	return `import { createFileRoute } from "@tanstack/react-router";
import { sharingHandlers } from "${imp("sharing-route")}";

// The Sharing HTTP API at /api/sharing/v1/<operation>. Start removes server from the browser's copy.
export const Route = createFileRoute("/api/sharing/$")({
	server: { handlers: sharingHandlers },
});
`;
}

function startWebhookRoute(provider: "clerk" | "workos", imp: (to: string) => string): string {
	return `import { createFileRoute } from "@tanstack/react-router";
import { handleIdentityWebhook } from "${imp("identity")}";

// Point the ${PROVIDER_NAMES[provider]} webhook for users and organization memberships at this route. ANY: a request
// that is not a signed delivery, whatever its method, is refused instead of rendering a page.
export const Route = createFileRoute("/api/webhooks/${provider}")({
	server: { handlers: { ANY: ({ request }) => handleIdentityWebhook(request) } },
});
`;
}

function startAuthRoute(imp: (to: string) => string, individual = false): string {
	return `import { createFileRoute } from "@tanstack/react-router";
import { auth } from "${imp("auth")}";

${individual ? "// Sharing is served separately at /api/sharing." : "// Better Auth, with the Rolebook endpoints under /api/auth/rolebook/."}
export const Route = createFileRoute("/api/auth/$")({
	server: { handlers: { ANY: ({ request }) => auth.handler(request) } },
});
`;
}

/** The authz files that browser code may import, or that run on their own: they carry no marker. */
const UNMARKED = new Set(["resources.ts", "auth-client.ts", "migrate.ts"]);

/** Adds TanStack Start's server-only marker below the comment that explains it, if there is one. */
function markServerOnly(contents: string): string {
	return contents.startsWith(SERVER_ONLY)
		? `${SERVER_ONLY}\n${START_SERVER_ONLY}${contents.slice(SERVER_ONLY.length + 1)}`
		: START_SERVER_ONLY + contents;
}

export function individualMarker(auth?: AuthProvider): string {
	return `// Rolebook individual accounts (${auth})`;
}

/** The files a recipe writes, relative to the project directory. */
export function recipeFiles(choices: RecipeChoices, layout: Layout): ScaffoldFile[] {
	if (choices.mode === "core") {
		return templatesFor(choices.framework).map((template) => ({
			path: posix.join(layout.authz, template.name),
			contents: template.contents,
		}));
	}
	const files: ScaffoldFile[] = [];
	const start = choices.framework === "tanstack-start";
	const add = (path: string, build: (imp: (to: string) => string) => string) => {
		const imp = (to: string) => importPath(choices.framework, path, posix.join(layout.authz, to));
		const marker =
			choices.accounts && path.startsWith(`${layout.authz}/`) && path.endsWith(".ts")
				? `${individualMarker(choices.auth)}\n`
				: "";
		const contents = build(imp);
		const serverOnly =
			start &&
			posix.dirname(path) === layout.authz &&
			path.endsWith(".ts") &&
			!UNMARKED.has(posix.basename(path));
		files.push({ path, contents: marker + (serverOnly ? markServerOnly(contents) : contents) });
	};
	const inAuthz = (name: string) => posix.join(layout.authz, name);
	const auth = choices.auth ?? "custom";
	const db = choices.db ?? "postgres";
	add(inAuthz("policy.ts"), () => policyTemplate(!!choices.accounts));
	add(inAuthz("resources.ts"), () => RESOURCES_TEMPLATE);
	add(inAuthz("env.ts"), () => ENV_TEMPLATE);
	add(inAuthz("database.ts"), (imp) => databaseTemplate(choices, imp));
	if (db === "sqlite") add(inAuthz("sqlite-schema.ts"), () => SQLITE_SCHEMA_TEMPLATE);
	if (db === "sqlite" && sqliteDriver(choices) === "bun" && auth !== "better-auth")
		add(
			inAuthz("sqlite-worker.ts"),
			(imp) => `import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { requiredEnv } from "${imp("env")}";

// Constructing the pool starts no workers. The migration plan can compile offline.
// database.ts provisions the file before the first live operation.
export const filename = requiredEnv("SQLITE_PATH");
export const executor = createBunSqliteQueryExecutor({ filename });
`,
		);
	if (choices.accounts) {
		add(
			inAuthz("identity.ts"),
			(imp) => `${SERVER_ONLY}
import { createPostgresAccountIdentity } from "@rolebook/sharing-postgres";
import { executor } from "${imp("database")}";
import { requiredEnv } from "${imp("env")}";

// Provision and revoke accounts in trusted application lifecycle code, never during a request.
export const accounts = createPostgresAccountIdentity({
	executor,
	table: ["public", "rolebook_account"],
	namespace: requiredEnv("ROLEBOOK_ACCOUNT_NAMESPACE"),
	provider: "${auth}",
});
export const identity = accounts.identity;
`,
		);
		if (auth === "better-auth") {
			add(
				inAuthz("account-session.ts"),
				() => `${SERVER_ONLY}
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, getAuthoritativeSessionFromCtx, isStateful } from "better-auth/api";

// An after hook can replace the result. Accept only the frozen answer minted for this call.
const CALL = Symbol("account-session");
type Answer = Readonly<{ userId: unknown; sessionUserId: unknown }>;
const answers = new WeakMap<object, Answer>();
export type AccountEndpoint = (input: { headers: Headers; [CALL]: object }) => Promise<unknown>;

export async function readAccountSession(endpoint: AccountEndpoint, headers: Headers) {
    const call = {};
    const result = await endpoint({ headers, [CALL]: call });
    const answer = answers.get(call);
    answers.delete(call);
    return result === answer ? answer : undefined;
}

// Keep this endpoint server-only. A customSession projection can replace getSession.
export const accountSession = {
    id: "rolebook-account-session",
    endpoints: {
        rolebookAccountSession: createAuthEndpoint(
            "/rolebook/account-session",
            { method: "GET", metadata: { SERVER_ONLY: true, isAction: false } },
            async (ctx) => {
                if (!isStateful(ctx)) return null;
                const current = await getAuthoritativeSessionFromCtx(ctx);
                if (!current?.session || !current.user) return null;
                const answer = Object.freeze({ userId: current.user.id, sessionUserId: current.session.userId });
                const call = (ctx as { [CALL]?: object })[CALL];
                if (call) answers.set(call, answer);
                return answer;
            },
        ),
    },
} satisfies BetterAuthPlugin;
`,
			);
			add(
				inAuthz("auth.ts"),
				(imp) => `${SERVER_ONLY}
import { betterAuth } from "better-auth";
${start ? START_COOKIES_IMPORT : ""}import { pool } from "${imp("database")}";
import { accountSession } from "${imp("account-session")}";

// Already have Better Auth? Add accountSession to that instance's plugins,
// then re-export the same instance here, for example: export { auth } from "../auth";
export const auth = betterAuth({
    database: pool,
    emailAndPassword: { enabled: true },
${start ? START_COOKIES_NOTE.replace("\t", "    ") : ""}    plugins: [accountSession${start ? ", tanstackStartCookies()" : ""}],
});
`,
			);
			if (choices.framework === "next")
				add(posix.join(layout.app, "api/auth/[...all]/route.ts"), (imp) =>
					nextAuthRoute(imp, true),
				);
			if (start)
				add(posix.join(layout.routes, "api/auth/$.ts"), (imp) => startAuthRoute(imp, true));
		}
	} else if (auth === "clerk" || auth === "workos")
		add(inAuthz("identity.ts"), (imp) => identityTemplate(auth, db, imp));
	if (!choices.accounts && auth === "better-auth") {
		add(inAuthz("sharing.ts"), (imp) => sharingTemplate(choices, imp));
		add(inAuthz("auth.ts"), (imp) => authTemplate(choices, imp));
		add(inAuthz("migrate.ts"), (imp) => migrateTemplate(choices, imp));
		if (choices.react === true) {
			add(inAuthz("auth-client.ts"), () => AUTH_CLIENT_TEMPLATE);
			add(inAuthz("rolebook-provider.tsx"), (imp) => providerTemplate(choices, imp));
		}
		if (choices.framework === "next")
			add(posix.join(layout.app, "api/auth/[...all]/route.ts"), nextAuthRoute);
		if (start) add(posix.join(layout.routes, "api/auth/$.ts"), startAuthRoute);
		return files;
	}
	// The options live apart from the stack, so migrate.ts can plan without building it.
	add(inAuthz("sharing-options.ts"), (imp) => sharingTemplate(choices, imp));
	add(inAuthz("sharing.ts"), (imp) => stackTemplate(choices, imp));
	add(inAuthz("context.ts"), (imp) => contextTemplate(choices, imp));
	add(inAuthz("migrate.ts"), (imp) => migrateTemplate(choices, imp));
	if (choices.framework === "hono") add(inAuthz("sharing-route.ts"), honoRouteTemplate);
	else if (start) add(inAuthz("sharing-route.ts"), startSharingHandlers);
	else if (choices.framework !== "next")
		add(inAuthz("sharing-route.ts"), (imp) => nodeRouteTemplate(choices, imp));
	if (choices.react === true)
		add(inAuthz("rolebook-provider.tsx"), (imp) => providerTemplate(choices, imp));
	if (choices.framework === "next") {
		add(posix.join(layout.app, "api/sharing/[...rolebook]/route.ts"), nextSharingRoute);
		if (!choices.accounts && (auth === "clerk" || auth === "workos"))
			add(posix.join(layout.app, `api/webhooks/${auth}/route.ts`), (imp) =>
				nextWebhookRoute(auth, imp),
			);
	}
	if (start) {
		add(posix.join(layout.routes, "api/sharing/$.ts"), startSharingRoute);
		if (!choices.accounts && (auth === "clerk" || auth === "workos"))
			add(posix.join(layout.routes, `api/webhooks/${auth}.ts`), (imp) =>
				startWebhookRoute(auth, imp),
			);
	}
	return files;
}

function stackTemplate(choices: RecipeChoices, imp: (to: string) => string): string {
	if (choices.db === "sqlite" && sqliteDriver(choices) === "libsql") {
		return `${SERVER_ONLY}
import { createSharing } from "@rolebook/sharing";
import { sharingOptions } from "${imp("sharing-options")}";

export const sharing = createSharing(sharingOptions);
`;
	}
	const stack = choices.db === "sqlite" ? "createSqliteSharingStack" : "createPostgresSharingStack";
	const adapter = choices.db === "sqlite" ? "sharing-sqlite" : "sharing-postgres";
	return `${SERVER_ONLY}
${choices.db === "sqlite" ? `import "${imp("database")}";\n` : ""}import { ${stack} } from "@rolebook/${adapter}";
import { sharingOptions } from "${imp("sharing-options")}";

// Building the stack checks its bindings and refuses to start when a required one is missing.
export const stack = await ${stack}(sharingOptions);
export const sharing = stack.sharing;
`;
}
