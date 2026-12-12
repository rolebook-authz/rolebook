const rootDocs = [
	"SECURITY.md",
	"docs/SECURITY_MODEL.md",
	"docs/RESOURCE_SHARING_ARCHITECTURE.md",
	"docs/RESOURCE_SHARING_MIGRATION.md",
];

/**
 * Files a package's tarball must hold beyond the manifest, licence files, README and dist/. The
 * query testkit's broken-example corpus is documented as shipped: the nine examples and the
 * fixture application they import.
 */
export const requiredPublicationFiles: Readonly<Record<string, readonly string[]>> = {
	"packages/query-testkit": [
		"fixtures/broken/application.ts",
		"fixtures/broken/collapse-presence.ts",
		"fixtures/broken/count-join-duplicates.ts",
		"fixtures/broken/drop-field-deny.ts",
		"fixtures/broken/drop-tenant.ts",
		"fixtures/broken/ignore-invalid-assignment.ts",
		"fixtures/broken/lost-inheritance.ts",
		"fixtures/broken/skip-lookahead.ts",
		"fixtures/broken/stale-authority.ts",
		"fixtures/broken/swap-owner-actor.ts",
	],
};

/**
 * The files of a package's tarball listing that pack:check and release preparation both require
 * and that are missing: the manifest, licence files and README of every package, plus the
 * package's `requiredPublicationFiles`.
 */
export const missingPublicationFiles = (directory: string, files: readonly string[]) =>
	[
		"LICENSE",
		"NOTICE",
		"README.md",
		"package.json",
		...(requiredPublicationFiles[directory] ?? []),
	].filter((required) => !files.includes(required));

export const publicationFileAllowed = (directory: string, path: string) =>
	["package.json", "LICENSE", "NOTICE", "README.md"].includes(path) ||
	path.startsWith("dist/") ||
	(directory === "." && rootDocs.includes(path)) ||
	(directory === "packages/http" && path === "openapi.json") ||
	(directory === "packages/scalars-p1" && path === "fixtures/p1-v1.json") ||
	(requiredPublicationFiles[directory] ?? []).includes(path);
