import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, type ResourceRef, type Subject, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type SharingClock,
	type SharingIdGenerator,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "@rolebook/sharing-testkit";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteHierarchyStore, HIERARCHY_CONTROL_PREFIX } from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";

/** The application tables every integration suite starts from. */
export const APPLICATION_SCHEMA = [
	`CREATE TABLE member (
  organization_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (organization_id, user_id)
)`,
	`CREATE TABLE project (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
] as const;

export const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const satisfies SqliteResourceDescriptor;

/**
 * A further sharing family (application table + descriptor) shaped like `project`, for hierarchy
 * tests: enrollment requires every enrolled type registered in the control profile.
 */
export function hierarchyFamily(type: string, hierarchyControl?: { readonly prefix?: string }) {
	return {
		schema: `CREATE TABLE ${type} (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
		descriptor: {
			...resource,
			resourceType: type,
			table: type,
			sharingTablePrefix: type,
			...(hierarchyControl ? { hierarchyControl } : {}),
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type, id: String(row.id) }, [], { visibility: String(row.visibility) }),
		} satisfies SqliteResourceDescriptor,
	};
}

/** A private in-memory database, reached only through the returned executor. */
export function memoryExecutor() {
	return createBunSqliteExecutor(":memory:");
}

export async function applyStatements(
	executor: ParameterizedSqliteExecutor,
	statements: readonly string[],
): Promise<void> {
	for (const statement of statements) await executor.query(statement);
}

type Bound = SqlValue | readonly SqlValue[];
const bound = (values: readonly Bound[]): SqlValue[] =>
	values.length === 1 && Array.isArray(values[0])
		? [...(values[0] as readonly SqlValue[])]
		: (values as SqlValue[]);

/**
 * Through the executor, as bun's `Database.run(sql, ...values)` would run it: without values every
 * statement of a script runs, one at a time; with values, the one statement.
 */
export async function sqlRun(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<{ readonly changes: number }> {
	const parameters = bound(values);
	if (parameters.length > 0) return { changes: (await executor.query(sql, parameters)).rowCount };
	let changes = 0;
	for (const statement of splitStatements(sql))
		changes = (await executor.query(statement)).rowCount;
	return { changes };
}

/** Every row, as bun's `query(sql).all(...values)` would return them. */
export async function sqlAll<T = SqlRow>(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<T[]> {
	return (await executor.query(sql, bound(values))).rows as T[];
}

/** The first row or null, as bun's `query(sql).get(...values)` would return it. */
export async function sqlGet<T = SqlRow>(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<T | null> {
	return ((await executor.query(sql, bound(values))).rows[0] as T | undefined) ?? null;
}

/**
 * Every statement of a script, one at a time: a prepared statement runs only the first statement
 * of its SQL, so the executor never runs a script whole. A chunk ending in `;` that is not yet a
 * complete statement (a trigger body) is joined with the next one.
 */
export async function sqlExec(
	executor: ParameterizedSqliteExecutor,
	script: string,
): Promise<void> {
	for (const statement of splitStatements(script)) await executor.query(statement);
}

/**
 * Splits a script at the semicolons that end a statement, lexically, as `sqlite3_complete()`
 * reads it: semicolons inside quotes, identifiers in brackets or comments do not end one, and in
 * `CREATE [TEMP] TRIGGER` only a semicolon after `END` does.
 */
export function splitStatements(script: string): string[] {
	const statements: string[] = [];
	let start = 0;
	let words: string[] = [];
	let i = 0;
	const push = (end: number) => {
		const statement = script.slice(start, end).trim();
		if (statement !== "") statements.push(statement);
		start = end + 1;
		words = [];
	};
	const trigger = () => {
		const [first, second, third] = words;
		return (
			first === "CREATE" &&
			(second === "TRIGGER" ||
				((second === "TEMP" || second === "TEMPORARY") && third === "TRIGGER"))
		);
	};
	while (i < script.length) {
		const c = script[i] as string;
		if (c === "'" || c === '"' || c === "`") {
			const close = script.indexOf(c, i + 1);
			i = close < 0 ? script.length : close + 1;
			// A doubled quote continues the same literal; the loop sees it as a new one.
			words.push("");
		} else if (c === "[") {
			const close = script.indexOf("]", i + 1);
			i = close < 0 ? script.length : close + 1;
			words.push("");
		} else if (c === "-" && script[i + 1] === "-") {
			const close = script.indexOf("\n", i);
			i = close < 0 ? script.length : close + 1;
		} else if (c === "/" && script[i + 1] === "*") {
			const close = script.indexOf("*/", i + 2);
			i = close < 0 ? script.length : close + 2;
		} else if (c === ";") {
			if (!trigger() || words.at(-1) === "END") push(i);
			else words.push(";");
			i += 1;
		} else if (/[A-Za-z_]/.test(c)) {
			let j = i;
			while (j < script.length && /[A-Za-z0-9_$]/.test(script[j] as string)) j += 1;
			words.push(script.slice(i, j).toUpperCase());
			i = j;
		} else {
			if (!/\s/.test(c)) words.push(c);
			i += 1;
		}
	}
	push(script.length);
	return statements;
}

/**
 * A disposable directory for file databases, under its canonical path. The temporary directory
 * may be reached through a symbolic link (on macOS `/var` is a link to `/private/var`), and paths
 * the system reports, such as a resolved module URL, are the real ones; building every test path
 * from the real directory keeps the two comparable.
 */
export function temporaryDirectory(): { readonly path: string; dispose(): void } {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "rolebook-sqlite-")));
	return {
		path,
		dispose: () => rmSync(path, { recursive: true, force: true }),
	};
}

export class ContractClock implements SharingClock {
	private value = new Date("2025-01-01T00:00:00.000Z");

	now(): Date {
		return new Date(this.value);
	}

	set(value: Date): void {
		this.value = new Date(value);
	}
}

class ContractIds implements SharingIdGenerator {
	private sequence = 0;

	next(): string {
		this.sequence += 1;
		return `sqlite_contract_${this.sequence}`;
	}
}

export const { primary: contractTenant } = sharingAdapterContractTenants;
export const contractSubjects = Object.values(sharingAdapterContractSubjects);

class ContractIdentity implements TenantIdentityAdapter {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		const known = contractSubjects.find(
			(subject) => subject.type === input.subject.type && subject.id === input.subject.id,
		);
		return Object.freeze({
			eligible:
				input.tenantId === contractTenant &&
				known !== undefined &&
				known.id !== sharingAdapterContractSubjects.outsider.id,
			subject: (known ?? input.subject) as Subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	}

	/**
	 * Bracketed strict-page evidence. This identity is static (its answer for a subject never
	 * changes for the life of the process), so one epoch and one revision honestly cover every
	 * answer it gives: it has nothing to restore and no change to report.
	 */
	async resolvePagePrincipal(input: { readonly tenantId: string; readonly subject: ResourceRef }) {
		return {
			principal: await this.resolvePrincipal(input),
			expiryDependencies: [],
			epoch: "sqlite-contract-static-identity",
			revision: "1",
		};
	}

	async matchesInvitationRecipient(
		input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
	): Promise<boolean> {
		return input.recipient.type === "subject"
			? input.recipient.subject.type === input.principal.subject.type &&
					input.recipient.subject.id === input.principal.subject.id
			: input.principal.subject.attributes?.email === input.recipient.email;
	}
}

export function contractSharing(adapter: SharingAdapter, clock: SharingClock) {
	const policy = definePolicy({
		resources: {
			project: {
				actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
			},
		},
		roles: {
			project_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:manage_members" },
					{ effect: "allow", permission: "project:manage_invitations" },
					{ effect: "allow", permission: "project:transfer_ownership" },
				],
			},
			project_editor: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	return createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						manage_members: "project:manage_members",
						manage_invitations: "project:manage_invitations",
						transfer_ownership: "project:transfer_ownership",
					},
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter,
				},
			},
		}),
		identity: new ContractIdentity(),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		),
		clock,
		ids: new ContractIds(),
	});
}

export interface Deferred {
	readonly promise: Promise<void>;
	resolve(): void;
}

export function deferred(): Deferred {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/**
 * The owning SQLite hierarchy store over a v3-migrated policy store (`rolebook` in main) whose
 * catalog registers every family of the profile; registration is idempotent and refuses once any
 * cataloged profile has admitted a tenant, exactly as in production.
 */
export async function registeredHierarchyStore(options: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tablePrefix?: string;
}) {
	await applyPolicyStoreMigrations(options.executor);
	await applyPolicyCatalogRegistration(options.executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [options.tablePrefix ?? HIERARCHY_CONTROL_PREFIX],
	});
	return createSqliteHierarchyStore({ ...options, policyStore: { tablePrefix: "rolebook" } });
}
