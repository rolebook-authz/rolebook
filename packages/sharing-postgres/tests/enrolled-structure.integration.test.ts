/**
 * Managed delete and managed move on hierarchy-enrolled tenants (PostgreSQL SERIALIZABLE), through
 * the public entry points: `enablePostgresInheritedReads`, `createPostgresHierarchyControl` and
 * `createPostgresProtectedWriteAdapter` with its `hierarchy` option. The shared contract owns the
 * cases; this file owns storage and the three adapter seams (a 40001 at the in-write journal
 * lookup, a delay and a pause before the final seal).
 */
import { describe, expect, test } from "bun:test";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	createDelegationGrantModel,
	createDelegationFactRegistry,
	generateListingCursorKey,
	type RestoreEpochAuthority,
} from "@rolebook/sharing";
import { createDelegationGrantService } from "@rolebook/sharing";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	hierarchyConfigurationGeneration,
	policyDigest,
	type PolicyStore,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { sharingInheritanceContractCommands } from "@rolebook/sharing-testkit";
import { Pool } from "pg";
import {
	type ProtectedStructureFixture,
	protectedStructureContract,
	protectedStructureOperator,
	protectedStructurePolicy,
	protectedStructureResources,
	protectedStructureTenants,
	PROTECTED_STRUCTURE_ROOTS,
	type Ref,
} from "../../sharing-testkit/prototypes/protected-structure/contract.js";
import {
	createPgExecutor,
	createPostgresDelegationMigrations,
	createPostgresDecisionEventMigrations,
	createPostgresHierarchyControl,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteAdapter,
	createPostgresSharingAdapter,
	enablePostgresInheritedReads,
	runPostgresHierarchyInventory,
} from "../src/index.js";
import { applyPostgresMigrations } from "../src/migrate.js";
import { createProtectedWriteMigrations } from "../src/protected-write-migrations.js";
import { sharingTables } from "../src/schema.js";
import { withSerializableRetry, type SerializablePostgresTransaction } from "../src/sql.js";
import { tracePool } from "./hierarchy-control-fixture.js";
import { createHierarchyFixture } from "./hierarchy-pg-harness.js";
import { postgresTestUrl } from "./postgres-gate.js";

const policy = definePolicy(protectedStructurePolicy as never);
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const EPOCH = "epoch-1";
const JOURNAL = "psw";
const isSeal = (sql: string) => sql.includes("WITH seal AS MATERIALIZED");

const remote = {
	async resolvePrincipal(): Promise<TenantPrincipal> {
		throw new Error("the generic identity adapter must not be reached");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};
/** The enrolled route never consults the protected writer's generic identity resolver. */
const hostile = {
	async resolvePrincipalInTransaction(): Promise<never> {
		throw new Error("the generic identity resolver must not run on the enrolled route");
	},
};

async function publish(store: PolicyStore) {
	const digest = policyDigest(policy);
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: actor },
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
	});
}

async function createFixture(
	options: { guardedOwner?: boolean } = {},
): Promise<ProtectedStructureFixture> {
	const fixture = await createHierarchyFixture(1);
	const [sql] = fixture.connections;
	if (!sql) throw new Error("connection");
	const schema = fixture.schema;
	await sql.unsafe(
		`ALTER TABLE project ADD COLUMN title text NOT NULL DEFAULT '', ADD COLUMN parent_id text`,
	);
	// `flat_parent_id` serves only the folder writer's flat move descriptor, never an enrolled move.
	await sql.unsafe(
		`ALTER TABLE folder ADD COLUMN title text NOT NULL DEFAULT '', ADD COLUMN flat_parent_id text`,
	);
	await sql.unsafe(`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 8,
		idleTimeoutMillis: 0,
		connectionTimeoutMillis: 5_000,
		options: `-c search_path=${schema},pg_catalog`,
	});
	const trace = tracePool(pool);
	const executor = createPgExecutor(pool);
	await applyPostgresMigrations(executor, createProtectedWriteMigrations({ tablePrefix: JOURNAL }));
	const delegationConfig = { schema, tablePrefix: "delegated" };
	for (const m of [
		...createPostgresDelegationMigrations(delegationConfig),
		...createPostgresDecisionEventMigrations(delegationConfig),
	])
		await executor.query(m.sql);
	const setIdentity: ProtectedStructureFixture["setIdentity"] = async (
		tenantId,
		subject,
		assignments,
		expiresAt,
	) => {
		await sql.unsafe(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $4::text::jsonb, '[]'::jsonb, '{}'::jsonb, $5::timestamptz)
ON CONFLICT (tenant_id, subject_type, id) DO UPDATE SET revision = identity_projection.revision + 1,
  assignments = EXCLUDED.assignments, expires_at = EXCLUDED.expires_at`,
			[
				tenantId,
				subject.type,
				subject.id,
				JSON.stringify(
					assignments.map(([role, resource, appliesTo]) => ({
						subject: { type: subject.type, id: subject.id },
						role,
						scope: { resource, appliesTo },
					})),
				),
				expiresAt?.toISOString() ?? null,
			],
		);
	};
	const tenants = [protectedStructureTenants.primary, protectedStructureTenants.secondary];
	for (const tenantId of tenants) {
		await fixture.seedBootstrap(tenantId);
		await setIdentity(tenantId, protectedStructureOperator, [
			["tenant_operator", { type: "tenant_admin", id: "admin" }, "self"],
			...PROTECTED_STRUCTURE_ROOTS.flatMap((id) =>
				(["self", "descendants"] as const).map(
					(appliesTo) => ["structure_admin", { type: "folder", id }, appliesTo] as const,
				),
			),
		]);
	}
	const store = createPostgresPolicyStore({ executor, schema });
	await publish(store);
	let forbidFlat = false;
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const adapterFor = (resource: typeof fixture.resource | typeof fixture.folderResource) =>
		createPostgresSharingAdapter({
			executor,
			resource: { ...resource, delegation: delegationConfig },
			lockEligibleSubjects: (input) => {
				if (forbidFlat) throw new Error("Unexpected flat eligibility fence");
				return projection.lockEligibleSubjects(input);
			},
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createPostgresPolicyFence({ schema }),
			pageIdentity: { source: remote, resolver: projection.identity },
		});
	const adapters = {
		folder: adapterFor(fixture.folderResource),
		document: adapterFor(fixture.resource),
	};
	const definition = defineSharing({
		policy,
		resources: {
			folder: { ...protectedStructureResources.folder, adapter: adapters.folder },
			document: {
				...protectedStructureResources.document,
				...(options.guardedOwner && { ownershipRole: "guarded_owner" }),
				adapter: adapters.document,
			},
		} as never,
	});
	const commands = sharingInheritanceContractCommands as never;
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "structure",
		definition,
		commands,
	});
	enablePostgresInheritedReads({
		definition,
		commands,
		configurationGeneration,
		authorityEpoch: EPOCH,
		identity: projection,
		bootstrap: fixture.bootstrap,
	});
	const sharing = await createVersionedSharing({
		definition,
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
	} as never);
	const control = createPostgresHierarchyControl({
		sharing: sharing as never,
		policy,
		commands,
		bootstrap: fixture.bootstrap,
		authorityEpoch: EPOCH,
		configurationGeneration,
		serializableRetry: { attempts: 3, backoffMs: () => 0 },
	});
	for (const tenantId of tenants) {
		const as = control.forTenant({ tenantId, actor: protectedStructureOperator });
		expect(await as.enroll({ idempotencyKey: `enroll-${tenantId}` })).toMatchObject({
			status: "enrolled",
		});
		let inventory: { readonly status: string } = { status: "progress" };
		for (let batch = 0; batch < 20 && inventory.status === "progress"; batch += 1)
			inventory = await runPostgresHierarchyInventory(control, tenantId);
		expect(inventory).toMatchObject({ status: "complete" });
		expect(await as.activate({ idempotencyKey: `activate-${tenantId}` })).toMatchObject({
			status: "activated",
		});
	}
	const columns = async (table: string) =>
		(
			(await sql.unsafe(
				`SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
				[`${schema}.${table}`],
			)) as { attname: string }[]
		).map((row) => row.attname);
	const folderColumns = await columns("folder");
	const documentColumns = await columns("project");
	/** The folder writer also carries a flat descriptor (its parent: the bootstrap table). */
	const flatMove = {
		parentIdColumn: "flat_parent_id",
		parent: {
			resourceType: "tenant_admin",
			schema,
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
			userColumns: ["workspace_id", "id", "version", "incarnation"],
			fields: [],
		},
		sourceAction: "remove",
		destinationAction: "add",
	};
	// A second Sharing instance over the same definition, adapters and store, with its own control.
	const otherSharing = await createVersionedSharing({
		definition,
		identity: remote,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
	} as never);
	const otherControl = createPostgresHierarchyControl({
		sharing: otherSharing as never,
		policy,
		commands,
		bootstrap: fixture.bootstrap,
		authorityEpoch: EPOCH,
		configurationGeneration,
	});
	const permissions = [
		"document:delete",
		"document:move",
		"document:manage",
		"folder:move",
		"folder:remove",
		"folder:add",
		"folder:manage",
	];
	const service = createDelegationGrantService({
		receivingAudience: "writes",
		registry: createDelegationFactRegistry({ version: "v1", entries: [] }),
		model: createDelegationGrantModel({
			delegableOperations: (
				[
					"protected.update",
					"managed.update",
					"managed.updates",
					"managed.delete",
					"managed.move",
				] as const
			).flatMap((profile) => permissions.map((permission) => ({ profile, permission }))),
		}),
	});
	const source: RestoreEpochAuthority = {
		async admitLease({ authority }) {
			return {
				authority,
				epochSequence: "1",
				generation: "1",
				restoreEpoch: EPOCH,
				observedAtMs: 0,
				expiresAtMs: 253402300799999,
			};
		},
	};
	const delegatedAttempts = {
		source,
		key: generateListingCursorKey(),
		application: "tests",
		authoritySet: "sharing",
		now: Date.now,
	};
	const resolveAnchor = async (tx: SerializablePostgresTransaction, tenantId: string, ref: Ref) => {
		const table = tablesOf(ref).owner;
		const row = (
			await tx.query(`SELECT incarnation_id FROM ${table} WHERE tenant_id=$1 AND resource_id=$2`, [
				tenantId,
				ref.id,
			])
		).rows[0];
		return typeof row?.incarnation_id === "string"
			? { incarnationId: row.incarnation_id }
			: undefined;
	};
	const delegatedWriteAuthority = { service, resolveAnchor };
	const documentWriter = (
		changes: {
			readonly authorityEpoch?: string;
			readonly unmanaged?: boolean;
			readonly control?: unknown;
			readonly flatMove?: boolean;
		} = {},
	) =>
		createPostgresProtectedWriteAdapter({
			delegatedAttempts,
			delegatedWriteAuthority,
			adapter: adapters.document,
			sharing: sharing as never,
			identity: hostile,
			environmentId: "structure",
			authorityEpoch: changes.authorityEpoch ?? EPOCH,
			journalPrefix: JOURNAL,
			maxLifetimeMs: 20_000,
			...(changes.unmanaged
				? {}
				: {
						managed: {
							target: { schema, table: "project", userColumns: documentColumns },
							fields: [{ field: "title", column: "title", codec: "text" as const }],
						},
					}),
			...(changes.flatMove ? { managedMove: { ...flatMove, parentIdColumn: "parent_id" } } : {}),
			hierarchy: { control: (changes.control ?? control) as never, parentIdColumn: "parent_id" },
		});
	const documentWithFlatMove = documentWriter({ flatMove: true });
	const writers = {
		folder: createPostgresProtectedWriteAdapter({
			delegatedAttempts,
			delegatedWriteAuthority,
			adapter: adapters.folder,
			sharing: sharing as never,
			identity: hostile,
			environmentId: "structure",
			authorityEpoch: EPOCH,
			journalPrefix: JOURNAL,
			maxLifetimeMs: 20_000,
			managed: {
				target: { schema, table: "folder", userColumns: folderColumns },
				fields: [{ field: "title", column: "title", codec: "text" }],
			},
			managedMove: flatMove,
			hierarchy: { control },
		}),
		document: documentWriter(),
	};
	const table = (ref: Ref) => (ref.type === "document" ? "project" : "folder");
	const tablesOf = (ref: Ref) =>
		sharingTables(ref.type === "document" ? fixture.resource : fixture.folderResource);
	/** Statement seams: each is consulted before every statement on the fixture pool. */
	const seams: ((text: string) => Promise<void> | void)[] = [];
	trace.hook = async (text) => {
		for (const seam of seams.slice()) await seam(text.trim());
	};
	const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
	const once = (match: (sql: string) => boolean, run: () => Promise<void>) => {
		const seam = async (text: string) => {
			if (!match(text)) return;
			seams.splice(seams.indexOf(seam), 1);
			await run();
		};
		seams.push(seam);
	};
	return {
		forbidFlatEligibility(forbidden) {
			forbidFlat = forbidden;
		},
		async admissionState(tenantId) {
			return String(
				(
					await sql.unsafe(`SELECT state FROM ${fixture.tables.admission} WHERE tenant_id=$1`, [
						tenantId,
					])
				)[0]?.state,
			);
		},
		async setOwner(tenantId, ref, subject) {
			await sql.unsafe(
				`UPDATE ${schema}.${tablesOf(ref).owner} SET subject_type=$1,subject_id=$2 WHERE tenant_id=$3 AND resource_id=$4`,
				[subject.type, subject.id, tenantId, ref.id],
			);
		},
		async installDestinationDeny() {
			await sql.unsafe(`CREATE FUNCTION ${schema}.change_destination_grant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 UPDATE ${schema}.${tablesOf({ type: "folder", id: "f2" }).member} SET role='no_move' WHERE tenant_id=NEW.tenant_id AND resource_id='f2' AND subject_id='agent';
 RETURN NEW; END $$`);
			await sql.unsafe(
				`CREATE TRIGGER destination_deny AFTER UPDATE OF parent_id ON ${fixture.tables.link} FOR EACH ROW EXECUTE FUNCTION ${schema}.change_destination_grant()`,
			);
		},
		async updateVersion(tx, tenantId, ref) {
			await tx.query("UPDATE project SET version='v2' WHERE workspace_id=$1 AND id=$2", [
				tenantId,
				ref.id,
			]);
			return { updated: true };
		},
		async issueWrite(tenantId, subject, actor, anchors, profile) {
			return withSerializableRetry(executor, async (tx) => {
				const store = adapters.document.delegation;
				if (!store) throw new Error("Missing delegation store");
				const session = await store.grantSession(tx);
				const now = await session.sealInstant();
				const bounds = [];
				for (const resource of anchors) {
					const resolved = await resolveAnchor(tx, tenantId, resource);
					if (!resolved) throw new Error("Missing anchor");
					bounds.push({ resource, ...resolved, appliesTo: "descendants" });
				}
				const result = await service.issueRoot({
					session,
					tenantId,
					trustedActor: subject,
					dispatch: { mode: "direct" },
					eligible: async () => true,
					policy,
					resolveAnchor: (ref) => resolveAnchor(tx, tenantId, ref),
					request: {
						delegate: actor,
						audience: "writes",
						maxOnwardHops: 0,
						bounds: {
							operations: permissions.map((permission) => ({
								profile,
								permission,
								fields: { resourceWide: true, exact: ["title"] },
							})),
							anchors: bounds,
							modes: ["write"],
							notBefore: now - 1,
							expiresAt: now + 60000,
						},
					},
				});
				if (!result.ok) throw new Error(result.reason);
				return {
					dispatch: {
						mode: "delegated",
						actor,
						representedSubject: subject,
						grantId: result.grant.id,
						audience: "writes",
					},
				};
			});
		},
		async create(tenantId, resource, parent) {
			const result = await control
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.structure.create({
					resource,
					parent,
					occurredAt: new Date(),
					async createResource(tx) {
						await tx.query(
							resource.type === "document"
								? `INSERT INTO ${schema}.project (workspace_id, id, version, parent_id) VALUES ($1, $2, 'v1', $3)`
								: `INSERT INTO ${schema}.folder (workspace_id, id, version) VALUES ($1, $2, 'v1')`,
							resource.type === "document"
								? [tenantId, resource.id, parent?.id ?? null]
								: [tenantId, resource.id],
						);
						return "applied";
					},
				});
			if (result.status !== "applied")
				throw new Error(`create ${resource.id}: ${JSON.stringify(result)}`);
		},
		async grant(tenantId, scope, subject, role, expiresAt) {
			// The grantee must be an eligible subject of the local projection.
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL) ON CONFLICT DO NOTHING`,
				[tenantId, subject.type, subject.id],
			);
			const result = await sharing
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.execute({
					kind: "grantRole",
					resource: scope,
					subject,
					role,
					...(expiresAt ? { expiresAt } : {}),
					idempotencyKey: crypto.randomUUID(),
				} as never);
			if (!result.ok) throw new Error(`grant: ${JSON.stringify(result)}`);
		},
		async revoke(tenantId, scope, subject) {
			const result = await sharing
				.forTenant({ tenantId, actor: protectedStructureOperator })
				.execute({
					kind: "revokeMember",
					resource: scope,
					subject,
					idempotencyKey: crypto.randomUUID(),
				} as never);
			if (!result.ok) throw new Error(`revoke: ${JSON.stringify(result)}`);
		},
		setIdentity,
		writer: (type, tenantId, actor) => writers[type].forScope({ tenantId, actor }) as never,
		async link(tenantId, ref) {
			const rows = (await sql.unsafe(
				`SELECT parent_type, parent_id, subtree_height FROM ${fixture.tables.link} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, ref.type, ref.id],
			)) as { parent_type: string | null; parent_id: string | null; subtree_height: number }[];
			const row = rows[0];
			if (!row) return undefined;
			return {
				parent:
					row.parent_type === null ? null : { type: row.parent_type, id: String(row.parent_id) },
				height: Number(row.subtree_height),
			};
		},
		async row(tenantId, ref) {
			const rows = (await sql.unsafe(
				`SELECT version, ${ref.type === "document" ? "parent_id" : "NULL::text AS parent_id"}, rolebook_sharing_revision::text AS revision FROM ${schema}.${table(ref)} WHERE workspace_id = $1 AND id = $2`,
				[tenantId, ref.id],
			)) as { version: string; parent_id: string | null; revision: string }[];
			const row = rows[0];
			return row
				? { version: row.version, parentId: row.parent_id, sharingRevision: row.revision }
				: undefined;
		},
		async incarnation(tenantId, ref) {
			const rows = (await sql.unsafe(
				`SELECT incarnation_id FROM ${schema}.${tablesOf(ref).owner} WHERE tenant_id = $1 AND resource_id = $2`,
				[tenantId, ref.id],
			)) as { incarnation_id: string }[];
			return String(rows[0]?.incarnation_id);
		},
		async liveSharingRows(tenantId, ref) {
			let count = 0;
			const tables = tablesOf(ref);
			for (const name of [tables.owner, tables.member, tables.invitation, tables.idempotency]) {
				const rows = (await sql.unsafe(
					`SELECT count(*)::int AS n FROM ${schema}.${name} WHERE tenant_id = $1 AND resource_id = $2`,
					[tenantId, ref.id],
				)) as { n: number }[];
				count += Number(rows[0]?.n ?? 0);
			}
			return count;
		},
		async receipts(tenantId) {
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM ${schema}.${JOURNAL}_receipt_v1 WHERE scope_id = $1`,
				[tenantId],
			)) as { n: number }[];
			return Number(rows[0]?.n ?? 0);
		},
		async outbox(tenantId) {
			return (await sql.unsafe(
				`SELECT o.kind, o.payload FROM ${schema}.${JOURNAL}_outbox_v1 o JOIN ${schema}.${JOURNAL}_receipt_v1 r ON r.environment_id = o.environment_id AND r.receipt_id = o.receipt_id WHERE r.scope_id = $1 ORDER BY o.created_at, o.event_id`,
				[tenantId],
			)) as { kind: string; payload: unknown }[];
		},
		failNextWriteSeal(pauseMs) {
			let failedAt = 0;
			once(isSeal, async () => {
				await sleep(pauseMs);
				failedAt = Date.now();
				throw Object.assign(new Error("could not serialize access"), { code: "40001" });
			});
			return { fired: () => failedAt > 0, failedAt: () => failedAt };
		},
		beforeNextWrite(action) {
			let begins = 0;
			let settle!: () => void;
			const settled = new Promise<void>((resolve) => {
				settle = resolve;
			});
			// The preliminary read's BEGIN is the first; the write transaction's is the second.
			once(
				(text) => text.startsWith("BEGIN") && ++begins === 2,
				async () => {
					try {
						await action();
					} finally {
						settle();
					}
				},
			);
			return settled;
		},
		async corruptHeight(tenantId, ref, height) {
			await sql.unsafe(
				`UPDATE ${fixture.tables.link} SET subtree_height = $4 WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, ref.type, ref.id, height],
			);
		},
		construct(variant) {
			if (variant === "bound") return documentWriter();
			if (variant === "epoch") return documentWriter({ authorityEpoch: "epoch-other" });
			if (variant === "unmanaged") return documentWriter({ unmanaged: true });
			if (variant === "foreign-sharing") return documentWriter({ control: otherControl });
			return documentWriter({ control: {} });
		},
		folderHasFlatMove: true,
		writerWithFlatMove: (tenantId, actor) =>
			documentWithFlatMove.forScope({ tenantId, actor }) as never,
		delayBeforeSeal(ms) {
			once(isSeal, () => sleep(ms));
		},
		holdBeforeSeal() {
			let reach!: () => void;
			let release!: () => void;
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			once(isSeal, async () => {
				reach();
				await released;
			});
			return { reached, release };
		},
		async close() {
			await pool.end();
			await fixture.close();
		},
	};
}

const suite = postgresTestUrl ? describe : describe.skip;

suite("enrolled managed delete and move (PostgreSQL)", () => {
	for (const contractCase of protectedStructureContract({ create: createFixture }))
		test(contractCase.name, () => contractCase.run(), 120_000);
});
