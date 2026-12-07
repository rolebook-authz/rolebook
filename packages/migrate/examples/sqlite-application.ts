import type { Database } from "bun:sqlite";
import {
	createAuthorizer,
	prepareAssignments,
	type RoleAssignment,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import {
	diffImportPlans,
	type ImportPlan,
	planRoleTableImport,
	rollbackOfImportPlan,
} from "@rolebook/migrate";

/** Application code, not an importer export or a published package file. */
export type MigrationSource = Parameters<typeof planRoleTableImport>[0];

interface Head {
	revision: number;
	policy_json: string;
	active_import: string | null;
}

export interface AssignmentRow {
	record_id: string;
	import_id: string | null;
	body: string;
}

export class MigrationConflict extends Error {
	constructor(readonly code: "STALE" | "CONFLICT" | "SOURCE_CHANGED" | "SHARED_POLICY") {
		super(code);
	}
}

/**
 * One tenant's application-owned policy and flat assignment store. Every writer must participate
 * in the head revision protocol. The caller authenticates/authorizes the operator and owns the
 * database connection. This is not the Sharing schema, nor a public HTTP handler.
 */
export function createMigrationApplication(
	db: Database,
	tenantId: string,
	initialPolicy: RolebookPolicy,
) {
	if (!tenantId || tenantId.length > 128) throw new TypeError("Invalid tenant");
	createAuthorizer(initialPolicy);
	db.exec(`
CREATE TABLE IF NOT EXISTS migration_policy (
 tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
 policy_json TEXT NOT NULL, active_import TEXT
);
CREATE TABLE IF NOT EXISTS migration_assignment (
 tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, import_id TEXT, body TEXT NOT NULL,
 PRIMARY KEY (tenant_id, record_id)
);
CREATE TABLE IF NOT EXISTS migration_receipt (
 tenant_id TEXT PRIMARY KEY, import_id TEXT NOT NULL, plan_json TEXT NOT NULL
);`);
	db.query("INSERT OR IGNORE INTO migration_policy VALUES (?, 0, ?, NULL)").run(
		tenantId,
		JSON.stringify(initialPolicy),
	);

	function head(): Head {
		return db
			.query<Head, [string]>("SELECT * FROM migration_policy WHERE tenant_id = ?")
			.get(tenantId) as Head;
	}
	function assignments(): AssignmentRow[] {
		return db
			.query<AssignmentRow, [string]>(
				"SELECT record_id, import_id, body FROM migration_assignment WHERE tenant_id = ? ORDER BY record_id",
			)
			.all(tenantId);
	}
	function receipt(): ImportPlan | undefined {
		const row = db
			.query<{ import_id: string; plan_json: string }, [string]>(
				"SELECT import_id, plan_json FROM migration_receipt WHERE tenant_id = ?",
			)
			.get(tenantId);
		if (!row) return undefined;
		const plan = JSON.parse(row.plan_json) as ImportPlan;
		if (row.import_id !== plan.importId) throw new MigrationConflict("CONFLICT");
		return plan;
	}
	function requireRevision(expected: number, current = head()): Head {
		if (!Number.isSafeInteger(expected) || expected < 0) throw new TypeError("Invalid revision");
		if (current.revision !== expected) throw new MigrationConflict("STALE");
		if (expected >= Number.MAX_SAFE_INTEGER) throw new RangeError("Revision exhausted");
		return current;
	}
	function verifyReceipt(current: Head, applied: ImportPlan | undefined): void {
		if (!applied) {
			if (current.active_import !== null) throw new MigrationConflict("CONFLICT");
			return;
		}
		// Public validation checks the stored policy digest and each content-addressed record ID.
		diffImportPlans(applied, applied);
		if (
			current.active_import !== applied.importId ||
			current.policy_json !== JSON.stringify(applied.policy)
		)
			throw new MigrationConflict("CONFLICT");
		const owned = assignments().filter((row) => row.import_id === applied.importId);
		if (
			owned.length !== applied.assignments.length ||
			owned.some((row, index) => {
				const expected = applied.assignments[index];
				return (
					row.record_id !== expected?.recordId || row.body !== JSON.stringify(expected.assignment)
				);
			})
		)
			throw new MigrationConflict("CONFLICT");
	}

	return {
		// Call inside the same transaction that reads or updates the protected business row.
		checkDocument(
			userId: string,
			documentId: string,
			...permission: [action: "read"] | [action: "write", expectedRevision: number]
		) {
			if (!db.inTransaction) throw new Error("Document check requires a transaction");
			const [action, expectedRevision] = permission;
			const current = head();
			verifyReceipt(current, receipt());
			const subject = { type: "user", id: userId };
			const rows = assignments().map((row) => JSON.parse(row.body) as RoleAssignment);
			const decision = createAuthorizer(JSON.parse(current.policy_json)).check({
				subject,
				assignments: rows.filter(
					(row) => row.subject.type === subject.type && row.subject.id === userId,
				),
				permission: `document:${action}`,
				resource: trustedResource({ type: "document", id: documentId }),
			});
			if (decision.allowed && action === "write") requireRevision(expectedRevision, current);
			return decision;
		},
		inspect() {
			return { ...head(), assignments: assignments(), receipt: receipt() };
		},
		apply(source: MigrationSource, reviewed: ImportPlan, expectedRevision: number) {
			// A plan is tied to the exact reviewed source; never accept a hand-edited plan as authority.
			const planned = planRoleTableImport(source);
			if (!planned.ok || JSON.stringify(planned.plan) !== JSON.stringify(reviewed))
				throw new MigrationConflict("SOURCE_CHANGED");
			const next = planned.plan;
			return db
				.transaction(() => {
					const current = requireRevision(expectedRevision);
					const applied = receipt();
					verifyReceipt(current, applied);
					if (applied && applied.importId !== next.importId)
						throw new MigrationConflict("CONFLICT");
					const rows = assignments();
					if (!applied && rows.some((row) => row.import_id === next.importId))
						throw new MigrationConflict("CONFLICT");
					// Replacing a shared policy can invalidate unrelated assignments even if their rows
					// survive. This deliberately small recipe refuses that composition problem.
					if (
						current.policy_json !== JSON.stringify(next.policy) &&
						rows.some((row) => row.import_id !== next.importId)
					)
						throw new MigrationConflict("SHARED_POLICY");
					const diff = diffImportPlans(applied, next);
					const perSubject = new Map<string, RoleAssignment[]>();
					const combined = [
						...rows
							.filter((row) => row.import_id !== next.importId)
							.map((row) => JSON.parse(row.body) as RoleAssignment),
						...next.assignments.map((record) => record.assignment),
					];
					for (const assignment of combined) {
						if (!prepareAssignments([assignment]) || assignment.scope.appliesTo !== "self")
							throw new MigrationConflict("CONFLICT");
						const role = Object.hasOwn(next.policy.roles, assignment.role)
							? next.policy.roles[assignment.role]
							: undefined;
						if (!role || role.scope !== assignment.scope.resource.type)
							throw new MigrationConflict("CONFLICT");
						const key = JSON.stringify([assignment.subject.type, assignment.subject.id]);
						const group = perSubject.get(key) ?? [];
						group.push(assignment);
						perSubject.set(key, group);
					}
					if ([...perSubject.values()].some((group) => !prepareAssignments(group)))
						throw new MigrationConflict("CONFLICT");
					if (applied && JSON.stringify(applied) === JSON.stringify(next))
						return { status: "already_applied" as const, revision: current.revision };
					const occupied = new Map(rows.map((row) => [row.record_id, row]));
					if (diff.create.some((record) => occupied.has(record.recordId)))
						throw new MigrationConflict("CONFLICT");
					db.query(
						"UPDATE migration_policy SET policy_json = ?, active_import = ?, revision = revision + 1 WHERE tenant_id = ?",
					).run(JSON.stringify(next.policy), next.importId, tenantId);
					for (const record of diff.remove)
						db.query(
							"DELETE FROM migration_assignment WHERE tenant_id = ? AND record_id = ? AND import_id = ?",
						).run(tenantId, record.recordId, next.importId);
					for (const record of diff.create)
						db.query("INSERT INTO migration_assignment VALUES (?, ?, ?, ?)").run(
							tenantId,
							record.recordId,
							next.importId,
							JSON.stringify(record.assignment),
						);
					db.query(
						"INSERT INTO migration_receipt VALUES (?, ?, ?) ON CONFLICT (tenant_id) DO UPDATE SET import_id = excluded.import_id, plan_json = excluded.plan_json",
					).run(tenantId, next.importId, JSON.stringify(next));
					return { status: "applied" as const, revision: current.revision + 1 };
				})
				.immediate();
		},
		rollbackAssignments(expectedRevision: number) {
			return db
				.transaction(() => {
					const current = requireRevision(expectedRevision);
					const applied = receipt();
					verifyReceipt(current, applied);
					if (!applied) return { status: "nothing_to_remove" as const, revision: current.revision };
					for (const record of rollbackOfImportPlan(applied).remove)
						db.query(
							"DELETE FROM migration_assignment WHERE tenant_id = ? AND record_id = ? AND import_id = ?",
						).run(tenantId, record.recordId, applied.importId);
					db.query("DELETE FROM migration_receipt WHERE tenant_id = ?").run(tenantId);
					// Deliberately retain the imported policy: assignment rollback is not policy restoration.
					db.query(
						"UPDATE migration_policy SET active_import = NULL, revision = revision + 1 WHERE tenant_id = ?",
					).run(tenantId);
					return { status: "removed" as const, revision: current.revision + 1 };
				})
				.immediate();
		},
	};
}
