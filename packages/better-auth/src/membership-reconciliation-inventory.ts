import type { PlannedFamily } from "./membership-catalog.js";
import type { Row } from "./membership-evidence.js";
import { intentDigest, type Mandate } from "./membership-reconciliation-intent.js";
import {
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
	const row = one(
		await s.q(
			`SELECT CAST(${quote(d.resourceVersionColumn)} AS text) AS version,CAST(${quote(d.sharingRevisionColumn)} AS text) AS rev, CAST(${quote(d.idColumn)} AS text) AS id, CAST(${quote(d.tenantColumn)} AS text) AS tenant FROM ${table(f.resource)} r WHERE ${quote(d.tenantColumn)}=? AND ${quote(d.idColumn)}=? LIMIT 2${suffix}`,
			[t, id],
		),
		"conflict",
	);
	requireFact(
		row.tenant === t && row.id === id && typeof row.version === "string" && row.version.length > 0,
	);
	const owner = one(
		await s.q(
			`SELECT subject_id,subject_type,incarnation_id FROM ${table(f.sharing.owner)} r WHERE ${resourceKey} LIMIT 2${suffix}`,
			[t, id],
		),
	);
	opaque(owner.incarnation_id);
	opaque(owner.subject_id);
	requireFact(owner.subject_type === "user");
	const floor = one(
		await s.q(
			`SELECT CAST(sharing_revision AS text) AS rev FROM ${table(f.sharing.revisionFloor)} WHERE ${resourceKey}`,
			[t, id],
		),
	);
	requireFact(floor.rev === row.rev);
	const revision = decimal(row.rev, true).toString();
	return {
		id,
		version: row.version,
		revision,
		incarnation: owner.incarnation_id,
		owner: owner.subject_id,
	};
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
	opaque(row.invitation_id);
	requireFact(
		row.recipient_email === null &&
			row.created_by_type === "user" &&
			row.recipient_subject_type === "user",
		"unsupported",
	);
	const link = one(
		await s.q(
			`SELECT *,CAST(issuer_generation AS text) AS ig,CAST(recipient_generation AS text) AS rg FROM ${s.rec.invitation} r WHERE tenant_id=? AND family=? AND resource_id=? AND incarnation=? AND invitation_id=?${lock ? s.update : ""}`,
			[m.tenantId, f.family, id, incarnation, row.invitation_id],
		),
	);
	requireFact(
		link.issuer === row.created_by_id &&
			link.recipient === row.recipient_subject_id &&
			link.issue_key,
	);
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
				String(link.issue_key),
				incarnation,
				String(link.issuer),
				String(link.ig),
				String(link.recipient),
				String(link.rg),
				row.invitation_id,
			],
		),
	);

	requireFact(row.revoked_at === null && row.consumed_at === null && link.settlement === null);
	if (link.issuer === m.subjectId) requireFact(link.ig === String(m.expectedGeneration));
	if (link.recipient === m.subjectId) requireFact(link.rg === String(m.expectedGeneration));
	return link.issuer === m.subjectId || link.recipient === m.subjectId;
}
// A matching stable ID alone cannot establish that this grant belongs to the
// generation being retired. Require the creating actor and a committed event
// for this incarnation, including a grant created by invitation consumption.
async function grantWitness(
	s: Session,
	f: PlannedFamily,
	m: Mandate,
	id: string,
	incarnation: string,
	child: Row,
) {
	requireFact(child.created_by_type === "user");
	opaque(child.created_by_id);
	one(
		await s.q(
			`SELECT 1 FROM ${s.rec.action} x JOIN ${table(f.sharing.audit)} a
 ON a.event_id=x.event_id AND CAST(a.tenant_id AS text)=x.tenant_id AND CAST(a.resource_id AS text)=x.resource_id AND a.incarnation_id=x.incarnation
 WHERE x.tenant_id=? AND x.family=? AND x.resource_id=? AND x.incarnation=? AND x.state='committed' AND x.namespace='mutation'
 AND x.actor=? AND x.subject_id=? AND x.subject_generation=? AND a.actor_type='user' AND a.actor_id=x.actor AND a.idempotency_key=x.native_key
 AND ((a.subject_type='user' AND a.subject_id=x.subject_id AND a.action IN ('member.granted','invitation.consumed'))
 OR (a.action='ownership.transferred' AND a.actor_id=x.subject_id)) LIMIT 1`,
			[
				m.tenantId,
				f.family,
				id,
				incarnation,
				child.created_by_id,
				m.subjectId,
				String(m.expectedGeneration),
			],
		),
	);
}

const invitationFields =
	"invitation_id,recipient_email,created_by_type,created_by_id,recipient_subject_type,recipient_subject_id,revoked_at,consumed_at";

// Deliberately bounded. A lookahead is a refusal, never evidence of a complete scan.
export async function discover(s: Session, m: Mandate): Promise<Work | undefined> {
	const { q, rec } = s;
	const { tenantId: t, subjectId: id } = m;
	// Check the whole tenant before returning even the first actionable member.
	const inventory = new Map<PlannedFamily, readonly Row[]>();
	const col = s.pg ? ' COLLATE pg_catalog."C"' : " COLLATE BINARY";
	let remaining = 1024;
	for (const f of s.c.catalog.families) {
		const invites = await q(
			`SELECT CAST(resource_id AS text) AS id,${invitationFields} FROM ${table(f.sharing.invitation)} r WHERE tenant_id=? AND revoked_at IS NULL AND consumed_at IS NULL ORDER BY CAST(resource_id AS text)${col},invitation_id${s.order} LIMIT ${remaining + 1}`,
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
		const member = await q(
			`SELECT CAST(resource_id AS text) AS id,created_by_type,created_by_id FROM ${table(a.member)} r WHERE tenant_id=? AND subject_type='user' AND subject_id=? ORDER BY CAST(resource_id AS text)${s.order} LIMIT 1`,
			[t, id],
		);
		let resourceId = member[0]?.id;
		let target = id;
		let kind: Work["kind"] = "revokeMember";
		if (resourceId === undefined) {
			for (const row of invites) {
				opaque(row.id);
				const snapshot = await resource(s, f, t, row.id, false);
				if (await invitation(s, f, m, row.id, snapshot.incarnation, row)) {
					resourceId = row.id;
					kind = "revokeInvitation";
					target = String(row.invitation_id);
					break;
				}
			}
		}
		if (resourceId !== undefined) {
			opaque(resourceId);
			const snap = await resource(s, f, t, resourceId, false);
			requireFact(snap.owner !== id, "owned");
			if (kind === "revokeMember")
				await grantWitness(s, f, m, resourceId, snap.incarnation, one(member));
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
		w.kind === "revokeMember" ? "subject_id,created_by_type,created_by_id" : invitationFields;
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
			`SELECT event_id,incarnation_id,actor_id,actor_type,subject_id,subject_type,invitation_id,action,${s.pg ? "CAST(delivery_xid AS text)" : "delivery_seq"} AS position FROM ${table(a.audit)} WHERE ${resourceKey} AND idempotency_key=? LIMIT 2`,
			key,
		),
	);
	opaque(event.event_id);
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
				[event.event_id, m.tenantId, f.family, w.id, w.incarnation, w.target],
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
				event.event_id,
				receipt.idempotency_fingerprint,
			],
		),
		"conflict",
	);
}
