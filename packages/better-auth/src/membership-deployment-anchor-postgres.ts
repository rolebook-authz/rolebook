import type { AnchorSpec, LedgerTuple, Refusal } from "./membership-deployment-anchor-plan.js";
import type { AnchorInventory } from "./membership-deployment-anchor.js";
import { render, requireUtf8, statementColumns } from "./membership-evidence.js";
import {
	PG_LOCK_TIMEOUT,
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	distinctLockedOids,
	requireExactLocks,
	requireOid,
	pgErrorCode,
	pgLockRefusal,
	pgLockStatement,
} from "./membership-inspection-postgres-identity.js";
import type { InspectionQuery as Query } from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

const target = '"rolebook_membership"."rblm_deployment_anchor"';
const path = "SET LOCAL search_path = pg_catalog, pg_temp";
const createTable = `CREATE TABLE "rolebook_membership"."rblm_deployment_anchor" (
  singleton pg_catalog.int2 NOT NULL,
  format_version pg_catalog.int2 NOT NULL,
  deployment_id pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  ledger_schema pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  deployment_table pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  families_table pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  bindings_table pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  source pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  catalog pg_catalog.text COLLATE pg_catalog."C" NOT NULL,
  deployment_oid pg_catalog.oid NOT NULL,
  families_oid pg_catalog.oid NOT NULL,
  bindings_oid pg_catalog.oid NOT NULL,
  CONSTRAINT rblm_anchor_pk PRIMARY KEY (singleton),
  CONSTRAINT rblm_anchor_one CHECK (singleton = 1),
  CONSTRAINT rblm_anchor_v1 CHECK (format_version = 1),
  CONSTRAINT rblm_anchor_id CHECK (pg_catalog.octet_length(deployment_id) > 0),
  CONSTRAINT rblm_anchor_names CHECK (
    pg_catalog.octet_length(ledger_schema) BETWEEN 1 AND 63 AND
    pg_catalog.octet_length(deployment_table) BETWEEN 1 AND 63 AND
    pg_catalog.octet_length(families_table) BETWEEN 1 AND 63 AND
    pg_catalog.octet_length(bindings_table) BETWEEN 1 AND 63 AND
    deployment_table <> families_table AND deployment_table <> bindings_table AND
    families_table <> bindings_table
  ),
  CONSTRAINT rblm_anchor_json CHECK (source IS JSON OBJECT AND catalog IS JSON OBJECT)
) USING heap`;
const revokeTable = `REVOKE ALL ON TABLE "rolebook_membership"."rblm_deployment_anchor" FROM PUBLIC`;
const createFunction = `CREATE FUNCTION "rolebook_membership"."rblm_anchor_refuse"()
RETURNS pg_catalog.trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER PARALLEL UNSAFE
SET search_path = pg_catalog, pg_temp
AS $guard$BEGIN RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'immutable deployment anchor'; END;$guard$`;
const revokeFunction = `REVOKE ALL ON FUNCTION "rolebook_membership"."rblm_anchor_refuse"() FROM PUBLIC`;
const insert = `INSERT INTO "rolebook_membership"."rblm_deployment_anchor"
  (singleton, format_version, deployment_id, ledger_schema, deployment_table,
   families_table, bindings_table, source, catalog, deployment_oid, families_oid, bindings_oid)
VALUES (1, 1, $1, $2, $3, $4, $5, $6, $7,
        $8::pg_catalog.oid, $9::pg_catalog.oid, $10::pg_catalog.oid)
RETURNING tableoid::pg_catalog.text AS rb_tableoid`;
const createTrigger = `CREATE TRIGGER "rblm_anchor_immutable"
BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
ON "rolebook_membership"."rblm_deployment_anchor"
FOR EACH STATEMENT EXECUTE FUNCTION "rolebook_membership"."rblm_anchor_refuse"()`;
const enable = `ALTER TABLE ONLY "rolebook_membership"."rblm_deployment_anchor"
  ENABLE ALWAYS TRIGGER "rblm_anchor_immutable"`;

// PostgreSQL 18.7 deparses BETWEEN as two inclusive comparisons.
const checks = new Map([
	["rblm_anchor_one", "(singleton = 1)"],
	["rblm_anchor_v1", "(format_version = 1)"],
	["rblm_anchor_id", "(octet_length(deployment_id) > 0)"],
	[
		"rblm_anchor_names",
		"(((octet_length(ledger_schema) >= 1) AND (octet_length(ledger_schema) <= 63)) AND ((octet_length(deployment_table) >= 1) AND (octet_length(deployment_table) <= 63)) AND ((octet_length(families_table) >= 1) AND (octet_length(families_table) <= 63)) AND ((octet_length(bindings_table) >= 1) AND (octet_length(bindings_table) <= 63)) AND (deployment_table <> families_table) AND (deployment_table <> bindings_table) AND (families_table <> bindings_table))",
	],
	["rblm_anchor_json", "((source IS JSON OBJECT) AND (catalog IS JSON OBJECT))"],
]);
const body = createFunction.split("$guard$")[1];
const locks = PG_NON_CATALOG_ACCESS_SHARE_LOCKS;
const fenceLockSql = locks.replace("AccessShareLock", "ShareRowExclusiveLock");
const writeLocks = locks.replace("AccessShareLock", "RowExclusiveLock");
const creationLocks = locks.replace("AccessShareLock", "AccessExclusiveLock");
const acl = (kind: string, owner: string, grants: string, allowed: string) => `NOT EXISTS (
 SELECT FROM aclexplode(coalesce(${grants},acldefault('${kind}',${owner}))) a
 WHERE a.grantee<>${owner} AND (a.grantee=0 OR a.is_grantable OR a.privilege_type COLLATE "C"<>'${allowed}'))`;

// Catalog statements below run only with pg_catalog first and pg_temp last.
const namespace = `SELECT n.oid::text AS oid, n.nspowner=(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER) AS owner,
 has_schema_privilege(n.oid,'USAGE') AS usable, has_schema_privilege(n.oid,'CREATE') AS writable,
 ${acl("n", "n.nspowner", "n.nspacl", "USAGE")}
 AND NOT EXISTS (SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
 WHERE d.defaclrole=n.nspowner AND d.defaclnamespace IN (0,n.oid)
 AND d.defaclobjtype IN ('r','f') AND a.grantee<>n.nspowner
 AND (a.grantee=0 OR a.is_grantable OR d.defaclobjtype='f' OR a.privilege_type COLLATE "C"<>'SELECT')) AS safe,
 EXISTS(SELECT FROM pg_class c WHERE c.relname='rblm_deployment_anchor' AND c.relnamespace<>n.oid
 AND (c.relpersistence<>'t' OR c.relnamespace=pg_my_temp_schema())) AS shadow,
 (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace=n.oid) AS relations,
 (SELECT count(*)::int FROM pg_type t WHERE t.typnamespace=n.oid) AS types,
 (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace=n.oid) AS routines,
 EXISTS(SELECT FROM pg_depend d WHERE d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
 AND d.classid NOT IN ('pg_class'::regclass,'pg_proc'::regclass,'pg_type'::regclass,'pg_constraint'::regclass)) AS extra,
 to_regclass('"rolebook_membership"."rblm_deployment_anchor"')::oid::text AS anchor
 FROM pg_namespace n WHERE n.nspname='rolebook_membership'`;

const relation = `SELECT c.oid::text AS oid, n.oid::text AS namespace,
 has_schema_privilege(n.oid,'USAGE') AND has_table_privilege(c.oid,'SELECT')
 AND CASE WHEN c.relkind OPERATOR(pg_catalog.=) 'r'::pg_catalog."char"
 THEN pg_catalog.has_column_privilege(c.oid,'tableoid'::pg_catalog.name,'SELECT'::pg_catalog.text)
 ELSE false END AS readable,
 c.relkind='r' AND c.relpersistence='p' AND c.reloftype=0 AND NOT c.relispartition
 AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity AND NOT c.relhasrules
 AND NOT EXISTS(SELECT FROM pg_inherits WHERE inhrelid=c.oid OR inhparent=c.oid)
 AND NOT EXISTS(SELECT FROM pg_policy WHERE polrelid=c.oid)
 AND NOT EXISTS(SELECT FROM pg_rewrite WHERE ev_class=c.oid)
 AND c.relam=(SELECT oid FROM pg_am WHERE amname='heap') AS plain,
 c.relowner=n.nspowner AND ${acl("r", "c.relowner", "c.relacl", "SELECT")}
 AND NOT EXISTS(SELECT FROM pg_attribute WHERE attrelid=c.oid AND attacl IS NOT NULL) AS safe,
 EXISTS(SELECT FROM pg_type t JOIN pg_type a ON a.oid=t.typarray WHERE t.oid=c.reltype AND t.typrelid=c.oid
 AND t.typtype='c' AND t.typname=c.relname AND t.typnamespace=n.oid AND t.typowner=c.relowner
 AND a.typnamespace=n.oid AND a.typowner=c.relowner AND a.typelem=t.oid AND a.typname='_rblm_deployment_anchor') AS rowtype
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid=$1::oid`;
const attributes = `SELECT a.attname AS name,a.attnum AS pos,a.atttypid::int AS type,
 a.attnotnull AND NOT a.attisdropped AND NOT a.atthasdef AND NOT a.atthasmissing
 AND a.attidentity='' AND a.attgenerated='' AND a.atttypmod=-1 AND a.attndims=0
 AND a.attislocal AND a.attinhcount=0 AND a.attcollation=CASE WHEN a.atttypid=25 THEN 'pg_catalog."C"'::regcollation::oid ELSE 0::oid END
 AND EXISTS(SELECT FROM pg_constraint k WHERE k.conrelid=a.attrelid AND k.contype='n' AND k.conkey=ARRAY[a.attnum] AND k.convalidated AND k.conenforced AND k.conislocal)
 AND has_column_privilege(a.attrelid,a.attnum,'SELECT') AS valid
 FROM pg_attribute a WHERE a.attrelid=$1::oid AND a.attnum>0 ORDER BY a.attnum LIMIT 13`;
const guard = `SELECT ${acl("f", "p.proowner", "p.proacl", "")} AS safe,
 t.tgname='rblm_anchor_immutable' AND t.tgtype=62 AND t.tgenabled='A' AND NOT t.tgisinternal
 AND t.tgconstraint=0 AND t.tgconstrrelid=0 AND t.tgconstrindid=0 AND t.tgparentid=0
 AND NOT t.tgdeferrable AND NOT t.tginitdeferred AND t.tgnargs=0 AND octet_length(t.tgargs)=0
 AND t.tgattr=''::int2vector AND t.tgqual IS NULL AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
 AND p.pronamespace=n.oid AND p.proowner=n.nspowner AND p.proname='rblm_anchor_refuse'
 AND p.prokind='f' AND p.prorettype='trigger'::regtype AND p.pronargs=0 AND p.provariadic=0
 AND p.prosupport=0 AND p.pronargdefaults=0 AND p.proargdefaults IS NULL AND p.proallargtypes IS NULL
 AND p.probin IS NULL AND p.prosqlbody IS NULL AND NOT p.proretset AND NOT p.prosecdef
 AND NOT p.proleakproof AND NOT p.proisstrict AND p.provolatile='v' AND p.proparallel='u'
 AND l.lanname='plpgsql' AND l.lanpltrusted AND l.lanvalidator<>0
 AND p.proconfig COLLATE "C"=ARRAY['search_path=pg_catalog, pg_temp'] AND octet_length(p.prosrc)<=4096
 AND p.prosrc COLLATE "C"=$2 AND NOT EXISTS(SELECT FROM pg_trigger other WHERE other.tgfoid=p.oid AND other.oid<>t.oid) AS valid
 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
 JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_language l ON l.oid=p.prolang WHERE t.tgrelid=$1::oid LIMIT 2`;
const primary = `SELECT i.indexrelid::text AS oid, x.relname='rblm_anchor_pk' AND x.relkind='i' AND x.relpersistence='p'
 AND x.relowner=c.relowner AND x.relnamespace=c.relnamespace AND am.amname='btree'
 AND o.opcname='int2_ops' AND o.opcdefault AND o.opcmethod=am.oid AND o.opcnamespace='pg_catalog'::regnamespace
 AND i.indisprimary AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
 AND NOT i.indisexclusion AND NOT i.indnullsnotdistinct AND i.indnatts=1 AND i.indnkeyatts=1
 AND i.indkey='1'::int2vector AND i.indoption='0'::int2vector AND i.indcollation='0'::oidvector
 AND i.indexprs IS NULL AND i.indpred IS NULL AS valid
 FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_class x ON x.oid=i.indexrelid
 JOIN pg_am am ON am.oid=x.relam JOIN pg_opclass o ON o.oid=i.indclass[0] WHERE i.indrelid=$1::oid LIMIT 2`;
const constraints = `SELECT k.conname AS name,k.contype AS kind,k.conindid::text AS idx,k.conkey::text AS keys,
 k.conrelid=$1::oid AND k.convalidated AND k.conenforced AND k.conislocal AND k.coninhcount=0
 AND NOT k.condeferrable AND NOT k.condeferred AND NOT k.conperiod AND k.conparentid=0
 AND (k.contype='p' OR NOT k.connoinherit)
 AND NOT EXISTS(SELECT FROM pg_depend d WHERE d.classid='pg_constraint'::regclass AND d.objid=k.oid
 AND (d.refclassid<>'pg_class'::regclass OR d.refobjid<>k.conrelid)) AS valid
 FROM pg_constraint k WHERE k.conrelid=$1::oid OR k.confrelid=$1::oid LIMIT 19`;
const deparse = `SELECT conname AS name,CASE WHEN octet_length(pg_get_expr(conbin,conrelid))<=16384 THEN pg_get_expr(conbin,conrelid) END AS expr FROM pg_constraint WHERE conrelid=$1::oid AND contype='c'`;
const auxiliary = `SELECT i.indexrelid::text AS oid FROM pg_index i WHERE i.indrelid=$1::oid
 UNION ALL SELECT reltoastrelid::text FROM pg_class WHERE oid=$1::oid AND reltoastrelid<>0
 UNION ALL SELECT i.indexrelid::text FROM pg_index i JOIN pg_class c ON c.reltoastrelid=i.indrelid WHERE c.oid=$1::oid`;

type Descriptor = Readonly<{ oid: string; namespace: string; aux: readonly string[] }>;
type Identity = Readonly<{ oid: string; namespace: string; bare: unknown }>;
const vacant = Object.freeze({ state: "vacant" as const });
const present = Object.freeze({ state: "present" as const });
const locked = Object.freeze({ locked: true as const });

export function postgresAnchor(s: AnchorSpec) {
	type Token = Readonly<{ oid: string; namespace: string }>;
	const pgVerified = new WeakMap<Query, { token: Token; relation: Descriptor }>();
	const fields = [
		"singleton",
		"format_version",
		...s.columns,
		"deployment_oid",
		"families_oid",
		"bindings_oid",
	];
	async function enter(q: Query) {
		const rows = await q(
			`SELECT pg_catalog.current_setting('search_path') AS original,${render(statementColumns("postgres", false))}`,
			[],
		);
		const r = rows[0];
		if (!r || rows.length !== 1 || typeof r.original !== "string") return s.fail();
		requireUtf8(r);
		await q(path, []);
		return r.original;
	}
	async function restore(q: Query, original: string) {
		const rows = await q("SELECT pg_catalog.set_config('search_path',$1,true) AS restored", [
			original,
		]);
		if (rows.length !== 1 || rows[0]?.restored !== original) s.fail();
	}
	async function lock(q: Query, sql: string) {
		try {
			await q(pgLockStatement(sql), []);
			return locked;
		} catch (error) {
			const reason = pgLockRefusal(error);
			if (!reason) throw error;
			if (reason !== "relation_missing") return s.refuse(reason);
			return s.refuse(
				sql !== target
					? "ledger_mismatch"
					: pgErrorCode(error) === "3F000"
						? "namespace_missing"
						: "anchor_missing",
			);
		}
	}
	const lockPostgres = (q: Query) => lock(q, target);
	async function resolve(q: Query, i: -1 | 0 | 1 | 2): Promise<Identity> {
		const rows = await q(
			`SELECT c.oid::pg_catalog.text AS oid,c.relnamespace::pg_catalog.text AS namespace,
 pg_catalog.to_regclass($2)::pg_catalog.oid::pg_catalog.text AS bare FROM pg_catalog.pg_class c
 WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1)::pg_catalog.oid`,
			i === -1 ? [target, quote(s.table)] : [s.qualified[i], quote(s.names[i])],
		);
		const r = rows[0];
		if (!r || rows.length !== 1) return s.fail();
		if (r.bare !== null) requireOid(r.bare);
		return Object.freeze({
			oid: requireOid(r.oid),
			namespace: requireOid(r.namespace),
			bare: r.bare,
		});
	}
	async function pin(q: Query, i: -1 | 0 | 1 | 2, d: Descriptor) {
		const live = await resolve(q, i);
		if (
			live.oid !== d.oid ||
			live.namespace !== d.namespace ||
			(live.bare !== null && live.bare !== d.oid)
		)
			s.fail();
	}
	async function slot(q: Query) {
		const rows = await q(namespace, []);
		if (!rows.length) return s.refuse("namespace_missing");
		const n = rows[0];
		if (!n || rows.length !== 1) return s.fail();
		requireOid(n.oid);
		if (n.usable !== true) return s.refuse("privilege_missing");
		if (n.safe !== true) return s.refuse("unsafe_privileges");
		if (n.shadow !== false || n.extra !== false) return s.refuse("name_conflict");
		if (n.anchor === null) {
			if (n.relations !== 0 || n.types !== 0 || n.routines !== 0) return s.refuse("name_conflict");
			if (n.owner !== true || n.writable !== true) return s.refuse("privilege_missing");
			return vacant;
		}
		requireOid(n.anchor);
		return n.relations === 2 && n.types === 2 && n.routines === 1
			? present
			: s.refuse("name_conflict");
	}
	async function inventoryPostgres(q: Query): Promise<AnchorInventory> {
		const old = await enter(q);
		const result = await slot(q);
		if (result === present) {
			const anchor = await shape(q, await resolve(q, -1), -1);
			if ("reason" in anchor) {
				await restore(q, old);
				return s.refused(anchor);
			}
		}
		await restore(q, old);
		return "reason" in result ? s.refused(result) : result;
	}
	async function shape(
		q: Query,
		identity: Identity,
		i: number,
		sealed = true,
	): Promise<Descriptor | Refusal> {
		const { oid, namespace } = identity;
		const rows = await q(relation, [oid]);
		const r = rows[0];
		if (!r || rows.length !== 1 || r.oid !== oid || r.namespace !== namespace) return s.fail();
		if (identity.bare !== null && identity.bare !== oid) return s.refuse("resolution_mismatch");
		if (r.plain !== true) return s.refuse("relation_incompatible");
		if (r.readable !== true) return s.refuse("privilege_missing");
		if (i <= 0) {
			const names = i < 0 ? fields : s.header;
			const cols = await q(attributes, [oid]);
			if (
				cols.length !== names.length ||
				!cols.every(
					(v, j) =>
						v.name === names[j] &&
						v.pos === j + 1 &&
						v.valid === true &&
						v.type === (i === 0 ? 25 : j < 2 ? 21 : j < 9 ? 25 : 26),
				)
			)
				return s.refuse("relation_incompatible");
		}
		if (i < 0) {
			const state = await slot(q);
			if ("reason" in state) return state;
			if (state !== present || r.rowtype !== true) return s.refuse("relation_incompatible");
			if (r.safe !== true) return s.refuse("unsafe_privileges");
			const indexes = await q(primary, [oid]);
			if (indexes.length !== 1 || indexes[0]?.valid !== true)
				return s.refuse("relation_incompatible");
			const pk = requireOid(indexes[0].oid);
			const all = await q(constraints, [oid]);
			if (
				all.length !== 18 ||
				!all.every((k) => k.valid === true) ||
				!all.some(
					(k) => k.kind === "p" && k.name === "rblm_anchor_pk" && k.idx === pk && k.keys === "{1}",
				) ||
				!fields.every((name, j) =>
					all.some(
						(k) =>
							k.kind === "n" && k.name === `${s.table}_${name}_not_null` && k.keys === `{${j + 1}}`,
					),
				) ||
				all.filter((k) => k.kind === "c").length !== 5
			)
				return s.refuse("relation_incompatible");
			const expressions = await q(deparse, [oid]);
			for (const [name, expr] of checks)
				if (!expressions.some((k) => k.name === name && k.expr === expr))
					return s.refuse("relation_incompatible");
			const triggers = await q(guard, [oid, body as string]);
			if (sealed ? triggers.length !== 1 || triggers[0]?.valid !== true : triggers.length !== 0)
				return s.refuse("trigger_mismatch");
			if (sealed && triggers[0]?.safe !== true) return s.refuse("unsafe_privileges");
		}
		const aux = Object.freeze([...distinctLockedOids(await q(auxiliary, [oid]))]);
		return Object.freeze({ oid, namespace, aux });
	}
	function unique(oids: readonly string[]) {
		const result = new Set(oids.map(requireOid));
		if (result.size !== oids.length) s.fail();
		return result;
	}
	async function verifyPostgres(q: Query, prior: readonly string[]) {
		pgVerified.delete(q);
		const id = await resolve(q, -1);
		requireExactLocks(await q(locks, []), unique([...prior, id.oid]));
		const old = await enter(q);
		const relation = await shape(q, id, -1);
		await restore(q, old);
		if ("reason" in relation) return relation;
		const token = Object.freeze({ oid: relation.oid, namespace: relation.namespace });
		pgVerified.set(q, { token, relation });
		return token;
	}
	async function identities(q: Query): Promise<LedgerTuple<Identity>> {
		return Object.freeze([await resolve(q, 0), await resolve(q, 1), await resolve(q, 2)]);
	}
	async function ledgers(
		q: Query,
		ids: LedgerTuple<Identity>,
	): Promise<LedgerTuple<Descriptor> | Refusal> {
		const old = await enter(q);
		const result = await ledgerShapes(q, ids);
		await restore(q, old);
		return result;
	}
	async function ledgerShapes(
		q: Query,
		ids: LedgerTuple<Identity>,
	): Promise<LedgerTuple<Descriptor> | Refusal> {
		const deployment = await shape(q, ids[0], 0);
		if ("reason" in deployment) return deployment;
		const families = await shape(q, ids[1], 1);
		if ("reason" in families) return families;
		const bindings = await shape(q, ids[2], 2);
		if ("reason" in bindings) return bindings;
		return Object.freeze([deployment, families, bindings]);
	}
	// Never adopt a fresh baseline. A read may open only this relation's own
	// indexes and TOAST storage, even when it returns no rows.
	async function delta(q: Query, before: Set<string>, allowed: readonly string[]) {
		const after = distinctLockedOids(await q(locks, []));
		for (const oid of before) if (!after.has(oid)) s.fail();
		for (const oid of after) if (!before.has(oid) && !allowed.includes(oid)) s.fail();
		return after;
	}
	async function read(
		q: Query,
		d: Descriptor,
		seal: boolean,
		oids: LedgerTuple,
		before: Set<string>,
	) {
		await pin(q, seal ? -1 : 0, d);
		if (!before.has(d.oid)) s.fail();
		requireExactLocks(await q(locks, []), before);
		const extra = seal
			? "r.singleton,r.format_version,r.deployment_oid::pg_catalog.text,r.families_oid::pg_catalog.text,r.bindings_oid::pg_catalog.text,"
			: "";
		const rows = await q(
			`SELECT r.tableoid::pg_catalog.text AS rb_tableoid,${extra}${s.projection("postgres", seal)} FROM ONLY ${seal ? target : s.qualified[0]} AS r LIMIT 2`,
			[],
		);
		const after = await delta(q, before, d.aux);
		await pin(q, seal ? -1 : 0, d);
		for (const row of rows) if (row.rb_tableoid !== d.oid) s.fail();
		return { result: s.compare("postgres", rows, seal, oids), after };
	}
	async function finish(
		q: Query,
		anchor: Descriptor,
		relations: LedgerTuple<Descriptor>,
		before: Set<string>,
	) {
		const oids: LedgerTuple = [relations[0].oid, relations[1].oid, relations[2].oid];
		const first = await read(q, anchor, true, oids, before);
		if (!first.result.anchorMatches) return first.result;
		const second = await read(q, relations[0], false, oids, first.after);
		if (second.result.anchorMatches) {
			await pin(q, -1, anchor);
			for (const i of [0, 1, 2] as const) await pin(q, i, relations[i]);
			requireExactLocks(await q(locks, []), second.after);
		}
		return second.result;
	}
	async function readPostgres(q: Query, token: Token, oids: LedgerTuple, held: readonly string[]) {
		const verified = pgVerified.get(q);
		if (!verified || !Object.is(verified.token, token)) return s.fail();
		const anchor = verified.relation;
		const before = unique(held);
		const ids = await identities(q);
		if (
			oids.length !== 3 ||
			!ids.every((id, i) => id.oid === oids[i] && before.has(id.oid)) ||
			!before.has(anchor.oid)
		)
			s.fail();
		unique([...oids, anchor.oid]);
		requireExactLocks(await q(locks, []), before);
		const relations = await ledgers(q, ids);
		if ("reason" in relations) return relations;
		return finish(q, anchor, relations, before);
	}
	async function inspect(q: Query) {
		await q(PG_LOCK_TIMEOUT, []);
		const first = await lockPostgres(q);
		if ("reason" in first) return first;
		for (const sql of s.qualified) {
			const next = await lock(q, sql);
			if ("reason" in next) return next;
		}
		const id = await resolve(q, -1);
		const ids = await identities(q);
		const before = unique([id.oid, ...ids.map((ledger) => ledger.oid)]);
		requireExactLocks(await q(locks, []), before);
		const relations = await ledgers(q, ids);
		if ("reason" in relations) return relations;
		const old = await enter(q);
		const anchor = await shape(q, id, -1);
		await restore(q, old);
		return "reason" in anchor ? anchor : finish(q, anchor, relations, before);
	}
	async function bindPostgres(
		q: Query,
		oids: LedgerTuple,
		readLocks: readonly string[],
		fenceLocks: readonly string[],
	) {
		const before = unique(readLocks);
		const fenced = unique(fenceLocks);
		if (
			oids.length !== 3 ||
			!oids.every((oid) => fenced.has(oid)) ||
			![...fenced].every((oid) => before.has(oid))
		)
			s.fail();
		const ids = await identities(q);
		if (!ids.every((id, i) => id.oid === oids[i] && before.has(id.oid))) s.fail();
		requireExactLocks(await q(locks, []), before);
		requireExactLocks(await q(fenceLockSql, []), fenced);
		if ((await inventoryPostgres(q)) !== vacant) s.fail();
		const relations = await ledgers(q, ids);
		if ("reason" in relations) return s.fail();
		const writes = distinctLockedOids(await q(writeLocks, []));
		const writable = new Set<string>();
		for (const d of relations) {
			writable.add(d.oid);
			for (const oid of d.aux) writable.add(oid);
		}
		for (const oid of writes) if (!writable.has(oid)) s.fail();
		const header = await read(q, relations[0], false, oids, before);
		if (!header.result.anchorMatches) s.fail();
		const old = await enter(q);
		for (const sql of [
			createTable,
			revokeTable,
			createFunction,
			revokeFunction,
			pgLockStatement(target),
		])
			await q(sql, []);
		const identity = await resolve(q, -1);
		const created = await shape(q, identity, -1, false);
		if ("reason" in created) return s.fail();
		const exclusive = distinctLockedOids(await q(creationLocks, []));
		if (!exclusive.has(created.oid)) s.fail();
		for (const oid of exclusive) if (oid !== created.oid && !created.aux.includes(oid)) s.fail();
		const opened = await delta(q, header.after, [created.oid, ...created.aux]);
		if (!opened.has(created.oid)) s.fail();
		const rows = await q(insert, [...s.values, ...oids]);
		if (rows.length !== 1 || rows[0]?.rb_tableoid !== created.oid) s.fail();
		const written = distinctLockedOids(await q(writeLocks, []));
		if (!written.has(created.oid)) s.fail();
		for (const oid of writes) if (!written.has(oid)) s.fail();
		for (const oid of written)
			if (!writes.has(oid) && oid !== created.oid && !created.aux.includes(oid)) s.fail();
		await pin(q, -1, created);
		await q(createTrigger, []);
		await q(enable, []);
		const sealed = await shape(q, identity, -1);
		if ("reason" in sealed) return s.fail();
		await restore(q, old);
		requireExactLocks(await q(writeLocks, []), written);
		requireExactLocks(await q(creationLocks, []), exclusive);
		requireExactLocks(await q(fenceLockSql, []), unique([...fenced, sealed.oid]));
		const final = await delta(q, opened, sealed.aux);
		if (!(await finish(q, sealed, relations, final)).anchorMatches) s.fail();
	}
	return {
		inspect,
		compose: { lockPostgres, verifyPostgres, inventoryPostgres, readPostgres, bindPostgres },
	};
}
