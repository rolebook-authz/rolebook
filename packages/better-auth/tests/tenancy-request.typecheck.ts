/**
 * Track 2A type-surface checks, compiled by `bun run typecheck:tests` (never executed). The private
 * `rolebookTenancy` / `getRolebookTenancy` types derive the plugin options and the helper's route
 * overload from a bound kit's mode brand; the public `rolebook` / `getRolebook` types do the same
 * since Publish 1 (`tests/publish1-surface.typecheck.ts` pins the full public surface).
 */
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { getRolebookTenancy } from "../src/helpers.js";
import {
	type BetterAuthSharingKit,
	getRolebook,
	type RolebookAuthLike,
	type RolebookPlugin,
	type RolebookPluginOptions,
	type RolebookRequestScope,
	rolebook,
	type SharingResourcesOf,
} from "../src/index.js";
import { rolebookTenancy } from "../src/plugin.js";
import type { BoundKit } from "../src/tenancy-contract.js";
import type { resources } from "./harness.js";

type Resources = typeof resources;
type Scope = RolebookRequestScope<SharingResourcesOf<Resources>>;
type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertTrue = <T extends true>(value: T) => value;

declare const singleKit: BoundKit<Resources, "single">;
declare const tableKit: BoundKit<Resources, "membership-table">;
declare const unionKit: BoundKit<Resources, "single" | "membership-table">;
declare const organizationKit: BetterAuthSharingKit<Resources>;
declare const headers: Headers;
declare const tenantId: string;

/** T10: every typed scope accepts the kit's own resources and actions and refuses anything else. */
async function typedScope(scope: Scope) {
	await scope.can({ type: "project", id: "p" }, "read");
	// @ts-expect-error not an action of the project resource
	await scope.can({ type: "project", id: "p" }, "delete");
	// @ts-expect-error not a resource type of the kit
	await scope.can({ type: "folder", id: "f" }, "read");
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "update" });
	// @ts-expect-error not an action of the project resource
	await scope.forTenant().authorize({ resource: { type: "project", id: "p" }, action: "delete" });
	// T14: the scope carries no ticket, generation or policy.
	// @ts-expect-error no ticket on a request scope
	void scope.ticket;
	// @ts-expect-error no generation on a request scope
	void scope.generation;
	// @ts-expect-error no policy on a request scope
	void scope.policy;
}

const tableAuth = () =>
	betterAuth({ plugins: [rolebookTenancy(tableKit, { resolveTenant: () => tenantId })] });
const singleAuth = () => betterAuth({ plugins: [rolebookTenancy(singleKit)] });

export async function membershipTable() {
	// T1: one argument and an explicit route both compile and return the typed scope.
	const helper = getRolebookTenancy(tableAuth());
	await typedScope(await helper.forRequest(headers));
	await typedScope(await helper.forRequest(headers, { tenantId }));
	// T2: a route-only plugin (no resolver) has the same overloads.
	const routeOnly = getRolebookTenancy(betterAuth({ plugins: [rolebookTenancy(tableKit)] }));
	await typedScope(await routeOnly.forRequest(headers, { tenantId: "t" }));
	// T3: malformed routes.
	// @ts-expect-error a tenant ID is a string
	await helper.forRequest(headers, { tenantId: 1 });
	// @ts-expect-error the route needs its tenant ID
	await helper.forRequest(headers, {});
	// @ts-expect-error an explicit undefined route is not a route
	await helper.forRequest(headers, undefined);
	// @ts-expect-error the route has no actor
	await helper.forRequest(headers, { tenantId, actor: "u" });
}

export async function singleAndOrganization() {
	// T4: a single kit has no route.
	const single = getRolebookTenancy(singleAuth());
	await typedScope(await single.forRequest(headers));
	// @ts-expect-error a single-tenant helper takes no route
	await single.forRequest(headers, { tenantId: "fixed" });
	// T5: neither has an organization kit.
	const organizationHelper = getRolebookTenancy(
		betterAuth({ plugins: [organization(), rolebookTenancy(organizationKit)] }),
	);
	await typedScope(await organizationHelper.forRequest(headers));
	// @ts-expect-error an organization helper takes no route
	await organizationHelper.forRequest(headers, { tenantId });
}

export async function looseModes(loose: RolebookAuthLike) {
	// T6: a union of modes, a loosely typed auth and an auth without rolebook() have no route.
	const union = getRolebookTenancy(betterAuth({ plugins: [rolebookTenancy(unionKit)] }));
	await union.forRequest(headers);
	// @ts-expect-error a union of modes has no route overload
	await union.forRequest(headers, { tenantId });
	const looselyTyped = getRolebookTenancy(loose);
	await looselyTyped.forRequest(headers);
	// @ts-expect-error a loosely typed auth has no route overload
	await looselyTyped.forRequest(headers, { tenantId });
	const without = getRolebookTenancy(betterAuth({ plugins: [organization()] }));
	await without.forRequest(headers);
	// @ts-expect-error an auth without rolebook() has no route overload
	await without.forRequest(headers, { tenantId });
}

export function pluginOptions() {
	// T7: options outside the kit's mode.
	// @ts-expect-error a single kit has no resolver
	rolebookTenancy(singleKit, { resolveTenant: () => null });
	// @ts-expect-error a bound kit has no member-removal option
	rolebookTenancy(singleKit, { memberRemoval: "retain" });
	// @ts-expect-error a bound kit has no member-removal option
	rolebookTenancy(tableKit, { memberRemoval: "revoke" });
	// @ts-expect-error an organization kit has no resolver
	rolebookTenancy(organizationKit, { resolveTenant: () => null });
	rolebookTenancy(organizationKit, { memberRemoval: "retain" });
	// T8: an async resolver answering null.
	rolebookTenancy(tableKit, { resolveTenant: async ({ actor }) => (actor ? null : null) });
	rolebookTenancy(tableKit, {
		authorizeReconciliation: async (input) =>
			input.intent === "remove"
				? false
				: { authorized: true, proofId: "p", permanent: false, sessionsInvalidated: true },
	});
	rolebookTenancy(singleKit, { authorizeReconciliation: () => false });
	// T9: the resolver receives exactly { actor }.
	const withHeaders = (input: { actor: string; headers: Headers }) => input.headers.get("x");
	// @ts-expect-error the resolver is never given the request headers
	rolebookTenancy(tableKit, { resolveTenant: withHeaders });
}

export async function publicTypes(auth: ReturnType<typeof tableAuth>) {
	// T11: the public signatures derive the options and the route overload from the kit's mode.
	rolebook(tableKit, { resolveTenant: () => tenantId });
	// @ts-expect-error a single kit has no resolver
	rolebook(singleKit, { resolveTenant: () => tenantId });
	await getRolebook(auth).forRequest(headers, { tenantId });
	// T12: the public options are exactly the member-removal option.
	assertTrue<Eq<RolebookPluginOptions, { readonly memberRemoval?: "revoke" | "retain" }>>(true);
	// T13: a plugin's options carry exactly the kit.
	assertTrue<
		Eq<RolebookPlugin<typeof organizationKit>["options"], { readonly kit: typeof organizationKit }>
	>(true);
}
