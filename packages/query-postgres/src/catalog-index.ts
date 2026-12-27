import type { Catalog } from "./catalog.js";

function group<K, T>(rows: readonly T[], key: (row: T) => K): ReadonlyMap<K, readonly T[]> {
	const buckets = new Map<K, T[]>();
	for (const row of rows) {
		const id = key(row);
		const bucket = buckets.get(id);
		if (bucket) bucket.push(row);
		else buckets.set(id, [row]);
	}
	return buckets;
}

// Built from one decoded catalog and dropped with it, never shared between
// operations. Buckets keep every duplicate in catalog order, so callers still
// prove uniqueness. Names come from the database and are only ever Map keys.
export function indexCatalog(catalog: Catalog) {
	const attributes = new Map(
		[...group(catalog.attr, (a) => a.relation)].map(([id, rows]) => [
			id,
			group(rows, (a) => a.name),
		]),
	);
	return {
		attributes,
		types: group(catalog.type, (t) => t.id),
		relations: group(catalog.relation, (r) => r.id),
		linksByChild: group(catalog.link, (l) => l.child),
		linksByParent: group(catalog.link, (l) => l.parent),
		slotsByIndex: group(catalog.slot, (s) => s.id),
		slotsByRelation: group(catalog.slot, (s) => s.relation),
		constraintsByIndex: group(catalog.constraint, (c) => c.index),
	};
}
export type CatalogIndex = ReturnType<typeof indexCatalog>;
