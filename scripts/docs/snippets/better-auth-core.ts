// Prelude for Better Auth Core binding snippets (prelude=better-auth-core): the application's
// existing Better Auth instance, over whatever database or adapter it already uses, and the
// application's own tenant-scoped document query, declared with their real types.
const { betterAuth: __betterAuth } = await import("better-auth");
const { organization: __organization } = await import("better-auth/plugins");

declare const __database: import("better-auth").BetterAuthOptions["database"];

const auth = __betterAuth({ database: __database, plugins: [__organization()] });

/** Reads one document by organization and id together, or null when it is not in that organization. */
declare function findDocument(where: {
	readonly organizationId: string;
	readonly id: string;
}): Promise<{
	readonly id: string;
	readonly organizationId: string;
	readonly authorId: string;
} | null>;
