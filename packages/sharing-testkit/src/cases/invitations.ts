import type { ApplyMutationRequest, SharingInvitation } from "@rolebook/sharing";
import type { SharingAdapterContractFixture, SharingAdapterContractSubject } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	equal,
	fixture,
	invitee,
	membershipRole,
	owner,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Invitation recipients, acceptance, expiry, single use, revocation, and resource scoping. */

export const consumesInvitationWithoutChangingMemberRole: ContractCaseDefinition = {
	name: "consumes invitations without changing an existing ordinary member role",
	async run(factory) {
		for (const scenario of [
			{ id: "existing-editor", existingRole: "editor", invitedRole: "viewer" },
			{ id: "existing-viewer", existingRole: "viewer", invitedRole: "editor" },
		] as const) {
			const test = await fixture(factory);
			const resource = Object.freeze({ ...project, id: scenario.id });
			await test.seed(resource.id, [{ subject: invitee, role: scenario.existingRole }]);
			const issued = await tenant(test.sharing, owner).execute({
				kind: "issueInvitation",
				resource,
				recipient: { type: "subject", subject: invitee },
				role: scenario.invitedRole,
				expiresAt: new Date("2025-01-02T00:00:00.000Z"),
				idempotencyKey: `issue-${scenario.id}`,
			});
			truthy(issued.ok && issued.invitation, "owner must issue invitation");
			const issuedInvitation = issued.invitation;
			const accepted = await tenant(test.sharing, invitee).execute({
				kind: "acceptInvitation",
				resource,
				token: issuedInvitation.token,
				idempotencyKey: `accept-${scenario.id}`,
			});
			equal(accepted.code, "APPLIED", "valid invitation must be consumed");
			const access = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: resource.id,
				requiredEligibleSubjects: [owner, invitee],
			});
			truthy(access, "accepted resource must remain readable");
			equal(
				membershipRole(access.memberships, invitee),
				scenario.existingRole,
				"invitation acceptance must not replace an ordinary member role",
			);
			equal(
				access.ownership.subject.id,
				owner.id,
				"invitation acceptance must not affect ownership",
			);
			const invitation = await test.adapter.readInvitation({
				tenantId: tenantA,
				resourceId: resource.id,
				invitationId: issuedInvitation.id,
			});
			truthy(invitation?.consumedAt, "accepted invitation must be marked consumed");
			equal(
				invitation?.consumedBy?.id,
				invitee.id,
				"accepted invitation must record its recipient",
			);
			equal(
				(
					await tenant(test.sharing, invitee).execute({
						kind: "acceptInvitation",
						resource,
						token: issuedInvitation.token,
						idempotencyKey: `replay-${scenario.id}`,
					})
				).code,
				"INVITATION_UNAVAILABLE",
				"consumed invitation must reject a distinct replay",
			);
			equal(
				(
					await tenant(test.sharing, invitee).execute({
						kind: "acceptInvitation",
						resource,
						token: issuedInvitation.token,
						idempotencyKey: `accept-${scenario.id}`,
					})
				).code,
				"ALREADY_APPLIED",
				"exact acceptance retry must remain idempotent after consumption",
			);
			equal(
				(await test.readAudits()).some(
					(event) =>
						event.action === "invitation.consumed" &&
						event.invitationId === issuedInvitation.id &&
						event.idempotencyKey === `accept-${scenario.id}`,
				),
				true,
				"accepted invitation must append an invitation.consumed audit event",
			);
		}
	},
};

export const validatesInvitationRecipients: ContractCaseDefinition = {
	name: "validates invitation recipients without persisting invalid input or requiring target membership",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable");
		const malformedRecipients: readonly unknown[] = [
			null,
			{ type: "phone", phone: "invitee@example.test" },
			{ type: "email", email: "" },
			{ type: "email", email: "a".repeat(321) },
			{ type: "subject", subject: { type: "", id: "invitee" } },
			{ type: "subject", subject: { type: "user", id: "" } },
			{ type: "subject", subject: { type: "u".repeat(129), id: "invitee" } },
			{ type: "subject", subject: { type: "user", id: "i".repeat(129) } },
		];
		for (const recipient of malformedRecipients) {
			equal(
				(
					await tenant(test.sharing, owner).execute({
						kind: "issueInvitation",
						resource: project,
						recipient: recipient as never,
						role: "viewer",
						expiresAt: new Date("2025-01-02T00:00:00.000Z"),
						idempotencyKey: "invalid-recipient",
					})
				).code,
				"INVITATION_RECIPIENT_INVALID",
				"malformed invitation recipient must fail closed",
			);
		}
		const afterInvalid = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(afterInvalid, "invalid recipient must not remove the resource");
		equal(
			afterInvalid.sharingRevision,
			before.sharingRevision,
			"invalid recipient must not advance the sharing revision",
		);
		const prospective = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: { type: "user", id: "not-yet-a-member" } },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "invalid-recipient",
		});
		truthy(
			prospective.ok && prospective.invitation,
			"well-formed recipients must not require current workspace membership",
		);
	},
};

export const enforcesInvitationLifecycle: ContractCaseDefinition = {
	name: "enforces expiring, recipient-bound, single-use, revocable invitations",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const ownerTenant = tenant(test.sharing, owner);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: "malformed-invitation-token",
					idempotencyKey: "accept-malformed",
				})
			).code,
			"INVITATION_UNAVAILABLE",
			"malformed invitation tokens must fail closed",
		);
		const expired = await ownerTenant.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-01T00:00:01.000Z"),
			idempotencyKey: "issue-expired",
		});
		truthy(expired.ok && expired.invitation, "owner must issue invitation");
		test.setNow(new Date("2025-01-01T00:00:02.000Z"));
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: expired.invitation.token,
					idempotencyKey: "accept-expired",
				})
			).code,
			"INVITATION_EXPIRED",
			"expired invitation must fail",
		);
		test.setNow(new Date("2025-01-01T00:00:00.000Z"));
		const issued = await ownerTenant.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-bound",
		});
		truthy(issued.ok && issued.invitation, "owner must issue recipient-bound invitation");
		const issuedToken = issued.invitation.token;
		const replayedIssue = await ownerTenant.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-bound",
		});
		equal(replayedIssue.code, "ALREADY_APPLIED", "issue retry must be idempotent");
		equal(
			replayedIssue.ok && replayedIssue.invitation,
			undefined,
			"issue retry must not return a fresh token that is absent from storage",
		);
		equal(
			(
				await ownerTenant.execute({
					kind: "issueInvitation",
					resource: project,
					recipient: { type: "subject", subject: viewer },
					role: "viewer",
					expiresAt: new Date("2025-01-02T00:00:00.000Z"),
					idempotencyKey: "issue-bound",
				})
			).code,
			"CONFLICT",
			"one idempotency key cannot identify a different logical command",
		);
		equal(
			(
				await tenant(test.sharing, viewer).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issuedToken,
					idempotencyKey: "wrong-recipient",
				})
			).code,
			"INVITATION_RECIPIENT_MISMATCH",
			"wrong recipient must fail",
		);
		const acceptanceKeys = ["accept-first", "accept-second"] as const;
		const acceptanceResults = await Promise.all(
			acceptanceKeys.map((idempotencyKey) =>
				tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issuedToken,
					idempotencyKey,
				}),
			),
		);
		const acceptedIndex = acceptanceResults.findIndex(
			(result) => result.ok && result.code === "APPLIED",
		);
		equal(acceptedIndex >= 0, true, "one concurrent recipient must accept");
		equal(
			acceptanceResults.filter((result) => result.ok && result.code === "APPLIED").length,
			1,
			"concurrent acceptance must have exactly one winner",
		);
		equal(
			acceptanceResults.filter((result) => result.code === "INVITATION_UNAVAILABLE").length,
			1,
			"the losing concurrent acceptance must fail closed",
		);
		const acceptedKey = acceptanceKeys[acceptedIndex];
		truthy(acceptedKey, "accepted invitation must identify its idempotency key");
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issuedToken,
					idempotencyKey: acceptedKey,
				})
			).code,
			"ALREADY_APPLIED",
			"an exact acceptance retry must be idempotent even after consumption",
		);
		const revoked = await ownerTenant.execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: viewer },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-revoked",
		});
		truthy(revoked.ok && revoked.invitation, "owner must issue revocable invitation");
		equal(
			(
				await ownerTenant.execute({
					kind: "revokeInvitation",
					resource: project,
					invitationId: revoked.invitation.id,
					idempotencyKey: "revoke",
				})
			).ok,
			true,
			"owner must revoke live invitation",
		);
		equal(
			(
				await tenant(test.sharing, viewer).execute({
					kind: "acceptInvitation",
					resource: project,
					token: revoked.invitation.token,
					idempotencyKey: "accept-revoked",
				})
			).code,
			"INVITATION_UNAVAILABLE",
			"revoked invitation must fail",
		);
	},
};

/**
 * A `consumeInvitation` the module never sends: the stored recipient assertion, taken from the
 * adapter's own `readInvitation`, applied by `subject` on `resourceId`. Core verifies the token
 * and copies the stored recipient before it reaches the adapter, so the adapter's own scoping and
 * recipient fence are the only defence against a consume built this way.
 */
function consumeRequest(
	test: SharingAdapterContractFixture,
	resourceId: string,
	snapshot: { readonly resourceVersion: string; readonly sharingRevision: string },
	invitation: Pick<SharingInvitation, "id" | "tokenDigest" | "recipient">,
	subject: SharingAdapterContractSubject,
	idempotencyKey: string,
): ApplyMutationRequest {
	return {
		tenantId: tenantA,
		resourceId,
		expectedResourceVersion: snapshot.resourceVersion,
		expectedSharingRevision: snapshot.sharingRevision,
		actor: subject,
		requiredEligibleSubjects: [subject],
		requiredAuthorizationFacts: [],
		mutation: {
			kind: "consumeInvitation",
			invitationId: invitation.id,
			tokenDigest: invitation.tokenDigest,
			recipient: invitation.recipient,
			subject,
			consumedAt: test.now(),
		},
		audit: {
			id: `audit-${idempotencyKey}`,
			tenantId: tenantA,
			resourceType: project.type,
			resourceId,
			actor: subject,
			subject,
			invitationId: invitation.id,
			action: "invitation.consumed",
			occurredAt: test.now(),
			idempotencyKey,
		},
		idempotencyKey,
		idempotencyFingerprint: idempotencyKey,
	};
}

/** A refused acceptance or consume leaves `resourceId`, `subject`'s access, and the audit alone. */
async function refusedWithoutEffect(
	test: SharingAdapterContractFixture,
	resourceId: string,
	before: { readonly sharingRevision: string },
	invitationId: string,
	subject: SharingAdapterContractSubject,
	idempotencyKey: string,
	message: string,
): Promise<void> {
	const after = await test.adapter.readAccess({
		tenantId: tenantA,
		resourceId,
		requiredEligibleSubjects: [owner],
	});
	truthy(after, `${message} must retain the resource`);
	equal(
		after.sharingRevision,
		before.sharingRevision,
		`${message} must not advance the sharing revision`,
	);
	equal(
		membershipRole(after.memberships, subject),
		undefined,
		`${message} must not create a membership`,
	);
	equal(
		(await test.readAudits()).some(
			(event) =>
				event.idempotencyKey === idempotencyKey ||
				(event.action === "invitation.consumed" && event.invitationId === invitationId),
		),
		false,
		`${message} must not append an audit event`,
	);
}

export const scopesInvitationsToTheirResource: ContractCaseDefinition = {
	name: "scopes invitation lookup and consumption to the issuing resource and tenant",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const other = Object.freeze({ ...project, id: "project_2" });
		await test.seed(other.id);
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-scoped",
		});
		truthy(issued.ok && issued.invitation, "owner must issue invitation");
		const { id: invitationId, token } = issued.invitation;
		const otherBefore = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: other.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(otherBefore, "the other resource must be readable");
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: other,
					token,
					idempotencyKey: "accept-elsewhere",
				})
			).code,
			"INVITATION_UNAVAILABLE",
			"an invitation must not be accepted on a resource it was not issued for",
		);
		await refusedWithoutEffect(
			test,
			other.id,
			otherBefore,
			invitationId,
			invitee,
			"accept-elsewhere",
			"a misdirected acceptance",
		);
		// `SharingInvitation` carries neither resource nor tenant, so the lookup itself is scoped.
		equal(
			await test.adapter.readInvitation({
				tenantId: tenantA,
				resourceId: other.id,
				invitationId,
			}),
			undefined,
			"readInvitation must not find an invitation through another resource",
		);
		equal(
			await test.adapter.readInvitation({
				tenantId: tenantB,
				resourceId: project.id,
				invitationId,
			}),
			undefined,
			"readInvitation must not find an invitation through another tenant",
		);
		const stored = await test.adapter.readInvitation({
			tenantId: tenantA,
			resourceId: project.id,
			invitationId,
		});
		truthy(stored, "the invitation must be readable on its own resource");
		const misdirected = await test.adapter.applyMutation(
			consumeRequest(test, other.id, otherBefore, stored, invitee, "consume-elsewhere"),
		);
		equal(
			misdirected.status === "invalid" ? misdirected.reason : misdirected.status,
			"invitation_unavailable",
			"applyMutation must not consume an invitation through another resource, even with its stored digest",
		);
		await refusedWithoutEffect(
			test,
			other.id,
			otherBefore,
			invitationId,
			invitee,
			"consume-elsewhere",
			"a misdirected consume",
		);
		equal(
			(
				await test.adapter.readInvitation({
					tenantId: tenantA,
					resourceId: project.id,
					invitationId,
				})
			)?.consumedAt,
			undefined,
			"misdirected attempts must leave the invitation unconsumed",
		);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token,
					idempotencyKey: "accept-home",
				})
			).code,
			"APPLIED",
			"the invitation must still be accepted on the resource it was issued for",
		);
		const home = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(home, "the issuing resource must remain readable");
		equal(
			membershipRole(home.memberships, invitee),
			"viewer",
			"acceptance on the issuing resource must create the invited membership there",
		);
		const otherAfter = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: other.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(otherAfter, "the other resource must remain readable");
		equal(
			membershipRole(otherAfter.memberships, invitee),
			undefined,
			"acceptance must not reach the other resource",
		);
	},
};

export const fencesInvitationRecipientAtTheAdapter: ContractCaseDefinition = {
	name: "refuses an adapter-level invitation consume by a subject other than the stored recipient",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "subject", subject: invitee },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-fenced",
		});
		truthy(issued.ok && issued.invitation, "owner must issue invitation");
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable");
		const stored = await test.adapter.readInvitation({
			tenantId: tenantA,
			resourceId: project.id,
			invitationId: issued.invitation.id,
		});
		truthy(stored, "the invitation must be readable on its resource");
		// The module refuses a wrong recipient before storage is reached; the adapter must still
		// compare the stored recipient with the accepting subject on its own.
		const hijacked = await test.adapter.applyMutation(
			consumeRequest(test, project.id, before, stored, viewer, "consume-as-viewer"),
		);
		equal(
			hijacked.status === "invalid" ? hijacked.reason : hijacked.status,
			"invitation_recipient_mismatch",
			"applyMutation must refuse a consume whose subject is not the stored recipient",
		);
		await refusedWithoutEffect(
			test,
			project.id,
			before,
			stored.id,
			viewer,
			"consume-as-viewer",
			"a recipient-mismatched consume",
		);
		equal(
			(
				await test.adapter.readInvitation({
					tenantId: tenantA,
					resourceId: project.id,
					invitationId: stored.id,
				})
			)?.consumedAt,
			undefined,
			"a recipient-mismatched consume must leave the invitation unconsumed",
		);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issued.invitation.token,
					idempotencyKey: "accept-fenced",
				})
			).code,
			"APPLIED",
			"the stored recipient must still accept after the refused consume",
		);
	},
};

export const matchesEmailInvitationRecipients: ContractCaseDefinition = {
	name: "accepts an email invitation only for the subject whose resolved email matches",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed();
		const issued = await tenant(test.sharing, owner).execute({
			kind: "issueInvitation",
			resource: project,
			recipient: { type: "email", email: invitee.attributes.email },
			role: "viewer",
			expiresAt: new Date("2025-01-02T00:00:00.000Z"),
			idempotencyKey: "issue-email",
		});
		truthy(issued.ok && issued.invitation, "owner must issue an email invitation");
		const before = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(before, "seeded resource must be readable");
		equal(
			(
				await tenant(test.sharing, viewer).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issued.invitation.token,
					idempotencyKey: "accept-email-as-viewer",
				})
			).code,
			"INVITATION_RECIPIENT_MISMATCH",
			"a subject whose email does not match must not accept an email invitation",
		);
		await refusedWithoutEffect(
			test,
			project.id,
			before,
			issued.invitation.id,
			viewer,
			"accept-email-as-viewer",
			"a mismatched email acceptance",
		);
		const stored = await test.adapter.readInvitation({
			tenantId: tenantA,
			resourceId: project.id,
			invitationId: issued.invitation.id,
		});
		truthy(stored, "the email invitation must be readable on its resource");
		const direct = await test.adapter.applyMutation(
			consumeRequest(test, project.id, before, stored, viewer, "consume-email-as-viewer"),
		);
		equal(
			direct.status === "invalid" ? direct.reason : direct.status,
			"invitation_recipient_mismatch",
			"applyMutation must verify an email recipient against the accepting subject's current identity",
		);
		await refusedWithoutEffect(
			test,
			project.id,
			before,
			stored.id,
			viewer,
			"consume-email-as-viewer",
			"a mismatched email consume",
		);
		equal(
			(
				await tenant(test.sharing, invitee).execute({
					kind: "acceptInvitation",
					resource: project,
					token: issued.invitation.token,
					idempotencyKey: "accept-email",
				})
			).code,
			"APPLIED",
			"the subject whose email matches must accept the email invitation",
		);
		const after = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(after, "the resource must remain readable after the email acceptance");
		equal(
			membershipRole(after.memberships, invitee),
			"viewer",
			"email acceptance must create the invited membership",
		);
		equal(
			(
				await test.adapter.readInvitation({
					tenantId: tenantA,
					resourceId: project.id,
					invitationId: stored.id,
				})
			)?.consumedBy?.id,
			invitee.id,
			"an accepted email invitation must record the accepting subject",
		);
		equal(
			(await test.readAudits()).some(
				(event) =>
					event.action === "invitation.consumed" &&
					event.invitationId === stored.id &&
					event.idempotencyKey === "accept-email",
			),
			true,
			"an accepted email invitation must append an invitation.consumed audit event",
		);
	},
};
