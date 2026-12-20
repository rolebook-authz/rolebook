import { lifecycleTable } from "./membership-lifecycle-schema.js";
import { requireFact, type Session } from "./membership-reconciliation-layout.js";
import { quote } from "./tables.js";

function protectedSchemas({ c }: Session) {
	return JSON.stringify([
		...new Set([
			"rolebook_membership",
			"rolebook_reconciliation",
			...c.catalog.relations.map(({ schema }) => schema),
		]),
	]);
}

// The marker ACL identifies the runtime by OID, even across a rename. Database
// ownership confers implicit pg_database_owner membership outside pg_auth_members.
const elevatedRole = `r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
 OR pg_catalog.left(r.rolname::text,3)='pg_'
 OR EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database() AND datdba=r.oid)
 OR EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
 OR EXISTS (SELECT FROM pg_catalog.pg_namespace ns
 WHERE ns.nspname::text IN (SELECT pg_catalog.jsonb_array_elements_text(?::jsonb))
 AND (pg_catalog.has_schema_privilege(r.oid,ns.oid,'CREATE')
 OR pg_catalog.has_schema_privilege(r.oid,ns.oid,'USAGE WITH GRANT OPTION')
 OR EXISTS (SELECT FROM pg_catalog.pg_default_acl d
 CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
 WHERE d.defaclrole=ns.nspowner AND d.defaclnamespace=0 AND d.defaclobjtype='n'
 AND a.grantee IN (0,r.oid) AND (a.privilege_type='CREATE' OR a.is_grantable))))`;

export async function verifyRuntimeAuthority(s: Session) {
	const { q } = s;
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
		[protectedSchemas(s)],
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
	const runtime = (
		await q(
			`SELECT r.oid::text AS id, r.rolname<>CURRENT_USER AND NOT (${elevatedRole}) AS restricted
 FROM pg_catalog.pg_roles r WHERE r.rolname::text=?`,
			[protectedSchemas(s), role],
		)
	)[0];
	requireFact(
		runtime?.restricted === true && typeof runtime.id === "string" && /^[0-9]+$/.test(runtime.id),
		"authorization_required",
	);
	for (const [table, valid] of admissionGuards(s))
		await q(
			`CREATE TRIGGER rblm_rec_admission BEFORE INSERT ON ${table} FOR EACH ROW
 WHEN (CURRENT_USER=pg_catalog.pg_get_userbyid(${runtime.id}::pg_catalog.oid) AND (${valid}) IS NOT TRUE)
 EXECUTE FUNCTION "rolebook_reconciliation"."rblm_rec_guard"()`,
			[],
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

// DDL has no bind slots. Encode the two caller-supplied values as UTF-8 hex so
// neither SQL quoting nor the statement binder can reinterpret their contents.
function textConstant(value: string) {
	return `pg_catalog.convert_from(pg_catalog.decode('${Buffer.from(value).toString("hex")}','hex'),'UTF8')`;
}

/** Only the online role is limited to the rows admitFirst can introduce.
 * Enrollment and lifecycle operations run as the independent offline operator.
 * postgresLayout seals each condition, trigger mode and attached guard function. */
export function admissionGuards({ c, rec }: Session) {
	const membership = c.source.mode === "membership-table";
	const account = !!c.source.configuration.user.incarnation;
	// SQL checks shape only. Admission still verifies the live source, derives
	// the digests and applies the stricter JavaScript UTF-16 identifier limit.
	const identifier = (field: string) =>
		`pg_catalog.length(NEW.${field}) BETWEEN 1 AND 128 AND pg_catalog.left(NEW.${field},1)<>pg_catalog.chr(65279)`;
	const subject = identifier("subject_id");
	const incarnation = (field: string, required: boolean) =>
		required
			? `pg_catalog.octet_length(NEW.${field}) BETWEEN 1 AND 4096 AND pg_catalog.left(NEW.${field},1)<>pg_catalog.chr(65279)`
			: `NEW.${field} IS NULL`;
	const tenant =
		c.source.pinnedTenantId === undefined
			? identifier("tenant_id")
			: `NEW.tenant_id=${textConstant(c.source.pinnedTenantId)}`;
	const initial = "NEW.operation_id ~ '^admit_[0-9a-f]{64}$'";
	const guards: [string, string][] = [
		[
			c.ledger.bindings.sql,
			`${tenant} AND NEW.deployment_id=${textConstant(c.deploymentId)}
 AND NEW.subject_type='user' AND ${subject} AND NEW.mode='${c.source.mode}'
 AND NEW.generation=2 AND NEW.state='active'
 AND ${incarnation("membership_incarnation", membership)} AND ${incarnation("user_incarnation", account)}`,
		],
		[
			rec.account_head,
			`${subject} AND NEW.state='active' AND NEW.revision=0 AND NEW.proposed_u IS NULL
 AND ${incarnation("current_u", account)}`,
		],
		[
			rec.history,
			`${tenant} AND ${subject} AND NEW.generation=2 AND NEW.phase='admit'
 AND NEW.actor='source' AND NEW.actor_generation=1 AND ${initial} AND NEW.proof ~ '^[0-9a-f]{64}$'
 AND ${incarnation("tenure", membership)} AND ${incarnation("account", account)}`,
		],
	];
	if (membership)
		guards.push(
			[
				rec.tenure_claim,
				`${tenant} AND ${subject} AND NEW.generation=2 AND ${initial}
 AND ${incarnation("tenure", true)} AND NEW.tenure_digest ~ '^[0-9a-f]{64}$'`,
			],
			[rec.tenant_counter, `${tenant} AND NEW.revision=0`],
		);
	if (account)
		guards.push([
			rec.account_claim,
			`${subject} AND ${initial}
 AND ${incarnation("account", true)} AND NEW.account_digest ~ '^[0-9a-f]{64}$'`,
		]);
	return guards;
}
