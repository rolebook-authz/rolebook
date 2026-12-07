import {
	canonicalValueJson,
	type ResourceDefinition,
	trustedResource,
	type TrustedResource,
} from "@rolebook/core";
import {
	ConsistencyUnavailableError,
	validOpaqueId,
	type TenantContext,
	type TenantPrincipal,
	type SharingAccessSnapshot,
} from "@rolebook/sharing";
import {
	flatMoveParentDecision,
	type FlatMoveDelegation,
	type TransactionRuntimeBuild,
} from "@rolebook/sharing/internal/transaction-runtime";
import { SQLITE_CLOCK_MS } from "./authorization-clock.js";
import { resourceMovedInTransaction } from "./lifecycle.js";
import type { ManagedWriteDescriptor } from "./managed-write.js";
import { protectedIntentDigest, type ReceiptIntent } from "./mutation-journal.js";
import {
	ProtectedWriteDeniedError,
	ProtectedWritePostconditionError,
	type ProtectedUpdateIntent,
} from "./protected-authority.js";
import {
	exactSqliteCellSql,
	requireExactSqliteText,
	requireValidSqliteTextEncoding,
	readSqliteTextEncoding,
} from "./protected-snapshot.js";
import { quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor, ImmediateSqliteTransaction, SqlRow } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

type Access = TransactionRuntimeBuild["runtime"]["access"];
export interface ManagedParentExpectation {
	/**
	 * The parent's resource type. Omitted, it is the managed move descriptor's parent type (flat) or
	 * the moved type's declared parent type (enrolled). On an enrolled tenant naming the moved type
	 * itself places it under a resource of a recursive type.
	 */
	readonly type?: string;
	readonly id: string;
	readonly incarnationId: string;
	readonly version: string;
}
export interface ManagedMoveIntent extends Omit<ProtectedUpdateIntent, "payload"> {
	readonly expectedVersion: string;
	readonly sourceParent: ManagedParentExpectation;
	readonly destinationParent: ManagedParentExpectation;
}
export interface ManagedParentField {
	readonly field: string;
	readonly column: string;
	readonly codec: "text" | "boolean" | "safe-integer";
	readonly nullable?: boolean;
}
export interface SqliteManagedMoveDescriptor {
	readonly parentIdColumn: string;
	readonly parent: {
		readonly resourceType: string;
		readonly schema: string;
		readonly table: string;
		readonly tenantColumn: string;
		readonly idColumn: string;
		readonly versionColumn: string;
		readonly incarnationColumn: string;
		readonly expiresAtColumn?: string;
		readonly userColumns: readonly string[];
		readonly fields: readonly ManagedParentField[];
	};
	readonly sourceAction: string;
	readonly destinationAction: string;
}
export interface CapturedManagedMove {
	readonly intent: ProtectedUpdateIntent;
	readonly expectedVersion: string;
	readonly sourceParent: ManagedParentExpectation;
	readonly destinationParent: ManagedParentExpectation;
}
interface ParentSnapshot {
	readonly resource: TrustedResource;
	readonly version: string;
	readonly incarnationId: string;
	readonly fingerprint: string;
	readonly expiry: number | undefined;
}
function captureData<T>(value: T): T {
	const visit = (item: unknown): void => {
		if (
			typeof item === "string" &&
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(item)
		)
			throw new TypeError("Managed strings must be well-formed Unicode");
		if (!item || typeof item !== "object") return;
		if (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
			throw new TypeError("Managed move requires plain data");
		for (const key of Reflect.ownKeys(item)) {
			if (Array.isArray(item) && key === "length") continue;
			const prop = Object.getOwnPropertyDescriptor(item, key);
			if (typeof key !== "string" || !prop || !("value" in prop) || !prop.enumerable)
				throw new TypeError("Managed move requires data properties");
			visit(prop.value);
		}
	};
	visit(value);
	const copied = JSON.parse(canonicalValueJson(value)) as T;
	const freeze = (item: unknown): void => {
		if (item && typeof item === "object") {
			for (const v of Object.values(item)) freeze(v);
			Object.freeze(item);
		}
	};
	freeze(copied);
	return copied;
}
const safeName = (value: unknown): value is string =>
	typeof value === "string" &&
	/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value) &&
	!["__proto__", "prototype", "constructor", "type", "id"].includes(value);
const demand = (condition: unknown, message: string): void => {
	if (!condition) throw new TypeError(message);
};
/**
 * The policy shape managed move supports: a root parent type and an immediate leaf child type,
 * neither of them `recursive` (core.recursive-ancestry/1, RA-20). The parent is bound with no
 * ancestors, which a recursive root type accepts even for a nested resource, so a deny stored on
 * a resource of the same type above it would be skipped; and a recursive child type can have
 * children of its own type, which the "no type names it as parent" test does not rule out.
 * `defineSharing()` already refuses a Sharing type at or below a recursive type (CS-7); this is
 * the adapter's own check of the same shape. Not exported from the package entry point.
 */
export function managedMovePolicyShape(
	resources: Readonly<Record<string, ResourceDefinition>>,
	parentType: string,
	childType: string,
): boolean {
	return (
		resources[parentType]?.parent === undefined &&
		resources[childType]?.parent === parentType &&
		!Object.values(resources).some((r) => r.parent === childType) &&
		resources[parentType]?.recursive !== true &&
		resources[childType]?.recursive !== true
	);
}
/**
 * Captures one managed move intent (plain data, well-formed strings, known keys, a new version and
 * two distinct parents) with its digest payload. A parent `type` enters the payload only when the
 * caller named it, so an intent without one keeps its earlier digest.
 */
export function captureManagedMoveIntent(
	input: ManagedMoveIntent,
	mappingDigest: string,
	authorityEpoch: string,
): CapturedManagedMove {
	const x = captureData(input);
	demand(
		Object.keys(x).every((k) =>
			[
				"resource",
				"action",
				"incarnationId",
				"idempotencyKey",
				"expectedVersion",
				"postVersion",
				"sourceParent",
				"destinationParent",
			].includes(k),
		),
		"Unknown move intent property",
	);
	for (const boundary of [x.sourceParent, x.destinationParent])
		demand(
			boundary &&
				Object.keys(boundary).every((k) =>
					["type", "id", "incarnationId", "version"].includes(k),
				) &&
				(boundary.type === undefined || validOpaqueId(boundary.type)) &&
				validOpaqueId(boundary.id) &&
				validOpaqueId(boundary.version) &&
				validOpaqueId(boundary.incarnationId),
			"Invalid parent expectation",
		);
	// Distinct parents are the flat descriptor's rule (`assertFlatParents`). On an enrolled tenant
	// a move to the current parent reaches the hierarchy, which answers `hierarchy_exists` only
	// after every authorization check.
	demand(
		validOpaqueId(x.expectedVersion) &&
			validOpaqueId(x.postVersion) &&
			x.expectedVersion !== x.postVersion,
		"Managed move requires a new version",
	);
	return Object.freeze({
		expectedVersion: x.expectedVersion,
		sourceParent: x.sourceParent,
		destinationParent: x.destinationParent,
		intent: Object.freeze({
			resource: x.resource,
			action: x.action,
			incarnationId: x.incarnationId,
			idempotencyKey: x.idempotencyKey,
			postVersion: x.postVersion,
			payload: {
				mode: "managed.move.v1",
				mappingDigest,
				authorityEpoch,
				expectedVersion: x.expectedVersion,
				sourceParent: x.sourceParent,
				destinationParent: x.destinationParent,
			},
		}),
	});
}

/**
 * The enrolled managed move's optional application parent column: projected by the managed
 * descriptor, excluded from ordinary patches and from the identity, version and revision columns.
 */
export function assertEnrolledParentColumn(
	context: SqliteAdapterContext,
	child: ManagedWriteDescriptor,
	column: string,
): void {
	demand(
		typeof column === "string" &&
			/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(column) &&
			child.target.userColumns.includes(column) &&
			!child.fields.some((f) => f.column.toLowerCase() === column.toLowerCase()) &&
			![
				context.descriptor.tenantColumn,
				context.descriptor.idColumn,
				context.descriptor.resourceVersionColumn,
				context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
			].includes(column),
		"Parent column must be projected and excluded from ordinary patches",
	);
}

export function bindSqliteManagedMove(
	context: SqliteAdapterContext,
	value: SqliteManagedMoveDescriptor,
	child: ManagedWriteDescriptor,
	childDigest: string,
) {
	const descriptor = captureData(value),
		parent = descriptor.parent;
	demand(
		parent && Array.isArray(parent.userColumns) && Array.isArray(parent.fields),
		"Invalid managed parent descriptor",
	);
	for (const column of [
		descriptor.parentIdColumn,
		parent.schema,
		parent.table,
		parent.tenantColumn,
		parent.idColumn,
		parent.versionColumn,
		parent.incarnationColumn,
		...parent.userColumns,
		...(parent.expiresAtColumn ? [parent.expiresAtColumn] : []),
	])
		quoteIdentifier(column);
	demand(
		safeName(parent.resourceType) &&
			safeName(descriptor.sourceAction) &&
			safeName(descriptor.destinationAction),
		"Invalid managed parent actions/type",
	);
	demand(
		parent.resourceType !== context.descriptor.resourceType,
		"Managed move requires distinct root parent and leaf child types",
	);
	demand(parent.schema === "main", "Managed parent must be in main");
	demand(
		!parent.userColumns.some((c) => c.toLowerCase().startsWith("__rolebook_move_")),
		"Reserved parent projection alias",
	);
	const table = quoteIdentifier([parent.schema, parent.table]);
	demand(
		![
			context.resourceTable,
			context.ownerTable,
			context.memberTable,
			context.invitationTable,
			context.idempotencyTable,
			context.auditTable,
			context.lifecycleTable,
			context.revisionFloorTable,
		].includes(table),
		"Managed parent must use a distinct table",
	);
	const reserved = [
		parent.tenantColumn,
		parent.idColumn,
		parent.versionColumn,
		parent.incarnationColumn,
		...(parent.expiresAtColumn ? [parent.expiresAtColumn] : []),
	];
	demand(
		new Set(reserved.map((x) => x.toLowerCase())).size === reserved.length,
		"Duplicate parent identity columns",
	);
	demand(
		parent.userColumns.length >= 4 &&
			parent.userColumns.length <= 128 &&
			new Set(parent.userColumns.map((x) => x.toLowerCase())).size === parent.userColumns.length &&
			reserved.every((x) => parent.userColumns.includes(x)),
		"Invalid parent projection",
	);
	demand(
		child.target.userColumns.includes(descriptor.parentIdColumn) &&
			!child.fields.some(
				(f) => f.column.toLowerCase() === descriptor.parentIdColumn.toLowerCase(),
			) &&
			![
				context.descriptor.tenantColumn,
				context.descriptor.idColumn,
				context.descriptor.resourceVersionColumn,
				context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
			].includes(descriptor.parentIdColumn),
		"Parent column must be projected and excluded from ordinary patches",
	);
	demand(parent.fields.length <= 64, "Too many parent fields");
	const names = new Set<string>();
	for (const field of parent.fields) {
		demand(
			safeName(field.field) &&
				!names.has(field.field) &&
				parent.userColumns.includes(field.column) &&
				["text", "boolean", "safe-integer"].includes(field.codec),
			"Invalid parent field",
		);
		names.add(field.field);
	}
	const mappingDigest = protectedIntentDigest({ mode: "managed.move.v1", descriptor, childDigest });
	/** A flat parent is always of the descriptor's type; naming it is allowed, naming another is not. */
	const assertFlatParents = (captured: CapturedManagedMove): void => {
		for (const boundary of [captured.sourceParent, captured.destinationParent])
			demand(
				boundary.type === undefined || boundary.type === parent.resourceType,
				"Managed parent type must be the descriptor's parent type",
			);
		demand(
			captured.sourceParent.id !== captured.destinationParent.id,
			"Managed move requires a new version and distinct parents",
		);
	};
	const capture = (input: ManagedMoveIntent, authorityEpoch: string): CapturedManagedMove => {
		const captured = captureManagedMoveIntent(input, mappingDigest, authorityEpoch);
		assertFlatParents(captured);
		return captured;
	};
	const validate = async (tx: ParameterizedSqliteExecutor) => {
		const kind = (
			await tx.query("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?", [
				parent.table,
			])
		).rows[0];
		demand(kind?.type === "table", "Managed parent requires an ordinary permanent table");
		const unsafe = (
			await tx.query(
				`SELECT name FROM main.sqlite_schema
WHERE type='trigger' AND tbl_name=? COLLATE NOCASE
UNION ALL
SELECT name FROM temp.sqlite_schema
WHERE name=? COLLATE NOCASE OR (type='trigger' AND tbl_name=? COLLATE NOCASE)`,
				[parent.table, parent.table, parent.table],
			)
		).rows;
		demand(unsafe.length === 0, "Managed parent rejects triggers and temporary shadows");
		const columns = (await tx.query(`PRAGMA main.table_xinfo(${quoteIdentifier(parent.table)})`))
			.rows;
		demand(
			columns.length === parent.userColumns.length &&
				columns.every((c, i) => c.name === parent.userColumns[i] && c.hidden === 0),
			"Managed parent projection/generated columns unsupported",
		);
		for (const col of [
			parent.tenantColumn,
			parent.idColumn,
			parent.versionColumn,
			parent.incarnationColumn,
		])
			demand(
				String(columns.find((c) => c.name === col)?.type).toUpperCase() === "TEXT",
				"Managed parent identity requires text columns",
			);
		if (parent.expiresAtColumn)
			demand(
				String(columns.find((c) => c.name === parent.expiresAtColumn)?.type).toUpperCase() ===
					"INTEGER",
				"Managed parent expiry requires integer milliseconds",
			);
		const childColumns = (
			await tx.query(`PRAGMA main.table_xinfo(${quoteIdentifier(context.applicationTable)})`)
		).rows;
		demand(
			String(childColumns.find((c) => c.name === descriptor.parentIdColumn)?.type).toUpperCase() ===
				"TEXT",
			"Child parent column requires text",
		);
		for (const f of parent.fields)
			demand(
				String(columns.find((c) => c.name === f.column)?.type).toUpperCase() ===
					(f.codec === "text" ? "TEXT" : "INTEGER"),
				"Parent codec/schema mismatch",
			);
	};
	const loadParent = async (
		tx: ParameterizedSqliteExecutor,
		scope: TenantContext,
		expected: ManagedParentExpectation,
	): Promise<ParentSnapshot> => {
		const projection = parent.userColumns
			.map(
				(c) =>
					`json_array(typeof(${quoteIdentifier(c)}),${exactSqliteCellSql(quoteIdentifier(c))})`,
			)
			.join(",");

		const textEncoding = await readSqliteTextEncoding(tx);
		const preflight = (
			await tx.query(
				`SELECT json_array(${projection}) AS physical FROM ${table} WHERE ${quoteIdentifier(parent.tenantColumn)}=? AND ${quoteIdentifier(parent.idColumn)}=?`,
				[scope.tenantId, expected.id],
			)
		).rows;
		if (preflight.length !== 1) throw new ProtectedWriteDeniedError();
		requireValidSqliteTextEncoding(
			JSON.parse(String(preflight[0]?.physical)) as unknown[][],
			textEncoding,
		);
		const expiresAt = parent.expiresAtColumn ? quoteIdentifier(parent.expiresAtColumn) : undefined;
		const expiryColumns = expiresAt
			? `,
	typeof(${expiresAt}) AS __rolebook_move_expiry_type,
	(${expiresAt} IS NULL OR ${expiresAt}>${SQLITE_CLOCK_MS}) AS __rolebook_move_live`
			: "";
		const rows = (
			await tx.query(
				`SELECT
	*,
	json_array(${projection}) AS __rolebook_move_fingerprint${expiryColumns}
FROM ${table}
WHERE ${quoteIdentifier(parent.tenantColumn)}=? AND ${quoteIdentifier(parent.idColumn)}=?`,
				[scope.tenantId, expected.id],
			)
		).rows;
		if (rows.length !== 1) throw new ProtectedWriteDeniedError();
		const row = rows[0];
		if (!row) throw new ProtectedWriteDeniedError();
		if (
			row[parent.idColumn] !== expected.id ||
			row[parent.tenantColumn] !== scope.tenantId ||
			!validOpaqueId(row[parent.versionColumn]) ||
			!validOpaqueId(row[parent.incarnationColumn])
		)
			throw new ProtectedWriteDeniedError();
		const physical = JSON.parse(String(row.__rolebook_move_fingerprint)) as unknown[][];
		requireExactSqliteText(parent.userColumns, row, physical, textEncoding);
		const attributes: Record<string, string | number | boolean | null> = {};
		for (const field of parent.fields) {
			const v = row[field.column];
			const storageType = physical[parent.userColumns.indexOf(field.column)]?.[0];
			demand(
				storageType === (v === null ? "null" : field.codec === "text" ? "text" : "integer"),
				"Invalid parent scalar storage class",
			);
			if (v === null) {
				if (!field.nullable) throw new TypeError("Invalid nullable parent field");
				attributes[field.field] = null;
				continue;
			}
			if (field.codec === "text") {
				if (typeof v !== "string") throw new TypeError("Invalid parent text");
				attributes[field.field] = v;
			} else if (field.codec === "boolean") {
				if (v !== 0 && v !== 1) throw new TypeError("Invalid parent boolean");
				attributes[field.field] = v === 1;
			} else {
				if (typeof v !== "number" || !Number.isSafeInteger(v))
					throw new TypeError("Invalid parent integer");
				attributes[field.field] = v;
			}
		}
		const rawExpiry = parent.expiresAtColumn ? row[parent.expiresAtColumn] : undefined;
		const expiry = rawExpiry == null ? undefined : Number(rawExpiry);
		if (
			parent.expiresAtColumn &&
			(row.__rolebook_move_live !== 1 ||
				(expiry !== undefined &&
					(row.__rolebook_move_expiry_type !== "integer" || !Number.isSafeInteger(expiry))))
		)
			throw new ProtectedWriteDeniedError();
		return {
			resource: trustedResource({ type: parent.resourceType, id: expected.id }, [], attributes),
			version: String(row[parent.versionColumn]),
			incarnationId: String(row[parent.incarnationColumn]),
			fingerprint: String(row.__rolebook_move_fingerprint),
			expiry,
		};
	};
	const loadParents = async (
		tx: ParameterizedSqliteExecutor,
		scope: TenantContext,
		input: CapturedManagedMove,
	) => {
		const boundaries = [input.sourceParent, input.destinationParent].sort((a, b) =>
			a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
		);
		const loaded = new Map<string, ParentSnapshot>();
		for (const boundary of boundaries)
			loaded.set(boundary.id, await loadParent(tx, scope, boundary));
		const source = loaded.get(input.sourceParent.id),
			destination = loaded.get(input.destinationParent.id);
		if (!source || !destination) throw new ProtectedWriteDeniedError();
		return { source, destination };
	};
	const authorize = (
		access: Access,
		scope: TenantContext,
		principal: TenantPrincipal,
		parents: Awaited<ReturnType<typeof loadParents>>,
		delegation?: FlatMoveDelegation,
	) => {
		demand(
			managedMovePolicyShape(
				access.policy.resources,
				parent.resourceType,
				context.descriptor.resourceType,
			),
			"Managed move requires a root parent and immediate leaf child",
		);
		demand(
			!access.resources[parent.resourceType],
			"Separate parent Sharing authority is unsupported",
		);
		for (const [snapshot, action] of [
			[parents.source, descriptor.sourceAction],
			[parents.destination, descriptor.destinationAction],
		] as const) {
			const decision = flatMoveParentDecision(
				access,
				scope.tenantId,
				principal,
				snapshot.resource,
				`${parent.resourceType}:${action}`,
				delegation,
			);
			if (decision === "UNAVAILABLE")
				throw new ConsistencyUnavailableError("dependency_unavailable");
			if (decision !== "ALLOWED") throw new ProtectedWriteDeniedError();
		}
	};
	const fingerprintChild = async (
		tx: ParameterizedSqliteExecutor,
		scope: TenantContext,
		id: string,
	): Promise<string> => {
		const excluded = [
			descriptor.parentIdColumn,
			context.descriptor.resourceVersionColumn,
			context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
		];
		const columns = child.target.userColumns
			.filter((c) => !excluded.includes(c))
			.map(
				(c) =>
					`json_array(typeof(${quoteIdentifier(c)}),${exactSqliteCellSql(quoteIdentifier(c))})`,
			)
			.join(",");
		const row = (
			await tx.query(
				`SELECT json_array(${columns}) AS fingerprint FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
				[scope.tenantId, id],
			)
		).rows[0];
		if (typeof row?.fingerprint !== "string") throw new ProtectedWritePostconditionError();
		return row.fingerprint;
	};
	const fingerprintSharing = async (
		tx: ParameterizedSqliteExecutor,
		scope: TenantContext,
		id: string,
	): Promise<string> => {
		const result: string[] = [];
		for (const live of [
			context.ownerTable,
			context.memberTable,
			context.invitationTable,
			context.idempotencyTable,
		]) {
			const rows = (
				await tx.query(`SELECT * FROM ${live} WHERE tenant_id=? AND resource_id=?`, [
					scope.tenantId,
					id,
				])
			).rows;
			result.push(canonicalValueJson(rows.map((row) => canonicalValueJson(row)).sort()));
		}
		return canonicalValueJson(result);
	};
	const prepare = async (
		tx: ParameterizedSqliteExecutor,
		scope: TenantContext,
		input: CapturedManagedMove,
		access: Access,
		principal: TenantPrincipal,
		before: SharingAccessSnapshot,
		parents: Awaited<ReturnType<typeof loadParents>>,
		childRow: SqlRow,
		delegation?: FlatMoveDelegation,
	) => {
		authorize(access, scope, principal, parents, delegation);
		if (
			childRow[descriptor.parentIdColumn] !== input.sourceParent.id ||
			canonicalValueJson(before.resource.ancestors) !==
				canonicalValueJson([parents.source.resource.ref])
		)
			throw new ProtectedWritePostconditionError();
		for (const [snapshot, expected] of [
			[parents.source, input.sourceParent],
			[parents.destination, input.destinationParent],
		] as const)
			if (
				snapshot.version !== expected.version ||
				snapshot.incarnationId !== expected.incarnationId
			)
				throw new ProtectedWritePostconditionError();
		const childFingerprint = await fingerprintChild(tx, scope, input.intent.resource.id),
			sharingFingerprint = await fingerprintSharing(tx, scope, input.intent.resource.id);
		const expectedRevision = (BigInt(before.sharingRevision) + 1n).toString();
		const verify = async (after: SharingAccessSnapshot) => {
			const current = await loadParents(tx, scope, input);
			if (
				current.source.fingerprint !== parents.source.fingerprint ||
				current.destination.fingerprint !== parents.destination.fingerprint ||
				(await fingerprintChild(tx, scope, input.intent.resource.id)) !== childFingerprint ||
				(await fingerprintSharing(tx, scope, input.intent.resource.id)) !== sharingFingerprint ||
				after.sharingRevision !== expectedRevision ||
				canonicalValueJson(after.resource.ancestors) !==
					canonicalValueJson([parents.destination.resource.ref])
			)
				throw new ProtectedWritePostconditionError();
			const currentRow = (
				await tx.query(
					`SELECT
	${quoteIdentifier(descriptor.parentIdColumn)} AS parent_id,
	${quoteIdentifier(context.descriptor.resourceVersionColumn)} AS version,
	${context.revisionColumn} AS sharing_revision
FROM ${context.resourceTable}
WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
					[scope.tenantId, input.intent.resource.id],
				)
			).rows[0];
			if (
				currentRow?.parent_id !== input.destinationParent.id ||
				currentRow?.version !== input.intent.postVersion ||
				String(currentRow?.sharing_revision) !== expectedRevision
			)
				throw new ProtectedWritePostconditionError();
			authorize(access, scope, principal, current, delegation);
		};
		const apply = async (
			transaction: ImmediateSqliteTransaction,
			receiptIntent: ReceiptIntent,
			occurredAt: string,
		) => {
			const status = await resourceMovedInTransaction(context, transaction, {
				fromTenantId: scope.tenantId,
				toTenantId: scope.tenantId,
				resourceId: input.intent.resource.id,
				actor: scope.actor,
				requiredEligibleSubjects: [scope.actor],
				idempotencyKey: `managed-move:${protectedIntentDigest(receiptIntent)}`,
				idempotencyFingerprint: receiptIntent.payloadDigest,
				occurredAt: new Date(occurredAt),
				expectedResourceVersion: input.expectedVersion,
				expectedSharingRevision: before.sharingRevision,
				resultingResourceVersion: input.intent.postVersion,
				async moveResource(owned) {
					const parentColumn = quoteIdentifier(descriptor.parentIdColumn);
					const versionColumn = quoteIdentifier(context.descriptor.resourceVersionColumn);
					const changed = await owned.query(
						`UPDATE ${context.resourceTable}
SET ${parentColumn}=?, ${versionColumn}=?
WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?
	AND ${versionColumn} COLLATE BINARY=?
	AND ${parentColumn} COLLATE BINARY=?
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=? AND resource_id=? AND incarnation_id=?
	)
RETURNING 1`,
						[
							input.destinationParent.id,
							input.intent.postVersion,
							scope.tenantId,
							input.intent.resource.id,
							input.expectedVersion,
							input.sourceParent.id,
							scope.tenantId,
							input.intent.resource.id,
							input.intent.incarnationId,
						],
					);
					if (changed.rows.length !== 1) throw new ProtectedWritePostconditionError();
					return "applied";
				},
			});
			if (status !== "applied") throw new ProtectedWritePostconditionError();
			return {
				resource: input.intent.resource,
				incarnationId: input.intent.incarnationId,
				version: input.intent.postVersion,
				sharingRevision: expectedRevision,
				sourceParent: input.sourceParent,
				destinationParent: input.destinationParent,
			};
		};
		return {
			apply,
			verify,
			expectedRevision,
			expiryDependencies: [parents.source.expiry, parents.destination.expiry].filter(
				(expiry): expiry is number => expiry !== undefined,
			),
		};
	};
	return Object.freeze({
		descriptor,
		mappingDigest,
		capture,
		assertFlatParents,
		validate,
		loadParents,
		prepare,
	});
}
