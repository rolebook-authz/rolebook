// @rolebook/better-auth from the installed tarballs, on Node, with a real Better Auth 1.7.14:
// all six entries load from this consumer's node_modules. The kit is built through the
// PostgreSQL-bound entry, the SQLite-bound entry refuses PostgreSQL storage, and enabling Teams
// requires the optional `@rolebook/teams` peer. The kit is
// built, registered and initialized with no database contact; unauthenticated requests are refused
// before any SQL; the client reads the scope through Better Auth's configured fetch; server
// rendering reads nothing.
// The application supplies the mandatory `@rolebook/sharing` peer (installed here as a tarball).
import {
	createBetterAuthSharing,
	getRolebook,
	getRolebookMigrations,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
	rolebook,
} from "@rolebook/better-auth";
import { createScopeController, rolebookClient } from "@rolebook/better-auth/client";
import {
	BetterAuthCoreConfigurationError,
	createBetterAuthCoreBinding,
	parseBetterAuthMemberRoles,
} from "@rolebook/better-auth/core";
import { createPostgresBetterAuthSharing } from "@rolebook/better-auth/postgres";
import { RolebookSharingProvider, useCan, useRolebookScope } from "@rolebook/better-auth/react";
import { createSqliteBetterAuthSharing } from "@rolebook/better-auth/sqlite";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens, generateListingCursorKey } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { organization } from "better-auth/plugins";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

function check(condition, message) {
	if (!condition) throw new Error(`better-auth runtime: ${message}`);
}

check(typeof useCan === "function" && typeof useRolebookScope === "function", "react hooks");

// A pool that fails on contact: construction, init and refused requests must not touch it.
let contacts = 0;
const pool = {
	async connect() {
		contacts += 1;
		throw new Error("no database contact expected");
	},
};
const policy = definePolicy({
	version: "runtime",
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
check(typeof createBetterAuthSharing === "function", "root factory");
const kitOptions = {
	storage: { dialect: "postgres", pool, executor: createPgExecutor(pool) },
	definition: {
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", manage: "project:manage" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
			},
		},
	},
	descriptors: {
		project: {
			resourceType: "project",
			table: ["app", "project"],
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: (row) =>
				trustedResource({ type: "project", id: String(row.id) }, [
					{ type: "workspace", id: String(row.workspace_id) },
				]),
		},
	},
	invitationTokens: createHmacInvitationTokens(
		"rbk1_Uu_bQW2VExG6RlhfxWRyCDSM6wb4Z2tyFvwO8P6kcBwhGjCIv",
	),
	listingCursorKey: generateListingCursorKey(),
};
const kit = await createPostgresBetterAuthSharing(kitOptions);

// A full matrix installs Teams. A Better Auth-only consumer omits the optional peer.
let teamsInstalled = true;
try {
	import.meta.resolve("@rolebook/teams");
} catch (error) {
	if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
	teamsInstalled = false;
}
if (teamsInstalled) {
	const teamsKit = await createPostgresBetterAuthSharing({
		...kitOptions,
		teams: { enabled: true },
	});
	check(teamsKit.dialect === "postgres", "construct kit with Teams");
} else {
	let missingTeams;
	try {
		await createPostgresBetterAuthSharing({ ...kitOptions, teams: { enabled: true } });
	} catch (error) {
		missingTeams = error;
	}
	check(
		missingTeams instanceof RolebookConfigurationError &&
			missingTeams.code === "INVALID_OPTIONS" &&
			missingTeams.message.includes("@rolebook/teams"),
		`missing optional Teams peer: ${missingTeams}`,
	);
}

check(kit.dialect === "postgres", "postgres entry kit");
check(typeof kit.adapters.project.withLifecycleTransaction === "function", "postgres adapter");
let wrongDialect;
try {
	await createSqliteBetterAuthSharing({ storage: { dialect: "postgres", pool } });
} catch (error) {
	wrongDialect = error;
}
check(
	wrongDialect instanceof RolebookConfigurationError && wrongDialect.code === "INVALID_OPTIONS",
	"sqlite entry refuses postgres storage",
);

let foreign;
try {
	rolebook({ schema: {}, database: pool });
} catch (error) {
	foreign = error;
}
check(
	foreign instanceof RolebookConfigurationError && foreign.code === "FOREIGN_KIT",
	"foreign kit",
);

const auth = betterAuth({
	baseURL: "http://app.test/api/auth",
	secret: "rolebook-runtime-fixture-secret-0123456789abcdef",
	database: pool,
	emailAndPassword: { enabled: true },
	advanced: { database: { validateSchema: false } },
	telemetry: { enabled: false },
	logger: { disabled: true },
	plugins: [organization(), rolebook(kit)],
});
await auth.$context;

// The Core binding entry: the same functions as the root, and fail-closed on this instance, whose
// rolebook() plugin runs a member-removal hook that could rewrite Better Auth's answers.
check(
	JSON.stringify(parseBetterAuthMemberRoles("owner,member")) === '["owner","member"]',
	"core role parser",
);
let hooked;
try {
	createBetterAuthCoreBinding({ auth, roleMap: { owner: "workspace_admin" } });
} catch (error) {
	hooked = error;
}
check(
	hooked instanceof BetterAuthCoreConfigurationError &&
		hooked.code === "CUSTOM_SESSION_UNSUPPORTED",
	`core binding refusal: ${hooked}`,
);

const plan = getRolebookMigrations(auth);
check(plan.dialect === "postgres" && plan.steps.length > 0, "migration plan");
check(plan.compile().includes("project_rolebook_owner"), "migration SQL");

const scope = await auth.handler(new Request("http://app.test/api/auth/rolebook/scope"));
check(scope.status === 401, `scope status ${scope.status}`);
check(scope.headers.get("cache-control") === "no-store", "scope no-store");
const operation = await auth.handler(
	new Request("http://app.test/api/auth/rolebook/v1/sharing.authorize", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ resource: { type: "project", id: "p" }, action: "read" }),
	}),
);
check(operation.status === 401, `operation status ${operation.status}`);
let unauthenticated;
try {
	await getRolebook(auth).forRequest(new Headers());
} catch (error) {
	unauthenticated = error;
}
check(unauthenticated instanceof RolebookUnauthenticatedError, "server helper refusal");

const authClient = createAuthClient({
	baseURL: "http://app.test/api/auth",
	fetchOptions: { customFetchImpl: (input, init) => auth.handler(new Request(input, init)) },
	plugins: [rolebookClient()],
});
const read = await authClient.rolebook.fetchScope();
check(read.kind === "signed_out", `scope read ${JSON.stringify(read)}`);
const controller = createScopeController({ rolebook: authClient.rolebook, env: {} });
check(controller.getSnapshot().status === "inert", "inert controller");
controller.start();
for (let attempt = 0; attempt < 50 && controller.getSnapshot().status !== "signed_out"; attempt++)
	await new Promise((resolve) => setTimeout(resolve, 10));
check(controller.getSnapshot().status === "signed_out", "controller terminal state");
controller.stop();

let ssrReads = 0;
const counting = {
	rolebook: {
		...authClient.rolebook,
		fetchScope: (signal) => {
			ssrReads += 1;
			return authClient.rolebook.fetchScope(signal);
		},
	},
};
const html = renderToString(
	createElement(
		RolebookSharingProvider,
		{ authClient: counting, fallback: createElement("span", null, "loading") },
		createElement("span", null, "never"),
	),
);
check(html.includes("loading") && !html.includes("never"), `server render ${html}`);
check(ssrReads === 0, "server rendering read the scope");
check(contacts === 0, `database contacted ${contacts} times`);

console.log(
	JSON.stringify({
		server: import.meta.resolve("@rolebook/better-auth"),
		core: import.meta.resolve("@rolebook/better-auth/core"),
		postgres: import.meta.resolve("@rolebook/better-auth/postgres"),
		sqlite: import.meta.resolve("@rolebook/better-auth/sqlite"),
		client: import.meta.resolve("@rolebook/better-auth/client"),
		react: import.meta.resolve("@rolebook/better-auth/react"),
	}),
);
