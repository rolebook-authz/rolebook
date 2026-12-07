/**
 * Type-surface checks for `@rolebook/better-auth/core`, compiled by `bun run typecheck:tests` under
 * the repository's `exactOptionalPropertyTypes` (never executed). A real Better Auth instance is
 * accepted as `auth` with no cast, however its options are typed.
 */
import type { Database } from "bun:sqlite";
import type { BindInput } from "@rolebook/core";
import { type BetterAuthOptions, type BetterAuthPlugin, betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import type { Context } from "hono";
import {
	type BetterAuthCoreAuthLike,
	buildBetterAuthBindInput,
	createBetterAuthCoreBinding,
} from "../src/core.js";
import * as root from "../src/index.js";

const roleMap = { owner: "workspace_admin", member: ["workspace_member", "reader"] } as const;

/** `betterAuth(config)` with `config: BetterAuthOptions`. */
export function typedConfig(config: BetterAuthOptions) {
	const auth = betterAuth(config);
	return createBetterAuthCoreBinding({ auth, roleMap });
}

/** `betterAuth({ database, plugins })` with `plugins: BetterAuthPlugin[]`. */
export function pluginArray(database: Database, plugins: BetterAuthPlugin[]) {
	const auth = betterAuth({ database, plugins });
	return createBetterAuthCoreBinding({ auth, roleMap });
}

/** Inline `betterAuth({ database, plugins: [organization()] })`. */
export async function inline(database: Database, context: Context, request: Request) {
	const auth = betterAuth({ database, plugins: [organization()] });
	const getBinding = createBetterAuthCoreBinding({ auth, roleMap });
	const fromHono: BindInput<"workspace_admin" | "workspace_member" | "reader"> | undefined =
		await getBinding(context);
	void fromHono;
	await getBinding(request);
	await getBinding(request.headers);
	// @ts-expect-error a binding source is headers, a request or a Hono context
	await getBinding("cookie=1");
	const structural: BetterAuthCoreAuthLike = auth;
	void structural;
}

/** Mapped roles narrow the binding's role type; the root entry re-exports the same functions. */
export function roles() {
	const input = buildBetterAuthBindInput({
		session: { userId: "u", activeOrganizationId: "o" },
		member: { userId: "u", organizationId: "o", role: "owner" },
		roleMap: { owner: "admin" },
	});
	const typed: BindInput<"admin"> | undefined = input;
	void typed;
	// @ts-expect-error a role map maps to role names
	void buildBetterAuthBindInput({ session: {}, member: {}, roleMap: { owner: 1 } });
	// @ts-expect-error appliesTo is "self" or "descendants"
	void createBetterAuthCoreBinding({ roleMap, appliesTo: "children" });
	const same: [typeof createBetterAuthCoreBinding, typeof buildBetterAuthBindInput] = [
		root.createBetterAuthCoreBinding,
		root.buildBetterAuthBindInput,
	];
	void same;
}
