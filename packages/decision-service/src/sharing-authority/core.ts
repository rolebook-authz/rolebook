import { createHash } from "node:crypto";
import { parseP1 } from "@rolebook/scalars-p1";
import { DOCUMENT_LIMITS } from "../constants.js";
import { closedKeys, isObject, opaqueId, safeName } from "../grammar.js";
import { encodeP1 } from "../p1-encode.js";
import type { AuthorityLoadInput, AuthorityLoadResult, AuthorityProvider, Ref } from "../types.js";
import {
	CUSTOM_LABEL,
	CUSTOM_ROLE,
	type IdentifierRules,
	type ProviderConfig,
	type ResourceConfig,
	readOptions,
	type SharingScopeBinding,
} from "./options.js";

type Row = Readonly<Record<string, unknown>>;

/** One read inside the provider's snapshot transaction. */
export type SnapshotQuery = (sql: string, values: readonly string[]) => Promise<readonly Row[]>;

/** The SQL a dialect contributes. The core issues every statement and judges every value. */
export interface SharingDialect<TExecutor> {
	/** `sourceRevision` prefix, for example `pg`. */
	readonly revisionPrefix: string;
	readonly rules: IdentifierRules;
	/** Runs `operation` in one read-only snapshot transaction on `executor`. */
	snapshot<T>(
		executor: TExecutor,
		operation: (run: (sql: string, values: readonly string[]) => Promise<unknown>) => Promise<T>,
	): Promise<T>;
	/** A one-row derived table whose `ts` column is the database clock, read exactly once. */
	readonly clockSource: string;
	/** The clock instant `ts` as integer Unix milliseconds, rounded down. */
	clockMs(ts: string): string;
	/** The clock instant `ts` as text that `instant` reads back without losing precision. */
	clockInstant(ts: string): string;
	/** The parameter `param`, a `clockInstant` text, as the dialect's stored instant. */
	instant(param: string): string;
	/**
	 * The dialect's boolean: true when the stored instant `expression` is at or before the instant
	 * `now`, false when it is later or NULL (never expires). Any other stored value yields a value
	 * `boolean` refuses, so the database itself judges expiry at its own precision.
	 */
	expired(expression: string, now: string): string;
	/** `expression` (a stored instant or NULL) as stable text, for the source revision only. */
	instantText(expression: string): string;
	/** The placeholder of the 1-based parameter `index`. Values are passed in placeholder order. */
	param(index: number): string;
	/** `expression` as text. */
	text(expression: string): string;
	/** `expression` (a stored JSON document) as JSON text. */
	jsonText(expression: string): string;
	/** True when `alias.subject_type`/`alias.subject_id` is a `[type, id]` pair of the JSON `param`. */
	holderMatch(alias: string, param: string): string;
	/** The dialect's stored boolean, or undefined when the value is not one. */
	boolean(value: unknown): boolean | undefined;
}

const UNAVAILABLE: AuthorityLoadResult = Object.freeze({ kind: "unavailable" });
const NOT_FOUND: AuthorityLoadResult = Object.freeze({ kind: "not_found" });
const COUNTER = /^(0|[1-9][0-9]{0,18})$/;
const GENERATION = /^[1-9][0-9]{0,18}$/;
const INSTANT_TEXT = /^[\x21-\x7e]{1,64}$/;
const UUID_ALIAS = /^\{?[0-9A-Fa-f-]{32,36}\}?$/;
const UTF8 = new TextEncoder();

/** Refuses a corrupt, ambiguous or unexpected source value. Every refusal is `unavailable`. */
function need(condition: unknown): asserts condition {
	if (!condition) throw new Error("sharing authority source fault");
}

function scalar(value: unknown): string | boolean | number | null {
	if (typeof value === "bigint") {
		need(value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER));
		return Number(value);
	}
	need(
		value === null ||
			typeof value === "string" ||
			typeof value === "boolean" ||
			(typeof value === "number" && Number.isSafeInteger(value)),
	);
	return value as string | boolean | number | null;
}

/** Stored JSON text, admitted only as a P1 document: duplicate keys or non-P1 numbers refuse. */
function json(value: unknown): unknown {
	need(typeof value === "string");
	const parsed = parseP1(UTF8.encode(value), DOCUMENT_LIMITS);
	need(parsed.ok);
	return parsed.value;
}

/** A dialect boolean, refusing anything else. */
function truth<TExecutor>(dialect: SharingDialect<TExecutor>, value: unknown): boolean {
	const result = dialect.boolean(value);
	need(result !== undefined);
	return result;
}

/**
 * The canonical spelling of a UUID-shaped tenant id (lowercase, dashed, no braces), so an alias
 * of an enrolled tenant is refused too. Any other id is returned unchanged; the probe also
 * compares case-insensitively, which can only over-refuse.
 */
function tenantAlias(tenantId: string): string {
	if (!UUID_ALIAS.test(tenantId)) return tenantId;
	const hex = tenantId.replace(/[{}-]/g, "").toLowerCase();
	if (hex.length !== 32) return tenantId;
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The pinned policy, refused unless the requested resource type is flat: a type that declares a
 * `parent` (or sits under its own type with `recursive`) needs ancestry this provider never
 * reads, so an ancestor's deny could be missed.
 */
function assertFlatPolicy(document: unknown, type: string): void {
	const policy = json(document);
	need(isObject(policy));
	const resources = policy["resources"];
	need(isObject(resources) && Object.hasOwn(resources, type));
	const definition = resources[type];
	need(
		isObject(definition) &&
			!Object.hasOwn(definition, "parent") &&
			!Object.hasOwn(definition, "recursive"),
	);
}

function ref(value: unknown): Ref {
	need(isObject(value) && closedKeys(value, ["type", "id"]));
	const { type, id } = value;
	need(safeName(type) && opaqueId(id));
	return { type, id };
}

interface Assignment {
	readonly subject: Ref;
	readonly role: string;
	readonly scope: { readonly resource: Ref; readonly appliesTo: "self" | "descendants" };
}

function assignment(value: unknown): Assignment {
	need(isObject(value) && closedKeys(value, ["subject", "role", "scope"]));
	const { role, scope } = value;
	need(
		typeof role === "string" &&
			role.length > 0 &&
			!role.startsWith(CUSTOM_LABEL) &&
			!role.startsWith(CUSTOM_ROLE),
	);
	need(isObject(scope) && closedKeys(scope, ["resource", "appliesTo"]));
	const appliesTo = scope["appliesTo"];
	need(appliesTo === "self" || appliesTo === "descendants");
	return {
		subject: ref(value["subject"]),
		role,
		scope: { resource: ref(scope["resource"]), appliesTo },
	};
}

const refKey = (value: Ref): string => JSON.stringify([value.type, value.id]);

const assignmentKey = (value: Assignment): string =>
	JSON.stringify([
		value.subject.type,
		value.subject.id,
		value.role,
		value.scope.resource.type,
		value.scope.resource.id,
		value.scope.appliesTo,
	]);

function sortBy<T>(values: T[], key: (value: T) => string): T[] {
	return values
		.map((value) => [key(value), value] as const)
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([, value]) => value);
}

interface ResourceStatements {
	readonly enrollment: string;
	readonly row: string;
	readonly owner: string;
	readonly members: string;
}

interface Statements {
	readonly policy: string;
	readonly projection: string;
	readonly resources: ReadonlyMap<string, ResourceStatements>;
}

// Every statement numbers its parameters in the order they appear, so `?` (SQLite) and `$n`
// (PostgreSQL) bind the same values. Every key column is read back as text and compared with
// `===` before a row is used: a case-insensitive collation or a type cast never substitutes one
// identity for another.
function statements<TExecutor>(
	dialect: SharingDialect<TExecutor>,
	config: ProviderConfig<TExecutor>,
): Statements {
	const p = (index: number) => dialect.param(index);
	const t = (expression: string) => dialect.text(expression);
	const clock = (index: number) => `(SELECT ${dialect.instant(p(index))} AS ts) AS clock`;
	const tenantKey = (index: number) =>
		`lower(${t("tenant_id")}) IN (lower(${t(p(index))}), ${p(index + 1)})`;
	const resources = new Map<string, ResourceStatements>();
	for (const [type, resource] of config.resources) {
		const columns = resource.attributes.map(([, column], index) => `, ${column} AS "a${index}"`);
		resources.set(type, {
			enrollment: `SELECT (EXISTS (SELECT 1 FROM ${resource.admission} WHERE ${tenantKey(1)}) OR EXISTS (SELECT 1 FROM ${resource.barrier} WHERE ${tenantKey(3)} AND enrollment_lifecycle IS NOT NULL) OR EXISTS (SELECT 1 FROM ${resource.groupGraph} WHERE ${tenantKey(5)})) AS enrolled`,
			row: `SELECT ${t(resource.tenantColumn)} AS key_tenant, ${t(resource.idColumn)} AS key_id${columns.join("")} FROM ${resource.table} WHERE ${resource.tenantColumn} = ${p(1)} AND ${resource.idColumn} = ${p(2)}`,
			owner: `SELECT ${t("o.tenant_id")} AS key_tenant, ${t("o.resource_id")} AS key_resource, o.subject_type, o.subject_id FROM ${resource.owner} AS o WHERE o.tenant_id = ${p(1)} AND o.resource_id = ${p(2)}`,
			members: `SELECT ${t("m.tenant_id")} AS key_tenant, ${t("m.resource_id")} AS key_resource, m.subject_type, m.subject_id, m.role, ${dialect.expired("m.expires_at", "clock.ts")} AS expired, ${dialect.instantText("m.expires_at")} AS expires_key FROM ${clock(1)} CROSS JOIN ${resource.member} AS m WHERE m.tenant_id = ${p(2)} AND m.resource_id = ${p(3)} AND ${dialect.holderMatch("m", p(4))}`,
		});
	}
	return {
		policy: `SELECT ${dialect.clockMs("clock.ts")} AS now_ms, ${dialect.clockInstant("clock.ts")} AS now_instant, ${t("active.generation")} AS generation, active.digest AS digest, ${dialect.jsonText("version.document")} AS document FROM ${dialect.clockSource} AS clock LEFT JOIN ${config.policy} AS active ON active.singleton LEFT JOIN ${config.policyVersion} AS version ON version.digest = active.digest`,
		projection: `SELECT ${t("s.tenant_id")} AS key_tenant, ${t("s.subject_type")} AS key_type, ${t("s.id")} AS key_id, s.eligible AS eligible, ${dialect.expired("s.expires_at", "clock.ts")} AS expired, ${t('s."revision"')} AS revision, ${dialect.jsonText('s."assignments"')} AS assignments, ${dialect.jsonText('s."groups"')} AS "groups", ${dialect.jsonText('s."attributes"')} AS attributes FROM ${clock(1)} CROSS JOIN ${config.projection} AS s WHERE s.tenant_id = ${p(2)} AND s.subject_type = ${p(3)} AND s.id = ${p(4)}`,
		resources,
	};
}

interface ReadContext<TExecutor> {
	readonly dialect: SharingDialect<TExecutor>;
	readonly config: ProviderConfig<TExecutor>;
	readonly sql: ResourceStatements;
	readonly policySql: string;
	readonly projectionSql: string;
	readonly resource: ResourceConfig;
	readonly binding: SharingScopeBinding;
	readonly input: AuthorityLoadInput;
}

async function read<TExecutor>(
	context: ReadContext<TExecutor>,
	query: SnapshotQuery,
): Promise<AuthorityLoadResult> {
	const { dialect, config, sql, resource, binding, input } = context;
	const tenantId = binding.tenantId;
	const subject = input.subject;
	const resourceId = input.resource.id;

	// The first statement reads the database clock once, the live policy pointer and the pinned
	// policy document together. The clock instant is passed back to later statements as text at
	// the database's own precision; only `observedAtMs` is rounded to milliseconds.
	const pointer = await query(context.policySql, []);
	need(pointer.length === 1);
	const { now_ms: nowMs, now_instant: now, generation, digest, document } = pointer[0] as Row;
	need(typeof nowMs === "number" && Number.isSafeInteger(nowMs) && nowMs >= 0);
	need(typeof now === "string" && INSTANT_TEXT.test(now));
	if (
		typeof generation !== "string" ||
		!GENERATION.test(generation) ||
		generation !== input.policyGeneration ||
		digest !== `sha256:${input.policyDigest}`
	)
		return UNAVAILABLE;

	// A tenant whose hierarchy enrollment has started (admission row, or the sticky barrier mark)
	// is never read flat: an ancestor's deny would be invisible. Neither is a tenant with a team
	// graph row, which needs no hierarchy enrollment: the projection does not carry a parent team,
	// so its deny would be invisible too. Missing control tables throw.
	const alias = tenantAlias(tenantId);
	const enrollment = await query(sql.enrollment, [
		tenantId,
		alias,
		tenantId,
		alias,
		tenantId,
		alias,
	]);
	need(enrollment.length === 1 && truth(dialect, (enrollment[0] as Row)["enrolled"]) === false);
	assertFlatPolicy(document, resource.type);

	const rows = await query(sql.row, [tenantId, resourceId]);
	if (rows.length === 0) return NOT_FOUND;
	need(rows.length === 1);
	const row = rows[0] as Row;
	need(row["key_tenant"] === tenantId && row["key_id"] === resourceId);
	const resourceAttributes: Record<string, unknown> = {};
	resource.attributes.forEach(([name], index) => {
		resourceAttributes[name] = scalar(row[`a${index}`]);
	});

	// The projection is complete: a subject without a row is a projection gap, never absence.
	const projections = await query(context.projectionSql, [now, tenantId, subject.type, subject.id]);
	need(projections.length === 1);
	const projection = projections[0] as Row;
	need(
		projection["key_tenant"] === tenantId &&
			projection["key_type"] === subject.type &&
			projection["key_id"] === subject.id,
	);
	const eligible = truth(dialect, projection["eligible"]);
	// Freshness first: an expired row (eligible or not) is stale evidence, never confirmed absence.
	need(!truth(dialect, projection["expired"]));
	if (!eligible) return NOT_FOUND;
	const revision = projection["revision"];
	need(typeof revision === "string" && COUNTER.test(revision));
	const projected = json(projection["assignments"]);
	need(Array.isArray(projected));
	const assignments = (projected as unknown[]).map(assignment);
	const groupValues = json(projection["groups"]);
	need(Array.isArray(groupValues));
	const subjectKey = refKey(subject);
	const holders = new Set([subjectKey]);
	const groups = (groupValues as unknown[]).map((value) => {
		const group = ref(value);
		const key = refKey(group);
		need(config.groupTypes.has(group.type) && !holders.has(key));
		holders.add(key);
		return group;
	});
	const storedAttributes = json(projection["attributes"]);
	need(isObject(storedAttributes));
	const subjectAttributes: Record<string, unknown> = {};
	for (const name of Object.keys(storedAttributes).sort()) {
		need(safeName(name));
		subjectAttributes[name] = scalar(storedAttributes[name]);
	}

	const owners = await query(sql.owner, [tenantId, resourceId]);
	need(owners.length === 1);
	const owner = owners[0] as Row;
	need(owner["key_tenant"] === tenantId && owner["key_resource"] === resourceId);
	const ownerType = owner["subject_type"];
	const ownerId = owner["subject_id"];
	need(typeof ownerType === "string" && typeof ownerId === "string");
	const self = { resource: { type: resource.type, id: resourceId }, appliesTo: "self" as const };
	// Ownership is only ever the subject's own; a group never owns a resource.
	if (ownerType === subject.type && ownerId === subject.id)
		assignments.push({
			subject: { type: subject.type, id: subject.id },
			role: resource.ownershipRole,
			scope: self,
		});

	const holderList = JSON.stringify([...holders].map((key) => JSON.parse(key) as unknown));
	const members = await query(sql.members, [now, tenantId, resourceId, holderList]);
	const evidence: unknown[] = [];
	for (const member of members) {
		need(member["key_tenant"] === tenantId && member["key_resource"] === resourceId);
		const type = member["subject_type"];
		const id = member["subject_id"];
		const role = member["role"];
		need(typeof type === "string" && typeof id === "string" && typeof role === "string");
		need(holders.has(refKey({ type, id })));
		const expired = truth(dialect, member["expired"]);
		const expiresKey = member["expires_key"];
		need(expiresKey === null || typeof expiresKey === "string");
		evidence.push([type, id, role, expiresKey]);
		if (expired) continue;
		// A custom stored label is refused even if a mapping for it were ever present.
		need(!role.startsWith(CUSTOM_LABEL));
		const policyRole = resource.memberRoles.get(role);
		need(policyRole !== undefined);
		assignments.push({ subject: { type, id }, role: policyRole, scope: self });
	}
	const sourceDigest = createHash("sha256")
		.update(
			JSON.stringify([
				tenantId,
				resource.type,
				resourceId,
				generation,
				revision,
				[ownerType, ownerId],
				sortBy(evidence, (entry) => JSON.stringify(entry)),
			]),
		)
		.digest("hex");
	const binding_: Record<string, unknown> = {
		subject: { type: subject.type, id: subject.id, attributes: subjectAttributes },
		assignments: sortBy(assignments, assignmentKey),
	};
	if (groups.length > 0) binding_["principals"] = sortBy(groups, refKey);
	const bytes = encodeP1({
		authorityProfileId: binding.authorityProfileId,
		scopeId: input.scopeId,
		modelId: input.modelId,
		policyGeneration: input.policyGeneration,
		policyDigest: input.policyDigest,
		observedAtMs: nowMs,
		sourceRevision: `${dialect.revisionPrefix}-${sourceDigest}`,
		complete: true,
		binding: binding_,
		resource: {
			ref: { type: resource.type, id: resourceId },
			ancestors: [],
			attributes: resourceAttributes,
		},
	});
	need(parseP1(bytes, DOCUMENT_LIMITS).ok);
	return { kind: "complete", bytes };
}

export function isSqlExecutor(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		typeof (value as { query?: unknown }).query === "function" &&
		typeof (value as { transaction?: unknown }).transaction === "function"
	);
}

/**
 * The dialect-neutral Sharing authority provider. v1 serves static policy only: flat resources
 * (no ancestors) of tenants never enrolled in a Sharing hierarchy and without nested teams, no
 * custom roles, and the one live policy generation the scope pins.
 */
export function createSharingAuthorityProvider<TExecutor>(
	dialect: SharingDialect<TExecutor>,
	options: unknown,
): AuthorityProvider {
	const config = readOptions(options, dialect.rules, (value): value is TExecutor =>
		isSqlExecutor(value),
	);
	const compiled = statements(dialect, config);
	const load = async (input: AuthorityLoadInput): Promise<AuthorityLoadResult> => {
		try {
			const binding = config.bindings.get(input.scopeId);
			if (binding === undefined) return UNAVAILABLE;
			const resource = config.resources.get(input.resource.type);
			const sql = compiled.resources.get(input.resource.type);
			if (
				resource === undefined ||
				sql === undefined ||
				!config.subjectTypes.has(input.subject.type)
			)
				return NOT_FOUND;
			const signal = input.signal;
			if (signal.aborted) return UNAVAILABLE;
			const context: ReadContext<TExecutor> = {
				dialect,
				config,
				sql,
				policySql: compiled.policy,
				projectionSql: compiled.projection,
				resource,
				binding,
				input,
			};
			const result = await dialect.snapshot(config.executor, (run) =>
				read(context, async (statement, values) => {
					need(!signal.aborted);
					const rows = await run(statement, values);
					need(Array.isArray(rows));
					return rows as readonly Row[];
				}),
			);
			return signal.aborted ? UNAVAILABLE : result;
		} catch {
			return UNAVAILABLE;
		}
	};
	return Object.freeze({ load });
}
