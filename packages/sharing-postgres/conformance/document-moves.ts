import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import {
	documentMoveWorkload,
	collectDocumentMoveEvidence,
	collectDocumentMoveRunEvidence,
	auditDocumentMoveWorkload,
	type DocumentMoveInput,
	type DocumentMoveState,
	type DocumentRecoverySnapshot,
	type DocumentOperatorAction,
} from "@rolebook/sharing-testkit";
import { Pool } from "pg";
import {
	createPostgresSharingAdapter,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresProtectedWriteOutbox,
	sharingTables,
	applyPostgresMigrations,
	createResourceSharingMigrations,
	createPolicyStoreMigrations,
	createProtectedWriteMigrations,
	createPgExecutor,
} from "../src/index.js";
import {
	runDocumentWorkload,
	rejectUnmodeledInvitation,
	assertLocalConnection,
	assertRestrictedFixture,
} from "./document-workload.js";
async function runDocumentMoveVariant(connectionString: string, initialGeneration: string) {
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

		const q = (sql: string, values: readonly string[] = []) => {
			let index = 0;
			return executor.query(
				sql.replace(/\?/g, () => `$${++index}`),
				values,
			);
		};
		const json = (value: unknown): unknown =>
			typeof value === "string" ? JSON.parse(value) : value;
		const snapshot = <T>(value: T): T => JSON.parse(JSON.stringify(value));
		const actor = { type: "user", id: "actor" },
			owner = { type: "user", id: "owner" };
		await q(
			"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,label TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		);
		await q(
			"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL,title TEXT NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,parent_id) REFERENCES folder(tenant_id,id))",
		);
		await q(
			"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible BOOLEAN NOT NULL,revision BIGINT NOT NULL,assignments JSONB NOT NULL,groups JSONB NOT NULL,attributes JSONB NOT NULL,expires_at TIMESTAMPTZ,PRIMARY KEY(tenant_id,subject_type,id))",
		);
		await q(
			"INSERT INTO identity_projection VALUES('tenant','user','actor',true,1,'[]','[]','{}',NULL),('tenant','user','owner',true,1,'[]','[]','{}',NULL)",
		);
		const descriptor = {
			resourceType: "document",
			table: [schema, "document"] as const,
			tenantColumn: "tenant_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "document",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource(
					{ type: "document", id: String(row.id) },
					[{ type: "folder", id: String(row.parent_id) }],
					{ title: row.title, parentId: row.parent_id },
				),
		};
		const projection = createPostgresLocalIdentityProjection({ table: "identity_projection" });
		let rollbackInput: DocumentMoveInput | undefined,
			observedRollback = false;
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: descriptor,
			fencePolicy: createPostgresPolicyFence({ schema }),
			lockEligibleSubjects: async (input) => {
				if (rollbackInput) {
					const row = (
						await input.executor.query("SELECT parent_id FROM document WHERE id=$1", [
							rollbackInput.resource.id,
						])
					).rows[0];
					if (row?.parent_id === rollbackInput.destinationParent.id) {
						observedRollback = true;
						throw new Error("INJECTED_MOVE_FINAL_FENCE_FAILURE");
					}
				}
				return projection.lockEligibleSubjects(input);
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		});
		await applyPostgresMigrations(executor, [
			...createResourceSharingMigrations(descriptor),
			...createPolicyStoreMigrations(),
			...createProtectedWriteMigrations({ tablePrefix: "move" }),
		]);
		const tables = sharingTables(descriptor);
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: definePolicy(documentMoveWorkload.policy),
				resources: {
					document: {
						adapter,
						ownershipRole: "owner",
						memberRoles: { child: "child" },
						actions: { move: "document:move" },
						management: {
							members: "document:move",
							invitations: "document:move",
							ownership: "document:move",
						},
					},
				},
			}),
			policyStore: createPostgresPolicyStore({ executor, schema }),
			identity: {
				resolvePrincipal: rejectUnmodeledInvitation,
				matchesInvitationRecipient: rejectUnmodeledInvitation,
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		});
		const authority = createPostgresProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "move-v3",
			authorityEpoch: "epoch",
			journalPrefix: "move",
			managed: {
				target: {
					schema: schema,
					table: "document",
					userColumns: [
						"tenant_id",
						"id",
						"version",
						"parent_id",
						"title",
						"rolebook_sharing_revision",
					],
				},
				fields: [{ field: "title", column: "title", codec: "text" }],
			},
			managedMove: {
				parentIdColumn: "parent_id",
				parent: {
					resourceType: "folder",
					schema: schema,
					table: "folder",
					tenantColumn: "tenant_id",
					idColumn: "id",
					versionColumn: "version",
					incarnationColumn: "incarnation",
					userColumns: ["tenant_id", "id", "version", "incarnation", "label"],
					fields: [{ field: "label", column: "label", codec: "text" }],
				},
				sourceAction: "remove",
				destinationAction: "accept",
			},
		}).forScope({ tenantId: "tenant", actor });
		const operator = { type: "service", id: "conformance-operator" };
		const attributed = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move-v3",
			operator,
		});
		operator.id = "mutated-after-capture";
		const unattributed = createPostgresProtectedWriteOutbox({
			executor,
			tablePrefix: "move",
			environmentId: "move-v3",
		});
		const evidence = await collectDocumentMoveRunEvidence(
			{
				async prepare(id, roles) {
					const sourceParent = {
							id: `source-${id}`,
							incarnationId: `source-inc-${id}`,
							version: "1",
						},
						destinationParent = {
							id: `destination-${id}`,
							incarnationId: `destination-inc-${id}`,
							version: "1",
						};
					for (const parent of [sourceParent, destinationParent])
						await q("INSERT INTO folder VALUES('tenant',?,'1',?,'folder')", [
							parent.id,
							parent.incarnationId,
						]);
					await q(
						"INSERT INTO document(tenant_id,id,version,parent_id,title) VALUES('tenant',?,'1',?,'before')",
						[id, sourceParent.id],
					);
					await adapter.initializeResource({
						tenantId: "tenant",
						resourceId: id,
						actor: owner,
						owner,
						occurredAt: new Date(),
					});
					await q(
						`INSERT INTO ${tables.member}(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id) VALUES ('tenant',?,'user','retained-member','child',CURRENT_TIMESTAMP,'user','owner')`,
						[id],
					);
					const assignments = roles.map((role) => ({
						subject: actor,
						role,
						scope: {
							resource:
								role === "source"
									? { type: "folder", id: sourceParent.id }
									: role === "destination" || role === "blocked"
										? { type: "folder", id: destinationParent.id }
										: { type: "document", id },
							appliesTo: "self",
						},
					}));
					await q(
						"UPDATE identity_projection SET revision=revision+1,assignments=?,attributes=? WHERE id='actor'",
						[JSON.stringify(assignments), JSON.stringify({ blockedParent: destinationParent.id })],
					);
					const incarnationId = String(
						(await q(`SELECT incarnation_id FROM ${tables.owner} WHERE resource_id=?`, [id]))
							.rows[0]?.incarnation_id,
					);
					return {
						resource: { type: "document", id },
						action: "move",
						incarnationId,
						idempotencyKey: `intent-${id}`,
						expectedVersion: "1",
						postVersion: "2",
						sourceParent,
						destinationParent,
					};
				},
				move: (input) => authority.withManagedMove(input),
				lookup: (input) => authority.lookupManagedMoveReceipt(input),
				async rollback(input) {
					rollbackInput = input;
					observedRollback = false;
					try {
						return await authority.withManagedMove(input);
					} catch (error) {
						if (!observedRollback) throw new Error("ROLLBACK_NOT_REACHED");
						throw error;
					} finally {
						rollbackInput = undefined;
					}
				},
				async state(input): Promise<DocumentMoveState> {
					const id = input.resource.id,
						row = (
							await q(
								"SELECT parent_id,version,title,CAST(rolebook_sharing_revision AS TEXT) AS revision FROM document WHERE id=?",
								[id],
							)
						).rows[0];
					const receipts = (
						await q(
							"SELECT receipt_id,result FROM move_receipt_v1 WHERE environment_id='move-v3' AND idempotency_key=?",
							[input.idempotencyKey],
						)
					).rows.map((r) => ({ receiptId: String(r.receipt_id), result: json(r.result) }));
					const events = (
						await q(
							"SELECT event_id,receipt_id,kind,payload FROM move_outbox_v1 WHERE environment_id='move-v3'",
						)
					).rows
						.map((r) => ({
							eventId: String(r.event_id),
							receiptId: String(r.receipt_id),
							kind: String(r.kind),
							payload: json(r.payload) as Readonly<Record<string, unknown>>,
						}))
						.filter((r) => (r.payload.resource as { id?: string } | undefined)?.id === id);
					return {
						row: row
							? {
									parentId: String(row.parent_id),
									version: String(row.version),
									revision: String(row.revision),
									title: String(row.title),
								}
							: null,
						owners: snapshot(
							(await q(`SELECT * FROM ${tables.owner} WHERE resource_id=?`, [id])).rows,
						),
						members: snapshot(
							(
								await q(`SELECT * FROM ${tables.member} WHERE resource_id=? ORDER BY subject_id`, [
									id,
								])
							).rows,
						),
						parents: snapshot(
							(
								await q("SELECT * FROM folder WHERE id=? OR id=? ORDER BY id", [
									input.sourceParent.id,
									input.destinationParent.id,
								])
							).rows,
						),
						receipts,
						events,
						audits: (
							await q(
								`SELECT 1 FROM ${tables.audit} WHERE resource_id=? AND action='resource.moved'`,
								[id],
							)
						).rows.length,
						lifecycle: (await q(`SELECT 1 FROM ${tables.lifecycle} WHERE resource_id=?`, [id])).rows
							.length,
					};
				},
				async setGeneration(eventId, generation) {
					await q("UPDATE move_outbox_v1 SET claim_generation=CAST(? AS BIGINT) WHERE event_id=?", [
						generation,
						eventId,
					]);
				},
				async recoveryState(): Promise<DocumentRecoverySnapshot> {
					return snapshot({
						outbox: (
							await q(
								"SELECT environment_id,event_id,receipt_id,kind,payload,created_at,CAST(claim_generation AS TEXT) AS claim_generation,lease_until,delivered_at FROM move_outbox_v1 ORDER BY event_id",
							)
						).rows,
						dead: (
							await q(
								"SELECT environment_id,event_id,CAST(generation AS TEXT) AS generation,reason,quarantined_at,requeued_at FROM move_dead_v1 ORDER BY event_id",
							)
						).rows,
						history: (
							await q(
								"SELECT environment_id,event_id,CAST(generation AS TEXT) AS generation,action_id,action,operator,reason,recorded_at FROM move_actions_v1 AS physical_history ORDER BY physical_history.event_id,physical_history.generation",
							)
						).rows.map((row) => ({
							environmentId: String(row.environment_id),
							eventId: String(row.event_id),
							generation: String(row.generation),
							actionId: String(row.action_id),
							action: String(row.action),
							operator: json(row.operator) as DocumentOperatorAction["operator"],
							reason: row.reason === null ? null : String(row.reason),
							recordedAt: (row.recorded_at as Date).toISOString(),
						})),
					});
				},
				async failTransition(token) {
					const faulty: typeof executor = {
						query: executor.query.bind(executor),
						transaction(options, operation) {
							return executor.transaction(options, (tx) =>
								operation({
									...tx,
									query(sql, values) {
										if (sql.startsWith("INSERT INTO") && sql.includes("actions_v1"))
											throw new Error("INJECTED_HISTORY_APPEND_FAILURE");
										return tx.query(sql, values);
									},
									transaction: tx.transaction.bind(tx),
								}),
							);
						},
					};
					return createPostgresProtectedWriteOutbox({
						executor: faulty,
						tablePrefix: "move",
						environmentId: "move-v3",
					}).quarantine(token, { reason: "must roll back" });
				},
				attributed,
				unattributed,
			},
			initialGeneration,
		);
		return { evidence, database: database };
	} finally {
		try {
			if (schemaCreated) await executor.query(`DROP SCHEMA ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}
}

export async function runDocumentMoves(connectionString: string) {
	const previous = await runDocumentWorkload(connectionString);
	const variants: Readonly<Record<string, unknown>>[] = [];
	const evidence = await collectDocumentMoveEvidence(async (generation) => {
		const result = await runDocumentMoveVariant(connectionString, generation);
		variants.push(result.database);
		return result.evidence;
	}, previous.lifecycle);
	return { evidence, database: { ...previous.database, variants } };
}
/** Independent v3 command boundary; v1/v2 entry points remain unchanged. */
export async function runDocumentMovesCommand(
	args: readonly string[],
	options: {
		readonly bunVersion?: string;
		readonly run?: typeof runDocumentMoves;
		readonly connectionString?: string;
	} = {},
) {
	try {
		if ((options.bunVersion ?? Bun.version) !== "1.4.3")
			throw new Error("This profile requires Bun 1.4.3");
		const allowed = [
			"--inject-move-effect",
			"--inject-history-effect",
			"--inject-history-extra",
			"--inject-history-missing",
			"--inject-stale-effect",
			"--inject-physical-missing",
			"--inject-physical-extra",
			"--inject-physical-corrupt",
		];
		if (
			args.some((a) => !allowed.includes(a)) ||
			args.filter((a) => a.startsWith("--inject-")).length > 1 ||
			args.filter((a) => a.startsWith("--driver=")).length > 1
		)
			throw new Error("Unknown or conflicting profile argument");
		const connectionString =
			options.connectionString ?? process.env.ROLEBOOK_POSTGRES_TEST_URL ?? "";
		if (!connectionString)
			throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required; conformance was not run");
		const observed = await (options.run ?? runDocumentMoves)(connectionString);
		let evidence = observed.evidence;
		if (args.includes("--inject-move-effect"))
			evidence = {
				...evidence,
				moves: evidence.moves.map((o) =>
					o.id === "MV-ALLOW"
						? {
								...o,
								after: {
									...o.after,
									row: {
										parentId: o.input.sourceParent.id,
										version: "2",
										revision: "1",
										title: "before",
									},
								},
							}
						: o,
				),
			};
		if (args.includes("--inject-history-effect"))
			evidence = {
				...evidence,
				history: {
					...evidence.history,
					actions: evidence.history.actions.map((a, index) =>
						index === 0 ? { ...a, operator: null, generation: "2" } : a,
					),
				},
			};
		if (args.includes("--inject-history-extra"))
			evidence = {
				...evidence,
				history: {
					...evidence.history,
					actions: [...evidence.history.actions, ...evidence.history.actions.slice(0, 1)],
				},
			};
		if (args.includes("--inject-history-missing"))
			evidence = {
				...evidence,
				history: { ...evidence.history, actions: evidence.history.actions.slice(1) },
			};
		if (args.includes("--inject-stale-effect"))
			evidence = {
				...evidence,
				history: {
					...evidence.history,
					stale: {
						...evidence.history.stale,
						"ack-old": {
							accepted: false,
							before: evidence.history.finalSnapshot,
							after: { ...evidence.history.finalSnapshot, outbox: [{ changed: true }] },
						},
					},
				},
			};
		if (args.some((arg) => arg.startsWith("--inject-physical-"))) {
			const corrupt = (run: typeof evidence.boundary): typeof evidence.boundary => {
				const original = run.history.finalSnapshot;
				const history = args.includes("--inject-physical-missing")
					? []
					: args.includes("--inject-physical-extra")
						? [...original.history, ...original.history.slice(0, 1)]
						: original.history.map((a, index) =>
								index === 0 ? { ...a, operator: null, generation: "1" } : a,
							);
				return { ...run, history: { ...run.history, finalSnapshot: { ...original, history } } };
			};
			evidence = { ...evidence, ...corrupt(evidence), boundary: corrupt(evidence.boundary) };
		}

		const violations = auditDocumentMoveWorkload(evidence);
		const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
		const sources = [
			"packages/sharing-postgres/conformance/document-moves.ts",
			"packages/sharing-postgres/src/mutation-journal.ts",
			"packages/sharing-postgres/src/managed-move.ts",
			"packages/sharing-postgres/src/protected-authority.ts",
			"packages/sharing-postgres/src/protected-write-outbox.ts",
			"dist/index.js",
			"packages/sharing/dist/index.js",
			"packages/sharing-testkit/src/document-moves.ts",
			"packages/sharing-testkit/src/document-lifecycle.ts",
			"packages/sharing-testkit/src/document-workload.ts",
			"docs/conformance/sharing-document-v3.md",
			"docs/conformance/sharing-capabilities-v3.md",
		];
		const sourceHashes = Object.fromEntries(
			sources.map((path) => [
				path,
				hash(readFileSync(new URL(`../../../${path}`, import.meta.url))),
			]),
		);
		return {
			exitCode: violations.length ? 1 : 0,
			stderr: "",
			stdout: JSON.stringify(
				{
					profile: documentMoveWorkload,
					sourceHashes,
					lockSha256: hash(readFileSync(new URL("../../../bun.lock", import.meta.url))),
					runtime: { bun: Bun.version, database: observed.database },
					negativeControl: args.filter((a) => a.startsWith("--inject-")),
					evidence,
					violations,
					admitted: violations.length === 0,
				},
				null,
				2,
			),
		};
	} catch (error) {
		return {
			exitCode: 1,
			stdout: "",
			stderr: JSON.stringify({
				admitted: false,
				harnessError: error instanceof Error ? error.message : String(error),
			}),
		};
	}
}
if (import.meta.main) {
	const result = await runDocumentMovesCommand(process.argv.slice(2));
	if (result.stdout) console.log(result.stdout);
	if (result.stderr) console.error(result.stderr);
	process.exitCode = result.exitCode;
}
