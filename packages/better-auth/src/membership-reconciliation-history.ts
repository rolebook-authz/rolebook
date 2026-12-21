import type { Row } from "./membership-evidence.js";
import { operationTable } from "./membership-lifecycle-schema.js";
import { fingerprint, type Mandate, type Phase } from "./membership-reconciliation-intent.js";
import {
	bytes,
	decimal,
	digest,
	max,
	one,
	opaque,
	requireFact,
	type Session,
} from "./membership-reconciliation-layout.js";
import { evidence } from "./membership-reconciliation-plan.js";
import { quote } from "./tables.js";

const key = "tenant_id=? AND subject_id=?";
const bindingKey = `deployment_id=? AND subject_type='user' AND ${key}`;

const incarnations = ["membership_incarnation", "user_incarnation"];

function claim(value: unknown) {
	requireFact(value === null || (typeof value === "string" && value.length > 0));
	return value;
}
type Pair = { m: string | null; u: string | null };
interface Subject extends Pair {
	readonly id: string;
	readonly g: bigint;
	readonly state: unknown;
	readonly head: Row;
	readonly live: Pair | undefined;
}

export async function participants(
	s: Session,
	m: Pick<Mandate, "tenantId" | "subjectId" | "actor" | "actorGeneration" | "expectedGeneration"> &
		Partial<Pick<Mandate, "intent">> & { oldM: string | null; oldU: string | null },
	write: boolean,
	suspensionOnly = false,
	mode: "normal" | "departure" | { readonly retiredReplay: unknown } | "checkClearer" = "normal",
) {
	const { q, rec, c } = s;
	const { tenantId: t, subjectId: id, actor } = m;
	const ids = suspensionOnly ? [id] : [id, actor].sort(bytes);
	requireFact(actor !== id, "authorization_required");
	const counter = one(
		await q(
			`SELECT CAST(revision AS text) AS n FROM ${rec.tenant_counter} r WHERE tenant_id=?${write ? s.update : s.share}`,
			[t],
		),
	);
	const revision = decimal(counter.n, true);
	if (write) requireFact(revision < max, "exhausted");
	const heads = new Map<string, Row>();
	const headFields = s.textColumns(["state"], ["current_u", "proposed_u"]);
	for (const user of ids) {
		const head = one(
			await headFields.query(
				`SELECT ${headFields.sql},CAST(revision AS text) AS n FROM ${rec.account_head} r WHERE subject_id=?${write && user === id ? s.update : s.share}`,
				[user],
			),
		);
		decimal(head.n, true);
		heads.set(user, head);
	}
	const { membership, user } = c.source.relations;
	if (membership)
		for (const uid of ids)
			requireFact(
				(
					await q(
						`SELECT 1 FROM ${membership.table} r WHERE ${quote(membership.tenant)}=? AND ${quote(membership.subject)}=? LIMIT 2${s.share}`,
						[t, uid],
					)
				).length <= 1,
			);
	for (const uid of ids)
		requireFact(
			(await q(`SELECT 1 FROM ${user.table} r WHERE ${quote(user.id)}=? LIMIT 2${s.share}`, [uid]))
				.length <= 1,
		);
	// Read both sides separately under the locks above. A missing user must
	// never conceal a different membership tenure (or vice versa).
	let departureKey: string | undefined;
	const replay = typeof mode === "object";
	if (mode === "departure" || replay) {
		let endedM: string | null = null,
			endedU: string | null = null;
		const config = c.source.configuration;
		if (membership && config.membership) {
			const tenure = s.textColumns(["tenure"], [], { tenure: quote(config.membership.tenure) });
			const rows = await tenure.query(
				`SELECT ${tenure.sql} FROM ${membership.table} WHERE ${quote(membership.tenant)}=? AND ${quote(membership.subject)}=? LIMIT 2`,
				[t, id],
			);
			if (rows.length) {
				endedM = claim(one(rows).tenure);
				requireFact(endedM !== null, "conflict");
			}
		}
		const mNeedsJob = endedM !== null && endedM !== m.oldM;
		if (config.user.incarnation) {
			const account = s.textColumns(["account"], [], { account: quote(config.user.incarnation) });
			const rows = await account.query(
				`SELECT ${account.sql} FROM ${user.table} WHERE ${quote(user.id)}=? LIMIT 2`,
				[id],
			);
			if (rows.length) {
				endedU = claim(one(rows).account);
				requireFact(endedU !== null, "conflict");
			}
		}
		const head = heads.get(id);
		const accountAllowed =
			endedU === null ||
			endedU === m.oldU ||
			(head?.state === "frozen" && head.proposed_u === endedU) ||
			(replay &&
				head?.state === "active" &&
				(head.current_u === endedU ||
					(
						await q(
							`SELECT 1 FROM ${rec.account_claim} WHERE subject_id=? AND account_digest=? AND account=?`,
							[id, digest("account-claim", [endedU]), endedU],
						)
					).length === 1));
		const uNeedsJob = !accountAllowed;
		if (mNeedsJob || uNeedsJob) {
			// When both identities need evidence, they must come from the same successor.
			const matches = await q(
				`SELECT 1 FROM ${rec.job} WHERE ${key} AND old_generation=? AND COALESCE(old_m,'')=? AND COALESCE(old_u,'')=? AND state IN ('pending','superseded')${mNeedsJob ? " AND next_m=?" : ""}${uNeedsJob ? " AND next_u=?" : ""} LIMIT 1`,
				[
					t,
					id,
					String(m.expectedGeneration),
					m.oldM ?? "",
					m.oldU ?? "",
					...(mNeedsJob && endedM !== null ? [endedM] : []),
					...(uNeedsJob && endedU !== null ? [endedU] : []),
				],
			);
			requireFact(matches.length === 1, "conflict");
		}
		// Ineligible sources have no live tuple. Bind their raw identities (including
		// absence) to the immutable reservation so a replay cannot select a different
		// historical account after the freeze has been settled.
		departureKey = digest("retirement-source", [
			t,
			id,
			actor,
			String(m.actorGeneration),
			endedM,
			endedU,
		]);
		if (replay) requireFact(mode.retiredReplay === departureKey, "conflict");
	}
	let actorValid = false;
	const subjects = new Map<string, Subject>();
	const binding = s.textColumns(
		["mode", "subject_id", "tenant_id", "deployment_id", "subject_type", "state"],
		incarnations,
	);
	for (const uid of ids) {
		const b = one(
			await binding.query(
				`SELECT ${binding.sql},CAST(generation AS text) AS g FROM ${c.ledger.bindings.sql} r WHERE ${bindingKey} LIMIT 2${write && uid === id ? s.update : s.share}`,
				[c.deploymentId, t, uid],
			),
		);
		requireFact(
			b.mode === c.source.mode &&
				b.subject_id === uid &&
				b.tenant_id === t &&
				b.deployment_id === c.deploymentId &&
				b.subject_type === "user",
		);
		const head = heads.get(uid) as Row;
		const subject = {
			id: uid,
			g: decimal(b.g),
			state: b.state,
			m: claim(b.membership_incarnation),
			u: claim(b.user_incarnation),
			live: await evidence(
				s,
				t,
				uid,
				uid === id && m.intent === "remove" && mode !== "departure"
					? { m: m.oldM, u: m.oldU }
					: undefined,
			),
			head,
		};
		if (uid === id && (mode === "departure" || replay)) requireFact(!subject.live, "conflict");
		if (uid === actor) {
			actorValid =
				subject.g === m.actorGeneration &&
				subject.state === "active" &&
				head.state === "active" &&
				head.current_u === subject.u &&
				!!subject.live &&
				subject.live.m === subject.m &&
				subject.live.u === subject.u;
			requireFact(actorValid || mode === "checkClearer", "authorization_required");
		}
		subjects.set(uid, subject);
	}
	// History and claims are append-only under immutable triggers. Read without row locks.
	// Their only new keys are reserved in history → tenure → account order below.
	const admission = s.textColumns([], ["tenure", "account"]);
	for (const v of subjects.values()) {
		const history = one(
			await admission.query(
				`SELECT ${admission.sql},CAST(generation AS text) AS g FROM ${rec.history} r WHERE ${key} AND phase='admit' ORDER BY r.generation DESC LIMIT 1`,
				[t, v.id],
			),
		);
		requireFact(history.g === String(v.g) && history.tenure === v.m && history.account === v.u);
	}
	for (const v of subjects.values())
		if (v.m !== null) {
			const row = one(
				await q(
					`SELECT CAST(generation AS text) AS g FROM ${rec.tenure_claim} r WHERE ${key} AND tenure_digest=? AND tenure=?`,
					[t, v.id, digest("tenure-claim", [v.m]), v.m],
				),
			);
			requireFact(row.g === String(v.g));
		}
	for (const v of subjects.values())
		if (v.u !== null)
			one(
				await q(
					`SELECT 1 FROM ${rec.account_claim} r WHERE subject_id=? AND account_digest=? AND account=?`,
					[v.id, digest("account-claim", [v.u]), v.u],
				),
			);
	return { target: subjects.get(id) as Subject, revision, actorValid, departureKey };
}

export async function inspectJob(
	s: Session,
	m: Mandate,
	phase: Phase,
	readmission: string | false = false,
) {
	const {
		target: v,
		revision,
		departureKey,
	} = await participants(
		s,
		m,
		phase !== "step",
		false,
		readmission && m.intent === "remove" ? "departure" : "normal",
	);
	const { q, rec } = s;
	const { tenantId: t, subjectId: id, operationId: op, expectedGeneration: g, intent } = m;
	if (departureKey)
		one(
			await q(
				`SELECT 1 FROM ${operationTable(s.pg)} WHERE ${key} AND job_id=? AND fingerprint=? AND approval_key=?`,
				[t, id, op, m.proof, departureKey],
			),
			"conflict",
		);
	// Check the immutable successor keys. The target binding
	// and account head exclude any second writer until this attempt ends.
	const proposal = intent === "remove" ? undefined : v.live;
	if (intent !== "remove") {
		requireFact(proposal, "conflict");
		requireFact(proposal.m === m.nextM && proposal.u === m.nextU, "conflict");
	}
	// Start and finish hold exclusive B. This is a nonlocking probe, followed
	// by a unique insert or direct write lock on the job at its final rank.
	const jobFields = s.textColumns(
		["operation_id", "fingerprint", "subject_id", "proof", "origin", "intent", "state"],
		["old_m", "old_u", "next_m", "next_u"],
	);
	const stored = await jobFields.query(
		`SELECT ${jobFields.sql},CAST(old_generation AS text) AS g,CAST(revision AS text) AS rev FROM ${rec.job} r WHERE tenant_id=? AND operation_id=? LIMIT 2${phase === "step" ? s.share : ""}`,
		[t, op],
	);
	const job = stored[0];
	// Reauthorization changes the publication proof, never the original claim.
	// A receipt outside the lifecycle scope cannot finish or redirect its job.
	requireFact(readmission || !m.proof.startsWith("readmit."), "conflict");
	const proposalProof = readmission || m.proof;
	const proposalFingerprint = fingerprint({ ...m, proof: proposalProof });
	requireFact(job?.state !== "superseded", "conflict");
	const origin = intent === "rejoin" ? "retired" : "active";
	let prior: string | undefined;
	let retainTenure = false;
	for (const user of [id, m.actor]) {
		const pending = await jobFields.query(
			`SELECT ${jobFields.sql},CAST(old_generation AS text) AS g,CAST(revision AS text) AS rev
 FROM ${rec.job} WHERE ${key} AND state='pending' LIMIT 2`,
			[t, user],
		);
		if (user === id && job?.state === "pending") requireFact(one(pending).operation_id === op);
		else if (user === id && !job && phase === "start" && v.state === "reconciling") {
			const previous = one(pending, "conflict");
			opaque(previous.operation_id);
			requireFact(
				(readmission || !String(previous.proof).startsWith("readmit.")) &&
					previous.g === String(g) &&
					previous.rev === "1" &&
					previous.operation_id !== op &&
					previous.old_m === v.m &&
					previous.old_u === v.u &&
					previous.origin === origin &&
					((readmission && !String(previous.proof).startsWith("readmit.")) ||
						previous.intent !== intent ||
						previous.next_m !== m.nextM ||
						previous.next_u !== m.nextU),
				"conflict",
			);
			prior = previous.operation_id;
			retainTenure = !!readmission && !!m.nextM && previous.next_m === m.nextM;
		} else requireFact(pending.length === 0, "conflict");
	}
	if (job) {
		requireFact(
			stored.length === 1 &&
				job.fingerprint === proposalFingerprint &&
				job.subject_id === id &&
				job.g === String(g) &&
				job.old_m === m.oldM &&
				job.old_u === m.oldU &&
				job.next_m === m.nextM &&
				job.next_u === m.nextU &&
				job.intent === intent &&
				job.proof === proposalProof,
			"conflict",
		);
		if (job.state !== "pending") {
			requireFact(
				job.rev === "2" &&
					((job.state === "retired" && v.state === "retired" && v.g === g) ||
						(job.state === "rebound" &&
							v.state === "active" &&
							v.g === g + 1n &&
							v.m === job.next_m &&
							v.u === job.next_u)),
				"conflict",
			);
			return { done: true } as const;
		}
		requireFact(v.state === "reconciling" && job.rev === "1");
	} else
		requireFact(
			phase === "start" &&
				(prior ||
					v.state === origin ||
					(readmission && v.state === "suspended" && intent !== "rejoin")),
			"conflict",
		);
	if (intent === "rejoin") {
		one(
			await q(
				`SELECT 1 FROM ${rec.job} WHERE ${key} AND old_generation=? AND intent='remove' AND state='retired' AND revision=2`,
				[t, id, String(g)],
			),
		);
		one(
			await q(`SELECT 1 FROM ${rec.history} WHERE ${key} AND generation=? AND phase='retire'`, [
				t,
				id,
				String(g),
			]),
		);
	}
	requireFact(v.g === g && v.m === m.oldM && v.u === m.oldU, "conflict");
	// Either a reused value or a colliding digest rules out a fresh claim.
	if (!job && proposal) {
		if (proposal.m && !retainTenure)
			requireFact(
				!(
					await q(
						`SELECT 1 FROM ${rec.tenure_claim} WHERE ${key} AND (tenure_digest=? OR tenure=?)`,
						[t, id, digest("tenure-claim", [proposal.m]), proposal.m],
					)
				).length,
				"conflict",
			);
		if (
			proposal.u &&
			proposal.u !== v.head.current_u &&
			(v.head.state === "active" || proposal.u !== v.head.proposed_u)
		)
			requireFact(
				!(
					await q(
						`SELECT 1 FROM ${rec.account_claim} WHERE subject_id=? AND (account_digest=? OR account=?)`,
						[id, digest("account-claim", [proposal.u]), proposal.u],
					)
				).length,
				"conflict",
			);
	}
	const next = { m: m.nextM, u: m.nextU };
	if (intent !== "remove") {
		requireFact(g < max, "exhausted");
		requireFact(
			s.c.source.mode === "single"
				? next.u !== null && next.u !== v.u
				: next.m !== null && next.m !== v.m,
			"conflict",
		);
	} else if (v.live) requireFact(v.live.m === v.m && v.live.u === v.u, "conflict");
	const replacing = intent !== "remove" && next.u !== v.head.current_u;
	// Only a freshly authorized lifecycle job may redirect a freeze. Retain
	// every abandoned account claim, including across sibling tenants.
	const redirect =
		!!readmission && !job && v.head.state === "frozen" && replacing && v.head.proposed_u !== next.u;
	if (redirect) {
		const previous = claim(v.head.proposed_u);
		requireFact(
			previous &&
				!(
					await q(
						`SELECT 1 FROM ${rec.job} WHERE subject_id=? AND tenant_id<>? AND state='pending' AND next_u=? LIMIT 1`,
						[id, t, previous],
					)
				).length &&
				!(
					await q(
						`SELECT 1 FROM ${s.c.ledger.bindings.sql} WHERE deployment_id=? AND subject_type='user' AND subject_id=? AND tenant_id<>? AND user_incarnation=? LIMIT 1`,
						[s.c.deploymentId, id, t, previous],
					)
				).length,
			"conflict",
		);
	}
	const frozen =
		v.head.state === "frozen" && replacing && (v.head.proposed_u === next.u || redirect);
	requireFact(
		intent === "rejoin"
			? v.head.state === "active" || ((job || prior || readmission) && frozen)
			: (v.head.current_u === v.u ||
					(readmission &&
						v.head.state === "frozen" &&
						((v.head.proposed_u === v.u && (frozen || intent === "remove")) ||
							(intent === "remove" && Boolean(job || prior)))) ||
					(readmission && frozen && job && v.head.current_u !== v.u)) &&
					(v.head.state === "active" ||
						frozen ||
						(v.head.state === "frozen" && intent === "remove")),
		"conflict",
	);
	if (replacing) requireFact(m.sessionsInvalidated && next.u !== null, "invalid_authority");
	// Freezing would strand another tenant's pending admission on the current account.
	if (!job && replacing && v.head.state === "active") {
		const pending = await q(
			`SELECT 1 FROM ${rec.job} WHERE subject_id=? AND state='pending' AND intent<>'remove'
 ${prior ? "AND NOT (tenant_id=? AND operation_id=?)" : ""} LIMIT 1`,
			prior ? [id, t, prior] : [id],
		);
		requireFact(!pending.length, "conflict");
	}
	if (job || retainTenure) {
		if (job)
			requireFact(
				job.next_m === next.m && job.next_u === next.u && (!replacing || v.head.state === "frozen"),
				"conflict",
			);
		if (next.m)
			one(
				await q(
					`SELECT 1 FROM ${rec.tenure_claim} r WHERE ${key} AND tenure_digest=? AND tenure=? AND generation=? AND (operation_id=? OR
 (EXISTS (SELECT 1 FROM ${rec.job} j WHERE j.tenant_id=? AND j.subject_id=? AND j.operation_id=r.operation_id AND j.next_m=r.tenure AND j.old_generation=? AND j.state='superseded') AND ?='yes'))`,
					[
						t,
						id,
						digest("tenure-claim", [next.m]),
						next.m,
						String(g + 1n),
						prior ?? op,
						t,
						id,
						String(g),
						readmission ? "yes" : "no",
					],
				),
			);
		if (job && replacing)
			one(
				await q(
					`SELECT 1 FROM ${rec.account_claim} WHERE subject_id=? AND account_digest=? AND account=?`,
					[id, digest("account-claim", [String(next.u)]), String(next.u)],
				),
			);
	}
	return {
		done: false,
		v,
		revision,
		next,
		replacing,
		origin,
		prior,
		retainTenure,
		redirect,
		proposalFingerprint,
		pending: !!job,
	} as const;
}
type Pending = Extract<Awaited<ReturnType<typeof inspectJob>>, { done: false }>;

async function transition(s: Session, m: Mandate, p: Pending, finish: boolean) {
	const { q, c, rec } = s;
	const { v, next, revision } = p;
	const { tenantId: t, subjectId: id, operationId: op, intent, expectedGeneration: g } = m;
	const admit = finish && intent !== "remove";
	const generation = admit ? g + 1n : g;
	const tuple = admit ? next : v;
	const state = finish ? (admit ? "active" : "retired") : "reconciling";
	if (p.prior) {
		// participants locked the exact reconciling tuple. Leave it untouched and
		// recheck it in confirm, keeping both the old proposal and its claims.
		one(
			await q(
				`UPDATE ${rec.job} SET state='superseded',revision=2
 WHERE ${key} AND old_generation=? AND origin=? AND operation_id=? AND state='pending' AND revision=1 RETURNING 1`,
				[t, id, String(g), p.origin, p.prior],
			),
			"conflict",
		);
	} else {
		const old = finish ? "reconciling" : v.state === "suspended" ? "suspended" : p.origin;
		const updated = s.textColumns(["state"], incarnations);
		const row = one(
			await updated.query(
				`UPDATE ${c.ledger.bindings.sql} SET state=?,generation=CAST(? AS bigint),membership_incarnation=NULLIF(?,''),user_incarnation=NULLIF(?,'')
 WHERE ${bindingKey} AND mode=? AND generation=? AND state=? AND COALESCE(membership_incarnation,'')=? AND COALESCE(user_incarnation,'')=?
 RETURNING ${updated.sql},CAST(generation AS text) AS g`,
				[
					state,
					String(generation),
					tuple.m ?? "",
					tuple.u ?? "",
					c.deploymentId,
					t,
					id,
					c.source.mode,
					String(g),
					old,
					v.m ?? "",
					v.u ?? "",
				],
			),
			"conflict",
		);
		requireFact(
			row.state === state &&
				row.g === String(generation) &&
				row.membership_incarnation === tuple.m &&
				row.user_incarnation === tuple.u,
		);
	}
	one(
		await q(
			`INSERT INTO ${rec.history} VALUES (?,?,CAST(? AS bigint),?,NULLIF(?,''),NULLIF(?,''),?,?,?,CAST(? AS bigint),${s.now}) RETURNING 1`,
			[
				t,
				id,
				String(generation),
				admit ? "admit" : finish ? "retire" : intent === "rejoin" ? "rejoin" : "block",
				tuple.m ?? "",
				tuple.u ?? "",
				op,
				m.proof,
				m.actor,
				String(m.actorGeneration),
			],
		),
	);
	const counter = one(
		await q(
			`UPDATE ${rec.tenant_counter} SET revision=revision+1 WHERE tenant_id=? AND revision=? RETURNING CAST(revision AS text) AS n`,
			[t, String(revision)],
		),
	);
	requireFact(counter.n === String(revision + 1n));
}

// Read back the committed shape before handing control to the transaction owner.
// These are nonlocking reads of keys already owned by this attempt.
async function confirm(
	s: Session,
	m: Mandate,
	p: Pending,
	outcome: "pending" | "retired" | "rebound",
) {
	const { tenantId: t, subjectId: id, operationId: op, expectedGeneration: g } = m;
	const pending = outcome === "pending";
	const next = outcome === "rebound";
	const generation = String(next ? g + 1n : g);
	const tuple = next ? p.next : p.v;
	const phase = pending ? (m.intent === "rejoin" ? "rejoin" : "block") : next ? "admit" : "retire";
	one(
		await s.q(
			`SELECT 1 FROM ${s.c.ledger.bindings.sql} b
 JOIN ${s.rec.history} h ON h.tenant_id=b.tenant_id AND h.subject_id=b.subject_id AND h.generation=b.generation
 JOIN ${s.rec.job} j ON j.tenant_id=h.tenant_id AND j.subject_id=h.subject_id AND j.operation_id=h.operation_id
 JOIN ${s.rec.tenant_counter} t ON t.tenant_id=b.tenant_id
 WHERE b.deployment_id=? AND b.tenant_id=? AND b.subject_type='user' AND b.subject_id=? AND b.mode=? AND b.generation=? AND b.state=?
 AND COALESCE(b.membership_incarnation,'')=? AND COALESCE(b.user_incarnation,'')=?
 AND COALESCE(h.tenure,'')=? AND COALESCE(h.account,'')=? AND h.phase=? AND h.actor=? AND h.actor_generation=? AND h.proof=?
 AND j.operation_id=? AND j.old_generation=? AND j.fingerprint=? AND j.state=? AND j.revision=? AND t.revision=?`,
			[
				s.c.deploymentId,
				t,
				id,
				s.c.source.mode,
				generation,
				pending ? "reconciling" : next ? "active" : "retired",
				tuple.m ?? "",
				tuple.u ?? "",
				tuple.m ?? "",
				tuple.u ?? "",
				phase,
				m.actor,
				String(m.actorGeneration),
				m.proof,
				op,
				String(g),
				p.proposalFingerprint,
				outcome,
				pending ? "1" : "2",
				String(p.revision + 1n),
			],
		),
	);
}

export async function block(s: Session, m: Mandate, p: Pending) {
	const { q, rec } = s;
	const { v, next, replacing } = p;
	const { tenantId: t, subjectId: id, operationId: op, intent, expectedGeneration: g } = m;
	if (p.pending) return;
	await transition(s, m, p, false);
	if (next.m && !p.retainTenure)
		one(
			await q(
				`INSERT INTO ${rec.tenure_claim} VALUES (?,?,?,?,CAST(? AS bigint),?) ON CONFLICT DO NOTHING RETURNING 1`,
				[t, id, digest("tenure-claim", [next.m]), next.m, String(g + 1n), op],
			),
			"conflict",
		);
	if (replacing && (v.head.state === "active" || p.redirect)) {
		requireFact(decimal(v.head.n, true) < max - 1n, "exhausted");
		one(
			await q(
				`INSERT INTO ${rec.account_claim} VALUES (?,?,?,?) ON CONFLICT DO NOTHING RETURNING 1`,
				[id, digest("account-claim", [String(next.u)]), String(next.u), op],
			),
			"conflict",
		);
		one(
			await q(
				`UPDATE ${rec.account_head} SET state='frozen',proposed_u=?,revision=revision+1 WHERE subject_id=? AND state=? AND revision=? RETURNING 1`,
				[String(next.u), id, String(v.head.state), String(v.head.n)],
			),
		);
	}
	one(
		await q(
			`INSERT INTO ${rec.job} VALUES (?,?,CAST(? AS bigint),?,?,?,?,NULLIF(?,''),NULLIF(?,''),NULLIF(?,''),NULLIF(?,''),?,?,CAST(? AS bigint),'pending',1,${s.now}) ON CONFLICT DO NOTHING RETURNING 1`,
			[
				t,
				id,
				String(g),
				p.origin,
				op,
				p.proposalFingerprint,
				intent,
				v.m ?? "",
				v.u ?? "",
				next.m ?? "",
				next.u ?? "",
				m.proof,
				m.actor,
				String(m.actorGeneration),
			],
		),
		"conflict",
	);
	await confirm(s, m, p, "pending");
}

export async function publish(s: Session, m: Mandate, p: Pending) {
	const { q, rec } = s;
	const { tenantId: t, subjectId: id, operationId: op, intent, expectedGeneration: g } = m;
	const state = intent === "remove" ? "retired" : "rebound";
	await transition(s, m, p, true);
	one(
		await q(
			`SELECT 1 FROM ${rec.job} r WHERE ${key} AND old_generation=? AND operation_id=? AND fingerprint=? AND state='pending' AND revision=1${s.update}`,
			[t, id, String(g), op, p.proposalFingerprint],
		),
		"conflict",
	);
	one(
		await q(
			`UPDATE ${rec.job} SET state=?,revision=2 WHERE ${key} AND old_generation=? AND operation_id=? AND fingerprint=? AND state='pending' AND revision=1 RETURNING 1`,
			[state, t, id, String(g), op, p.proposalFingerprint],
		),
		"conflict",
	);
	await settleHead(s, id, p.v.head);
	await confirm(s, m, p, state);
	return state;
}

// Caller holds the subject's account head lock until commit.
export async function settleHead(s: Session, id: string, head: Row) {
	const { q, rec, c } = s;
	// Two tenants can start while the head is frozen. Only the last publisher may
	// attempt activation, once all of the subject's pending jobs have terminated.
	if (
		head.state === "frozen" &&
		!(await q(`SELECT 1 FROM ${rec.job} WHERE subject_id=? AND state='pending' LIMIT 1`, [id]))
			.length
	) {
		const proposed = claim(head.proposed_u);
		requireFact(proposed);
		// The account head was frozen in a prior commit. No new B locks here. Every old tenant
		// needs its own authorized job. Until the last one finishes even published rows are inert.
		const bindings = s.textColumns(["tenant_id", "state"], incarnations);
		const rows = await bindings.query(
			`SELECT ${bindings.sql},CAST(generation AS text) AS g FROM ${c.ledger.bindings.sql} WHERE deployment_id=? AND subject_type='user' AND subject_id=? LIMIT 100001`,
			[c.deploymentId, id],
		);
		requireFact(rows.length && rows.length <= 100000);
		// A tenant may suspend its published successor while other tenants
		// finish. Recheck that successor too, but never lift the local hold.
		const admitted = [];
		for (const row of rows) {
			opaque(row.tenant_id);
			if (row.state === "active" || row.state === "suspended") {
				admitted.push(row);
				continue;
			}
			requireFact(row.state === "retired", "conflict");
			one(
				await q(
					`SELECT 1 FROM ${rec.history} h JOIN ${rec.job} j
 ON j.tenant_id=h.tenant_id AND j.subject_id=h.subject_id AND j.old_generation=h.generation AND j.operation_id=h.operation_id
 WHERE h.tenant_id=? AND h.subject_id=? AND h.generation=? AND h.phase='retire'
 AND COALESCE(h.tenure,'')=? AND COALESCE(h.account,'')=?
 AND j.intent='remove' AND j.state='retired' AND j.revision=2 AND (j.proof=h.proof OR (j.proof LIKE 'readmit.%' AND h.proof LIKE 'readmit.%' AND EXISTS (
 SELECT 1 FROM ${rec.history} b WHERE b.tenant_id=j.tenant_id AND b.subject_id=j.subject_id AND b.generation=j.old_generation AND b.phase='block' AND b.operation_id=j.operation_id AND b.proof=j.proof)))`,
					[
						row.tenant_id,
						id,
						String(decimal(row.g)),
						claim(row.membership_incarnation) ?? "",
						claim(row.user_incarnation) ?? "",
					],
				),
			);
			requireFact(!(await evidence(s, row.tenant_id, id)), "conflict");
		}
		const membership = c.source.relations.membership;
		if (membership) {
			const fields = s.textColumns(["tenant"], [], {
				tenant: `CAST(${quote(membership.tenant)} AS text)`,
			});
			const source = await fields.query(
				`SELECT ${fields.sql} FROM ${membership.table} WHERE ${quote(membership.subject)}=? LIMIT 100001`,
				[id],
			);
			const tenants = new Set(rows.map((r) => r.tenant_id));
			// A new membership must wait for separate admission. No tenant is
			// silently added to a replacement when the shared head is frozen.
			requireFact(
				source.length <= 100000 && source.every((r) => tenants.has(r.tenant)),
				"conflict",
			);
		}
		// An empty set releases the freeze without publishing the abandoned
		// account. Its immutable claim still prevents future reuse.
		if (admitted.every((r) => r.user_incarnation === proposed)) {
			// Recheck the whole frozen set in this fresh snapshot. A reversal in a
			// previously processed tenant keeps the account fenced.
			for (const row of admitted) {
				const live = await evidence(s, String(row.tenant_id), id);
				requireFact(
					live && live.u === proposed && live.m === row.membership_incarnation,
					"conflict",
				);
			}
			// A retired binding may have published a successor before the last redirect.
			const current = admitted.length
				? "current_u=proposed_u,"
				: rows.some((r) => r.user_incarnation !== null && r.user_incarnation !== head.current_u)
					? "current_u=NULL,"
					: "";
			one(
				await q(
					`UPDATE ${rec.account_head} SET state='active',${current}proposed_u=NULL,revision=revision+1 WHERE subject_id=? AND state='frozen' AND proposed_u=? AND revision=? AND revision<9223372036854775807 RETURNING 1`,
					[id, proposed, String(head.n)],
				),
			);
		}
	}
}
