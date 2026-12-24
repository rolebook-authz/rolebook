import { MAX_AUDIT_EVENT_ID_LENGTH } from "@rolebook/sharing";
import type { PlannedFamily } from "./membership-catalog.js";
import type { Row } from "./membership-evidence.js";
import { intentDigest, type Mandate } from "./membership-reconciliation-intent.js";
import type { InvitationSettlement, JournalEntry } from "./membership-reconciliation-journal.js";
import {
	bytes,
	decimal,
	digest,
	max,
	one,
	opaque,
	requireFact,
	table,
	type Session,
} from "./membership-reconciliation-layout.js";
import { quote } from "./tables.js";

const resourceKey = "tenant_id=? AND resource_id=?";
export interface Work {
	readonly family: PlannedFamily;
	readonly id: string;
	readonly version: string;
	readonly revision: string;
	readonly incarnation: string;
	readonly kind: "revokeMember" | "revokeInvitation";
	readonly target: string;
	readonly key: string;
	readonly digest: string;
}

async function resource(s: Session, f: PlannedFamily, t: string, id: string, lock: boolean) {
	const d = f.storage;
	const suffix = lock ? s.update : "";
	const types = s.pg
		? ""
		: `, typeof(${quote(d.sharingRevisionColumn)}) AS rev_type, typeof(${quote(d.resourceVersionColumn)}) AS version_type`;
	const fields = s.textColumns(["version", "id", "tenant"], [], {
		version: `CAST(${quote(d.resourceVersionColumn)} AS text)`,
		id: `CAST(${quote(d.idColumn)} AS text)`,
		tenant: `CAST(${quote(d.tenantColumn)} AS text)`,
	});
	const row = one(
		await fields.query(
			`SELECT ${fields.sql},CAST(${quote(d.sharingRevisionColumn)} AS text) AS rev${types} FROM ${table(f.resource)} r WHERE ${quote(d.tenantColumn)}=? AND ${quote(d.idColumn)}=? LIMIT 2${suffix}`,
			[t, id],
		),
		"conflict",
	);
	if (!s.pg) requireFact(row.rev_type === "integer" && row.version_type !== "blob");
	requireFact(row.tenant === t && row.id === id);
	const version = row.version;
	requireFact(typeof version === "string" && version.length > 0);
	const ownerFields = s.textColumns(["subject_id", "subject_type", "incarnation_id"]);
	const owner = one(
		await ownerFields.query(
			`SELECT ${ownerFields.sql} FROM ${table(f.sharing.owner)} r WHERE ${resourceKey} LIMIT 2${suffix}`,
			[t, id],
		),
	);
	const { incarnation_id: incarnation, subject_id: subject } = owner;
	opaque(incarnation);
	opaque(subject);
	requireFact(owner.subject_type === "user");
	const floor = one(
		await s.q(
			`SELECT CAST(sharing_revision AS text) AS rev${s.pg ? "" : ", typeof(sharing_revision) AS rev_type"} FROM ${table(f.sharing.revisionFloor)} WHERE ${resourceKey}`,
			[t, id],
		),
	);
	if (!s.pg) requireFact(floor.rev_type === "integer");
	requireFact(floor.rev === row.rev);
	const revision = decimal(row.rev, true).toString();
	return {
		id,
		version,
		revision,
		incarnation,
		owner: subject,
	};
}

function requireSupportedInvitation(row: Row): asserts row is Row & { invitation_id: string } {
	opaque(row.invitation_id, "invitation");
	requireFact(
		row.revoked_by_type === null &&
			row.revoked_by_id === null &&
			row.consumed_by_type === null &&
			row.consumed_by_id === null,
	);
	requireFact(
		row.recipient_email === null &&
			row.created_by_type === "user" &&
			row.recipient_subject_type === "user",
		"unsupported",
	);
}

const canonicalUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Compares a native `resource_id` with one bound resource. A uuid column is compared as uuid: cast
// to text it cannot use the key's index, and reads (under SERIALIZABLE, locks) the whole tenant.
// Only a canonical id is the same value either way, so any other is refused first.
function nativeResource(f: PlannedFamily, resourceId: string, alias = ""): string {
	const column = `${alias && `${alias}.`}resource_id`;
	if (f.storage.resourceSqlType !== "uuid") return `CAST(${column} AS text)=?`;
	requireFact(canonicalUuid.test(resourceId));
	return `${column}=CAST(? AS pg_catalog.uuid)`;
}

// Cast only the outer key. The inner relation must remain searchable by its
// native composite index, including families with just one UUID column.
function probeNative(f: PlannedFamily, alias: string) {
	const tenant =
		f.storage.tenantSqlType === "uuid" ? "CAST(x.tenant_id AS pg_catalog.uuid)" : "x.tenant_id";
	const resource =
		f.storage.resourceSqlType === "uuid"
			? "CAST(x.resource_id AS pg_catalog.uuid)"
			: "x.resource_id";
	return `${alias}.tenant_id=${tenant} AND ${alias}.resource_id=${resource}`;
}

function probeJournal(f: PlannedFamily, alias: string) {
	const tenant = `${alias}.tenant_id`;
	const resource = `${alias}.resource_id`;
	return `x.tenant_id=${f.storage.tenantSqlType === "uuid" ? `CAST(${tenant} AS text)` : tenant}
 AND x.resource_id=${f.storage.resourceSqlType === "uuid" ? `CAST(${resource} AS text)` : resource}`;
}

async function invitation(
	s: Session,
	f: PlannedFamily,
	m: Mandate,
	id: string,
	incarnation: string,
	row: Row,
	lock = false,
) {
	requireSupportedInvitation(row);
	const {
		invitation_id: invitationId,
		created_by_id: createdById,
		recipient_subject_id: recipientId,
	} = row;
	opaque(createdById);
	opaque(recipientId);
	const fields = s.textColumns(["issuer", "recipient", "issue_key"], ["settlement"]);
	const link = one(
		await fields.query(
			`SELECT ${fields.sql},CAST(issuer_generation AS text) AS ig,CAST(recipient_generation AS text) AS rg FROM ${s.rec.invitation} r WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=?${lock ? s.update : ""}`,
			[m.tenantId, f.family, id, incarnation, invitationId],
		),
	);
	const { issuer, recipient, issue_key: issueKey } = link;
	opaque(issuer);
	opaque(recipient);
	requireFact(typeof issueKey === "string" && issueKey.length > 0);
	requireFact(issuer === createdById && recipient === recipientId);
	// The issuance action pins both ends. A restored string ID cannot authenticate
	// an old invitation, and a settlement must be attributable to this exact token.
	one(
		await s.q(
			`SELECT 1 FROM ${s.rec.action} x JOIN ${table(f.sharing.audit)} a
 ON a.event_id=x.event_id AND ${probeNative(f, "a")} AND a.incarnation_id=x.incarnation
 WHERE x.tenant_id=? AND x.family=? AND x.resource_id=? AND x.namespace='mutation' AND x.native_key=? AND x.incarnation=? AND x.kind='issueInvitation' AND x.state='committed'
 AND x.actor=? AND x.actor_generation=? AND x.subject_id=? AND x.subject_generation=? AND a.action='invitation.issued' AND a.invitation_id=?`,
			[
				m.tenantId,
				f.family,
				id,
				issueKey,
				incarnation,
				issuer,
				String(link.ig),
				recipient,
				String(link.rg),
				invitationId,
			],
		),
	);

	requireFact(row.revoked_at === null && row.consumed_at === null && link.settlement === null);
	if (issuer === m.subjectId) requireFact(link.ig === String(m.expectedGeneration));
	if (recipient === m.subjectId) requireFact(link.rg === String(m.expectedGeneration));
	return issuer === m.subjectId || recipient === m.subjectId;
}
// A matching stable ID alone cannot establish that this grant belongs to the
// generation being retired. Require the creating actor and a committed event
// for this incarnation, including a grant created by invitation consumption.
function grantEvidence(s: Session, f: PlannedFamily, member: boolean) {
	const creator = member ? "r.created_by_id" : "?";
	const subject = member ? "r.subject_id" : "?";
	// Ownership transfer records the new owner as subject. The grant left
	// behind belongs to the transferring actor and that actor's generation.
	return `SELECT 1 FROM ${s.rec.action} x JOIN ${table(f.sharing.audit)} a
 ON a.event_id=x.event_id AND ${probeNative(f, "a")} AND a.incarnation_id=x.incarnation
 WHERE x.family=? AND x.state='committed' AND x.namespace='mutation' AND x.actor=${creator}
 AND a.actor_type='user' AND a.actor_id=x.actor AND a.idempotency_key=x.native_key
 AND a.subject_type='user' AND a.subject_id=x.subject_id
 AND ((a.action IN ('member.granted','invitation.consumed') AND x.subject_id=${subject} AND x.subject_generation=?)
 OR (x.kind='transferOwnership' AND a.action='ownership.transferred' AND x.actor=${subject} AND x.actor_generation=?))`;
}

async function grantWitness(
	s: Session,
	f: PlannedFamily,
	m: Mandate,
	id: string,
	incarnation: string,
	child: Row,
) {
	requireFact(child.created_by_type === "user");
	const actor = child.created_by_id;
	opaque(actor);
	one(
		await s.q(
			`${grantEvidence(s, f, false)} AND x.tenant_id=? AND x.resource_id=? AND x.incarnation=? LIMIT 1`,
			[
				f.family,
				actor,
				m.subjectId,
				String(m.expectedGeneration),
				m.subjectId,
				String(m.expectedGeneration),
				m.tenantId,
				id,
				incarnation,
			],
		),
	);
}

const grantId = "CAST(r.resource_id AS text)";

// A UTF-16 unit occupies at most three UTF-8 bytes. SQLite can store malformed
// text, so its SQL bounds are followed by a check of the actual decoded values.
function opaqueSql(s: Session, expr: string, requireText = true, maxLength = 128): string {
	if (!s.pg)
		return `${requireText ? `typeof(${expr})='text' AND ` : ""}octet_length(${expr}) BETWEEN 1 AND ${3 * maxLength}
 AND length(${expr}) BETWEEN 1 AND ${maxLength} AND instr(${expr}, char(0)) = 0 AND substr(${expr}, 1, 1) <> char(65279)`;

	// PostgreSQL UTF-8 excludes NUL and surrogates. Count one unit per lead
	// byte and a second for each four-byte sequence, as in sharing-postgres.
	const bytes = `pg_catalog.convert_to(${expr}, 'UTF8')`;
	const size = `pg_catalog.octet_length(${bytes})`;
	const hexPairs = `pg_catalog.regexp_replace(pg_catalog.encode(${bytes}, 'hex') COLLATE pg_catalog."C", '(..)', E'\\\\1,', 'g')`;
	const pairsMatching = (pattern: string) =>
		`(pg_catalog.length(${hexPairs}) - pg_catalog.length(pg_catalog.regexp_replace(${hexPairs}, '${pattern}', '', 'g'))) / 3`;
	return `${size} BETWEEN 1 AND ${3 * maxLength}
 AND (${size} <= ${maxLength} OR (${size} - ${pairsMatching("[89ab].,")} + ${pairsMatching("f[0-7],")}) <= ${maxLength})
 AND pg_catalog.substr(${bytes}, 1, 3) <> pg_catalog.decode('efbbbf', 'hex')`;
}

// GLOB stops at NUL. A lone invalid byte can count as one
// character, so comparing byte and character lengths would miss it.
function nonAscii(expr: string) {
	return `${expr} GLOB ('*[^' || char(1) || '-' || char(127) || ']*')`;
}

async function checkSqliteGrantIds(s: Session, f: PlannedFamily, tenant: string, subject: string) {
	const d = f.storage;
	// Unlike opaque IDs, versions can contain NUL. Check those bytes too.
	const version = `CAST(v.${quote(d.resourceVersionColumn)} AS text)`;
	// Only rebind IDs after validating their original bytes below.
	const pageSize = 256;
	let cursor = "";
	for (;;) {
		const rows = await s.q(
			`SELECT hex(r.resource_id) AS id_hex, ${grantId} AS id, o.subject_id AS owner, o.incarnation_id AS inc, r.created_by_id AS actor,
 hex(o.subject_id) AS owner_hex, hex(o.incarnation_id) AS inc_hex, hex(r.created_by_id) AS actor_hex,
 ${version} AS ver, hex(${version}) AS ver_hex
 FROM ${table(f.sharing.member)} r
 JOIN ${table(f.sharing.owner)} o ON o.tenant_id=r.tenant_id AND o.resource_id=r.resource_id
 JOIN ${table(f.resource)} v ON v.${quote(d.tenantColumn)}=o.tenant_id AND v.${quote(d.idColumn)}=o.resource_id
 WHERE r.tenant_id=? AND r.subject_type='user' AND r.subject_id=? AND r.resource_id > ?
 AND (${nonAscii(grantId)} OR ${nonAscii("o.subject_id")}
 OR ${nonAscii("o.incarnation_id")} OR ${nonAscii("r.created_by_id")}
 OR ${nonAscii(version)} OR instr(${version}, char(0))>0)
 ORDER BY r.resource_id LIMIT ${pageSize}`,
			[tenant, subject, cursor],
		);
		for (const row of rows) {
			opaque(s.strictSqliteText(row.id_hex, row.id));
			opaque(s.strictSqliteText(row.owner_hex, row.owner));
			opaque(s.strictSqliteText(row.inc_hex, row.inc));
			opaque(s.strictSqliteText(row.actor_hex, row.actor));
			s.strictSqliteText(row.ver_hex, row.ver);
		}
		if (rows.length < pageSize) break;
		const next = rows.at(-1)?.id;
		requireFact(typeof next === "string" && bytes(next, cursor) > 0);
		cursor = next;
	}
}

// The equality prefix fixes the tenant and (for actions) family. Seek on the
// rest of the primary key. textColumns verifies the original bytes of every
// key before rebinding it, and bytes() follows SQLite BINARY order, even when
// JavaScript's UTF-16 ordering differs.
async function sqlitePages(
	fields: ReturnType<Session["textColumns"]>,
	source: string,
	scope: string[],
	keys: string[],
	validate: (row: Row) => void,
) {
	const order = keys.join(",");
	const seek = ` AND (${order}) > (${keys.map(() => "?").join(",")})`;
	let cursor: string[] = [];
	for (;;) {
		const rows = await fields.query(
			`SELECT ${fields.sql} FROM ${source}${cursor.length ? seek : ""} ORDER BY ${order} LIMIT 256`,
			[...scope, ...cursor],
		);
		for (const row of rows) validate(row);
		if (rows.length < 256) break;
		const last = rows.at(-1);
		let comparison = 0;
		const next = keys.map((key, index) => {
			const value = last?.[key];
			requireFact(typeof value === "string");
			const previous = cursor[index];
			if (previous !== undefined && comparison === 0) comparison = bytes(value, previous);
			return value;
		});
		requireFact(!cursor.length || comparison > 0);
		cursor = next;
	}
}

async function checkSqliteCompletions(
	s: Session,
	f: PlannedFamily,
	scoped: [string, string],
	row?: ActionRow,
) {
	const onlyAction = row ? " AND resource_id=? AND native_key=?" : "";
	const onlyNative = row ? " AND resource_id=? AND idempotency_key=?" : "";
	const onlyLink = row ? " AND resource_id=?" : "";
	const key = row ? [row.resourceId, row.nativeKey] : [];
	const actionKey = ["resource_id", "namespace", "native_key"];
	const fields = s.textColumns(
		[
			...actionKey,
			"native_fingerprint",
			"actor",
			"subject_id",
			"incarnation",
			"version",
			"operation_id",
			"digest",
			"target",
			"kind",
		],
		["event_id"],
	);
	await sqlitePages(
		fields,
		`${s.rec.action} WHERE tenant_id=? AND family=? AND state='committed'${onlyAction}`,
		[...scoped, ...key],
		actionKey,
		(row) => {
			opaque(row.resource_id);
			opaque(row.incarnation);
			opaque(row.actor);
			opaque(row.subject_id);
			opaque(row.operation_id);
			opaque(row.target);
			if (row.event_id !== null) opaque(row.event_id, MAX_AUDIT_EVENT_ID_LENGTH);
		},
	);

	const auditKey = ["resource_id", "event_id"];
	const audit = s.textColumns(
		[...auditKey, "idempotency_key", "actor_type", "actor_id", "action"],
		[
			"incarnation_id",
			"subject_type",
			"subject_id",
			"invitation_id",
			"from_tenant_id",
			"to_tenant_id",
			"source",
			"plan_digest",
			"lineage_direct",
			"lineage_witness",
		],
	);
	await sqlitePages(
		audit,
		`${table(f.sharing.audit)} WHERE tenant_id=?${onlyNative}`,
		[scoped[0], ...key],
		auditKey,
		(row) => {
			opaque(row.event_id, MAX_AUDIT_EVENT_ID_LENGTH);
			opaque(row.resource_id);
			if (row.incarnation_id !== null) opaque(row.incarnation_id);
			if (row.invitation_id !== null) opaque(row.invitation_id, "invitation");
		},
	);
	const invitationKey = ["resource_id", "incarnation", "invitation_id"];
	await sqlitePages(
		s.textColumns([...invitationKey, "issuer", "recipient", "issue_key"], ["settlement"]),
		`${s.rec.invitation} WHERE tenant_id=? AND family=?${onlyLink}`,
		[...scoped, ...key.slice(0, 1)],
		invitationKey,
		(row) => {
			opaque(row.resource_id);
			opaque(row.incarnation);
			opaque(row.invitation_id, "invitation");
			opaque(row.issuer);
			opaque(row.recipient);
			// issue_key is a native replay key. textColumns checks its non-empty bytes.
			if (row.settlement !== null) opaque(row.settlement, MAX_AUDIT_EVENT_ID_LENGTH);
		},
	);
}

export type ActionRow = Readonly<{ resourceId: string; nativeKey: string }>;
export type LinkRow = Readonly<{ resourceId: string; incarnation: string; invitationId: string }>;

// Prove every committed action and native record of one tenant family in both directions.
// With `row`, only that action and the native records of its key are proved.
export async function actionEvidence(
	s: Session,
	f: PlannedFamily,
	scoped: [string, string],
	row?: ActionRow,
) {
	const { q, rec } = s;
	const key = row ? [row.resourceId, row.nativeKey] : [];
	// Under SERIALIZABLE a read of other resources' rows would conflict with every writer of the
	// tenant, so one action's proof reads its own resource only.
	const sameResource = row ? " AND resource_id=?" : "";
	const only = (alias = "") =>
		row ? ` AND ${alias && `${alias}.`}resource_id=? AND ${alias && `${alias}.`}native_key=?` : "";
	const native = (alias = "") =>
		row
			? ` AND ${nativeResource(f, row.resourceId, alias)} AND ${alias && `${alias}.`}idempotency_key=?`
			: "";
	const a = f.sharing;
	const audit = table(a.audit);
	const lifecycle = table(a.lifecycle);
	const mutation = table(a.idempotency);
	const nativeKey = `${probeNative(f, "n")} AND n.idempotency_key=x.native_key`;
	const eventKey = `${probeNative(f, "e")} AND e.idempotency_key=x.native_key`;
	// Match Sharing's mutationAuditEvent, including fields it omits.
	const noSubject = "e.subject_type IS NULL AND e.subject_id IS NULL";
	const noMove = "e.from_tenant_id IS NULL AND e.to_tenant_id IS NULL";
	const event = `e.idempotency_key=x.native_key AND e.event_id=x.event_id AND e.incarnation_id=x.incarnation AND e.actor_type='user' AND e.actor_id=x.actor
 ${s.pg ? "" : "AND (e.invitation_id IS NULL OR instr(e.invitation_id, '.')=0)"}
 AND ((x.namespace='mutation' AND ${noMove} AND (
 (e.subject_type='user' AND e.invitation_id IS NULL AND (
 (x.kind='grantRole' AND e.action='member.granted' AND e.subject_id=x.subject_id)
 OR (x.kind='changeRole' AND e.action='member.role_changed' AND e.subject_id=x.subject_id)
 OR (x.kind='revokeMember' AND e.action='member.revoked' AND e.subject_id=x.target)
 OR (x.kind='leave' AND e.action='member.left' AND e.subject_id=x.actor AND e.subject_id=x.subject_id)
 OR (x.kind='transferOwnership' AND e.action='ownership.transferred' AND e.subject_id=x.subject_id)))
 OR (x.kind='issueInvitation' AND e.action='invitation.issued' AND ${noSubject} AND e.invitation_id IS NOT NULL)
 OR (x.kind IN ('consumeInvitation','acceptInvitation') AND e.action='invitation.consumed'
 AND e.subject_type='user' AND e.subject_id=x.subject_id AND e.invitation_id IS NOT NULL)
 OR (x.kind='revokeInvitation' AND e.action='invitation.revoked' AND ${noSubject} AND e.invitation_id=x.target)))
 OR (${noSubject} AND e.invitation_id IS NULL AND (
 (x.namespace='lifecycle:delete' AND e.action='resource.deleted' AND ${noMove})
 OR (x.namespace='lifecycle:move' AND e.action='resource.moved'
 AND e.from_tenant_id=x.tenant_id AND e.to_tenant_id=x.tenant_id))))`;
	const receipt = `n.idempotency_key=x.native_key AND x.namespace='mutation' AND x.native_fingerprint=n.idempotency_fingerprint
 AND x.result_revision=CAST(n.resulting_sharing_revision AS text)`;
	// Guard the addition itself, even if a forged move claims the largest int64.
	const lifecycleReceipt = `n.idempotency_key=x.native_key AND x.namespace='lifecycle:' || n.operation AND x.kind=n.operation
 AND x.native_fingerprint=n.idempotency_fingerprint AND x.event_id IS NOT NULL
 AND n.expected_sharing_revision>=0 AND x.expected_revision=n.expected_sharing_revision
 ${s.pg ? "" : "AND typeof(n.expected_sharing_revision)='integer'"}
 AND x.result_revision=CASE WHEN n.operation='delete' THEN CAST(x.expected_revision AS text)
 WHEN x.expected_revision<${max} THEN CAST(x.expected_revision+1 AS text) END`;

	// Validate text in a separate statement. SQL may evaluate a cast before its
	// WHERE guards, and SQLite accepts numeric prefixes and clamps overflow.
	const invalidDigits = s.pg
		? "result_revision !~ '^[0-9]+$'"
		: "typeof(result_revision)<>'text' OR length(result_revision)<>octet_length(result_revision) OR result_revision GLOB '*[^0-9]*'";
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.action} WHERE tenant_id=? AND family=? AND state='committed'${only()}
 AND (result_revision IS NULL OR ${invalidDigits} OR length(result_revision) NOT BETWEEN 1 AND 19
 OR result_revision LIKE '0_%' OR (length(result_revision)=19 AND result_revision>'${max}')) LIMIT 1`,
				[...scoped, ...key],
			)
		).length,
	);

	// SQLite checks the original bytes below. PostgreSQL also needs to check
	// initialization events, which have no corresponding journal entry.
	if (s.pg) {
		// Include void actions too. Their keys are probed for unexpected receipts.
		if (f.storage.resourceSqlType === "uuid")
			for (const relation of [rec.action, rec.invitation])
				requireFact(
					!(
						await q(
							`SELECT 1 FROM ${relation} WHERE tenant_id=? AND family=?${relation === rec.action ? only() : row ? " AND resource_id=?" : ""}
 AND resource_id !~ '${canonicalUuid.source}' LIMIT 1`,
							[...scoped, ...(relation === rec.action ? key : key.slice(0, 1))],
						)
					).length,
				);
		const eventId = opaqueSql(s, "event_id", true, MAX_AUDIT_EVENT_ID_LENGTH);
		const tokenId = `${opaqueSql(s, "invitation_id")} AND pg_catalog.strpos(invitation_id, '.')=0`;
		const invalidLink = ["resource_id", "incarnation", "issuer", "recipient"]
			.map((column) => `NOT (${opaqueSql(s, column)})`)
			.join(" OR ");
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.invitation} WHERE tenant_id=? AND family=?${row ? " AND resource_id=?" : ""}
 AND (${invalidLink} OR NOT (${tokenId})
 OR (settlement IS NOT NULL AND NOT (${opaqueSql(s, "settlement", true, MAX_AUDIT_EVENT_ID_LENGTH)}))) LIMIT 1`,
					[...scoped, ...key.slice(0, 1)],
				)
			).length,
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${audit} WHERE tenant_id=?${native()} AND (NOT (${eventId})
 OR (invitation_id IS NOT NULL AND NOT (${tokenId}))
 OR NOT (${opaqueSql(s, "CAST(resource_id AS text)")})
 OR (incarnation_id IS NOT NULL AND NOT (${opaqueSql(s, "incarnation_id")}))) LIMIT 1`,
					[scoped[0], ...key],
				)
			).length,
		);
		const invalid = ["resource_id", "incarnation", "operation_id", "actor", "subject_id", "target"]
			.map((column) => `NOT (${opaqueSql(s, column)})`)
			.join(" OR ");
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.action} WHERE tenant_id=? AND family=? AND state='committed'${only()}
 AND (${invalid} OR (event_id IS NOT NULL AND NOT (${eventId}))) LIMIT 1`,
					[...scoped, ...key],
				)
			).length,
		);
	}

	// Prove native records in both directions. An event-backed mutation may
	// outlive its replay receipt, while lifecycle receipts survive deletion.
	for (const [relation, match] of [
		[mutation, receipt],
		[lifecycle, lifecycleReceipt],
	] as const)
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${relation} n WHERE n.tenant_id=?${native("n")} AND NOT EXISTS
 (SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='committed' AND ${probeJournal(f, "n")} AND ${match}) LIMIT 1`,
					[scoped[0], ...key, ...scoped],
				)
			).length,
		);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${audit} e WHERE e.tenant_id=? AND e.action<>'resource.initialized'${native("e")} AND NOT EXISTS
 (SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='committed'
 AND x.namespace=CASE e.action WHEN 'resource.deleted' THEN 'lifecycle:delete' WHEN 'resource.moved' THEN 'lifecycle:move' ELSE 'mutation' END
 AND ${probeJournal(f, "e")} AND ${event}) LIMIT 1`,
				[scoped[0], ...key, ...scoped],
			)
		).length,
	);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='committed' AND x.event_id IS NOT NULL${only("x")}
 AND NOT EXISTS (SELECT 1 FROM ${audit} e WHERE e.tenant_id=? AND ${probeNative(f, "e")} AND ${event}) LIMIT 1`,
				[...scoped, ...key, scoped[0]],
			)
		).length,
	);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='committed' AND x.event_id IS NOT NULL${only("x")}
 AND x.namespace<>'mutation' AND NOT EXISTS (SELECT 1 FROM ${lifecycle} n WHERE n.tenant_id=? AND ${probeNative(f, "n")} AND ${lifecycleReceipt}) LIMIT 1`,
				[...scoped, ...key, scoped[0]],
			)
		).length,
	);

	// Restrict casts to this tenant and family. The latest transfer at or before
	// the claim determines ownership. MIN requires every witness at that revision
	// to agree. Only a missing transfer group permits the initialization fallback.
	const int = s.pg ? "pg_catalog.int8" : "INTEGER";
	requireFact(
		!(
			await q(
				`WITH transfers AS MATERIALIZED (
 SELECT resource_id,incarnation,subject_id AS owner_id,expected_revision,CAST(result_revision AS ${int}) AS revision
 FROM ${rec.action} WHERE tenant_id=? AND family=? AND state='committed'
 AND namespace='mutation' AND kind='transferOwnership' AND event_id IS NOT NULL${sameResource})
 SELECT 1 FROM transfers WHERE revision<=expected_revision
 UNION ALL
 SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='committed' AND x.event_id IS NULL${only("x")}
 AND (x.namespace<>'mutation' OR x.kind<>'transferOwnership' OR x.result_revision<>CAST(x.expected_revision AS text)
 OR EXISTS (SELECT 1 FROM ${audit} e WHERE ${eventKey})
 OR COALESCE(
 (SELECT MIN(CASE WHEN t.owner_id=x.subject_id THEN 1 ELSE 0 END) FROM transfers t
 WHERE t.resource_id=x.resource_id AND t.incarnation=x.incarnation AND t.revision<=x.expected_revision
 GROUP BY t.revision ORDER BY t.revision DESC LIMIT 1),
 (SELECT MIN(CASE WHEN e.subject_type='user' AND e.subject_id=x.subject_id THEN 1 ELSE 0 END)
 FROM ${audit} e WHERE ${probeNative(f, "e")}
 AND e.incarnation_id=x.incarnation AND e.action='resource.initialized'),0)<>1
 OR (NOT EXISTS (SELECT 1 FROM ${mutation} n WHERE ${probeNative(f, "n")} AND ${receipt})
 AND NOT EXISTS (SELECT 1 FROM ${rec.action} d WHERE d.tenant_id=x.tenant_id AND d.family=x.family AND d.resource_id=x.resource_id
 AND d.incarnation=x.incarnation AND d.expected_revision>=x.expected_revision AND d.namespace='lifecycle:delete' AND d.state='committed'))) LIMIT 1`,
				[...scoped, ...key.slice(0, 1), ...scoped, ...key],
			)
		).length,
	);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND x.state='void'${only("x")}
 AND (EXISTS (SELECT 1 FROM ${audit} e WHERE ${eventKey})
 OR EXISTS (SELECT 1 FROM ${mutation} n WHERE ${nativeKey})
 OR EXISTS (SELECT 1 FROM ${lifecycle} n WHERE ${nativeKey})) LIMIT 1`,
				[...scoped, ...key],
			)
		).length,
	);
	if (!s.pg) await checkSqliteCompletions(s, f, scoped, row);
}

const invitationFields = ["invitation_id", "created_by_type", "created_by_id"];
const nullableInvitationFields = [
	"recipient_email",
	"recipient_subject_type",
	"recipient_subject_id",
	"revoked_by_type",
	"revoked_by_id",
	"consumed_by_type",
	"consumed_by_id",
];

// Prove every invitation link of one tenant family against its issuance, settlement and native
// row. With `row`, only that link and the native rows of its invitation are proved.
export async function invitationEvidence(
	s: Session,
	f: PlannedFamily,
	scoped: [string, string],
	row?: LinkRow,
) {
	const { q, rec } = s;
	const a = f.sharing;
	const link = row ? " AND x.resource_id=? AND x.incarnation=? AND x.invitation_id=?" : "";
	const linkKey = row ? [row.resourceId, row.incarnation, row.invitationId] : [];
	// Resource deletion cascades native invitations, but both journal links
	// must still identify the exact invitation in the retained audit trail.
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.invitation} x WHERE x.tenant_id=? AND x.family=?${link}
 AND (NOT EXISTS (SELECT 1 FROM ${rec.action} issued
 JOIN ${table(a.audit)} origin ON ${probeNative(f, "origin")} AND origin.event_id=issued.event_id
 AND origin.incarnation_id=x.incarnation AND origin.action='invitation.issued' AND origin.invitation_id=x.invitation_id
 WHERE issued.tenant_id=x.tenant_id AND issued.family=x.family AND issued.resource_id=x.resource_id
 AND issued.namespace='mutation' AND issued.native_key=x.issue_key AND issued.kind='issueInvitation'
 AND issued.incarnation=x.incarnation AND issued.state='committed'
 AND issued.actor=x.issuer AND issued.actor_generation=x.issuer_generation
 AND issued.subject_id=x.recipient AND issued.subject_generation=x.recipient_generation)
 OR (x.settlement IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${rec.action} settled
 JOIN ${table(a.audit)} e ON ${probeNative(f, "e")} AND e.event_id=settled.event_id
 AND e.idempotency_key=settled.native_key AND e.incarnation_id=x.incarnation AND e.invitation_id=x.invitation_id
 WHERE settled.tenant_id=x.tenant_id AND settled.family=x.family AND settled.resource_id=x.resource_id
 AND settled.namespace='mutation' AND settled.state='committed' AND settled.incarnation=x.incarnation
 AND settled.event_id=x.settlement AND e.actor_type='user' AND e.actor_id=settled.actor
 AND ((settled.kind='revokeInvitation' AND e.action='invitation.revoked' AND settled.target=x.invitation_id
 AND e.subject_type IS NULL AND e.subject_id IS NULL)
 OR (settled.kind IN ('consumeInvitation','acceptInvitation') AND e.action='invitation.consumed'
 AND settled.subject_id=x.recipient AND settled.subject_generation=x.recipient_generation
 AND settled.actor=x.recipient AND settled.actor_generation=x.recipient_generation
 AND e.subject_type='user' AND e.subject_id=settled.subject_id))))) LIMIT 1`,
				[...scoped, ...linkKey],
			)
		).length,
	);
	// An unsettled link needs its active native invitation, unless a committed deletion of
	// that exact incarnation removed every native row of the invitation with the resource.
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.invitation} x WHERE x.tenant_id=? AND x.family=? AND x.settlement IS NULL${link}
 AND NOT EXISTS (SELECT 1 FROM ${table(a.invitation)} i WHERE ${probeNative(f, "i")} AND i.invitation_id=x.invitation_id AND i.revoked_at IS NULL AND i.consumed_at IS NULL)
 AND NOT (EXISTS (SELECT 1 FROM ${rec.action} d WHERE d.tenant_id=x.tenant_id AND d.family=x.family AND d.resource_id=x.resource_id
 AND d.incarnation=x.incarnation AND d.namespace='lifecycle:delete' AND d.kind='delete' AND d.state='committed')
 AND NOT EXISTS (SELECT 1 FROM ${table(a.invitation)} i WHERE ${probeNative(f, "i")} AND i.invitation_id=x.invitation_id)) LIMIT 1`,
				[...scoped, ...linkKey],
			)
		).length,
	);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.invitation} x JOIN ${table(a.invitation)} i
 ON ${probeNative(f, "i")}
 AND i.invitation_id=x.invitation_id AND i.revoked_at IS NULL AND i.consumed_at IS NULL
 WHERE x.tenant_id=? AND x.family=? AND x.settlement IS NOT NULL${link} LIMIT 1`,
				[...scoped, ...linkKey],
			)
		).length,
	);
	// Check retained settlements as a set. They do not consume the bounded work queue,
	// but a forged settlement must never make a live invitation disappear from it.
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${table(a.invitation)} i
 WHERE i.tenant_id=?${row ? ` AND ${nativeResource(f, row.resourceId, "i")} AND i.invitation_id=?` : ""} AND (i.revoked_at IS NOT NULL OR i.consumed_at IS NOT NULL)
 AND (i.recipient_email IS NOT NULL OR NOT EXISTS (SELECT 1 FROM ${rec.invitation} x
 JOIN ${table(a.owner)} o ON o.tenant_id=i.tenant_id AND o.resource_id=i.resource_id AND o.incarnation_id=x.incarnation
 JOIN ${table(a.audit)} e ON e.tenant_id=i.tenant_id AND e.resource_id=i.resource_id AND e.event_id=x.settlement
 AND e.incarnation_id=x.incarnation AND e.invitation_id=i.invitation_id
 WHERE ${probeJournal(f, "i")} AND x.family=?
 AND x.invitation_id=i.invitation_id AND i.created_by_type='user' AND i.recipient_subject_type='user'
 AND x.issuer=i.created_by_id AND x.recipient=i.recipient_subject_id
 AND ((i.revoked_at IS NOT NULL AND i.consumed_at IS NULL AND e.action='invitation.revoked'
 AND i.revoked_by_type='user' AND i.revoked_by_id=e.actor_id
 AND i.consumed_by_type IS NULL AND i.consumed_by_id IS NULL)
 OR (i.consumed_at IS NOT NULL AND i.revoked_at IS NULL AND e.action='invitation.consumed'
 AND i.consumed_by_type='user' AND i.consumed_by_id=e.subject_id AND i.consumed_by_id=x.recipient
 AND i.revoked_by_type IS NULL AND i.revoked_by_id IS NULL)))) LIMIT 1`,
				[scoped[0], ...(row ? [row.resourceId, row.invitationId] : []), scoped[1]],
			)
		).length,
	);
}

// Deliberately bounded. A lookahead is a refusal, never evidence of a complete scan.
export async function discover(s: Session, m: Mandate): Promise<Work | undefined> {
	const { q, rec } = s;
	const { tenantId: t, subjectId: id } = m;
	if (s.pg && s.c.catalog.tenantSqlType === "uuid") requireFact(canonicalUuid.test(t));
	requireFact(
		!(await q(`SELECT 1 FROM ${rec.action} WHERE tenant_id=? AND state='pending' LIMIT 1`, [t]))
			.length,
		"conflict",
	);
	// Check the whole tenant before returning even the first actionable member.
	const inventory = new Map<PlannedFamily, readonly Row[]>();
	const col = s.pg ? ' COLLATE pg_catalog."C"' : " COLLATE BINARY";
	const invite = s.textColumns(["id", ...invitationFields], nullableInvitationFields, {
		id: "CAST(resource_id AS text)",
	});
	let remaining = 1024;
	for (const f of s.c.catalog.families) {
		const invites = await invite.query(
			`SELECT ${invite.sql},revoked_at,consumed_at FROM ${table(f.sharing.invitation)} r WHERE tenant_id=? AND revoked_at IS NULL AND consumed_at IS NULL ORDER BY CAST(resource_id AS text)${col},invitation_id${s.order} LIMIT ${remaining + 1}`,
			[t],
		);
		requireFact(invites.length <= remaining, "unsupported");
		remaining -= invites.length;
		inventory.set(f, invites);
	}
	for (const [f, invites] of inventory) {
		const a = f.sharing;
		const scoped: [string, string] = [t, f.family];
		requireFact(
			!(await q(`SELECT 1 FROM ${table(a.importReceipt)} WHERE tenant_id=? LIMIT 1`, [t])).length &&
				!(
					await q(
						`SELECT 1 FROM ${table(a.lifecycle)} WHERE tenant_id=? AND operation NOT IN ('delete','move') LIMIT 1`,
						[t],
					)
				).length,
			"unsupported",
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.owner)} WHERE tenant_id=? AND subject_type='user' AND subject_id=? LIMIT 1`,
					[t, id],
				)
			).length,
			"owned",
		);
		for (const row of invites) {
			requireSupportedInvitation(row);
		}
		// Retained records remain inert only when their original generation proof survives.
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=? AND x.family=? AND
 (NOT EXISTS (SELECT 1 FROM ${rec.history} h WHERE h.tenant_id=x.tenant_id AND h.subject_id=x.actor AND h.generation=x.actor_generation AND h.phase='admit')
 OR NOT EXISTS (SELECT 1 FROM ${rec.history} h WHERE h.tenant_id=x.tenant_id AND h.subject_id=x.subject_id AND h.generation=x.subject_generation AND h.phase='admit')) LIMIT 1`,
					scoped,
				)
			).length,
		);
		await actionEvidence(s, f, scoped);
		await invitationEvidence(s, f, scoped);
	}
	// Prove every grant as a set and every bounded invitation individually. Keep only
	// the first candidate per family, without allowing it to short-circuit validation.
	const plannedInvites = new Map<
		PlannedFamily,
		{ snapshot: Awaited<ReturnType<typeof resource>>; target: string }
	>();
	for (const [f, invites] of inventory) {
		const a = f.sharing;
		const d = f.storage;
		const storageTypes = s.pg
			? ""
			: `typeof(v.${quote(d.resourceVersionColumn)})<>'blob'
 AND typeof(v.${quote(d.sharingRevisionColumn)})='integer' AND typeof(b.sharing_revision)='integer' AND `;
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.member)} r
 WHERE r.tenant_id=? AND r.subject_type='user' AND r.subject_id=? AND NOT EXISTS (
 SELECT 1 FROM ${table(f.resource)} v
 JOIN ${table(a.owner)} o ON o.tenant_id=v.${quote(d.tenantColumn)} AND o.resource_id=v.${quote(d.idColumn)}
 JOIN ${table(a.revisionFloor)} b ON b.tenant_id=o.tenant_id AND b.resource_id=o.resource_id
 WHERE o.tenant_id=r.tenant_id AND o.resource_id=r.resource_id AND o.subject_type='user'
 AND CAST(v.${quote(d.resourceVersionColumn)} AS text)<>''
 AND CAST(v.${quote(d.sharingRevisionColumn)} AS text)=CAST(b.sharing_revision AS text)
 AND ${storageTypes}b.sharing_revision>=0
 AND ${opaqueSql(s, grantId, false)}
 AND ${opaqueSql(s, "o.subject_id")} AND ${opaqueSql(s, "o.incarnation_id")}
 AND r.created_by_type='user' AND ${opaqueSql(s, "r.created_by_id")}
 AND EXISTS (${grantEvidence(s, f, true)}
 AND x.tenant_id=? AND ${probeNative(f, "r")} AND a.tenant_id=r.tenant_id AND a.resource_id=r.resource_id
 AND x.incarnation=o.incarnation_id)) LIMIT 1`,
					[t, id, f.family, String(m.expectedGeneration), String(m.expectedGeneration), t],
				)
			).length,
		);
		if (!s.pg) await checkSqliteGrantIds(s, f, t, id);
		for (const row of invites) {
			const resourceId = row.id;
			opaque(resourceId);
			const snapshot = await resource(s, f, t, resourceId, false);
			if (
				(await invitation(s, f, m, resourceId, snapshot.incarnation, row)) &&
				!plannedInvites.has(f)
			)
				plannedInvites.set(f, { snapshot, target: String(row.invitation_id) });
		}
	}

	// Preserve family order and prefer a member within each family.
	for (const [f] of inventory) {
		const fields = s.textColumns(["id", "created_by_type", "created_by_id"], [], {
			id: "CAST(resource_id AS text)",
		});
		const [member] = await fields.query(
			`SELECT ${fields.sql} FROM ${table(f.sharing.member)} r WHERE tenant_id=? AND subject_type='user' AND subject_id=? ORDER BY CAST(resource_id AS text)${s.order} LIMIT 1`,
			[t, id],
		);
		let planned = plannedInvites.get(f);
		if (member) {
			const memberId = member.id;
			opaque(memberId);
			planned = { snapshot: await resource(s, f, t, memberId, false), target: id };
		}
		if (planned) {
			const { snapshot: snap, target } = planned;
			const kind = member ? "revokeMember" : "revokeInvitation";
			requireFact(snap.owner !== id, "owned");
			if (member) await grantWitness(s, f, m, snap.id, snap.incarnation, member);
			requireFact(decimal(snap.revision, true) < max, "exhausted");
			const hash = intentDigest(
				[
					s.c.deploymentId,
					t,
					m.operationId,
					f.family,
					snap.id,
					snap.incarnation,
					snap.version,
					snap.revision,
					kind,
					target,
				],
				[
					[m.actor, m.actorGeneration],
					[id, m.expectedGeneration],
				],
			);
			return Object.freeze({
				...snap,
				family: f,
				kind,
				target,
				digest: hash,
				key: `rec_${digest("cleanup", [hash])}`,
			});
		}
	}
	return;
}

// Called inside the port's enter hook, after its own shared B and flat graph admission.
export async function lockResource(s: Session, m: Mandate, w: Work) {
	const current = await resource(s, w.family, m.tenantId, w.id, true);
	requireFact(
		current.incarnation === w.incarnation &&
			current.revision === w.revision &&
			current.version === w.version &&
			current.owner !== m.subjectId,
		"conflict",
	);
	const where =
		w.kind === "revokeMember" ? "subject_type='user' AND subject_id=?" : "invitation_id=?";
	const fields =
		w.kind === "revokeMember"
			? s.textColumns(["created_by_type", "created_by_id"])
			: s.textColumns(invitationFields, nullableInvitationFields);
	const dates = w.kind === "revokeMember" ? "" : ",revoked_at,consumed_at";
	const rel = w.kind === "revokeMember" ? w.family.sharing.member : w.family.sharing.invitation;
	return one(
		await fields.query(
			`SELECT ${fields.sql}${dates} FROM ${table(rel)} r WHERE ${resourceKey} AND ${where} LIMIT 2${s.update}`,
			[m.tenantId, w.id, w.target],
		),
		"conflict",
	);
}

export async function verifyAction(s: Session, m: Mandate, w: Work, child: Row) {
	const { q, rec } = s;
	const key = [m.tenantId, w.family.family, w.id, w.key];
	if (w.kind === "revokeMember") await grantWitness(s, w.family, m, w.id, w.incarnation, child);
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${table(w.family.sharing.idempotency)} WHERE ${resourceKey} AND idempotency_key=?`,
				[m.tenantId, w.id, w.key],
			)
		).length,
		"conflict",
	);
	// A returned refusal may commit the transaction. Only verify here, never reserve.
	requireFact(
		!(
			await q(
				`SELECT 1 FROM ${rec.action} WHERE tenant_id=? AND family=? AND resource_id=? AND
 ((namespace='mutation' AND native_key=?) OR (operation_id=? AND incarnation=? AND kind=? AND target=? AND expected_revision=?)) LIMIT 1`,
				[...key, m.operationId, w.incarnation, w.kind, w.target, w.revision],
			)
		).length,
		"conflict",
	);
	if (w.kind === "revokeInvitation")
		requireFact(await invitation(s, w.family, m, w.id, w.incarnation, child, true), "conflict");
}

// Read and check the committed cleanup effect. The journal writes its action and settlement.
export async function completion(
	s: Session,
	m: Mandate,
	w: Work,
	revision: string,
): Promise<Readonly<{ entry: JournalEntry; settlement?: InvitationSettlement }>> {
	const { q } = s;
	const f = w.family;
	const a = f.sharing;
	const after = await resource(s, f, m.tenantId, w.id, false);
	requireFact(
		decimal(revision) === decimal(w.revision, true) + 1n &&
			after.revision === revision &&
			after.version === w.version &&
			after.incarnation === w.incarnation,
	);
	const key = [m.tenantId, w.id, w.key];
	const receiptFields = s.textColumns(["idempotency_fingerprint"]);
	const receipt = one(
		await receiptFields.query(
			`SELECT CAST(resulting_sharing_revision AS text) AS rev,${receiptFields.sql} FROM ${table(a.idempotency)} WHERE ${resourceKey} AND idempotency_key=?`,
			key,
		),
	);
	const fingerprint = receipt.idempotency_fingerprint;
	requireFact(
		receipt.rev === revision && typeof fingerprint === "string" && fingerprint.length > 0,
	);
	const eventFields = s.textColumns(
		["event_id", "incarnation_id", "actor_id", "actor_type", "action"],
		["subject_id", "subject_type", "invitation_id", "from_tenant_id", "to_tenant_id"],
	);
	const event = one(
		await eventFields.query(
			`SELECT ${eventFields.sql},${s.pg ? "CAST(delivery_xid AS text)" : "delivery_seq"} AS position FROM ${table(a.audit)} WHERE ${resourceKey} AND idempotency_key=? LIMIT 2`,
			key,
		),
	);
	if (event.invitation_id !== null) opaque(event.invitation_id, "invitation");
	const eventId = event.event_id;
	opaque(eventId, MAX_AUDIT_EVENT_ID_LENGTH);
	requireFact(
		event.actor_type === "user" &&
			event.actor_id === m.actor &&
			event.incarnation_id === w.incarnation &&
			event.from_tenant_id === null &&
			event.to_tenant_id === null &&
			(s.pg ? event.position !== null : event.position === null),
	);
	const target = [m.tenantId, w.id, w.target];
	let settlement: InvitationSettlement | undefined;
	if (w.kind === "revokeMember") {
		requireFact(
			event.action === "member.revoked" &&
				event.subject_type === "user" &&
				event.subject_id === w.target &&
				event.invitation_id === null,
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.member)} WHERE ${resourceKey} AND subject_type='user' AND subject_id=?`,
					target,
				)
			).length,
		);
	} else {
		requireFact(
			event.action === "invitation.revoked" &&
				event.subject_type === null &&
				event.subject_id === null &&
				event.invitation_id === w.target,
		);
		one(
			await q(
				`SELECT 1 FROM ${table(a.invitation)} WHERE ${resourceKey} AND invitation_id=? AND consumed_at IS NULL AND consumed_by_type IS NULL AND consumed_by_id IS NULL AND revoked_at IS NOT NULL AND revoked_by_type='user' AND revoked_by_id=?`,
				[...target, m.actor],
			),
		);
		settlement = Object.freeze({
			tenantId: m.tenantId,
			family: f.family,
			resourceId: w.id,
			incarnation: w.incarnation,
			invitationId: w.target,
			settledBy: eventId,
		});
	}
	const entry: JournalEntry = Object.freeze({
		tenantId: m.tenantId,
		family: f.family,
		resourceId: w.id,
		namespace: "mutation",
		kind: w.kind,
		nativeKey: w.key,
		nativeFingerprint: fingerprint,
		incarnation: w.incarnation,
		version: w.version,
		expectedRevision: w.revision,
		resultRevision: revision,
		eventId,
		actor: m.actor,
		actorGeneration: m.actorGeneration,
		subject: m.subjectId,
		subjectGeneration: m.expectedGeneration,
		target: w.target,
		participants: Object.freeze([
			Object.freeze({ role: "actor", subject: m.actor, generation: m.actorGeneration }),
			Object.freeze({
				role: "removedMember",
				subject: m.subjectId,
				generation: m.expectedGeneration,
			}),
		]),
		attribution: Object.freeze({ operationId: m.operationId, digest: w.digest }),
	});
	return Object.freeze(settlement ? { entry, settlement } : { entry });
}
