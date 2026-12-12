import type { Registry } from "./catalog.js";
import type { ObservableColumn } from "./select-types.js";

export function configs(registry: Registry) {
	const names = new Set<string>();
	for (const t of [registry.source, ...(registry.dimensions ?? [])]) {
		for (const column of t.observable as readonly ObservableColumn[]) {
			const c = column.searchConfig;
			if (c) names.add(JSON.stringify([c.schema, c.name]));
		}
	}
	return [...names].sort();
}

// Only operator-administered schemas and files are trusted. Check the actual
// reader's privileges too. FirstNormalObjectId excludes extension objects,
// even extensions installed in pg_catalog. Pin the complete ordered map.
// Only self-contained templates are supported. A thesaurus resolves a
// second dictionary by name outside the pinned configuration map.
// Missing joins must invalidate the config, never silently shorten its map.
export const searchEvidence = `
 UNION ALL SELECT 'search',jsonb_build_array(ns.nspname,c.cfgname,c.oid::bigint,
 ns.oid::bigint,c.cfgowner::bigint,p.oid::bigint,
 (SELECT coalesce(bool_and(coalesce(
  NOT pg_has_role(d.dictowner,'MEMBER') AND NOT has_schema_privilege(dn.oid,'CREATE')
  AND (dn.nspname='pg_catalog' AND d.oid<16384 OR
   dn.nspname !~ '^pg_' AND dn.nspname<>'information_schema')
  AND t.tmplnamespace='pg_catalog'::regnamespace AND t.oid<16384
  AND t.tmplname IN ('simple','synonym','ispell','snowball')
  AND t.tmplinit::oid<16384 AND t.tmpllexize::oid<16384,false)),true)
 FROM pg_ts_config_map m LEFT JOIN pg_ts_dict d ON d.oid=m.mapdict
 LEFT JOIN pg_namespace dn ON dn.oid=d.dictnamespace
 LEFT JOIN pg_ts_template t ON t.oid=d.dicttemplate WHERE m.mapcfg=c.oid),
 (SELECT coalesce(jsonb_agg(jsonb_build_array(m.maptokentype,m.mapseqno,m.mapdict::bigint,
 d.dictnamespace::bigint,dn.nspname,d.dictname,d.dictowner::bigint,d.dicttemplate::bigint,d.dictinitoption)
 ORDER BY m.maptokentype,m.mapseqno),'[]')::text
 FROM pg_ts_config_map m JOIN pg_ts_dict d ON d.oid=m.mapdict
 JOIN pg_namespace dn ON dn.oid=d.dictnamespace WHERE m.mapcfg=c.oid),
 quote_literal('"' || replace(ns.nspname::text,'"','""') || '"."' || replace(c.cfgname::text,'"','""') || '"'))
 FROM jsonb_array_elements($4::jsonb) AS wanted(v)
 JOIN pg_namespace ns ON ns.nspname=v->>0
 JOIN pg_ts_config c ON c.cfgnamespace=ns.oid AND c.cfgname=v->>1
 JOIN pg_ts_parser p ON p.oid=c.cfgparser
 WHERE (ns.nspname<>'pg_catalog' OR c.oid<16384)
 AND has_schema_privilege(ns.oid,'USAGE') AND NOT has_schema_privilege(ns.oid,'CREATE')
 AND NOT pg_has_role(c.cfgowner,'MEMBER')
 AND p.prsnamespace='pg_catalog'::regnamespace AND p.oid<16384
 AND p.prsstart::oid<16384 AND p.prstoken::oid<16384 AND p.prsend::oid<16384
 AND p.prsheadline::oid<16384 AND p.prslextype::oid<16384`;
