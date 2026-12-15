import type { PlannedFamily } from "./membership-catalog.js";
import type { Row } from "./membership-evidence.js";
import { intentDigest, type Mandate } from "./membership-reconciliation-intent.js";
import {
	decimal,
	digest,
	max,
	one,
	opaque,
	Refusal,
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

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// SQLite may return replacement characters for malformed TEXT. Check the
// original bytes before trusting an identifier or binding it back to SQL.
function strictSqliteText(hex: unknown, actual: unknown): string {
	requireFact(
		typeof hex === "string" && typeof actual === "string" && hex.length > 0 && hex.length % 2 === 0,
	);
	let decoded: string;
	try {
		decoded = utf8.decode(Buffer.from(hex, "hex"));
	} catch {
		throw new Refusal("unproven");
	}
	requireFact(decoded === actual);
	return decoded;
}

function strictSqliteOpaque(hex: unknown, actual: unknown): string {
	const decoded = strictSqliteText(hex, actual);
	opaque(decoded);
	return decoded;
}

function readText(s: Session, actual: unknown, hex: unknown): string {
	if (!s.pg) return strictSqliteText(hex, actual);
	requireFact(typeof actual === "string" && actual.length > 0);
	return actual;
}

function readOpaque(s: Session, actual: unknown, hex: unknown): string {
	const value = readText(s, actual, hex);
	opaque(value);
	return value;
}

async function resource(s: Session, f: PlannedFamily, t: string, id: string, lock: boolean) {
	const d = f.storage;
	const suffix = lock ? s.update : "";
	const types = s.pg
		? ""
		: `, typeof(${quote(d.sharingRevisionColumn)}) AS rev_type, typeof(${quote(d.resourceVersionColumn)}) AS version_type`;
	const ownerBytes = s.pg ? "" : ", hex(incarnation_id) AS inc_hex, hex(subject_id) AS owner_hex";
	const row = one(
		await s.q(
			`SELECT CAST(${quote(d.resourceVersionColumn)} AS text) AS version,CAST(${quote(d.sharingRevisionColumn)} AS text) AS rev, CAST(${quote(d.idColumn)} AS text) AS id, CAST(${quote(d.tenantColumn)} AS text) AS tenant${types} FROM ${table(f.resource)} r WHERE ${quote(d.tenantColumn)}=? AND ${quote(d.idColumn)}=? LIMIT 2${suffix}`,
			[t, id],
		),
		"conflict",
	);
	if (!s.pg) requireFact(row.rev_type === "integer" && row.version_type !== "blob");
	requireFact(
		row.tenant === t && row.id === id && typeof row.version === "string" && row.version.length > 0,
	);
	const owner = one(
		await s.q(
			`SELECT subject_id,subject_type,incarnation_id${ownerBytes} FROM ${table(f.sharing.owner)} r WHERE ${resourceKey} LIMIT 2${suffix}`,
			[t, id],
		),
	);
	const incarnation = readOpaque(s, owner.incarnation_id, owner.inc_hex);
	const subject = readOpaque(s, owner.subject_id, owner.owner_hex);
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
		version: row.version,
		revision,
		incarnation,
		owner: subject,
	};
}

function requireSupportedInvitation(row: Row): asserts row is Row & { invitation_id: string } {
	opaque(row.invitation_id);
	requireFact(
		row.recipient_email === null &&
			row.created_by_type === "user" &&
			row.recipient_subject_type === "user",
		"unsupported",
	);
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
	const invitationId = readOpaque(s, row.invitation_id, row.inv_hex);
	const createdById = readOpaque(s, row.created_by_id, row.actor_hex);
	const recipientId = readOpaque(s, row.recipient_subject_id, row.recipient_hex);
	const link = one(
		await s.q(
			`SELECT *,CAST(issuer_generation AS text) AS ig,CAST(recipient_generation AS text) AS rg${s.pg ? "" : ", hex(issuer) AS issuer_hex, hex(recipient) AS recipient_hex, hex(issue_key) AS issue_key_hex"} FROM ${s.rec.invitation} r WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=?${lock ? s.update : ""}`,
			[m.tenantId, f.family, id, incarnation, invitationId],
		),
	);
	const issuer = readOpaque(s, link.issuer, link.issuer_hex);
	const recipient = readOpaque(s, link.recipient, link.recipient_hex);
	const issueKey = readText(s, link.issue_key, link.issue_key_hex);
	requireFact(issuer === createdById && recipient === recipientId);
	// The issuance action pins both ends. A restored string ID cannot authenticate
	// an old invitation, and a settlement must be attributable to this exact token.
	one(
		await s.q(
			`SELECT 1 FROM ${s.rec.action} x JOIN ${table(f.sharing.audit)} a
 ON a.event_id=x.event_id AND CAST(a.tenant_id AS text)=x.tenant_id AND CAST(a.resource_id AS text)=x.resource_id AND a.incarnation_id=x.incarnation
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
function grantEvidence(s: Session, f: PlannedFamily) {
	return `SELECT 1 FROM ${s.rec.action} x JOIN ${table(f.sharing.audit)} a
 ON a.event_id=x.event_id AND CAST(a.tenant_id AS text)=x.tenant_id AND CAST(a.resource_id AS text)=x.resource_id AND a.incarnation_id=x.incarnation
 WHERE x.family=? AND x.subject_generation=? AND x.state='committed' AND x.namespace='mutation'
 AND a.actor_type='user' AND a.actor_id=x.actor AND a.idempotency_key=x.native_key
 AND ((a.subject_type='user' AND a.subject_id=x.subject_id AND a.action IN ('member.granted','invitation.consumed'))
 OR (a.action='ownership.transferred' AND a.actor_id=x.subject_id))`;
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
	const actor = readOpaque(s, child.created_by_id, child.actor_hex);
	one(
		await s.q(
			`${grantEvidence(s, f)} AND x.tenant_id=? AND x.resource_id=? AND x.incarnation=? AND x.actor=? AND x.subject_id=? LIMIT 1`,
			[f.family, String(m.expectedGeneration), m.tenantId, id, incarnation, actor, m.subjectId],
		),
	);
}

const grantId = "CAST(r.resource_id AS text)";

// A UTF-16 unit occupies at most three UTF-8 bytes. SQLite can store malformed
// text, so its SQL bounds are followed by a check of the actual decoded values.
function opaqueSql(s: Session, expr: string, requireText = true): string {
	if (!s.pg)
		return `${requireText ? `typeof(${expr})='text' AND ` : ""}octet_length(${expr}) BETWEEN 1 AND 384
 AND length(${expr}) BETWEEN 1 AND 128 AND instr(${expr}, char(0)) = 0 AND substr(${expr}, 1, 1) <> char(65279)`;

	// PostgreSQL UTF-8 excludes NUL and surrogates. Count one unit per lead
	// byte and a second for each four-byte sequence, as in sharing-postgres.
	const bytes = `pg_catalog.convert_to(${expr}, 'UTF8')`;
	const size = `pg_catalog.octet_length(${bytes})`;
	const hexPairs = `pg_catalog.regexp_replace(pg_catalog.encode(${bytes}, 'hex') COLLATE pg_catalog."C", '(..)', E'\\\\1,', 'g')`;
	const pairsMatching = (pattern: string) =>
		`(pg_catalog.length(${hexPairs}) - pg_catalog.length(pg_catalog.regexp_replace(${hexPairs}, '${pattern}', '', 'g'))) / 3`;
	return `${size} BETWEEN 1 AND 384
 AND (${size} <= 128 OR (${size} - ${pairsMatching("[89ab].,")} + ${pairsMatching("f[0-7],")}) <= 128)
 AND pg_catalog.substr(${bytes}, 1, 3) <> pg_catalog.decode('efbbbf', 'hex')`;
}

// The set scan already excludes NUL. A lone invalid byte can count as one
// character, so comparing byte and character lengths would miss it.
function nonAscii(expr: string) {
	return `${expr} GLOB ('*[^' || char(1) || '-' || char(127) || ']*')`;
}

async function checkSqliteGrantIds(s: Session, f: PlannedFamily, tenant: string, subject: string) {
	// Use the original bytes for pagination. Distinct malformed IDs can decode
	// to the same replacement characters, and cannot be bound back as text.
	const key = `hex(${grantId}) COLLATE BINARY`;
	const pageSize = 256;
	let cursor = "";
	for (;;) {
		const rows = await s.q(
			`SELECT ${key} AS id_hex, ${grantId} AS id, o.subject_id AS owner, o.incarnation_id AS inc, r.created_by_id AS actor,
 hex(o.subject_id) AS owner_hex, hex(o.incarnation_id) AS inc_hex, hex(r.created_by_id) AS actor_hex
 FROM ${table(f.sharing.member)} r
 JOIN ${table(f.sharing.owner)} o ON o.tenant_id=r.tenant_id AND o.resource_id=r.resource_id
 WHERE r.tenant_id=? AND r.subject_type='user' AND r.subject_id=? AND ${key} > ?
 AND (${nonAscii(grantId)} OR ${nonAscii("o.subject_id")}
 OR ${nonAscii("o.incarnation_id")} OR ${nonAscii("r.created_by_id")})
 ORDER BY ${key} LIMIT ${pageSize}`,
			[tenant, subject, cursor],
		);
		for (const row of rows) {
			strictSqliteOpaque(row.id_hex, row.id);
			strictSqliteOpaque(row.owner_hex, row.owner);
			strictSqliteOpaque(row.inc_hex, row.inc);
			strictSqliteOpaque(row.actor_hex, row.actor);
		}
		if (rows.length < pageSize) return;
		const next = rows.at(-1)?.id_hex;
		requireFact(typeof next === "string" && next > cursor);
		cursor = next;
	}
}

const invitationFields =
	"invitation_id,recipient_email,created_by_type,created_by_id,recipient_subject_type,recipient_subject_id,revoked_at,consumed_at";

const invitationBytes =
	", hex(invitation_id) AS inv_hex, hex(created_by_id) AS actor_hex, hex(recipient_subject_id) AS recipient_hex";

// Deliberately bounded. A lookahead is a refusal, never evidence of a complete scan.
export async function discover(s: Session, m: Mandate): Promise<Work | undefined> {
	const { q, rec } = s;
	const { tenantId: t, subjectId: id } = m;
	// Check the whole tenant before returning even the first actionable member.
	const inventory = new Map<PlannedFamily, readonly Row[]>();
	const col = s.pg ? ' COLLATE pg_catalog."C"' : " COLLATE BINARY";
	const inviteBytes = s.pg ? "" : `, hex(CAST(resource_id AS text)) AS id_hex${invitationBytes}`;
	let remaining = 1024;
	for (const f of s.c.catalog.families) {
		const invites = await q(
			`SELECT CAST(resource_id AS text) AS id,${invitationFields}${inviteBytes} FROM ${table(f.sharing.invitation)} r WHERE tenant_id=? AND revoked_at IS NULL AND consumed_at IS NULL ORDER BY CAST(resource_id AS text)${col},invitation_id${s.order} LIMIT ${remaining + 1}`,
			[t],
		);
		requireFact(invites.length <= remaining, "unsupported");
		remaining -= invites.length;
		inventory.set(f, invites);
	}
	for (const [f, invites] of inventory) {
		const a = f.sharing;
		const scoped = [t, f.family];
		for (const r of [a.importReceipt, a.lifecycle])
			requireFact(
				!(await q(`SELECT 1 FROM ${table(r)} WHERE tenant_id=? LIMIT 1`, [t])).length,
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
			if (!s.pg) strictSqliteOpaque(row.inv_hex, row.invitation_id);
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
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.audit)} e WHERE e.tenant_id=? AND e.action<>'resource.initialized'
 AND NOT EXISTS (SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=CAST(e.tenant_id AS text) AND x.family=? AND x.resource_id=CAST(e.resource_id AS text) AND x.state='committed' AND x.event_id=e.event_id AND x.incarnation=e.incarnation_id AND x.actor=e.actor_id AND x.native_key=e.idempotency_key) LIMIT 1`,
					scoped,
				)
			).length,
		);
		// Original native keys must already have been fenced by their issuing transaction.
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.idempotency)} n WHERE n.tenant_id=? AND NOT EXISTS
 (SELECT 1 FROM ${rec.action} x WHERE x.tenant_id=CAST(n.tenant_id AS text) AND x.family=? AND x.resource_id=CAST(n.resource_id AS text) AND x.namespace='mutation' AND x.native_key=n.idempotency_key AND x.native_fingerprint=n.idempotency_fingerprint AND x.state='committed' AND x.result_revision=CAST(n.resulting_sharing_revision AS text)) LIMIT 1`,
					scoped,
				)
			).length,
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.action} x WHERE tenant_id=? AND family=? AND (state<>'committed' OR NOT EXISTS (SELECT 1 FROM ${table(a.audit)} e WHERE CAST(e.tenant_id AS text)=x.tenant_id AND CAST(e.resource_id AS text)=x.resource_id AND e.event_id=x.event_id AND e.incarnation_id=x.incarnation AND e.actor_id=x.actor AND e.idempotency_key=x.native_key)) LIMIT 1`,
					scoped,
				)
			).length,
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.invitation} x WHERE tenant_id=? AND family=? AND settlement IS NULL AND NOT EXISTS (SELECT 1 FROM ${table(a.invitation)} i WHERE CAST(i.tenant_id AS text)=x.tenant_id AND CAST(i.resource_id AS text)=x.resource_id AND i.invitation_id=x.invitation_id AND i.revoked_at IS NULL AND i.consumed_at IS NULL) LIMIT 1`,
					scoped,
				)
			).length,
		);
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${rec.invitation} x JOIN ${table(a.invitation)} i
 ON CAST(i.tenant_id AS text)=x.tenant_id AND CAST(i.resource_id AS text)=x.resource_id
 AND i.invitation_id=x.invitation_id AND i.revoked_at IS NULL AND i.consumed_at IS NULL
 WHERE x.tenant_id=? AND x.family=? AND x.settlement IS NOT NULL LIMIT 1`,
					scoped,
				)
			).length,
		);
		// Check retained settlements as a set. They do not consume the bounded work queue,
		// but a forged settlement must never make a live invitation disappear from it.
		requireFact(
			!(
				await q(
					`SELECT 1 FROM ${table(a.invitation)} i
 WHERE i.tenant_id=? AND (i.revoked_at IS NOT NULL OR i.consumed_at IS NOT NULL)
 AND (i.recipient_email IS NOT NULL OR (i.revoked_at IS NOT NULL AND i.consumed_at IS NOT NULL)
 OR NOT EXISTS (SELECT 1 FROM ${rec.invitation} x
 JOIN ${table(a.owner)} o ON o.tenant_id=i.tenant_id AND o.resource_id=i.resource_id AND o.incarnation_id=x.incarnation
 JOIN ${rec.action} issued ON issued.tenant_id=x.tenant_id AND issued.family=x.family AND issued.resource_id=x.resource_id
 AND issued.namespace='mutation' AND issued.native_key=x.issue_key AND issued.kind='issueInvitation' AND issued.incarnation=x.incarnation
 AND issued.actor=x.issuer AND issued.actor_generation=x.issuer_generation AND issued.subject_id=x.recipient AND issued.subject_generation=x.recipient_generation
 JOIN ${table(a.audit)} origin ON origin.tenant_id=i.tenant_id AND origin.resource_id=i.resource_id AND origin.event_id=issued.event_id
 AND origin.invitation_id=i.invitation_id AND origin.action='invitation.issued'
 JOIN ${table(a.audit)} e ON e.tenant_id=i.tenant_id AND e.resource_id=i.resource_id AND e.event_id=x.settlement
 AND e.incarnation_id=x.incarnation AND e.invitation_id=i.invitation_id
 WHERE x.tenant_id=CAST(i.tenant_id AS text) AND x.family=? AND x.resource_id=CAST(i.resource_id AS text)
 AND x.invitation_id=i.invitation_id AND i.created_by_type='user' AND i.recipient_subject_type='user'
 AND x.issuer=i.created_by_id AND x.recipient=i.recipient_subject_id
 AND e.action=CASE WHEN i.revoked_at IS NULL THEN 'invitation.consumed' ELSE 'invitation.revoked' END)) LIMIT 1`,
					scoped,
				)
			).length,
		);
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
 AND EXISTS (${grantEvidence(s, f)}
 AND x.tenant_id=CAST(r.tenant_id AS text) AND x.resource_id=CAST(r.resource_id AS text)
 AND x.incarnation=o.incarnation_id AND x.actor=r.created_by_id AND x.subject_id=r.subject_id)) LIMIT 1`,
					[t, id, f.family, String(m.expectedGeneration)],
				)
			).length,
		);
		if (!s.pg) await checkSqliteGrantIds(s, f, t, id);
		for (const row of invites) {
			const resourceId = readOpaque(s, row.id, row.id_hex);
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
		const [member] = await q(
			`SELECT CAST(resource_id AS text) AS id,created_by_type,created_by_id${s.pg ? "" : ", hex(CAST(resource_id AS text)) AS id_hex, hex(created_by_id) AS actor_hex"} FROM ${table(f.sharing.member)} r WHERE tenant_id=? AND subject_type='user' AND subject_id=? ORDER BY CAST(resource_id AS text)${s.order} LIMIT 1`,
			[t, id],
		);
		let planned = plannedInvites.get(f);
		if (member) {
			const memberId = readOpaque(s, member.id, member.id_hex);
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
	const columns =
		w.kind === "revokeMember"
			? `subject_id,created_by_type,created_by_id${s.pg ? "" : ", hex(created_by_id) AS actor_hex"}`
			: `${invitationFields}${s.pg ? "" : invitationBytes}`;
	const rel = w.kind === "revokeMember" ? w.family.sharing.member : w.family.sharing.invitation;
	return one(
		await s.q(
			`SELECT ${columns} FROM ${table(rel)} r WHERE ${resourceKey} AND ${where} LIMIT 2${s.update}`,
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

export async function complete(s: Session, m: Mandate, w: Work, revision: string) {
	const { q, rec } = s;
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
	const receipt = one(
		await q(
			`SELECT CAST(resulting_sharing_revision AS text) AS rev,idempotency_fingerprint FROM ${table(a.idempotency)} WHERE ${resourceKey} AND idempotency_key=?`,
			key,
		),
	);
	requireFact(
		receipt.rev === revision &&
			typeof receipt.idempotency_fingerprint === "string" &&
			receipt.idempotency_fingerprint.length > 0,
	);
	const event = one(
		await q(
			`SELECT event_id,incarnation_id,actor_id,actor_type,subject_id,subject_type,invitation_id,action,${s.pg ? "CAST(delivery_xid AS text)" : "delivery_seq"} AS position${s.pg ? "" : ", hex(event_id) AS event_hex"} FROM ${table(a.audit)} WHERE ${resourceKey} AND idempotency_key=? LIMIT 2`,
			key,
		),
	);
	const eventId = readOpaque(s, event.event_id, event.event_hex);
	requireFact(
		event.actor_type === "user" &&
			event.actor_id === m.actor &&
			event.incarnation_id === w.incarnation &&
			(s.pg ? event.position !== null : event.position === null),
	);
	const target = [m.tenantId, w.id, w.target];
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
		requireFact(event.action === "invitation.revoked" && event.invitation_id === w.target);
		one(
			await q(
				`SELECT 1 FROM ${table(a.invitation)} WHERE ${resourceKey} AND invitation_id=? AND consumed_at IS NULL AND revoked_at IS NOT NULL AND revoked_by_type='user' AND revoked_by_id=?`,
				[...target, m.actor],
			),
		);
		one(
			await q(
				`UPDATE ${rec.invitation} SET settlement=? WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=? AND settlement IS NULL RETURNING invitation_id`,
				[eventId, m.tenantId, f.family, w.id, w.incarnation, w.target],
			),
		);
	}
	one(
		await q(
			`INSERT INTO ${rec.action} VALUES (?,?,?,'mutation',?,?,?,?,CAST(? AS bigint),?,CAST(? AS bigint),?,?,CAST(? AS bigint),?,?,'committed',?,?,?) ON CONFLICT DO NOTHING RETURNING native_key`,
			[
				m.tenantId,
				f.family,
				w.id,
				w.key,
				m.operationId,
				w.digest,
				m.actor,
				String(m.actorGeneration),
				m.subjectId,
				String(m.expectedGeneration),
				w.incarnation,
				w.version,
				w.revision,
				w.kind,
				w.target,
				revision,
				eventId,
				receipt.idempotency_fingerprint,
			],
		),
		"conflict",
	);
}
