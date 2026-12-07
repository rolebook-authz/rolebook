import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type TenantIdentityAdapter,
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
import { Pool } from "pg";
import {
	applyPostgresMigrations,
	createResourceSharingMigrations,
	createPolicyStoreMigrations,
	createProtectedWriteMigrations,
	createPgExecutor,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteOutbox,
	sharingTables,
	type ProtectedUpdateGuard,
} from "../src/index.js";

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

export const postgresDocumentProfile = {
	id: "sharing-postgres-v2",
	baseline: "a2650b656ebf2c0a86304968d6244ba237a91ae9",
	oracleId: documentLifecycleWorkload.id,
	topology: "real PostgreSQL 18 over local TCP; one restricted role; isolated schema",
	supported: [
		"raw-update",
		"managed-update",
		"local-identity",
		"deny-precedence",
		"field-and-pre-post-state-checks",
		"receipt-replay-conflict-rollback",
		"stable-exhaustive-listing",
		...documentLifecycleWorkload.supported,
	],
	productUnsupported: [
		"external-identity-inside-protected-transaction",
		"generated-or-user-trigger-managed-targets",
	],
	harnessUnmodeled: [
		"groups-hierarchy",
		"http-invitations",
		"remote-identity",
		"concurrent-revocation",
		"expiry-races",
		"lost-acknowledgement",
		"recovery-contention",
		"batch",
		"same-tenant-moves",
		"operator-history",
	],
} as const;

/** Enforce the disposable fixture boundary before any schema mutation. */
export function assertRestrictedFixture(row: Readonly<Record<string, unknown>> | undefined): void {
	if (
		!row ||
		row.rolsuper !== false ||
		row.rolcreatedb !== false ||
		row.rolcreaterole !== false ||
		row.rolbypassrls !== false ||
		row.rolinherit !== false ||
		row.public_usage !== false ||
		row.public_create !== false ||
		row.temporary !== false ||
		row.other_databases !== false ||
		row.memberships !== false ||
		row.can_connect !== true ||
		row.can_create !== true ||
		Number(row.server_version_num) < 180000 ||
		Number(row.server_version_num) >= 190000 ||
		!Number.isInteger(Number(row.server_version_num))
	)
		throw new Error("PostgreSQL 18 restricted disposable fixture prerequisites not met");
}

/** This preregistered profile is local TCP, not a remote-service measurement. */
export function assertLocalConnection(connectionString: string): void {
	let url: URL;
	try {
		url = new URL(connectionString);
	} catch {
		throw new Error("Conformance requires a local PostgreSQL connection URL");
	}
	if (
		url.search !== "" ||
		url.hash !== "" ||
		!["postgres:", "postgresql:"].includes(url.protocol) ||
		!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
	)
		throw new Error("Conformance requires a local PostgreSQL connection URL");
}

export interface PostgresDocumentRun {
	readonly evidence: DocumentEvidence;
	readonly lifecycle: DocumentLifecycleEvidence;
	readonly database: Readonly<Record<string, unknown>>;
}

/** Uses a unique schema; no production executor or journal instrumentation. */
export async function runDocumentWorkload(connectionString: string): Promise<PostgresDocumentRun> {
	assertLocalConnection(connectionString);
	const schema = `rb_conformance_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString,
		max: 4,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema} -c statement_timeout=10000`,
	});
	const executor = createPgExecutor(pool);
	let schemaCreated = false;
	try {
		const database = (
			await executor.query(`SELECT current_setting('server_version_num') AS server_version_num, version() AS version,
 current_setting('synchronous_commit') AS synchronous_commit,
 current_setting('fsync') AS fsync,
 (SELECT datcollate FROM pg_database WHERE datname=current_database()) AS collation,
 (SELECT datctype FROM pg_database WHERE datname=current_database()) AS ctype,
 rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolinherit,
 has_schema_privilege(current_user,'public','USAGE') AS public_usage,
 has_schema_privilege(current_user,'public','CREATE') AS public_create,
 has_database_privilege(current_user,current_database(),'TEMPORARY') AS temporary,
 has_database_privilege(current_user,current_database(),'CONNECT') AS can_connect,
 has_database_privilege(current_user,current_database(),'CREATE') AS can_create,
 EXISTS(SELECT 1 FROM pg_database WHERE datname<>current_database() AND (has_database_privilege(current_user,oid,'CONNECT') OR has_database_privilege(current_user,oid,'CREATE') OR has_database_privilege(current_user,oid,'TEMPORARY'))) AS other_databases,
 EXISTS(SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=current_user)) AS memberships
 FROM pg_roles WHERE rolname=current_user`)
		).rows[0];
		assertRestrictedFixture(database);
		if (!database) throw new Error("Missing database metadata");
		await executor.query(`CREATE SCHEMA ${schema}`);
		schemaCreated = true;
		const actor = { type: "user", id: "actor" };
		const owner = { type: "user", id: "owner" };
		const scope = { tenantId: "tenant", actor };
		const descriptor = {
			resourceType: "document",
			table: [schema, "document"] as const,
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
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
		);
		for (const subject of [actor, owner])
			await executor.query(
				"INSERT INTO identity_projection VALUES('tenant','user',$1,true,1,'[]','[]','{}',NULL)",
				[subject.id],
			);
		const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
		// The sharing identity answers from the local projection; the adapter's strict listing pages
		// (ROLEBOOK-33) read that same projection inside each page transaction.
		const identity = {
			async resolvePrincipal(input: Parameters<TenantIdentityAdapter["resolvePrincipal"]>[0]) {
				return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
					.principal;
			},
			matchesInvitationRecipient: rejectUnmodeledInvitation,
		} satisfies TenantIdentityAdapter;
		let rollbackTarget: string | undefined;
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			pageIdentity: { source: identity, resolver: projection.identity },
			fencePolicy: createPostgresPolicyFence({ schema }),
			lockEligibleSubjects: async (input) => {
				if (
					rollbackTarget &&
					(await input.executor.query("SELECT id FROM document WHERE id=$1", [rollbackTarget])).rows
						.length === 0
				)
					return false;
				return projection.lockEligibleSubjects(input);
			},
			// ROLEBOOK-33: the same rule as strict-page evidence, read-only in the page transaction.
			readEligibleSubjects: async (input) => {
				if (
					rollbackTarget &&
					(await input.executor.query("SELECT id FROM document WHERE id=$1", [rollbackTarget])).rows
						.length === 0
				)
					return { eligible: false, expiryDependencies: [] };
				return projection.readEligibleSubjects(input);
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		for (const migration of createResourceSharingMigrations(descriptor))
			await executor.query(migration.sql);
		for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
		await applyPostgresMigrations(
			executor,
			createProtectedWriteMigrations({ tablePrefix: "protected" }),
		);
		const sharing = await createVersionedSharing({
			definition: defineSharing({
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
						adapter,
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
			}),
			policyStore: createPostgresPolicyStore({ executor, schema }),
			identity,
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
					schema,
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
		const authority = createPostgresProtectedWriteAdapter(authorityOptions).forScope(scope);
		const deletionAuthority = createPostgresProtectedWriteAdapter({
			...authorityOptions,
			environmentId: "lifecycle",
		}).forScope(scope);
		const worker = createPostgresProtectedWriteOutbox({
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
				"UPDATE identity_projection SET revision=revision+1,assignments=$1::jsonb WHERE id='actor'",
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
				"INSERT INTO document(tenant_id,id,version,title,visibility) VALUES('tenant',$1,'1',$2,$3)",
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
						`SELECT incarnation_id FROM ${sharingTables(descriptor).owner} WHERE resource_id=$1`,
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
				await executor.query("SELECT title,visibility,version FROM document WHERE id=$1", [id])
			).rows;
			if (rows.length !== 1 || !rows[0]) throw new Error(`Missing or duplicate row: ${id}`);
			return rows[0];
		};
		const update = async (guard: ProtectedUpdateGuard) => {
			await guard.executor.query("UPDATE document SET title='after',version='2' WHERE id=$1", [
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
		const individuallyAllowed: string[] = [];
		// Include EVERY seeded row, including history and managed cases, in the reference scan.
		for (const row of (await executor.query("SELECT id FROM document ORDER BY id")).rows) {
			const id = String(row.id);
			if (
				(await tenant.authorize({ resource: { type: "document", id }, action: "update" })).allowed
			)
				individuallyAllowed.push(id);
		}
		const listings: ListingObservation[] = [];
		for (const pageSize of documentWorkload.listing.pageSizes) {
			const ids: string[] = [];
			const seen = new Set<string>();
			let cursor: string | undefined,
				exhausted = false;
			for (let n = 0; n < 100; n++) {
				const page = await tenant.listAccessible({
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
		const prior = { observations, listings, history };
		const lifecycle = await collectDocumentLifecycleEvidence(
			{
				async prepare(id, roles) {
					const value = await fixture(id, roles);
					const tables = sharingTables(descriptor);
					await executor.query(
						`INSERT INTO ${tables.member} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'user','cleanup-member','deleter',CURRENT_TIMESTAMP,'user','owner')`,
						[id],
					);
					await executor.query(
						`INSERT INTO ${tables.invitation} (tenant_id,resource_id,invitation_id,recipient_email,role,token_digest,expires_at,created_at,created_by_type,created_by_id) VALUES ('tenant',$1,'cleanup-invitation','cleanup@example.test','deleter','cleanup-digest',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'user','owner')`,
						[id],
					);
					await executor.query(
						`INSERT INTO ${tables.idempotency} (tenant_id,resource_id,idempotency_key,idempotency_fingerprint,resulting_sharing_revision,created_at) VALUES ('tenant',$1,'cleanup-command','cleanup-fingerprint',7,CURRENT_TIMESTAMP)`,
						[id],
					);
					await executor.query("UPDATE document SET rolebook_sharing_revision=7 WHERE id=$1", [id]);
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
						(
							await executor.query("SELECT title,visibility,version FROM document WHERE id=$1", [
								id,
							])
						).rows[0] ?? null;
					let liveRows = 0;
					for (const table of [tables.owner, tables.member, tables.invitation, tables.idempotency])
						liveRows += (
							await executor.query(
								`SELECT 1 FROM ${table} WHERE tenant_id='tenant' AND resource_id=$1`,
								[id],
							)
						).rows.length;
					const receipts = (
						await executor.query(
							"SELECT 1 FROM protected_receipt_v1 WHERE environment_id='lifecycle' AND idempotency_key=$1",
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
							`SELECT 1 FROM ${tables.audit} WHERE tenant_id='tenant' AND resource_id=$1 AND action='resource.deleted'`,
							[id],
						)
					).rows.length;
					const floor = (
						await executor.query(
							`SELECT CAST(sharing_revision AS TEXT) AS revision FROM ${tables.revisionFloor} WHERE tenant_id='tenant' AND resource_id=$1`,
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
		return { evidence: prior, database, lifecycle };
	} finally {
		try {
			if (schemaCreated) await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}
}

/** Testable command boundary: reports failures without mutating process state. */
export async function runDocumentWorkloadCommand(
	args: readonly string[],
	options: {
		readonly bunVersion?: string;
		readonly run?: typeof runDocumentWorkload;
		readonly connectionString?: string;
	} = {},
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
					].includes(arg),
			)
		)
			throw new Error("Unknown profile argument");
		if (
			args.filter((arg) => arg.startsWith("--inject-")).length > 1 ||
			args.filter((arg) => arg.startsWith("--driver=")).length > 1
		)
			throw new Error("Use one driver and one negative control per invocation");
		const connectionString =
			options.connectionString ?? process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
		if (!connectionString)
			throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required; conformance was not run");
		const { evidence, database, lifecycle } = await (options.run ?? runDocumentWorkload)(
			connectionString,
		);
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
			"packages/sharing-postgres/conformance/document-workload.ts",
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
		// Fingerprint production sources and the built core/sharing JS actually
		// resolved by this source runner. No connection settings or secrets enter these hashes.
		const implementationHashes = Object.fromEntries(
			[
				"src",
				"packages/sharing/src",
				"packages/sharing-postgres/src",
				"dist",
				"packages/sharing/dist",
			].flatMap((directory) =>
				readdirSync(new URL(`../../../${directory}/`, import.meta.url), {
					recursive: true,
					encoding: "utf8",
				})
					.filter((path) => path.endsWith(".ts") || path.endsWith(".js"))
					.sort()
					.map((path) => {
						const relative = `${directory}/${path}`;
						return [relative, hash(readFileSync(new URL(`../../../${relative}`, import.meta.url)))];
					}),
			),
		);
		const driver = JSON.parse(
			readFileSync(new URL("../node_modules/pg/package.json", import.meta.url), "utf8"),
		).version;
		const stdout = JSON.stringify(
			{
				sourceHashes,
				implementationHashes,
				profile: postgresDocumentProfile,
				oracle: {
					id: documentWorkload.id,
					cases: documentWorkload.cases,
					listing: documentWorkload.listing,
				},
				oracleSha256: hash(JSON.stringify(documentWorkload)),
				profileSha256: hash(JSON.stringify(postgresDocumentProfile)),
				lockSha256: hash(readFileSync(new URL("../../../bun.lock", import.meta.url))),
				runtime: {
					bun: Bun.version,
					database,
					driver,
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
