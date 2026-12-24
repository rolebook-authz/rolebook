import { opaqueId, printableAscii, SCOPE_ID, safeName } from "../grammar.js";

/** A table name: dotted text or its parts, each a SQL identifier. */
export type SharingTableName = string | readonly string[];

/** One Sharing resource type, as it is registered with the Sharing storage adapter. */
export interface SharingAuthorityResource {
	/** The application table that holds the resource rows. */
	readonly table: SharingTableName;
	readonly tenantColumn: string;
	readonly idColumn: string;
	/** The descriptor's `sharingTablePrefix`; owner and member rows live in `<prefix>_rolebook_*`. */
	readonly sharingTablePrefix: string;
	/** The policy role the owner holds on the resource itself (`appliesTo: "self"`). */
	readonly ownershipRole: string;
	/** Stored member role to policy role. A stored role missing here fails the load closed. */
	readonly memberRoles: Readonly<Record<string, string>>;
	/** Resource attribute name to application column. Values must be P1 scalars. */
	readonly attributeColumns?: Readonly<Record<string, string>>;
	/**
	 * The descriptor's Sharing hierarchy control profile: the schema and table prefix (default
	 * `rolebook_control`) of the tenant writer barrier, hierarchy admission and team graph tables.
	 * PostgreSQL defaults the schema to the resource table's schema and requires it when `table` is
	 * unqualified; SQLite always reads `main`.
	 */
	readonly hierarchyControl?: { readonly schema?: string; readonly prefix?: string };
}

/** Which Sharing tenant and authority profile serve one decision-service scope. */
export interface SharingScopeBinding {
	readonly tenantId: string;
	readonly authorityProfileId: string;
}

export interface SharingAuthorityOptions<TExecutor> {
	readonly executor: TExecutor;
	/** Every scope this provider serves. A scope missing here is `unavailable`, never a default. */
	readonly scopeBindings: ReadonlyMap<string, SharingScopeBinding>;
	readonly resources: Readonly<Record<string, SharingAuthorityResource>>;
	/** The complete local identity projection table and its group subject types (default `team`). */
	readonly identityProjection: {
		readonly table: SharingTableName;
		readonly groupSubjectTypes?: readonly string[];
	};
	/** The Sharing policy store's table prefix. Defaults to `rolebook`. */
	readonly policyStoreTablePrefix?: string;
	/** Subject types the projection holds. Defaults to `user`. */
	readonly subjectTypes?: readonly string[];
}

/** How one SQL dialect names, validates and quotes tables. Every method throws on bad input. */
export interface IdentifierRules {
	/** A quoted application or projection table. */
	table(value: unknown, path: string): string;
	/** A quoted table owned by the Sharing packages, named from a validated prefix. */
	owned(name: string): string;
	/** A validated Sharing table prefix. */
	prefix(value: unknown, path: string): string;
	/**
	 * The quoted schema of the hierarchy control tables of the resource at `path` whose table is
	 * `table` and whose configured `hierarchyControl.schema` is `schema` (possibly undefined).
	 */
	controlSchema(table: unknown, schema: unknown, path: string): string;
}

/** The Sharing packages' default hierarchy control table prefix. */
export const HIERARCHY_CONTROL_PREFIX = "rolebook_control";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;
const RESOURCE_TYPE = /^[a-z][a-z0-9_]{0,127}$/;

export function fail(message: string): never {
	throw new TypeError(`sharing authority provider: ${message}`);
}

/** A primitive string in the SQL identifier grammar shared by both Sharing packages. */
export function identifier(value: unknown, path: string): string {
	if (typeof value !== "string" || !IDENTIFIER.test(value) || value.length > MAX_IDENTIFIER_BYTES)
		fail(`${path} must be a SQL identifier of at most 63 ASCII characters`);
	return value;
}

export function quote(name: string): string {
	return `"${name}"`;
}

/** The validated parts of a dotted or array table name, at most `maxParts` of them. */
export function tableParts(value: unknown, path: string, maxParts: number): string[] {
	const parts: unknown[] =
		typeof value === "string" ? value.split(".") : Array.isArray(value) ? [...value] : [];
	if (parts.length === 0 || parts.length > maxParts)
		fail(`${path} must be a table name of 1..${maxParts} identifiers`);
	return parts.map((part) => identifier(part, path));
}

function record(value: unknown, path: string): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		fail(`${path} must be an object`);
	return value as Record<string, unknown>;
}

/** The Sharing custom-role stored label prefix and policy role namespace; v1 serves neither. */
export const CUSTOM_LABEL = "custom:";
export const CUSTOM_ROLE = "rolebook.custom.";

function staticRole(value: unknown): value is string {
	return safeName(value) && !value.startsWith(CUSTOM_ROLE);
}

function names(value: unknown, fallback: readonly string[], path: string): ReadonlySet<string> {
	const list = value === undefined ? fallback : value;
	if (!Array.isArray(list) || list.length === 0) fail(`${path} must be a non-empty array`);
	const set = new Set<string>();
	for (const entry of list as unknown[]) {
		if (!safeName(entry) || set.has(entry)) fail(`${path} entries must be unique type names`);
		set.add(entry);
	}
	return set;
}

export interface ResourceConfig {
	readonly type: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly owner: string;
	readonly member: string;
	/** The control tenant writer barrier, hierarchy admission and team graph tables, quoted. */
	readonly barrier: string;
	readonly admission: string;
	readonly groupGraph: string;
	readonly ownershipRole: string;
	readonly memberRoles: ReadonlyMap<string, string>;
	/** Attribute name and quoted column, in declaration order. */
	readonly attributes: readonly (readonly [string, string])[];
}

export interface ProviderConfig<TExecutor> {
	readonly executor: TExecutor;
	readonly bindings: ReadonlyMap<string, SharingScopeBinding>;
	readonly resources: ReadonlyMap<string, ResourceConfig>;
	readonly projection: string;
	readonly groupTypes: ReadonlySet<string>;
	readonly subjectTypes: ReadonlySet<string>;
	readonly policy: string;
	readonly policyVersion: string;
}

function readBindings(value: unknown): ReadonlyMap<string, SharingScopeBinding> {
	if (!(value instanceof Map) || value.size === 0)
		fail("scopeBindings must be a non-empty Map of scope id to binding");
	const bindings = new Map<string, SharingScopeBinding>();
	for (const [scopeId, raw] of value as Map<unknown, unknown>) {
		if (typeof scopeId !== "string" || !SCOPE_ID.test(scopeId))
			fail("scopeBindings keys must match the scope grammar");
		const binding = record(raw, `scopeBindings.${scopeId}`);
		const tenantId = binding["tenantId"];
		const authorityProfileId = binding["authorityProfileId"];
		if (!opaqueId(tenantId)) fail(`scopeBindings.${scopeId}.tenantId must be 1..128 characters`);
		if (!printableAscii(authorityProfileId))
			fail(`scopeBindings.${scopeId}.authorityProfileId must be printable ASCII of 1..128`);
		bindings.set(scopeId, Object.freeze({ tenantId, authorityProfileId }));
	}
	return bindings;
}

function readResource(type: string, value: unknown, rules: IdentifierRules): ResourceConfig {
	const path = `resources.${type}`;
	const resource = record(value, path);
	const prefix = rules.prefix(resource["sharingTablePrefix"], `${path}.sharingTablePrefix`);
	const ownershipRole = resource["ownershipRole"];
	if (!staticRole(ownershipRole)) fail(`${path}.ownershipRole must be a static policy role name`);
	const memberRoles = new Map<string, string>();
	const roles = record(resource["memberRoles"], `${path}.memberRoles`);
	for (const stored of Object.keys(roles)) {
		const role = roles[stored];
		if (!opaqueId(stored) || stored.startsWith(CUSTOM_LABEL) || !staticRole(role))
			fail(`${path}.memberRoles must map static stored roles to static policy role names`);
		memberRoles.set(stored, role);
	}
	const control = record(resource["hierarchyControl"] ?? {}, `${path}.hierarchyControl`);
	const controlPath = `${path}.hierarchyControl`;
	const controlPrefix = rules.prefix(
		control["prefix"] ?? HIERARCHY_CONTROL_PREFIX,
		`${controlPath}.prefix`,
	);
	const controlSchema = rules.controlSchema(resource["table"], control["schema"], path);
	const controlTable = (suffix: string) =>
		`${controlSchema}.${quote(identifier(`${controlPrefix}_${suffix}`, `${controlPath}.prefix`))}`;
	const columns = record(resource["attributeColumns"] ?? {}, `${path}.attributeColumns`);
	const attributes = Object.keys(columns).map((name): readonly [string, string] => {
		if (!safeName(name)) fail(`${path}.attributeColumns keys must be attribute names`);
		return Object.freeze([name, quote(identifier(columns[name], `${path}.attributeColumns`))]);
	});
	return Object.freeze({
		type,
		table: rules.table(resource["table"], `${path}.table`),
		tenantColumn: quote(identifier(resource["tenantColumn"], `${path}.tenantColumn`)),
		idColumn: quote(identifier(resource["idColumn"], `${path}.idColumn`)),
		owner: rules.owned(identifier(`${prefix}_rolebook_owner`, `${path}.sharingTablePrefix`)),
		member: rules.owned(identifier(`${prefix}_rolebook_member`, `${path}.sharingTablePrefix`)),
		barrier: controlTable("tenant_writer_barrier"),
		admission: controlTable("hierarchy_admission"),
		groupGraph: controlTable("group_graph"),
		ownershipRole,
		memberRoles,
		attributes: Object.freeze(attributes),
	});
}

/** Validates and copies every option once, at construction. Throws a TypeError on any defect. */
export function readOptions<TExecutor>(
	raw: unknown,
	rules: IdentifierRules,
	isExecutor: (value: unknown) => value is TExecutor,
): ProviderConfig<TExecutor> {
	const options = record(raw, "options");
	const executor = options["executor"];
	if (!isExecutor(executor)) fail("executor must provide query() and transaction()");
	const bindings = readBindings(options["scopeBindings"]);
	const resourceOptions = record(options["resources"], "resources");
	const resources = new Map<string, ResourceConfig>();
	for (const type of Object.keys(resourceOptions)) {
		if (!RESOURCE_TYPE.test(type)) fail(`resources key ${JSON.stringify(type)} is not a type`);
		resources.set(type, readResource(type, resourceOptions[type], rules));
	}
	if (resources.size === 0) fail("resources must configure at least one resource type");
	const projection = record(options["identityProjection"], "identityProjection");
	const prefix = rules.prefix(
		options["policyStoreTablePrefix"] ?? "rolebook",
		"policyStoreTablePrefix",
	);
	return Object.freeze({
		executor,
		bindings,
		resources,
		projection: rules.table(projection["table"], "identityProjection.table"),
		groupTypes: names(
			projection["groupSubjectTypes"],
			["team"],
			"identityProjection.groupSubjectTypes",
		),
		subjectTypes: names(options["subjectTypes"], ["user"], "subjectTypes"),
		policy: rules.owned(identifier(`${prefix}_policy_active`, "policyStoreTablePrefix")),
		policyVersion: rules.owned(identifier(`${prefix}_policy_version`, "policyStoreTablePrefix")),
	});
}
