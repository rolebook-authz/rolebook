import { digest, one, requireFact, type Session } from "./membership-reconciliation-layout.js";

// Snapshot only non-volatile catalog fields. The offline owner excludes DDL. Online comparison
// includes physical identities, indexes, trigger enablement and the bodies of guard functions.
export async function postgresLayout(s: Session, offline: boolean) {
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

async function pinnedLayout(s: Session, offline: boolean) {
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
			settings.ro === "off" &&
			settings.encoding === "UTF8" &&
			settings.client === "UTF8" &&
			settings.recovery === false,
	);
	// The verified catalog includes the configured source and all three ledger tables.
	const { catalog } = s.c;
	// Only track cross-table attachments for non-catalog functions. Unrelated FKs share RI functions.
	const scope = catalog.relations.map(({ schema, name }) => [schema, name]);
	const rows = await q(
		`SELECT pg_catalog.json_build_array(n.oid,n.nspname,n.nspowner,n.nspacl,c.oid,c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,c.relispartition,c.relowner,c.relacl,c.relhasrules,c.reloftype,c.relam,c.relreplident,
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(d.defaclrole,d.defaclnamespace,d.defaclobjtype,d.defaclacl) ORDER BY d.oid)
 FROM pg_catalog.pg_default_acl d WHERE n.nspname IN ('rolebook_reconciliation','rolebook_membership')
 AND d.defaclrole=n.nspowner AND d.defaclnamespace IN (0,n.oid)),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(r.oid,r.rulename,r.ev_type,r.ev_enabled,r.is_instead,pg_catalog.pg_get_ruledef(r.oid)) ORDER BY r.oid) FROM pg_catalog.pg_rewrite r WHERE r.ev_class=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(p.oid,p.polname,p.polcmd,p.polpermissive,p.polroles,pg_catalog.pg_get_expr(p.polqual,p.polrelid),pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)) ORDER BY p.oid) FROM pg_catalog.pg_policy p WHERE p.polrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(h.inhrelid,h.inhparent,h.inhseqno) ORDER BY h.inhparent,h.inhseqno,h.inhrelid) FROM pg_catalog.pg_inherits h WHERE h.inhparent=c.oid OR h.inhrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(a.attname,a.atttypid,a.attcollation,a.attnotnull,a.attgenerated,a.attisdropped,a.attacl,a.attidentity,a.atttypmod,a.attndims,a.attislocal,a.attinhcount,a.atthasmissing,pg_catalog.pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum)
 FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(k.oid,k.conname,k.conrelid,k.confrelid,k.contype,k.convalidated,k.conenforced,k.conislocal,pg_catalog.pg_get_constraintdef(k.oid)) ORDER BY k.oid) FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid OR k.confrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(i.indexrelid,i.indisvalid,i.indisready,i.indislive,pg_catalog.pg_get_indexdef(i.indexrelid)) ORDER BY i.indexrelid) FROM pg_catalog.pg_index i WHERE i.indrelid=c.oid),
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(t.oid,t.tgname,t.tgenabled,pg_catalog.pg_get_triggerdef(t.oid),
 t.tgisinternal,t.tgconstraint,t.tgconstrrelid,t.tgconstrindid,t.tgdeferrable,t.tginitdeferred,
 p.oid,p.proname,p.prokind,p.prorettype,p.pronargs,p.provariadic,p.prosupport,p.pronargdefaults,p.proargdefaults,p.proallargtypes,
 p.probin,p.prosqlbody,p.proretset,p.prosecdef,p.proleakproof,p.proisstrict,p.provolatile,p.proparallel,p.prolang,
 p.proowner,p.proacl,p.prosrc,p.proconfig,l.lanname,l.lanpltrusted,l.lanvalidator,
 (SELECT pg_catalog.json_agg(pg_catalog.json_build_array(other.oid,other.tgrelid,other.tgname) ORDER BY other.oid)
 FROM pg_catalog.pg_trigger other WHERE other.tgfoid=p.oid
 AND p.pronamespace<>'pg_catalog'::pg_catalog.regnamespace)) ORDER BY t.oid)
 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE t.tgrelid=c.oid))::text AS signature
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relpersistence<>'t' AND c.relkind NOT IN ('i','I') AND
 (n.nspname IN ('rolebook_reconciliation','rolebook_membership') OR (n.nspname,c.relname) IN
 (SELECT (r->>0)::name,(r->>1)::name FROM pg_catalog.jsonb_array_elements(?::jsonb) r))
 ORDER BY c.oid LIMIT 4097`,
		[JSON.stringify(scope)],
	);
	requireFact(rows.length <= 4096);
	const extra = await q(
		`WITH reserved AS (SELECT oid,nspname FROM pg_catalog.pg_namespace
 WHERE nspname IN ('rolebook_reconciliation','rolebook_membership'))
 SELECT 1 FROM pg_catalog.pg_proc p JOIN reserved n ON n.oid=p.pronamespace
 WHERE p.pronargs<>0 OR p.proname<>CASE n.nspname WHEN 'rolebook_reconciliation' THEN 'rblm_rec_guard' ELSE 'rblm_anchor_refuse' END
 UNION ALL SELECT 1 FROM pg_catalog.pg_type t JOIN reserved n ON n.oid=t.typnamespace
 WHERE t.typrelid=0 AND t.typelem=0
 UNION ALL SELECT 1 FROM pg_catalog.pg_operator o JOIN reserved n ON n.oid=o.oprnamespace
 UNION ALL SELECT 1 FROM pg_catalog.pg_depend d JOIN reserved n ON d.refclassid='pg_namespace'::regclass AND d.refobjid=n.oid
 WHERE d.classid NOT IN ('pg_class'::regclass,'pg_proc'::regclass,'pg_type'::regclass,'pg_constraint'::regclass)
 UNION ALL SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 WHERE c.relname='rblm_deployment_anchor' AND n.nspname<>'rolebook_membership'
 AND (c.relpersistence<>'t' OR c.relnamespace=pg_catalog.pg_my_temp_schema()) LIMIT 1`,
		[],
	);
	requireFact(!extra.length);
	return digest("postgres", [
		String(settings.db),
		String(settings.cluster),
		...rows.map((row) => String(row.signature)),
	]);
}
