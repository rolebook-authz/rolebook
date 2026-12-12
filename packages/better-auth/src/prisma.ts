/**
 * `@rolebook/better-auth/prisma`: Rolebook Sharing for a Better Auth that runs on Prisma ORM 7 over
 * PostgreSQL. Server only. `createPrismaPostgresAuthBinding()` builds Better Auth's official Prisma
 * adapter itself (provider `postgresql`, transactions on) and returns a branded binding: give
 * `binding.database` to `betterAuth({ database })` and the binding to
 * `createPrismaBetterAuthSharing({ storage: { pool, authBinding: binding } })`. The kit then proves,
 * at construction and again before any migration DDL, that the Prisma client and the pool reach the
 * same PostgreSQL database, and that the client's data model, its own model queries, the live
 * catalog and the pool role agree about Better Auth's user and member tables.
 *
 * Nothing here imports `@prisma/client`: the binding reads the generated client's runtime data
 * model and engine configuration, the same data model Better Auth's Prisma adapter reads.
 */
import type { PostgresResourceDescriptor } from "@rolebook/sharing-postgres";
import type { DBAdapterInstance } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { RolebookConfigurationError, refuse } from "./errors.js";
import type {
	BetterAuthSharingResources,
	CreateBetterAuthSharingOptions,
	PostgresStorage,
} from "./factory.js";
import {
	type OrmBindingInternals,
	type OrmModelMapping,
	type OrmProbe,
	type OrmProbeQuery,
	type OrmRelation,
	PRISMA_LABELS,
	registerOrmBinding,
} from "./orm-binding.js";
import { createOrmBetterAuthSharing } from "./orm-factory.js";
import { boundSql, hasSqlState, PROOF_GRACE_MS, proofTimeout } from "./orm-proof.js";
import {
	clipBytes,
	clipCodePoints,
	MAX_IDENTIFIER_BYTES,
	pgIdentifier,
	pgSchema,
} from "./pg-identifier.js";
import type { PostgresBetterAuthSharingKit } from "./postgres.js";
import { ACTIVITY_SQL, activityText, compiledSelect, recognizedSelect } from "./prisma-activity.js";
import { supportedPrismaVersion } from "./prisma-version.js";
import { quote, resolveTables } from "./tables.js";

/**
 * What `createPrismaPostgresAuthBinding()` returns. Pass `database` to `betterAuth({ database })`
 * and the binding itself to `createPrismaBetterAuthSharing({ storage: { pool, authBinding } })`.
 * The object is frozen and branded: the kit and `rolebook(kit)` accept only a binding that function
 * created.
 */
export interface PrismaPostgresAuthBinding {
	/**
	 * Better Auth's Prisma adapter (provider `postgresql`, transactions on). One stable function:
	 * each Better Auth instance that calls it gets its own freshly built official adapter.
	 */
	readonly database: DBAdapterInstance;
}

/** Better Auth's `modelName` and `fields` renames of one model, exactly as given to Better Auth. */
export interface PrismaModelRename<TField extends string> {
	readonly modelName?: string;
	readonly fields?: { readonly [K in TField]?: string };
}

export interface CreatePrismaPostgresAuthBindingOptions {
	/**
	 * The application's `PrismaClient` (Prisma ORM 7.10; tested with the `prisma-client` generator)
	 * for PostgreSQL over `@prisma/adapter-pg`, the client Better Auth uses for every
	 * request. Rolebook takes the physical user and member tables and columns from its generated data
	 * model (`@@map`, `@map`, `@@schema`, and the adapter's `schema` option). Refused: another
	 * provider or driver adapter, Prisma Accelerate, an extended client (`$extends`), a transaction
	 * client, a global `omit` on the user or member model, and a `userDefinedTypeParser`.
	 */
	readonly prisma: object;
	/** Better Auth's Prisma `usePlural`: client properties are model names with an `s`. */
	readonly usePlural?: boolean;
	/**
	 * The renames given to Better Auth, when any: `user` as `betterAuth({ user: { modelName, fields } })`,
	 * `member` as `organization({ schema: { member: { modelName, fields } } })`. `rolebook(kit)` checks
	 * them against Better Auth's resolved schema at init.
	 */
	readonly models?: {
		readonly user?: PrismaModelRename<"email" | "emailVerified" | "name">;
		readonly member?: PrismaModelRename<"organizationId" | "userId" | "role">;
	};
}

function mismatch(message: string): never {
	refuse("IDENTITY_SCHEMA_MISMATCH", message);
}

/** One field of a generated client's runtime data model. */
interface DataModelField {
	readonly name?: unknown;
	readonly kind?: unknown;
	readonly type?: unknown;
	readonly dbName?: unknown;
	readonly relationName?: unknown;
}

interface DataModelModel {
	readonly fields?: unknown;
	readonly dbName?: unknown;
	readonly schema?: unknown;
}

/** The parts of a Prisma 7 client (a proxy over the generated class) the binding reads. */
interface PrismaInternals {
	readonly [Symbol.toStringTag]?: unknown;
	readonly $queryRawUnsafe?: unknown;
	readonly $transaction?: unknown;
	readonly $extends?: unknown;
	readonly _clientVersion?: unknown;
	readonly _activeProvider?: unknown;
	readonly _extensions?: unknown;
	readonly _globalOmit?: unknown;
	readonly _runtimeDataModel?: unknown;
	readonly _engineConfig?: unknown;
}

/** Marks a Prisma interactive-transaction client (`tx`): its transaction scope. */
const TRANSACTION_SCOPE = Symbol.for("prisma.client.transaction.scope_context");

/** The only driver adapter Rolebook can reason about: `pg` pools, PostgreSQL wire protocol. */
const PRISMA_PG = "@prisma/adapter-pg";

/** What a client is checked for, and what the binding then reads from it. */
interface CheckedClient {
	readonly client: PrismaInternals;
	readonly models: Readonly<Record<string, DataModelModel>>;
	readonly enums: Readonly<Record<string, { readonly dbName?: unknown }>>;
	/** The schema of models without `@@schema`: the adapter's `schema` option, else `public`. */
	readonly defaultSchema: string;
	readonly globalOmit: Readonly<Record<string, unknown>> | undefined;
	/** The Prisma schema the client was generated from. */
	readonly inlineSchema: string;
	/** The driver adapter factory the client was built with. */
	readonly adapter: object;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A private field of the 7.10 client layout: it must exist (an own property, possibly unset); a
 * missing field means another layout, which Rolebook cannot read safely.
 */
function field(owner: object, key: string, what: string): unknown {
	if (!Object.hasOwn(owner, key))
		refuse(
			"ADAPTER_UNSUPPORTED",
			`this Prisma Client does not have the layout Rolebook reads (${what} is missing); use @prisma/client ~7.10.1`,
		);
	return (owner as Record<string, unknown>)[key];
}

function wrongShape(what: string): never {
	refuse(
		"ADAPTER_UNSUPPORTED",
		`this Prisma Client does not have the layout Rolebook reads (${what} has another shape); use @prisma/client ~7.10.1`,
	);
}

/**
 * Refuse a Prisma client Rolebook cannot rely on: not a Prisma ORM 7.10 client, a transaction
 * client, an extended client (`$extends` can rewrite any query or result; Accelerate and read
 * replicas are extensions), another provider, Prisma Accelerate (`accelerateUrl`), a driver adapter
 * other than `@prisma/adapter-pg`, or a `userDefinedTypeParser` (it maps values Better Auth reads,
 * while Rolebook reads stored ones). Every private field read is checked against the 7.10 layout:
 * a field that is missing or of another shape is refused, not read as unset.
 */
function checkClient(value: unknown): CheckedClient {
	if ((typeof value !== "object" && typeof value !== "function") || value === null)
		refuse("ADAPTER_UNSUPPORTED", "prisma must be a PrismaClient instance");
	const client = value as PrismaInternals;
	if (client[Symbol.toStringTag] !== "PrismaClient" || typeof client.$queryRawUnsafe !== "function")
		refuse("ADAPTER_UNSUPPORTED", "prisma must be a PrismaClient instance");
	if (
		(client as { readonly [TRANSACTION_SCOPE]?: unknown })[TRANSACTION_SCOPE] !== undefined ||
		typeof client.$extends !== "function"
	)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma is an interactive-transaction client (tx); pass the PrismaClient Better Auth uses for every request",
		);
	if (typeof client.$transaction !== "function")
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma cannot run interactive transactions; Better Auth's adapter and Rolebook's proofs need them",
		);
	// An extended client is a proxy with another layout: name it as what it is first.
	const extended = client._extensions;
	if (
		isRecord(extended) &&
		typeof extended.isEmpty === "function" &&
		(extended.isEmpty as () => unknown).call(extended) !== true
	)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma is an extended client ($extends): an extension can rewrite queries and results Better Auth relies on (Accelerate and read replicas are extensions); pass the client without extensions",
		);
	const version = field(client, "_clientVersion", "_clientVersion");
	if (!supportedPrismaVersion(version))
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma must be a Prisma ORM 7.10 client (@prisma/client >=7.10.1 <7.11.0, no pre-release); this one is ${typeof version === "string" ? version : "of an unknown version"}`,
		);
	const extensions = field(client, "_extensions", "_extensions");
	if (!isRecord(extensions) || typeof extensions.isEmpty !== "function") wrongShape("_extensions");
	if ((extensions.isEmpty as () => unknown).call(extensions) !== true)
		refuse("ADAPTER_UNSUPPORTED", "prisma is an extended client ($extends)");
	const provider = field(client, "_activeProvider", "_activeProvider");
	if (provider !== "postgresql")
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma must be a PostgreSQL client; its provider is ${String(provider)}`,
		);
	const engine = field(client, "_engineConfig", "_engineConfig");
	if (!isRecord(engine)) wrongShape("_engineConfig");
	if (field(engine, "accelerateUrl", "_engineConfig.accelerateUrl") !== undefined)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma connects through Prisma Accelerate (accelerateUrl): Rolebook cannot prove which database it reaches, and Accelerate may answer from a cache; use @prisma/adapter-pg",
		);
	const adapter = field(engine, "adapter", "_engineConfig.adapter");
	if (!isRecord(adapter))
		refuse("ADAPTER_UNSUPPORTED", "prisma has no driver adapter; use @prisma/adapter-pg");
	if (adapter.adapterName !== PRISMA_PG || adapter.provider !== "postgres")
		refuse(
			"ADAPTER_UNSUPPORTED",
			`prisma's driver adapter (${String(adapter.adapterName)}) is not supported for Sharing; use @prisma/adapter-pg over a pg pool or connection string`,
		);
	const pgOptions = field(adapter, "options", "the @prisma/adapter-pg options");
	if (pgOptions !== undefined && !isRecord(pgOptions))
		refuse("ADAPTER_UNSUPPORTED", "prisma's @prisma/adapter-pg options are not an object");
	const schemaOption = pgOptions?.schema;
	if (schemaOption !== undefined && (typeof schemaOption !== "string" || schemaOption.length === 0))
		refuse("ADAPTER_UNSUPPORTED", "prisma's @prisma/adapter-pg schema option is not a name");
	if (pgOptions?.userDefinedTypeParser !== undefined)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma's @prisma/adapter-pg has a userDefinedTypeParser: it maps values Better Auth reads, while Rolebook reads stored ones",
		);
	const dataModel = field(client, "_runtimeDataModel", "_runtimeDataModel");
	if (!isRecord(dataModel) || !isRecord(dataModel.models) || !isRecord(dataModel.enums))
		wrongShape("_runtimeDataModel");
	const inlineSchema = field(engine, "inlineSchema", "_engineConfig.inlineSchema");
	if (typeof inlineSchema !== "string" || !/\bdatasource\b/.test(inlineSchema))
		refuse(
			"ADAPTER_UNSUPPORTED",
			"this Prisma Client does not carry the Prisma schema it was generated from, which the collision check reads",
		);
	const omit = field(client, "_globalOmit", "_globalOmit");
	if (omit !== undefined && !isRecord(omit)) wrongShape("_globalOmit");
	return {
		inlineSchema,
		client,
		adapter,
		models: dataModel.models as Record<string, DataModelModel>,
		enums: dataModel.enums as Record<string, { readonly dbName?: unknown }>,
		defaultSchema: (schemaOption as string | undefined) ?? "public",
		globalOmit: omit as Record<string, unknown> | undefined,
	};
}

const USER_FIELDS = ["id", "email", "emailVerified", "name"] as const;
const MEMBER_FIELDS = ["id", "organizationId", "userId", "role"] as const;
/** The Prisma scalar type each field Rolebook reads must have. */
const PRISMA_TYPES: Readonly<Record<string, string>> = {
	id: "String",
	email: "String",
	emailVerified: "Boolean",
	name: "String",
	organizationId: "String",
	userId: "String",
	role: "String",
};

function renameOf(
	rename: PrismaModelRename<string> | undefined,
	model: string,
): { readonly modelName: string; readonly fields: Readonly<Record<string, string>> } {
	if (rename === undefined) return { modelName: model, fields: {} };
	if (typeof rename !== "object" || rename === null)
		refuse("INVALID_OPTIONS", `models.${model} must be an object`);
	const modelName = rename.modelName ?? model;
	if (typeof modelName !== "string" || modelName.length === 0)
		refuse("INVALID_OPTIONS", `models.${model}.modelName must be a non-empty string`);
	const fields: Record<string, string> = {};
	for (const [field, name] of Object.entries(rename.fields ?? {})) {
		if (typeof name !== "string" || name.length === 0)
			refuse("INVALID_OPTIONS", `models.${model}.fields.${field} must be a non-empty string`);
		fields[field] = name;
	}
	return { modelName, fields };
}

/**
 * The Prisma model behind client property `key`, as the generated client resolves `prisma[key]`:
 * the key with its first letter upper-cased, else the key itself.
 */
function prismaModelName(
	models: Readonly<Record<string, DataModelModel>>,
	key: string,
): string | undefined {
	const upper = key.replace(/^./, (c) => c.toUpperCase());
	if (Object.hasOwn(models, upper)) return upper;
	if (Object.hasOwn(models, key)) return key;
	return undefined;
}

function fieldsOf(model: DataModelModel): readonly DataModelField[] {
	return Array.isArray(model.fields) ? (model.fields as DataModelField[]) : [];
}

interface MappedModel<F extends string> {
	readonly mapping: OrmModelMapping;
	/** The Prisma model name (`User`). */
	readonly prismaModel: string;
	readonly table: { readonly schema: string; readonly name: string };
	readonly columns: Readonly<Record<F, string>>;
}

/**
 * One model's Prisma model, the Prisma field of each Better Auth field, and the physical names:
 * the model's `@@map` (else its name) in its `@@schema` (else the adapter's schema), and each
 * field's `@map` (else its name), exactly as the generated client's data model records them.
 */
function mapModel<F extends string>(
	checked: CheckedClient,
	model: "user" | "member",
	fields: readonly F[],
	rename: { readonly modelName: string; readonly fields: Readonly<Record<string, string>> },
	usePlural: boolean,
): MappedModel<F> {
	const key = usePlural ? `${rename.modelName}s` : rename.modelName;
	const prismaModel = prismaModelName(checked.models, key);
	if (prismaModel === undefined)
		mismatch(
			`the Prisma client has no model behind prisma.${key} (Better Auth's ${model} model); regenerate the client or pass the renames Better Auth uses`,
		);
	const definition = checked.models[prismaModel] as DataModelModel;
	const declared = fieldsOf(definition);
	const fieldKeys: Record<string, string> = {};
	const columns = {} as Record<F, string>;
	for (const field of fields) {
		// Better Auth never renames `id`; its adapter addresses it as `id`.
		const fieldKey = field === "id" ? "id" : (rename.fields[field] ?? field);
		const found = declared.find((candidate) => candidate.name === fieldKey);
		if (found === undefined || (found.kind !== "scalar" && found.kind !== "enum"))
			mismatch(
				`the Prisma model ${prismaModel} has no scalar field "${fieldKey}" (${model}.${field})`,
			);
		if (found.type !== PRISMA_TYPES[field])
			mismatch(
				`the Prisma field ${prismaModel}.${fieldKey} (${model}.${field}) is ${String(found.type)}, expected ${PRISMA_TYPES[field]}`,
			);
		const column = found.dbName ?? fieldKey;
		if (typeof column !== "string" || column.length === 0)
			mismatch(`the Prisma field ${prismaModel}.${fieldKey} has no column name`);
		fieldKeys[field] = fieldKey;
		columns[field] = column;
	}
	const name = definition.dbName ?? prismaModel;
	const schema = definition.schema ?? checked.defaultSchema;
	if (typeof name !== "string" || typeof schema !== "string")
		mismatch(`the Prisma model ${prismaModel} has no table name`);
	return {
		mapping: Object.freeze({ key, fieldKeys: Object.freeze(fieldKeys) }),
		prismaModel,
		table: { schema, name },
		columns,
	};
}

/**
 * A piece of Prisma schema text read once by {@link lexPsl}: `code` is the text with every comment
 * blanked out and the content of every string literal blanked out (its quotes kept), so a search
 * of `code` finds attributes, arguments and braces only where Prisma's parser reads them; `source`
 * is the same text with comments blanked out and string literals kept, offset for offset, from
 * which a literal found in `code` is read.
 */
interface PslText {
	readonly code: string;
	readonly source: string;
}

/** One top-level block of a Prisma schema. */
interface PslBlock {
	readonly kind: string;
	readonly name: string;
	readonly body: PslText;
}

/** Refuses schema text this reader cannot read the way Prisma's parser reads it. */
function unreadable(what: string): never {
	return mismatch(
		`the Prisma client's schema holds ${what}, which Rolebook cannot read with confidence; regenerate the client from a valid schema`,
	);
}

/**
 * Prisma's schema grammar (Prisma 7.10's parser): string literals are double-quoted on one line,
 * with backslash escapes; `//` and `///` comments run to the end of the line; `/* ... *\/`
 * comments do not nest and end at the first `*\/`. Outside string literals, a comment is blanked
 * out (newlines kept); inside one, nothing is a comment. An unterminated string literal or block
 * comment is refused.
 */
function lexPsl(schema: string): PslText {
	let code = "";
	let source = "";
	const blank = (text: string) => text.replace(/[^\n]/g, " ");
	for (let at = 0; at < schema.length;) {
		const char = schema[at] as string;
		if (char === '"') {
			let end = at + 1;
			while (end < schema.length && schema[end] !== '"' && schema[end] !== "\n")
				end += schema[end] === "\\" && schema[end + 1] !== "\n" ? 2 : 1;
			if (schema[end] !== '"') unreadable("an unterminated string literal");
			const literal = schema.slice(at, end + 1);
			code += `"${blank(literal.slice(1, -1))}"`;
			source += literal;
			at = end + 1;
		} else if (char === "/" && (schema[at + 1] === "/" || schema[at + 1] === "*")) {
			const line = schema[at + 1] === "/";
			const close = line ? schema.indexOf("\n", at) : schema.indexOf("*/", at + 2);
			if (!line && close === -1) unreadable("an unterminated block comment");
			const end = close === -1 ? schema.length : line ? close : close + 2;
			const comment = blank(schema.slice(at, end));
			code += comment;
			source += comment;
			at = end;
		} else {
			code += char;
			source += char;
			at += 1;
		}
	}
	return { code, source };
}

/** `text` from `start` to `end`, in both its views. */
function pslSlice(text: PslText, start: number, end: number): PslText {
	return { code: text.code.slice(start, end), source: text.source.slice(start, end) };
}

/** The lines of `text`, in both its views (comments and literals keep their line breaks). */
function pslLines(text: PslText): readonly PslText[] {
	const lines: PslText[] = [];
	let start = 0;
	for (const line of text.code.split("\n")) {
		lines.push(pslSlice(text, start, start + line.length));
		start += line.length + 1;
	}
	return lines;
}

/**
 * The top-level blocks of a Prisma schema: a block's body runs to its closing brace. A brace inside
 * a body (no model, view, enum, datasource or generator holds one) is refused, as the reader would
 * otherwise end the block at the wrong place.
 */
function pslBlocks(schema: string): readonly PslBlock[] {
	const text = lexPsl(schema);
	const blocks: PslBlock[] = [];
	const header = /(?:^|\n)[ \t]*([A-Za-z]+)[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\{/g;
	let match: RegExpExecArray | null = header.exec(text.code);
	while (match !== null) {
		const close = text.code.indexOf("}", header.lastIndex);
		const opens = text.code.indexOf("{", header.lastIndex);
		if (close === -1 || (opens !== -1 && opens < close))
			unreadable(`a ${match[1]} block ${match[2]} whose closing brace is not its first brace`);
		blocks.push({
			kind: match[1] as string,
			name: match[2] as string,
			body: pslSlice(text, header.lastIndex, close),
		});
		header.lastIndex = close + 1;
		match = header.exec(text.code);
	}
	return blocks;
}

/**
 * The string literal at the start of `text.code` from `at`, after optional whitespace: the decoded
 * value, else `undefined` when no string literal stands there.
 */
function literalFrom(text: PslText, at: number): string | undefined {
	const match = /^\s*"[^"\n]*"/.exec(text.code.slice(at));
	if (match === null) return undefined;
	const close = at + match[0].length - 1;
	return pslString(text.source.slice(text.code.lastIndexOf('"', close - 1) + 1, close));
}

/** The single-character escapes of a Prisma schema string literal and what each stands for. */
const PSL_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
});

/**
 * The value of a Prisma schema string literal's content, decoded as Prisma's schema parser decodes
 * it: `\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\uXXXX` (four hex digits; a high
 * surrogate only as the first half of a `\uXXXX\uXXXX` pair). Prisma refuses any other escape, a
 * short or braced `\u`, and a lone surrogate, so a schema holding one cannot have produced this
 * client: it is refused rather than read another way than Prisma Migrate reads it.
 */
function pslString(literal: string): string {
	let out = "";
	const invalid = (): never =>
		mismatch(
			`the Prisma client's schema holds a string literal Prisma's parser refuses ("${literal}"); regenerate the client from a valid schema`,
		);
	const hex = (at: number): number | undefined => {
		const digits = literal.slice(at, at + 4);
		return /^[0-9A-Fa-f]{4}$/.test(digits) ? Number.parseInt(digits, 16) : undefined;
	};
	for (let at = 0; at < literal.length; at++) {
		const char = literal[at] as string;
		if (char !== "\\") {
			out += char;
			continue;
		}
		const next = literal[at + 1];
		if (next === undefined) invalid();
		const simple = Object.hasOwn(PSL_ESCAPES, next as string)
			? PSL_ESCAPES[next as string]
			: undefined;
		if (simple !== undefined) {
			out += simple;
			at += 1;
			continue;
		}
		if (next !== "u") invalid();
		const unit = hex(at + 2);
		if (unit === undefined || (unit >= 0xdc00 && unit <= 0xdfff)) invalid();
		if ((unit as number) >= 0xd800 && (unit as number) <= 0xdbff) {
			const low = literal.slice(at + 6, at + 8) === "\\u" ? hex(at + 8) : undefined;
			if (low === undefined || low < 0xdc00 || low > 0xdfff) invalid();
			out += String.fromCharCode(unit as number, low as number);
			at += 11;
		} else {
			out += String.fromCharCode(unit as number);
			at += 5;
		}
	}
	return out;
}

/**
 * Where attribute `@name(` or `@@name(` opens in `text` outside string literals and comments: the
 * index just after its parenthesis, else `undefined`. A second one is refused (Prisma allows each
 * of these attributes once per field or block).
 */
function attributeOpen(text: PslText, attribute: string): number | undefined {
	const found = [...text.code.matchAll(new RegExp(String.raw`(?<![@\w.])${attribute}\s*\(`, "g"))];
	if (found.length > 1) unreadable(`attribute ${attribute} more than once in one place`);
	const match = found[0];
	return match === undefined ? undefined : match.index + match[0].length;
}

/**
 * The name attribute `@name(...)` or `@@name(...)` gives in `text`: its first argument, a string
 * literal, optionally spelt `name: "..."`. The attribute with any other first argument is refused.
 */
function attributeName(text: PslText, attribute: string): string | undefined {
	const open = attributeOpen(text, attribute);
	if (open === undefined) return undefined;
	const named = /^\s*name\s*:/.exec(text.code.slice(open));
	const value = literalFrom(text, open + (named?.[0].length ?? 0));
	return value ?? unreadable(`attribute ${attribute} without a string literal as its name`);
}

/** The suffixes Prisma appends to a table and its columns for its default PostgreSQL names. */
const PRISMA_SUFFIXES = Object.freeze(["_key", "_idx", "_fkey", "_seq"]);

/** One object (relation) field of a model: one side of a relation. */
interface RelationSide {
	/** The Prisma model the field is on. */
	readonly model: string;
	readonly field: string;
	/** The Prisma model the field points to, when known. */
	readonly target: string | undefined;
	readonly relation: string;
	/** Whether the field is a list (`Tag[]`); `undefined` when the schema text does not show it. */
	readonly list: boolean | undefined;
}

/** Prisma's order of model names: by UTF-16 code unit (`Date` before `cherry`). */
function byCodeUnit(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The object fields the schema text declares, on every model block, `@@ignore` ones included (the
 * generated data model leaves those out): each field whose type is another model block, with its
 * relation name, `@relation("...")` or `@relation(name: "...")`, else Prisma's default
 * `<A>To<B>` of the two model names in Prisma's order, and whether it is a list.
 */
function textRelationSides(blocks: readonly PslBlock[]): readonly RelationSide[] {
	const models = new Set(blocks.filter((block) => block.kind === "model").map((b) => b.name));
	const sides: RelationSide[] = [];
	for (const block of blocks) {
		if (block.kind !== "model") continue;
		for (const line of pslLines(block.body)) {
			const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?/.exec(
				line.code,
			);
			if (match === null || !models.has(match[2] as string)) continue;
			const target = match[2] as string;
			const pair = [block.name, target].sort(byCodeUnit);
			sides.push({
				model: block.name,
				field: match[1] as string,
				target,
				relation: relationNameOf(line) ?? `${pair[0]}To${pair[1]}`,
				list: match[3] !== undefined,
			});
		}
	}
	return sides;
}

/**
 * The relation name a field line's `@relation(...)` gives: its first argument when that is a
 * string, else its `name:` argument wherever it stands (`@relation(fields: [...], name: "x")`).
 */
function relationNameOf(line: PslText): string | undefined {
	const open = attributeOpen(line, "@relation");
	if (open === undefined) return undefined;
	const close = line.code.indexOf(")", open);
	if (close === -1) unreadable("attribute @relation without its closing parenthesis");
	const args = pslSlice(line, open, close);
	const first = literalFrom(args, 0);
	if (first !== undefined) return first;
	const names = [...args.code.matchAll(/(?:^|,)\s*name\s*:/g)];
	if (names.length === 0) return undefined;
	const name =
		names.length === 1
			? literalFrom(
					args,
					(names[0] as RegExpExecArray).index + (names[0] as RegExpExecArray)[0].length,
				)
			: undefined;
	return name ?? unreadable("attribute @relation whose name: argument is not one string literal");
}

/**
 * What the application's Prisma schema creates by name, for the collision check, schema-qualified:
 *
 * - each model's table (`@@map`, else its name, in `@@schema`, else the adapter's schema), also
 *   for a model with `@@ignore` (Prisma Migrate still manages its table), with its columns, from
 *   which Prisma derives its default index, key, foreign key and sequence names
 *   (`<table>_<columns>_key`, `_idx`, `_fkey`, `<table>_pkey`, the part before the suffix cut to
 *   the last whole character that fits 63 bytes; and the `<table>_<column>_seq` PostgreSQL names
 *   a `serial` column's sequence);
 * - each view, and each enum's type (`kind: "type"`: it collides only with a table's row type);
 * - each implicit many-to-many table (`_<relation name>`, which Prisma 7.10 leaves whole and
 *   PostgreSQL clips to 63 bytes), with its `_AB_pkey`, `_AB_unique` and `_B_index` indexes (Prisma
 *   7.10 keeps the first 55 characters, 53 for `_AB_unique`, of `_<relation name>` before the
 *   suffix, and PostgreSQL clips the result to 63 bytes) and its `_A_fkey` and `_B_fkey` foreign
 *   keys (the first 56 bytes before the suffix; Prisma 7.10 fails when byte 56 falls inside a
 *   character, which is modelled as the cut before it, which only refuses more): only a relation whose two
 *   fields are both lists (`Tag[]` on each side, so no explicit relation model holds the foreign
 *   keys). A relation is one relation name between one pair of models (Prisma allows a name to be
 *   reused by unrelated pairs), from the generated data model and, for models and fields it leaves
 *   out (`@@ignore`), from the schema text. Prisma puts the table in the schema of the pair's first
 *   model in its order (`Date` before `cherry`); when that is not known, it collides in any schema.
 *   A relation whose list-ness the schema text does not show is counted,
 *   which only refuses more;
 * - each `map:` argument (an explicit index, key or constraint name), in its model's schema.
 *
 * Names come from declared blocks and from `@@map`, `@map` and `map:` arguments only, never from
 * another string literal (a `@default("...")`) or a comment.
 */
function relationsOf(checked: CheckedClient): readonly OrmRelation[] {
	const relations: OrmRelation[] = [];
	const add = (relation: OrmRelation) => relations.push(Object.freeze(relation));
	const table = (schema: string, name: string, columns: readonly string[]) =>
		add({
			schema,
			name,
			derived: Object.freeze({ columns: Object.freeze(columns), suffixes: PRISMA_SUFFIXES }),
		});
	const manyToMany = (relation: string, schema: string | undefined) => {
		const base = `_${relation}`;
		add({
			schema,
			name: pgIdentifier(base),
			derived: Object.freeze({ columns: Object.freeze(["A", "B"]), suffixes: PRISMA_SUFFIXES }),
		});
		// Prisma 7.10's own cuts (read from the SQL `prisma migrate diff` writes); PostgreSQL then
		// clips each name to 63 bytes.
		for (const suffix of ["_AB_pkey", "_AB_unique", "_B_index"])
			add({
				schema,
				name: pgIdentifier(
					`${clipCodePoints(base, MAX_IDENTIFIER_BYTES - suffix.length)}${suffix}`,
				),
			});
		for (const suffix of ["_A_fkey", "_B_fkey"])
			add({
				schema,
				name: pgIdentifier(`${clipBytes(base, MAX_IDENTIFIER_BYTES - suffix.length)}${suffix}`),
			});
	};
	const blocks = pslBlocks(checked.inlineSchema);
	const textSchemas = new Map<string, string>();
	for (const block of blocks)
		if (block.kind === "model")
			textSchemas.set(block.name, attributeName(block.body, "@@schema") ?? checked.defaultSchema);
	const schemaOf = (model: string): string | undefined => {
		const runtime = Object.hasOwn(checked.models, model)
			? checked.models[model]?.schema
			: undefined;
		if (typeof runtime === "string") return runtime;
		return Object.hasOwn(checked.models, model) ? checked.defaultSchema : textSchemas.get(model);
	};
	const textSides = textRelationSides(blocks);
	const listOf = new Map(textSides.map((side) => [`${side.model}.${side.field}`, side.list]));
	// Every side, keyed by relation name and its pair of models: from the generated data model, and
	// from the schema text for each field the data model leaves out.
	const relationSides = new Map<string, RelationSide[]>();
	const seen = new Set<string>();
	const addSide = (side: RelationSide) => {
		seen.add(`${side.model}.${side.field}`);
		const pair =
			side.target === undefined ? [side.model, "?"] : [side.model, side.target].sort(byCodeUnit);
		const key = JSON.stringify([side.relation, ...pair]);
		const entry = relationSides.get(key) ?? [];
		entry.push(side);
		relationSides.set(key, entry);
	};
	// The generated data model: what the client itself maps.
	for (const [name, model] of Object.entries(checked.models)) {
		const dbName = model.dbName ?? name;
		const schema = model.schema ?? checked.defaultSchema;
		const fields = fieldsOf(model);
		const columns = fields
			.filter((field) => field.kind === "scalar" || field.kind === "enum")
			.map((field) => field.dbName ?? field.name)
			.filter((column): column is string => typeof column === "string");
		if (typeof dbName === "string" && typeof schema === "string") table(schema, dbName, columns);
		for (const field of fields)
			if (
				field.kind === "object" &&
				typeof field.relationName === "string" &&
				typeof field.name === "string"
			)
				addSide({
					model: name,
					field: field.name,
					target: typeof field.type === "string" ? field.type : undefined,
					relation: field.relationName,
					list: listOf.get(`${name}.${field.name}`),
				});
	}
	for (const side of textSides) if (!seen.has(`${side.model}.${side.field}`)) addSide(side);
	for (const entry of relationSides.values()) {
		// Provably not many-to-many: exactly two sides, one of them shown to be a single object.
		if (entry.length === 2 && entry.some((side) => side.list === false)) continue;
		const models = new Set<string>();
		for (const side of entry) {
			models.add(side.model);
			if (side.target !== undefined) models.add(side.target);
		}
		// Without both models known, its schema is not known: it then collides in any schema.
		const known = entry.every((side) => side.target !== undefined);
		manyToMany(
			(entry[0] as RelationSide).relation,
			known ? schemaOf([...models].sort(byCodeUnit)[0] as string) : undefined,
		);
	}
	// The schema text: blocks the data model may leave out (`@@ignore` models, views, enums) and
	// explicit names.
	for (const block of blocks) {
		if (block.kind !== "model" && block.kind !== "view" && block.kind !== "enum") continue;
		const schema = attributeName(block.body, "@@schema") ?? checked.defaultSchema;
		const name = attributeName(block.body, "@@map") ?? block.name;
		if (block.kind === "enum") {
			add({ schema, name, kind: "type" });
			continue;
		}
		const columns: string[] = [];
		for (const line of pslLines(block.body)) {
			const fieldMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_]/.exec(line.code);
			if (fieldMatch !== null)
				columns.push(attributeName(line, "@map") ?? (fieldMatch[1] as string));
			for (const explicit of line.code.matchAll(/(?<![\w.])map\s*:/g))
				add({
					schema,
					name:
						literalFrom(line, explicit.index + explicit[0].length) ??
						unreadable("a map: argument that is not a string literal"),
				});
		}
		if (block.kind === "view") add({ schema, name });
		else table(schema, name, columns);
	}
	return Object.freeze(relations);
}

/** A global `omit` on a mapped model hides fields from every one of Better Auth's reads. */
function checkOmit(checked: CheckedClient, mapped: MappedModel<string>): void {
	const omit = checked.globalOmit;
	if (omit === undefined) return;
	const property = mapped.prismaModel.replace(/^./, (c) => c.toLowerCase());
	for (const key of new Set([property, mapped.mapping.key])) {
		const entry = Object.hasOwn(omit, key) ? omit[key] : undefined;
		if (
			typeof entry === "object" &&
			entry !== null &&
			Object.values(entry).some((omitted) => omitted === true)
		)
			refuse(
				"ADAPTER_UNSUPPORTED",
				`prisma omits fields of ${mapped.prismaModel} globally (omit): Better Auth's reads of Better Auth's ${mapped.mapping.key} rows would lack them`,
			);
	}
}

/** Raw SQL through the client: `$queryRawUnsafe` with positional values. */
interface RawClient {
	$queryRawUnsafe(text: string, ...values: unknown[]): Promise<unknown>;
}

interface TransactionClient extends RawClient {
	readonly [model: string]: unknown;
}

interface Transacts {
	$transaction<T>(
		run: (tx: TransactionClient) => Promise<T>,
		options?: {
			readonly maxWait?: number;
			readonly timeout?: number;
			readonly isolationLevel?: string;
		},
	): Promise<T>;
}

function rowsOf(result: unknown): readonly Readonly<Record<string, unknown>>[] {
	if (Array.isArray(result)) return result as Record<string, unknown>[];
	throw new Error("the Prisma client returned no rows array");
}

/**
 * A Prisma transaction of the startup checks, bounded by the budget left (`ms`): Prisma abandons
 * starting it after `maxWait` (and rolls back a `BEGIN` its driver answers later), and ends it
 * client-side `PROOF_GRACE_MS` after `timeout`'s budget; the server bounds it from its first
 * statement (`boundSql`).
 */
function transactionOptions(ms: number): { readonly maxWait: number; readonly timeout: number } {
	const bound = Math.max(1, Math.ceil(ms));
	return { maxWait: bound, timeout: bound + PROOF_GRACE_MS };
}

function probeOf(client: PrismaInternals): OrmProbe {
	const bind =
		(handle: RawClient): OrmProbeQuery =>
		async (text, values = []) =>
			rowsOf(await handle.$queryRawUnsafe(text, ...values));
	return Object.freeze({
		query: bind(client as unknown as RawClient),
		transaction: <T>(run: (query: OrmProbeQuery) => Promise<T>, ms = proofTimeout()): Promise<T> =>
			(client as unknown as Transacts).$transaction((tx) => run(bind(tx)), transactionOptions(ms)),
	});
}

/** The tables (not indexes, not catalogs) the current transaction holds a relation lock on. */
const LOCKED_TABLES_SQL = `SELECT l.relation::text AS oid FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.granted
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)`;
/** The partitions of a partitioned table (none for a plain table): a query on it may lock them too. */
const PARTITIONS_SQL = "SELECT relid::oid::text AS oid FROM pg_partition_tree($1::oid::regclass)";
/**
 * The most connections the Prisma client's `pg` pool opens: `max` of the pool given to `PrismaPg`,
 * or of the configuration it builds one from (`pg`'s default, 10, when unset).
 */
function poolMax(adapter: object): number {
	const { externalPool, config } = adapter as {
		readonly externalPool?: { readonly options?: { readonly max?: unknown } } | null;
		readonly config?: { readonly max?: unknown } | null;
	};
	const max = externalPool?.options?.max ?? config?.max ?? 10;
	return typeof max === "number" ? max : 10;
}

/**
 * Prove through the Prisma client itself that Better Auth's model queries read the tables and
 * columns Rolebook checked, independently of the rows they hold: in one read-only Prisma
 * transaction, each model's `findFirst` takes a relation lock on exactly that table (by OID,
 * partitions aside), and for each field Rolebook reads, the SQL Prisma compiled for a `findFirst`
 * selecting that field names exactly the mapped schema-qualified table, the mapped `id` column and
 * the mapped column. The SQL is read from `pg_stat_activity` (the transaction's backend sits idle in
 * the transaction, showing the last statement it ran) through `storage.pool` on the database just
 * proven the same, or, when the pool's role may not see that backend's statement, by an autocommit
 * query of the same client (its own role), which needs a second Prisma connection: with one, that
 * case is refused at once rather than left to wait. A statement of a shape Prisma 7.10 does not
 * compile is refused as unrecognized, apart from a statement that names other columns.
 */
function verifierOf(
	client: PrismaInternals,
	adapter: object,
	user: MappedModel<(typeof USER_FIELDS)[number]>,
	member: MappedModel<(typeof MEMBER_FIELDS)[number]>,
): NonNullable<OrmBindingInternals["verifyModels"]> {
	const version = String((client as { readonly _clientVersion?: unknown })._clientVersion);
	return async (tables, ms, onPool) => {
		const checks = [
			{ what: "user", mapped: user as MappedModel<string>, oid: tables.user },
			{ what: "member", mapped: member as MappedModel<string>, oid: tables.member },
		];
		try {
			await (client as unknown as Transacts).$transaction(async (tx) => {
				await tx.$queryRawUnsafe(boundSql(ms));
				await tx.$queryRawUnsafe("SET TRANSACTION READ ONLY");
				const pid = Number(
					rowsOf(await tx.$queryRawUnsafe("SELECT pg_backend_pid() AS pid"))[0]?.pid,
				);
				/**
				 * The statement this transaction's backend last ran. Read first through storage.pool
				 * (the same database, proven), so the Prisma pool's other connections are not needed;
				 * when the pool's role may not see that backend's statement, through the Prisma
				 * client itself (its own role), which needs a second Prisma connection.
				 */
				const compiled = async (): Promise<string> => {
					// A transaction keeps one statistics snapshot: drop it to see the latest statement.
					await onPool("SELECT pg_stat_clear_snapshot()");
					let seen = activityText((await onPool(ACTIVITY_SQL, [pid]))[0]);
					if (seen.kind === "hidden") {
						if (poolMax(adapter) < 2)
							mismatch(
								"storage.pool's role cannot read the Prisma client's statements in pg_stat_activity, and the Prisma client's pool has one connection: use one role for both (or grant storage.pool's role pg_read_all_stats), or give the Prisma pool at least two connections",
							);
						seen = activityText(
							rowsOf(await (client as unknown as RawClient).$queryRawUnsafe(ACTIVITY_SQL, pid))[0],
						);
					}
					switch (seen.kind) {
						case "text":
							return seen.sql;
						case "disabled":
							return mismatch(
								"track_activities is off for the Prisma client's sessions, so Rolebook cannot read the SQL the Prisma client runs; turn it on (the PostgreSQL default)",
							);
						case "hidden":
							return mismatch(
								"neither storage.pool's role nor the Prisma client's role can read the Prisma client's statements in pg_stat_activity (Rolebook proves the column mapping from them)",
							);
						case "truncated":
							return mismatch(
								`the SQL the Prisma client runs is longer than track_activity_query_size (${seen.size} bytes), so Rolebook cannot read it whole; raise track_activity_query_size`,
							);
						default:
							return mismatch("the Prisma client's transaction backend is not in pg_stat_activity");
					}
				};
				const locked = async () =>
					new Set(
						rowsOf(await tx.$queryRawUnsafe(LOCKED_TABLES_SQL)).map((row) => String(row.oid)),
					);
				for (const { what, mapped, oid } of checks) {
					const delegate = tx[mapped.mapping.key] as
						| { findFirst(args: unknown): Promise<unknown> }
						| undefined;
					if (delegate === undefined || typeof delegate.findFirst !== "function")
						mismatch(`the Prisma client has no model delegate prisma.${mapped.mapping.key}`);
					const fields = Object.entries(mapped.mapping.fieldKeys);
					const idKey = mapped.mapping.fieldKeys.id ?? "id";
					const columns = mapped.columns as Record<string, string>;
					const table = `${quote(mapped.table.schema)}.${quote(mapped.table.name)}`;
					const before = await locked();
					// A key no row has: the query reads nothing, but locks the table it reads.
					const missing = crypto.randomUUID();
					await delegate.findFirst({
						where: { [idKey]: missing },
						select: Object.fromEntries(fields.map(([, key]) => [key, true])),
					});
					const added = [...(await locked())].filter((relation) => !before.has(relation));
					const partitions = new Set([
						oid,
						...rowsOf(await tx.$queryRawUnsafe(PARTITIONS_SQL, oid)).map((row) => String(row.oid)),
					]);
					if (!added.includes(oid) || added.some((relation) => !partitions.has(relation)))
						mismatch(
							`Better Auth's ${what} model (prisma.${mapped.mapping.key}) reads another table than ${table} through the Prisma client`,
						);
					for (const [field, key] of fields) {
						await delegate.findFirst({ where: { [idKey]: missing }, select: { [key]: true } });
						const sql = await compiled();
						if (!recognizedSelect(sql))
							mismatch(
								`Prisma ${version} compiled a statement of a shape Rolebook does not recognize for prisma.${mapped.mapping.key}.findFirst, so it cannot prove the column mapping (the proof is tied to the SQL shape of the Prisma releases Rolebook supports); Prisma ran: ${sql}`,
							);
						if (
							!compiledSelect(
								sql,
								table,
								quote(columns.id as string),
								quote(columns[field] as string),
							)
						)
							mismatch(
								`Better Auth's ${what}.${field} (prisma.${mapped.mapping.key}.${key}) is not read from ${table}.${quote(columns[field] as string)} through the Prisma client; Prisma ran: ${sql}`,
							);
					}
				}
			}, transactionOptions(ms));
		} catch (error) {
			if (error instanceof RolebookConfigurationError) throw error;
			if (hasSqlState(error, "57014")) throw error;
			mismatch(
				`Better Auth's user or member model cannot be read through the Prisma client as mapped: ${(error as Error)?.message ?? String(error)}`,
			);
		}
	};
}

/**
 * The driver adapter's provenance, checked once the kit is built: it must be an instance of
 * `PrismaPg` from the `@prisma/adapter-pg` this package resolves (loaded only here, lazily), at a
 * supported version. The client itself is a proxy over plain objects, so its own provenance cannot be
 * checked: the application process is trusted for the objects it passes (docs/SECURITY_MODEL.md).
 */
async function admitAdapter(adapter: object): Promise<void> {
	const classes: unknown[] = [];
	let manifest: { readonly name?: unknown; readonly version?: unknown } | undefined;
	try {
		classes.push((await import("@prisma/adapter-pg")).PrismaPg);
		const [{ createRequire }, { readFileSync }, { dirname, join }] = await Promise.all([
			import("node:module"),
			import("node:fs"),
			import("node:path"),
		]);
		const require = createRequire(import.meta.url);
		// The CommonJS build of the same package: an application that require()s it holds a
		// PrismaPg of that class.
		classes.push((require("@prisma/adapter-pg") as { readonly PrismaPg?: unknown }).PrismaPg);
		const main = require.resolve("@prisma/adapter-pg");
		manifest = JSON.parse(readFileSync(join(dirname(main), "..", "package.json"), "utf8"));
	} catch (error) {
		refuse(
			"ADAPTER_UNSUPPORTED",
			`@prisma/adapter-pg cannot be loaded next to @rolebook/better-auth: ${(error as Error)?.message ?? String(error)}`,
		);
	}
	if (
		manifest?.name !== PRISMA_PG ||
		!classes.some((PrismaPg) => typeof PrismaPg === "function" && adapter instanceof PrismaPg)
	)
		refuse(
			"ADAPTER_UNSUPPORTED",
			"prisma's driver adapter is not a PrismaPg of the @prisma/adapter-pg installed with @rolebook/better-auth (its ES module or CommonJS build); build the client with new PrismaPg(...) from that copy of the package",
		);
	if (!supportedPrismaVersion(manifest.version))
		refuse(
			"ADAPTER_UNSUPPORTED",
			`@prisma/adapter-pg must be >=7.10.1 <7.11.0 (no pre-release); the installed one is ${String(manifest.version)}`,
		);
}

/**
 * Build Better Auth's Prisma adapter for PostgreSQL (provider `postgresql`, transactions on) over
 * `prisma`, and return it inside a branded binding. Nothing here touches the database:
 * `createPrismaBetterAuthSharing()` runs the same-database proof, the catalog checks and the model
 * query checks. Refused (`RolebookConfigurationError`): anything but a Prisma ORM 7 PostgreSQL
 * client over `@prisma/adapter-pg` without extensions, a transaction client, Accelerate, a global
 * `omit` on the user or member model or a `userDefinedTypeParser` (`ADAPTER_UNSUPPORTED`); a
 * malformed option (`INVALID_OPTIONS`); a data model without Better Auth's user or member model or
 * one of the fields Rolebook reads, or user and member tables in different schemas
 * (`IDENTITY_SCHEMA_MISMATCH`). Better Auth's native joins (`advanced.database.joins`) are refused at
 * `rolebook(kit)` init.
 */
export function createPrismaPostgresAuthBinding(
	options: CreatePrismaPostgresAuthBindingOptions,
): PrismaPostgresAuthBinding {
	if (typeof options !== "object" || options === null)
		refuse("INVALID_OPTIONS", "options are required");
	// One read of every option.
	const o = { ...options };
	const checked = checkClient(o.prisma);
	if (o.usePlural !== undefined && typeof o.usePlural !== "boolean")
		refuse("INVALID_OPTIONS", "usePlural must be a boolean");
	const usePlural = o.usePlural === true;
	const models = o.models ?? {};
	if (typeof models !== "object" || models === null)
		refuse("INVALID_OPTIONS", "models must be an object");
	const userRename = renameOf(models.user, "user");
	const memberRename = renameOf(models.member, "member");
	const user = mapModel(checked, "user", USER_FIELDS, userRename, usePlural);
	const member = mapModel(checked, "member", MEMBER_FIELDS, memberRename, usePlural);
	if (user.prismaModel === member.prismaModel)
		mismatch(`Better Auth's user and member models are the same Prisma model ${user.prismaModel}`);
	for (const mapped of [user, member] as const) {
		checkOmit(checked, mapped as MappedModel<string>);
	}
	// Compared as PostgreSQL stores the names (a lone surrogate is IDENTITY_SCHEMA_MISMATCH).
	if (pgSchema(user.table.schema) !== pgSchema(member.table.schema))
		mismatch("Better Auth's user and member tables must be in the same PostgreSQL schema");
	let tables: ReturnType<typeof resolveTables>;
	try {
		tables = resolveTables({
			schema: user.table.schema,
			user: user.table.name,
			member: member.table.name,
			fields: {
				userId: user.columns.id,
				userEmail: user.columns.email,
				userEmailVerified: user.columns.emailVerified,
				userName: user.columns.name,
				memberId: member.columns.id,
				memberOrganizationId: member.columns.organizationId,
				memberUserId: member.columns.userId,
				memberRole: member.columns.role,
			},
		});
	} catch (error) {
		mismatch(
			`a Better Auth user or member table or column name is not a plain SQL identifier: ${(error as Error).message}`,
		);
	}
	const client = checked.client;
	const config = Object.freeze({
		provider: "postgresql" as const,
		usePlural,
		// Better Auth's multi-row writes (an organization and its owner member, ...) are atomic.
		transaction: true,
	});
	// One stable function for `rolebook(kit)` to recognise, but a fresh official adapter for every
	// Better Auth instance that calls it: the official factory keeps the last caller's options for
	// its transactions, so a shared one would let a second instance redirect the first's writes.
	const database = ((adapterOptions: unknown) =>
		(prismaAdapter(client as never, config) as (o: unknown) => unknown)(
			adapterOptions,
		)) as unknown as PrismaPostgresAuthBinding["database"];
	const binding: PrismaPostgresAuthBinding = Object.freeze({ database });
	registerOrmBinding(
		binding,
		Object.freeze({
			kind: "prisma" as const,
			labels: PRISMA_LABELS,
			database,
			probe: probeOf(client),
			usePlural,
			tables,
			user: user.mapping,
			member: member.mapping,
			relations: relationsOf(checked),
			verifyModels: verifierOf(client, checked.adapter, user, member),
			admit: () => admitAdapter(checked.adapter),
		}),
	);
	return binding;
}

/**
 * PostgreSQL storage for a Better Auth on Prisma. `authBinding` comes from
 * `createPrismaPostgresAuthBinding()` and its `database` is what `betterAuth({ database })`
 * receives. `pool` is a `pg` pool to the same database: the kit builds its own executor over it
 * (`createPgExecutor(pool)`). Each property is read once, when the kit is built.
 */
export interface PrismaPostgresStorage {
	readonly dialect?: "postgres";
	readonly pool: object;
	readonly authBinding: PrismaPostgresAuthBinding;
	readonly policyStore?: PostgresStorage["policyStore"];
}

export type CreatePrismaBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<
	CreateBetterAuthSharingOptions<TResources>,
	"storage" | "descriptors" | "betterAuthTables" | "teams" | "delegated"
> & {
	readonly storage: PrismaPostgresStorage;
	/** One `@rolebook/sharing-postgres` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: PostgresResourceDescriptor };
	/**
	 * Not available on a Prisma kit: delegated operations need `createBetterAuthSharing()` over Better
	 * Auth's built-in Kysely database on PostgreSQL. A value is also refused at runtime
	 * (`INVALID_OPTIONS`).
	 */
	readonly delegated?: never;
};

/**
 * The Sharing kit for a Better Auth on Prisma over PostgreSQL. Reads `storage.pool`,
 * `storage.authBinding` and `storage.policyStore` once, builds `createPgExecutor(pool)`, and before
 * returning proves that the binding's Prisma client and `pool` reach the same database
 * (`DATABASE_MISMATCH`), and that Better Auth's user and member tables match the catalog, the pool
 * role's privileges and the Prisma client's own model queries (`IDENTITY_SCHEMA_MISMATCH`);
 * `migrations.apply()` repeats all of it on the same pool before any DDL. Teams,
 * `betterAuthTables` and an `executor` are refused (`INVALID_OPTIONS`), and so is a Drizzle binding
 * (`ADAPTER_UNSUPPORTED`).
 */
export async function createPrismaBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePrismaBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>> {
	return createOrmBetterAuthSharing<TResources>(options, PRISMA_LABELS);
}
