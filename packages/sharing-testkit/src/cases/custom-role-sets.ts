import type { PolicyRule } from "@rolebook/core";
import type { CustomRoleSetEntry, CustomRoleSetInput } from "@rolebook/sharing";
import { MAX_CUSTOM_ROLES_PER_TENANT } from "@rolebook/sharing";
import {
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../fixtures.js";
import { type PolicyVersionsContractFactory, policyContractPolicies } from "../policy-fixtures.js";
import { equal, truthy } from "../support.js";
import type { CustomRolesCase } from "./custom-roles.js";

/* `customRoles.set`: a tenant's complete custom-role set, applied atomically or not at all. */

const { owner, viewer } = sharingAdapterContractSubjects;
const { primary: tenantA } = sharingAdapterContractTenants;
const project = sharingAdapterContractProject;
const actor = { type: owner.type, id: owner.id };

type Sharing = Awaited<ReturnType<PolicyVersionsContractFactory["create"]>>["sharing"];
type Label = `custom:${string}`;

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

const entry = (
	name: Label,
	template: "viewer" | "editor",
	...permissions: string[]
): CustomRoleSetEntry => ({
	resourceType: "project",
	name,
	template,
	rules: permissions.map(allow),
});

function setter(sharing: Sharing) {
	const set = sharing.customRoles.set;
	truthy(typeof set === "function", "the instance's policy store must support customRoles.set");
	return (roles: readonly CustomRoleSetEntry[], expectedRevision: string) =>
		set({ tenantId: tenantA, roles, expectedRevision, actor } satisfies CustomRoleSetInput);
}

/** The tenant's rows, revision and policy audit, as JSON: what a refused set must not move. */
async function state(test: Awaited<ReturnType<PolicyVersionsContractFactory["create"]>>) {
	const roles = await test.store.readTenantRoles({ tenantId: tenantA });
	const audit = await test.store.listAudit({ limit: 100, tenantId: tenantA });
	return JSON.stringify([roles, audit.events.map((event) => event.id)]);
}

async function live(sharing: Sharing) {
	const listed = await sharing.customRoles.list({ tenantId: tenantA });
	truthy(listed.ok, "the tenant's roles list");
	return {
		revision: listed.revision,
		names: listed.roles
			.filter((role) => role.deletedAt === undefined)
			.map((role) => `${role.name}:${role.status}`)
			.sort()
			.join(","),
	};
}

export const customRoleSetCases: readonly CustomRolesCase[] = [
	{
		name: "sets a tenant's complete custom-role set in one revision",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const defined = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "0",
				actor,
			});
			equal(defined.ok, true, "a role is defined one at a time first");
			const auditBefore = (await test.store.listAudit({ limit: 100, tenantId: tenantA })).events
				.length;
			const result = await set(
				[
					entry("custom:commenter", "viewer", "project:read", "project:comment"),
					entry("custom:writer", "editor", "project:read", "project:update"),
				],
				"1",
			);
			truthy(result.ok, `the set applies, received ${result.ok ? "" : result.code}`);
			equal(result.code, "SET", "the set reports it wrote");
			equal(result.revision, "2", "two definitions and a removal move the revision once");
			equal(
				(await live(test.sharing)).names,
				"custom:commenter:available,custom:writer:available",
				"exactly the set is live: a role the set does not name is removed",
			);
			const audit = await test.store.listAudit({ limit: 100, tenantId: tenantA });
			equal(audit.events.length - auditBefore, 3, "one audit event per change");
			const granted = await test.sharing.forTenant({ tenantId: tenantA, actor: owner }).execute({
				kind: "grantRole",
				resource: project,
				subject: viewer,
				role: "custom:commenter",
				idempotencyKey: "grant-set-role",
			});
			equal(granted.ok, true, "a role the set defined is grantable at once");
			const retired = await set([entry("custom:reader", "viewer", "project:read")], "2");
			equal(retired.ok, false, "a set that names a removed role is refused");
			if (!retired.ok) equal(retired.code, "CUSTOM_ROLE_NAME_RETIRED", "the name is retired");
		},
	},
	{
		name: "answers UNCHANGED and writes nothing for a set already in place",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const roles = [entry("custom:commenter", "viewer", "project:read", "project:comment")];
			const first = await set(roles, "0");
			truthy(first.ok && first.code === "SET", "the first set writes");
			const before = await state(test);
			const again = await set(roles, first.revision);
			truthy(again.ok, "the repeat succeeds");
			equal(again.code, "UNCHANGED", "the repeat reports nothing to write");
			equal(again.revision, first.revision, "the repeat reports the revision it read");
			equal(await state(test), before, "an unchanged set writes no row, revision or audit");
			const stale = await set(roles, "0");
			equal(stale.ok, false, "a set from an older revision is refused even when in place");
			if (!stale.ok) equal(stale.code, "REVISION_CONFLICT", "as a revision conflict");
		},
	},
	{
		name: "refuses a whole role set when any part fails and writes nothing",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const valid = entry("custom:commenter", "viewer", "project:read", "project:comment");
			truthy((await set([valid], "0")).ok, "a first set applies");
			const before = await state(test);
			const refusals: readonly [readonly CustomRoleSetEntry[], string, string?][] = [
				[
					[valid, entry("custom:above", "viewer", "project:read", "project:update")],
					"CEILING_EXCEEDED",
				],
				[
					[valid, { ...entry("custom:x", "viewer", "project:read"), template: "owner" }],
					"TEMPLATE_UNKNOWN",
				],
				[
					[valid, { ...entry("custom:x", "viewer", "project:read"), resourceType: "nope" }],
					"UNKNOWN_RESOURCE_TYPE",
				],
				[
					[valid, entry("custom:Bad" as Label, "viewer", "project:read")],
					"CUSTOM_ROLE_INVALID",
					"name",
				],
				[[valid, valid], "CUSTOM_ROLE_INVALID", "duplicate"],
				[[valid, { ...entry("custom:x", "viewer"), rules: [] }], "CUSTOM_ROLE_INVALID", "rules"],
				[[valid, entry("custom:x", "viewer", "project:unknown")], "CUSTOM_ROLE_INVALID", "rules"],
			];
			for (const [roles, code, reason] of refusals) {
				const refused = await set(roles, "1");
				equal(refused.ok, false, `a set with a failing role is refused (${code})`);
				if (refused.ok) continue;
				equal(refused.code, code, "with the failing check's code");
				if (reason !== undefined && refused.code === "CUSTOM_ROLE_INVALID")
					equal(refused.reason, reason, "and its reason");
				if (refused.code === "CEILING_EXCEEDED") {
					equal(refused.role.name, "custom:above", "naming the role");
					equal(refused.permissions.join(","), "project:update", "and the uncovered permission");
				}
			}
			const oversized = Array.from({ length: MAX_CUSTOM_ROLES_PER_TENANT + 1 }, (_, index) =>
				entry(`custom:r${index}`, "viewer", "project:read"),
			);
			const tooMany = await set(oversized, "1");
			equal(tooMany.ok, false, "a set over the live limit is refused");
			if (!tooMany.ok) equal(tooMany.code, "TOO_MANY_CUSTOM_ROLES", "as too many roles");
			const set_ = test.sharing.customRoles.set;
			truthy(set_, "set exists");
			const notArray = await set_({
				tenantId: tenantA,
				roles: "custom:x" as never,
				expectedRevision: "1",
				actor,
			});
			equal(notArray.ok, false, "roles that are not an array are refused");
			if (!notArray.ok) equal(notArray.code, "INVALID_ROLES", "as invalid roles");
			equal(await state(test), before, "no refused set wrote anything");
			equal(
				(await live(test.sharing)).names,
				"custom:commenter:available",
				"the set in place stays",
			);
		},
	},
	{
		name: "counts the per-tenant role limits on the resulting set",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const full = Array.from({ length: MAX_CUSTOM_ROLES_PER_TENANT }, (_, index) =>
				entry(`custom:r${index}`, "viewer", "project:read"),
			);
			const filled = await set(full, "0");
			truthy(filled.ok, "a set of exactly the live limit applies");
			const overflow = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:extra",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: filled.revision,
				actor,
			});
			equal(overflow.ok, false, "a single define at the limit is refused");
			const swapped = await set(
				[...full.slice(1), entry("custom:extra", "viewer", "project:read")],
				filled.revision,
			);
			truthy(swapped.ok, "a set that removes one role and adds another at the limit applies");
			equal(swapped.code, "SET", "and writes both changes");
		},
	},
	{
		name: "fails a role set with a conflict when a define or remove lands first, never interleaved",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const base = await set([entry("custom:keep", "viewer", "project:read")], "0");
			truthy(base.ok, "a first set applies");
			// A local edit after the caller read revision 1: the set is refused and writes nothing.
			const edited = await test.sharing.customRoles.define({
				tenantId: tenantA,
				resourceType: "project",
				name: "custom:local",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: base.revision,
				actor,
			});
			truthy(edited.ok, "a local define lands");
			const before = await state(test);
			const late = await set(
				[
					entry("custom:keep", "viewer", "project:read"),
					entry("custom:new", "viewer", "project:read"),
				],
				base.revision,
			);
			equal(late.ok, false, "the set from the older revision is refused");
			if (!late.ok) equal(late.code, "REVISION_CONFLICT", "as a revision conflict");
			equal(await state(test), before, "and nothing of it was written");

			// A set and a remove racing from the same revision: exactly one commits, whole.
			const revision = edited.revision;
			const [raced, removed] = await Promise.all([
				set(
					[
						entry("custom:keep", "viewer", "project:read"),
						entry("custom:a", "viewer", "project:read"),
					],
					revision,
				),
				test.sharing.customRoles.remove({
					tenantId: tenantA,
					resourceType: "project",
					name: "custom:keep",
					expectedRevision: revision,
					actor,
				}),
			]);
			equal(raced.ok !== removed.ok, true, "exactly one of the racing writes commits");
			const after = await live(test.sharing);
			if (raced.ok) {
				equal(after.names, "custom:a:available,custom:keep:available", "the whole set is in place");
				if (!removed.ok) equal(removed.code, "REVISION_CONFLICT", "the remove conflicts");
			} else {
				equal(raced.code, "REVISION_CONFLICT", "the set conflicts");
				equal(
					after.names,
					"custom:local:available",
					"only the remove is in place, none of the set",
				);
			}
		},
	},
	{
		name: "fails a role set with a conflict when a policy publish lands first",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const before = await state(test);
			// Valid under v1, above the narrowed viewer template of v2.
			const roles = [entry("custom:commenter", "viewer", "project:read", "project:comment")];
			const peer = await test.createPeer();
			const saved = await peer.policies.saveDraft({ policy: policyContractPolicies.v2, actor });
			truthy(saved.ok, "v2 is drafted");
			const published = await peer.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			});
			truthy(published.ok, "a peer publishes v2");
			const result = await set(roles, "0");
			equal(result.ok, false, "a set checked against the replaced policy never applies");
			if (!result.ok)
				truthy(
					result.code === "GENERATION_CONFLICT" || result.code === "CEILING_EXCEEDED",
					`the set conflicts on the generation or is judged under v2, received ${result.code}`,
				);
			equal(await state(test), before, "nothing of the set was written");
		},
	},
	{
		name: "counts tombstones toward the per-tenant record limit of a role set",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			// Eight sets of 32 new roles: each replaces the last, leaving 224 tombstones and 32 live.
			let revision = "0";
			for (let round = 0; round < 8; round += 1) {
				const roles = Array.from({ length: MAX_CUSTOM_ROLES_PER_TENANT }, (_, index) =>
					entry(`custom:r${round}_${index}`, "viewer", "project:read"),
				);
				const result = await set(roles, revision);
				truthy(result.ok, `round ${round} applies`);
				revision = result.revision;
			}
			const before = await state(test);
			// One live role, but a 257th row.
			const over = await set([entry("custom:one_more", "viewer", "project:read")], revision);
			equal(over.ok, false, "a set whose new role would be the 257th row is refused");
			if (!over.ok) equal(over.code, "TOO_MANY_CUSTOM_ROLES", "as too many custom roles");
			equal(await state(test), before, "and writes nothing");
			// Reusing a live name adds no row.
			const kept = await set([entry("custom:r7_0", "viewer", "project:read")], revision);
			truthy(kept.ok, "a set that adds no row applies at the record limit");
		},
	},
	{
		name: "refuses a role set that keeps a role the active policy no longer admits",
		async run(factory) {
			const test = await factory.create();
			await test.seed();
			const set = setter(test.sharing);
			const commenter = entry("custom:commenter", "viewer", "project:read", "project:comment");
			const first = await set([commenter], "0");
			truthy(first.ok, "the role is within the v1 viewer template");
			const saved = await test.sharing.policies.saveDraft({
				policy: policyContractPolicies.v2,
				actor,
			});
			truthy(saved.ok, "v2 is drafted");
			const published = await test.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			});
			truthy(published.ok, "v2 narrows the viewer template");
			const before = await state(test);
			const kept = await set([commenter], first.revision);
			equal(kept.ok, false, "a set that keeps the role unchanged is refused");
			if (!kept.ok) {
				equal(kept.code, "CEILING_EXCEEDED", "for the role's template ceiling");
				if (kept.code === "CEILING_EXCEEDED")
					equal(kept.permissions.join(","), "project:comment", "naming what v2 no longer covers");
			}
			equal(await state(test), before, "and writes nothing");
		},
	},
	{
		name: "refuses a role set for an invalid tenant or actor",
		async run(factory) {
			const test = await factory.create();
			const set = test.sharing.customRoles.set;
			truthy(typeof set === "function", "the instance offers customRoles.set");
			const roles = [entry("custom:reader", "viewer", "project:read")];
			const badTenant = await set({ tenantId: "", roles, expectedRevision: "0", actor });
			equal(
				badTenant.ok === false && badTenant.code,
				"INVALID_TENANT",
				"an empty tenant is refused",
			);
			const longTenant = await set({
				tenantId: "t".repeat(129),
				roles,
				expectedRevision: "0",
				actor,
			});
			equal(
				longTenant.ok === false && longTenant.code,
				"INVALID_TENANT",
				"an oversized tenant is refused",
			);
			const badActor = await set({
				tenantId: tenantA,
				roles,
				expectedRevision: "0",
				actor: { type: "", id: "" },
			});
			equal(badActor.ok === false && badActor.code, "INVALID_ACTOR", "an invalid actor is refused");
			equal(
				await test.store.readTenantRolesRevision({ tenantId: tenantA }),
				"0",
				"nothing written",
			);
		},
	},
];
