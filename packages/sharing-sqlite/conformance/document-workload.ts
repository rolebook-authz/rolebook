import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	type TenantIdentityAdapter,
	defineSharing,
} from "@rolebook/sharing";
import {
	auditDocumentLifecycleWorkload,
	collectDocumentLifecycleEvidence,
	documentLifecycleWorkload,
	type DocumentLifecycleEvidence,
	type DocumentLifecycleState,
	documentWorkload,
	managedWriteDecisionFixtures,
	managedWritePolicy,
	protectedWriteDecisionFixtures,
	type DocumentEvidence,
	type DocumentObservation,
	type ListingObservation,
} from "@rolebook/sharing-testkit";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteOutbox,
	sharingTables,
	type ProtectedUpdateGuard,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";

const codeOf = (error: unknown): string =>
	error instanceof Error && "code" in error
		? String(error.code)
		: error instanceof Error
			? error.message
			: String(error);

/** Invitations are outside this profile; accidental use must fail closed. */
export async function rejectUnmodeledInvitation(): Promise<never> {
	throw new Error("Unmodeled invitation operation");
}

/** Isolated file database; no production executor or journal instrumentation. */
export async function runDocumentWorkload(driver: "bun" | "libsql" = "bun"): Promise<
	DocumentEvidence & {
		readonly lifecycle: DocumentLifecycleEvidence;
		readonly database: Readonly<Record<string, unknown>>;
	}
> {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-sharing-"));
	const path = join(directory, "workload.sqlite");
	const db = new Database(path);
	const client = driver === "libsql" ? createClient({ url: `file:${path}` }) : undefined;
	let owned: ReturnType<typeof createBunSqliteExecutor> | undefined;
	try {
		db.exec(
			"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0",
		);
		owned = client ? undefined : createBunSqliteExecutor(path);
		const executor = client
			? createLibsqlExecutor(() => client)
			: (owned as NonNullable<typeof owned>);
		await executor.query("PRAGMA foreign_keys=ON");
		await executor.query("PRAGMA synchronous=FULL");
		await executor.query("PRAGMA busy_timeout=0");
		const actor = { type: "user", id: "actor" };
		const owner = { type: "user", id: "owner" };
		const scope = { tenantId: "tenant", actor };
		const descriptor = {
			resourceType: "document",
			table: "document",
			tenantColumn: "tenant_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "document",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource({ type: "document", id: String(row.id) }, [], {
					title: row.title,
					visibility: row.visibility,
				}),
		};
		await executor.query(
			"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,title TEXT NOT NULL,visibility TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		);
		await executor.query(
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible INTEGER NOT NULL,revision INTEGER NOT NULL,assignments TEXT NOT NULL,groups TEXT NOT NULL,attributes TEXT NOT NULL,expires_at INTEGER,PRIMARY KEY(tenant_id,subject_type,id))",
		);
		for (const subject of [actor, owner])
			await executor.query(
				"INSERT INTO identity_projection VALUES('tenant','user',?,1,1,'[]','[]','{}',NULL)",
				[subject.id],
			);
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const driverIdentity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
					.principal;
			},
			matchesInvitationRecipient: rejectUnmodeledInvitation,
		};
		let rollbackTarget: string | undefined;
		const adapter = createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: async (input) => {
				if (
					rollbackTarget &&
					(await input.executor.query("SELECT id FROM document WHERE id=?", [rollbackTarget])).rows
						.length === 0
				)
					return false;
				return projection.lockEligibleSubjects(input);
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		await applyResourceSharingMigrations(executor, descriptor);
		await applyPolicyStoreMigrations(executor);
		await applyProtectedWriteMigrations(executor, { tablePrefix: "protected" });
		const definitionFor = (documentAdapter: typeof adapter) =>
			defineSharing({
				policy: definePolicy({
					...managedWritePolicy,
					resources: { document: { actions: ["update", "delete"] } },
					roles: {
						...managedWritePolicy.roles,
						...documentLifecycleWorkload.roles,
						owner: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:update" }],
						},
					},
				} as never),
				resources: {
					document: {
						adapter: documentAdapter,
						ownershipRole: "owner",
						memberRoles: { editor: "editor", blocked: "blocked", title_editor: "title_editor" },
						actions: { update: "document:update", delete: "document:delete" },
						management: {
							members: "document:update",
							invitations: "document:update",
							ownership: "document:update",
						},
					},
				},
			});
		const sharing = await createVersionedSharing({
			definition: definitionFor(adapter),
			policyStore: createSqlitePolicyStore({ executor }),
			identity: driverIdentity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		const authorityOptions = {
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "conformance",
			authorityEpoch: "v1",
			journalPrefix: "protected",
			managed: {
				target: {
					schema: "main",
					table: "document",
					userColumns: [
						"tenant_id",
						"id",
						"version",
						"title",
						"visibility",
						"rolebook_sharing_revision",
					],
				},
				fields: [
					{ field: "title", column: "title", codec: "text" },
					{ field: "visibility", column: "visibility", codec: "text" },
				],
			},
		} as const;
		const authority = createSqliteProtectedWriteAdapter(authorityOptions).forScope(scope);
		const deletionAuthority = createSqliteProtectedWriteAdapter({
			...authorityOptions,
			environmentId: "lifecycle",
		}).forScope(scope);
		const worker = createSqliteProtectedWriteOutbox({
			executor,
			tablePrefix: "protected",
			environmentId: "lifecycle",
		});
		const assignment = (role: string, id: string): RoleAssignment => ({
			subject: actor,
			role,
			scope: { resource: { type: "document", id }, appliesTo: "self" },
		});
		const setAssignments = async (assignments: readonly RoleAssignment[]) => {
			await executor.query(
				"UPDATE identity_projection SET revision=revision+1,assignments=? WHERE id='actor'",
				[JSON.stringify(assignments)],
			);
		};
		const fixture = async (
			id: string,
			roles: readonly string[],
			wrongScope = false,
			before = { title: "before", visibility: "private" },
		) => {
			await executor.query(
				"INSERT INTO document(tenant_id,id,version,title,visibility) VALUES('tenant',?,'1',?,?)",
				[id, before.title, before.visibility],
			);
			await adapter.initializeResource({
				tenantId: "tenant",
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: new Date(),
			});
			const incarnationId = String(
				(
					await executor.query(
						`SELECT incarnation_id FROM ${sharingTables(descriptor).owner} WHERE resource_id=?`,
						[id],
					)
				).rows[0]?.incarnation_id,
			);
			await setAssignments(roles.map((role) => assignment(role, wrongScope ? "other" : id)));
			return {
				resource: { type: "document", id },
				action: "update",
				incarnationId,
				idempotencyKey: `intent-${id}`,
				payload: { title: "after" },
				postVersion: "2",
			};
		};
		const readRow = async (id: string) => {
			const rows = (
				await executor.query("SELECT title,visibility,version FROM document WHERE id=?", [id])
			).rows;
			if (rows.length !== 1 || !rows[0]) throw new Error(`Missing or duplicate row: ${id}`);
			return rows[0];
		};
		const update = async (guard: ProtectedUpdateGuard) => {
			await guard.executor.query("UPDATE document SET title='after',version='2' WHERE id=?", [
				guard.resource.ref.id,
			]);
			return { version: "2" };
		};
		const observations: DocumentObservation[] = [];
		for (const sample of protectedWriteDecisionFixtures) {
			const intent = await fixture(sample.id, sample.roles, sample.scopeId === "document-b");
			let callbackCalls = 0,
				status = "error",
				errorCode: string | undefined;
			try {
				status = (
					await authority.withAuthorizedTransaction(intent, async (guard) => {
						callbackCalls++;
						return update(guard);
					})
				).status;
			} catch (error) {
				errorCode = codeOf(error);
				status = errorCode === "PROTECTED_WRITE_DENIED" ? "denied" : "error";
			}
			observations.push({
				id: sample.id,
				status,
				...(errorCode ? { errorCode } : {}),
				callbackCalls,
				row: await readRow(sample.id),
				receipt: !!(await authority.lookupReceipt(intent)),
			});
		}
		for (const sample of managedWriteDecisionFixtures) {
			const intent = await fixture(sample.id, sample.roles, false, sample.before);
			const input = { ...intent, expectedVersion: "1", patch: sample.patch };
			let status = "error",
				errorCode: string | undefined;
			try {
				status = (await authority.withManagedUpdate(input)).status;
			} catch (error) {
				errorCode = codeOf(error);
				status = errorCode === "PROTECTED_WRITE_DENIED" ? "denied" : "error";
			}
			observations.push({
				id: sample.id,
				status,
				...(errorCode ? { errorCode } : {}),
				callbackCalls: 0,
				row: await readRow(sample.id),
				receipt: !!(await authority.lookupManagedReceipt(input)),
			});
		}
		const replay = await fixture("history-replay", ["editor"]);
		let callbackCalls = 0;
		const callback = async (guard: ProtectedUpdateGuard) => {
			callbackCalls++;
			return update(guard);
		};
		await authority.withAuthorizedTransaction(replay, callback);
		const replayStatus = (await authority.withAuthorizedTransaction(replay, callback)).status;
		let conflictCode = "NO_ERROR";
		try {
			await authority.withAuthorizedTransaction(
				{ ...replay, payload: { title: "conflict" } },
				callback,
			);
		} catch (error) {
			conflictCode = codeOf(error);
		}
		const rollback = await fixture("history-rollback", ["editor"]);
		let rollbackCode = "NO_ERROR";
		try {
			await authority.withAuthorizedTransaction(rollback, async (guard) => {
				await update(guard);
				throw new Error("INJECTED_CALLBACK_FAILURE");
			});
		} catch (error) {
			rollbackCode = codeOf(error);
		}
		const history = {
			replayStatus,
			callbackCalls,
			conflictCode,
			rollbackCode,
			rollbackRow: await readRow(rollback.resource.id),
			rollbackReceipt: !!(await authority.lookupReceipt(rollback)),
		};
		// Freeze identity and dataset throughout the listing/individual-check comparison.
		await setAssignments(
			protectedWriteDecisionFixtures.flatMap((f) =>
				f.roles.map((role) => assignment(role, f.scopeId === "document-b" ? "other" : f.id)),
			),
		);
		const tenant = sharing.forTenant(scope);
		// ROLEBOOK-33: strict listing pages need the worker query executor over a file-backed WAL
		// database, which neither the bun:sqlite nor the libsql driver above is. ONLY the listing
		// comparison below reads through a worker reader over this SAME file, with the same
		// projection (bound as page identity), the same eligibility rule (as strict-page evidence)
		// and an original policy store on that reader; every write, history, protected-write and
		// individual authorize() check stays on `driver`.
		const reader = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
		const listings: ListingObservation[] = [];
		try {
			// No rollback is in progress during the listing, so the projection's own fence (and its
			// strict-page evidence) is exactly the rule the driver's adapter applies here.
			const listingAdapter = createSqliteSharingAdapter({
				executor: reader,
				resource: descriptor,
				fencePolicy: createSqlitePolicyFence(),
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
				// The driver's own identity object, which answers from this same projection on this file.
				pageIdentity: { source: driverIdentity, resolver: projection.identity },
			});
			const listingSharing = await createVersionedSharing({
				definition: definitionFor(listingAdapter),
				policyStore: createSqlitePolicyStore({ executor: reader }),
				identity: driverIdentity,
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
				seed: "require-active",
			});
			const listingTenant = listingSharing.forTenant(scope);
			const individuallyAllowed: string[] = [];
			// Include EVERY seeded row, including history and managed cases, in the reference scan.
			for (const row of (await executor.query("SELECT id FROM document ORDER BY id")).rows) {
				const id = String(row.id);
				if (
					(await tenant.authorize({ resource: { type: "document", id }, action: "update" })).allowed
				)
					individuallyAllowed.push(id);
			}
			for (const pageSize of documentWorkload.listing.pageSizes) {
				const ids: string[] = [];
				const seen = new Set<string>();
				let cursor: string | undefined,
					exhausted = false;
				for (let n = 0; n < 100; n++) {
					const page = await listingTenant.listAccessible({
						type: "document",
						action: "update",
						limit: pageSize,
						...(cursor === undefined ? {} : { cursor }),
					});
					if (page.resources.length > pageSize) throw new Error("Listing page exceeded limit");
					ids.push(...page.resources.map((entry) => entry.resource.id));
					if (page.exhausted) {
						exhausted = true;
						break;
					}
					if (!page.nextCursor || seen.has(page.nextCursor))
						throw new Error("Missing or repeated listing cursor");
					cursor = page.nextCursor;
					seen.add(cursor);
				}
				listings.push({ pageSize, ids, individuallyAllowed, exhausted });
			}
		} finally {
			await reader.close();
		}
		const prior = { observations, listings, history };
		const lifecycle = await collectDocumentLifecycleEvidence(
			{
				async prepare(id, roles) {
					const value = await fixture(id, roles);
					const tables = sharingTables(descriptor);
					await executor.query(
						`INSERT INTO ${tables.member} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','cleanup-member','deleter',0,'user','owner')`,
						[id],
					);
					await executor.query(
						`INSERT INTO ${tables.invitation} (tenant_id,resource_id,invitation_id,recipient_email,role,token_digest,expires_at,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'cleanup-invitation','cleanup@example.test','deleter','cleanup-digest',0,0,'user','owner')`,
						[id],
					);
					await executor.query(
						`INSERT INTO ${tables.idempotency} (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision,created_at) VALUES ('tenant',?,'cleanup-command','cleanup-fingerprint',7,0)`,
						[id],
					);
					await executor.query("UPDATE document SET rolebook_sharing_revision=7 WHERE id=?", [id]);
					return {
						resource: value.resource,
						action: "delete",
						incarnationId: value.incarnationId,
						idempotencyKey: value.idempotencyKey,
						expectedVersion: "1",
					};
				},
				remove: (input) => deletionAuthority.withManagedDelete(input),
				async rollback(input) {
					rollbackTarget = input.resource.id;
					try {
						return await deletionAuthority.withManagedDelete(input);
					} finally {
						rollbackTarget = undefined;
					}
				},
				lookup: (input) => deletionAuthority.lookupManagedDeleteReceipt(input),
				async state(input): Promise<DocumentLifecycleState> {
					const id = input.resource.id;
					const tables = sharingTables(descriptor);
					const row =
						(await executor.query("SELECT title,visibility,version FROM document WHERE id=?", [id]))
							.rows[0] ?? null;
					let liveRows = 0;
					for (const table of [tables.owner, tables.member, tables.invitation, tables.idempotency])
						liveRows += (
							await executor.query(
								`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=?`,
								[id],
							)
						).rows.length;
					const receipts = (
						await executor.query(
							"SELECT 1 FROM protected_receipt_v1 WHERE environment_id='lifecycle' AND idempotency_key=?",
							[input.idempotencyKey],
						)
					).rows.length;
					const events = (
						await executor.query(
							"SELECT payload FROM protected_outbox_v1 WHERE environment_id='lifecycle'",
						)
					).rows.filter((row) => {
						const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
						return payload?.resource?.id === id;
					}).length;
					const deletionAudits = (
						await executor.query(
							`SELECT 1 FROM ${tables.audit} WHERE tenant_id='tenant' AND resource_id=? AND action='resource.deleted'`,
							[id],
						)
					).rows.length;
					const floor = (
						await executor.query(
							`SELECT CAST(sharing_revision AS TEXT) AS revision FROM ${tables.revisionFloor} WHERE tenant_id='tenant' AND resource_id=?`,
							[id],
						)
					).rows[0];
					return {
						row,
						liveRows,
						receipts,
						events,
						deletionAudits,
						revisionFloor: floor ? String(floor.revision) : null,
					};
				},
				async recreate(input) {
					const replacement = await fixture(input.resource.id, ["deleter"], false, {
						title: "replacement",
						visibility: "private",
					});
					return replacement.incarnationId;
				},
				async recoveryState() {
					const outbox = (
						await executor.query(
							"SELECT * FROM protected_outbox_v1 WHERE environment_id='lifecycle' ORDER BY event_id",
						)
					).rows;
					const dead = (
						await executor.query(
							"SELECT * FROM protected_dead_v1 WHERE environment_id='lifecycle' ORDER BY event_id",
						)
					).rows;
					return JSON.parse(JSON.stringify({ outbox, dead }));
				},
				worker,
			},
			prior,
		);
		return {
			...prior,
			lifecycle,
			database: {
				version: (await executor.query("SELECT sqlite_version() AS version")).rows[0]?.version,
				journalMode: (await executor.query("PRAGMA journal_mode")).rows[0],
				synchronous: (await executor.query("PRAGMA synchronous")).rows[0],
				foreignKeys: (await executor.query("PRAGMA foreign_keys")).rows[0],
				driver,
				// Strict listing pages (ROLEBOOK-33) read through a worker reader on the same file.
				listingReader: "bun:sqlite worker query executor (same file)",
				storage: "file",
				driverVersion:
					driver === "libsql"
						? JSON.parse(
								readFileSync(
									new URL("../node_modules/@libsql/client/package.json", import.meta.url),
									"utf8",
								),
							).version
						: Bun.version,
			},
		};
	} finally {
		client?.close();
		await owned?.close();
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

/** Testable command boundary: reports failures without mutating process state. */
export async function runDocumentWorkloadCommand(
	args: readonly string[],
	options: { readonly bunVersion?: string; readonly run?: typeof runDocumentWorkload } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
	try {
		if ((options.bunVersion ?? Bun.version) !== "1.4.3")
			throw new Error("This profile requires Bun 1.4.3");
		if (
			args.some(
				(arg) =>
					![
						"--inject-false-allow",
						"--inject-delete-effect",
						"--inject-stale-token",
						"--inject-stale-effect",
						"--driver=libsql",
						"--driver=bun",
					].includes(arg),
			)
		)
			throw new Error("Unknown profile argument");
		if (
			args.filter((arg) => arg.startsWith("--inject-")).length > 1 ||
			args.filter((arg) => arg.startsWith("--driver=")).length > 1
		)
			throw new Error("Use one driver and one negative control per invocation");
		const evidence = await (options.run ?? runDocumentWorkload)(
			args.includes("--driver=libsql") ? "libsql" : "bun",
		);
		const lifecycle = evidence.lifecycle;
		if (args.includes("--inject-false-allow")) {
			const denied = evidence.observations.find((o) => o.id === "PW-NO-GRANT");
			if (!denied) throw new Error("Missing negative control target");
			(evidence.observations as DocumentObservation[])[evidence.observations.indexOf(denied)] = {
				...denied,
				status: "committed",
				receipt: true,
				callbackCalls: 1,
			};
		}
		const profiled = args.includes("--inject-delete-effect")
			? {
					...lifecycle,
					deletions: lifecycle.deletions.map((o) =>
						o.id === "MD-ALLOW"
							? {
									...o,
									after: {
										...o.after,
										row: { title: "survived", visibility: "private", version: "1" },
									},
								}
							: o,
					),
				}
			: args.includes("--inject-stale-token")
				? {
						...lifecycle,
						recovery: {
							...lifecycle.recovery,
							staleAccepted: { ...lifecycle.recovery.staleAccepted, ackOldAfterRequeue: true },
						},
					}
				: args.includes("--inject-stale-effect")
					? {
							...lifecycle,
							recovery: {
								...lifecycle.recovery,
								staleEffects: {
									...lifecycle.recovery.staleEffects,
									ackOldAfterRequeue: { before: { generation: "3" }, after: { generation: "4" } },
								},
							},
						}
					: lifecycle;
		const violations = auditDocumentLifecycleWorkload(profiled);
		const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
		const sourceFiles = [
			"packages/sharing-sqlite/conformance/document-workload.ts",
			"packages/sharing-testkit/src/document-workload.ts",
			"packages/sharing-testkit/src/document-lifecycle.ts",
			"packages/sharing-testkit/src/protected-write-fixtures.ts",
			"packages/sharing-testkit/src/managed-write-fixtures.ts",
			"docs/conformance/sharing-document-v2.md",
		];
		const sourceHashes = Object.fromEntries(
			sourceFiles.map((path) => [
				path,
				hash(readFileSync(new URL(`../../../${path}`, import.meta.url))),
			]),
		);
		const stdout = JSON.stringify(
			{
				sourceHashes,
				profile: {
					id: "sharing-sqlite-v2",
					driver: args.includes("--driver=libsql") ? "libsql" : "bun",
					oracleId: documentLifecycleWorkload.id,
				},
				priorManifest: documentWorkload,
				manifestSha256: hash(JSON.stringify(documentWorkload)),
				lockSha256: hash(readFileSync(new URL("../../../bun.lock", import.meta.url))),
				runtime: {
					bun: Bun.version,
					sqlite: evidence.database,
					os: platform(),
					release: release(),
					cpu: cpus()[0]?.model,
					memoryBytes: totalmem(),
				},
				negativeControl: args.filter((arg) => arg.startsWith("--inject-")),
				evidence: profiled,
				lifecycleProfile: documentLifecycleWorkload,
				violations,
				admitted: violations.length === 0,
			},
			null,
			2,
		);
		return { exitCode: violations.length ? 1 : 0, stdout, stderr: "" };
	} catch (error) {
		return {
			exitCode: 1,
			stdout: "",
			stderr: JSON.stringify({ admitted: false, harnessError: codeOf(error) }),
		};
	}
}

if (import.meta.main) {
	const result = await runDocumentWorkloadCommand(process.argv.slice(2));
	if (result.stdout) console.log(result.stdout);
	if (result.stderr) console.error(result.stderr);
	process.exitCode = result.exitCode;
}
