/**
 * What agents edit: pages with a title, inside folders. The policy, the Sharing resource, the SQLite
 * descriptor and the tables. Pages have their own policy and Rolebook tables, beside the ones of
 * `document`, in the same database file.
 */
import { definePolicy, trustedResource } from "@rolebook/core";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";

export const pagePolicy = definePolicy({
	version: "pages-1.0.0",
	resources: {
		folder: { actions: ["read"] },
		page: { parent: "folder", actions: ["read", "update", "manage"] },
	},
	roles: {
		page_owner: { scope: "page", rules: [{ effect: "allow", permission: "page:*" }] },
		page_editor: {
			scope: "page",
			rules: [
				{ effect: "allow", permission: "page:read" },
				{ effect: "allow", permission: "page:update" },
			],
		},
	},
});

/** The Sharing configuration of `page`, without its adapter. */
export const pageSharing = {
	ownershipRole: "page_owner",
	memberRoles: { editor: "page_editor" },
	actions: { read: "page:read", update: "page:update", manage: "page:manage" },
	management: { members: "page:manage", invitations: "page:manage", ownership: "page:manage" },
} as const;

/** `delegation` adds the tables that store runs. */
export const pageDescriptor = {
	resourceType: "page",
	table: "page",
	tenantColumn: "organization_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "page",
	delegation: { tablePrefix: "page_agent" },
	resourceFromRow: (row) =>
		trustedResource(
			{ type: "page", id: String(row.id) },
			[{ type: "folder", id: String(row.folder_id) }],
			{ title: row.title },
		),
} satisfies SqliteResourceDescriptor;

/** The title is the only column a managed update may write. */
export const managedPage = {
	target: {
		schema: "main" as const,
		table: "page",
		userColumns: [
			"organization_id",
			"id",
			"folder_id",
			"title",
			"version",
			"rolebook_sharing_revision",
		],
	},
	fields: [{ field: "title", column: "title", codec: "text" as const }],
};

export const JOURNAL_PREFIX = "page_write";
export const IDENTITY_VIEW = "page_identity";

/**
 * - `folder.incarnation` changes if a folder is deleted and created again under the same ID.
 * - `agent` holds the organization's agents. `key_digest` is the digest of an agent's own API key.
 * - `page_identity` answers who is eligible, inside each Rolebook transaction: Better Auth's current
 *   members, and the enabled agents. A member's facts never change while their row exists, so their
 *   revision is constant; whoever changes an agent advances its revision.
 * - `agent_job` is one task: its owner, its exact mandate, and the one run that serves it.
 * - `agent_invocation` is one tool call: the exact update it stands for, saved before it is applied.
 */
export const AGENT_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS folder (
	organization_id TEXT NOT NULL REFERENCES "organization" (id) ON DELETE RESTRICT,
	id TEXT NOT NULL,
	name TEXT NOT NULL,
	incarnation TEXT NOT NULL,
	PRIMARY KEY (organization_id, id)
);
CREATE TABLE IF NOT EXISTS page (
	organization_id TEXT NOT NULL,
	id TEXT NOT NULL,
	folder_id TEXT NOT NULL,
	title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	version TEXT NOT NULL,
	PRIMARY KEY (organization_id, id),
	FOREIGN KEY (organization_id, folder_id) REFERENCES folder (organization_id, id)
);
CREATE TABLE IF NOT EXISTS agent (
	organization_id TEXT NOT NULL REFERENCES "organization" (id) ON DELETE RESTRICT,
	id TEXT NOT NULL,
	enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
	revision INTEGER NOT NULL,
	key_digest TEXT NOT NULL UNIQUE,
	PRIMARY KEY (organization_id, id)
);
CREATE VIEW IF NOT EXISTS ${IDENTITY_VIEW} AS
	SELECT "organizationId" AS tenant_id, 'user' AS subject_type, "userId" AS id, 1 AS eligible,
		1 AS revision, '[]' AS assignments, '[]' AS groups, '{}' AS attributes, NULL AS expires_at
	FROM "member"
	UNION
	SELECT organization_id, 'agent', id, enabled, revision, '[]', '[]', '{}', NULL FROM agent;
CREATE TABLE IF NOT EXISTS agent_job (
	organization_id TEXT NOT NULL,
	id TEXT NOT NULL,
	owner_id TEXT NOT NULL,
	mandate TEXT NOT NULL,
	cancelled_at TEXT,
	run_id TEXT,
	audience TEXT,
	restore_epoch TEXT,
	credential_digest TEXT UNIQUE,
	PRIMARY KEY (organization_id, id),
	UNIQUE (organization_id, run_id)
);
CREATE TABLE IF NOT EXISTS agent_invocation (
	organization_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	tool_call_id TEXT NOT NULL,
	invocation_id TEXT NOT NULL,
	page_update TEXT NOT NULL,
	attempt_handle TEXT,
	PRIMARY KEY (organization_id, run_id, tool_call_id)
);
`;
