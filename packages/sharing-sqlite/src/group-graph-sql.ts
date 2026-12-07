import { HierarchyUnavailableError, validOpaqueId } from "@rolebook/sharing";
import {
	addCounter,
	canonicalParentSetRevision,
	captureGroupGraphProfile,
	captureGroupGraphRepairProgress,
	structuralGraphCorrupt,
	type GroupGraphAdmissionRow,
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupGraphProfile,
	type GroupGraphRepairCursor,
	type GroupGraphStore,
	validBootstrapDescriptorDigest,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import { quoteIdentifier, type ResourceSharingMigration } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "./sql.js";

/**
 * SQLite nested-team graph relations. Counters are TEXT so values past 2^53 survive the driver.
 * There are no SQL roles: exclusive deployment and connection authority is the old-credential drain.
 * BEGIN IMMEDIATE is the write lock; shared and exclusive graph locks are the same database lock,
 * and exclusive holders still advance the lock-token column.
 */

function main(table: string): string {
	return quoteIdentifier(["main", table]);
}

function sqlLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function asText(value: unknown): string | undefined {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
	if (typeof value === "bigint") return value.toString();
	return undefined;
}

function asInt(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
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

export function createSqliteGroupGraphMigrations(
	tables: HierarchyControlTableNames,
): readonly ResourceSharingMigration[] {
	const profile = sqlLiteral(tables.profileId);
	const graph = main(tables.groupGraph);
	const node = main(tables.groupNode);
	const edge = main(tables.groupEdge);
	const repair = main(tables.groupRepair);
	const high = `${tables.groupEdge}_high`;
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.groupGraph}`,
			sql: `CREATE TABLE IF NOT EXISTS ${graph} (
  tenant_id TEXT PRIMARY KEY NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  profile_id TEXT NOT NULL CHECK (profile_id = ${profile}),
  team_type TEXT NOT NULL CHECK (length(team_type) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('active', 'quarantined')),
  lifecycle_generation TEXT NOT NULL CHECK (length(lifecycle_generation) BETWEEN 1 AND 19),
  lock_token TEXT NOT NULL CHECK (length(lock_token) BETWEEN 1 AND 19),
  structural_allocator TEXT NOT NULL CHECK (length(structural_allocator) BETWEEN 1 AND 19),
  bootstrap_descriptor TEXT NOT NULL CHECK (length(bootstrap_descriptor) = 71 AND substr(bootstrap_descriptor, 1, 7) = 'sha256:'),
  bootstrap_type TEXT NOT NULL CHECK (length(bootstrap_type) BETWEEN 1 AND 128),
  bootstrap_id TEXT NOT NULL CHECK (length(bootstrap_id) BETWEEN 1 AND 128),
  bootstrap_incarnation TEXT NOT NULL CHECK (length(bootstrap_incarnation) BETWEEN 1 AND 128),
  policy_store_id TEXT NOT NULL CHECK (length(policy_store_id) BETWEEN 1 AND 256),
  control_binding_id TEXT NOT NULL CHECK (length(control_binding_id) BETWEEN 1 AND 128),
  normal_binding_id TEXT NOT NULL CHECK (length(normal_binding_id) BETWEEN 1 AND 128),
  control_configuration TEXT NOT NULL CHECK (length(control_configuration) = 71 AND substr(control_configuration, 1, 7) = 'sha256:'),
  identity_stability TEXT NOT NULL CHECK (identity_stability IN ('registry_incarnation', 'ids_never_reused'))
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.groupNode}`,
			sql: `CREATE TABLE IF NOT EXISTS ${node} (
  tenant_id TEXT NOT NULL REFERENCES ${quoteIdentifier([tables.groupGraph])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  group_type TEXT NOT NULL CHECK (length(group_type) BETWEEN 1 AND 128),
  group_id TEXT NOT NULL CHECK (length(group_id) BETWEEN 1 AND 128),
  down INTEGER NOT NULL,
  parent_set_revision TEXT NOT NULL CHECK (length(parent_set_revision) BETWEEN 1 AND 19),
  registry_incarnation TEXT CHECK (registry_incarnation IS NULL OR length(registry_incarnation) BETWEEN 1 AND 128),
  PRIMARY KEY (tenant_id, group_type, group_id)
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.groupEdge}`,
			sql: `CREATE TABLE IF NOT EXISTS ${edge} (
  tenant_id TEXT NOT NULL,
  child_type TEXT NOT NULL CHECK (length(child_type) BETWEEN 1 AND 128),
  child_id TEXT NOT NULL CHECK (length(child_id) BETWEEN 1 AND 128),
  parent_type TEXT NOT NULL CHECK (length(parent_type) BETWEEN 1 AND 128),
  parent_id TEXT NOT NULL CHECK (length(parent_id) BETWEEN 1 AND 128),
  child_down INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, child_type, child_id, parent_type, parent_id),
  FOREIGN KEY (tenant_id, child_type, child_id) REFERENCES ${quoteIdentifier([tables.groupNode])} (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (tenant_id, parent_type, parent_id) REFERENCES ${quoteIdentifier([tables.groupNode])} (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.groupEdge}:high`,
			sql: `CREATE INDEX IF NOT EXISTS ${main(high)} ON ${quoteIdentifier([tables.groupEdge])} (tenant_id, parent_type, parent_id, child_down DESC, child_type, child_id)`,
		},
		{
			name: `hierarchy-control:${tables.groupRepair}`,
			sql: `CREATE TABLE IF NOT EXISTS ${repair} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.groupGraph])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  lifecycle_generation TEXT NOT NULL CHECK (length(lifecycle_generation) BETWEEN 1 AND 19),
  structural_allocator TEXT NOT NULL CHECK (length(structural_allocator) BETWEEN 1 AND 19),
  phase TEXT NOT NULL CHECK (phase IN ('reset_nodes', 'reset_edges', 'pass_nodes', 'pass_edges', 'verify_nodes', 'verify_edges', 'complete', 'failed')),
  pass INTEGER NOT NULL CHECK (pass BETWEEN 0 AND 5),
  cursor_json TEXT,
  finding_json TEXT,
  CHECK ((phase = 'failed') = (finding_json IS NOT NULL))
) STRICT`,
		},
	]);
}

export function sqliteGroupGraphProfile(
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

export async function alignEnrolledGraphProtocol(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
	descriptor: string | undefined,
): Promise<void> {
	const graph = main(tables.groupGraph);
	let row: SqlRow | undefined;
	try {
		row = (
			await tx.query<SqlRow>(`SELECT bootstrap_descriptor FROM ${graph} WHERE tenant_id = ?`, [
				tenantId,
			])
		).rows[0];
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		if (message.includes("no such table")) return;
		throw error;
	}
	if (!row) return;
	if (descriptor === undefined || row.bootstrap_descriptor !== descriptor)
		throw new HierarchyUnavailableError("profile_mismatch");
	await tx.query(
		`UPDATE ${main(tables.admission)} SET protocol_floor = MAX(protocol_floor, 2) WHERE tenant_id = ?`,
		[tenantId],
	);
}

function decodeAdmission(
	row: SqlRow,
	profile: GroupGraphProfile,
): GroupGraphAdmissionRow | "malformed" | "profile_mismatch" {
	const state = row.state === "active" || row.state === "quarantined" ? row.state : undefined;
	const stability =
		row.identity_stability === "registry_incarnation" ||
		row.identity_stability === "ids_never_reused"
			? row.identity_stability
			: undefined;
	const teamType = validOpaqueId(row.team_type) ? row.team_type : undefined;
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
		typeof row.child_id !== "string" ||
		typeof row.child_type !== "string" ||
		typeof row.parent_id !== "string" ||
		typeof row.parent_type !== "string"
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

export function sqliteGroupGraphStore(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	profile: GroupGraphProfile,
): GroupGraphStore {
	const graph = main(tables.groupGraph);
	const node = main(tables.groupNode);
	const edge = main(tables.groupEdge);
	const repair = main(tables.groupRepair);
	const tenant = profile.tenantId;
	const one = async (sql: string, values: readonly SqlValue[]) => {
		const result = await tx.query<SqlRow>(sql, values);
		if (result.rows.length !== 1) throw new HierarchyUnavailableError("graph_corrupt");
		return result.rows[0] as SqlRow;
	};
	return {
		async readAdmission() {
			const result = await tx.query<SqlRow>(`SELECT * FROM ${graph} WHERE tenant_id = ?`, [tenant]);
			const row = result.rows[0];
			if (!row) return null;
			return admissionFrom(row, profile);
		},
		async insertAdmission(row) {
			await tx.query(
				`INSERT INTO ${graph} (
  tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator,
  bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id,
  control_binding_id, normal_binding_id, control_configuration, identity_stability
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
			const current = await one(`SELECT lock_token FROM ${graph} WHERE tenant_id = ?`, [tenant]);
			const next = addCounter(String(current.lock_token), 1);
			if (!next) throw new HierarchyUnavailableError("budget");
			await one(`UPDATE ${graph} SET lock_token = ? WHERE tenant_id = ? RETURNING tenant_id`, [
				next,
				tenant,
			]);
			return next;
		},
		async advanceLifecycle() {
			const current = await one(`SELECT lifecycle_generation FROM ${graph} WHERE tenant_id = ?`, [
				tenant,
			]);
			const next = addCounter(String(current.lifecycle_generation), 1);
			if (!next) throw new HierarchyUnavailableError("budget");
			await one(
				`UPDATE ${graph} SET lifecycle_generation = ? WHERE tenant_id = ? RETURNING tenant_id`,
				[next, tenant],
			);
			return next;
		},
		async setState(state) {
			await one(`UPDATE ${graph} SET state = ? WHERE tenant_id = ? RETURNING tenant_id`, [
				state,
				tenant,
			]);
		},
		async allocateRevisions(count) {
			if (count === 0) return Object.freeze([]);
			if (!Number.isInteger(count) || count < 1) throw new HierarchyUnavailableError("budget");
			const current = await one(`SELECT structural_allocator FROM ${graph} WHERE tenant_id = ?`, [
				tenant,
			]);
			const start = addCounter(String(current.structural_allocator), 1);
			const end = addCounter(String(current.structural_allocator), count);
			if (!start || !end) throw new HierarchyUnavailableError("budget");
			await one(
				`UPDATE ${graph} SET structural_allocator = ? WHERE tenant_id = ? RETURNING tenant_id`,
				[end, tenant],
			);
			const revisions: string[] = [];
			for (let index = 0; index < count; index += 1) {
				const next = addCounter(start, index);
				if (!next) throw new HierarchyUnavailableError("budget");
				revisions.push(next);
			}
			return Object.freeze(revisions);
		},
		async readNode(group) {
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${node} WHERE tenant_id = ? AND group_type = ? AND group_id = ?`,
				[tenant, group.type, group.id],
			);
			return presentNode(result.rows[0], profile);
		},
		async readParentEdges(child, limit) {
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${edge} WHERE tenant_id = ? AND child_type = ? AND child_id = ?
ORDER BY parent_type, parent_id LIMIT ?`,
				[tenant, child.type, child.id, limit],
			);
			return presentEdges(result.rows, profile);
		},
		async readEdge(child, parent) {
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${edge}
WHERE tenant_id = ? AND child_type = ? AND child_id = ? AND parent_type = ? AND parent_id = ?`,
				[tenant, child.type, child.id, parent.type, parent.id],
			);
			const row = result.rows[0];
			if (!row) return null;
			const decoded = edgeFrom(row, profile);
			if (!decoded) throw structuralGraphCorrupt();
			return decoded;
		},
		async readHighestChildEdge(parent, excluding) {
			const params: SqlValue[] = [tenant, parent.type, parent.id];
			let filter = "";
			if (excluding.length > 0) {
				filter = ` AND NOT (${excluding.map(() => "(child_type = ? AND child_id = ?)").join(" OR ")})`;
				for (const group of excluding) params.push(group.type, group.id);
			}
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${edge}
WHERE tenant_id = ? AND parent_type = ? AND parent_id = ?${filter}
ORDER BY child_down DESC, child_type, child_id LIMIT 1`,
				params,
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
VALUES (?, ?, ?, ?, ?, ?)`,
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
			const values: SqlValue[] = [];
			if (patch.down !== undefined) {
				sets.push("down = ?");
				values.push(patch.down);
			}
			if (patch.parentSetRevision !== undefined) {
				sets.push("parent_set_revision = ?");
				values.push(patch.parentSetRevision);
			}
			if (patch.registryIncarnation !== undefined) {
				sets.push("registry_incarnation = ?");
				values.push(patch.registryIncarnation);
			}
			if (sets.length === 0) return;
			values.push(tenant, group.type, group.id);
			await one(
				`UPDATE ${node} SET ${sets.join(", ")} WHERE tenant_id = ? AND group_type = ? AND group_id = ? RETURNING group_id`,
				values,
			);
		},
		async insertEdge(row) {
			await tx.query(
				`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES (?, ?, ?, ?, ?, ?)`,
				[tenant, row.childType, row.childId, row.parentType, row.parentId, row.childDown],
			);
		},
		async deleteEdge(child, parent) {
			const result = await tx.query(
				`DELETE FROM ${edge}
WHERE tenant_id = ? AND child_type = ? AND child_id = ? AND parent_type = ? AND parent_id = ?
RETURNING 1`,
				[tenant, child.type, child.id, parent.type, parent.id],
			);
			return result.rows.length === 1;
		},
		async updateEdgeChildDown(child, parent, childDown) {
			await one(
				`UPDATE ${edge} SET child_down = ?
WHERE tenant_id = ? AND child_type = ? AND child_id = ? AND parent_type = ? AND parent_id = ?
RETURNING child_id`,
				[childDown, tenant, child.type, child.id, parent.type, parent.id],
			);
		},
		async readRepair() {
			const result = await tx.query<SqlRow>(`SELECT * FROM ${repair} WHERE tenant_id = ?`, [
				tenant,
			]);
			const row = result.rows[0];
			if (!row) return null;
			const cursor = storedJson(row.cursor_json);
			const finding = storedJson(row.finding_json);
			const captured = captureGroupGraphRepairProgress({
				profileId: profile.profileId,
				lifecycleGeneration: asText(row.lifecycle_generation),
				structuralAllocator: asText(row.structural_allocator),
				phase: row.phase,
				pass: asInt(row.pass),
				cursor,
				finding,
			});
			if (!captured) throw new HierarchyUnavailableError("graph_corrupt");
			return captured;
		},
		async writeRepair(progress) {
			await tx.query(
				`INSERT INTO ${repair} (
  tenant_id, lifecycle_generation, structural_allocator, phase, pass, cursor_json, finding_json
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (tenant_id) DO UPDATE SET
  lifecycle_generation = excluded.lifecycle_generation,
  structural_allocator = excluded.structural_allocator,
  phase = excluded.phase,
  pass = excluded.pass,
  cursor_json = excluded.cursor_json,
  finding_json = excluded.finding_json`,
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
			await tx.query(`DELETE FROM ${repair} WHERE tenant_id = ?`, [tenant]);
		},
		async readNodePage(cursor, limit) {
			const values: SqlValue[] = [tenant];
			let after = "";
			const key = pageKey(cursor, 2);
			const groupType = key?.[0];
			const groupId = key?.[1];
			if (groupType !== undefined && groupId !== undefined) {
				values.push(groupType, groupType, groupId);
				after = " AND (group_type > ? OR (group_type = ? AND group_id > ?))";
			}
			values.push(limit);
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${node} WHERE tenant_id = ?${after} ORDER BY group_type, group_id LIMIT ?`,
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
				values.push(
					childType,
					childType,
					childId,
					childType,
					childId,
					parentType,
					childType,
					childId,
					parentType,
					parentId,
				);
				after = ` AND (
  child_type > ?
  OR (child_type = ? AND child_id > ?)
  OR (child_type = ? AND child_id = ? AND parent_type > ?)
  OR (child_type = ? AND child_id = ? AND parent_type = ? AND parent_id > ?)
)`;
			}
			values.push(limit);
			const result = await tx.query<SqlRow>(
				`SELECT * FROM ${edge} WHERE tenant_id = ?${after}
ORDER BY child_type, child_id, parent_type, parent_id LIMIT ?`,
				values,
			);
			return presentEdges(result.rows, profile);
		},
	};
}

export async function lockSqliteGroupGraph(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	profile: GroupGraphProfile,
): Promise<GroupGraphAdmissionRow | null> {
	let result;
	try {
		result = await tx.query<SqlRow>(
			`SELECT * FROM ${main(tables.groupGraph)} WHERE tenant_id = ?`,
			[profile.tenantId],
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		if (message.includes("no such table"))
			throw new HierarchyUnavailableError("profile_unbound", { cause: error });
		throw error;
	}
	const row = result.rows[0];
	if (!row) return null;
	return admissionFrom(row, profile);
}

/**
 * One Gg read after H and before the bootstrap row. Missing relation is absence. The digest is
 * the persisted graph bootstrap descriptor, compared by the public enroll path.
 */
export async function readSqliteGraphSnapshot(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<{ readonly teamType: string; readonly bootstrapDescriptor: string } | undefined> {
	try {
		const result = await tx.query<SqlRow>(
			`SELECT team_type, bootstrap_descriptor FROM ${main(tables.groupGraph)} WHERE tenant_id = ?`,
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
	} catch (error) {
		if (error instanceof HierarchyUnavailableError) throw error;
		const message = error instanceof Error ? error.message : "";
		if (message.includes("no such table")) return undefined;
		throw error;
	}
}

/**
 * The configured team type when Gg exists. Missing relation is absence. Called after H and before
 * the bootstrap row so a hierarchy lifecycle command can refuse graph-derived identity.
 */
export async function readSqliteGraphTeamType(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<string | undefined> {
	return (await readSqliteGraphSnapshot(tx, tables, tenantId))?.teamType;
}

/** Whether this tenant has any graph admission row, without interpreting its profile. */
export async function sqliteGroupGraphPresent(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<boolean> {
	try {
		const result = await tx.query(
			`SELECT tenant_id FROM ${main(tables.groupGraph)} WHERE tenant_id = ?`,
			[tenantId],
		);
		return result.rows.length > 0;
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		if (message.includes("no such table")) return false;
		throw error;
	}
}
