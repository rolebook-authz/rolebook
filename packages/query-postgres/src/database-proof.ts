import type { Catalog, Constraint } from "./catalog.js";
import { type ColumnEvidence, localChecks, provesPoint } from "./certificate.js";
import type { Relation } from "./identity.js";
import type { QueryTable } from "./types.js";

// Only consume the server's non-pretty forms. In particular neither an
// array constant nor a NULL element is a list of typed string literals.
export function finiteLabels(expr: string, key: string, varchar: boolean) {
	const lhs = varchar ? `(${key})::text` : key;
	const prefix = `(${lhs} = `;
	if (!expr.startsWith(prefix)) return;
	let offset = prefix.length;
	function take(token: string) {
		if (!expr.startsWith(token, offset)) return false;
		offset += token.length;
		return true;
	}
	const list = take(varchar ? "ANY ((ARRAY[" : "ANY (ARRAY[");
	const labels = new Set<string>();
	let count = 0;
	do {
		if (!take("'")) return;
		let label = "";
		for (;;) {
			const end = expr.indexOf("'", offset);
			if (end < 0) return;
			label += expr.slice(offset, end);
			offset = end + 1;
			if (!take("'")) break;
			label += "'";
		}
		if (!take(list && varchar ? "::character varying" : "::text")) return;
		labels.add(label);
		count++;
	} while (list && take(", "));
	if (list && count < 2) return;
	if (expr.slice(offset) !== (list ? (varchar ? "])::text[]))" : "]))") : ")")) return;
	return labels;
}

function finite(catalog: Catalog, c: ColumnEvidence, pinned?: ReadonlySet<number>) {
	if (c.attr.type !== c.base.id) return;
	let best: { check: Constraint; labels: Set<string> } | undefined;
	// localChecks is in OID order, so equal sizes retain the lowest OID.
	for (const check of localChecks(catalog, c.attr, "c")) {
		if (!check.expr || (pinned && !pinned.has(check.id))) continue;
		const labels = finiteLabels(check.expr, c.attr.quoted, c.base.name === "varchar");
		if (labels && (!best || labels.size < best.labels.size)) best = { check, labels };
	}
	return best;
}

function leaves(node: Relation): Relation[] {
	return node.children.length ? node.children.flatMap(leaves) : [node];
}

export interface DatabaseProof {
	readonly domains: Readonly<Record<string, readonly string[]>>;
	readonly dynamic: readonly string[];
}

// Keep per-column evidence even if some other input needs a full-U proof.
// Only credit a complete proof across the root and every storage leaf.
export function databaseProof(
	catalog: Catalog,
	root: Relation,
	source: QueryTable,
	checks: Constraint[],
	pinned?: ReadonlySet<number>,
): DatabaseProof {
	const nodes = root.children.length ? [root, ...leaves(root)] : [root];
	const domains: Record<string, readonly string[]> = Object.create(null);
	const dynamic: string[] = [];
	for (const [index, { mapping, base }] of root.columns.entries()) {
		if (!mapping.point) continue;
		const { name, codec, point } = mapping;
		if (codec === "enum")
			domains[name] = Object.freeze(
				catalog.enum
					.filter((e) => e.type === base.id)
					.map((e) => e.label)
					.sort(),
			);
		if (codec !== "text") continue;
		const columns = nodes.map((node) => node.columns[index] as ColumnEvidence);
		const candidates = columns.map((c) => finite(catalog, c, pinned));
		const complete = candidates.every((c) => c !== undefined);
		if (complete) {
			checks.push(...candidates.map((c) => c.check));
			domains[name] = Object.freeze([...new Set(candidates.flatMap((c) => [...c.labels]))].sort());
		}
		const bounds: Constraint[] = [];
		const valid = columns.every((c, i) => {
			const candidate = candidates[i];
			if (
				candidate &&
				[...candidate.labels].every((s) =>
					point === "id" ? s.length > 0 && s.length <= 128 : s.length <= 512,
				)
			) {
				if (!complete) bounds.push(candidate.check);
				return true;
			}
			return provesPoint(catalog, c, source, (check) => bounds.push(check), pinned);
		});
		if (valid) checks.push(...bounds);
		else dynamic.push(name);
	}
	return Object.freeze({ domains: Object.freeze(domains), dynamic: Object.freeze(dynamic) });
}
