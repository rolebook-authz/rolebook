/**
 * The optional `@rolebook/teams` peer, without a database:
 * - with `teams: { enabled: true }` and the peer missing or malformed, kit construction fails with a
 *   configuration error, never a team-less kit;
 * - with the real peer, construction reaches both Teams paths, the identity's team directory
 *   (`withTeams` + `createBetterAuthTeamDirectory`) and the authorization fences
 *   (`createBetterAuthTeamFences`), each with the configured Better Auth table options.
 * The real missing-peer case runs in the installed-runtime fixture, whose closure has no Teams.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createBetterAuthSharing, RolebookConfigurationError, rolebook } from "../src/index.js";
import { useTeamsModuleLoader } from "../src/optional-teams.js";
import { INVITATION_KEY, LISTING_KEY, policy, postgresDescriptor, resources } from "./harness.js";

afterEach(() => useTeamsModuleLoader(undefined));

const calls: string[] = [];
const executor = {
	query: async (sql: string) => {
		calls.push(sql);
		throw new Error("no database contact expected");
	},
	transaction: async () => {
		calls.push("BEGIN");
		throw new Error("no database contact expected");
	},
};

function build() {
	return createBetterAuthSharing({
		storage: { dialect: "postgres", pool: {}, executor: executor as never },
		betterAuthTables: { schema: "auth", team: "org_team", teamMember: "org_team_member" },
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor("app", "teams") },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		teams: { enabled: true },
	});
}

async function refusal(promise: Promise<unknown>): Promise<RolebookConfigurationError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error;
		throw error;
	}
	throw new Error("expected a configuration refusal");
}

describe("optional Teams peer", () => {
	test("a missing peer fails kit construction with a configuration error", async () => {
		useTeamsModuleLoader(async (specifier) => {
			const error = new Error(`Cannot find module '${specifier}'`) as Error & { code: string };
			error.code = "ERR_MODULE_NOT_FOUND";
			throw error;
		});
		const refused = await refusal(build());
		expect(refused.code).toBe("INVALID_OPTIONS");
		expect(refused.message).toContain("@rolebook/teams");
		expect((refused as { cause?: { code?: string } }).cause?.code).toBe("ERR_MODULE_NOT_FOUND");
		expect(calls).toEqual([]);
	});

	test("a malformed peer fails kit construction with a configuration error", async () => {
		for (const broken of [
			{ teams: {}, betterAuth: {} },
			{ teams: { withTeams: () => undefined }, betterAuth: { createBetterAuthTeamDirectory: 1 } },
			{
				teams: { withTeams: () => undefined },
				betterAuth: { createBetterAuthTeamDirectory: () => ({}) },
			},
		]) {
			useTeamsModuleLoader(async (specifier) =>
				specifier === "@rolebook/teams" ? broken.teams : broken.betterAuth,
			);
			expect((await refusal(build())).code).toBe("INVALID_OPTIONS");
		}
		expect(calls).toEqual([]);
	});

	test("the real peer builds both Teams paths with the configured table options", async () => {
		const seen: { name: string; options: Record<string, unknown> }[] = [];
		useTeamsModuleLoader(async (specifier) => {
			// The real modules, wrapped only to record what the kit passes.
			const real = (await import(specifier)) as Record<string, (...args: unknown[]) => unknown>;
			const record =
				(name: string) =>
				(...args: unknown[]) => {
					const options = (name === "withTeams" ? args[1] : args[0]) as Record<string, unknown>;
					seen.push({ name, options });
					return (real[name] as (...a: unknown[]) => unknown)(...args);
				};
			return specifier === "@rolebook/teams"
				? { withTeams: record("withTeams") }
				: {
						createBetterAuthTeamDirectory: record("createBetterAuthTeamDirectory"),
						createBetterAuthTeamFences: record("createBetterAuthTeamFences"),
					};
		});
		const kit = await build();
		expect(rolebook(kit).id).toBe("rolebook");
		const tableOptions = {
			schema: "auth",
			teamTable: "org_team",
			teamMemberTable: "org_team_member",
		};
		const directory = seen.find((call) => call.name === "createBetterAuthTeamDirectory");
		const fences = seen.find((call) => call.name === "createBetterAuthTeamFences");
		expect(directory?.options).toMatchObject(tableOptions);
		expect(typeof directory?.options.executor).toBe("object");
		expect(fences?.options).toMatchObject(tableOptions);
		expect(typeof fences?.options.eligibility).toBe("function");
		expect(seen.some((call) => call.name === "withTeams")).toBe(true);
		expect(calls).toEqual([]);
	});
});
