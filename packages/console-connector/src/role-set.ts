import type { CommandParams } from "@rolebook/console-protocol";
import type { ResolvedOptions } from "./options.js";

type CustomRoles = NonNullable<ResolvedOptions["sharing"]["customRoles"]>;
export type RoleView = Extract<
	Awaited<ReturnType<CustomRoles["list"]>>,
	{ ok: true }
>["roles"][number];
export type ConsoleRole = CommandParams<"tenantRoles.set">["roles"][number];

export const roleKey = (role: { readonly resourceType: string; readonly label: string }) =>
	JSON.stringify([role.resourceType, role.label]);

export const isLive = (view: RoleView | undefined): view is RoleView => !!view && !view.deletedAt;

/**
 * The complete role set that one console role set leads to, for the preview and the set alike:
 * every live role the console does not list, unchanged, and every role it lists as available.
 */
export function completeRoleSet(listed: readonly RoleView[], roles: readonly ConsoleRole[]) {
	const named = new Set(roles.map(roleKey));
	return [
		...listed
			.filter((view) => isLive(view) && !named.has(roleKey({ ...view, label: view.name })))
			.map((view) => ({
				resourceType: view.resourceType,
				name: view.name,
				template: view.template,
				rules: view.rules,
			})),
		...roles
			.filter((role) => role.available)
			.map((role) => ({
				resourceType: role.resourceType,
				name: role.label as `custom:${string}`,
				template: role.template,
				rules: role.rules as never,
			})),
	];
}
