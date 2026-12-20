import { lifecycleTable } from "./membership-lifecycle-schema.js";
import { requireFact, type Session } from "./membership-reconciliation-layout.js";
import { quote } from "./tables.js";

const elevatedRole = `r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
 OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)`;

export async function verifyRuntimeAuthority({ q }: Session) {
	// Reject non-owner CREATE on either protected schema before sealing and on
	// every later check, including installations with inherited default ACLs.
	// Only the configured runtime receives non-owner SELECT on the immutable
	// marker. Its ACL is part of the layout seal. Recheck authority that can change without
	// changing any ACL, even when verification runs as the offline owner.
	const elevated = await q(
		`SELECT 1 FROM pg_catalog.pg_class c
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
 LEFT JOIN pg_catalog.pg_roles r ON r.oid=a.grantee
 WHERE n.nspname='rolebook_reconciliation' AND c.relname='rblm_rec_arming'
 AND a.grantee<>c.relowner AND (r.oid IS NULL OR ${elevatedRole}
 OR pg_catalog.has_table_privilege(r.oid,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
 OR pg_catalog.has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE,REFERENCES'))
 UNION ALL SELECT 1 FROM pg_catalog.pg_namespace n
 CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
 WHERE n.nspname IN ('rolebook_reconciliation','rolebook_membership')
 AND a.grantee<>n.nspowner AND a.privilege_type='CREATE'
 LIMIT 1`,
		[],
	);
	requireFact(!elevated.length, "authorization_required");
}

/** Only an explicitly configured runtime receives rights. All grants precede the layout seal. */
export async function grantRuntime(s: Session, role: string | undefined) {
	// PostgreSQL default grants must not silently elevate the runtime when
	// the new immutable marker and audit tables are created.
	requireFact(
		!(
			await s.q(
				`SELECT 1 FROM pg_catalog.pg_class c
 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
 WHERE n.nspname='rolebook_reconciliation' AND c.relkind='r'
 AND a.grantee<>c.relowner
 LIMIT 1`,
				[],
			)
		).length,
		"authorization_required",
	);
	if (role === undefined) return;
	requireFact(
		s.pg && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(role) && role.toLowerCase() !== "public",
	);
	const { q, rec, c } = s;
	const target = quote(role);
	const { deployment, families, bindings } = c.ledger;
	requireFact(
		(
			await s.q(
				`SELECT r.rolname<>CURRENT_USER AND NOT (${elevatedRole}) AS restricted
 FROM pg_catalog.pg_roles r WHERE r.rolname::text=?`,
				[role],
			)
		)[0]?.restricted === true,
		"authorization_required",
	);
	// A pre-existing default or PUBLIC grant must never become part of the baseline.
	for (const relation of [
		deployment.sql,
		families.sql,
		bindings.sql,
		"rolebook_membership.rblm_deployment_anchor",
	])
		requireFact(
			(
				await q(
					`SELECT NOT pg_catalog.has_any_column_privilege(r.oid,t.id,'INSERT,UPDATE,REFERENCES')
 AND NOT pg_catalog.has_table_privilege(r.oid,t.id,'DELETE,TRUNCATE,TRIGGER') AS clean
 FROM pg_catalog.pg_roles r CROSS JOIN (SELECT pg_catalog.to_regclass(?) AS id) t WHERE r.rolname::text=?`,
					[relation, role],
				)
			)[0]?.clean === true,
			"authorization_required",
		);
	// FOR SHARE/UPDATE requires UPDATE on one column. The binding CHECK fixes
	// subject_type to 'user' and the account transition guard fixes subject_id.
	for (const grant of [
		"USAGE ON SCHEMA rolebook_membership,rolebook_reconciliation",
		"SELECT ON rolebook_membership.rblm_deployment_anchor",
		`SELECT,UPDATE (deployment_id) ON ${deployment.sql},${families.sql}`,
		`SELECT,INSERT,UPDATE (subject_type) ON ${bindings.sql}`,
		`SELECT,INSERT,UPDATE (subject_id) ON ${rec.account_head}`,
		`SELECT,UPDATE (revision) ON ${rec.tenant_counter}`,
		`SELECT ON ${lifecycleTable(true)},${rec.arming},${rec.job},${rec.account_claim},${rec.tenure_claim}`,
		`SELECT,INSERT ON ${rec.history},${rec.action},${rec.invitation}`,
		`UPDATE (settlement) ON ${rec.invitation}`,
		...(c.source.configuration.user.incarnation ? [`INSERT ON ${rec.account_claim}`] : []),
		...(c.source.mode === "membership-table"
			? [`INSERT ON ${rec.tenure_claim},${rec.tenant_counter}`]
			: []),
	])
		await q(`GRANT ${grant} TO ${target}`, []);
}
