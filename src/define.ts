import { compilePolicy } from "./internal/policy.js";
import type {
	PolicyPermissionFromResources,
	ResourceDefinitions,
	RolebookPolicy,
	RoleDefinition,
} from "./types.js";

type RoleNames<T> = Extract<keyof T, string>;
type ResourceNames<R> = Extract<keyof R, string>;
type CheckedResources<R extends ResourceDefinitions> = {
	[K in keyof R]: Omit<R[K], "parent"> & { readonly parent?: ResourceNames<R> };
};
type CheckedRoles<T, P extends string, S extends string> = {
	[K in keyof T]: RoleDefinition<RoleNames<T>, P, S>;
};

/** Validate, canonicalize, and deeply freeze a policy before it is used. */
export function definePolicy<
	const R extends ResourceDefinitions,
	const Roles extends Record<
		string,
		RoleDefinition<string, PolicyPermissionFromResources<R>, ResourceNames<R>>
	>,
>(policy: {
	readonly version?: string;
	readonly resources: R & CheckedResources<R>;
	readonly roles: Roles & CheckedRoles<Roles, PolicyPermissionFromResources<R>, ResourceNames<R>>;
}): Readonly<RolebookPolicy<RoleNames<Roles>, PolicyPermissionFromResources<R>, R>> {
	return compilePolicy(policy).policy as Readonly<
		RolebookPolicy<RoleNames<Roles>, PolicyPermissionFromResources<R>, R>
	>;
}
