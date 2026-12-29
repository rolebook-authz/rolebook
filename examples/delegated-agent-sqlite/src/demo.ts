import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import {
	createApprovals,
	createGuardrails,
	GUARDRAILS_FORMAT,
	GuardrailsError,
} from "@rolebook/guardrails";
import {
	createDelegationFactRegistry,
	createDelegationGrantModel,
	createDelegationGrantService,
	createHmacInvitationTokens,
	createVersionedSharing,
	DelegatedWriteError,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteSharingAdapter,
	sharingTables,
	withImmediateRetry,
	type ImmediateSqliteTransaction,
	type SqliteResourceDescriptor,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import {
	applySqliteApprovalStoreMigrations,
	createSqliteApprovalStore,
} from "@rolebook/sharing-sqlite/guardrails";
import { createDemoClock, openWithClock } from "./clock.js";

export interface DelegatedAgentDemoResult {
	readonly grantId: string;
	readonly allowedEditStatus: string;
	readonly afterAllowedEditTitle: string;
	readonly afterAllowedEditVersion: string;
	readonly outOfScopeRefusedCode: string;
	readonly escalationRefusedReason: string;
	readonly grantStatusAfterLiveRoleLoss: string;
	readonly afterLiveRoleLossRefusedCode: string;
	readonly recoveredAfterLiveRoleLossStatus: string;
	readonly revokedGrantCount: number;
	readonly afterGrantRevocationRefusedCode: string;
	readonly replayStatus: string;
	readonly recoveredStatus: string;
	readonly finalRoadmapTitle: string;
	readonly finalRoadmapVersion: string;
	readonly finalSecretsTitle: string;
	readonly finalSecretsVersion: string;
	readonly editBeforeExpiryStatus: string;
	readonly afterExpiryRefusedCode: string;
	readonly grantStatusAfterExpiry: string;
	/** `doc_notes` as stored after the refused edit in step 8. */
	readonly notesAfterExpiry: StoredDocument | undefined;
	readonly beforeApprovalCode: string;
	readonly selfApprovalRefusedCode: string;
	/** `doc_notes` as stored after the refused deletion in step 9. */
	readonly notesBeforeApproval: StoredDocument | undefined;
	readonly afterApprovalCode: string;
	readonly approvedDeleteStatus: string;
	/** `undefined` once the approved deletion has committed. */
	readonly finalNotes: StoredDocument | undefined;
}

export interface StoredDocument {
	readonly title: string;
	readonly version: string;
}

const TENANT_ID = "acme";
const AUDIENCE = "docs-writer";
const OWNER: ResourceRef = { type: "user", id: "owner" };
const ALICE: ResourceRef = { type: "user", id: "alice" };
const AGENT: ResourceRef = { type: "service", id: "agent_editor" };
const SUB_AGENT: ResourceRef = { type: "service", id: "agent_helper" };
const DOC_ROADMAP = { type: "document", id: "doc_roadmap" } as const;
const DOC_SECRETS = { type: "document", id: "doc_secrets" } as const;
const DOC_NOTES = { type: "document", id: "doc_notes" } as const;
const REVIEWER: ResourceRef = { type: "user", id: "reviewer" };
const MINUTE_MS = 60_000;

const policy = definePolicy({
	version: "delegated-agent-demo-v1",
	resources: {
		document: { actions: ["read", "update", "delete"] },
	},
	roles: {
		owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		editor: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update", fields: ["title"] },
			],
		},
	},
});

/** Deleting a document needs a second person, whatever the agent was granted. */
const guardrails = createGuardrails({
	format: GUARDRAILS_FORMAT,
	policies: [
		{
			id: "review-deletions",
			name: "The reviewer approves every deletion",
			status: "enforced",
			when: [{ field: "permission", operator: "isAnyOf", values: ["document:delete"] }],
			effect: {
				type: "requireApproval",
				approvers: [REVIEWER],
				requestTtlSeconds: 600,
				grantTtlSeconds: 300,
			},
		},
	],
});

/**
 * Runs a deterministic 10-step delegated AI agent demo on a throwaway SQLite file.
 * No LLM key, network call, or external auth service is required.
 */
export async function runDelegatedAgentDemo(options?: {
	readonly silent?: boolean;
	/** Receives each line instead of the console. */
	readonly print?: (line: string) => void;
}): Promise<DelegatedAgentDemoResult> {
	const log = (line: string) => {
		if (!options?.silent) (options?.print ?? console.log)(line);
	};

	const directory = mkdtempSync(join(tmpdir(), "rolebook-delegated-agent-"));
	try {
		const dbPath = join(directory, "demo.db");
		const clock = createDemoClock();
		const executor = createBunSqliteExecutor(() => openWithClock(new Database(dbPath), clock));
		try {
			await executor.query("PRAGMA journal_mode = WAL");
			await executor.query("PRAGMA foreign_keys = ON");
			await executor.query("PRAGMA synchronous = FULL");
			await executor.query("PRAGMA busy_timeout = 0");

			await executor.query(
				`CREATE TABLE main.document (
				tenant_id TEXT NOT NULL,
				id TEXT NOT NULL,
				version TEXT NOT NULL,
				title TEXT NOT NULL,
				PRIMARY KEY (tenant_id, id)
			)`,
			);
			await executor.query(
				`CREATE TABLE identity_projection (
				tenant_id TEXT NOT NULL,
				subject_type TEXT NOT NULL,
				id TEXT NOT NULL,
				eligible INTEGER NOT NULL,
				revision INTEGER NOT NULL,
				assignments TEXT NOT NULL,
				groups TEXT NOT NULL,
				attributes TEXT NOT NULL,
				expires_at INTEGER,
				PRIMARY KEY (tenant_id, subject_type, id)
			)`,
			);
			await executor.query(
				`INSERT INTO identity_projection VALUES
				('acme', 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL),
				('acme', 'user', 'alice', 1, 1, '[]', '[]', '{}', NULL),
				('acme', 'service', 'agent_editor', 1, 1, '[]', '[]', '{}', NULL),
				('acme', 'service', 'agent_helper', 1, 1, '[]', '[]', '{}', NULL)`,
			);

			const descriptor: SqliteResourceDescriptor = {
				resourceType: "document",
				table: "document",
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
				delegation: { tablePrefix: "dg" },
				resourceFromRow: (row) =>
					trustedResource({ type: "document", id: String(row.id) }, [], {
						title: row.title,
					}),
			};

			await applyResourceSharingMigrations(executor, descriptor);
			await applyPolicyStoreMigrations(executor);
			await applyProtectedWriteMigrations(executor, { tablePrefix: "agent_demo" });
			await applySqliteApprovalStoreMigrations(executor);

			const sharingClock = { now: () => new Date(clock.now()) };
			const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createSqlitePolicyFence(),
				clock: sharingClock,
				lockEligibleSubjects: (input) => projection.lockEligibleSubjects(input),
				revalidateAuthorizationFacts: (input) => projection.revalidateAuthorizationFacts(input),
			});
			const tables = sharingTables(descriptor);
			const policyStore = createSqlitePolicyStore({ executor });

			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						document: {
							adapter,
							ownershipRole: "owner",
							memberRoles: { editor: "editor" },
							actions: {
								read: "document:read",
								update: "document:update",
								delete: "document:delete",
							},
							management: {
								members: "document:update",
								invitations: "document:update",
								ownership: "document:delete",
							},
						},
					},
				}),
				policyStore,
				clock: sharingClock,
				identity: {
					resolvePrincipal: async ({ tenantId, subject }) =>
						(
							await projection.identity.resolvePrincipalInTransaction({
								executor,
								tenantId,
								subject,
							})
						).principal,
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			});

			const service = createDelegationGrantService({
				model: createDelegationGrantModel({
					delegableOperations: [
						{ profile: "managed.update", permission: "document:update" },
						{ profile: "managed.delete", permission: "document:delete" },
					],
				}),
				registry: createDelegationFactRegistry({ version: "demo-facts-v1", entries: [] }),
				receivingAudience: AUDIENCE,
			});

			const resolveAnchor = async (
				tx: ImmediateSqliteTransaction,
				tenantId: string,
				ref: ResourceRef,
			) => {
				if (ref.type !== "document") return undefined;
				const row = (
					await tx.query(
						`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id = ? AND resource_id = ?`,
						[tenantId, ref.id],
					)
				).rows[0];
				return typeof row?.incarnation_id === "string"
					? { incarnationId: row.incarnation_id }
					: undefined;
			};

			// In production, back this with your deployment's restore-epoch authority so restoring a
			// backup invalidates handles issued before the restore.
			const restoreEpochAuthority: RestoreEpochAuthority = {
				async admitLease({ authority }) {
					return {
						authority,
						epochSequence: "1",
						generation: "1",
						restoreEpoch: "demo-epoch-1",
						observedAtMs: 0,
						expiresAtMs: 253402300799999,
					};
				},
			};

			const writerAuthority = createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "demo-env",
				authorityEpoch: "demo-epoch-1",
				journalPrefix: "agent_demo",
				delegatedAttempts: {
					source: restoreEpochAuthority,
					key: generateListingCursorKey(),
					application: "delegated-agent-demo",
					authoritySet: "docs",
					now: clock.now,
				},
				delegatedWriteAuthority: {
					service,
					resolveAnchor,
					async loadDurableContext() {
						return {};
					},
				},
				managed: {
					target: {
						schema: "main",
						table: "document",
						userColumns: ["tenant_id", "id", "version", "title", "rolebook_sharing_revision"],
					},
					fields: [{ field: "title", column: "title", codec: "text" as const }],
				},
			});

			// Seed three documents owned by `owner`; grant Alice the `editor` role on each.
			await executor.query(
				`INSERT INTO main.document (tenant_id, id, version, title) VALUES
				('acme', 'doc_roadmap', '1', 'Q4 Roadmap (draft)'),
				('acme', 'doc_secrets', '1', 'Board Compensation'),
				('acme', 'doc_notes', '1', 'Meeting Notes')`,
			);
			for (const docId of [DOC_ROADMAP.id, DOC_SECRETS.id, DOC_NOTES.id]) {
				await adapter.initializeResource({
					tenantId: TENANT_ID,
					resourceId: docId,
					actor: OWNER,
					owner: OWNER,
					occurredAt: new Date(),
				});
				const granted = await sharing.forTenant({ tenantId: TENANT_ID, actor: OWNER }).execute({
					kind: "grantRole",
					resource: { type: "document", id: docId },
					subject: ALICE,
					role: "editor",
					idempotencyKey: `seed-alice-${docId}`,
				});
				if (!granted.ok) throw new Error(`Seed grant failed for ${docId}: ${granted.code}`);
			}

			const loadIncarnation = async (resourceId: string): Promise<string> => {
				const row = (
					await executor.query(
						`SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id = ? AND resource_id = ?`,
						[TENANT_ID, resourceId],
					)
				).rows[0];
				if (typeof row?.incarnation_id !== "string")
					throw new Error(`Missing incarnation for ${resourceId}`);
				return row.incarnation_id;
			};
			const roadmapIncarnation = await loadIncarnation(DOC_ROADMAP.id);
			const secretsIncarnation = await loadIncarnation(DOC_SECRETS.id);
			const notesIncarnation = await loadIncarnation(DOC_NOTES.id);

			const delegationStore = adapter.delegation;
			if (!delegationStore) throw new Error("Delegation store was not enabled on the descriptor");

			/** Issues a 10-minute grant to `agent_editor` for one operation on one document. */
			const grantAgent = (
				issuer: ResourceRef,
				resource: ResourceRef,
				incarnationId: string,
				operation: {
					readonly profile: "managed.update" | "managed.delete";
					readonly permission: string;
					readonly fields: { readonly resourceWide: boolean; readonly exact: readonly string[] };
				},
				maxOnwardHops: 0 | 1,
			): Promise<string> =>
				withImmediateRetry(executor, async (tx) => {
					const session = await delegationStore.grantSession(tx);
					const now = await session.sealInstant();
					const issued = await service.issueRoot({
						session,
						policy,
						tenantId: TENANT_ID,
						trustedActor: issuer,
						dispatch: { mode: "direct" },
						eligible: (subjects) =>
							projection.lockEligibleSubjects({ executor: tx, tenantId: TENANT_ID, subjects }),
						resolveAnchor: (ref) => resolveAnchor(tx, TENANT_ID, ref),
						request: {
							delegate: AGENT,
							audience: AUDIENCE,
							maxOnwardHops,
							bounds: {
								operations: [operation],
								modes: ["write"],
								anchors: [{ resource, incarnationId, appliesTo: "self" }],
								notBefore: now - 1_000,
								expiresAt: now + 10 * MINUTE_MS,
							},
						},
					});
					if (!issued.ok) throw new Error(`Root grant refused: ${issued.reason}`);
					return issued.grant.id;
				});
			const titleEdit = {
				profile: "managed.update",
				permission: "document:update",
				fields: { resourceWide: false, exact: ["title"] },
			} as const;

			// 1. Alice issues a 10-minute delegated grant to `agent_editor` for `doc_roadmap` title only.
			const grantId = await grantAgent(ALICE, DOC_ROADMAP, roadmapIncarnation, titleEdit, 1);
			log(
				`1. ok - Alice granted agent_editor 10-minute title edit access on doc_roadmap (${grantId})`,
			);

			const dispatch = {
				mode: "delegated" as const,
				actor: AGENT,
				representedSubject: ALICE,
				grantId,
				audience: AUDIENCE,
			};
			const agentWriter = writerAuthority.forScope({ tenantId: TENANT_ID, actor: AGENT });

			const readDoc = async (id: string) => {
				const row = (
					await executor.query(
						"SELECT title, version FROM main.document WHERE tenant_id = ? AND id = ?",
						[TENANT_ID, id],
					)
				).rows[0];
				return { title: String(row?.title), version: String(row?.version) };
			};

			// 2. Agent updates `doc_roadmap`'s title inside the grant bounds.
			const edit1Intent = {
				action: "update",
				resource: DOC_ROADMAP,
				incarnationId: roadmapIncarnation,
				idempotencyKey: "agent-edit-1",
				expectedVersion: "1",
				postVersion: "2",
				patch: { title: "Q4 Roadmap (edited by agent)" },
			};
			const edit1 = await agentWriter.withManagedUpdate(edit1Intent, { dispatch });
			if (edit1.status !== "committed" || !edit1.attemptHandle) {
				throw new Error(`Expected committed edit with handle, got ${edit1.status}`);
			}
			const afterAllowedEdit = await readDoc(DOC_ROADMAP.id);
			if (
				afterAllowedEdit.title !== "Q4 Roadmap (edited by agent)" ||
				afterAllowedEdit.version !== "2"
			) {
				throw new Error(`Unexpected post-write state: ${JSON.stringify(afterAllowedEdit)}`);
			}
			log(
				`2. ok - agent_editor updated doc_roadmap title (status=${edit1.status}, version=${afterAllowedEdit.version})`,
			);

			// 3. Agent attempts to edit `doc_secrets` (out-of-scope resource) with the same grant.
			const outOfScopeError = await agentWriter
				.withManagedUpdate(
					{
						action: "update",
						resource: DOC_SECRETS,
						incarnationId: secretsIncarnation,
						idempotencyKey: "agent-edit-secrets",
						expectedVersion: "1",
						postVersion: "2",
						patch: { title: "Tampered" },
					},
					{ dispatch },
				)
				.then(
					() => {
						throw new Error("Out-of-scope document edit should have been refused");
					},
					(error: unknown) => error,
				);
			if (!(outOfScopeError instanceof DelegatedWriteError) || outOfScopeError.code !== "REFUSED") {
				throw new Error(
					`Expected DelegatedWriteError(REFUSED) for out-of-scope edit, got ${String(outOfScopeError)}`,
				);
			}
			const secretsAfterRefusal = await readDoc(DOC_SECRETS.id);
			if (
				secretsAfterRefusal.title !== "Board Compensation" ||
				secretsAfterRefusal.version !== "1"
			) {
				throw new Error(`Out-of-scope edit mutated DB: ${JSON.stringify(secretsAfterRefusal)}`);
			}
			log(
				`3. ok - agent_editor edit on out-of-scope doc_secrets refused (code=${outOfScopeError.code})`,
			);

			// 4. Agent attempts to escalate by delegating `document:delete` onward to `agent_helper`.
			const escalationReason = await withImmediateRetry(executor, async (tx) => {
				const session = await delegationStore.grantSession(tx);
				const now = await session.sealInstant();
				const child = await service.issueChild({
					session,
					policy,
					tenantId: TENANT_ID,
					trustedActor: AGENT,
					dispatch: { mode: "direct" },
					parentId: grantId,
					eligible: (subjects) =>
						projection.lockEligibleSubjects({ executor: tx, tenantId: TENANT_ID, subjects }),
					resolveAnchor: (ref) => resolveAnchor(tx, TENANT_ID, ref),
					request: {
						delegate: SUB_AGENT,
						bounds: {
							operations: [
								{
									profile: "managed.delete",
									permission: "document:delete",
									fields: { resourceWide: true, exact: [] },
								},
							],
							modes: ["write"],
							anchors: [
								{
									resource: DOC_ROADMAP,
									incarnationId: roadmapIncarnation,
									appliesTo: "self",
								},
							],
							notBefore: now - 1_000,
							expiresAt: now + 5 * 60_000,
						},
					},
				});
				if (child.ok || child.reason !== "widening") {
					throw new Error(
						`Expected child escalation refusal with reason=widening, got ${child.ok ? "ok" : child.reason}`,
					);
				}
				return child.reason;
			});
			log(
				`4. ok - agent_editor attempt to delegate broader permission refused (reason=${escalationReason})`,
			);

			// 5. Alice loses her `editor` role on `doc_roadmap` while the agent's 10-minute grant is
			//    still active and unrevoked. The agent's next write is refused because Rolebook checks
			//    Alice's live application access inside the write transaction.
			const roleRevoked = await sharing.forTenant({ tenantId: TENANT_ID, actor: OWNER }).execute({
				kind: "revokeMember",
				resource: DOC_ROADMAP,
				subject: ALICE,
				idempotencyKey: "revoke-alice-editor",
			});
			if (!roleRevoked.ok)
				throw new Error(`Failed to revoke Alice's editor role: ${roleRevoked.code}`);

			const grantStatusAfterLiveRoleLoss = await withImmediateRetry(executor, async (tx) => {
				const listed = await service.listGrants({
					session: await delegationStore.grantSession(tx),
					tenantId: TENANT_ID,
					trustedActor: ALICE,
					dispatch: { mode: "direct" },
					request: { limit: 25 },
				});
				if (!listed.ok) throw new Error(`listGrants failed: ${listed.reason}`);
				const current = listed.grants.find((grant) => grant.id === grantId);
				if (!current || current.status !== "active") {
					throw new Error(`Expected grant ${grantId} to remain active, got ${current?.status}`);
				}
				return current.status;
			});

			const afterLiveLossError = await agentWriter
				.withManagedUpdate(
					{
						action: "update",
						resource: DOC_ROADMAP,
						incarnationId: roadmapIncarnation,
						idempotencyKey: "agent-edit-after-alice-lost-role",
						expectedVersion: "2",
						postVersion: "3",
						patch: { title: "Should not commit after Alice lost editor" },
					},
					{ dispatch },
				)
				.then(
					() => {
						throw new Error("Write should have been refused after Alice lost editor role");
					},
					(error: unknown) => error,
				);
			if (
				!(afterLiveLossError instanceof DelegatedWriteError) ||
				afterLiveLossError.code !== "REFUSED"
			) {
				throw new Error(
					`Expected DelegatedWriteError(REFUSED) after live role loss, got ${String(afterLiveLossError)}`,
				);
			}
			const afterLiveLossDoc = await readDoc(DOC_ROADMAP.id);
			if (
				afterLiveLossDoc.title !== afterAllowedEdit.title ||
				afterLiveLossDoc.version !== afterAllowedEdit.version
			) {
				throw new Error("Refused write after live role loss mutated doc_roadmap");
			}
			const resolvedAfterLiveLoss = await agentWriter.resolveOutcome(edit1.attemptHandle);
			if (
				resolvedAfterLiveLoss.status !== "receipt" ||
				!isDeepStrictEqual(resolvedAfterLiveLoss.receipt, edit1.receipt)
			) {
				throw new Error(
					`Expected original receipt recovery after live role loss, got ${resolvedAfterLiveLoss.status}`,
				);
			}
			log(
				`5. ok - Alice lost editor on doc_roadmap while grant stayed ${grantStatusAfterLiveRoleLoss}; next agent edit refused (code=${afterLiveLossError.code})`,
			);

			// 6. Alice regains `editor`, then explicitly revokes the agent's grant.
			const roleRestored = await sharing.forTenant({ tenantId: TENANT_ID, actor: OWNER }).execute({
				kind: "grantRole",
				resource: DOC_ROADMAP,
				subject: ALICE,
				role: "editor",
				idempotencyKey: "restore-alice-editor",
			});
			if (!roleRestored.ok)
				throw new Error(`Failed to restore Alice's editor role: ${roleRestored.code}`);

			const revokedGrantCount = await withImmediateRetry(executor, async (tx) => {
				const revoked = await service.revoke({
					session: await delegationStore.grantSession(tx),
					tenantId: TENANT_ID,
					trustedActor: ALICE,
					dispatch: { mode: "direct" },
					grantId,
				});
				if (!revoked.ok || revoked.revoked !== 1) {
					throw new Error(
						`Expected explicit revoke to revoke 1 grant, got ${revoked.ok ? revoked.revoked : revoked.reason}`,
					);
				}
				return revoked.revoked;
			});

			const afterRevokeError = await agentWriter
				.withManagedUpdate(
					{
						action: "update",
						resource: DOC_ROADMAP,
						incarnationId: roadmapIncarnation,
						idempotencyKey: "agent-edit-after-grant-revoked",
						expectedVersion: "2",
						postVersion: "3",
						patch: { title: "Should not commit after grant revocation" },
					},
					{ dispatch },
				)
				.then(
					() => {
						throw new Error("Write should have been refused after grant revocation");
					},
					(error: unknown) => error,
				);
			if (
				!(afterRevokeError instanceof DelegatedWriteError) ||
				afterRevokeError.code !== "REFUSED"
			) {
				throw new Error(
					`Expected DelegatedWriteError(REFUSED) after revocation, got ${String(afterRevokeError)}`,
				);
			}
			const afterRevokeDoc = await readDoc(DOC_ROADMAP.id);
			if (
				afterRevokeDoc.title !== afterAllowedEdit.title ||
				afterRevokeDoc.version !== afterAllowedEdit.version
			) {
				throw new Error("Refused write after grant revocation mutated doc_roadmap");
			}
			log(
				`6. ok - Alice revoked grant ${grantId} (revoked=${revokedGrantCount}); new agent edit refused (code=${afterRevokeError.code})`,
			);

			// 7. Agent retries the originally committed intent (`edit1Intent`) with its sealed
			//    `attemptHandle` AFTER revocation: Rolebook recovers the original receipt without
			//    reapplying the write.
			const replay = await agentWriter.withManagedUpdate(edit1Intent, {
				dispatch,
				attemptHandle: edit1.attemptHandle,
			});
			if (replay.status !== "replayed" || !isDeepStrictEqual(replay.receipt, edit1.receipt)) {
				throw new Error(`Expected replayed receipt matching original, got ${replay.status}`);
			}
			const resolved = await agentWriter.resolveOutcome(edit1.attemptHandle);
			if (resolved.status !== "receipt" || !isDeepStrictEqual(resolved.receipt, edit1.receipt)) {
				throw new Error(`Expected resolved receipt status, got ${resolved.status}`);
			}
			log(
				`7. ok - retrying committed edit with sealed attemptHandle after revocation returned status=${replay.status} (resolveOutcome=${resolved.status}, no duplicate mutation)`,
			);

			const roadmap = await readDoc(DOC_ROADMAP.id);
			const secrets = await readDoc(DOC_SECRETS.id);

			// 8. Alice grants 10 minutes on `doc_notes`. The demo moves its clock instead of waiting:
			//    the edit at minute 9 commits, and the edit at minute 10 is refused.
			const findNotes = async (): Promise<StoredDocument | undefined> => {
				const row = (
					await executor.query(
						"SELECT title, version FROM main.document WHERE tenant_id = ? AND id = ?",
						[TENANT_ID, DOC_NOTES.id],
					)
				).rows[0];
				return row && { title: String(row.title), version: String(row.version) };
			};
			const notesGrantId = await grantAgent(ALICE, DOC_NOTES, notesIncarnation, titleEdit, 0);
			const editNotes = (from: string, to: string, title: string) =>
				agentWriter.withManagedUpdate(
					{
						action: "update",
						resource: DOC_NOTES,
						incarnationId: notesIncarnation,
						idempotencyKey: `agent-edit-notes-${to}`,
						expectedVersion: from,
						postVersion: to,
						patch: { title },
					},
					{ dispatch: { ...dispatch, grantId: notesGrantId } },
				);
			clock.advance(9 * MINUTE_MS);
			const editBeforeExpiry = await editNotes("1", "2", "Meeting Notes (edited at minute 9)");
			if (editBeforeExpiry.status !== "committed")
				throw new Error(`Expected the edit at minute 9 to commit, got ${editBeforeExpiry.status}`);

			clock.advance(MINUTE_MS);
			const afterExpiryError = await editNotes("2", "3", "Should not commit after expiry").then(
				() => {
					throw new Error("Write should have been refused after the grant expired");
				},
				(error: unknown) => error,
			);
			if (
				!(afterExpiryError instanceof DelegatedWriteError) ||
				afterExpiryError.code !== "REFUSED"
			) {
				throw new Error(
					`Expected DelegatedWriteError(REFUSED) after expiry, got ${String(afterExpiryError)}`,
				);
			}
			const notesAfterExpiry = await findNotes();
			if (
				notesAfterExpiry?.version !== "2" ||
				notesAfterExpiry.title !== "Meeting Notes (edited at minute 9)"
			)
				throw new Error("Refused write after expiry mutated doc_notes");
			const grantStatusAfterExpiry = await withImmediateRetry(executor, async (tx) => {
				const listed = await service.listGrants({
					session: await delegationStore.grantSession(tx),
					tenantId: TENANT_ID,
					trustedActor: ALICE,
					dispatch: { mode: "direct" },
					request: { limit: 25, includeInactive: true },
				});
				if (!listed.ok) throw new Error(`listGrants failed: ${listed.reason}`);
				const status = listed.grants.find((grant) => grant.id === notesGrantId)?.status;
				// Not revoked: time alone ended this grant.
				if (status !== "expired") throw new Error(`Expected an expired grant, got ${status}`);
				return status;
			});
			log(
				`8. ok - agent edit at minute 9 ${editBeforeExpiry.status}; at minute 10 the grant is ${grantStatusAfterExpiry} and the next edit is refused (code=${afterExpiryError.code})`,
			);

			// 9. The owner delegates the deletion of `doc_notes`. The grant is valid, and the
			//    application still refuses until the reviewer approves.
			const approvals = createApprovals({
				tenant: TENANT_ID,
				guardrails,
				store: createSqliteApprovalStore({ executor }),
			});
			const deleteGrantId = await grantAgent(
				OWNER,
				DOC_NOTES,
				notesIncarnation,
				{
					profile: "managed.delete",
					permission: "document:delete",
					fields: { resourceWide: true, exact: [] },
				},
				0,
			);
			/** The only deletion the application offers the agent. It writes after an approval only. */
			const deleteNotesForAgent = async () => {
				const access = await sharing
					.forTenant({ tenantId: TENANT_ID, actor: OWNER })
					.authorize({ resource: DOC_NOTES, action: "delete" });
				if (!access.decision) throw new Error(`Owner access was refused: ${access.code}`);
				const decision = guardrails.decide({
					decision: access.decision,
					// The agent asked, so the approval covers this agent and no other.
					subject: AGENT,
					principals: [],
					resource: trustedResource(DOC_NOTES),
					context: {},
					grants: await approvals.grantsFor(AGENT),
					now: new Date(clock.now()),
				});
				if (!decision.allowed) return { decision, write: undefined };
				// The grant and the owner's access are checked again inside this transaction.
				const write = await agentWriter.withManagedDelete(
					{
						action: "delete",
						resource: DOC_NOTES,
						incarnationId: notesIncarnation,
						idempotencyKey: "agent-delete-notes",
						expectedVersion: "2",
					},
					{ dispatch: { ...dispatch, representedSubject: OWNER, grantId: deleteGrantId } },
				);
				return { decision, write };
			};

			const beforeApproval = await deleteNotesForAgent();
			if (beforeApproval.decision.code !== "APPROVAL_REQUIRED" || beforeApproval.write)
				throw new Error(`Expected APPROVAL_REQUIRED, got ${beforeApproval.decision.code}`);
			const notesBeforeApproval = await findNotes();
			if (!isDeepStrictEqual(notesBeforeApproval, notesAfterExpiry))
				throw new Error("Refused deletion changed doc_notes");
			const [request] = await approvals.request({
				decision: beforeApproval.decision,
				reason: "The meeting is over",
			});
			if (!request) throw new Error("The refused deletion opened no approval request");
			const selfApprovalError = await approvals
				.approve({ requestId: request.id, actor: { subject: AGENT } })
				.then(
					() => {
						throw new Error("The agent should not be able to approve its own request");
					},
					(error: unknown) => error,
				);
			if (
				!(selfApprovalError instanceof GuardrailsError) ||
				selfApprovalError.code !== "SELF_APPROVAL"
			)
				throw new Error(`Expected SELF_APPROVAL, got ${String(selfApprovalError)}`);
			const stillWaiting = await deleteNotesForAgent();
			if (stillWaiting.decision.code !== "APPROVAL_REQUIRED" || stillWaiting.write)
				throw new Error(`Expected APPROVAL_REQUIRED, got ${stillWaiting.decision.code}`);
			if (!isDeepStrictEqual(await findNotes(), notesAfterExpiry))
				throw new Error("Refused deletion after a self-approval attempt changed doc_notes");
			log(
				`9. ok - agent deletion of doc_notes refused before approval (code=${beforeApproval.decision.code}); the agent cannot approve it (code=${selfApprovalError.code})`,
			);

			// 10. A second person approves that exact request, and the same call deletes the document.
			await approvals.approve({ requestId: request.id, actor: { subject: REVIEWER } });
			const approved = await deleteNotesForAgent();
			if (approved.decision.code !== "APPROVED" || approved.write?.status !== "committed")
				throw new Error(
					`Expected an approved, committed deletion, got ${approved.decision.code} and ${approved.write?.status}`,
				);
			const finalNotes = await findNotes();
			if (finalNotes) throw new Error("The approved deletion left doc_notes in place");
			log(
				`10. ok - the reviewer approved, and the same agent deletion ran (code=${approved.decision.code}, status=${approved.write.status})`,
			);

			log(
				`done - doc_roadmap="${roadmap.title}" (v${roadmap.version}), doc_secrets="${secrets.title}" (v${secrets.version}), doc_notes deleted`,
			);

			return {
				grantId,
				allowedEditStatus: edit1.status,
				afterAllowedEditTitle: afterAllowedEdit.title,
				afterAllowedEditVersion: afterAllowedEdit.version,
				outOfScopeRefusedCode: outOfScopeError.code,
				escalationRefusedReason: escalationReason,
				grantStatusAfterLiveRoleLoss,
				afterLiveRoleLossRefusedCode: afterLiveLossError.code,
				recoveredAfterLiveRoleLossStatus: resolvedAfterLiveLoss.status,
				revokedGrantCount,
				afterGrantRevocationRefusedCode: afterRevokeError.code,
				replayStatus: replay.status,
				recoveredStatus: resolved.status,
				finalRoadmapTitle: roadmap.title,
				finalRoadmapVersion: roadmap.version,
				finalSecretsTitle: secrets.title,
				finalSecretsVersion: secrets.version,
				editBeforeExpiryStatus: editBeforeExpiry.status,
				afterExpiryRefusedCode: afterExpiryError.code,
				grantStatusAfterExpiry,
				notesAfterExpiry,
				beforeApprovalCode: beforeApproval.decision.code,
				selfApprovalRefusedCode: selfApprovalError.code,
				notesBeforeApproval,
				afterApprovalCode: approved.decision.code,
				approvedDeleteStatus: approved.write.status,
				finalNotes,
			};
		} finally {
			await executor.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	await runDelegatedAgentDemo();
}
