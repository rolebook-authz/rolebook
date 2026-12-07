// Prelude for Next.js snippets (prelude=next): the quick-start policy, one authorizer, and the two
// loaders an application writes itself, declared with their real types. Next.js itself is not a
// checked module, so the snippets use the web-standard Request and Response that its route handlers take.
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

/**
 * Reads the signed-in user from the session (in Next.js, through cookies() from next/headers) and
 * loads their tenant-scoped assignments, or undefined when signed out.
 */
declare function getBinding(): Promise<
	import("@rolebook/core").BindInput<"workspace_editor"> | undefined
>;

/**
 * Loads a project by ID through the tenant-scoped data path and snapshots it with its ancestry, or
 * undefined when it does not exist in the tenant.
 */
declare function loadTrustedProject(
	id: string,
): Promise<import("@rolebook/core").TrustedResource | undefined>;
