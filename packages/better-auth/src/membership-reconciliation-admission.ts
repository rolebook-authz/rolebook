import {
	decimal,
	digest,
	max,
	one,
	requireFact,
	type Seal,
	type Session,
} from "./membership-reconciliation-layout.js";
import { barrier, evidence, profile, verifyDeployment } from "./membership-reconciliation-plan.js";
import type { AdmissionRequest, AdmissionResult } from "./membership-reconciliation.js";
import { quote } from "./tables.js";

/**
 * Online admission never writes generation 1: that generation stays exactly the witnessed,
 * sealed enrollment set. A first admission after arming starts at generation 2.
 */
export const FIRST_ADMISSION_GENERATION = 2n;

const pair = "tenant_id=? AND subject_id=?";

function refused(reason: Extract<AdmissionResult, { status: "refused" }>["reason"]) {
	return Object.freeze({ status: "refused", reason }) as AdmissionResult;
}

async function absent(s: Session, sql: string, values: readonly string[]) {
	requireFact(!(await s.q(`${sql} LIMIT 1`, values)).length);
}

/**
 * Mirror one live source membership that has no binding yet: a fresh binding at generation 2 with
 * its admit history and claims, under the tenant barrier. Runs in the caller's owned transaction.
 * It never retires, changes or replaces a binding. Every returned result is committed.
 */
export async function admitFirst(
	s: Session,
	seal: Seal,
	request: AdmissionRequest,
): Promise<AdmissionResult> {
	const { q, rec, c } = s;
	const { tenantId: t, subjectId: id } = request;
	if (c.source.pinnedTenantId && t !== c.source.pinnedTenantId) return refused("not_found");
	await profile(s);
	await barrier(s, t, true);
	await verifyDeployment(s, seal);
	const live = await evidence(s, t, id);
	if (!live) return refused("not_found");
	requireFact(
		(!c.source.relations.membership || live.m !== null) &&
			(!c.source.configuration.user.incarnation || live.u !== null),
	);
	const { m, u } = live;
	if (!(await q(`SELECT 1 FROM ${rec.tenant_counter} WHERE tenant_id=?`, [t])).length)
		one(await q(`INSERT INTO ${rec.tenant_counter} VALUES (?,0) RETURNING 1`, [t]));
	const counter = one(
		await q(
			`SELECT CAST(revision AS text) AS n FROM ${rec.tenant_counter} r WHERE tenant_id=?${s.update}`,
			[t],
		),
	);
	const revision = decimal(counter.n, true);
	requireFact(revision < max, "exhausted");
	const headFields = s.textColumns(["state"], ["current_u", "proposed_u"]);
	const heads = await headFields.query(
		`SELECT ${headFields.sql},CAST(revision AS text) AS n FROM ${rec.account_head} r WHERE subject_id=? LIMIT 2${s.update}`,
		[id],
	);
	requireFact(heads.length <= 1);
	const head = heads[0];
	const { membership, user } = c.source.relations;
	if (membership)
		requireFact(
			(
				await q(
					`SELECT 1 FROM ${membership.table} r WHERE ${quote(membership.tenant)}=? AND ${quote(membership.subject)}=? LIMIT 2${s.share}`,
					[t, id],
				)
			).length <= 1,
		);
	requireFact(
		(await q(`SELECT 1 FROM ${user.table} r WHERE ${quote(user.id)}=? LIMIT 2${s.share}`, [id]))
			.length <= 1,
	);
	const bindingFields = s.textColumns(
		["mode", "state"],
		["membership_incarnation", "user_incarnation"],
	);
	const bindings = await bindingFields.query(
		`SELECT ${bindingFields.sql},CAST(generation AS text) AS g FROM ${c.ledger.bindings.sql} r WHERE deployment_id=? AND subject_type='user' AND ${pair} LIMIT 2${s.update}`,
		[c.deploymentId, t, id],
	);
	requireFact(bindings.length <= 1);
	const bound = bindings[0];
	if (bound) {
		const g = decimal(bound.g);
		const admitted =
			bound.state === "active" &&
			bound.mode === c.source.mode &&
			bound.membership_incarnation === m &&
			bound.user_incarnation === u &&
			(
				await q(
					`SELECT 1 FROM ${rec.history} WHERE ${pair} AND generation=? AND phase='admit' AND COALESCE(tenure,'')=? AND COALESCE(account,'')=?`,
					[t, id, String(g), m ?? "", u ?? ""],
				)
			).length === 1;
		return admitted
			? (Object.freeze({ status: "already_admitted", generation: g }) as AdmissionResult)
			: refused("bound");
	}
	// A pair without a binding has never been admitted, retired or reconciled.
	for (const relation of [rec.history, rec.tenure_claim, rec.job])
		await absent(s, `SELECT 1 FROM ${relation} WHERE ${pair}`, [t, id]);
	const op = `admit_${digest("first-admission-op", [t, id, m, u])}`;
	const proof = digest("first-admission", [c.deploymentId, seal.epoch, t, id, m, u]);
	const claim = u === null ? [] : [id, digest("account-claim", [u]), u];
	if (!head) {
		// A brand-new account: no claim, history, job or binding for the subject anywhere.
		for (const relation of [rec.account_claim, rec.history, rec.job])
			await absent(s, `SELECT 1 FROM ${relation} WHERE subject_id=?`, [id]);
		await absent(
			s,
			`SELECT 1 FROM ${c.ledger.bindings.sql} WHERE deployment_id=? AND subject_type='user' AND subject_id=?`,
			[c.deploymentId, id],
		);
		one(
			await q(
				`INSERT INTO ${rec.account_head} VALUES (?,NULLIF(?,''),NULL,'active',0) ON CONFLICT DO NOTHING RETURNING 1`,
				[id, u ?? ""],
			),
			"conflict",
		);
		if (u !== null)
			one(await q(`INSERT INTO ${rec.account_claim} VALUES (?,?,?,?) RETURNING 1`, [...claim, op]));
	} else {
		decimal(head.n, true);
		// A frozen head admits only its proposed account, so a pending replacement can still
		// publish: every source membership of the subject then has a binding on the proposal.
		requireFact(head.state === "frozen" ? head.proposed_u === u : head.current_u === u, "conflict");
		if (u !== null)
			one(
				await q(
					`SELECT 1 FROM ${rec.account_claim} WHERE subject_id=? AND account_digest=? AND account=?`,
					claim,
				),
			);
	}
	const generation = String(FIRST_ADMISSION_GENERATION);
	const inserted = one(
		await q(
			`INSERT INTO ${c.ledger.bindings.sql} (deployment_id,tenant_id,subject_type,subject_id,mode,generation,state,membership_incarnation,user_incarnation)
 VALUES (?,?,'user',?,?,CAST(? AS bigint),'active',NULLIF(?,''),NULLIF(?,'')) RETURNING CAST(generation AS text) AS g`,
			[c.deploymentId, t, id, c.source.mode, generation, m ?? "", u ?? ""],
		),
	);
	requireFact(inserted.g === generation);
	one(
		await q(
			`INSERT INTO ${rec.history} VALUES (?,?,CAST(? AS bigint),'admit',NULLIF(?,''),NULLIF(?,''),?,?,'source',1,${s.now}) RETURNING 1`,
			[t, id, generation, m ?? "", u ?? "", op, proof],
		),
	);
	if (m !== null)
		one(
			await q(`INSERT INTO ${rec.tenure_claim} VALUES (?,?,?,?,CAST(? AS bigint),?) RETURNING 1`, [
				t,
				id,
				digest("tenure-claim", [m]),
				m,
				generation,
				op,
			]),
		);
	const next = one(
		await q(
			`UPDATE ${rec.tenant_counter} SET revision=revision+1 WHERE tenant_id=? AND revision=? RETURNING CAST(revision AS text) AS n`,
			[t, String(revision)],
		),
	);
	requireFact(next.n === String(revision + 1n));
	one(
		await q(
			`SELECT 1 FROM ${c.ledger.bindings.sql} b
 JOIN ${rec.history} h ON h.tenant_id=b.tenant_id AND h.subject_id=b.subject_id AND h.generation=b.generation
 JOIN ${rec.tenant_counter} k ON k.tenant_id=b.tenant_id
 WHERE b.deployment_id=? AND b.tenant_id=? AND b.subject_type='user' AND b.subject_id=? AND b.mode=? AND b.generation=? AND b.state='active'
 AND COALESCE(b.membership_incarnation,'')=? AND COALESCE(b.user_incarnation,'')=?
 AND COALESCE(h.tenure,'')=? AND COALESCE(h.account,'')=? AND h.phase='admit' AND h.operation_id=? AND h.proof=? AND k.revision=?`,
			[
				c.deploymentId,
				t,
				id,
				c.source.mode,
				generation,
				m ?? "",
				u ?? "",
				m ?? "",
				u ?? "",
				op,
				proof,
				String(revision + 1n),
			],
		),
	);
	return Object.freeze({ status: "admitted", generation: FIRST_ADMISSION_GENERATION });
}
