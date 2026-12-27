import { existsSync } from "node:fs";
import { open, readFile, mkdir, rmdir, unlink, realpath } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type {
	PostgresResourceDescriptor,
	PostgresResourceSqlType,
} from "@rolebook/sharing-postgres";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";
import { parseArgs, stringFlag, usage } from "../args.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import { CASBIN_HELP, runCasbin } from "./casbin.js";
import type { DoctorCheck } from "./doctor.js";
import { containedDirectory, createExclusive } from "./init.js";

type StorageConfig =
	| {
			readonly dialect: "sqlite";
			readonly filename: string;
			readonly resources: SqliteResourceDescriptor[];
			readonly journalPrefixes?: readonly string[];
			readonly policyStoreTablePrefix?: string;
	  }
	| {
			readonly dialect: "postgres";
			readonly expectedSchema: string;
			readonly resources: PostgresResourceDescriptor[];
			readonly journalPrefixes?: readonly string[];
			readonly policyStoreTablePrefix?: string;
	  };

async function loadStorage(dir: string, path: string | undefined): Promise<StorageConfig> {
	try {
		const config = JSON.parse(
			await readFile(resolve(dir, path ?? "rolebook.storage.json"), "utf8"),
		);
		if (
			!["postgres", "sqlite"].includes(config.dialect) ||
			!Array.isArray(config.resources) ||
			!config.resources.length ||
			(config.dialect === "sqlite"
				? typeof config.filename !== "string" || !config.filename
				: typeof config.expectedSchema !== "string" || !config.expectedSchema)
		)
			throw new TypeError();
		return config;
	} catch {
		throw new CliError(
			"CONFIG",
			"Expected a storage JSON file with dialect, resources, and filename (SQLite) or expectedSchema (PostgreSQL)",
		);
	}
}

type MigrationStep = { readonly name: string; readonly sql: string };

/** The resource steps after the policy-store steps, which the caller built (and checked) once. */
function migrationSteps<D>(
	config: { resources: readonly D[] },
	dialect: { createResourceSharingMigrations(d: D): readonly MigrationStep[] },
	policySteps: readonly MigrationStep[],
): readonly MigrationStep[] {
	return [...policySteps, ...config.resources.flatMap(dialect.createResourceSharingMigrations)];
}

/** The eight tables of the policy store's family, by their suffix after the table prefix. */
const POLICY_STORE_TABLES = [
	"policy_version",
	"policy_active",
	"policy_activation",
	"tenant_role",
	"tenant_role_revision",
	"policy_audit",
	"policy_header",
	"policy_catalog",
] as const;

/** One SQL token: an identifier (its PostgreSQL value), a literal, a dollar-quoted body or a mark. */
type SqlToken =
	| { readonly kind: "identifier"; readonly value: string; readonly quoted: boolean }
	| { readonly kind: "literal" }
	| { readonly kind: "body"; readonly text: string }
	| { readonly kind: "number" }
	| { readonly kind: "punct"; readonly value: string };

/** SQL `rolebook migrate plan` cannot read with certainty; the plan is refused, not guessed at. */
class UncheckableSql extends Error {
	constructor(what: string) {
		super(what);
		this.name = "UncheckableSql";
	}
}

const IDENTIFIER_START = /[A-Za-z_\u0080-\uffff]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const PUNCTUATION = new Set("()[],;:.+-*/<>=~!@#%^&|?");

/**
 * PostgreSQL's lexical structure, as far as the policy-store check needs it: whitespace, `--` and
 * nested block comments (dropped), single-quoted literals (`''` inside; `E'...'` also with backslash
 * escapes), dollar-quoted bodies (`$$...$$`, `$tag$...$tag$`), quoted identifiers (`""` inside,
 * taken verbatim) and unquoted ones (ASCII letters folded to lower case, as PostgreSQL does), numbers,
 * positional parameters and punctuation. Anything else, an unterminated comment, literal, identifier
 * or body, and Unicode-escape (`U&`) forms throw `UncheckableSql`.
 */
function tokenizeSql(sql: string): SqlToken[] {
	const tokens: SqlToken[] = [];
	let index = 0;
	const at = (offset = 0) => sql[index + offset] ?? "";
	/** The end of a quoted run opened at `open` by `quote`, a doubled quote being part of it. */
	const quotedEnd = (open: number, quote: string, backslashes: boolean): number => {
		let cursor = open + 1;
		for (;;) {
			if (cursor >= sql.length) throw new UncheckableSql(`an unterminated ${quote} quote`);
			const char = sql[cursor];
			if (backslashes && char === "\\") cursor += 2;
			else if (char === quote) {
				if (sql[cursor + 1] === quote) cursor += 2;
				else return cursor + 1;
			} else cursor += 1;
		}
	};
	while (index < sql.length) {
		const char = at();
		if (/[ \t\n\r\f\v]/.test(char)) {
			index += 1;
		} else if (char === "-" && at(1) === "-") {
			// A line comment ends at a line feed or a carriage return, as in PostgreSQL's scanner.
			let end = index + 2;
			while (end < sql.length && sql[end] !== "\n" && sql[end] !== "\r") end += 1;
			index = end;
		} else if (char === "/" && at(1) === "*") {
			let depth = 1;
			index += 2;
			while (depth > 0) {
				if (index >= sql.length) throw new UncheckableSql("an unterminated block comment");
				if (at() === "/" && at(1) === "*") {
					depth += 1;
					index += 2;
				} else if (at() === "*" && at(1) === "/") {
					depth -= 1;
					index += 2;
				} else index += 1;
			}
		} else if (char === "'") {
			index = quotedEnd(index, "'", false);
			tokens.push({ kind: "literal" });
		} else if (char === '"') {
			const end = quotedEnd(index, '"', false);
			const value = sql.slice(index + 1, end - 1).replaceAll('""', '"');
			if (value === "") throw new UncheckableSql("a zero-length quoted identifier");
			tokens.push({ kind: "identifier", value, quoted: true });
			index = end;
		} else if (char === "$" && /[0-9]/.test(at(1))) {
			// A positional parameter, $1.
			index += 1;
			while (/[0-9]/.test(at())) index += 1;
			tokens.push({ kind: "punct", value: "$" });
		} else if (char === "$") {
			const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(
				sql.slice(index),
			);
			if (tag === null) throw new UncheckableSql("a $ that opens no dollar-quoted body");
			const close = sql.indexOf(tag[0], index + tag[0].length);
			if (close === -1) throw new UncheckableSql(`an unterminated ${tag[0]} body`);
			tokens.push({ kind: "body", text: sql.slice(index + tag[0].length, close) });
			index = close + tag[0].length;
		} else if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(at(1)))) {
			index += 1;
			while (/[0-9A-Za-z_.]/.test(at())) {
				// `1.e3`, `0x1F`, `1_000`: one number; a dot followed by a letter ends it.
				if (at() === "." && /[A-Za-z_]/.test(at(1)) && !/[eE]/.test(at(1))) break;
				index += 1;
			}
			tokens.push({ kind: "number" });
		} else if (IDENTIFIER_START.test(char)) {
			let end = index + 1;
			while (end < sql.length && IDENTIFIER_PART.test(sql[end] as string)) end += 1;
			const word = sql.slice(index, end);
			const next = sql[end];
			if ((word === "U" || word === "u") && next === "&")
				throw new UncheckableSql("a Unicode-escape (U&) string or identifier");
			if (next === "'" && /^[EeBbXxNn]$/.test(word)) {
				// E'...' (backslash escapes), B'...', X'...', N'...': one literal.
				index = quotedEnd(end, "'", word === "E" || word === "e");
				tokens.push({ kind: "literal" });
				continue;
			}
			tokens.push({
				kind: "identifier",
				value: word.replace(/[A-Z]+/g, (c) => c.toLowerCase()),
				quoted: false,
			});
			index = end;
		} else if (PUNCTUATION.has(char)) {
			tokens.push({ kind: "punct", value: char });
			index += 1;
		} else throw new UncheckableSql(`the character ${JSON.stringify(char)}`);
	}
	return tokens;
}

const isWord = (token: SqlToken | undefined, word: string) =>
	token?.kind === "identifier" && !token.quoted && token.value === word;
const isDot = (token: SqlToken | undefined) => token?.kind === "punct" && token.value === ".";
const isName = (token: SqlToken | undefined, name: string) =>
	token?.kind === "identifier" && token.value === name;

/**
 * Check one statement list's tokens, and recursively the dollar-quoted bodies in it (a `DO` block's
 * or a function's code): every identifier that names a policy-store table must be qualified by
 * exactly `schema` (`<schema>.<table>`, nothing before the schema), also where it qualifies a
 * column (`<schema>.<table>.<column>`). In a column name (`COMMENT ON COLUMN`, `SECURITY LABEL ...
 * ON COLUMN`, PL/pgSQL `%TYPE`) a two-part name is `<table>.<column>`, so one naming a policy-store
 * table or spelt like `schema` is refused, as is a longer name naming either. Only `schema` itself, followed by a dot, is taken as a qualifier rather than a
 * mention (so a schema named like a policy-store table qualifies its names). Returns the tables a `CREATE [UNLOGGED] TABLE [IF NOT EXISTS] <schema>.<table>` creates
 * at the head of a top-level statement (first, or after a `;`); a CREATE inside a body, a literal or
 * another statement (`EXPLAIN CREATE TABLE ... AS`) does not count.
 */
function checkPolicyTokens(
	tokens: readonly SqlToken[],
	schema: string,
	tables: ReadonlySet<string>,
	topLevel: boolean,
): { readonly created: Set<string>; readonly unqualified: boolean } {
	const created = new Set<string>();
	let unqualified = false;
	// Column names: `COMMENT ON COLUMN` and `SECURITY LABEL ... ON COLUMN` take `[schema.]table.column`,
	// and a PL/pgSQL `name%TYPE` reads `[schema.]table.column` too. There a two-part name is
	// `table.column`, an unqualified table, even when its first part is spelt like `schema`; so such a
	// name is checked as a whole here, and its tokens are not read again below.
	const columnName = new Set<number>();
	const checkColumnName = (parts: readonly number[]) => {
		for (const part of parts) columnName.add(part);
		const names = parts.map((part) => (tokens[part] as { value: string }).value);
		const involved = names.some((name) => tables.has(name) || name === schema);
		if (names.length === 3) {
			if (tables.has(names[1] as string) && names[0] !== schema) unqualified = true;
		} else if (names.length !== 1 && involved) unqualified = true;
	};
	/** The token indices of the dotted name from `start` on (identifiers joined by dots). */
	const nameFrom = (start: number): number[] => {
		const parts: number[] = [];
		let cursor = start;
		while (tokens[cursor]?.kind === "identifier") {
			parts.push(cursor);
			if (!isDot(tokens[cursor + 1])) break;
			cursor += 2;
		}
		return parts;
	};
	tokens.forEach((token, index) => {
		if (isWord(token, "on") && isWord(tokens[index + 1], "column")) {
			const parts = nameFrom(index + 2);
			if (parts.length > 0) checkColumnName(parts);
		}
		if (
			token.kind === "punct" &&
			token.value === "%" &&
			isWord(tokens[index + 1], "type") &&
			tokens[index - 1]?.kind === "identifier"
		) {
			let start = index - 1;
			while (isDot(tokens[start - 1]) && tokens[start - 2]?.kind === "identifier") start -= 2;
			checkColumnName(nameFrom(start));
		}
	});
	tokens.forEach((token, index) => {
		if (columnName.has(index)) return;
		if (token.kind === "body") {
			const inner = checkPolicyTokens(tokenizeSql(token.text), schema, tables, false);
			if (inner.unqualified) unqualified = true;
			return;
		}
		if (token.kind !== "identifier" || !tables.has(token.value)) return;
		const qualified =
			isDot(tokens[index - 1]) && isName(tokens[index - 2], schema) && !isDot(tokens[index - 3]);
		if (qualified) return;
		// `schema` itself (should it be named like a policy-store table) qualifying a name.
		if (token.value === schema && isDot(tokens[index + 1])) return;
		unqualified = true;
	});
	if (topLevel)
		for (let index = 0; index < tokens.length; index += 1) {
			if (!isWord(tokens[index], "create")) continue;
			// Only the head of a statement: `EXPLAIN CREATE TABLE ... AS SELECT` creates nothing.
			const previous = tokens[index - 1];
			if (index > 0 && !(previous?.kind === "punct" && previous.value === ";")) continue;
			let cursor = index + 1;
			if (isWord(tokens[cursor], "unlogged")) cursor += 1;
			if (!isWord(tokens[cursor], "table")) continue;
			cursor += 1;
			if (
				isWord(tokens[cursor], "if") &&
				isWord(tokens[cursor + 1], "not") &&
				isWord(tokens[cursor + 2], "exists")
			)
				cursor += 3;
			const target = tokens[cursor + 2];
			if (
				isName(tokens[cursor], schema) &&
				isDot(tokens[cursor + 1]) &&
				target?.kind === "identifier" &&
				!isDot(tokens[cursor + 3])
			)
				created.add(target.value);
		}
	return { created, unqualified };
}

/**
 * PostgreSQL: refuse a policy-store plan the loaded `@rolebook/sharing-postgres` did not qualify by
 * `expectedSchema`. Releases before 1.2.0 accept the `schema` option and silently ignore it, so their
 * SQL names the policy store without a schema and, applied under another search_path, creates it
 * where `doctor --db` and the runtime do not read it. The check reads the DDL itself (not a version
 * number or a sibling export), token by token (tokenizeSql): each of the policy store's eight tables
 * must be the target of a top-level `CREATE TABLE` qualified by exactly `expectedSchema`, and every
 * identifier naming one of them, in the statements and in their dollar-quoted bodies, must be
 * qualified by it. Comments and string literals are not read as SQL. SQL the tokenizer cannot read
 * is refused. The caller prints exactly the steps checked here.
 */
function assertPolicyStepsInSchema(
	steps: readonly MigrationStep[],
	schema: string,
	tablePrefix: string,
) {
	const tables = new Set(POLICY_STORE_TABLES.map((suffix) => `${tablePrefix}_${suffix}`));
	const created = new Set<string>();
	let unqualified = false;
	try {
		for (const step of steps) {
			const result = checkPolicyTokens(tokenizeSql(step.sql), schema, tables, true);
			for (const table of result.created) created.add(table);
			if (result.unqualified) unqualified = true;
		}
	} catch (error) {
		if (!(error instanceof UncheckableSql)) throw error;
		throw new CliError(
			"PEER_UNSUPPORTED",
			`The installed @rolebook/sharing-postgres emitted policy-store SQL that rolebook migrate plan cannot check (${error.message}). No plan was printed.`,
		);
	}
	if (steps.length > 0 && !unqualified && [...tables].every((table) => created.has(table))) return;
	throw new CliError(
		"PEER_UNSUPPORTED",
		"The installed @rolebook/sharing-postgres does not qualify the policy store by expectedSchema. Install @rolebook/sharing-postgres 1.2.0 or later; no plan was printed.",
	);
}
const storageName = (value: unknown) =>
	typeof value === "string" && /^[A-Za-z_][A-Za-z_0-9]*$/.test(value);
function validateOptions(value: unknown, keys: readonly string[], required?: string) {
	if (value === undefined) return;
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(required && !Object.hasOwn(value, required)) ||
		Object.entries(value).some(([key, part]) => !keys.includes(key) || !storageName(part))
	)
		throw new TypeError("Invalid storage options");
}

function validateStorageResources(config: StorageConfig) {
	for (const resource of config.resources) {
		const allowed = [
			"resourceType",
			"table",
			"tenantColumn",
			"idColumn",
			"resourceVersionColumn",
			"sharingRevisionColumn",
			"sharingTablePrefix",
			"resourceColumns",
			"hierarchyControl",
			"delegation",
			"governance",
		];
		if (config.dialect === "postgres") allowed.push("tenantSqlType", "resourceSqlType");
		if (Object.keys(resource).some((key) => !allowed.includes(key))) throw new TypeError();
		validateOptions(
			resource.hierarchyControl,
			config.dialect === "postgres" ? ["schema", "prefix"] : ["prefix"],
		);
		validateOptions(resource.governance, ["tablePrefix"], "tablePrefix");
		validateOptions(
			resource.delegation,
			config.dialect === "postgres" ? ["schema", "tablePrefix"] : ["tablePrefix"],
			"tablePrefix",
		);
		if (
			resource.sharingRevisionColumn === null ||
			(resource.resourceColumns !== undefined &&
				(!Array.isArray(resource.resourceColumns) ||
					resource.resourceColumns.some((c) => !storageName(c)) ||
					new Set(resource.resourceColumns).size !== resource.resourceColumns.length))
		)
			throw new TypeError();
	}
}

export const SCHEMA_HELP =
	"Usage: rolebook schema (--drizzle | --prisma) [--config rolebook.storage.json]";
export async function runSchema(argv: readonly string[], io: CliIo) {
	const { flags, positionals } = parseArgs(argv, {
		drizzle: "boolean",
		prisma: "boolean",
		config: "string",
	});
	if (positionals.length || flags.drizzle === flags.prisma || argv.includes("--"))
		throw usage(SCHEMA_HELP);
	const config = await loadStorage(io.cwd, flags.config as string | undefined);
	const format = flags.drizzle ? "drizzle" : "prisma";
	try {
		const keys = [
			"dialect",
			"resources",
			"policyStoreTablePrefix",
			"journalPrefixes",
			config.dialect === "sqlite" ? "filename" : "expectedSchema",
		];
		if (Object.keys(config).some((key) => !keys.includes(key))) throw new TypeError();
		validateStorageResources(config);
		const output =
			config.dialect === "postgres"
				? (await import("@rolebook/sharing-postgres")).emitPostgresSchema(format, config)
				: (await import("@rolebook/sharing-sqlite")).emitSqliteSchema(format, config);
		io.stdout(output);
	} catch {
		throw new CliError("CONFIG", "Invalid storage config for schema generation");
	}
	return EXIT.ok;
}

export const MIGRATE_PLAN_HELP =
	"Usage: rolebook migrate plan [--config rolebook.storage.json]\nPrint the descriptor migrations as SQL. Install @rolebook/sharing-postgres or @rolebook/sharing-sqlite for the selected dialect.";
export const MIGRATE_HELP = `${MIGRATE_PLAN_HELP}

${CASBIN_HELP}`;
export async function runMigrate(argv: readonly string[], io: CliIo) {
	if (argv[0] === "casbin") return runCasbin(argv.slice(1), io);
	const args = parseArgs(argv, { config: "string" });
	if (args.positionals.join(" ") !== "plan") throw usage(MIGRATE_PLAN_HELP);
	const config = await loadStorage(io.cwd, stringFlag(args, "config"));
	let steps: readonly MigrationStep[];
	const tablePrefix = config.policyStoreTablePrefix;
	if (config.dialect === "sqlite") {
		const sqlite = await import("@rolebook/sharing-sqlite");
		steps = migrationSteps(
			config,
			sqlite,
			tablePrefix === undefined ? [] : sqlite.createPolicyStoreMigrations({ tablePrefix }),
		);
	} else {
		const pg = await import("@rolebook/sharing-postgres");
		// Built once: the steps checked are the steps printed.
		const policySteps =
			tablePrefix === undefined
				? []
				: Object.freeze(
						pg
							.createPolicyStoreMigrations({ tablePrefix, schema: config.expectedSchema })
							.map((step) => Object.freeze({ name: step.name, sql: step.sql })),
					);
		if (tablePrefix !== undefined)
			assertPolicyStepsInSchema(policySteps, config.expectedSchema, tablePrefix);
		steps = migrationSteps(config, pg, policySteps);
	}
	io.stdout(
		`${steps
			.map((step) => `-- ${step.name}\n${step.sql.trim().replace(/;?$/, ";")}`)
			.join("\n\n")}\n`,
	);
	return EXIT.ok;
}

export const SHARING_HELP =
	"Usage: rolebook sharing add <resource> [--dir <directory>]\nCreate resource wiring and a storage contract test scaffold.";
export async function runSharing(argv: readonly string[], io: CliIo) {
	const args = parseArgs(argv, { dir: "string" });
	const [command, name] = args.positionals;
	if (
		command !== "add" ||
		args.positionals.length !== 2 ||
		!name ||
		!/^[a-z][a-z0-9_]{0,80}$/.test(name)
	)
		throw usage(SHARING_HELP);
	const root = await realpath(resolve(io.cwd, stringFlag(args, "dir") ?? "."));
	const parent = await containedDirectory(root, ["sharing"], true);
	if (!parent) throw new CliError("WRITE_FAILED", "Cannot create sharing directory");
	const destination = join(parent, name);
	try {
		await mkdir(destination);
	} catch {
		throw new CliError("CONFIG", "Cannot create resource directory. Choose a new destination.");
	}
	const resourceFile = join(destination, "resource.ts");
	let createdResource = false;
	try {
		createdResource =
			(await createExclusive(
				resourceFile,
				`import { defineShareableResource, type SharingAdapter } from "@rolebook/sharing";

export function defineResource(adapter: SharingAdapter) {
	return defineShareableResource({
		resource: "${name}", adapter, ownershipRole: "${name}_owner",
		actions: { read: "${name}:read" },
		management: { members: "${name}:manage_members", invitations: "${name}:invite", ownership: "${name}:transfer" },
		ownerRules: [{ effect: "allow", permission: "${name}:read" }],
		memberRoles: [{ label: "viewer", rules: [{ effect: "allow", permission: "${name}:read" }] }],
	});
}
`,
			)) === "created";
		if (!createdResource) throw new CliError("WRITE_FAILED", "Resource file already exists");
		const status = await createExclusive(
			join(destination, "adapter.test.ts"),
			`import { test } from "node:test";
import { sharingAdapterContract, type SharingAdapterContractFactory } from "@rolebook/sharing-testkit";

const factory: SharingAdapterContractFactory = {
 create() {
  // Open fresh test storage and supply the seed, clock and eligibility hooks for each case.
  throw new Error("Supply the database-backed SharingAdapterContractFixture for ${name}");
 },
};
for (const contract of sharingAdapterContract(factory)) test(contract.name, contract.run);
`,
		);
		if (status === "exists") throw new CliError("WRITE_FAILED", "Contract test already exists");
	} catch (error) {
		if (createdResource) await unlink(resourceFile);
		try {
			await rmdir(destination);
		} catch {
			/* A concurrent writer may have populated the directory. */
		}
		throw error;
	}
	io.stdout(
		`Created sharing wiring and adapter tests in ${destination}. Implement factory.create in adapter.test.ts using your test database.\n`,
	);
	return EXIT.ok;
}

const check = (id: string, ok: boolean, detail: string): DoctorCheck => ({
	id,
	status: ok ? "ok" : "fail",
	detail,
});
const SQLITE_MAGIC = "SQLite format 3\0";

function sqliteResourceKeyMatches(
	db: DatabaseSync,
	resource: SqliteResourceDescriptor,
	canonicalName: string,
	quote: typeof import("@rolebook/sharing-sqlite").quoteIdentifier,
) {
	const indexes = db
		.prepare(`SELECT name, "unique", partial FROM pragma_index_list(?, 'main')`)
		.all(resource.table);
	const keyInfo = db.prepare(
		`SELECT name, coll, "desc" FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno`,
	);
	const columns = [resource.tenantColumn, resource.idColumn];
	const matches = (index: (typeof indexes)[number]) => {
		if (index.unique !== 1 || index.partial !== 0 || typeof index.name !== "string") return false;
		const keys = keyInfo.all(index.name);
		return (
			keys.length === columns.length &&
			keys.every(
				(key, i) =>
					key.name === columns[i] && key.desc === 0 && String(key.coll).toUpperCase() === "BINARY",
			)
		);
	};
	// As in applyResourceSharingMigrations, a conflicting canonical index takes precedence.
	const canonical = indexes.find((index) => String(index.name).toLowerCase() === canonicalName);
	if (!(canonical ? matches(canonical) : indexes.some(matches))) return false;

	// An index may override the declared column collation. UNION inherits the left column's
	// collation even with no input rows. Of SQLite's built-ins, only BINARY keeps all three
	// literals distinct. sqliteChecks verifies the connection's built-ins before reading the schema.
	return columns.every(
		(column) =>
			db
				.prepare(
					`SELECT r.${quote([column])} FROM main.${quote([resource.table])} AS r WHERE 0
UNION SELECT 'a' UNION SELECT 'A' UNION SELECT 'a '`,
				)
				.all().length === 3,
	);
}

async function sqliteChecks(
	config: Extract<StorageConfig, { dialect: "sqlite" }>,
	dir: string,
): Promise<DoctorCheck[]> {
	const sqlite = await import("@rolebook/sharing-sqlite");
	const path = await realpath(resolve(dir, config.filename));
	const { DatabaseSync } = await import("node:sqlite");
	let cleanWal = false;
	if (!existsSync(`${path}-wal`) && !existsSync(`${path}-shm`)) {
		const handle = await open(path, "r");
		try {
			const header = Buffer.alloc(20);
			const { bytesRead } = await handle.read(header, 0, 20, 0);
			cleanWal =
				bytesRead === 20 &&
				header.subarray(0, 16).toString("latin1") === SQLITE_MAGIC &&
				header[18] === 2 &&
				header[19] === 2;
		} finally {
			await handle.close();
		}
	}
	const target = cleanWal ? `${pathToFileURL(path).href}?mode=ro&immutable=1` : path;
	const db = new DatabaseSync(target, { readOnly: true });
	try {
		// Once SQLite reads the schema, collation_list can include names declared in the file
		// even if no implementation is registered. Check the fresh connection instead.
		if (
			db
				.prepare("PRAGMA collation_list")
				.all()
				.some(({ name }) => !["BINARY", "NOCASE", "RTRIM"].includes(String(name)))
		)
			throw new Error(
				"Cannot verify resource column collations with additional SQLite collations registered",
			);
		db.exec("BEGIN");
		try {
			const main = db
				.prepare("PRAGMA database_list")
				.all()
				.find((r) => r.name === "main");
			const same = typeof main?.file === "string" && (await realpath(main.file)) === path;
			const wal = cleanWal || db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal";
			const checks = [
				check("db.file", same, "Canonical main file identity"),
				check("db.wal", wal, "Persisted journal mode must be WAL"),
			];
			const objects = new Set(
				db
					.prepare("SELECT type, name FROM main.sqlite_schema")
					.all()
					.map((row) => `${row.type}.${row.name}`),
			);
			const steps = [
				...config.resources.flatMap(sqlite.createResourceSharingMigrations),
				...(config.policyStoreTablePrefix === undefined
					? []
					: sqlite.createPolicyStoreMigrations({ tablePrefix: config.policyStoreTablePrefix })),
			];
			const expected = new Set(config.resources.map((d) => `table.${d.table}`));
			for (const { sql } of steps)
				for (const m of sql.matchAll(
					/\bCREATE\s+(?:UNIQUE\s+)?(TABLE|TRIGGER|INDEX)\s+(?:IF NOT EXISTS\s+)?(?:(?:"main"|main)\.)?"?([a-zA-Z_][\w]*)"?/gi,
				))
					expected.add(`${(m[1] as string).toLowerCase()}.${m[2]}`);
			let invalidKeys = 0;
			for (const resource of config.resources) {
				const name = `${sqlite.sharingTables(resource).owner}_resource_key`;
				expected.delete(`index.${name}`);
				if (!sqliteResourceKeyMatches(db, resource, name, sqlite.quoteIdentifier)) invalidKeys++;
			}
			const missing = [...expected].filter((name) => !objects.has(name));
			const missingObjects = `${missing.length} required tables, triggers or indexes missing`;
			checks.push(
				check(
					"db.catalog",
					!missing.length && !invalidKeys,
					invalidKeys
						? `${missingObjects}. Missing or incompatible resource keys (${invalidKeys})`
						: missingObjects,
				),
			);
			return checks;
		} finally {
			db.exec("ROLLBACK");
		}
	} finally {
		db.close();
	}
}

/**
 * Read column declarations from the dialect's generated DDL. Identifiers and type spellings here
 * are the closed grammar emitted by Rolebook, never SQL supplied by a CLI caller.
 */
function catalogColumns(steps: readonly { sql: string }[], schema: string) {
	const columns = new Map<string, { relation: string; column_name: string; column_type: string }>();
	const record = (table: string, name: string, type: string) => {
		const relation = table.includes(".") ? table : `"${schema}".${table}`;
		columns.set(`${relation}.${name}`, { relation, column_name: name, column_type: type });
	};
	for (const { sql } of steps) {
		for (const match of sql.matchAll(
			/CREATE TABLE IF NOT EXISTS ("\w+"(?:\."\w+")?) \(\s*\n([\s\S]*?)\n\)/gi,
		)) {
			for (const column of (match[2] as string).matchAll(
				/^\s*"?([a-z_][a-z0-9_]*)"?\s+(text|uuid|timestamptz|bigint|smallint|integer|boolean|jsonb|bytea)\b/gim,
			))
				record(match[1] as string, column[1] as string, column[2] as string);
		}
		for (const match of sql.matchAll(
			/ALTER TABLE ("\w+"(?:\."\w+")?) ADD COLUMN (?:IF NOT EXISTS )?"?(\w+)"? (text|uuid|timestamptz|bigint|smallint|integer|boolean|jsonb|bytea)\b/gi,
		))
			record(match[1] as string, match[2] as string, match[3] as string);
	}
	return [...columns.values()];
}

interface PostgresKeyColumn {
	attname: string;
	attnotnull: boolean;
	typname: string;
}

export function postgresKeyMatches(
	columns: readonly PostgresKeyColumn[],
	name: string,
	expected: PostgresResourceSqlType,
): boolean {
	const column = columns.find((c) => c.attname === name);
	return (
		column?.attnotnull === true &&
		((expected === "uuid" && column.typname === "uuid") ||
			(expected === "text" && (column.typname === "text" || column.typname === "varchar")))
	);
}

async function postgresChecks(
	config: Extract<StorageConfig, { dialect: "postgres" }>,
	url: string | undefined,
	tenant: string | undefined,
): Promise<DoctorCheck[]> {
	if (!url) throw new CliError("CONFIG", "Set ROLEBOOK_DATABASE_URL for PostgreSQL inspection");
	validateStorageResources(config);
	const pg = await import("@rolebook/sharing-postgres");
	const { Client } = await import("pg");
	const client = new Client({
		connectionString: url,
		connectionTimeoutMillis: 5000,
		statement_timeout: 5000,
	});
	await client.connect();
	try {
		await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
		const checks: DoctorCheck[] = [];
		try {
			await pg.assertPostgresSharingSearchPath(
				{
					query: async <Row extends Record<string, unknown>>(
						sql: string,
						values?: readonly unknown[],
					) => {
						const r = await client.query<Row>(sql, values ? [...values] : []);
						return { rows: r.rows, rowCount: r.rowCount ?? 0 };
					},
				},
				config,
			);
			checks.push(
				check(
					"db.search_path",
					true,
					"Sharing and configured policy tables resolve in the expected schema",
				),
			);
		} catch {
			checks.push(
				check(
					"db.search_path",
					false,
					"Missing or misplaced sharing or policy tables on search_path",
				),
			);
		}
		for (const d of config.resources) {
			const table = pg.quoteIdentifier(d.table);
			const schemaSteps = [
				...pg.createResourceSharingMigrations(d),
				...(config.policyStoreTablePrefix === undefined
					? []
					: pg.createPolicyStoreMigrations({ tablePrefix: config.policyStoreTablePrefix })),
			];
			const expected = catalogColumns(schemaSteps, config.expectedSchema);
			const missingColumns = await client.query(
				`SELECT count(*)::int AS n FROM jsonb_to_recordset($1::jsonb) AS required(relation text,column_name text,column_type text)
 WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class t ON t.oid=a.attrelid AND t.relkind='r' WHERE a.attrelid=to_regclass(required.relation) AND a.attname=required.column_name AND NOT a.attisdropped AND a.atttypid=to_regtype(required.column_type))`,
				[JSON.stringify(expected)],
			);
			checks.push(
				check(
					"db.columns",
					missingColumns.rows[0].n === 0,
					`${missingColumns.rows[0].n} missing or incorrectly typed catalog columns`,
				),
			);
			const { tenantSqlType, resourceSqlType } = pg.normalizePostgresResourceSqlTypes(d);
			const keyTypes = await client.query<PostgresKeyColumn>(
				`SELECT a.attname, a.attnotnull, t.typname
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
WHERE a.attrelid = pg_catalog.to_regclass($1) AND a.attname = ANY($2)
  AND a.attnum > 0 AND NOT a.attisdropped AND t.typnamespace = 'pg_catalog'::pg_catalog.regnamespace`,
				[table, [d.tenantColumn, d.idColumn]],
			);
			const keysMatch =
				keyTypes.rows.length === 2 &&
				postgresKeyMatches(keyTypes.rows, d.tenantColumn, tenantSqlType) &&
				postgresKeyMatches(keyTypes.rows, d.idColumn, resourceSqlType);
			checks.push(
				check(
					"db.keys",
					keysMatch,
					`Tenant and resource keys must be NOT NULL and match tenantSqlType (${tenantSqlType}) and resourceSqlType (${resourceSqlType})`,
				),
			);
			const names = pg.sharingTables(d);
			const children = [names.owner, names.member, names.invitation, names.idempotency].map((n) =>
				pg.quoteIdentifier([config.expectedSchema, n]),
			);
			const fks = await client.query(
				`SELECT DISTINCT conrelid FROM pg_constraint WHERE contype='f' AND convalidated AND confupdtype='r' AND confrelid=to_regclass($1) AND conrelid IN (SELECT to_regclass(n) FROM unnest($2::text[]) n)
AND ARRAY(SELECT attname::text FROM unnest(confkey) WITH ORDINALITY k(a,i) JOIN pg_attribute ON attrelid=confrelid AND attnum=k.a ORDER BY i)=$3::text[]
AND ARRAY(SELECT attname::text FROM unnest(conkey) WITH ORDINALITY k(a,i) JOIN pg_attribute ON attrelid=conrelid AND attnum=k.a ORDER BY i)=ARRAY['tenant_id','resource_id']`,
				[table, children, [d.tenantColumn, d.idColumn]],
			);
			checks.push(
				check(
					"db.foreign_keys",
					fks.rowCount === 4,
					"Live sharing foreign keys require ON UPDATE RESTRICT",
				),
			);
			const parts = typeof d.table === "string" ? d.table.split(".") : d.table;
			const profile = pg.hierarchyControlTables({
				schema: d.hierarchyControl?.schema ?? parts.at(-2) ?? config.expectedSchema,
				prefix: d.hierarchyControl?.prefix ?? "rolebook_control",
			});
			const relations = Object.values(profile.names).map((n) =>
				pg.quoteIdentifier([profile.profile.schema, n]),
			);
			const missing = await client.query(
				"SELECT count(*)::int AS n FROM unnest($1::text[]) n WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class t WHERE t.oid=to_regclass(n) AND t.relkind='r')",
				[relations],
			);
			checks.push(
				check("db.hierarchy", missing.rows[0].n === 0, "Required hierarchy tables exist"),
			);
			if (tenant !== undefined && keysMatch && missing.rows[0].n === 0) {
				const result = await client.query(
					`SELECT count(*)::text AS n FROM ${table} r WHERE r.${pg.quoteIdentifier([d.tenantColumn])}=$1 AND NOT EXISTS (SELECT 1 FROM ${pg.quoteIdentifier(profile.link)} h WHERE h.tenant_id=r.${pg.quoteIdentifier([d.tenantColumn])}::text AND h.resource_type=$2 AND h.resource_id=r.${pg.quoteIdentifier([d.idColumn])}::text)`,
					[tenant, d.resourceType],
				);
				checks.push(
					check("db.unplaced", result.rows[0].n === "0", `${result.rows[0].n} unplaced resources`),
				);
			}
		}
		return checks;
	} finally {
		await client.end();
	}
}

export async function storageChecks(
	io: CliIo,
	dir: string,
	path: string | undefined,
	tenant: string | undefined,
): Promise<DoctorCheck[]> {
	const config = await loadStorage(dir, path);
	const runtime: DoctorCheck = {
		id: "runtime.bindings",
		status: "skip",
		detail:
			"Persisted database observations only. Executor provenance, identity and fence bindings require application startup preflight. SQLite foreign_keys, synchronous and busy_timeout belong to each connection.",
	};
	try {
		return [
			...(config.dialect === "postgres"
				? await postgresChecks(config, io.env.ROLEBOOK_DATABASE_URL, tenant)
				: await sqliteChecks(config, dir)),
			runtime,
		];
	} catch {
		return [
			check(
				"db.catalog",
				false,
				"Database inspection failed. Verify the descriptor, connection and read permissions.",
			),
			runtime,
		];
	}
}
