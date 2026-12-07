import { sharingAdapterContractSubjects } from "../fixtures.js";
import {
	type ContractCaseDefinition,
	editor,
	equal,
	fixture,
	owner,
	project,
	tenant,
	tenantA,
	tenantB,
	truthy,
	viewer,
} from "../support.js";

/* Every configured action of one resource decided in one read. */

/** The canonical contract policy's action labels, in its configured order. */
const contractActions = [
	"read",
	"manage_members",
	"manage_invitations",
	"transfer_ownership",
] as const;

export const decidesEveryActionInOneRead: ContractCaseDefinition = {
	name: "decides every configured action in one read, consistently with authorize",
	async run(factory) {
		const test = await fixture(factory);
		await test.seed(project.id, [
			{ subject: editor, role: "editor" },
			{ subject: viewer, role: "viewer" },
		]);
		const state = await test.adapter.readAccess({
			tenantId: tenantA,
			resourceId: project.id,
			requiredEligibleSubjects: [owner],
		});
		truthy(state, "the resource must be readable");

		for (const [actor, granted] of [
			[owner, contractActions],
			[editor, ["read"]],
			[viewer, ["read"]],
		] as const) {
			const actorTenant = tenant(test.sharing, actor);
			const result = await actorTenant.permissions({ resource: project });
			truthy(result.ok, `${actor.id} must have its permissions evaluated`);
			equal(result.code, "EVALUATED", `${actor.id}'s permissions must report EVALUATED`);
			const { permissions } = result;
			equal(permissions.resource.id, project.id, "the permissions must name the resource");
			equal(
				permissions.sharingRevision,
				state.sharingRevision,
				"the permissions must carry the revision readAccess reports",
			);
			equal(
				Object.keys(permissions.allowed).join(","),
				contractActions.join(","),
				`${actor.id}'s permissions must report every configured action`,
			);
			for (const action of contractActions) {
				const allowed = permissions.allowed[action];
				const decision = await actorTenant.authorize({ resource: project, action });
				equal(
					allowed,
					decision.allowed,
					`${actor.id}'s ${action} permission must agree with authorize()`,
				);
				equal(
					allowed,
					(granted as readonly string[]).includes(action),
					`${actor.id} must be ${allowed ? "denied" : "allowed"} ${action}`,
				);
				equal(
					permissions.decisions[action]?.allowed,
					allowed,
					`${actor.id}'s ${action} decision must match its allowed entry`,
				);
			}
		}

		for (const [actor, tenantId, resource, message] of [
			[sharingAdapterContractSubjects.outsider, tenantA, project, "an outsider"],
			[owner, tenantA, { ...project, id: "project_missing" }, "a missing resource"],
			[owner, tenantB, project, "another tenant"],
		] as const) {
			const denied = await tenant(test.sharing, actor, tenantId).permissions({ resource });
			equal(denied.ok, false, `${message} must not get permissions`);
			equal(denied.code, "NOT_FOUND_OR_DENIED", `${message} must get the uniform denial`);
		}
	},
};
