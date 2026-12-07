import { HierarchyUnavailableError, validOpaqueId } from "@rolebook/sharing";
import {
	addCounter,
	canonicalParentSetRevision,
	structuralGraphCorrupt,
	type GroupGraphAdmissionRow,
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupGraphProfile,
	type GroupGraphRepairCursor,
	type GroupGraphRepairProgress,
	type GroupGraphStore,
	captureGroupGraphProfile,
	captureGroupGraphRepairProgress,
	validBootstrapDescriptorDigest,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	addMissingColumnSql,
	createMissingIndexSql,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
} from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow, SqlValue } from "./sql.js";

/**
 * PostgreSQL nested-team graph relations and the store the shared planner writes through.
 * Table names are qualified with the B+C control schema. Height columns are unconstrained
 * integers: repair resets arbitrary caches, and no CHECK pretends a forged height is impossible.
 */

const INT64 = 9223372036854775807n;

function dollar(value: string): string {
	if (value.includes("$rb$")) throw new Error("profile id cannot be embedded");
	return `$rb$${value}$rb$`;
}

function asText(value: unknown): string | undefined {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
	if (typeof value === "bigint") return value.toString();
	return undefined;
}

function asInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value)) return value;
	if (
		typeof value === "bigint" &&
		value <= BigInt(Number.MAX_SAFE_INTEGER) &&
		value >= BigInt(Number.MIN_SAFE_INTEGER)
	)
		return Number(value);
	if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) {
		const parsed = Number(value);
		return Number.isSafeInteger(parsed) ? parsed : undefined;
	}
	return undefined;
}

/** A height the planner can treat as a cache, or `NaN` when the stored integer is outside that domain. */
function cacheHeight(value: unknown): number {
	const parsed = asInt(value);
	return parsed !== undefined && parsed >= 0 ? parsed : Number.NaN;
}

/** Migrations for Gg, nodes, edges and repair progress. Appended to the control profile. */
export function createPostgresGroupGraphMigrations(
	tables: HierarchyControlTableNames,
): readonly ResourceSharingMigration[] {
	const graph = quoteIdentifier(tables.groupGraph);
	const node = quoteIdentifier(tables.groupNode);
	const edge = quoteIdentifier(tables.groupEdge);
	const repair = quoteIdentifier(tables.groupRepair);
	const names = tables.names;
	const high = `${names.groupEdge}_high`;
	const profile = tables.profileId;
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.groupGraph}`,
			sql: `CREATE TABLE IF NOT EXISTS ${graph} (
  tenant_id text PRIMARY KEY CHECK (char_length(tenant_id) BETWEEN 1 AND 128),
  profile_id text NOT NULL CHECK (profile_id = ${dollar(profile)}),
  team_type text NOT NULL CHECK (char_length(team_type) BETWEEN 1 AND 128),
  state text NOT NULL CHECK (state IN ('active', 'quarantined')),
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation >= 0),
  lock_token bigint NOT NULL CHECK (lock_token > 0),
  structural_allocator bigint NOT NULL CHECK (structural_allocator >= 0),
  bootstrap_descriptor text NOT NULL CHECK (char_length(bootstrap_descriptor) = 71 AND bootstrap_descriptor LIKE 'sha256:%'),
  bootstrap_type text NOT NULL CHECK (char_length(bootstrap_type) BETWEEN 1 AND 128),
  bootstrap_id text NOT NULL CHECK (char_length(bootstrap_id) BETWEEN 1 AND 128),
  bootstrap_incarnation text NOT NULL CHECK (char_length(bootstrap_incarnation) BETWEEN 1 AND 128),
  policy_store_id text NOT NULL CHECK (char_length(policy_store_id) BETWEEN 1 AND 256),
  control_binding_id text NOT NULL CHECK (char_length(control_binding_id) BETWEEN 1 AND 128),
  normal_binding_id text NOT NULL CHECK (char_length(normal_binding_id) BETWEEN 1 AND 128),
  control_configuration text NOT NULL CHECK (char_length(control_configuration) = 71 AND control_configuration LIKE 'sha256:%'),
  identity_stability text NOT NULL CHECK (identity_stability IN ('registry_incarnation', 'ids_never_reused'))
);
${addMissingColumnSql(graph, "control_configuration", "text NOT NULL DEFAULT ''")}
${existingTableShapeSql(
	tables.groupGraph,
	[
		["tenant_id", "text", true],
		["profile_id", "text", true],
		["team_type", "text", true],
		["state", "text", true],
		["lifecycle_generation", "bigint", true],
		["lock_token", "bigint", true],
		["structural_allocator", "bigint", true],
		["bootstrap_descriptor", "text", true],
		["bootstrap_type", "text", true],
		["bootstrap_id", "text", true],
		["bootstrap_incarnation", "text", true],
		["policy_store_id", "text", true],
		["control_binding_id", "text", true],
		["normal_binding_id", "text", true],
		["control_configuration", "text", true],
		["identity_stability", "text", true],
	],
	["tenant_id"],
	[],
	undefined,
	false,
)}`,
		},
		{
			name: `hierarchy-control:${tables.groupNode}`,
			sql: `CREATE TABLE IF NOT EXISTS ${node} (
  tenant_id text NOT NULL REFERENCES ${graph} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  group_type text NOT NULL CHECK (char_length(group_type) BETWEEN 1 AND 128),
  group_id text NOT NULL CHECK (char_length(group_id) BETWEEN 1 AND 128),
  down integer NOT NULL,
  parent_set_revision bigint NOT NULL CHECK (parent_set_revision > 0),
  registry_incarnation text CHECK (registry_incarnation IS NULL OR char_length(registry_incarnation) BETWEEN 1 AND 128),
  PRIMARY KEY (tenant_id, group_type, group_id)
);
${existingTableShapeSql(
	tables.groupNode,
	[
		["tenant_id", "text", true],
		["group_type", "text", true],
		["group_id", "text", true],
		["down", "integer", true],
		["parent_set_revision", "bigint", true],
		["registry_incarnation", "text", false],
	],
	["tenant_id", "group_type", "group_id"],
	[],
	undefined,
	false,
)}`,
		},
		{
			name: `hierarchy-control:${tables.groupEdge}`,
			sql: `CREATE TABLE IF NOT EXISTS ${edge} (
  tenant_id text NOT NULL,
  child_type text NOT NULL CHECK (char_length(child_type) BETWEEN 1 AND 128),
  child_id text NOT NULL CHECK (char_length(child_id) BETWEEN 1 AND 128),
  parent_type text NOT NULL CHECK (char_length(parent_type) BETWEEN 1 AND 128),
  parent_id text NOT NULL CHECK (char_length(parent_id) BETWEEN 1 AND 128),
  child_down integer NOT NULL,
  PRIMARY KEY (tenant_id, child_type, child_id, parent_type, parent_id),
  CONSTRAINT ${quoteIdentifier(`${names.groupEdge}_child_fk`)} FOREIGN KEY (tenant_id, child_type, child_id)
    REFERENCES ${node} (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT ${quoteIdentifier(`${names.groupEdge}_parent_fk`)} FOREIGN KEY (tenant_id, parent_type, parent_id)
    REFERENCES ${node} (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
${createMissingIndexSql(edge, high, "(tenant_id, parent_type, parent_id, child_down DESC, child_type, child_id)")}
${existingTableShapeSql(
	tables.groupEdge,
	[
		["tenant_id", "text", true],
		["child_type", "text", true],
		["child_id", "text", true],
		["parent_type", "text", true],
		["parent_id", "text", true],
		["child_down", "integer", true],
	],
	["tenant_id", "child_type", "child_id", "parent_type", "parent_id"],
	[
		[
			high,
			["tenant_id", "parent_type", "parent_id", "child_down", "child_type", "child_id"],
			["child_down"],
		],
	],
	undefined,
	false,
)}`,
		},
		{
			name: `hierarchy-control:${tables.groupRepair}`,
			sql: `CREATE TABLE IF NOT EXISTS ${repair} (
  tenant_id text PRIMARY KEY REFERENCES ${graph} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation >= 0),
  structural_allocator bigint NOT NULL CHECK (structural_allocator >= 0),
  phase text NOT NULL CHECK (phase IN ('reset_nodes', 'reset_edges', 'pass_nodes', 'pass_edges', 'verify_nodes', 'verify_edges', 'complete', 'failed')),
  pass integer NOT NULL CHECK (pass BETWEEN 0 AND 5),
  cursor_json text,
  finding_json text,
  CHECK ((phase = 'failed') = (finding_json IS NOT NULL)),
  CHECK (cursor_json IS NULL OR char_length(cursor_json) BETWEEN 2 AND 2048)
);
${existingTableShapeSql(
	tables.groupRepair,
	[
		["tenant_id", "text", true],
		["lifecycle_generation", "bigint", true],
		["structural_allocator", "bigint", true],
		["phase", "text", true],
		["pass", "integer", true],
		["cursor_json", "text", false],
		["finding_json", "text", false],
	],
	["tenant_id"],
	[],
	undefined,
	false,
)}`,
		},
	]);
}

/** Profile id is the B+C qualified id when it fits an opaque id. Longer ids refuse; they are not hashed. */
export function postgresGroupGraphProfile(
	tables: HierarchyControlTableNames,
	tenantId: string,
	teamType: string,
	identityStability: GroupGraphProfile["identityStability"],
): GroupGraphProfile | null {
	return captureGroupGraphProfile({
		tenantId,
		profileId: tables.profileId,
		groupType: teamType,
		identityStability,
	});
}

export function assertGraphDescriptor(descriptor: string): void {
	if (!validBootstrapDescriptorDigest(descriptor))
		throw new HierarchyUnavailableError("profile_unbound");
}

/**
 * After hierarchy enrollment in the same transaction: a pre-existing Gg must share the bootstrap
 * descriptor, and the admission protocol floor becomes 2 so protocol-1 readers refuse.
 */
export async function alignEnrolledGraphProtocol(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
	descriptor: string | undefined,
): Promise<void> {
	const graph = quoteIdentifier(tables.groupGraph);
	const admission = quoteIdentifier(tables.admission);
	let row: SqlRow | undefined;
	try {
		row = (
			await tx.query<SqlRow>(
				`SELECT bootstrap_descriptor FROM ${graph} WHERE tenant_id = $1 FOR UPDATE`,
				[tenantId],
			)
		).rows[0];
	} catch (error) {
		if (sqlState(error, "42P01")) return;
		throw error;
	}
	if (!row) return;
	if (descriptor === undefined || row.bootstrap_descriptor !== descriptor)
		throw new HierarchyUnavailableError("profile_mismatch");
	await tx.query(
		`UPDATE ${admission} SET protocol_floor = GREATEST(protocol_floor, 2) WHERE tenant_id = $1`,
		[tenantId],
	);
}

function sqlState(error: unknown, code: string): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
		if ("code" in current && (current as { code?: unknown }).code === code) return true;
		current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
	}
	return false;
}

const ADMISSION_SQL = `tenant_id, profile_id, team_type, state, lifecycle_generation::text AS lifecycle_generation,
  lock_token::text AS lock_token, structural_allocator::text AS structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability`;

function decodeAdmission(
	row: SqlRow,
	profile: GroupGraphProfile,
): GroupGraphAdmissionRow | "malformed" | "profile_mismatch" {
	const lifecycle = asText(row.lifecycle_generation);
	const lock = asText(row.lock_token);
	const allocator = asText(row.structural_allocator);
	const bootstrapType = asText(row.bootstrap_type);
	const bootstrapId = asText(row.bootstrap_id);
	const bootstrapIncarnation = asText(row.bootstrap_incarnation);
	const policyStoreId = asText(row.policy_store_id);
	const controlBindingId = asText(row.control_binding_id);
	const normalBindingId = asText(row.normal_binding_id);
	const configurationId = asText(row.control_configuration);
	const state = row.state === "active" || row.state === "quarantined" ? row.state : undefined;
	const stability =
		row.identity_stability === "registry_incarnation" ||
		row.identity_stability === "ids_never_reused"
			? row.identity_stability
			: undefined;
	const teamType = validOpaqueId(row.team_type) ? row.team_type : undefined;
	// Tenant, profile id, counters, and an ill-formed team type or stability code are structural.
	// A well-formed team type or stability that names a different configured profile is not.
	if (
		row.tenant_id !== profile.tenantId ||
		row.profile_id !== profile.profileId ||
		!teamType ||
		!stability ||
		!state ||
		!lifecycle ||
		!lock ||
		!allocator ||
		typeof row.bootstrap_descriptor !== "string" ||
		!bootstrapType ||
		!bootstrapId ||
		!bootstrapIncarnation ||
		!policyStoreId ||
		!controlBindingId ||
		!normalBindingId ||
		!validBootstrapDescriptorDigest(configurationId)
	)
		return "malformed";
	if (teamType !== profile.groupType || stability !== profile.identityStability)
		return "profile_mismatch";
	return Object.freeze({
		tenantId: profile.tenantId,
		profileId: profile.profileId,
		teamType,
		state,
		lifecycleGeneration: lifecycle,
		lockToken: lock,
		structuralAllocator: allocator,
		bootstrapDescriptor: row.bootstrap_descriptor,
		identityStability: stability,
		control: Object.freeze({
			bootstrapType,
			bootstrapId,
			bootstrapIncarnation,
			policyStoreId,
			controlBindingId,
			normalBindingId,
			configurationId,
		}),
	});
}

function admissionFrom(row: SqlRow, profile: GroupGraphProfile): GroupGraphAdmissionRow {
	const decoded = decodeAdmission(row, profile);
	if (decoded === "profile_mismatch") throw new HierarchyUnavailableError("profile_mismatch");
	if (decoded === "malformed") throw new HierarchyUnavailableError("graph_corrupt");
	return decoded;
}

function nodeFrom(row: SqlRow, profile: GroupGraphProfile): GroupGraphNodeRow | null {
	if (typeof row.group_type !== "string" || typeof row.group_id !== "string") return null;
	const parentSetRevision = canonicalParentSetRevision(row.parent_set_revision);
	if (!parentSetRevision) return null;
	const incarnation = row.registry_incarnation;
	return Object.freeze({
		tenantId: profile.tenantId,
		profileId: profile.profileId,
		groupType: row.group_type,
		groupId: row.group_id,
		down: cacheHeight(row.down),
		parentSetRevision,
		registryIncarnation:
			incarnation === null || incarnation === undefined
				? null
				: typeof incarnation === "string"
					? incarnation
					: "",
	});
}

function edgeFrom(row: SqlRow, profile: GroupGraphProfile): GroupGraphEdgeRow | null {
	if (
		typeof row.child_type !== "string" ||
		typeof row.child_id !== "string" ||
		typeof row.parent_type !== "string" ||
		typeof row.parent_id !== "string"
	)
		return null;
	return Object.freeze({
		tenantId: profile.tenantId,
		profileId: profile.profileId,
		childType: row.child_type,
		childId: row.child_id,
		parentType: row.parent_type,
		parentId: row.parent_id,
		childDown: cacheHeight(row.child_down),
	});
}

function presentNode(
	row: SqlRow | undefined,
	profile: GroupGraphProfile,
): GroupGraphNodeRow | null {
	if (!row) return null;
	const decoded = nodeFrom(row, profile);
	if (!decoded) throw structuralGraphCorrupt();
	return decoded;
}

function presentEdges(rows: readonly SqlRow[], profile: GroupGraphProfile): GroupGraphEdgeRow[] {
	return rows.map((row) => {
		const decoded = edgeFrom(row, profile);
		if (!decoded) throw structuralGraphCorrupt();
		return decoded;
	});
}

function presentNodes(rows: readonly SqlRow[], profile: GroupGraphProfile): GroupGraphNodeRow[] {
	return rows.map((row) => {
		const decoded = nodeFrom(row, profile);
		if (!decoded) throw structuralGraphCorrupt();
		return decoded;
	});
}

function pageKey(cursor: GroupGraphRepairCursor | null, width: number): readonly string[] | null {
	if (cursor === null) return null;
	if (cursor.length !== width || cursor.some((part) => part.length === 0))
		throw new HierarchyUnavailableError("graph_corrupt");
	return cursor;
}

function storedJson(value: unknown): unknown {
	if (value == null) return null;
	if (typeof value !== "string") throw new HierarchyUnavailableError("graph_corrupt");
	try {
		return JSON.parse(value);
	} catch (error) {
		throw new HierarchyUnavailableError("graph_corrupt", { cause: error });
	}
}

export function postgresGroupGraphStore(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	profile: GroupGraphProfile,
): GroupGraphStore {
	const graph = quoteIdentifier(tables.groupGraph);
	const node = quoteIdentifier(tables.groupNode);
	const edge = quoteIdentifier(tables.groupEdge);
	const repair = quoteIdentifier(tables.groupRepair);
	const tenant = profile.tenantId;
	const requireOne = async (
		sql: string,
		values: readonly SqlValue[],
		reason: "budget" | "graph_corrupt",
	) => {
		const result = await tx.query<SqlRow>(sql, values);
		if (result.rows.length !== 1) throw new HierarchyUnavailableError(reason);
		return result.rows[0] as SqlRow;
	};
	const store: GroupGraphStore = {
		async readAdmission() {
			const result = await tx.query<SqlRow>(
				`SELECT ${ADMISSION_SQL} FROM ${graph} WHERE tenant_id = $1`,
				[tenant],
			);
			const row = result.rows[0];
			if (!row || result.rows.length !== 1) return null;
			return admissionFrom(row, profile);
		},
		async insertAdmission(row) {
			await tx.query(
				`INSERT INTO ${graph} (
  tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability
) VALUES ($1, $2, $3, $4, $5::bigint, $6::bigint, $7::bigint, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
				[
					row.tenantId,
					row.profileId,
					row.teamType,
					row.state,
					row.lifecycleGeneration,
					row.lockToken,
					row.structuralAllocator,
					row.bootstrapDescriptor,
					row.control.bootstrapType,
					row.control.bootstrapId,
					row.control.bootstrapIncarnation,
					row.control.policyStoreId,
					row.control.controlBindingId,
					row.control.normalBindingId,
					row.control.configurationId,
					row.identityStability,
				],
			);
		},
		async advanceLockToken() {
			const row = await requireOne(
				`UPDATE ${graph} SET lock_token = lock_token + 1
WHERE tenant_id = $1 AND lock_token < $2::bigint
RETURNING lock_token::text AS lock_token`,
				[tenant, INT64.toString()],
				"budget",
			);
			return String(row.lock_token);
		},
		async advanceLifecycle() {
			const row = await requireOne(
				`UPDATE ${graph} SET lifecycle_generation = lifecycle_generation + 1
WHERE tenant_id = $1 AND lifecycle_generation < $2::bigint
RETURNING lifecycle_generation::text AS lifecycle_generation`,
				[tenant, INT64.toString()],
				"budget",
			);
			return String(row.lifecycle_generation);
		},
		async setState(state) {
			await requireOne(
				`UPDATE ${graph} SET state = $2 WHERE tenant_id = $1 RETURNING tenant_id`,
				[tenant, state],
				"graph_corrupt",
			);
		},
		async allocateRevisions(count) {
			if (count === 0) return Object.freeze([]);
			if (!Number.isInteger(count) || count < 1) throw new HierarchyUnavailableError("budget");
			const row = await tx.query<SqlRow>(
				`UPDATE ${graph}
SET structural_allocator = structural_allocator + $2::bigint
WHERE tenant_id = $1 AND structural_allocator <= $3::bigint - $2::bigint
RETURNING (structural_allocator - $2::bigint + 1)::text AS first`,
				[tenant, String(count), INT64.toString()],
			);
			const first = asText(row.rows[0]?.first);
			if (!first) throw new HierarchyUnavailableError("budget");
			const revisions: string[] = [];
			for (let index = 0; index < count; index += 1) {
				const next = addCounter(first, index);
				if (!next) throw new HierarchyUnavailableError("budget");
				revisions.push(next);
			}
			return Object.freeze(revisions);
		},
		async readNode(group) {
			const result = await tx.query<SqlRow>(
				`SELECT group_type, group_id, down, parent_set_revision::text AS parent_set_revision, registry_incarnation
FROM ${node} WHERE tenant_id = $1 AND group_type = $2 AND group_id = $3`,
				[tenant, group.type, group.id],
			);
			return presentNode(result.rows[0], profile);
		},
		async readParentEdges(child, limit) {
			const result = await tx.query<SqlRow>(
				`SELECT child_type, child_id, parent_type, parent_id, child_down
FROM ${edge} WHERE tenant_id = $1 AND child_type = $2 AND child_id = $3
ORDER BY parent_type COLLATE "C", parent_id COLLATE "C"
LIMIT $4`,
				[tenant, child.type, child.id, limit],
			);
			return presentEdges(result.rows, profile);
		},
		async readEdge(child, parent) {
			const result = await tx.query<SqlRow>(
				`SELECT child_type, child_id, parent_type, parent_id, child_down
FROM ${edge}
WHERE tenant_id = $1 AND child_type = $2 AND child_id = $3 AND parent_type = $4 AND parent_id = $5`,
				[tenant, child.type, child.id, parent.type, parent.id],
			);
			const row = result.rows[0];
			if (!row) return null;
			const decoded = edgeFrom(row, profile);
			if (!decoded) throw structuralGraphCorrupt();
			return decoded;
		},
		async readHighestChildEdge(parent, excluding) {
			const values: SqlValue[] = [tenant, parent.type, parent.id];
			let exclude = "";
			if (excluding.length > 0) {
				const tuples = excluding.map((group) => {
					values.push(group.type, group.id);
					const type = `$${values.length - 1}`;
					const id = `$${values.length}`;
					return `(${type}, ${id})`;
				});
				exclude = ` AND (child_type, child_id) NOT IN (${tuples.join(", ")})`;
			}
			const result = await tx.query<SqlRow>(
				`SELECT child_type, child_id, parent_type, parent_id, child_down
FROM ${edge}
WHERE tenant_id = $1 AND parent_type = $2 AND parent_id = $3${exclude}
ORDER BY child_down DESC, child_type COLLATE "C", child_id COLLATE "C"
LIMIT 1`,
				values,
			);
			const row = result.rows[0];
			if (!row) return null;
			const decoded = edgeFrom(row, profile);
			if (!decoded) throw structuralGraphCorrupt();
			return decoded;
		},
		async insertNode(row) {
			await tx.query(
				`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES ($1, $2, $3, $4, $5::bigint, $6)`,
				[
					tenant,
					row.groupType,
					row.groupId,
					row.down,
					row.parentSetRevision,
					row.registryIncarnation,
				],
			);
		},
		async updateNode(group, patch) {
			const sets: string[] = [];
			const values: SqlValue[] = [tenant, group.type, group.id];
			if (patch.down !== undefined) {
				values.push(patch.down);
				sets.push(`down = $${values.length}`);
			}
			if (patch.parentSetRevision !== undefined) {
				values.push(patch.parentSetRevision);
				sets.push(`parent_set_revision = $${values.length}::bigint`);
			}
			if (patch.registryIncarnation !== undefined) {
				values.push(patch.registryIncarnation);
				sets.push(`registry_incarnation = $${values.length}`);
			}
			if (sets.length === 0) return;
			await requireOne(
				`UPDATE ${node} SET ${sets.join(", ")} WHERE tenant_id = $1 AND group_type = $2 AND group_id = $3 RETURNING group_id`,
				values,
				"graph_corrupt",
			);
		},
		async insertEdge(row) {
			await tx.query(
				`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES ($1, $2, $3, $4, $5, $6)`,
				[tenant, row.childType, row.childId, row.parentType, row.parentId, row.childDown],
			);
		},
		async deleteEdge(child, parent) {
			const result = await tx.query(
				`DELETE FROM ${edge}
WHERE tenant_id = $1 AND child_type = $2 AND child_id = $3 AND parent_type = $4 AND parent_id = $5
RETURNING 1`,
				[tenant, child.type, child.id, parent.type, parent.id],
			);
			return result.rows.length === 1;
		},
		async updateEdgeChildDown(child, parent, childDown) {
			await requireOne(
				`UPDATE ${edge} SET child_down = $6
WHERE tenant_id = $1 AND child_type = $2 AND child_id = $3 AND parent_type = $4 AND parent_id = $5
RETURNING child_id`,
				[tenant, child.type, child.id, parent.type, parent.id, childDown],
				"graph_corrupt",
			);
		},
		async readRepair() {
			const result = await tx.query<SqlRow>(
				`SELECT lifecycle_generation::text AS lifecycle_generation, structural_allocator::text AS structural_allocator,
  phase, pass, cursor_json, finding_json
FROM ${repair} WHERE tenant_id = $1`,
				[tenant],
			);
			const row = result.rows[0];
			if (!row) return null;
			const captured = captureGroupGraphRepairProgress({
				profileId: profile.profileId,
				lifecycleGeneration: asText(row.lifecycle_generation),
				structuralAllocator: asText(row.structural_allocator),
				phase: row.phase,
				pass: asInt(row.pass),
				cursor: storedJson(row.cursor_json),
				finding: storedJson(row.finding_json),
			});
			if (!captured) throw new HierarchyUnavailableError("graph_corrupt");
			return captured;
		},
		async writeRepair(progress: GroupGraphRepairProgress) {
			await tx.query(
				`INSERT INTO ${repair} (tenant_id, lifecycle_generation, structural_allocator, phase, pass, cursor_json, finding_json)
VALUES ($1, $2::bigint, $3::bigint, $4, $5, $6, $7)
ON CONFLICT (tenant_id) DO UPDATE SET
  lifecycle_generation = EXCLUDED.lifecycle_generation,
  structural_allocator = EXCLUDED.structural_allocator,
  phase = EXCLUDED.phase,
  pass = EXCLUDED.pass,
  cursor_json = EXCLUDED.cursor_json,
  finding_json = EXCLUDED.finding_json`,
				[
					tenant,
					progress.lifecycleGeneration,
					progress.structuralAllocator,
					progress.phase,
					progress.pass,
					progress.cursor ? JSON.stringify(progress.cursor) : null,
					progress.finding ? JSON.stringify(progress.finding) : null,
				],
			);
		},
		async deleteRepair() {
			await tx.query(`DELETE FROM ${repair} WHERE tenant_id = $1`, [tenant]);
		},
		async readNodePage(cursor, limit) {
			const values: SqlValue[] = [tenant];
			let after = "";
			const key = pageKey(cursor, 2);
			const groupType = key?.[0];
			const groupId = key?.[1];
			if (groupType !== undefined && groupId !== undefined) {
				values.push(groupType, groupId);
				const type = values.length - 1;
				const id = values.length;
				after = ` AND (group_type > $${type} COLLATE "C" OR (group_type = $${type} COLLATE "C" AND group_id > $${id} COLLATE "C"))`;
			}
			values.push(limit);
			const result = await tx.query<SqlRow>(
				`SELECT group_type, group_id, down, parent_set_revision::text AS parent_set_revision, registry_incarnation
FROM ${node} WHERE tenant_id = $1${after}
ORDER BY group_type COLLATE "C", group_id COLLATE "C"
LIMIT $${values.length}`,
				values,
			);
			return presentNodes(result.rows, profile);
		},
		async readEdgePage(cursor, limit) {
			const values: SqlValue[] = [tenant];
			let after = "";
			const key = pageKey(cursor, 4);
			const childType = key?.[0];
			const childId = key?.[1];
			const parentType = key?.[2];
			const parentId = key?.[3];
			if (
				childType !== undefined &&
				childId !== undefined &&
				parentType !== undefined &&
				parentId !== undefined
			) {
				values.push(childType, childId, parentType, parentId);
				const base = values.length - 3;
				after = ` AND (
  child_type > $${base} COLLATE "C"
  OR (child_type = $${base} COLLATE "C" AND child_id > $${base + 1} COLLATE "C")
  OR (child_type = $${base} COLLATE "C" AND child_id = $${base + 1} COLLATE "C" AND parent_type > $${base + 2} COLLATE "C")
  OR (child_type = $${base} COLLATE "C" AND child_id = $${base + 1} COLLATE "C" AND parent_type = $${base + 2} COLLATE "C" AND parent_id > $${base + 3} COLLATE "C")
)`;
			}
			values.push(limit);
			const result = await tx.query<SqlRow>(
				`SELECT child_type, child_id, parent_type, parent_id, child_down
FROM ${edge} WHERE tenant_id = $1${after}
ORDER BY child_type COLLATE "C", child_id COLLATE "C", parent_type COLLATE "C", parent_id COLLATE "C"
LIMIT $${values.length}`,
				values,
			);
			return presentEdges(result.rows, profile);
		},
	};
	return store;
}

/** Gg row lock. Absence is a missing row; the barrier lock is what serializes it with activation. */
export async function lockPostgresGroupGraph(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	profile: GroupGraphProfile,
	mode: "share" | "update",
): Promise<GroupGraphAdmissionRow | null> {
	const graph = quoteIdentifier(tables.groupGraph);
	const suffix = mode === "share" ? "FOR SHARE" : "FOR UPDATE";
	let result;
	try {
		result = await tx.query<SqlRow>(
			`SELECT ${ADMISSION_SQL} FROM ${graph} WHERE tenant_id = $1 ${suffix}`,
			[profile.tenantId],
		);
	} catch (error) {
		if (sqlState(error, "25P02")) throw error;
		if (sqlState(error, "42P01"))
			throw new HierarchyUnavailableError("profile_unbound", { cause: error });
		throw error;
	}
	const row = result.rows[0];
	if (!row) return null;
	return admissionFrom(row, profile);
}

/**
 * One Gg `FOR SHARE` after H and before the bootstrap row. A missing relation is absence and
 * does not abort the transaction. The digest is the persisted graph bootstrap descriptor.
 */
export async function readPostgresGraphSnapshot(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<{ readonly teamType: string; readonly bootstrapDescriptor: string } | undefined> {
	const probe = await tx.query<SqlRow>(`SELECT to_regclass($1) AS relation`, [tables.groupGraph]);
	const relation = probe.rows[0]?.relation;
	if (relation == null || relation === "") return undefined;
	const result = await tx.query<SqlRow>(
		`SELECT team_type, bootstrap_descriptor FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1 FOR SHARE`,
		[tenantId],
	);
	if (result.rows.length === 0) return undefined;
	const teamType = result.rows[0]?.team_type;
	const bootstrapDescriptor = result.rows[0]?.bootstrap_descriptor;
	if (typeof teamType !== "string" || teamType.length === 0)
		throw new HierarchyUnavailableError("graph_corrupt");
	if (typeof bootstrapDescriptor !== "string" || bootstrapDescriptor.length === 0)
		throw new HierarchyUnavailableError("graph_corrupt");
	return { teamType, bootstrapDescriptor };
}

/**
 * Share-lock Gg and return its team type when the row exists. A missing relation is absence and
 * does not abort the transaction. Called after H and before the bootstrap row.
 */
export async function readPostgresGraphTeamType(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<string | undefined> {
	return (await readPostgresGraphSnapshot(tx, tables, tenantId))?.teamType;
}

/**
 * Whether this tenant has a graph admission row. `to_regclass` is the pre-probe: a missing
 * relation is absence and does not abort the surrounding transaction.
 */
export async function postgresGroupGraphPresent(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<boolean> {
	const probe = await tx.query<SqlRow>(`SELECT to_regclass($1) AS relation`, [tables.groupGraph]);
	const relation = probe.rows[0]?.relation;
	if (relation == null || relation === "") return false;
	const result = await tx.query<SqlRow>(
		`SELECT tenant_id FROM ${quoteIdentifier(tables.groupGraph)} WHERE tenant_id = $1`,
		[tenantId],
	);
	return result.rows.length > 0;
}
