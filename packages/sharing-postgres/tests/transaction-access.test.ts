import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { readAccessInTransaction } from "../src/reads.js";
import { descriptorBinding } from "../src/schema.js";
import type { ParameterizedSqlExecutor, SqlRow, SqlValue } from "../src/sql.js";
import { createAdapterContext } from "../src/statements.js";

test("transaction-local resource loader uses only its supplied executor and captured time", async () => {
	const outside: ParameterizedSqlExecutor = {
		async query() {
			throw new Error("outside transaction");
		},
		async transaction() {
			throw new Error("nested transaction");
		},
	};
	const statements: { sql: string; values: readonly SqlValue[] }[] = [];
	const resource = {
		resourceType: "document",
		table: "document",
		hierarchyControl: { schema: "app" },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingRevisionColumn: "sharing_revision",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }),
	};
	const profileId = JSON.stringify(["app", "rolebook_control"]);
	const responses: SqlRow[][] = [
		// R6: the immutable profile-binding validation, the codec header (unbound flat profile),
		// then the flat-read enrollment probe. An unprojected read then proves graph absence in
		// this same snapshot (`to_regclass` null) before the resource row.
		[{ registered: true, matches: true }],
		[{ profile_id: profileId, state: "unbound", codec: null, version: 1 }],
		[{ enrolled: false }],
		[{ relation: null }],
		[{ id: "document-a", version: "2", sharing_revision: "3" }],
		[
			{
				subject_type: "user",
				subject_id: "owner",
				created_at: new Date(),
				created_by_type: "user",
				created_by_id: "owner",
				incarnation_id: "incarnation-a",
			},
		],
		[],
	];
	const transaction: ParameterizedSqlExecutor = {
		async query<T extends SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			statements.push({ sql, values });
			const rows = responses.shift() ?? [];
			return { rows: rows as T[], rowCount: rows.length };
		},
		async transaction() {
			throw new Error("nested transaction");
		},
	};
	const context = createAdapterContext({
		executor: outside,
		clock: {
			now() {
				throw new Error("must use captured database time");
			},
		},
		lockEligibleSubjects: async () => {
			throw new Error("Rows-only helper must not acquire identity locks");
		},
		resource,
	});
	const snapshot = await readAccessInTransaction(
		context,
		transaction,
		{
			tenantId: "scope-a",
			resourceId: "document-a",
			requiredEligibleSubjects: [],
		},
		"2026-11-08T00:00:00.000Z",
	);
	// Canonical resource decoding, versions and incarnation are preserved.
	expect(snapshot).toMatchObject({
		resourceVersion: "2",
		sharingRevision: "3",
		incarnationId: "incarnation-a",
	});
	expect(statements).toHaveLength(7);
	expect(statements[0]?.sql).toContain('"app"."rolebook_control_descriptor_profile"');
	expect(statements[0]?.values).toEqual([
		"document",
		'"document"',
		'"document_rolebook_owner"',
		profileId,
		"document",
		descriptorBinding(resource),
		// Every other Sharing relation the adapter names must resolve into the registered schema.
		JSON.stringify([
			'"document_rolebook_member"',
			'"document_rolebook_invitation"',
			'"document_rolebook_idempotency"',
			'"document_rolebook_audit"',
			'"document_rolebook_lifecycle"',
			'"document_rolebook_revision_floor"',
			'"rolebook_sharing_descriptor_binding"',
		]),
	]);
	// Codec v3: the permanent header is read with the binding check, before B.
	expect(statements[1]?.sql).toContain('"app"."rolebook_control_tenant_key_codec"');
	expect(statements[2]?.sql).toContain("AS enrolled");
	// Graph absence is the next statement of this supplied snapshot, before the resource row.
	expect(statements[3]?.sql).toBe("SELECT to_regclass($1) AS relation");
	expect(statements[3]?.values).toEqual(["app.rolebook_control_group_graph"]);
	expect(statements[4]?.sql).toContain('FROM "document"');
	expect(statements[4]?.values).toEqual(["scope-a", "document-a"]);
	expect(statements[6]?.values.at(-1)).toBe("2026-11-08T00:00:00.000Z");
	await expect(
		readAccessInTransaction(
			context,
			transaction,
			{ tenantId: "scope-a", resourceId: "document-a", requiredEligibleSubjects: [] },
			"invalid",
		),
	).rejects.toThrow("captured authorization time");
});
