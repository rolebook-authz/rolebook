import type {
	SharingCommand,
	SharingCommandPreviewInput,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import type { SharingAdapterContractFixture } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	invitee,
	membershipKeys,
	mutationEvents,
	owner,
	project,
	tenant,
	truthy,
	viewer,
} from "../support.js";

/*
 * Command previews against stored state: every case previews a fresh command on one resource
 * and executes the same command on an identically seeded twin, then requires the same answer.
 */

const HOUR = 60 * 60 * 1_000;
const twin = { type: "project", id: "project_2" } as const;

function later(test: SharingAdapterContractFixture, offset: number): Date {
	return new Date(test.now().getTime() + offset);
}

type Command = SharingCommand<SharingResourceConfigurations>;

/** The same command addressed to `resource`, with its own idempotency key. */
function addressed(
	command: Record<string, unknown>,
	resource: { readonly type: string; readonly id: string },
	key: string,
): Command {
	return { ...command, resource, idempotencyKey: key } as Command;
}

/**
 * Preview `command` on one resource and execute it on its twin (seeded alike by the caller;
 * the module pair by default). The two answers must agree: same refusal code, or success on
 * both, and the preview must leave its resource's revision and audit history untouched.
 */
async function previewMatchesExecution(
	test: SharingAdapterContractFixture,
	command: Record<string, unknown>,
	label: string,
	pair: {
		readonly previewResource: { readonly type: "project"; readonly id: string };
		readonly executeResource: { readonly type: "project"; readonly id: string };
	} = { previewResource: project, executeResource: twin },
) {
	const asOwner = tenant(test.sharing, owner);
	const before = await asOwner.describeAccess({ resource: pair.previewResource });
	truthy(before.ok, `${label}: the preview resource must be describable`);
	const auditsBefore = mutationEvents(await test.readAudits()).length;
	const preview = await asOwner.previewCommand?.(
		addressed(command, pair.previewResource, `preview-${label}`) as SharingCommandPreviewInput,
	);
	truthy(preview, `${label}: previewCommand must be present`);
	const after = await asOwner.describeAccess({ resource: pair.previewResource });
	equal(
		JSON.stringify(after),
		JSON.stringify(before),
		`${label}: a preview must not change the described access or revision`,
	);
	equal(
		mutationEvents(await test.readAudits()).length,
		auditsBefore,
		`${label}: a preview must not record an audit event`,
	);
	const executed = await asOwner.execute(
		addressed(command, pair.executeResource, `execute-${label}`),
	);
	equal(preview.ok, executed.ok, `${label}: preview and execution must agree on success`);
	if (!preview.ok && !executed.ok)
		equal(preview.code, executed.code, `${label}: preview and execution must refuse alike`);
	return { preview, executed };
}

/** Seed both resources with the same memberships. */
async function seedTwins(
	test: SharingAdapterContractFixture,
	memberships: Parameters<SharingAdapterContractFixture["seed"]>[1],
) {
	await test.seed(project.id, memberships);
	await test.seed(twin.id, memberships);
}

export const previewsMemberTransitionsOnStoredState: ContractCaseDefinition = {
	name: "previews member transitions on the stored state, exactly as execution decides them",
	async run(factory) {
		const test = await fixture(factory);
		// Live editor; viewer whose row expires in an hour (expired by the time it is judged).
		await seedTwins(test, [
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer", expiresAt: later(test, HOUR) },
		]);
		test.setNow(later(test, 2 * HOUR));
		// Ordered so an execution on the twin never creates the row a later "missing" case needs
		// absent: the missing-member cases run before the grant that would create invitee's row.
		const cases: readonly (readonly [Record<string, unknown>, string])[] = [
			[{ kind: "grantRole", subject: editor, role: "viewer" }, "grant-live"],
			[{ kind: "changeRole", subject: invitee, role: "viewer" }, "change-missing"],
			[{ kind: "revokeMember", subject: invitee }, "revoke-missing"],
			[{ kind: "grantRole", subject: viewer, role: "editor" }, "grant-expired"],
			[{ kind: "grantRole", subject: invitee, role: "viewer" }, "grant-absent"],
			[{ kind: "grantRole", subject: owner, role: "viewer" }, "grant-owner"],
			[{ kind: "changeRole", subject: editor, role: "viewer" }, "change-live"],
			[{ kind: "changeRole", subject: owner, role: "viewer" }, "change-owner"],
			[{ kind: "revokeMember", subject: owner }, "revoke-owner"],
			[{ kind: "revokeMember", subject: editor }, "revoke-live"],
		];
		for (const [command, label] of cases) await previewMatchesExecution(test, command, label);
	},
};

export const previewsExpiredMemberChanges: ContractCaseDefinition = {
	name: "previews an expired member's retained, cleared and extended expiry as execution applies it",
	async run(factory) {
		const test = await fixture(factory);
		const asOwner = tenant(test.sharing, owner);
		const asViewer = tenant(test.sharing, viewer);
		// The viewer's actual allowed map on `resource`: every action false when `permissions()`
		// refuses outright, exactly what a preview of that state reports.
		const actualAllowed = async (
			resource: { readonly type: "project"; readonly id: string },
			expected: Readonly<Record<string, boolean>>,
			label: string,
		) => {
			const result = await asViewer.permissions({ resource });
			const allowed: Record<string, boolean> = result.ok
				? { ...result.permissions.allowed }
				: Object.fromEntries(Object.keys(expected).map((action) => [action, false]));
			for (const action of Object.keys(expected))
				equal(
					allowed[action],
					expected[action],
					`${label}: actual ${action} must match the preview`,
				);
			equal(
				Object.keys(allowed).length,
				Object.keys(expected).length,
				`${label}: actual and previewed action sets must agree`,
			);
		};
		const describedMember = async (
			resource: { readonly type: "project"; readonly id: string },
			label: string,
		) => {
			const described = await asOwner.describeAccess({ resource });
			truthy(described.ok, `${label}: the resource must stay describable`);
			return described.ok
				? described.access.members.find(
						(member) => member.subject.type === viewer.type && member.subject.id === viewer.id,
					)
				: undefined;
		};
		/**
		 * One role change of an expired row, on a freshly seeded twin pair per variant: preview
		 * on one, execute on the other, then compare the preview's before/after role and
		 * permissions with the states actually observed on each twin.
		 */
		const variant = async (
			label: string,
			expiry:
				| { readonly kind: "omitted" }
				| { readonly kind: "cleared" }
				| { readonly kind: "extended"; readonly to: () => Date },
		) => {
			const pair = {
				previewResource: { type: "project" as const, id: `project_exp_${label}_preview` },
				executeResource: { type: "project" as const, id: `project_exp_${label}_execute` },
			};
			const seededAt = test.now();
			const seededExpiry = later(test, HOUR);
			for (const resource of [pair.previewResource, pair.executeResource])
				await test.seed(resource.id, [
					{ subject: viewer, role: "viewer", expiresAt: seededExpiry },
				]);
			test.setNow(later(test, 2 * HOUR));
			const extendedTo = expiry.kind === "extended" ? expiry.to() : undefined;
			const command = {
				kind: "changeRole",
				subject: viewer,
				role: "editor",
				...(expiry.kind === "cleared"
					? { expiresAt: null }
					: extendedTo
						? { expiresAt: extendedTo }
						: {}),
			};
			const { preview, executed } = await previewMatchesExecution(
				test,
				command,
				`change-expired-${label}`,
				pair,
			);
			truthy(preview.ok, `${label}: changing an expired row must preview as applicable`);
			truthy(executed.ok, `${label}: changing an expired row must execute as applicable`);
			if (!preview.ok) return;
			// Before: the preview resource was not written, so its actual state is the before state.
			equal(preview.before.role, null, `${label}: an expired member has no role before`);
			equal(
				(await describedMember(pair.previewResource, label))?.role ?? null,
				preview.before.role,
				`${label}: actual before role must match the preview`,
			);
			await actualAllowed(pair.previewResource, preview.before.allowed, `${label} before`);
			// After: the executed twin's actual role, expiry and permissions.
			const afterMember = await describedMember(pair.executeResource, label);
			equal(
				afterMember?.role ?? null,
				preview.after.role,
				`${label}: actual after role must match the preview`,
			);
			await actualAllowed(pair.executeResource, preview.after.allowed, `${label} after`);
			if (expiry.kind === "cleared") {
				equal(afterMember?.role, "editor", `${label}: clearing restores the new role`);
				equal(afterMember?.expiresAt, undefined, `${label}: clearing removes the expiry`);
			} else if (expiry.kind === "extended") {
				equal(afterMember?.role, "editor", `${label}: extending restores the new role`);
				equal(
					afterMember?.expiresAt?.getTime(),
					extendedTo?.getTime(),
					`${label}: the stored expiry is the extended one`,
				);
			} else {
				// Omitting the expiry retains the expired one: no live role and no decision changes
				// at the lapsed instant. The stored row still proves the retention when the clock
				// is read before the seeded expiry again: the new role, at the original expiry.
				equal(preview.after.role, null, `${label}: a retained expiry keeps the role null after`);
				equal(
					JSON.stringify(preview.after.allowed),
					JSON.stringify(preview.before.allowed),
					`${label}: a retained expiry changes no decision`,
				);
				test.setNow(new Date(seededAt.getTime() + HOUR / 2));
				const retained = await describedMember(pair.executeResource, label);
				equal(retained?.role, "editor", `${label}: the stored role is the new one`);
				equal(
					retained?.expiresAt?.getTime(),
					seededExpiry.getTime(),
					`${label}: the stored expiry is the retained one`,
				);
				test.setNow(new Date(seededAt.getTime() + 2 * HOUR));
			}
		};
		await variant("retained", { kind: "omitted" });
		await variant("clear", { kind: "cleared" });
		await variant("extend", { kind: "extended", to: () => later(test, 24 * HOUR) });
		// Revoking the stored expired row succeeds (cleanup), on preview and execution alike,
		// and the row is actually gone from the executed twin.
		const revokePair = {
			previewResource: { type: "project" as const, id: "project_exp_revoke_preview" },
			executeResource: { type: "project" as const, id: "project_exp_revoke_execute" },
		};
		const seededAt = test.now();
		for (const resource of [revokePair.previewResource, revokePair.executeResource])
			await test.seed(resource.id, [
				{ subject: viewer, role: "viewer", expiresAt: later(test, HOUR) },
			]);
		test.setNow(later(test, 2 * HOUR));
		await previewMatchesExecution(
			test,
			{ kind: "revokeMember", subject: viewer },
			"revoke-expired",
			revokePair,
		);
		test.setNow(new Date(seededAt.getTime() + HOUR / 2));
		equal(
			await describedMember(revokePair.executeResource, "revoke-expired"),
			undefined,
			"revoke-expired: the executed revocation removes the stored row",
		);
	},
};

export const previewsSelfTransferAsNoOp: ContractCaseDefinition = {
	name: "previews a transfer to the current owner as an identical no-op",
	async run(factory) {
		const test = await fixture(factory);
		await seedTwins(test, [{ subject: editor, role: "editor" }]);
		for (const [command, label] of [
			[{ kind: "transferOwnership", to: owner }, "self-transfer"],
			[{ kind: "transferOwnership", to: owner, formerOwnerRole: "editor" }, "self-transfer-role"],
		] as const) {
			const { preview } = await previewMatchesExecution(test, command, label);
			truthy(preview.ok, "a self-transfer must preview as applicable");
			if (preview.ok) {
				equal(
					JSON.stringify(preview.after),
					JSON.stringify(preview.before),
					"a self-transfer keeps before and after identical",
				);
				equal(
					JSON.stringify(preview.warnings),
					JSON.stringify(["NO_ACCESS_CHANGE"]),
					"a self-transfer warns only that nothing changes",
				);
			}
		}
	},
};

export const previewsInvitationRevocationAndRefusals: ContractCaseDefinition = {
	name: "previews invitation revocation, revision preconditions and unsupported acceptance",
	async run(factory) {
		const test = await fixture(factory);
		await seedTwins(test, []);
		const asOwner = tenant(test.sharing, owner);
		const issue = (
			resource: { readonly type: "project"; readonly id: string },
			key: string,
			expiry: Date,
		) =>
			asOwner.execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "subject", subject: invitee },
				role: "viewer",
				expiresAt: expiry,
				idempotencyKey: key,
			});
		// A pending invitation can be revoked; preview and execution agree, and the preview does
		// not consume or revoke anything (the executed twin proves execution still applies).
		const issued = await issue(project, "issue-a", later(test, HOUR));
		const issuedTwin = await issue(twin, "issue-b", later(test, HOUR));
		truthy(issued.ok && issued.invitation, "issuing on the preview resource must apply");
		truthy(issuedTwin.ok && issuedTwin.invitation, "issuing on the twin must apply");
		if (issued.ok && issued.invitation && issuedTwin.ok && issuedTwin.invitation) {
			const preview = await asOwner.previewCommand?.({
				kind: "revokeInvitation",
				resource: project,
				invitationId: issued.invitation.id,
			});
			truthy(preview?.ok, "revoking a pending invitation must preview as applicable");
			const executed = await asOwner.execute({
				kind: "revokeInvitation",
				resource: twin,
				invitationId: issuedTwin.invitation.id,
				idempotencyKey: "revoke-b",
			});
			equal(executed.ok, true, "revoking the twin's pending invitation must apply");
			// The previewed invitation is untouched: it is still pending in the description.
			const described = await asOwner.describeAccess({ resource: project });
			truthy(described.ok, "the preview resource must stay describable");
			if (described.ok)
				equal(
					described.access.invitations?.length,
					1,
					"a preview must not revoke the invitation it describes",
				);
			// Missing and already-revoked invitations refuse alike in preview and execution.
			for (const [invitationId, resource, label] of [
				["no-such-invitation", project, "missing"],
				[issuedTwin.invitation.id, twin, "already-revoked"],
			] as const) {
				const refused = await tenant(test.sharing, owner).previewCommand?.({
					kind: "revokeInvitation",
					resource,
					invitationId,
				});
				equal(
					JSON.stringify(refused),
					JSON.stringify({ ok: false, code: "INVITATION_UNAVAILABLE" }),
					`${label}: preview must refuse with INVITATION_UNAVAILABLE`,
				);
				const refusedExecution = await asOwner.execute({
					kind: "revokeInvitation",
					resource,
					invitationId,
					idempotencyKey: `revoke-${label}`,
				});
				equal(
					JSON.stringify(refusedExecution),
					JSON.stringify({ ok: false, code: "INVITATION_UNAVAILABLE" }),
					`${label}: execution must refuse alike`,
				);
			}
			// Accepting on both resources makes each invitation consumed; revocation then refuses.
			const accepted = await tenant(test.sharing, invitee).execute({
				kind: "acceptInvitation",
				resource: project,
				token: issued.invitation.token,
				idempotencyKey: "accept-a",
			});
			equal(accepted.ok, true, "accepting the previewed invitation must still apply");
			const consumed = await asOwner.previewCommand?.({
				kind: "revokeInvitation",
				resource: project,
				invitationId: issued.invitation.id,
			});
			equal(
				JSON.stringify(consumed),
				JSON.stringify({ ok: false, code: "INVITATION_UNAVAILABLE" }),
				"a consumed invitation cannot be revoked in preview",
			);
		}
		// An unconsumed, unrevoked invitation past its expiry follows the write behavior: the
		// revocation still applies.
		const shortLived = await issue(project, "issue-short", later(test, HOUR));
		truthy(shortLived.ok && shortLived.invitation, "issuing a short-lived invitation must apply");
		test.setNow(later(test, 2 * HOUR));
		if (shortLived.ok && shortLived.invitation) {
			const preview = await asOwner.previewCommand?.({
				kind: "revokeInvitation",
				resource: project,
				invitationId: shortLived.invitation.id,
			});
			truthy(preview?.ok, "revoking an expired pending invitation must preview as applicable");
			const executed = await asOwner.execute({
				kind: "revokeInvitation",
				resource: project,
				invitationId: shortLived.invitation.id,
				idempotencyKey: "revoke-short",
			});
			equal(executed.ok, true, "execution must revoke the expired pending invitation alike");
		}
		// A caller-supplied mismatched revision refuses before any stored-state answer.
		const stale = await asOwner.previewCommand?.({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			expectedSharingRevision: "not-the-revision",
		});
		equal(
			JSON.stringify(stale),
			JSON.stringify({ ok: false, code: "SHARING_REVISION_CHANGED" }),
			"a mismatched expectedSharingRevision must refuse the preview",
		);
		// Acceptance is the one command preview does not support.
		const acceptance = await asOwner.previewCommand?.({
			kind: "acceptInvitation",
			resource: project,
			token: "preview-token",
		} as SharingCommandPreviewInput);
		equal(
			JSON.stringify(acceptance),
			JSON.stringify({ ok: false, code: "INVALID_COMMAND" }),
			"acceptInvitation must keep its INVALID_COMMAND preview refusal",
		);
		// Membership keys on the two resources still describe the same direct grants the seeds
		// and executions left; the previews above added none to `project` beyond acceptance.
		const described = await asOwner.describeAccess({ resource: project });
		truthy(described.ok, "the preview resource must stay describable at the end");
		if (described.ok)
			equal(
				JSON.stringify(membershipKeys(described.access.members)),
				JSON.stringify([`user\u0000invitee\u0000viewer`]),
				"only the accepted membership exists on the preview resource",
			);
	},
};
