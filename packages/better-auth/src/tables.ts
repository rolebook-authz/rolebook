/**
 * Where Better Auth keeps its `user`, `member`, `team` and `teamMember` rows. Defaults are Better
 * Auth's own model and field names; override them when the application renamed models or fields
 * (Better Auth `modelName` / `fieldName` options) or keeps them in another PostgreSQL schema.
 */
export interface BetterAuthTables {
	/** PostgreSQL schema holding Better Auth's tables. Not supported on SQLite. */
	readonly schema?: string;
	readonly user?: string;
	readonly member?: string;
	readonly team?: string;
	readonly teamMember?: string;
	readonly fields?: {
		readonly memberId?: string;
		readonly memberOrganizationId?: string;
		readonly memberUserId?: string;
		readonly memberRole?: string;
		readonly userId?: string;
		readonly userEmail?: string;
		readonly userEmailVerified?: string;
		readonly userName?: string;
	};
}

export interface ResolvedBetterAuthTables {
	readonly schema: string | undefined;
	readonly user: string;
	readonly member: string;
	readonly memberId: string;
	readonly memberOrganizationId: string;
	readonly memberUserId: string;
	readonly memberRole: string;
	readonly userId: string;
	readonly userEmail: string;
	readonly userEmailVerified: string;
	readonly userName: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function name(value: unknown, what: string): string {
	if (typeof value !== "string" || !NAME.test(value)) {
		throw new TypeError(`${what} must be a SQL identifier of 1 to 63 letters, digits or "_"`);
	}
	return value;
}

export function resolveTables(tables: BetterAuthTables | undefined): ResolvedBetterAuthTables {
	const t = tables ?? {};
	const f = t.fields ?? {};
	return Object.freeze({
		schema: t.schema === undefined ? undefined : name(t.schema, "betterAuthTables.schema"),
		user: name(t.user ?? "user", "betterAuthTables.user"),
		member: name(t.member ?? "member", "betterAuthTables.member"),
		memberId: name(f.memberId ?? "id", "betterAuthTables.fields.memberId"),
		memberOrganizationId: name(
			f.memberOrganizationId ?? "organizationId",
			"betterAuthTables.fields.memberOrganizationId",
		),
		memberUserId: name(f.memberUserId ?? "userId", "betterAuthTables.fields.memberUserId"),
		memberRole: name(f.memberRole ?? "role", "betterAuthTables.fields.memberRole"),
		userId: name(f.userId ?? "id", "betterAuthTables.fields.userId"),
		userEmail: name(f.userEmail ?? "email", "betterAuthTables.fields.userEmail"),
		userEmailVerified: name(
			f.userEmailVerified ?? "emailVerified",
			"betterAuthTables.fields.userEmailVerified",
		),
		userName: name(f.userName ?? "name", "betterAuthTables.fields.userName"),
	});
}

/** A table as the SQL adapters' `QualifiedIdentifier`: `[schema, table]` or `table`. */
export function qualified(tables: ResolvedBetterAuthTables, table: string): string | string[] {
	return tables.schema === undefined ? table : [tables.schema, table];
}

/** A double-quoted identifier; inputs are validated by `resolveTables`. */
export function quote(identifier: string): string {
	return `"${identifier}"`;
}

export function quotedTable(tables: ResolvedBetterAuthTables, table: string): string {
	return tables.schema === undefined ? quote(table) : `${quote(tables.schema)}.${quote(table)}`;
}
