/**
 * The Prisma ORM releases the Prisma binding is tested with: `>=7.10.1 <7.11.0`, no pre-release,
 * for both `@prisma/client` and `@prisma/adapter-pg`. Each new Prisma minor is enabled by a Rolebook
 * release once its tests pass: the binding reads internals of the generated client and relies on
 * the SQL its query compiler emits.
 */
export function supportedPrismaVersion(version: unknown): boolean {
	const match = typeof version === "string" ? /^7\.10\.(0|[1-9]\d*)$/.exec(version) : null;
	return match !== null && Number(match[1]) >= 1;
}
