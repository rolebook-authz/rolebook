import { lifecycleTable } from "./membership-lifecycle-schema.js";
import { requireFact, type Session } from "./membership-reconciliation-layout.js";
import { quote } from "./tables.js";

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
				"SELECT NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls AND NOT pg_catalog.pg_has_role(oid,CURRENT_USER,'MEMBER') AS restricted FROM pg_catalog.pg_roles WHERE rolname::text=?",
				[role],
			)
		)[0]?.restricted === true,
		"authorization_required",
	);
	for (const grant of [
		"USAGE ON SCHEMA rolebook_membership,rolebook_reconciliation",
		"SELECT ON rolebook_membership.rblm_deployment_anchor",
		`SELECT,UPDATE ON ${deployment.sql},${families.sql}`,
		`SELECT,INSERT,UPDATE ON ${bindings.sql},${rec.account_head}`,
		`SELECT,UPDATE ON ${rec.tenant_counter}`,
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
