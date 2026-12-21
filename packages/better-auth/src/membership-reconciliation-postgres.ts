import { admissionGuards, verifyRuntimeAuthority } from "./membership-activation-grants.js";
import {
	digest,
	one,
	requireFact,
	sealedRelations,
	type Session,
} from "./membership-reconciliation-layout.js";

/** The parent-side referential actions PostgreSQL attaches to a referenced table. */
const PARENT_RI = ["cascade", "noaction", "restrict", "setdefault", "setnull"].flatMap((action) => [
	`RI_FKey_${action}_del`,
	`RI_FKey_${action}_upd`,
]);

/** The child-side referential checks PostgreSQL attaches to a referencing table. */
const CHILD_RI = ["RI_FKey_check_ins", "RI_FKey_check_upd"];

// Snapshot only non-volatile catalog fields. The offline owner excludes DDL. Online comparison
// includes physical identities, indexes, trigger enablement and the bodies of guard functions.
export async function postgresLayout(s: Session, offline: boolean | "inspection") {
	return withPinnedSearchPath(s, () => pinnedLayout(s, offline), true);
}

const pinned = new WeakSet<Session>();

export async function withPinnedSearchPath<T>(
	s: Session,
	work: () => Promise<T>,
	checkUnqualified = false,
): Promise<T> {
	if (!s.pg || pinned.has(s)) return work();
	const { q } = s;
	const { original } = one(
		await q("SELECT pg_catalog.current_setting('search_path') AS original", []),
	);
	requireFact(typeof original === "string");
	// Bare names must resolve on the caller's path, before pinning catalog deparsing.
	for (const r of s.c.catalog.relations)
		if (checkUnqualified && r.resolvedUnqualified) {
			const resolved = one(
				await q(
					"SELECT pg_catalog.to_regclass(?)::pg_catalog.oid::pg_catalog.text AS actual,pg_catalog.to_regclass(?)::pg_catalog.oid::pg_catalog.text AS expected",
					[`"${r.name}"`, `"${r.schema}"."${r.name}"`],
				),
			);
			requireFact(resolved.actual && resolved.actual === resolved.expected);
		}
	// The function form, not SET LOCAL: a bound transaction admits only plain statements.
	// Both are transaction-local and revert at COMMIT or ROLLBACK.
	const pin = "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true) AS pinned";
	const restore = "SELECT pg_catalog.set_config('search_path', ?, true) AS restored";
	pinned.add(s);
	try {
		requireFact(one(await q(pin, [])).pinned === "pg_catalog, pg_temp");
		const result = await work();
		requireFact(one(await q(restore, [original])).restored === original);
		return result;
	} catch (error) {
		// In an aborted transaction restoration can raise 25P02. Preserve the retryable cause.
		try {
			await q(restore, [original]);
		} catch {}
		throw error;
	} finally {
		pinned.delete(s);
	}
}

/** A fixed name list as a PostgreSQL `name[]` literal (internal names only). */
const pgNames = (names: readonly string[]) => `'{${names.join(",")}}'::pg_catalog.name[]`;

async function pinnedLayout(s: Session, offline: boolean | "inspection") {
	const { q } = s;
	const settings = one(
		await q(
			`SELECT pg_catalog.current_setting('transaction_isolation') AS isolation,
 pg_catalog.current_setting('transaction_read_only') AS ro, pg_catalog.current_setting('server_encoding') AS encoding,
 pg_catalog.current_setting('client_encoding') AS client, pg_catalog.pg_is_in_recovery() AS recovery,
 pg_catalog.current_database() AS db, (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS cluster`,
			[],
		),
	);
	requireFact(
		(offline || settings.isolation === "serializable") &&
			(offline === "inspection" || settings.ro === "off") &&
			settings.encoding === "UTF8" &&
			settings.client === "UTF8" &&
			settings.recovery === false,
	);
	// The verified catalog includes the configured source and all three ledger tables.
	// Only track cross-table attachments for non-catalog functions. Unrelated FKs share RI functions.
	// Rolebook-owned relations are sealed whole. An application relation (`m.mapped`, its mapped
	// column numbers) omits only its unmapped columns and what touches nothing else, foreign keys
	// from tables outside the plan and their parent-side referential triggers.
	const scope = sealedRelations(s.c).map(({ schema, name, columns }) => [schema, name, columns]);
	const rows = await q(
		`WITH scope AS (SELECT (r->>0)::name AS s,(r->>1)::name AS r,
 CASE WHEN pg_catalog.jsonb_typeof(r->2)='array' THEN ARRAY(SELECT pg_catalog.jsonb_array_elements_text(r->2))::name[] END AS cols
 FROM pg_catalog.jsonb_array_elements(?::jsonb) r),
 planned AS (SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname IN ('rolebook_reconciliation','rolebook_membership') OR (n.nspname,c.relname) IN (SELECT s,r FROM scope))
 SELECT pg_catalog.json_build_array(n.oid,n.nspname,n.nspowner,n.nspacl,c.oid,c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,c.relispartition,c.relowner,c.relacl,c.relhasrules,c.reloftype,c.relam,c.relreplident,
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(d.defaclrole,d.defaclnamespace,d.defaclobjtype,d.defaclacl) ORDER BY d.oid)
 FROM pg_catalog.pg_default_acl d WHERE n.nspname IN ('rolebook_reconciliation','rolebook_membership')
 AND d.defaclrole=n.nspowner AND d.defaclnamespace IN (0,n.oid)),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(r.oid,r.rulename,r.ev_type,r.ev_enabled,r.is_instead,pg_catalog.pg_get_ruledef(r.oid)) ORDER BY r.oid) FROM pg_catalog.pg_rewrite r WHERE r.ev_class=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(p.oid,p.polname,p.polcmd,p.polpermissive,p.polroles,pg_catalog.pg_get_expr(p.polqual,p.polrelid),pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.oid) FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(h.inhrelid,h.inhparent,h.inhseqno) ORDER BY h.inhparent,h.inhseqno,h.inhrelid) FROM pg_catalog.pg_inherits h WHERE h.inhparent=c.oid OR h.inhrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(a.attnum,a.attname,a.atttypid,a.attcollation,a.attnotnull,a.attgenerated,a.attisdropped,a.attacl,a.attidentity,a.atttypmod,a.attndims,a.attislocal,a.attinhcount,pg_catalog.pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
 FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
 WHERE a.attrelid=c.oid AND a.attnum>0 AND (m.mapped IS NULL OR a.attnum=ANY(m.mapped))),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(k.oid,k.conname,k.conrelid,k.confrelid,k.contype,k.convalidated,k.conenforced,k.conislocal,pg_catalog.pg_get_constraintdef(k.oid)) ORDER BY k.oid) FROM pg_catalog.pg_constraint k
 WHERE (k.conrelid=c.oid OR k.confrelid=c.oid) AND (m.mapped IS NULL
 OR (k.conrelid=c.oid AND (k.conkey IS NULL OR pg_catalog.cardinality(k.conkey)=0
  OR 0=ANY(k.conkey) OR k.conkey OPERATOR(pg_catalog.&&) m.mapped
  OR k.confrelid IN (SELECT oid FROM planned)))
 OR (k.confrelid=c.oid AND k.conrelid IN (SELECT oid FROM planned)))),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(i.indexrelid,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid)) ORDER BY i.indexrelid) FROM pg_catalog.pg_index i
 WHERE i.indrelid=c.oid AND (m.mapped IS NULL OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
 OR i.indkey::pg_catalog.int2[] OPERATOR(pg_catalog.&&) m.mapped OR 0=ANY(i.indkey::pg_catalog.int2[]))),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(t.oid,t.tgname,t.tgenabled,pg_catalog.pg_get_triggerdef(t.oid),
 t.tgisinternal,t.tgconstraint,t.tgconstrrelid,t.tgconstrindid,t.tgdeferrable,t.tginitdeferred,
 p.oid,p.proname,p.prokind,p.prorettype,p.pronargs,p.provariadic,p.prosupport,p.pronargdefaults,p.proargdefaults,p.proallargtypes,
 p.probin,p.prosqlbody,p.proretset,p.prosecdef,p.proleakproof,p.proisstrict,p.provolatile,p.proparallel,p.prolang,
 p.proowner,p.proacl,p.prosrc,p.proconfig,l.lanname,l.lanpltrusted,l.lanvalidator,
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(other.oid,other.tgrelid,other.tgname) ORDER BY other.oid)
 FROM pg_catalog.pg_trigger other WHERE other.tgfoid=p.oid
 AND p.pronamespace<>'pg_catalog'::pg_catalog.regnamespace)) ORDER BY t.oid)
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_language l ON l.oid=p.prolang
 WHERE t.tgrelid=c.oid AND NOT (m.mapped IS NOT NULL AND t.tgisinternal
 AND p.pronamespace='pg_catalog'::pg_catalog.regnamespace AND (
  (p.proname=ANY(${pgNames(PARENT_RI)})
   AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.oid=t.tgconstraint AND k.contype='f'
    AND k.confrelid=c.oid AND k.conrelid<>c.oid AND k.conrelid=t.tgconstrrelid
    AND k.conrelid NOT IN (SELECT oid FROM planned)))
  OR (p.proname=ANY(${pgNames(CHILD_RI)})
   AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.oid=t.tgconstraint AND k.contype='f'
    AND k.conrelid=c.oid AND k.confrelid<>c.oid AND k.confrelid=t.tgconstrrelid
    AND k.conkey IS NOT NULL AND pg_catalog.cardinality(k.conkey)>0
    AND NOT (0=ANY(k.conkey)) AND NOT (k.conkey OPERATOR(pg_catalog.&&) m.mapped)
    AND k.confrelid NOT IN (SELECT oid FROM planned)))))))::text AS signature
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 LEFT JOIN scope sc ON sc.s=n.nspname AND sc.r=c.relname
 CROSS JOIN LATERAL (SELECT CASE WHEN sc.cols IS NOT NULL AND n.nspname NOT IN ('rolebook_reconciliation','rolebook_membership')
 THEN ARRAY(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
 AND a.attname=ANY(sc.cols) ORDER BY a.attnum) END AS mapped) m
 WHERE c.relpersistence<>'t' AND c.relkind NOT IN ('i','I') AND
 (n.nspname IN ('rolebook_reconciliation','rolebook_membership') OR sc.s IS NOT NULL)
 ORDER BY c.oid LIMIT 4097`,
		[JSON.stringify(scope)],
	);
	requireFact(rows.length <= 4096);
	await verifyRuntimeAuthority(s);
	const extra = await q(
		`WITH reserved AS (SELECT oid,nspname FROM pg_catalog.pg_namespace
 WHERE nspname IN ('rolebook_reconciliation','rolebook_membership'))
 SELECT 1 FROM pg_catalog.pg_class marker
 JOIN reserved n ON n.oid=marker.relnamespace
 WHERE n.nspname='rolebook_reconciliation' AND marker.relname='rblm_rec_arming'
 AND EXISTS (SELECT FROM pg_catalog.aclexplode(marker.relacl) a WHERE a.grantee<>marker.relowner)
 AND EXISTS (SELECT FROM pg_catalog.jsonb_array_elements_text(?::jsonb) AS required(relation)
 WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid=pg_catalog.to_regclass(required.relation)
 AND t.tgname='rblm_rec_admission' AND t.tgenabled='O'))
 UNION ALL SELECT 1 FROM pg_catalog.pg_proc p JOIN reserved n ON n.oid=p.pronamespace
 WHERE p.pronargs<>0 OR p.proname<>CASE n.nspname WHEN 'rolebook_reconciliation' THEN 'rblm_rec_guard' ELSE 'rblm_anchor_refuse' END
 UNION ALL SELECT 1 FROM pg_catalog.pg_type t JOIN reserved n ON n.oid=t.typnamespace
 WHERE t.typrelid=0 AND t.typelem=0
 UNION ALL SELECT 1 FROM pg_catalog.pg_operator o JOIN reserved n ON n.oid=o.oprnamespace
 UNION ALL SELECT 1 FROM pg_catalog.pg_depend d JOIN reserved n ON d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
 WHERE d.classid NOT IN ('pg_class'::regclass,'pg_proc'::regclass,'pg_type'::regclass,'pg_constraint'::regclass)
 UNION ALL SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relname='rblm_deployment_anchor' AND n.nspname<>'rolebook_membership'
 AND (c.relpersistence<>'t' OR c.relnamespace=pg_catalog.pg_my_temp_schema()) LIMIT 1`,
		[JSON.stringify(admissionGuards(s).map(([relation]) => relation))],
	);
	requireFact(!extra.length);
	return digest("postgres", [
		String(settings.db),
		String(settings.cluster),
		...rows.map((row) => String(row.signature)),
	]);
}
