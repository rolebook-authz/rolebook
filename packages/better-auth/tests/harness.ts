import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	type SharingClock,
	type SharingIdGenerator,
} from "@rolebook/sharing";
import type { PostgresResourceDescriptor } from "@rolebook/sharing-postgres";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import {
	type AnyBetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	rolebook,
} from "../src/index.js";

export const ORIGIN = "http://app.test";
export const BASE = `${ORIGIN}/api/auth`;
export const SECRET = "rolebook-better-auth-test-secret-0123456789abcdef";
export const LISTING_KEY = "rbk1_tjhXKZZHNaD9_Q5IrVJXrxJbGZKBArP2U9UXZBVB5BsL3Eefs";
export const INVITATION_KEY = "rbk1_Uu_bQW2VExG6RlhfxWRyCDSM6wb4Z2tyFvwO8P6kcBwhGjCIv";

export const policy = definePolicy({
	version: "4.0.0",
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
	},
});

export const resources = {
	project: {
		memberRoles: {
			viewer: "project_viewer",
			editor: "project_editor",
			manager: "project_manager",
			blocked: "project_blocked",
		},
		ownershipRole: "project_owner",
		actions: {
			read: "project:read",
			update: "project:update",
			manage_members: "project:manage_members",
			manage_invitations: "project:manage_invitations",
			transfer_ownership: "project:transfer_ownership",
		},
		management: {
			members: "project:manage_members",
			invitations: "project:manage_invitations",
			ownership: "project:transfer_ownership",
		},
	},
} as const;

const projectFromRow = (row: Readonly<Record<string, unknown>>) =>
	trustedResource(
		{ type: "project", id: String(row.id) },
		[{ type: "workspace", id: String(row.workspace_id) }],
		{},
	);

export function sqliteDescriptor(prefix = "project"): SqliteResourceDescriptor {
	return {
		resourceType: "project",
		table: "project",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: prefix,
		resourceColumns: [],
		resourceFromRow: projectFromRow,
	};
}

export function postgresDescriptor(schema: string, prefix: string): PostgresResourceDescriptor {
	return {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: prefix,
		resourceColumns: [],
		resourceFromRow: projectFromRow,
	};
}

export const PROJECT_TABLE_SQLITE =
	"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))";

/** A deterministic clock and ID generator, so tests never race wall time. */
export function determinism(): {
	readonly clock: SharingClock;
	readonly ids: SharingIdGenerator;
} {
	let counter = 0;
	return {
		clock: { now: () => new Date() },
		ids: { next: () => `id_${++counter}_${crypto.randomUUID()}` },
	} as never;
}

type Overrides = Partial<CreateBetterAuthSharingOptions<typeof resources>>;

const cleanups: (() => Promise<void> | void)[] = [];

/** Run every registered cleanup, newest first: kits close before their databases. */
export async function cleanupAll(): Promise<void> {
	while (cleanups.length > 0) {
		const cleanup = cleanups.pop();
		try {
			await cleanup?.();
		} catch {
			// Best effort: one failed cleanup does not keep the others from running.
		}
	}
}

export function onCleanup(cleanup: () => Promise<void> | void): void {
	cleanups.push(cleanup);
}

/** The connection policy the approved SQLite construction requires of the Better Auth connection. */
export function configure(database: Database): Database {
	database.exec("PRAGMA journal_mode = WAL");
	database.exec("PRAGMA foreign_keys = ON");
	database.exec("PRAGMA synchronous = FULL");
	database.exec("PRAGMA busy_timeout = 0");
	return database;
}

/**
 * A canonical temporary database file (its directory resolved through `realpath`, so macOS's
 * `/var` → `/private/var` alias is not part of the name), opened and configured as the application
 * must. Removed, with its WAL files, by `cleanupAll()`.
 */
export function fileDatabase(): {
	readonly database: Database;
	readonly filename: string;
	readonly directory: string;
} {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "rb17-sqlite-")));
	const filename = join(directory, "app.db");
	const database = configure(new Database(filename, { create: true }));
	onCleanup(() => {
		try {
			database.close(false);
		} catch {
			// Already closed by the test.
		}
		rmSync(directory, { recursive: true, force: true });
	});
	return { database, filename, directory };
}

export function sqliteKitOptions(
	database: Database,
	overrides: Overrides = {},
): CreateBetterAuthSharingOptions<typeof resources> {
	return {
		storage: { dialect: "sqlite", database },
		definition: { policy, resources },
		descriptors: { project: sqliteDescriptor() },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		sharingOptions: { mutationBackoffMs: () => 0 },
		...overrides,
	};
}

export interface BetterAuthOptionsOverride {
	readonly baseURL?: string;
	readonly database?: unknown;
	readonly plugins?: readonly unknown[];
	readonly trustedOrigins?: readonly string[];
	readonly advanced?: Record<string, unknown>;
	readonly secondaryStorage?: unknown;
	readonly session?: Record<string, unknown>;
	readonly databaseHooks?: Record<string, unknown>;
	readonly disabledPaths?: readonly string[];
}

/** A real Better Auth instance with email/password, the organization plugin and `rolebook(kit)`. */
export function createAuth(
	kit: AnyBetterAuthSharingKit,
	database: unknown,
	override: BetterAuthOptionsOverride = {},
) {
	return betterAuth({
		baseURL: override.baseURL ?? BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: (override.database ?? database) as never,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [...(override.trustedOrigins ?? [ORIGIN])],
		rateLimit: { enabled: false },
		...(override.advanced ? { advanced: override.advanced as never } : {}),
		...(override.secondaryStorage ? { secondaryStorage: override.secondaryStorage as never } : {}),
		...(override.session ? { session: override.session as never } : {}),
		...(override.databaseHooks ? { databaseHooks: override.databaseHooks as never } : {}),
		...(override.disabledPaths ? { disabledPaths: [...override.disabledPaths] } : {}),
		plugins: (override.plugins ?? [organization(), rolebook(kit)]) as never,
	});
}

export type Auth = ReturnType<typeof createAuth>;

/** A Better Auth instance and kit over one canonical temporary database file. */
export async function sqliteSetup(overrides: Overrides = {}, auth: BetterAuthOptionsOverride = {}) {
	const { database, filename } = fileDatabase();
	const kit = await createBetterAuthSharing(sqliteKitOptions(database, overrides));
	onCleanup(() => kit.close());
	return { database, filename, kit, auth: createAuth(kit, database, auth) };
}

/** Better Auth's own migration, then the application's resource table, then Rolebook's plan. */
export async function migrateSqlite(
	setup: Awaited<ReturnType<typeof sqliteSetup>>,
	options: { readonly rolebook?: boolean } = {},
): Promise<void> {
	await (await setup.auth.$context).runMigrations();
	setup.database.exec(PROJECT_TABLE_SQLITE);
	if (options.rolebook !== false) await setup.kit.migrations.apply();
}

/** A tiny cookie-jar user agent that drives `auth.handler` like a same-origin browser. */
export class Agent {
	readonly cookies = new Map<string, string>();

	constructor(private readonly handler: (request: Request) => Promise<Response>) {}

	cookieHeader(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}

	async request(
		path: string,
		init: {
			readonly method?: string;
			readonly body?: unknown;
			readonly rawBody?: BodyInit;
			readonly headers?: Record<string, string>;
			readonly origin?: string | null;
		} = {},
	): Promise<Response> {
		const headers = new Headers(init.headers ?? {});
		if (init.body !== undefined && !headers.has("content-type"))
			headers.set("content-type", "application/json");
		const origin = init.origin === undefined ? ORIGIN : init.origin;
		if (origin !== null) headers.set("origin", origin);
		const cookie = this.cookieHeader();
		if (cookie) headers.set("cookie", cookie);
		const response = await this.handler(
			new Request(`${BASE}${path}`, {
				method:
					init.method ?? (init.body === undefined && init.rawBody === undefined ? "GET" : "POST"),
				headers,
				...(init.rawBody !== undefined
					? { body: init.rawBody }
					: init.body !== undefined
						? { body: JSON.stringify(init.body) }
						: {}),
			}),
		);
		for (const line of response.headers.getSetCookie()) {
			const [pair] = line.split(";");
			const index = pair?.indexOf("=") ?? -1;
			if (pair === undefined || index < 0) continue;
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (/max-age=0/i.test(line) || value === "") this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
		return response;
	}

	async json<T = any>(
		path: string,
		init: Parameters<Agent["request"]>[1] = {},
	): Promise<{
		readonly status: number;
		readonly body: T;
		readonly response: Response;
	}> {
		const response = await this.request(path, init);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : null) as T, response };
	}

	/** One Sharing operation through the plugin route, as `@rolebook/client` would send it. */
	sharing<T = any>(operation: string, body: unknown, headers: Record<string, string> = {}) {
		return this.json<T>(`/rolebook/v1/${operation}`, { method: "POST", body, headers });
	}
}

export async function signUp(agent: Agent, name: string, email: string) {
	const { status, body } = await agent.json("/sign-up/email", {
		body: { name, email, password: "correct-horse-battery-staple" },
	});
	if (status !== 200) throw new Error(`sign-up failed ${status}: ${JSON.stringify(body)}`);
	return body.user as { id: string; email: string };
}

export async function createOrganization(agent: Agent, name: string, slug: string) {
	const { status, body } = await agent.json("/organization/create", { body: { name, slug } });
	if (status !== 200)
		throw new Error(`create organization failed ${status}: ${JSON.stringify(body)}`);
	return body as { id: string };
}

export async function inviteAndAccept(
	inviter: Agent,
	invitee: Agent,
	organizationId: string,
	email: string,
	role = "member",
) {
	const invited = await inviter.json("/organization/invite-member", {
		body: { email, role, organizationId },
	});
	if (invited.status !== 200)
		throw new Error(`invite failed ${invited.status}: ${JSON.stringify(invited.body)}`);
	const accepted = await invitee.json("/organization/accept-invitation", {
		body: { invitationId: invited.body.id },
	});
	if (accepted.status !== 200)
		throw new Error(`accept failed ${accepted.status}: ${JSON.stringify(accepted.body)}`);
}

export async function setActive(agent: Agent, organizationId: string | null) {
	const { status, body } = await agent.json("/organization/set-active", {
		body: { organizationId },
	});
	if (status !== 200) throw new Error(`set-active failed ${status}: ${JSON.stringify(body)}`);
}
