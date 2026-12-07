import { type ResourceRef, trustedResource } from "@rolebook/core";
/**
 * ROLEBOOK-71 acceptance: runs a `sharing` case against the real `@rolebook/sharing` module and
 * its in-memory adapter, on one flat resource. It issues the case's commands and checks through
 * the public tenant facade and records what came back; it decides nothing itself.
 *
 * The identity side is a fixed stand-in: everyone is eligible, a `team` resolves as a group, group
 * membership comes from the case and is attested by one fact per group that the adapter's
 * revalidation checks against the same case data, and identity assignments travel with one subject
 * fact. Today's Sharing has no hierarchy, so nothing here exercises inheritance.
 * Test-only: outside every `src/`.
 */
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	sameRef,
	type SharingClock,
	type SharingCommand,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { compileOnCore } from "./core-evidence.js";
import {
	type AcceptanceFixture,
	expandAssignments,
	parseRef,
	refText,
	resolvePolicy,
	type SharingAuthorized,
	type SharingCase,
	type SharingCommandSpec,
	type SharingStep,
} from "./fixture.js";

const GROUP_SUBJECT_TYPE = "team";

class LabClock implements SharingClock {
	private value: Date;

	constructor(start: Date) {
		this.value = new Date(start);
	}

	now(): Date {
		return new Date(this.value);
	}

	set(value: Date): void {
		this.value = new Date(value);
	}
}

export interface SharingObservation {
	readonly step: number;
	readonly op: SharingStep["op"];
	/** The lab clock when the step ran. */
	readonly at: string;
	readonly actor?: string;
	readonly observed: unknown;
	readonly expected: unknown;
}

function need(value: string | undefined, field: string): string {
	if (value === undefined) throw new Error(`The sharing command needs ${field}.`);
	return value;
}

type Command = SharingCommand<SharingResourceConfigurations>;

export async function runSharingCase(
	fixture: AcceptanceFixture,
	entry: SharingCase,
): Promise<readonly SharingObservation[]> {
	const lab = fixture.sharingLab;
	const compiled = compileOnCore(resolvePolicy(fixture, lab.policy));
	if (!compiled.ok) throw new Error(`The sharing lab policy does not compile: ${compiled.message}`);
	const tenantId = lab.tenant;
	const tenantScope = parseRef(lab.tenantScope);
	const resource = parseRef(lab.resource);
	const clock = new LabClock(new Date(entry.start));
	const groups = new Map<string, readonly ResourceRef[]>(
		(entry.groups ?? []).map(({ subject, groups: memberOf }) => [subject, memberOf.map(parseRef)]),
	);
	const groupsOf = (subject: ResourceRef): readonly ResourceRef[] =>
		groups.get(refText(subject)) ?? [];
	const identityAssignments = expandAssignments(entry.identityAssignments ?? []);

	const memory = createMemorySharingAdapter({
		clock,
		revalidateAuthorizationFacts: ({ facts }) =>
			facts.every((fact) => {
				const group = fact.group;
				return (
					group === undefined ||
					groupsOf(fact.subject).some((candidate) => sameRef(candidate, group))
				);
			}),
	});
	memory.seed({
		tenantId,
		resourceId: resource.id,
		resource: trustedResource(resource, lab.ancestors.map(parseRef), {}),
		owner: parseRef(lab.owner),
		memberships: entry.seed.memberships.map((membership) => ({
			subject: parseRef(membership.subject),
			role: membership.role,
			...(membership.expiresAt === undefined ? {} : { expiresAt: new Date(membership.expiresAt) }),
		})),
	});

	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ subject }) {
			const memberOf = groupsOf(subject);
			const assignments = identityAssignments.filter((assignment) =>
				sameRef(assignment.subject, subject),
			);
			const facts = [
				...memberOf.map((group) => ({
					type: "acceptance.group-member",
					tenantId,
					subject,
					values: {},
					group,
				})),
				...(assignments.length === 0
					? []
					: [{ type: "acceptance.subject", tenantId, subject, values: {} }]),
			];
			return {
				eligible: true,
				subject: { type: subject.type, id: subject.id },
				tenantScope,
				assignments,
				...(subject.type === GROUP_SUBJECT_TYPE ? { group: true } : {}),
				...(memberOf.length === 0 ? {} : { groups: memberOf }),
				...(facts.length === 0 ? {} : { authorizationFacts: facts }),
			};
		},
		async matchesInvitationRecipient({ principal, recipient }) {
			return (
				recipient.type === "subject" &&
				[principal.subject, ...(principal.groups ?? [])].some((candidate) =>
					sameRef(candidate, recipient.subject),
				)
			);
		},
	};

	const resources: SharingResourceConfigurations = {
		[resource.type]: {
			memberRoles: lab.memberRoles,
			ownershipRole: lab.ownershipRole,
			actions: lab.actions,
			management: lab.management,
			adapter: memory,
		},
	};
	const sharing = createSharing<SharingResourceConfigurations>({
		definition: defineSharing({ policy: compiled.policy, resources }),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		clock,
	});

	const invitations = new Map<string, { readonly id: string; readonly token: string }>();
	const invitation = (alias: string | undefined) => {
		const saved = invitations.get(need(alias, "invitation"));
		if (saved === undefined) throw new Error(`Invitation ${alias} was never issued.`);
		return saved;
	};
	const command = (spec: SharingCommandSpec, idempotencyKey: string): Command => {
		switch (spec.kind) {
			case "grantRole":
				return {
					kind: "grantRole",
					resource,
					subject: parseRef(need(spec.subject, "subject")),
					role: need(spec.role, "role"),
					...(spec.expiresAt === undefined ? {} : { expiresAt: new Date(spec.expiresAt) }),
					idempotencyKey,
				};
			case "changeRole":
				return {
					kind: "changeRole",
					resource,
					subject: parseRef(need(spec.subject, "subject")),
					role: need(spec.role, "role"),
					idempotencyKey,
				};
			case "revokeMember":
				return {
					kind: "revokeMember",
					resource,
					subject: parseRef(need(spec.subject, "subject")),
					idempotencyKey,
				};
			case "transferOwnership":
				return {
					kind: "transferOwnership",
					resource,
					to: parseRef(need(spec.to, "to")),
					idempotencyKey,
				};
			case "issueInvitation":
				return {
					kind: "issueInvitation",
					resource,
					recipient: { type: "subject", subject: parseRef(need(spec.recipient, "recipient")) },
					role: need(spec.role, "role"),
					expiresAt: new Date(need(spec.invitationExpiresAt, "invitationExpiresAt")),
					idempotencyKey,
				};
			case "acceptInvitation":
				return {
					kind: "acceptInvitation",
					resource,
					token: invitation(spec.invitation).token,
					idempotencyKey,
				};
			case "revokeInvitation":
				return {
					kind: "revokeInvitation",
					resource,
					invitationId: invitation(spec.invitation).id,
					idempotencyKey,
				};
		}
	};

	const observations: SharingObservation[] = [];
	for (const [index, step] of entry.steps.entries()) {
		const at = clock.now().toISOString();
		if (step.op === "clock") {
			clock.set(new Date(step.at));
			continue;
		}
		if (step.op === "revision") {
			const state = await memory.readAccess({
				tenantId,
				resourceId: resource.id,
				requiredEligibleSubjects: [],
			});
			observations.push({
				step: index,
				op: step.op,
				at,
				observed: state?.sharingRevision,
				expected: step.expect,
			});
			continue;
		}
		const tenant = sharing.forTenant({ tenantId, actor: parseRef(step.actor) });
		if (step.op === "authorize") {
			const answer = await tenant.authorize({ resource, action: step.action });
			const matched = answer.decision?.matched;
			// The matched role is compared only when the case names one; a contributing group and
			// Core's own code are always reported.
			const observed: SharingAuthorized = {
				code: answer.code,
				...(answer.decision === undefined
					? {}
					: { core: answer.decision.code as NonNullable<SharingAuthorized["core"]> }),
				...(step.expect.role === undefined || matched === undefined ? {} : { role: matched.role }),
				...(matched?.via === undefined ? {} : { via: refText(matched.via) }),
			};
			observations.push({
				step: index,
				op: step.op,
				at,
				actor: step.actor,
				observed,
				expected: step.expect,
			});
			continue;
		}
		const result = await tenant.execute(command(step.command, `${entry.id}-step-${index}`));
		if (step.saveInvitationAs !== undefined && result.ok && result.invitation !== undefined)
			invitations.set(step.saveInvitationAs, result.invitation);
		observations.push({
			step: index,
			op: step.op,
			at,
			actor: step.actor,
			observed: result.code,
			expected: step.expect,
		});
	}
	return observations;
}
