/**
 * The optional `@rolebook/teams` peer, loaded only when `teams: { enabled: true }` is configured.
 *
 * `@rolebook/teams` is an optional peer: an application without it must build against, install
 * and import `@rolebook/better-auth`. So no root-importable module here names it at compile time
 * (no literal `import("@rolebook/teams")`, no `typeof import(...)` type): the kit describes the
 * three functions it calls with local structural shapes, loads the two modules through a
 * non-literal specifier, and validates what it loaded before use. Internal: not a package export.
 */
import type { TenantIdentityAdapter } from "@rolebook/sharing";
import { RolebookConfigurationError } from "./errors.js";

/** Where Better Auth keeps its team tables (`@rolebook/teams` `BetterAuthTeamTableOptions`). */
export interface TeamTableOptions {
	readonly schema?: string;
	readonly teamTable?: string;
	readonly teamMemberTable?: string;
}

/** The team directory `createBetterAuthTeamDirectory()` returns; the kit only passes it along. */
export type TeamDirectory = object;

/** `@rolebook/teams` `withTeams`, as the kit calls it. */
export type WithTeams = (
	identity: TenantIdentityAdapter,
	options: { readonly teams: TeamDirectory },
) => TenantIdentityAdapter;

/** `@rolebook/teams/better-auth` `createBetterAuthTeamDirectory`, as the kit calls it. */
export type CreateTeamDirectory = (
	options: { readonly executor: unknown } & TeamTableOptions,
) => TeamDirectory;

/** `@rolebook/teams/better-auth` `createBetterAuthTeamFences`, as the kit calls it. */
export type CreateTeamFences = (
	options: {
		readonly eligibility: unknown;
		readonly authorizationFacts?: unknown;
	} & TeamTableOptions,
) => { readonly lockEligibleSubjects: unknown; readonly revalidateAuthorizationFacts: unknown };

/** The validated optional Teams functions and the kit's table options for them. */
export interface KitTeams {
	readonly withTeams: WithTeams;
	readonly createBetterAuthTeamDirectory: CreateTeamDirectory;
	readonly createBetterAuthTeamFences: CreateTeamFences;
	readonly tableOptions: TeamTableOptions;
}

type ModuleLoader = (specifier: string) => Promise<unknown>;

/** A non-literal specifier: the compiler and bundlers never resolve it ahead of time. */
const importOptional: ModuleLoader = (specifier) => import(specifier);

let loader: ModuleLoader = importOptional;

/**
 * Internal test seam (not a package export): replace how the optional modules are loaded, or
 * restore the production loader with `undefined`.
 */
export function useTeamsModuleLoader(next: ModuleLoader | undefined): void {
	loader = next ?? importOptional;
}

const TEAMS = "@rolebook/teams";
const TEAMS_BETTER_AUTH = "@rolebook/teams/better-auth";

function unavailable(detail: string, cause?: unknown): never {
	const error = new RolebookConfigurationError(
		"INVALID_OPTIONS",
		`teams: { enabled: true } needs the optional peer ${TEAMS} (${detail})`,
	);
	if (cause !== undefined) (error as { cause?: unknown }).cause = cause;
	throw error;
}

function exported(module: unknown, name: string, specifier: string): (...args: never[]) => unknown {
	const value =
		typeof module === "object" && module !== null
			? (module as Record<string, unknown>)[name]
			: undefined;
	if (typeof value !== "function") unavailable(`${specifier} does not export a ${name} function`);
	return value as (...args: never[]) => unknown;
}

/**
 * Load and validate the optional Teams modules for a kit with `teams: { enabled: true }`. A
 * missing or malformed peer fails here, during kit construction, with a configuration error;
 * Teams is never silently disabled.
 */
export async function loadKitTeams(tableOptions: TeamTableOptions): Promise<KitTeams> {
	let teams: unknown;
	let betterAuth: unknown;
	try {
		teams = await loader(TEAMS);
		betterAuth = await loader(TEAMS_BETTER_AUTH);
	} catch (error) {
		return unavailable("it could not be loaded", error);
	}
	// The one boundary where the loaded values take the kit's structural types, after validation.
	return Object.freeze({
		withTeams: exported(teams, "withTeams", TEAMS) as unknown as WithTeams,
		createBetterAuthTeamDirectory: exported(
			betterAuth,
			"createBetterAuthTeamDirectory",
			TEAMS_BETTER_AUTH,
		) as unknown as CreateTeamDirectory,
		createBetterAuthTeamFences: exported(
			betterAuth,
			"createBetterAuthTeamFences",
			TEAMS_BETTER_AUTH,
		) as unknown as CreateTeamFences,
		tableOptions: Object.freeze({ ...tableOptions }),
	});
}
