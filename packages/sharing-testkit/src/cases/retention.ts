import type {
	PruneSettledRecordsInput,
	SettledRecordPruner,
	SharingAdapter,
} from "@rolebook/sharing";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	owner,
	pendingInvitations,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Pruning settled records, for adapters that offer `pruneSettledRecords`. */

const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const PRUNE_CASE = "prunes settled idempotency records and invitations without changing access";
let warnedSkipped = false;

function pruning(adapter: SharingAdapter): (SharingAdapter & SettledRecordPruner) | undefined {
	const candidate = adapter as Partial<SettledRecordPruner>;
	return typeof candidate.pruneSettledRecords === "function"
		? (adapter as SharingAdapter & SettledRecordPruner)
		: undefined;
}

/** `pruneSettledRecords` is optional; say once that the case did not run rather than pass silently. */
function warnSkippedOnce(): void {
	if (warnedSkipped) return;
	warnedSkipped = true;
	console.warn(
		`sharing adapter contract "${PRUNE_CASE}": the adapter offers no pruneSettledRecords, so the case did not run`,
	);
}

async function rejectsWithCode(
	operation: () => Promise<unknown>,
	code: string,
	message: string,
): Promise<void> {
	let caught: unknown;
	try {
		await operation();
	} catch (error) {
		caught = error;
	}
	truthy(caught instanceof RangeError, `${message}: expected a RangeError`);
	equal("code" in caught ? caught.code : undefined, code, message);
}

/**
 * What pruning promises not to touch: the sharing revision, the access snapshot, and every audit
 * event of the resource, as JSON so a reordered, edited, added, or removed event fails the check.
 */
async function sharingState(adapter: SharingAdapter): Promise<string> {
	const access = await adapter.readAccess({
		tenantId: tenantA,
		resourceId: project.id,
		requiredEligibleSubjects: [],
	});
	truthy(access, "the resource must stay readable");
	const events: unknown[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 10; page += 1) {
		const listed = await adapter.listAuditEvents({
			tenantId: tenantA,
			resourceId: project.id,
			limit: 100,
			...(cursor === undefined ? {} : { cursor }),
		});
		truthy(listed, "the audit history must stay listable");
		events.push(...listed.events);
		if (listed.exhausted) break;
		cursor = listed.nextCursor;
	}
	return JSON.stringify({
		sharingRevision: access.sharingRevision,
		ownership: access.ownership,
		// Complete records, expiry included, in a stable order.
		memberships: [...access.memberships]
			.map((membership) => ({
				subject: membership.subject,
				role: membership.role,
				createdAt: membership.createdAt.toISOString(),
				createdBy: membership.createdBy,
				expiresAt: membership.expiresAt?.toISOString() ?? null,
			}))
			.sort((left, right) =>
				`${left.subject.type}:${left.subject.id}`.localeCompare(
					`${right.subject.type}:${right.subject.id}`,
				),
			),
		events,
	});
}

/**
 * Pruning removes idempotency records older than their retention and invitations consumed,
 * revoked, or expired before theirs, oldest first in batches of at most `limit`. It keeps every
 * record inside its retention, never touches a pending invitation or another tenant, refuses an
 * invalid request before deleting anything, and changes no access. A late retry of a pruned
 * command runs as a new command.
 */
export const prunesSettledRecords: ContractCaseDefinition = {
	name: PRUNE_CASE,
	async run(factory) {
		const test = await fixture(factory);
		const adapter = pruning(test.adapter);
		if (!adapter) {
			warnSkippedOnce();
			return;
		}
		await test.seed();
		const start = test.now().getTime();
		const asOwner = tenant(test.sharing, owner);
		const grant = {
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "retention-grant",
		} as const;
		equal((await asOwner.execute(grant)).code, "APPLIED", "the grant must apply");
		const issue = async (key: string, expiresAt: number) => {
			const issued = await asOwner.execute({
				kind: "issueInvitation",
				resource: project,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: new Date(expiresAt),
				idempotencyKey: key,
			});
			truthy(issued.ok && issued.invitation, `the owner must issue ${key}`);
			return issued.invitation;
		};
		const revoke = async (invitationId: string, key: string) =>
			equal(
				(
					await asOwner.execute({
						kind: "revokeInvitation",
						resource: project,
						invitationId,
						idempotencyKey: key,
					})
				).code,
				"APPLIED",
				`the owner must revoke for ${key}`,
			);
		// Settled long before the prune: consumed, revoked, and lapsed without an answer.
		const accepted = await issue("retention-issue-accepted", start + 2 * HOUR);
		const revoked = await issue("retention-issue-revoked", start + 2 * HOUR);
		const lapsed = await issue("retention-issue-lapsed", start + 2 * HOUR);
		// Kept: still pending, and expired only inside the retention.
		const pending = await issue("retention-issue-pending", start + 30 * DAY);
		const recentlyLapsed = await issue("retention-issue-recently-lapsed", start + 3 * DAY - HOUR);
		const accept = {
			kind: "acceptInvitation",
			resource: project,
			token: accepted.token,
			idempotencyKey: "retention-accept",
		} as const;
		equal(
			(await tenant(test.sharing, invitee).execute(accept)).code,
			"APPLIED",
			"the invitee must accept",
		);
		await revoke(revoked.id, "retention-revoke");
		equal(
			(await asOwner.execute(grant)).code,
			"ALREADY_APPLIED",
			"a retry inside the retention must replay",
		);

		// Three days on, three more commands land inside the one-day retention.
		test.setNow(new Date(start + 3 * DAY));
		const now = test.now().getTime();
		const freshGrant = {
			kind: "grantRole",
			resource: project,
			subject: editor,
			role: "editor",
			idempotencyKey: "retention-fresh-grant",
		} as const;
		equal((await asOwner.execute(freshGrant)).code, "APPLIED", "the fresh grant must apply");
		const recentlyRevoked = await issue("retention-issue-fresh", now + 2 * HOUR);
		await revoke(recentlyRevoked.id, "retention-revoke-fresh");

		const request = {
			scope: { tenantId: tenantA },
			kinds: ["idempotency", "invitations"],
			idempotencyRetentionMs: DAY,
			invitationRetentionMs: DAY,
			limit: 2,
		} as const;
		for (const tooShort of [
			{ ...request, idempotencyRetentionMs: HOUR },
			{ ...request, invitationRetentionMs: HOUR },
		]) {
			await rejectsWithCode(
				() => adapter.pruneSettledRecords(tooShort),
				"RETENTION_TOO_SHORT",
				"a retention under the one-day floor must be refused",
			);
		}
		// Inputs the type forbids, as untyped callers can still send them: each adapter must refuse
		// them before deleting anything (the exact totals below prove nothing was deleted).
		for (const [input, message] of [
			[
				{ scope: { tenantId: tenantA }, limit: 2, idempotencyRetentionMS: DAY },
				"a misspelled option must be refused, never read as omitted",
			],
			[
				{ scope: { tenantId: tenantA }, limit: 2, idempotencyRetentionMs: DAY },
				"a retention without kinds must be refused",
			],
		] as const) {
			await rejectsWithCode(
				() => adapter.pruneSettledRecords(input as unknown as PruneSettledRecordsInput),
				"INVALID_INPUT",
				message,
			);
		}
		// Pruning runs no authorization, writes no audit event, and bumps no sharing revision.
		const beforePruning = await sharingState(adapter);
		const elsewhere = await adapter.pruneSettledRecords({
			...request,
			scope: { tenantId: tenantB },
		});
		equal(elsewhere.deleted.idempotency, 0, "another tenant's prune must delete no idempotency");
		equal(elsewhere.deleted.invitations, 0, "another tenant's prune must delete no invitation");
		equal(elsewhere.exhausted, true, "another tenant's prune must be exhausted");

		// With no options, both kinds are pruned at their 30-day defaults: nothing here is that old.
		const defaults = await adapter.pruneSettledRecords({ scope: { tenantId: tenantA }, limit: 2 });
		equal(defaults.deleted.idempotency, 0, "the default call must keep 3-day-old records");
		equal(defaults.deleted.invitations, 0, "the default call must keep 3-day-old invitations");
		equal(
			defaults.cutoffs.idempotency?.getTime(),
			now - 30 * DAY,
			"the default idempotency cutoff",
		);
		equal(defaults.cutoffs.invitations?.getTime(), now - 30 * DAY, "the default invitation cutoff");

		// An invitations-only prune leaves every idempotency record in place.
		const invitationsOnly = await adapter.pruneSettledRecords({
			scope: { tenantId: tenantA },
			kinds: ["invitations"],
			invitationRetentionMs: DAY,
			limit: 2,
		});
		equal(
			invitationsOnly.deleted.invitations,
			2,
			"the invitations-only batch must stop at the limit",
		);
		equal(
			invitationsOnly.deleted.idempotency,
			0,
			"an invitations-only prune must keep idempotency",
		);
		equal(
			invitationsOnly.cutoffs.idempotency,
			undefined,
			"an invitations-only prune reports no idempotency cutoff",
		);
		equal(
			(
				await adapter.readMutationIdempotency({
					tenantId: tenantA,
					resourceId: project.id,
					idempotencyKey: grant.idempotencyKey,
					idempotencyFingerprint: "not-the-fingerprint",
				})
			).status,
			"conflict",
			"an invitations-only prune must keep an old idempotency record",
		);

		const first = await adapter.pruneSettledRecords(request);
		equal(first.deleted.idempotency, 2, "the first idempotency batch must stop at the limit");
		// Its exact count is checked with the totals, after the survivors.
		truthy(
			first.deleted.invitations <= request.limit,
			"an invitation batch must not exceed the limit",
		);
		equal(first.exhausted, false, "a full batch must not claim exhaustion");
		equal(first.cutoffs.idempotency?.getTime(), now - DAY, "the idempotency cutoff");
		equal(first.cutoffs.invitations?.getTime(), now - DAY, "the invitation cutoff");
		let idempotency = first.deleted.idempotency;
		let invitations = invitationsOnly.deleted.invitations + first.deleted.invitations;
		for (let round = 0; round < 10; round += 1) {
			const next = await adapter.pruneSettledRecords(request);
			idempotency += next.deleted.idempotency;
			invitations += next.deleted.invitations;
			if (next.exhausted) break;
		}

		equal(
			await sharingState(adapter),
			beforePruning,
			"pruning must leave the sharing revision, access, and audit history unchanged",
		);

		// What must survive, checked before the totals so a wrong predicate names itself.
		const listed = (
			await pendingInvitations(adapter, { tenantId: tenantA, resourceId: project.id })
		)
			.map((invitation) => invitation.id)
			.sort();
		equal(
			JSON.stringify(listed),
			JSON.stringify([pending.id, recentlyLapsed.id].sort()),
			"the pending invitation must survive, and so must one that expired inside the retention",
		);
		const read = (invitationId: string) =>
			adapter.readInvitation({ tenantId: tenantA, resourceId: project.id, invitationId });
		truthy(
			await read(recentlyRevoked.id),
			"an invitation revoked inside the retention must survive",
		);
		const recorded = async (idempotencyKey: string) =>
			(
				await adapter.readMutationIdempotency({
					tenantId: tenantA,
					resourceId: project.id,
					idempotencyKey,
					idempotencyFingerprint: "not-the-fingerprint",
				})
			).status;
		for (const key of [
			freshGrant.idempotencyKey,
			"retention-issue-fresh",
			"retention-revoke-fresh",
		]) {
			equal(
				await recorded(key),
				"conflict",
				`the record of ${key} inside the retention must survive`,
			);
		}
		for (const gone of [accepted.id, revoked.id, lapsed.id]) {
			equal(await read(gone), undefined, `invitation ${gone} must be gone`);
		}
		equal(await recorded(grant.idempotencyKey), "missing", "the grant's record must be gone");
		// Eight commands ran three days ago: the grant, five issues, the acceptance, the revocation.
		equal(idempotency, 8, "exactly the old idempotency records must be pruned");
		equal(invitations, 3, "exactly the consumed, revoked, and lapsed invitations must be pruned");

		equal(
			(await asOwner.execute(grant)).code,
			"MEMBER_ALREADY_EXISTS",
			"a late retry of a pruned grant runs as a new command",
		);
		equal(
			(await tenant(test.sharing, invitee).execute(accept)).code,
			"INVITATION_UNAVAILABLE",
			"a late retry of a pruned acceptance finds no invitation",
		);
		for (const subject of [viewer, invitee, editor]) {
			equal(
				(await tenant(test.sharing, subject).authorize({ resource: project, action: "read" }))
					.allowed,
				true,
				`${subject.id} must keep access`,
			);
		}

		// A month later, the default call removes what the one-day prune kept: the three recent
		// records, the recently revoked invitation, and the one that lapsed inside the retention.
		// It runs over every tenant, so the all-tenants scope must delete exactly what the tenant
		// scope would (tenant B holds nothing prunable, as its prune above showed).
		test.setNow(new Date(start + 34 * DAY));
		// Issued now and expiring next week: truly pending, so the default call must keep it.
		const trulyPending = await issue("retention-issue-month-later", start + 41 * DAY);
		const beforeDefaults = await sharingState(adapter);
		const later = await adapter.pruneSettledRecords({ scope: { allTenants: true }, limit: 100 });
		equal(
			await sharingState(adapter),
			beforeDefaults,
			"the default call must leave the sharing revision, access, and audit history unchanged",
		);
		equal(
			later.deleted.idempotency,
			3,
			"the default all-tenants call must prune records past 30 days",
		);
		equal(
			later.deleted.invitations,
			2,
			"the default all-tenants call must prune invitations past 30 days",
		);
		equal(later.exhausted, true, "the default all-tenants call must drain in one batch of 100");
		const stillListed = (
			await pendingInvitations(adapter, { tenantId: tenantA, resourceId: project.id })
		)
			.map((invitation) => invitation.id)
			.sort();
		equal(
			JSON.stringify(stillListed),
			JSON.stringify([pending.id, trulyPending.id].sort()),
			"the default call must keep a pending invitation and one that expired inside the retention",
		);
	},
};
