// Prelude for Hono snippets (prelude=hono): the quick-start policy and the two loaders an application
// writes itself, declared with their real types.
const __rolebook = await import("@rolebook/core");

const policy = __rolebook.definePolicy({
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read", "update"] },
		project: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		workspace_editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
	},
});

/** Loads the authenticated subject and its tenant-scoped assignments, or undefined when signed out. */
declare function loadAuthorizationContext(
	context: import("hono").Context,
): Promise<import("@rolebook/core").BindInput<"workspace_editor"> | undefined>;

/**
 * Loads a project by ID through the tenant-scoped data path and snapshots it with its ancestry.
 * Throws an HTTPException(404) when the ID is missing or the project is not in the tenant.
 */
declare function loadTrustedProject(
	id: string | undefined,
): Promise<import("@rolebook/core").TrustedResource>;
