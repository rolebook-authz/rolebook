/** The refusal under an older Sharing. Run by `refusalWithOlderSharing()`, which reads the output. */
import { trustedResource } from "@rolebook/core";
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import { createPostgresSharingAdapter } from "../src/index.js";

const query = async () => ({ rows: [{ encoding: "SQL_ASCII", stored: null }], rowCount: 1 });
const adapter = createPostgresSharingAdapter({
	executor: { query, transaction: query } as never,
	resource: {
		resourceType: "project",
		table: "project",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
	},
	lockEligibleSubjects: async () => true,
});
const reader = sharingRuntime.sharingAuditReader(adapter);
if (!reader) throw new Error("The adapter registered no reader");
const caught: unknown = await reader
	.read({
		tenantId: "tenant_a",
		resourceType: "project",
		range: { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" },
		order: "asc",
		limit: 1,
	})
	.catch((error: unknown) => error);
const { name, message } = caught as Error;
const mark = typeof (sharingRuntime as Partial<typeof sharingRuntime>).unsupportedAuditStore;
const marked = sharingRuntime.isUnsupportedAuditStore(caught);
console.log(JSON.stringify({ mark, name, message, marked }));
