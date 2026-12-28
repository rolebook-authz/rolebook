import { createHash } from "node:crypto";
import { type CatalogIndex, indexCatalog } from "./catalog-index.js";
import { type Catalog, type Constraint, decodeCatalog, type Registry } from "./catalog.js";
import { type ColumnEvidence, localChecks, provesPoint } from "./certificate.js";
import { databaseProof, type DatabaseProof } from "./database-proof.js";
import { type Mapping, mappings } from "./descriptor.js";
import { identity, type Relation } from "./identity.js";
import { endpoints, relationshipTables } from "./relationships.js";
import { configs } from "./search-evidence.js";
import { qualified, quote, scan } from "./sql.js";
import {
	ListError,
	type QueryTable,
	type RelationshipFact,
	requireSource as check,
} from "./types.js";

interface ScalarProof {
	readonly index: number;
	readonly nonNull: boolean;
	readonly domain: readonly string[] | undefined;
	readonly dynamic: boolean;
}
export interface Admission {
	readonly scalars: Readonly<Record<string, ScalarProof>>;
	// Text endpoint columns of each relationship whose stored IDs a CHECK bounds now.
	// Read again by every operation and never pinned: without it, the IDs are scanned.
	readonly provenIds: Readonly<Record<string, readonly string[]>>;
	readonly database: DatabaseProof | undefined;
	readonly fingerprint: string;
	readonly identityIndex: number;
	readonly searchLiterals: Readonly<Record<string, string>>;
	readonly coverageIndexes: readonly number[];
	readonly dimensionIndexes: readonly number[];
	readonly checkIds: readonly number[];
	readonly activeRls: boolean;
	readonly nonNull: readonly string[];
	readonly rootCertified: boolean;
	readonly storageCertified: boolean;
	readonly enumTypes: Readonly<Record<string, Readonly<Record<string, string>>>>;
	readonly scans: Readonly<Record<string, string>>;
}

const builtins = new Map<number, string>([
	[16, "bool"],
	[20, "int8"],
	[23, "int4"],
	[25, "text"],
	[1043, "varchar"],
	[1082, "date"],
	[1184, "timestamptz"],
	[1700, "numeric"],
	[2950, "uuid"],
	[3802, "jsonb"],
]);

function one<T>(matches: readonly T[] | undefined): T {
	const value = matches?.[0];
	check(matches?.length === 1 && value !== undefined);
	return value;
}

function columnEvidence(
	catalog: Catalog,
	index: CatalogIndex,
	relation: number,
	mapping: Mapping,
	records: unknown[],
): ColumnEvidence {
	const attr = one(index.attributes.get(relation)?.get(mapping.name));
	check(attr.selectable && attr.num > 0 && (attr.generated === "" || attr.generated === "s"));
	records.push(attr);
	if (mapping.required) {
		check(attr.notNull);
		if (catalog.major === 18) records.push(one(localChecks(catalog, attr, "n")));
	}
	let type = attr.type,
		mod = attr.mod;
	const seen = new Set<number>();
	for (;;) {
		check(!seen.has(type));
		seen.add(type);
		const base = one(index.types.get(type));
		records.push(base);
		if (base.kind === "d") {
			if (mod === -1) mod = base.mod;
			type = base.base;
			continue;
		}
		if (mapping.codec === "enum") {
			// Projection names the underlying enum in a qualified cast, including
			// when the mapped column is a domain in another schema.
			check(base.kind === "e" && base.schemaUsable);
			records.push(...catalog.enum.filter((e) => e.type === type));
		} else {
			check(base.kind === "b" && base.schema === "pg_catalog" && builtins.get(type) === base.name);
			const codec = base.name === "bool" ? "boolean" : base.name === "varchar" ? "text" : base.name;
			check(codec === mapping.codec);
		}
		if (mapping.codec === "text") {
			records.push(one(catalog.coll.filter((c) => c.id === attr.coll && c.deterministic)));
		} else check(attr.coll === 0);
		return { attr, base, mod, mapping };
	}
}

function tree(
	catalog: Catalog,
	index: CatalogIndex,
	root: Relation["root"],
	columns: Mapping[],
	records: unknown[],
	visited: Set<number>,
	parent?: Relation,
): Relation {
	check(
		!visited.has(root.id) && root.persistence === "p" && (root.kind === "r" || root.kind === "p"),
	);
	visited.add(root.id);
	const links = index.linksByChild.get(root.id);
	if (parent) {
		const link = one(links);
		check(
			root.partition &&
				root.active === null &&
				link.parent === parent.root.id &&
				link.pending === (catalog.major === 13 ? null : false),
		);
		records.push(link);
	} else check(!root.partition && root.active !== null && !links);
	records.push(root);
	const local = columns.map((m) => columnEvidence(catalog, index, root.id, m, records));
	if (parent) {
		for (const [i, c] of local.entries()) {
			const inherited = parent.columns[i];
			check(
				inherited &&
					inherited.attr.type === c.attr.type &&
					inherited.mod === c.mod &&
					inherited.attr.coll === c.attr.coll,
			);
		}
	}
	const relation: Relation = { root, columns: local, children: [] };
	for (const link of index.linksByParent.get(root.id) ?? []) {
		check(root.kind === "p");
		const child = one(index.relations.get(link.child));
		relation.children.push(tree(catalog, index, child, columns, records, visited, relation));
	}
	return relation;
}

function tenantPolicies(
	catalog: Catalog,
	relation: Relation,
	table: QueryTable,
	setting: string,
	records: unknown[],
) {
	const tenant = one(relation.columns.filter((c) => c.attr.name === table.tenant.name));
	const { attr, base } = tenant;
	check(attr.type === base.id);
	const left = base.name === "varchar" ? `(${attr.quoted})::text` : attr.quoted;
	const cast = base.name === "int4" ? "integer" : base.name === "int8" ? "bigint" : base.name;
	const allowed = [
		null,
		"true",
		...["", ", true"].map((arg) => {
			const rhs = `current_setting('${setting}'::text${arg})`;
			return `(${left} = ${table.tenant.codec === "text" ? rhs : `(${rhs})::${cast}`})`;
		}),
	];
	let grants = false;
	for (const p of catalog.policy) {
		if (p.relation !== relation.root.id || !p.applicable) continue;
		check((p.command === "r" || p.command === "*") && allowed.includes(p.expr));
		records.push(p);
		// An omitted USING contributes no SELECT grant, even with WITH CHECK (true).
		grants ||= p.permissive && p.expr !== null;
	}
	check(grants);
}

function proveStorage(
	catalog: Catalog,
	node: Relation,
	registry: Registry,
	checks: Constraint[],
	pinned: ReadonlySet<number> | undefined,
): boolean {
	return (
		node.columns.every((c) =>
			provesPoint(catalog, c, registry.source, (check) => checks.push(check), pinned),
		) && node.children.every((child) => proveStorage(catalog, child, registry, checks, pinned))
	);
}

// The same evidence as a root ID, on the root and every partition. A column
// that is also the scalar output is mapped as a fact, whose bound is weaker.
function proveEndpoint(
	catalog: Catalog,
	node: Relation,
	edge: RelationshipFact,
	name: string,
): boolean {
	const column = one(node.columns.filter((c) => c.attr.name === name));
	const id: ColumnEvidence = { ...column, mapping: { ...column.mapping, point: "id" } };
	return (
		provesPoint(catalog, id, edge, () => undefined, undefined) &&
		node.children.every((child) => proveEndpoint(catalog, child, edge, name))
	);
}

// A row comparison can skip the null branches only with evidence for
// every partition. An unvalidated optional NOT NULL never qualifies.
function nonNullColumn(
	catalog: Catalog,
	node: Relation,
	name: string,
	records: unknown[],
): boolean {
	const column = one(node.columns.filter((c) => c.attr.name === name));
	if (!column.attr.notNull) return false;
	if (catalog.major === 18 && !column.mapping.required) {
		const constraint = localChecks(catalog, column.attr, "n")[0];
		if (!constraint) return false;
		records.push(constraint);
	}
	return node.children.every((child) => nonNullColumn(catalog, child, name, records));
}

export function prove(
	catalog: Catalog,
	registry: Registry,
	previous?: Admission,
	database = false,
): Admission {
	const index = indexCatalog(catalog);
	let proof: DatabaseProof | undefined;
	const { source, authorityTables, tenantSetting, dimensions = [] } = registry;
	check(!catalog.namespace.some(({ prefix }) => tenantSetting.startsWith(`${prefix}.`)));
	const records: unknown[] = [];
	const scans: Record<string, string> = Object.create(null);
	const enumTypes: Record<string, Record<string, string>> = Object.create(null);
	let activeRls = false,
		storageCertified = false;
	let identityIndex = 0;
	const checkIds: number[] = [];
	const nonNull: string[] = [];
	const visited = new Set<number>();
	const scalars: Record<string, ScalarProof> = Object.create(null);
	const provenIds: Record<string, readonly string[]> = Object.create(null);
	const pinned = previous ? new Set(previous.checkIds) : undefined;
	const coverageIndexes: number[] = [];
	const dimensionIndexes: number[] = [];
	const searchLiterals: Record<string, string> = Object.create(null);
	const names = configs(registry);
	check(catalog.search.length === names.length);
	for (const name of names) {
		const evidence = one(catalog.search.filter((c) => JSON.stringify([c.schema, c.name]) === name));
		// Check the server's quote_literal output independently before retaining
		// it as SQL. A backslash switches PostgreSQL to escape-string syntax.
		const identifier = `${quote(evidence.schema)}.${quote(evidence.name)}`;
		const literal = `${identifier.includes("\\") ? "E" : ""}'${identifier.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
		check(evidence.safe && evidence.literal === literal);
		searchLiterals[name] = literal;
		records.push(evidence);
	}
	// Lock once per physical relation, prove every mapping independently.
	for (const t of [source, ...authorityTables, ...dimensions, ...relationshipTables(source)]) {
		const root = one(catalog.relation.filter((r) => r.schema === t.schema && r.table === t.table));
		const branch = new Set<number>();
		const relation = tree(catalog, index, root, mappings(t), records, branch);
		for (const id of branch) visited.add(id);
		scans[qualified(t)] = scan(t, root.kind === "p");
		// enum_out requires a concrete enum even for a domain over an enum.
		const labels = enumTypes[qualified(t)] ?? Object.create(null);
		enumTypes[qualified(t)] = labels;
		for (const { attr, base } of relation.columns) {
			if (base.kind === "e") labels[attr.name] = `${quote(base.schema)}.${quote(base.name)}`;
		}
		if (root.active) {
			tenantPolicies(catalog, relation, t, tenantSetting, records);
			activeRls = true;
		}
		if ("left" in t && t.scalar) {
			const eligible = [t.tenant.name, ...endpoints(t).map(([c]) => c.name)];
			const selected = identity(
				catalog,
				index,
				relation,
				eligible,
				undefined,
				records,
				previous?.scalars[t.fact]?.index,
			);
			const checks: Constraint[] = [];
			const evidence = databaseProof(catalog, relation, t, checks, pinned);
			const name = t.scalar.column.name;
			const nonNull = nonNullColumn(catalog, relation, name, records);
			scalars[t.fact] = Object.freeze({
				index: selected,
				nonNull,
				domain: evidence.domains[name],
				dynamic: evidence.dynamic.includes(name),
			});
			records.push(...checks);
			checkIds.push(...checks.map((c) => c.id));
		}
		if ("left" in t) {
			const proven = endpoints(t)
				.filter(([c]) => c.codec === "text" && proveEndpoint(catalog, relation, t, c.name))
				.map(([c]) => c.name);
			provenIds[t.fact] = Object.freeze(proven);
		}
		if ("ready" in t)
			coverageIndexes.push(
				identity(
					catalog,
					index,
					relation,
					[t.tenant.name],
					t.tenant.name,
					records,
					previous?.coverageIndexes[coverageIndexes.length],
				),
			);
		if ("from" in t) {
			dimensionIndexes.push(
				identity(
					catalog,
					index,
					relation,
					[t.key.name, t.tenant.name],
					t.key.name,
					records,
					previous?.dimensionIndexes[dimensionIndexes.length],
				),
			);
		}
		if (t === source) {
			const ordered = new Set(source.orders?.flatMap((order) => order.parts.map((p) => p.column)));
			// Database selects may order by any disclosed root column. Only named
			// list orders can use this evidence on plain and checked registrations.
			const adHoc = database && registry.dimensions !== undefined;
			const candidates = source.observable
				.filter((o) => adHoc || ordered.has(o.name))
				.map((o) => o.column);
			if (database) candidates.push(...source.facts.map((f) => f.value));
			for (const column of candidates) {
				if (nonNull.includes(column.name)) continue;
				const evidence: unknown[] = [];
				if (nonNullColumn(catalog, relation, column.name, evidence)) {
					nonNull.push(column.name);
					records.push(...evidence);
				}
			}
			identityIndex = identity(
				catalog,
				index,
				relation,
				[source.key.name, source.tenant.name],
				source.key.name,
				records,
				previous?.identityIndex,
			);
			const checks: Constraint[] = [];
			// A newly validated alternative must neither displace nor replace the
			// evidence chosen at registration, including on individual leaves.
			if (database) {
				proof = databaseProof(catalog, relation, source, checks, pinned);
				storageCertified =
					proof.dynamic.length === 0 &&
					!("jsonb" in source.ancestors) &&
					!source.facts.some((f) => f.value.codec === "jsonb");
			} else {
				// A failed proof never licenses skipping validation. Do not pin partial
				// CHECK evidence or silently upgrade an existing registration after DDL.
				storageCertified =
					previous?.rootCertified !== false &&
					!("jsonb" in source.ancestors) &&
					proveStorage(catalog, relation, registry, checks, pinned);
			}
			if (storageCertified || database) {
				records.push(...checks);
				for (const c of checks) checkIds.push(c.id);
			}
		}
	}
	check(visited.size === catalog.relation.length);
	for (const labels of Object.values(enumTypes)) Object.freeze(labels);
	const normalized = records.map((record) => JSON.stringify(record)).sort();
	const fingerprint = createHash("sha256")
		.update(
			JSON.stringify([
				catalog.major,
				catalog.role,
				catalog.roleId,
				source,
				authorityTables,
				dimensions,
				tenantSetting,
				normalized,
			]),
		)
		.digest("hex");
	check(!previous || previous.fingerprint === fingerprint);
	return Object.freeze({
		database: proof,
		scalars: Object.freeze(scalars),
		provenIds: Object.freeze(provenIds),
		fingerprint,
		identityIndex,
		searchLiterals: Object.freeze(searchLiterals),
		coverageIndexes: Object.freeze(coverageIndexes),
		dimensionIndexes: Object.freeze(dimensionIndexes),
		checkIds: Object.freeze(checkIds.sort((a, b) => a - b)),
		nonNull: Object.freeze(nonNull),
		rootCertified: storageCertified,
		storageCertified: storageCertified && !Object.values(scalars).some((s) => s.dynamic),
		activeRls,
		scans: Object.freeze(scans),
		enumTypes: Object.freeze(enumTypes),
	});
}

// No client lifecycle here. Registration and each operation supply fresh raw
// rows from the same locked connection. Never include SQL in a refusal.
export function admit(
	registry: Registry,
	rows: unknown[][],
	previous?: Admission,
	database = !!previous?.database,
) {
	try {
		const { catalog, clockHex } = decodeCatalog(rows);
		return {
			admission: prove(catalog, registry, previous, database),
			clockHex,
			major: catalog.major,
		};
	} catch {
		throw new ListError(previous ? "SOURCE_CHANGED" : "SOURCE_INVALID");
	}
}
