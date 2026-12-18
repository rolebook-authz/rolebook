import { Database } from "bun:sqlite";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens, createSharing, defineSharing } from "@rolebook/sharing";
import {
	type BunSqliteDatabaseLike,
	type BunSqliteExecutorOptions,
	createBunSqliteExecutor,
} from "../src/bun.js";
import {
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { temporaryDirectory } from "./support.js";

/*
 * One application that hands its own bun:sqlite connection to Rolebook
 * (`createBunSqliteExecutor(database)`) and keeps writing on it: the setting the shared-connection
 * guard protects. Used by shared-connection-guard.test.ts and bench/shared-connection-guard.bench.ts.
 */

export const TENANT = "acme";
export const OWNER = { type: "user", id: "u-owner" } as const;
export const MEMBER = { type: "user", id: "u-member" } as const;

export const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, []),
} as const satisfies SqliteResourceDescriptor;

const GUARD_PRAGMA = /^PRAGMA query_only\b/i;

/** Test controls on the handle the executor receives. */
export interface HandleControls {
	/** The next prepare() of an executor statement (not COMMIT/ROLLBACK/guard pragmas) throws. */
	failNextStatement: boolean;
	/** Every SQL text the executor prepared, except the guard's pragmas. */
	readonly statements: string[];
	/** Called after every prepare() the executor makes, guard pragmas included. */
	onPrepare?: ((sql: string) => void) | undefined;
	/** Delays the eligibility fence and the identity adapter by a real timer when set. */
	slow: boolean;
}

export interface World {
	readonly raw: Database;
	readonly file: string;
	readonly executor: ParameterizedSqliteExecutor;
	readonly controls: HandleControls;
	// The adapter and Sharing are typed loosely: the tests drive their public methods only.
	readonly adapter: ReturnType<typeof createSqliteSharingAdapter>;
	readonly sharing: any;
	tenant(actor?: { readonly type: string; readonly id: string }): any;
	count(sql: string): number;
	queryOnly(): number;
	dispose(): void;
}

export function openWorld(
	options: BunSqliteExecutorOptions = {},
	/** Wraps the connection the executor receives (the benchmark's earlier prototype guard). */
	wrap: (handle: BunSqliteDatabaseLike, raw: Database) => BunSqliteDatabaseLike = (handle) =>
		handle,
): World {
	const directory = temporaryDirectory();
	const file = join(directory.path, "app.db");
	const raw = new Database(file);
	raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 0");
	raw.exec(
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id));" +
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id));" +
			"CREATE TABLE app_note (id TEXT PRIMARY KEY)",
	);
	for (const user of [OWNER.id, MEMBER.id])
		raw.run("INSERT INTO member VALUES (?, ?)", [TENANT, user]);
	const controls: HandleControls = { failNextStatement: false, statements: [], slow: false };
	const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
	// The application's own connection, in the documented structural shape, with test controls.
	const handle = {
		prepare(sql: string) {
			const guardPragma = GUARD_PRAGMA.test(sql);
			if (controls.failNextStatement && !guardPragma && !/^\s*(ROLLBACK|COMMIT)/i.test(sql)) {
				controls.failNextStatement = false;
				throw new Error("injected statement failure");
			}
			if (!guardPragma) controls.statements.push(sql);
			const statement = raw.prepare(sql);
			controls.onPrepare?.(sql);
			return statement;
		},
		get inTransaction() {
			return raw.inTransaction;
		},
	};
	const executor = createBunSqliteExecutor(wrap(handle, raw), options);
	const membershipFence = createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async (input) => {
			if (controls.slow) await pause();
			return membershipFence(input);
		},
	});
	const policy = definePolicy({
		resources: { project: { actions: ["read", "manage"] } },
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:manage" },
				],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	let ids = 0;
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", manage: "project:manage" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		} as never),
		identity: {
			async resolvePrincipal(input: { tenantId: string; subject: { type: string; id: string } }) {
				if (controls.slow) await pause();
				return Object.freeze({
					eligible: input.tenantId === TENANT,
					subject: input.subject,
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze([]),
				});
			},
			async matchesInvitationRecipient() {
				return true;
			},
		},
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		ids: { next: () => `id_${++ids}` },
	} as never);
	// A fresh statement each time: SQLite evaluates a flag pragma such as `PRAGMA query_only` when
	// the statement is compiled, so a cached one (`raw.query()`) can answer with an old value.
	const count = (sql: string) => {
		const statement = raw.prepare(sql);
		try {
			return Number(Object.values(statement.get() as object)[0]);
		} finally {
			statement.finalize();
		}
	};
	return {
		raw,
		file,
		executor,
		controls,
		adapter,
		sharing,
		tenant: (actor = OWNER) => sharing.forTenant({ tenantId: TENANT, actor }),
		count,
		queryOnly: () => count("PRAGMA query_only"),
		dispose() {
			raw.close();
			directory.dispose();
		},
	};
}
