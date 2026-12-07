import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	type ImportAuthorityFence,
	type ImportChunkCommand,
	type ImportSession,
	writeSharingImport,
} from "../src/internal/sharing-import.js";
import { exerciseImport } from "./import-contract.js";

test("the shared SQL writer seals operator authority and commits receipts with effects", async () => {
	using db = new Database(":memory:");
	db.exec(`CREATE TABLE app(tenant,id,revision); INSERT INTO app VALUES('org','book',0),('org','other',0);
	CREATE TABLE owner(tenant_id,resource_id,subject_type,subject_id,created_at,created_by_type,created_by_id,incarnation_id);
	CREATE TABLE member(tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at);
	CREATE TABLE invitation(tenant_id,resource_id); CREATE TABLE idempotency(tenant_id,resource_id);
	CREATE TABLE floor(tenant_id,resource_id,sharing_revision);
	CREATE TABLE audit(tenant_id,resource_id,event_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id,source,plan_digest);
	CREATE TABLE receipt(tenant_id,actor_type,actor_id,import_id,operation,chunk_index,chunk_digest,plan_digest,digest,receipt,PRIMARY KEY(tenant_id,actor_type,actor_id,import_id,operation,chunk_index));`);
	const session: ImportSession<Database> = {
		transaction: db,
		tables: {
			resourceTable: "app",
			tenantColumn: "tenant",
			idColumn: "id",
			revisionColumn: "revision",
			ownerTable: "owner",
			memberTable: "member",
			invitationTable: "invitation",
			idempotencyTable: "idempotency",
			revisionFloorTable: "floor",
			auditTable: "audit",
		},
		receiptTable: "receipt",
		resourceType: "document",
		groupSubjectTypes: new Set(["team"]),
		timestamp: Date.parse,
		now: async () => new Date().toISOString(),
		barrier: async () => {},
		policyFence: async () => true,
		lock: async (_, subjects) => subjects.every((s) => s.id !== "ineligible"),
		query: async (sql, values) => ({
			rows: db.query(sql).all(...values) as Record<string, unknown>[],
		}),
	};
	async function run(
		input: ImportChunkCommand,
		fence: ImportAuthorityFence<Database>,
		reverse: boolean,
	) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = await writeSharingImport(session, input, fence, reverse);
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}
	await exerciseImport(
		(cmd, fence) => run(cmd, fence, false),
		(cmd, fence) => run(cmd, fence, true),
		async (n) => {
			db.query("UPDATE app SET revision=?").run(n);
		},
		async (cmd, fence) => {
			for (const table of ["member", "invitation", "floor"]) {
				db.exec(`INSERT INTO ${table}(tenant_id,resource_id) VALUES('org','book')`);
				try {
					await expect(run(cmd, fence, false)).rejects.toThrow("CONFLICT");
				} finally {
					db.exec(`DELETE FROM ${table}`);
				}
			}
			const { policyFence: _policy, ...unfenced } = session;
			await expect(writeSharingImport(unfenced, cmd, fence, false)).rejects.toThrow("CONFLICT");
			await expect(
				writeSharingImport(
					session,
					cmd,
					async (tx, tenant, actor) => {
						const live = await fence(tx, tenant, actor);
						return {
							...live,
							unrelatedAssignments: [
								{ resourceId: "book", subject: { type: "user", id: "reader" }, expiresAt: null },
							] as unknown as typeof live.unrelatedAssignments,
						};
					},
					false,
				),
			).rejects.toThrow("CONFLICT");
		},
	);

	// An unfenced static adapter accepts plans that omit expectedPolicy.
	db.exec(
		"DELETE FROM owner; DELETE FROM member; DELETE FROM floor; DELETE FROM audit; DELETE FROM receipt; UPDATE app SET revision=0;",
	);
	const { createHash } = await import("node:crypto");
	const { canonicalValueJson } = await import("@rolebook/core");
	const hash = (value: unknown) =>
		createHash("sha256").update(canonicalValueJson(value)).digest("hex");
	const { policyFence: _staticPolicy, ...staticSession } = session;
	const staticPolicy = {
		version: "one",
		resources: { tenant: { actions: ["import"] }, document: { actions: ["read"] } },
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			importer: { scope: "tenant", rules: [{ effect: "allow", permission: "tenant:import" }] },
		},
	} as const;
	const staticConfig = {
		tenantId: "org",
		resourceType: "document",
		memberRoles: { reader: "reader" },
		ownershipRole: "owner",
		groupSubjectTypes: ["team"],
		inheritingTypes: [],
		governedTypes: [],
		configurationDigest: "a".repeat(64),
		configurationGeneration: "1",
		policyVersion: "one",
		policyDigest: "b".repeat(64),
		customRoleRevisions: {},
		restoreEpoch: "first",
		policy: staticPolicy,
	};
	const staticBody = {
		tenantId: "org",
		resourceType: "document",
		resourceId: "book",
		owner: { type: "user", id: "owner" },
		ownerDenies: [],
		members: [],
	};
	const staticChunkDigest = hash(staticBody);
	const staticManifest = {
		importId: "static-run",
		ownershipRole: "owner",
		groupSubjectTypes: ["team"],
		acknowledgeGroupDenies: false,
		tenantId: "org",
		restoreEpoch: "first",
		resourceType: "document",
		configurationDigest: hash(staticConfig),
		assignmentsDigest: hash([]),
		chunks: [staticChunkDigest],
	};
	const staticPlanDigest = hash(staticManifest);
	const staticCmd: ImportChunkCommand = {
		importId: "static-run",
		operator: { type: "user", id: "operator" },
		planDigest: staticPlanDigest,
		manifest: staticManifest,
		chunkIndex: 0,
		chunk: { body: staticBody, chunkDigest: staticChunkDigest },
	};
	const staticFence: ImportAuthorityFence<Database> = async () => ({
		reviewedPlanDigest: staticPlanDigest,
		binding: {
			subject: { type: "user", id: "operator" },
			assignments: [
				{
					subject: { type: "user", id: "operator" },
					role: "importer",
					scope: { resource: { type: "tenant", id: "org" }, appliesTo: "self" as const },
				},
			],
		},
		configuration: staticConfig,
		unrelatedAssignments: [],
		authorityExpiresAt: null,
	});
	// A fenced adapter refuses a plan that omits expectedPolicy; a static adapter accepts it.
	await expect(writeSharingImport(session, staticCmd, staticFence, false)).rejects.toThrow(
		"CONFLICT",
	);
	const staticResult = await writeSharingImport(staticSession, staticCmd, staticFence, false);
	expect(staticResult.replayed).toBe(false);
});
