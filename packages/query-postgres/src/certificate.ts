import type { RolebookPolicy } from "@rolebook/core";
import type { Attribute, Catalog, Constraint } from "./catalog.js";
import type { Mapping } from "./descriptor.js";
import { ListError, type QuerySource, type QueryTable } from "./types.js";

export function enforced(catalog: Catalog, c: Constraint) {
	return c.validated && !c.deferrable && c.enforced === (catalog.major === 18 ? true : null);
}

export function localChecks(catalog: Catalog, a: Attribute, kind: "n" | "c") {
	return catalog.constraint
		.filter(
			(c) =>
				c.relation === a.relation &&
				c.kind === kind &&
				c.keys?.length === 1 &&
				c.keys[0] === a.num &&
				enforced(catalog, c),
		)
		.sort((a, b) => a.id - b.id);
}

export interface ColumnEvidence {
	mapping: Mapping;
	attr: Attribute;
	base: Catalog["type"][number];
	mod: number;
}

// Tenant equality already restricts that column to a valid request key.
// varchar(n) bounds characters, each of which can take two UTF-16 units.
export function provesPoint(
	catalog: Catalog,
	c: ColumnEvidence,
	source: QueryTable,
	credit: (constraint: Constraint) => void,
	pinned: ReadonlySet<number> | undefined,
) {
	const { mapping: m, attr, base, mod } = c;
	if (!m.point || m.name === source.tenant.name) return true;
	if (m.codec === "jsonb") return false;
	if (m.codec === "enum")
		return catalog.enum.filter((e) => e.type === base.id).every((e) => e.label.length <= 512);
	if (m.codec !== "text") return true;
	const varchar = base.name === "varchar";
	const maxUnits = varchar && mod > 4 ? 2 * (mod - 4) : Infinity;
	if (m.point === "fact" && maxUnits <= 512) return true;
	const length = `octet_length(${varchar ? `(${attr.quoted})::text` : attr.quoted})`;
	const lower = `(${length} >= 1)`;
	const bound = localChecks(catalog, attr, "c").find(
		(check) =>
			(!pinned || pinned.has(check.id)) &&
			(check.expr === `(${lower} AND (${length} <= 128))` ||
				(m.point === "fact" && check.expr === `(${length} <= 512)`) ||
				(maxUnits <= 128 && check.expr === lower)),
	);
	if (!bound) return false;
	credit(bound);
	return true;
}

// Called with the current Core-validated policy, never cached with the DDL.
// Even an empty universe must have a compatible permission and fixed chain.
export function fixedRowCertificate(
	source: QuerySource,
	policy: RolebookPolicy,
	storageCertified: boolean,
): boolean {
	let level = source.type;
	const action = source.permission.slice(level.length + 1);
	if (!Object.hasOwn(policy.resources, level) || !policy.resources[level]?.actions.includes(action))
		throw new ListError("AUTHORITY_INVALID");
	if ("jsonb" in source.ancestors) return false;
	const seen = new Set([level]);
	let certified = storageCertified;
	for (const { type } of source.ancestors) {
		const definition = policy.resources[level];
		if (!definition || (definition.parent !== type && !(type === level && definition.recursive)))
			throw new ListError("AUTHORITY_INVALID");
		if (seen.has(type)) certified = false;
		seen.add(type);
		level = type;
	}
	if (!Object.hasOwn(policy.resources, level) || policy.resources[level]?.parent !== undefined)
		throw new ListError("AUTHORITY_INVALID");
	return certified;
}
