import type { ApplyMutationRequest } from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingAdapterContractMembership,
	sharingAdapterContractSubjects,
} from "@rolebook/sharing-testkit";
import { unfencedPages } from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type ImmediateSqliteTransaction,
	type ParameterizedSqliteExecutor,
	withImmediateTransaction,
} from "../src/index.js";
import {
	APPLICATION_SCHEMA,
	ContractClock,
	contractSharing,
	contractSubjects,
	contractTenant,
	resource,
} from "./support.js";

/**
 * The reusable sharing adapter contract fixture, on whatever executor `open` returns for a fresh
 * empty database. contract.integration.test.ts runs it on bun:sqlite; the worker executor's
 * compatibility suite runs it on worker threads.
 */
export function sqliteAdapterContractFactory(
	open: () => Promise<ParameterizedSqliteExecutor>,
	options: {
		/**
		 * TEST-ONLY: list through the `unfencedPages` stub (no snapshot). Only for executors that
		 * cannot offer strict pages at all (an in-memory bun:sqlite database is
		 * `capability_missing`), so the adapter's own reads and the canonical scan stay exercised
		 * there. Never strict-page evidence: the same contract runs strictly on the worker executor.
		 */
		readonly unfencedListing?: boolean;
	} = {},
): SharingAdapterContractFactory {
	return {
		async create() {
			const executor = await open();
			for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
			await applyResourceSharingMigrations(executor, resource);
			for (const subjectId of new Set(
				contractSubjects
					.filter((subject) => subject.id !== sharingAdapterContractSubjects.outsider.id)
					.map((subject) => subject.id),
			)) {
				await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
					contractTenant,
					subjectId,
				]);
			}
			const clock = new ContractClock();
			// The contract flips this to prove that only a literal `true` passes a fence.
			let nonBooleanFences = false;
			let nonBooleanFactRevalidation = false;
			const membershipFence = createSqliteMembershipEligibilityFence({
				table: "member",
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const strict = createSqliteSharingAdapter({
				clock,
				executor,
				resource,
				lockEligibleSubjects: async (input) =>
					nonBooleanFences ? ("false" as unknown as boolean) : membershipFence(input),
				// Strict listing pages read the same authority as evidence: membership rows depend on
				// no time. The evidence states the fence's fail-closed answer (only a literal true
				// passes), so the non-boolean toggle reaches listings as an ineligible actor too.
				readEligibleSubjects: async (input) => ({
					eligible: nonBooleanFences ? false : (await membershipFence(input)) === true,
					expiryDependencies: [],
				}),
				// Facts stay unverifiable in this fixture (false), as before the toggle existed.
				revalidateAuthorizationFacts: async () =>
					nonBooleanFences || nonBooleanFactRevalidation ? ("false" as unknown as boolean) : false,
				lockInvitationRecipient: async ({ verification }) => {
					const recipient = verification.recipient;
					return recipient.type === "subject"
						? recipient.subject.type === verification.subject.type &&
								recipient.subject.id === verification.subject.id
						: contractSubjects.some(
								(subject) =>
									subject.type === verification.subject.type &&
									subject.id === verification.subject.id &&
									subject.attributes?.email === recipient.email,
							);
				},
			});
			const adapter = options.unfencedListing ? unfencedPages(strict) : strict;
			const seedInTenant = async (tenantId: string, id: string) => {
				// Initialization fences the owner in its tenant; the second tenant's principals stay
				// ineligible outside this call, so the eligibility row lives only while it runs.
				const ownerId = sharingAdapterContractSubjects.owner.id;
				const eligible = await executor.query(
					"INSERT OR IGNORE INTO member (organization_id, user_id) VALUES (?, ?)",
					[tenantId, ownerId],
				);
				try {
					await withImmediateTransaction(executor, async (transaction) => {
						await transaction.query(
							"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
							[tenantId, id, "v1", "private"],
						);
						const initialized = await adapter.initializeResourceInTransaction(transaction, {
							tenantId,
							resourceId: id,
							owner: sharingAdapterContractSubjects.owner,
							actor: sharingAdapterContractSubjects.owner,
							occurredAt: clock.now(),
						});
						if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
					});
				} finally {
					if (eligible.rowCount === 1)
						await executor.query("DELETE FROM member WHERE organization_id = ? AND user_id = ?", [
							tenantId,
							ownerId,
						]);
				}
			};
			return {
				adapter,
				sharing: contractSharing(adapter, clock),
				async readAudits() {
					const events = await executor.query<{
						readonly action: ApplyMutationRequest["audit"]["action"];
						readonly invitation_id: string | null;
						readonly idempotency_key: string;
					}>("SELECT action, invitation_id, idempotency_key FROM project_rolebook_audit");
					return events.rows
						.filter((event) => event.action !== "resource.initialized")
						.map((event) => ({
							action: event.action,
							...(event.invitation_id ? { invitationId: event.invitation_id } : {}),
							idempotencyKey: event.idempotency_key,
						}));
				},
				now: () => clock.now(),
				setNow: (value: Date) => clock.set(value),
				useNonBooleanFences() {
					nonBooleanFences = true;
				},
				useNonBooleanFactRevalidation() {
					nonBooleanFactRevalidation = true;
				},
				async deleteApplicationResource(resourceId: string, transaction: unknown) {
					await (transaction as ImmediateSqliteTransaction).query(
						"DELETE FROM project WHERE workspace_id = ? AND id = ?",
						[contractTenant, resourceId],
					);
				},
				async moveApplicationResource(input) {
					const transaction = input.transaction as ImmediateSqliteTransaction;
					const moved = await transaction.query(
						"UPDATE project SET workspace_id = ?, version = ? WHERE workspace_id = ? AND id = ? RETURNING 1",
						[input.toTenantId, input.resultingResourceVersion, contractTenant, input.resourceId],
					);
					return moved.rows.length === 1 ? "applied" : "conflict";
				},
				async grantTenantEligibility(tenantId, subject) {
					await executor.query(
						"INSERT OR IGNORE INTO member (organization_id, user_id) VALUES (?, ?)",
						[tenantId, subject.id],
					);
				},
				async storeSnapshot() {
					const tables = await executor.query<{ readonly name: string }>(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
					);
					const dump: unknown[] = [];
					for (const { name } of tables.rows) {
						const rows = await executor.query(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
						dump.push([
							name,
							rows.rows
								.map((row) =>
									JSON.stringify(row, (_key, value) =>
										typeof value === "bigint" ? `${value}n` : value,
									),
								)
								.sort(),
						]);
					}
					return JSON.stringify(dump);
				},
				async revokeTenantEligibility(subject) {
					// The authoritative row the adapter's in-transaction fence reads.
					await executor.query("DELETE FROM member WHERE organization_id = ? AND user_id = ?", [
						contractTenant,
						subject.id,
					]);
				},
				seedInTenant,
				async seed(
					id = "project_1",
					memberships: readonly SharingAdapterContractMembership[] = [],
				) {
					await seedInTenant(contractTenant, id);
					for (const membership of memberships) {
						await executor.query(
							`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							[
								contractTenant,
								id,
								membership.subject.type,
								membership.subject.id,
								membership.role,
								clock.now().getTime(),
								sharingAdapterContractSubjects.owner.type,
								sharingAdapterContractSubjects.owner.id,
								// Epoch milliseconds, as the adapter stores every timestamp.
								membership.expiresAt?.getTime() ?? null,
							],
						);
					}
				},
			};
		},
	};
}
