import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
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
}

const TENANT_ID = "acme";
const AUDIENCE = "docs-writer";
const OWNER: ResourceRef = { type: "user", id: "owner" };
const ALICE: ResourceRef = { type: "user", id: "alice" };
const AGENT: ResourceRef = { type: "service", id: "agent_editor" };
const SUB_AGENT: ResourceRef = { type: "service", id: "agent_helper" };
const DOC_ROADMAP = { type: "document", id: "doc_roadmap" } as const;
const DOC_SECRETS = { type: "document", id: "doc_secrets" } as const;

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

/**
 * Runs a deterministic 7-step delegated AI agent demo on a throwaway SQLite file.
 * No LLM key, network call, or external auth service is required.
 */
export async function runDelegatedAgentDemo(options?: {
	readonly silent?: boolean;
}): Promise<DelegatedAgentDemoResult> {
	const log = (line: string) => {
		if (!options?.silent) console.log(line);
	};

	const directory = mkdtempSync(join(tmpdir(), "rolebook-delegated-agent-"));
	try {
		const dbPath = join(directory, "demo.db");
		const executor = createBunSqliteExecutor(() => new Database(dbPath));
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

			const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: descriptor,
				fencePolicy: createSqlitePolicyFence(),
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
							actions: { read: "document:read", update: "document:update" },
							management: {
								members: "document:update",
								invitations: "document:update",
								ownership: "document:delete",
							},
						},
					},
				}),
				policyStore,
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
					now: Date.now,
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

			// Seed two documents owned by `owner`; grant Alice the `editor` role on both.
			await executor.query(
				`INSERT INTO main.document (tenant_id, id, version, title) VALUES
				('acme', 'doc_roadmap', '1', 'Q4 Roadmap (draft)'),
				('acme', 'doc_secrets', '1', 'Board Compensation')`,
			);
			for (const docId of [DOC_ROADMAP.id, DOC_SECRETS.id]) {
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

			const delegationStore = adapter.delegation;
			if (!delegationStore) throw new Error("Delegation store was not enabled on the descriptor");

			// 1. Alice issues a 10-minute delegated grant to `agent_editor` for `doc_roadmap` title only.
			const grantId = await withImmediateRetry(executor, async (tx) => {
				const session = await delegationStore.grantSession(tx);
				const now = await session.sealInstant();
				const issued = await service.issueRoot({
					session,
					policy,
					tenantId: TENANT_ID,
					trustedActor: ALICE,
					dispatch: { mode: "direct" },
					eligible: (subjects) =>
						projection.lockEligibleSubjects({ executor: tx, tenantId: TENANT_ID, subjects }),
					resolveAnchor: (ref) => resolveAnchor(tx, TENANT_ID, ref),
					request: {
						delegate: AGENT,
						audience: AUDIENCE,
						maxOnwardHops: 1,
						bounds: {
							operations: [
								{
									profile: "managed.update",
									permission: "document:update",
									fields: { resourceWide: false, exact: ["title"] },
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
							expiresAt: now + 10 * 60_000,
						},
					},
				});
				if (!issued.ok) throw new Error(`Root grant refused: ${issued.reason}`);
				return issued.grant.id;
			});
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
			log(
				`done - doc_roadmap="${roadmap.title}" (v${roadmap.version}), doc_secrets="${secrets.title}" (v${secrets.version})`,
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
