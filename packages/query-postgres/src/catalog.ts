import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { keyValue } from "./codecs.js";
import { relationshipTables } from "./relationships.js";
import { configs, searchEvidence } from "./search-evidence.js";
import type { Dimension } from "./select-types.js";
import { qualified } from "./sql.js";
import { type KeyCodec, type QueryOptions, requireSource as check } from "./types.js";

export type Registry = Pick<
	Required<QueryOptions>,
	"source" | "authorityTables" | "tenantSetting"
> & { readonly dimensions?: readonly Dimension[] };

function roots(registry: Registry) {
	const names = new Map(
		[
			registry.source,
			...registry.authorityTables,
			...(registry.dimensions ?? []),
			...relationshipTables(registry.source),
		].map((t) => [qualified(t), { s: t.schema, n: t.table }]),
	);
	return [...names.keys()].sort().map((key) => ({ key, ...names.get(key) }));
}

// The owner sends this as one simple-protocol message before the first SELECT.
// LOCK TABLE recurses even though ordinary data scans will use ONLY.
export function preamble(registry: Registry) {
	return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path=pg_catalog,pg_temp;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle='ISO, YMD';
SET LOCAL row_security=on;
SET LOCAL standard_conforming_strings=on;
LOCK TABLE ${roots(registry)
		.map((t) => t.key)
		.join(", ")} IN ACCESS SHARE MODE`;
}

// One catalog snapshot. Use JSON field access for release-specific columns
// so older parsers do not have to resolve them. Keep missing and false distinct.
// Registration checks occupied namespaces without setting anything. On reuse,
// guard set_config itself so a new collision cannot configure an extension.
const sql = (search: boolean) => `
WITH RECURSIVE occupied(prefix) AS MATERIALIZED (
 SELECT lower(extname::text COLLATE pg_catalog."C") FROM pg_catalog.pg_extension
 UNION SELECT lower(split_part(name,'.',1) COLLATE pg_catalog."C")
 FROM pg_catalog.pg_settings WHERE strpos(name,'.')>0
), settings AS MATERIALIZED (
 SELECT CASE WHEN $2::text IS NOT NULL THEN set_config($2,$3::text,true) END AS tenant_setting
 WHERE NOT EXISTS (SELECT 1 FROM occupied WHERE prefix=split_part($2::text,'.',1))
), names AS (
 SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(s text,n text)
), roots AS (
 SELECT c.oid FROM names d JOIN pg_namespace n ON n.nspname=d.s
 JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=d.n
), tree(id) AS (
 SELECT oid FROM roots UNION SELECT i.inhrelid FROM pg_inherits i JOIN tree t ON i.inhparent=t.id
), attrs AS (
 SELECT a.* FROM tree JOIN pg_attribute a ON attrelid=id WHERE attnum>0 AND NOT attisdropped
), types(id) AS (
 SELECT atttypid FROM attrs UNION SELECT t.typbasetype FROM types b JOIN pg_type t ON t.oid=b.id WHERE t.typtype='d'
), idx AS (
 SELECT i.* FROM pg_index i JOIN tree ON i.indrelid=id WHERE i.indisunique
), evidence(kind,v) AS (
 SELECT 'namespace',jsonb_build_array(prefix) FROM occupied
 UNION ALL SELECT 'relation',jsonb_build_array(c.oid::bigint,n.nspname,c.relname,c.relkind,c.relpersistence,c.relispartition,
 c.relrowsecurity,c.relforcerowsecurity,CASE WHEN c.oid IN (SELECT oid FROM roots) THEN row_security_active(c.oid) END)
 FROM tree JOIN pg_class c ON c.oid=id JOIN pg_namespace n ON n.oid=c.relnamespace
 UNION ALL SELECT 'link',jsonb_build_array(i.inhrelid::bigint,i.inhparent::bigint,to_jsonb(i)->'inhdetachpending')
 FROM pg_inherits i WHERE inhrelid IN (SELECT id FROM tree) OR inhrelid IN (SELECT indexrelid FROM idx)
 UNION ALL SELECT 'attr',jsonb_build_array(attrelid::bigint,attnum,attname,atttypid::bigint,atttypmod,attnotnull,attcollation::bigint,attgenerated,quote_ident(attname),
 CASE WHEN attrelid IN (SELECT oid FROM roots) THEN has_column_privilege(attrelid,attnum,'SELECT') ELSE true END) FROM attrs
 UNION ALL SELECT 'type',jsonb_build_array(t.oid::bigint,n.nspname,t.typname,t.typtype,t.typbasetype::bigint,t.typtypmod,t.typcollation::bigint,
 CASE WHEN t.typtype='e' THEN has_schema_privilege(n.oid,'USAGE') ELSE true END)
 FROM types JOIN pg_type t ON t.oid=id JOIN pg_namespace n ON n.oid=t.typnamespace
 UNION ALL SELECT 'coll',jsonb_build_array(c.oid::bigint,c.collisdeterministic) FROM pg_collation c WHERE
 c.oid IN (SELECT attcollation FROM attrs UNION SELECT unnest(indcollation) FROM idx)
 UNION ALL SELECT 'enum',jsonb_build_array(enumtypid::bigint,enumlabel,enumsortorder,oid::bigint) FROM pg_enum WHERE enumtypid IN (SELECT id FROM types)
 UNION ALL SELECT 'constraint',jsonb_build_array(c.oid::bigint,conrelid::bigint,contype,conkey,conindid::bigint,convalidated,
 to_jsonb(c)->'conenforced',condeferrable,connoinherit,pg_get_expr(conbin,conrelid,false))
 FROM pg_constraint c WHERE conrelid IN (SELECT id FROM tree) AND contype IN ('n','c','u','p')
 UNION ALL SELECT 'slot',jsonb_build_array(i.indexrelid::bigint,i.indrelid::bigint,am.amname,i.indnkeyatts,i.indkey::smallint[],
 i.indisvalid,i.indisready,i.indislive,i.indimmediate,i.indpred IS NULL,i.indexprs IS NULL,
 k,ns.nspname,oc.opcname,i.indcollation[k]::bigint,oc.oid::bigint)
 FROM idx i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_am am ON am.oid=x.relam
 CROSS JOIN LATERAL generate_series(0,i.indnkeyatts-1) g(k)
 JOIN pg_opclass oc ON oc.oid=i.indclass[k] JOIN pg_namespace ns ON ns.oid=oc.opcnamespace
 UNION ALL SELECT 'policy',jsonb_build_array(polrelid::bigint,polcmd,polroles,(0::oid=ANY(polroles) OR EXISTS
 (SELECT 1 FROM unnest(polroles) x WHERE x<>0 AND pg_has_role(current_user,x,'USAGE'))),polpermissive,
 pg_get_expr(polqual,polrelid,false),oid::bigint)
 FROM pg_policy WHERE polrelid IN (SELECT oid FROM roots) AND polcmd IN ('*','r')
 ${search ? searchEvidence : ""}
)
SELECT current_setting('server_version_num'),current_setting('server_encoding'),current_setting('client_encoding'),
 current_user,encode(timestamptz_send(transaction_timestamp()),'hex'),kind,v::text,count(*) OVER ()::text,(SELECT oid::text FROM pg_roles WHERE rolname=current_user)
FROM evidence CROSS JOIN settings WHERE tenant_setting IS NOT DISTINCT FROM $3::text`;

// Private experiment, unreachable from the package entry point. A name covers one
// of the two fixed SQL texts above and nothing else, so it cannot carry a tenant,
// a role, a value or an identifier.
const statementNames = new Map(
	[sql(false), sql(true)].map((text) => [
		text,
		`rb_catalog_v1_${createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32)}`,
	]),
);

export interface CatalogSession {
	readonly driver: string;
	readonly model: "dedicated" | "session-affine" | "transaction" | "unknown";
	readonly reset: "none" | "unverified";
	readonly statementNames: "controlled" | "unmanaged";
}
const sessions = new WeakMap<Pool, CatalogSession>();
export function qualifyCatalogSession(pool: Pool, session: CatalogSession) {
	sessions.set(pool, Object.freeze({ ...session }));
}
// Every condition has to be stated and match. Anything else keeps the unnamed query.
export function preparesCatalog(pool: Pool, major: number) {
	const session = sessions.get(pool);
	return (
		major === 18 &&
		session?.driver === "8.23.1" &&
		(session.model === "dedicated" || session.model === "session-affine") &&
		session.reset === "none" &&
		session.statementNames === "controlled"
	);
}

function catalogQuery(registry: Registry, tenant?: string) {
	const names = configs(registry);
	return {
		text: sql(names.length > 0),
		values: [
			JSON.stringify(roots(registry).map(({ s, n }) => ({ s, n }))),
			tenant === undefined ? null : registry.tenantSetting,
			tenant ?? null,
			...(names.length ? [`[${names.join(",")}]`] : []),
		],
		rowMode: "array" as const,
		types: { getTypeParser: () => (text: string) => text },
	};
}

// Decode positional records at the driver boundary, then give the proof
// named fields. No truthiness conversions on versioned catalog flags.
function integer(v: unknown) {
	check(Number.isSafeInteger(v));
	return v as number;
}
function oid(v: unknown) {
	const id = integer(v);
	check(id > 0 && id <= 4294967295);
	return id;
}
function string(v: unknown) {
	check(typeof v === "string");
	return v;
}
function bool(v: unknown) {
	check(typeof v === "boolean");
	return v;
}
function numbers(v: unknown) {
	check(Array.isArray(v));
	return v.map(integer);
}
function nullable<T>(v: unknown, read: (v: unknown) => T) {
	return v === null ? null : read(v);
}
const decoders = {
	search: (v: unknown[]) => ({
		schema: string(v[0]),
		name: string(v[1]),
		id: oid(v[2]),
		namespace: oid(v[3]),
		owner: oid(v[4]),
		parser: oid(v[5]),
		safe: bool(v[6]),
		map: string(v[7]),
		literal: string(v[8]),
	}),
	namespace: (v: unknown[]) => ({ prefix: string(v[0]) }),
	relation: (v: unknown[]) => ({
		id: oid(v[0]),
		schema: string(v[1]),
		table: string(v[2]),
		kind: string(v[3]),
		persistence: string(v[4]),
		partition: bool(v[5]),
		security: bool(v[6]),
		force: bool(v[7]),
		active: nullable(v[8], bool),
	}),
	link: (v: unknown[]) => ({ child: oid(v[0]), parent: oid(v[1]), pending: nullable(v[2], bool) }),
	attr: (v: unknown[]) => ({
		relation: oid(v[0]),
		num: integer(v[1]),
		name: string(v[2]),
		type: oid(v[3]),
		mod: integer(v[4]),
		notNull: bool(v[5]),
		coll: integer(v[6]),
		generated: string(v[7]),
		quoted: string(v[8]),
		selectable: bool(v[9]),
	}),
	type: (v: unknown[]) => ({
		id: oid(v[0]),
		schema: string(v[1]),
		name: string(v[2]),
		kind: string(v[3]),
		base: integer(v[4]),
		mod: integer(v[5]),
		coll: integer(v[6]),
		schemaUsable: bool(v[7]),
	}),
	coll: (v: unknown[]) => ({ id: oid(v[0]), deterministic: bool(v[1]) }),
	enum: (v: unknown[]) => {
		const sort = v[2];
		check(typeof sort === "number" && Number.isFinite(sort));
		return { type: oid(v[0]), label: string(v[1]), sort, id: oid(v[3]) };
	},
	constraint: (v: unknown[]) => ({
		id: oid(v[0]),
		relation: oid(v[1]),
		kind: string(v[2]),
		keys: nullable(v[3], numbers),
		index: integer(v[4]),
		validated: bool(v[5]),
		enforced: nullable(v[6], bool),
		deferrable: bool(v[7]),
		noInherit: bool(v[8]),
		expr: nullable(v[9], string),
	}),
	slot: (v: unknown[]) => ({
		id: oid(v[0]),
		relation: oid(v[1]),
		method: string(v[2]),
		size: integer(v[3]),
		keys: numbers(v[4]),
		valid: bool(v[5]),
		ready: bool(v[6]),
		live: bool(v[7]),
		immediate: bool(v[8]),
		whole: bool(v[9]),
		plain: bool(v[10]),
		position: integer(v[11]),
		schema: string(v[12]),
		op: string(v[13]),
		coll: integer(v[14]),
		opId: oid(v[15]),
	}),
	policy: (v: unknown[]) => ({
		relation: oid(v[0]),
		command: string(v[1]),
		roles: arrayRoles(v[2]),
		applicable: bool(v[3]),
		permissive: bool(v[4]),
		expr: nullable(v[5], string),
		id: oid(v[6]),
	}),
};
function arrayRoles(v: unknown) {
	check(Array.isArray(v) && v.length > 0 && v.every((x) => /^\d+$/.test(String(x))));
	return v.map(String).sort();
}

type RecordsByKind = { [K in keyof typeof decoders]: ReturnType<(typeof decoders)[K]>[] };
export type Catalog = RecordsByKind & { major: number; role: string; roleId: number };
export type Attribute = Catalog["attr"][number];
export type Constraint = Catalog["constraint"][number];

export function decodeCatalog(rows: unknown[][]) {
	const head = rows[0];
	check(head && head.length === 9 && head[7] === String(rows.length));
	const [version, server, client, user, clock] = head;
	check(
		/^\d{6}$/.test(string(version)) &&
			server === "UTF8" &&
			client === "UTF8" &&
			string(user).length > 0 &&
			/^[a-f0-9]{16}$/.test(string(clock)),
	);
	const major = Math.floor(Number(version) / 10000);
	check(major >= 13 && major <= 18);
	const catalog: Catalog = {
		major,
		role: string(user),
		roleId: oid(Number(string(head[8]))),
		namespace: [],
		search: [],
		relation: [],
		link: [],
		attr: [],
		type: [],
		coll: [],
		enum: [],
		constraint: [],
		slot: [],
		policy: [],
	};
	for (const row of rows) {
		check(row.length === 9 && [0, 1, 2, 3, 4, 7, 8].every((i) => row[i] === head[i]));
		const kind = string(row[5]) as keyof typeof decoders;
		check(Object.hasOwn(decoders, kind));
		const raw: unknown = JSON.parse(string(row[6]));
		check(Array.isArray(raw));
		const data = decoders[kind](raw);
		check(Object.keys(data).length === raw.length);
		const target: unknown[] = catalog[kind];
		target.push(data);
	}
	return { catalog, clockHex: string(clock) };
}

// Registration never sets a tenant. Revalidation derives the need for the
// transaction-local setting from the previously admitted registry.
export async function fetchCatalog(
	client: PoolClient,
	registry: Registry,
	previous?: { readonly activeRls: boolean },
	authenticatedTenant?: string,
	prepared = false,
) {
	const tenant = previous?.activeRls
		? keyValue(registry.source.tenant.codec as KeyCodec, authenticatedTenant, "REQUEST_INVALID")
		: undefined;
	const query = catalogQuery(registry, tenant);
	const name = prepared && previous ? statementNames.get(query.text) : undefined;
	return (await client.query<unknown[]>(name ? { ...query, name } : query)).rows;
}
