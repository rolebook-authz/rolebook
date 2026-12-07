const rootDocs = [
	"SECURITY.md",
	"docs/SECURITY_MODEL.md",
	"docs/RESOURCE_SHARING_ARCHITECTURE.md",
	"docs/RESOURCE_SHARING_MIGRATION.md",
];

export const publicationFileAllowed = (directory: string, path: string) =>
	["package.json", "LICENSE", "NOTICE", "README.md"].includes(path) ||
	path.startsWith("dist/") ||
	(directory === "." && rootDocs.includes(path)) ||
	(directory === "packages/http" && path === "openapi.json") ||
	(directory === "packages/scalars-p1" && path === "fixtures/p1-v1.json");
