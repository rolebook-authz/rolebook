/**
 * Generated Prisma clients for the PostgreSQL suites. Nothing generated is committed:
 *
 * - `prismaClient()` generates the models of `tests/orm/prisma/schema.prisma` once per test process
 *   into that process's own directory under `tests/orm/prisma/variants/` (Better Auth's own model,
 *   field and table names; no `@@schema`, so `PrismaPg`'s `schema` option places it). Directories
 *   are named after the generating process; those of finished processes are removed by the next
 *   run.
 * - `prismaVariant(schema)` generates a client from the given Prisma schema text (models only; the
 *   generator and datasource blocks are added) into its own directory under
 *   `tests/orm/prisma/variants/`, loads it, and removes the directory at `drop()`. A variant can name
 *   a test's own random PostgreSQL schema in `@@schema`, map tables and columns with `@@map` and
 *   `@map`, or use other model names.
 *
 * Both directories are ignored by git and excluded from the test type check.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";

const PACKAGE_ROOT = join(import.meta.dir, "..");
const VARIANTS = join(PACKAGE_ROOT, "tests/orm/prisma/variants");

/** The generated `PrismaClient` class, typed by what the suites use. */
export type PrismaClientClass = new (options: Record<string, unknown>) => PrismaClientLike;

export interface PrismaClientLike {
	$disconnect(): Promise<void>;
	$extends(extension: unknown): PrismaClientLike;
	$transaction<T>(run: (tx: PrismaClientLike) => Promise<T>, options?: object): Promise<T>;
	$queryRawUnsafe(text: string, ...values: unknown[]): Promise<unknown>;
	readonly [model: string]: unknown;
}

export { PrismaPg };

let base: Promise<PrismaClientClass> | undefined;
let swept = false;

/**
 * Remove the variant directories of test processes that are gone (a process cannot always remove its
 * own: `bun test` may exit without running exit handlers). Each directory is named
 * `<pid>-<random>` after the process that generated it, so a live process's directories are kept.
 */
function sweep(): void {
	if (swept) return;
	swept = true;
	let entries: string[];
	try {
		entries = readdirSync(VARIANTS);
	} catch {
		return;
	}
	for (const entry of entries) {
		const owner = /^(\d+)-[0-9a-f]{12}$/.exec(entry)?.[1];
		if (owner === undefined || Number(owner) === process.pid) continue;
		try {
			process.kill(Number(owner), 0);
		} catch (error) {
			if ((error as { code?: unknown }).code === "ESRCH")
				rmSync(join(VARIANTS, entry), { recursive: true, force: true });
		}
	}
}

/**
 * Run the Prisma CLI of this package in `cwd` and return its standard output; throws when it exits
 * with a code `allowed` does not list.
 */
export function prismaCli(
	args: readonly string[],
	cwd: string,
	allowed: readonly number[] = [0],
): { readonly code: number; readonly stdout: string } {
	const run = Bun.spawnSync(
		[process.execPath, join(PACKAGE_ROOT, "node_modules/prisma/build/index.js"), ...args],
		{ cwd, stdout: "pipe", stderr: "pipe" },
	);
	const code = run.exitCode ?? -1;
	if (!allowed.includes(code))
		throw new Error(`prisma ${args.join(" ")} exited with ${code}:\n${run.stdout}\n${run.stderr}`);
	return { code, stdout: run.stdout.toString() };
}

function generate(args: string[]): void {
	const generated = Bun.spawnSync(
		[join(PACKAGE_ROOT, "node_modules/.bin/prisma"), "generate", ...args],
		{
			cwd: PACKAGE_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	if (generated.exitCode !== 0)
		throw new Error(`prisma generate failed:\n${generated.stdout}\n${generated.stderr}`);
}

/**
 * The client of `tests/orm/prisma/schema.prisma`'s models, generated once per test process into
 * that process's own variant directory (two test processes never write the same files), and removed
 * when the process exits.
 */
export function prismaClient(): Promise<PrismaClientClass> {
	base ??= (async () => {
		const schema = readFileSync(join(PACKAGE_ROOT, "tests/orm/prisma/schema.prisma"), "utf8");
		// The models only: prismaVariant adds its own generator and datasource blocks.
		const models = schema.slice(schema.search(/^model /m));
		const generated = await prismaVariant(models);
		process.once("exit", generated.drop);
		return generated.PrismaClient;
	})();
	return base;
}

/**
 * A client generated from `models` (Prisma schema text without generator and datasource). With
 * `schemas`, the datasource lists them for `@@schema`.
 */
export async function prismaVariant(
	models: string,
	options: { readonly schemas?: readonly string[]; readonly provider?: string } = {},
): Promise<{ readonly PrismaClient: PrismaClientClass; readonly directory: string; drop(): void }> {
	sweep();
	const id = `${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const directory = join(VARIANTS, id);
	mkdirSync(directory, { recursive: true });
	try {
		const provider = JSON.stringify(options.provider ?? "postgresql");
		const datasource =
			options.schemas === undefined
				? `datasource db {\n  provider = ${provider}\n}`
				: `datasource db {\n  provider = ${provider}\n  schemas  = [${options.schemas.map((s) => JSON.stringify(s)).join(", ")}]\n}`;
		writeFileSync(
			join(directory, "schema.prisma"),
			`generator client {\n  provider = "prisma-client"\n  output   = "./client"\n}\n\n${datasource}\n\n${models}\n`,
		);
		generate(["--schema", join(directory, "schema.prisma")]);
		const module = join(directory, "client/client.ts");
		const { PrismaClient } = (await import(module)) as { PrismaClient: PrismaClientClass };
		return {
			PrismaClient,
			directory,
			drop: () => rmSync(directory, { recursive: true, force: true }),
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Better Auth 1.7's core and organization models as Prisma models, with Better Auth's own names.
 * `user` and `member` rename those Prisma models, `plural` adds an `s` to every model name (Better
 * Auth's `usePlural`), `userTable`/`memberTable` and `userColumns`/`memberColumns` map tables and
 * columns (`@@map`, `@map`), `userFields`/`memberFields` rename Prisma fields (Better Auth `fields`),
 * `idType` adds a native type to every id, `schema` adds `@@schema` to every model, and `extra` is
 * appended as is.
 */
export function betterAuthModels(
	options: {
		readonly user?: string;
		readonly member?: string;
		readonly plural?: boolean;
		readonly userTable?: string;
		readonly memberTable?: string;
		readonly userColumns?: Readonly<Record<string, string>>;
		readonly memberColumns?: Readonly<Record<string, string>>;
		readonly userFields?: Readonly<Record<string, string>>;
		readonly memberFields?: Readonly<Record<string, string>>;
		readonly idType?: string;
		readonly schema?: string;
		readonly extra?: string;
	} = {},
): string {
	const n = (base: string) => (options.plural === true ? `${base}s` : base);
	const user = options.user ?? n("User");
	const member = options.member ?? n("Member");
	const session = n("Session");
	const account = n("Account");
	const verification = n("Verification");
	const organization = n("Organization");
	const invitation = n("Invitation");
	const at = options.schema === undefined ? "" : `\n  @@schema("${options.schema}")`;
	const id = `String @id${options.idType ?? ""}`;
	const ref = `String${options.idType ?? ""}`;
	const u = (field: string) => options.userFields?.[field] ?? field;
	const m = (field: string) => options.memberFields?.[field] ?? field;
	const col = (columns: Readonly<Record<string, string>> | undefined, field: string) =>
		columns?.[field] === undefined ? "" : ` @map("${columns[field]}")`;
	const ts = "DateTime @db.Timestamptz(6)";
	return `model ${user} {
  id ${id}${col(options.userColumns, "id")}
  ${u("name")} String${col(options.userColumns, "name")}
  ${u("email")} String @unique${col(options.userColumns, "email")}
  ${u("emailVerified")} Boolean${col(options.userColumns, "emailVerified")}
  image String?
  createdAt ${ts}
  updatedAt ${ts}
  sessions ${session}[]
  accounts ${account}[]
  members ${member}[]
  invitations ${invitation}[]
  @@map("${options.userTable ?? "user"}")${at}
}

model ${session} {
  id ${id}
  expiresAt ${ts}
  token String @unique
  createdAt ${ts}
  updatedAt ${ts}
  ipAddress String?
  userAgent String?
  userId ${ref}
  activeOrganizationId String?
  user ${user} @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@map("session")${at}
}

model ${account} {
  id ${id}
  accountId String
  providerId String
  userId ${ref}
  accessToken String?
  refreshToken String?
  idToken String?
  accessTokenExpiresAt DateTime? @db.Timestamptz(6)
  refreshTokenExpiresAt DateTime? @db.Timestamptz(6)
  scope String?
  password String?
  createdAt ${ts}
  updatedAt ${ts}
  user ${user} @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@map("account")${at}
}

model ${verification} {
  id ${id}
  identifier String
  value String
  expiresAt ${ts}
  createdAt ${ts}
  updatedAt ${ts}
  @@map("verification")${at}
}

model ${organization} {
  id ${id}
  name String
  slug String @unique
  logo String?
  createdAt ${ts}
  metadata String?
  members ${member}[]
  invitations ${invitation}[]
  @@map("organization")${at}
}

model ${member} {
  id ${id}${col(options.memberColumns, "id")}
  ${m("organizationId")} ${ref}${col(options.memberColumns, "organizationId")}
  ${m("userId")} ${ref}${col(options.memberColumns, "userId")}
  ${m("role")} String${col(options.memberColumns, "role")}
  createdAt ${ts}
  organization ${organization} @relation(fields: [${m("organizationId")}], references: [id], onDelete: Cascade)
  user ${user} @relation(fields: [${m("userId")}], references: [id], onDelete: Cascade)
  @@map("${options.memberTable ?? "member"}")${at}
}

model ${invitation} {
  id ${id}
  organizationId ${ref}
  email String
  role String?
  status String
  expiresAt ${ts}
  createdAt ${ts}
  inviterId ${ref}
  organization ${organization} @relation(fields: [organizationId], references: [id], onDelete: Cascade)
  user ${user} @relation(fields: [inviterId], references: [id], onDelete: Cascade)
  @@map("invitation")${at}
}
${options.extra ?? ""}`;
}
