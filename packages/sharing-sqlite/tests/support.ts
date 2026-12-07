import { Database } from "bun:sqlite";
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

export function memoryDatabase(): Database {
	return new Database(":memory:");
}

export function applyStatements(database: Database, statements: readonly string[]): void {
	for (const statement of statements) database.run(statement);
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

export function bunExecutor(database: Database) {
	return createBunSqliteExecutor(database);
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
