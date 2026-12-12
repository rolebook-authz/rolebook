import { parseRecipientSubject, validOpaqueId } from "./commands.js";
import { createOwnerCursorSealer } from "./cursors.js";
import { AccessibleListingError } from "./errors.js";
import { sameRef } from "./refs.js";
import type { CreateSharingOptions } from "./sharing.js";
import type { OwnerRef, ResourceKey, SharingAdapter } from "./types.js";

export interface OwnerInventoryItem<T extends string = string> {
	readonly resource: ResourceKey<T>;
	readonly incarnationId: string;
	readonly sharingRevision: string;
}

export interface OwnerInventoryPage<T extends string = string> {
	readonly items: readonly OwnerInventoryItem<T>[];
	readonly nextCursor?: string;
	readonly exhausted: boolean;
}

export interface OwnerInventoryQuery<T extends string = string> {
	readonly tenantId: string;
	readonly type: T;
	readonly owner: OwnerRef;
	readonly limit: number;
	readonly cursor?: string;
}

/** Raw adapter positions stay inside the operator reader. */
export interface OwnerInventoryRead extends Omit<OwnerInventoryQuery, "cursor"> {
	readonly after?: string;
}

export interface OwnerInventoryRow extends OwnerInventoryItem {
	readonly tenantId: string;
	readonly owner: OwnerRef;
}

export class OwnerInventoryUnavailableError extends Error {
	readonly code = "OWNER_INVENTORY_UNAVAILABLE";

	constructor(readonly reason: "capability_missing" | "unsupported_hierarchy" | "invalid_page") {
		super(`Cannot establish stored ownership (${reason})`);
		this.name = "OwnerInventoryUnavailableError";
	}
}

function validKey(value: unknown): value is string {
	return validOpaqueId(value) && value.isWellFormed() && !value.includes("\0");
}

export function compareOwnerIds(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/** Capture once before entering a retrying transaction, including for direct adapter calls. */
export function captureOwnerRead(input: OwnerInventoryRead): OwnerInventoryRead {
	const { tenantId, type, limit, after } = input;
	const owner = parseRecipientSubject(input.owner);
	if (
		!validKey(tenantId) ||
		!validKey(type) ||
		!owner ||
		!validKey(owner.type) ||
		!validKey(owner.id) ||
		(after !== undefined && !validKey(after))
	)
		throw new TypeError("Owner inventory requires exact tenant, resource type and owner keys");
	if (!Number.isInteger(limit) || limit < 1 || limit > 100)
		throw new AccessibleListingError("INVALID_LIMIT", "limit must be between 1 and 100");
	return Object.freeze({ tenantId, type, owner, limit, ...(after === undefined ? {} : { after }) });
}

/** Decode the complete lookahead too. A missing application row must never disappear in a join. */
export function storedOwnerRows(
	type: string,
	result: {
		readonly rows: readonly Readonly<Record<string, unknown>>[];
		readonly rowCount: number;
	},
): readonly OwnerInventoryRow[] {
	const { rows, rowCount } = result;
	if (!Array.isArray(rows) || rowCount !== rows.length)
		throw new OwnerInventoryUnavailableError("invalid_page");
	return rows.map((row) => {
		const { tenant_id, resource_id, subject_type, subject_id, incarnation_id, sharing_revision } =
			row;
		if (
			!validKey(tenant_id) ||
			!validKey(resource_id) ||
			!validKey(subject_type) ||
			!validKey(subject_id) ||
			!validKey(incarnation_id) ||
			typeof sharing_revision !== "string"
		)
			throw new OwnerInventoryUnavailableError("invalid_page");
		return {
			tenantId: tenant_id,
			resource: { type, id: resource_id },
			owner: { type: subject_type, id: subject_id },
			incarnationId: incarnation_id,
			sharingRevision: sharing_revision,
		};
	});
}

export type OwnerInventoryResources = Readonly<
	Record<
		string,
		{
			readonly adapter: SharingAdapter;
			readonly inheritance?: "ancestors";
		}
	>
>;

/** Operator-only. The caller must authorize the operation and supply a trusted tenant. */
export function createOwnerInventory<const R extends OwnerInventoryResources>(options: {
	readonly resources: R;
	readonly listingCursorKey?: CreateSharingOptions["listingCursorKey"];
}) {
	const cursors = createOwnerCursorSealer(options.listingCursorKey);
	const resources = new Map(
		Object.entries(options.resources).map(
			([type, { adapter, inheritance }]) =>
				[type, { read: adapter.readOwnerInventory?.bind(adapter), inheritance }] as const,
		),
	);
	return Object.freeze({
		async list<T extends keyof R & string>(
			input: OwnerInventoryQuery<T>,
		): Promise<OwnerInventoryPage<T>> {
			const { type, cursor } = input;
			const request = captureOwnerRead({
				type,
				owner: input.owner,
				tenantId: input.tenantId,
				limit: input.limit,
			});
			const { tenantId, owner, limit } = request;
			const config = resources.get(type);
			if (!config)
				throw new AccessibleListingError(
					"UNKNOWN_RESOURCE_TYPE",
					"Unknown inventory resource type",
				);
			const scope = { tenantId, subject: owner, type };
			const after = cursor === undefined ? undefined : cursors.unseal(cursor, scope);
			if (config.inheritance) throw new OwnerInventoryUnavailableError("unsupported_hierarchy");
			if (!config.read) throw new OwnerInventoryUnavailableError("capability_missing");
			const result = await config.read(
				after === undefined ? request : Object.freeze({ ...request, after }),
			);
			const rows = result?.rows;
			if (!Array.isArray(rows) || rows.length > limit + 1)
				throw new OwnerInventoryUnavailableError("invalid_page");
			const exhausted = rows.length <= limit;
			if (result.exhausted !== exhausted) throw new OwnerInventoryUnavailableError("invalid_page");
			const items: OwnerInventoryItem<T>[] = [];
			let previous = after;
			for (const row of rows) {
				const id = row?.resource?.id;
				const incarnationId = row?.incarnationId;
				const sharingRevision = row?.sharingRevision;
				if (
					row?.tenantId !== tenantId ||
					!row.owner ||
					!sameRef(row.owner, owner) ||
					row.resource?.type !== type ||
					!validKey(id) ||
					!validKey(incarnationId) ||
					typeof sharingRevision !== "string" ||
					!/^(0|[1-9][0-9]*)$/.test(sharingRevision) ||
					(previous !== undefined && compareOwnerIds(previous, id) >= 0)
				)
					throw new OwnerInventoryUnavailableError("invalid_page");
				previous = id;
				if (items.length < limit)
					items.push(
						Object.freeze({
							resource: Object.freeze({ type, id }),
							incarnationId,
							sharingRevision,
						}),
					);
			}
			const last = items.at(-1);
			return Object.freeze({
				items: Object.freeze(items),
				exhausted,
				...(!exhausted && last ? { nextCursor: cursors.seal(last.resource.id, scope) } : {}),
			});
		},
	});
}
