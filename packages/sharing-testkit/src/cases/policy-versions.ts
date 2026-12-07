import { definePolicy, type PolicyRule } from "@rolebook/core";
import {
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../fixtures.js";
import { type PolicyVersionsContractFactory, policyContractPolicies } from "../policy-fixtures.js";
import { equal, truthy } from "../support.js";

const { owner, editor, viewer } = sharingAdapterContractSubjects;
const { primary: tenantA } = sharingAdapterContractTenants;
const project = sharingAdapterContractProject;
const actor = { type: owner.type, id: owner.id };

type Sharing = Awaited<ReturnType<PolicyVersionsContractFactory["create"]>>["sharing"];

function session(
	sharing: Sharing,
	actorRef: { readonly type: string; readonly id: string },
	tenantId: string = tenantA,
) {
	return sharing.forTenant({ tenantId, actor: actorRef });
}

function decidedVersion(decision: {
	readonly decision?: { readonly policyVersion?: string };
}): string | undefined {
	return decision.decision?.policyVersion;
}

async function save(sharing: Sharing, policy: ReturnType<typeof definePolicy>) {
	const saved = await sharing.policies.saveDraft({ policy, actor });
	equal(saved.ok, true, "the draft is stored");
	if (!saved.ok) throw new Error(saved.code);
	return saved.digest;
}

export interface PolicyVersionsCase {
	readonly name: string;
	run(factory: PolicyVersionsContractFactory): Promise<void>;
}

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

export const policyVersionsCases: readonly PolicyVersionsCase[] = [
	{
		name: "reports the active policy version on every decision and result",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
			const version = `${test.sharing.current().generation}:${test.sharing.current().digest}`;
			const decision = await session(test.sharing, owner).authorize({
				resource: project,
				action: "read",
			});
			equal(decision.allowed, true, "the owner can read");
			equal(decidedVersion(decision), version, "authorize reports the active policy version");
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "editor",
				idempotencyKey: "grant-version",
			});
			equal(granted.ok, true, "the grant applies");
			if (granted.ok)
				equal(granted.policyVersion, version, "a mutation reports the active policy version");
			const described = await session(test.sharing, owner).describeAccess({ resource: project });
			equal(described.ok, true, "the owner can describe access");
			if (described.ok)
				equal(
					described.access.policyVersion,
					version,
					"a description reports the active policy version",
				);
			const permissions = await session(test.sharing, owner).permissions({ resource: project });
			equal(permissions.ok, true, "the owner can read permissions");
			if (permissions.ok)
				equal(
					permissions.permissions.policyVersion,
					version,
					"permissions report the active policy version",
				);
		},
	},
	{
		// Kept apart from the decisions above so a profile that cannot read a strict listing page (and
		// answers ACCESS_LISTING_UNAVAILABLE capability_missing) still runs every other assertion.
		name: "reports the active policy version on a listing result",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
			const version = `${test.sharing.current().generation}:${test.sharing.current().digest}`;
			const listed = await session(test.sharing, owner).listAccessible({
				type: "project",
				action: "read",
				limit: 10,
			});
			equal(listed.policyVersion, version, "a listing reports the active policy version");
			equal(
				listed.resources.map((entry) => entry.resource.id).join(","),
				project.id,
				"the owner lists its project",
			);
		},
	},
	{
		name: "diffs two stored versions structurally",
		async run(factory) {
			const test = await factory.create();
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const diff = await test.sharing.policies.diff({ from: "active", to: digest });
			equal(diff.ok, true, "the stored versions diff");
			if (!diff.ok) return;
			equal(diff.diff.identical, false, "removing a viewer rule changes the policy");
			const viewerRole = diff.diff.roles.changed.find((role) => role.role === "project_viewer");
			truthy(viewerRole, "the viewer role changed");
			equal(viewerRole.rulesRemoved.length, 1, "the viewer lost one direct rule");
			equal(
				viewerRole.rulesRemoved[0]?.permission,
				"project:comment",
				"the removed rule is comment",
			);
		},
	},
	{
		name: "previews impact without activating anything",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const before = test.sharing.current();
			const decision = await session(test.sharing, viewer).authorize({
				resource: project,
				action: "comment",
			});
			equal(decision.allowed, true, "the viewer can comment under the active policy");
			const impact = await test.sharing.policies.previewImpact({
				candidate: digest,
				tenantId: tenantA,
				pairs: [{ subject: viewer, resource: project }],
			});
			equal(impact.ok, true, "the preview succeeds");
			if (!impact.ok) return;
			equal(impact.summary.subjectsGaining, 0, "nobody gains a grant");
			equal(impact.summary.subjectsLosing, 1, "the viewer loses a grant");
			equal(
				impact.changes.some(
					(change) => change.label === "comment" && change.subject.id === viewer.id,
				),
				true,
				"the lost grant is comment",
			);
			equal(test.sharing.current().generation, before.generation, "preview does not activate");
			equal(test.sharing.current().digest, before.digest, "preview leaves the active digest");
			const after = await session(test.sharing, viewer).authorize({
				resource: project,
				action: "comment",
			});
			equal(after.allowed, true, "the active policy still allows comment");
			equal(
				decidedVersion(after),
				decidedVersion(decision),
				"decisions stay on the active version",
			);
		},
	},
	{
		name: "publishes with a generation compare-and-swap",
		async run(factory) {
			const test = await factory.create();
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const stale = await test.sharing.policies.publish({
				digest,
				expectedGeneration: "0",
				actor,
			});
			equal(stale.ok, false, "a stale generation is refused");
			if (!stale.ok && stale.code === "GENERATION_CONFLICT") {
				equal(stale.activeGeneration, "1", "the conflict reports generation 1");
			} else {
				throw new Error("expected GENERATION_CONFLICT");
			}
			const published = await test.sharing.policies.publish({
				digest,
				expectedGeneration: "1",
				actor,
			});
			equal(published.ok, true, "the current generation activates the draft");
			if (published.ok) equal(published.generation, "2", "activation advances to generation 2");
			const repeat = await test.sharing.policies.publish({
				digest,
				expectedGeneration: "2",
				actor,
			});
			equal(repeat.ok, false, "the active digest is not activated again");
			if (!repeat.ok)
				equal(repeat.code, "ALREADY_ACTIVE", "publishing the active digest is already active");
		},
	},
	{
		name: "fails a mutation closed when a new generation activates before commit",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const before = await test.readAudits();
			test.beforeNextApply(async () => {
				const peer = await test.createPeer();
				const published = await peer.policies.publish({
					digest,
					expectedGeneration: "1",
					actor,
				});
				equal(published.ok, true, "the peer activates generation 2");
			});
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-fenced",
			});
			equal(granted.ok, false, "the grant loses the race");
			if (!granted.ok)
				equal(granted.code, "POLICY_GENERATION_CHANGED", "the fence reports the new generation");
			const access = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [actor],
			});
			truthy(access, "the resource is still stored");
			equal(access.memberships.length, 0, "the refused grant writes no membership");
			equal(
				(await test.readAudits()).length,
				before.length,
				"the refused grant writes no sharing audit",
			);
			const retry = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-fenced",
			});
			equal(retry.ok, true, "the same key applies under the new generation");
			if (retry.ok) equal(retry.policyVersion, `2:${digest}`, "the retry reports generation 2");
		},
	},
	{
		name: "replays a committed mutation across a generation change",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const granted = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-replay",
			});
			equal(granted.ok, true, "the grant commits");
			if (!granted.ok) return;
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const published = await test.sharing.policies.publish({
				digest,
				expectedGeneration: "1",
				actor,
			});
			equal(published.ok, true, "generation 2 activates");
			const replay = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "grant-replay",
			});
			equal(replay.ok, true, "the committed key replays");
			if (!replay.ok) return;
			equal(replay.code, "ALREADY_APPLIED", "the replay is already applied");
			equal(
				replay.policyVersion,
				granted.policyVersion,
				"the replay keeps the original policy version",
			);
		},
	},
	{
		name: "refuses unfenced and stale writes at the adapter",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const seeded = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [actor],
			});
			truthy(seeded, "the seeded resource is readable");
			const request = {
				tenantId: tenantA,
				resourceId: project.id,
				expectedResourceVersion: seeded.resourceVersion,
				expectedSharingRevision: seeded.sharingRevision,
				actor,
				requiredEligibleSubjects: [actor],
				mutation: { kind: "grantRole" as const, subject: editor, role: "viewer" },
				audit: {
					id: "fence-audit",
					tenantId: tenantA,
					resourceType: "project" as const,
					resourceId: project.id,
					actor,
					action: "member.granted" as const,
					occurredAt: test.now(),
					idempotencyKey: "fence-direct",
				},
				idempotencyKey: "fence-direct",
				idempotencyFingerprint: "fence-direct",
			};
			const unfenced = await test.adapter.applyMutation(request);
			equal(
				unfenced.status === "invalid" ? unfenced.reason : unfenced.status,
				"policy_unfenced",
				"a mutation without expectedPolicy is unfenced",
			);
			const staleGeneration = await test.adapter.applyMutation({
				...request,
				idempotencyKey: "fence-generation",
				idempotencyFingerprint: "fence-generation",
				audit: { ...request.audit, id: "fence-generation", idempotencyKey: "fence-generation" },
				expectedPolicy: { generation: "0", tenantRolesRevision: "0" },
			});
			equal(
				staleGeneration.status === "invalid" ? staleGeneration.reason : staleGeneration.status,
				"policy_generation_changed",
				"a stale generation is refused",
			);
			const staleRevision = await test.adapter.applyMutation({
				...request,
				idempotencyKey: "fence-revision",
				idempotencyFingerprint: "fence-revision",
				audit: { ...request.audit, id: "fence-revision", idempotencyKey: "fence-revision" },
				expectedPolicy: { generation: "1", tenantRolesRevision: "9" },
			});
			equal(
				staleRevision.status === "invalid" ? staleRevision.reason : staleRevision.status,
				"tenant_roles_changed",
				"a stale tenant revision is refused",
			);
		},
	},
	{
		name: "lets a lagging instance read within the staleness bound and never write",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
			const peer = await test.createPeer();
			const comment = await session(peer, viewer).authorize({
				resource: project,
				action: "comment",
			});
			equal(comment.allowed, true, "the peer starts on the version that allows comment");
			const digest = await save(test.sharing, policyContractPolicies.v2);
			const published = await test.sharing.policies.publish({
				digest,
				expectedGeneration: "1",
				actor,
			});
			equal(published.ok, true, "the primary activates the narrower policy");
			const lagging = await session(peer, viewer).authorize({
				resource: project,
				action: "comment",
			});
			equal(
				lagging.allowed,
				true,
				"within the refresh interval the peer still serves the previous generation",
			);
			equal(peer.current().generation, "1", "the peer has not installed the new generation");
			const grant = await session(peer, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "editor",
				idempotencyKey: "lagging-grant",
			});
			equal(grant.ok, false, "the lagging peer cannot commit");
			if (!grant.ok)
				equal(grant.code, "POLICY_GENERATION_CHANGED", "the fence rejects the stale generation");
			const access = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [actor],
			});
			truthy(access, "the resource remains");
			equal(
				access.memberships.some((membership) => membership.subject.id === editor.id),
				false,
				"the refused grant writes no membership",
			);
		},
	},
	{
		name: "fails closed past the staleness bound when the store is unavailable",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: viewer, role: "viewer" }]);
			await session(test.sharing, viewer).authorize({ resource: project, action: "read" });
			await test.setStoreUnavailable(true);
			test.setNow(new Date(test.now().getTime() + 5_001));
			let reason = "";
			try {
				await session(test.sharing, viewer).authorize({ resource: project, action: "read" });
			} catch (error) {
				reason =
					error instanceof Error && "reason" in error && typeof error.reason === "string"
						? error.reason
						: "other";
			}
			equal(reason, "STORE_UNREACHABLE", "a read past the staleness bound fails closed");
			const executed = await session(test.sharing, owner).execute({
				kind: "grantRole",
				resource: project,
				subject: editor,
				role: "viewer",
				idempotencyKey: "unavailable-grant",
			});
			equal(executed.ok, false, "a mutation past the staleness bound fails closed");
			if (!executed.ok)
				equal(executed.code, "POLICY_UNAVAILABLE", "the mutation reports the policy unavailable");
		},
	},
	{
		name: "a thrown policy fence rejects the mutation and writes nothing",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const before = await test.readAudits();
			await test.throwFromNextFence();
			let rejected = false;
			try {
				await session(test.sharing, owner).execute({
					kind: "grantRole",
					resource: project,
					subject: editor,
					role: "viewer",
					idempotencyKey: "thrown-fence",
				});
			} catch {
				rejected = true;
			}
			equal(rejected, true, "a thrown policy fence rejects execute");
			const access = await test.adapter.readAccess({
				tenantId: tenantA,
				resourceId: project.id,
				requiredEligibleSubjects: [actor],
			});
			truthy(access, "the resource remains");
			equal(access.memberships.length, 0, "the thrown fence writes no membership");
			equal((await test.readAudits()).length, before.length, "the thrown fence writes no audit");
		},
	},
	{
		name: "replays a committed key after the custom role and the permission are gone",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [{ subject: editor, role: "editor" }]);
			const defined = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			});
			equal(defined.ok, true, "the custom role is defined");
			const granted = await session(test.sharing, editor).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "custom:reader",
				idempotencyKey: "grant-custom-replay",
			});
			equal(granted.ok, true, "the editor grants the custom role");
			if (!granted.ok || !defined.ok) return;
			const removed = await test.sharing.customRoles.remove({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: defined.revision,
				actor,
			});
			equal(removed.ok, true, "the custom role is deleted");
			const weakened = definePolicy({
				version: "contract-weak-editor",
				resources: policyContractPolicies.v1.resources,
				roles: {
					...policyContractPolicies.v1.roles,
					project_editor: {
						scope: "project",
						rules: [allow("project:read"), allow("project:comment"), allow("project:update")],
					},
				},
			} as never);
			const digest = await save(test.sharing, weakened);
			const published = await test.sharing.policies.publish({
				digest,
				expectedGeneration: test.sharing.current().generation,
				actor,
			});
			equal(published.ok, true, "the editor loses member management");
			const replay = await session(test.sharing, editor).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "custom:reader",
				idempotencyKey: "grant-custom-replay",
			});
			equal(replay.ok, true, "the committed key still replays");
			if (!replay.ok) return;
			equal(replay.code, "ALREADY_APPLIED", "the replay is already applied");
			equal(
				replay.policyVersion,
				granted.policyVersion,
				"the replay keeps the original policy version",
			);
		},
	},
	{
		name: "scopes lookupExecution to its tenant for an actor eligible in two tenants",
		async run(factory) {
			const test = await factory.create();
			await test.seed(project.id, [], "tenant_a");
			await test.seed(project.id, [], "tenant_c");
			const command = {
				kind: "grantRole" as const,
				resource: project,
				subject: viewer,
				role: "viewer",
				idempotencyKey: "lookup-two-tenants",
			};
			const inTenant = (tenantId: string) => {
				const lookup = test.sharing.forTenant({ tenantId, actor: owner }).lookupExecution;
				truthy(typeof lookup === "function", "versioned tenants offer lookupExecution");
				return lookup;
			};
			const first = await test.sharing
				.forTenant({ tenantId: "tenant_a", actor: owner })
				.execute(command);
			truthy(first.ok, "the command commits in tenant_a");
			// The owner can see project_1 in tenant_c, so a record visible there would be answered.
			equal(
				(await inTenant("tenant_c")(command)).status,
				"not_found",
				"tenant_a's record is not found through tenant_c, the same actor, key and resource ID",
			);
			const second = await test.sharing
				.forTenant({ tenantId: "tenant_c", actor: owner })
				.execute(command);
			truthy(second.ok && second.code === "APPLIED", "the same command runs anew in tenant_c");
			const inA = await inTenant("tenant_a")(command);
			const inC = await inTenant("tenant_c")(command);
			truthy(inA.status === "committed" && inC.status === "committed", "each tenant has its own");
			equal(inA.result.sharingRevision, first.sharingRevision, "tenant_a answers its commit");
			equal(inC.result.sharingRevision, second.sharingRevision, "tenant_c answers its commit");
		},
	},
];
