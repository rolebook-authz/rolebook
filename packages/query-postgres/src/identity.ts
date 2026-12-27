import type { CatalogIndex } from "./catalog-index.js";
import type { Catalog } from "./catalog.js";
import { type ColumnEvidence, enforced } from "./certificate.js";
import { requireSource as check } from "./types.js";

export interface Relation {
	root: Catalog["relation"][number];
	columns: ColumnEvidence[];
	children: Relation[];
}

type Slot = Catalog["slot"][number];
const operators: Record<string, string[]> = {
	text: ["text_ops", "text_pattern_ops", "varchar_pattern_ops"],
	uuid: ["uuid_ops"],
	int4: ["int4_ops"],
	int8: ["int8_ops"],
};

function usable(slot: Slot, c: ColumnEvidence, catalog: Catalog) {
	const codec = c.mapping.codec;
	return (
		slot.method === "btree" &&
		slot.live &&
		slot.valid &&
		slot.ready &&
		slot.immediate &&
		slot.whole &&
		slot.plain &&
		slot.schema === "pg_catalog" &&
		operators[codec]?.includes(slot.op) &&
		(codec === "text"
			? catalog.coll.some((row) => row.id === slot.coll && row.deterministic)
			: slot.coll === 0)
	);
}

// Match by column name at each level: attached partitions can have different
// physical attnums. Only a complete tree of the SAME index proves identity.
function candidate(
	catalog: Catalog,
	indexed: CatalogIndex,
	relation: Relation,
	index: Slot,
	names: string[],
	records: unknown[],
): boolean {
	const slots = [...(indexed.slotsByIndex.get(index.id) ?? [])].sort(
		(a, b) => a.position - b.position,
	);
	if (slots.length !== names.length) return false;
	for (const [i, s] of slots.entries()) {
		const column = relation.columns.find((c) => c.mapping.name === names[i]);
		if (
			!column ||
			s.relation !== relation.root.id ||
			s.position !== i ||
			s.size !== names.length ||
			s.keys[i] !== column.attr.num ||
			!usable(s, column, catalog)
		)
			return false;
		records.push({ ...s, keys: s.keys.slice(0, s.size) });
	}
	const owners = (indexed.constraintsByIndex.get(index.id) ?? []).filter(
		(c) => c.kind === "p" || c.kind === "u",
	);
	for (const c of owners) {
		if (c.relation !== relation.root.id || !enforced(catalog, c)) return false;
		records.push(c);
	}
	for (const child of relation.children) {
		const attached = (indexed.slotsByRelation.get(child.root.id) ?? []).filter(
			(s) => s.position === 0 && indexed.linksByChild.get(s.id)?.some((l) => l.parent === index.id),
		);
		const [next] = attached;
		if (attached.length !== 1 || !next) return false;
		const links = indexed.linksByChild.get(next.id) ?? [];
		if (links.length !== 1 || links[0]?.pending !== (catalog.major === 13 ? null : false))
			return false;
		records.push(...links);
		if (!candidate(catalog, indexed, child, next, names, records)) return false;
	}
	return true;
}

export function identity(
	catalog: Catalog,
	indexed: CatalogIndex,
	root: Relation,
	eligible: readonly string[],
	required: string | undefined,
	records: unknown[],
	previous?: number,
) {
	const candidates = (indexed.slotsByRelation.get(root.root.id) ?? [])
		.filter(
			(s) =>
				s.position === 0 &&
				s.size >= 1 &&
				s.size <= eligible.length &&
				(previous === undefined || s.id === previous),
		)
		.sort((a, b) => a.size - b.size || a.id - b.id);
	for (const index of candidates) {
		if (indexed.linksByChild.has(index.id)) continue;
		const keys = index.keys
			.slice(0, index.size)
			.map((n) => root.columns.find((c) => c.attr.num === n)?.mapping.name);
		// Scalar lookups accept stronger keys, but never a discriminator
		// supplied by a term or time window. INCLUDE attributes are payload.
		if (
			(required !== undefined && !keys.includes(required)) ||
			new Set(keys).size !== index.size ||
			!keys.every((k): k is string => k !== undefined && eligible.includes(k))
		)
			continue;
		const proof: unknown[] = [];
		if (candidate(catalog, indexed, root, index, keys, proof)) {
			records.push(...proof);
			return index.id;
		}
	}
	check(false);
}
