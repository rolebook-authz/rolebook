/**
 * Internal (no package export, no caller yet): the private tenancy input of Phase 1C (architecture
 * §2) and its one capture.
 *
 * `captureTenancyOptions` decides the arm from own property descriptors before any getter, spread,
 * await, optional import or other reflection on bound data runs. An omitted (or explicit
 * `{ mode: "organization" }`) tenancy is the organization arm: it is answered without capturing
 * anything else, so the legacy capture and its error precedence stay the factory's. A bound arm
 * (`single`, `membership-table`) is captured completely, once, into frozen copies: structural data
 * (definition, resource configurations, descriptors, tables, tenancy, ledger, catalog, key
 * material) is copied, and opaque driver objects (`pool`, `executor`, `database`) and allowed
 * callbacks are kept by identity, never enumerated or called. Every Proxy is refused with
 * `isProxy`, which runs no trap. Every field the kit passes on to Sharing (`listingCursorKey`,
 * `maxBodyBytes`, `sharingOptions`, `inspection`) is validated before construction. Inspection
 * hooks must be data methods and are captured with their original receivers.
 *
 * Key material stays private: a typed array cannot be frozen, so no captured byte array is
 * reachable from the result. The token protector is exposed only as frozen `issue` and `digest`
 * methods over its private copy, and each read of `listingCursorKey` returns a fresh copy.
 *
 * The verifier's catalog input is derived here, once, from the captured resources and descriptors.
 * The result carries the exact frozen arguments of the one `captureBinding` call (`verifier`), so
 * the kit builder calls it through `membership-binding-config.ts`, which stays the only runtime
 * importer of the physical catalog planner (`membership-catalog.ts`). This module itself loads no
 * `membership-*` module at runtime: the existing module-surface invariant (only membership modules
 * load membership modules, `tests/membership-catalog.test.ts`) holds unchanged. Name, schema and
 * catalog validation beyond shape (identifiers, distinct families, prefixes) is that call's.
 *
 * `assertOrganizationOnlyOptions` and `assertOrganizationOnlySnapshot` are the synchronous guards
 * the published factories can call until the bound arms are published: they refuse any bound
 * discriminant or bound-only field passed through a cast. The first does not read a top-level
 * Proxy (its traps are the factory's, which reads each own descriptor exactly once); the factory
 * runs the second over its own-data copy instead.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isProxy, isUint8Array } from "node:util/types";
import type { InvitationTokenProtector, SharingClock, SharingIdGenerator } from "@rolebook/sharing";
import { RolebookConfigurationError } from "./errors.js";
import type { BetterAuthSharingResources, CreateBetterAuthSharingOptions } from "./factory.js";
import type { BindingVerifierOptions } from "./membership-binding.js";
import type { BunSqliteRawDatabase } from "./sqlite-file.js";
import type {
	PostgresSqlExecutor,
	PostgresTableDescriptor,
	SqliteTableDescriptor,
} from "./storage-types.js";
import {
	type BetterAuthTables,
	type ResolvedBetterAuthTables,
	resolveTables,
	sqlName,
} from "./tables.js";
import { isBoundDeploymentId, isScopeTenant, MAX_DEPLOYMENT_ID_LENGTH } from "./tenancy-wire.js";

/** An exact, time-independent equality check on one column. */
export type Check = Readonly<{ column: string; equals: string | boolean }>;
/** Optional user evidence: an account incarnation column and an eligibility check. */
export type User = Readonly<{ incarnation?: string; eligibility?: Check }>;
/** One pinned tenant. */
export type Single = Readonly<{
	mode: "single";
	tenantId: string;
	user?: User;
	membership?: never;
}>;
/** An application membership relation. `schema` is PostgreSQL only. */
export type Table = Readonly<{
	mode: "membership-table";
	tenantId?: never;
	user?: User;
	membership: Readonly<{
		schema?: string;
		table: string;
		tenant: string;
		subject: string;
		tenure: string;
		eligibility?: Check;
	}>;
}>;
/** The three ledger relations. `schema` is PostgreSQL only. */
export type Ledger = Readonly<{
	schema?: string;
	deployment: string;
	families: string;
	bindings: string;
}>;

/** The organization arm: the default, with no binding field. */
export type Organization = Readonly<{
	tenancy?: { readonly mode: "organization" };
	deploymentId?: never;
	ledger?: never;
	catalog?: never;
}>;

type SqliteTable = Readonly<{
	mode: "membership-table";
	tenantId?: never;
	user?: User;
	membership: Readonly<{
		schema?: never;
		table: string;
		tenant: string;
		subject: string;
		tenure: string;
		eligibility?: Check;
	}>;
}>;

/** The bound arm of dialect `D`. */
export type Bound<D extends "postgres" | "sqlite"> = Readonly<{
	tenancy: D extends "postgres" ? Single | Table : Single | SqliteTable;
	deploymentId: string;
	ledger: D extends "postgres" ? Ledger : Readonly<Omit<Ledger, "schema"> & { schema?: never }>;
	catalog: D extends "postgres"
		? { readonly sharingSchema: string }
		: { readonly sharingSchema?: never };
	teams?: never;
	delegated?: never;
	mapWorkspaceAssignments?: never;
}>;

/** The Better Auth names a bound kit may override: only the user's. */
export type BoundBetterAuthTables = Readonly<{
	schema?: string;
	user?: string;
	fields?: Readonly<{
		userId?: string;
		userEmail?: string;
		userEmailVerified?: string;
		userName?: string;
	}>;
}>;

/** A bound kit's resource configurations: inherited access is not available. */
export type BoundResources<R extends BetterAuthSharingResources> = {
	readonly [K in keyof R]: R[K] & { readonly inheritance?: never };
};

type Common<R extends BetterAuthSharingResources> = Pick<
	CreateBetterAuthSharingOptions<R>,
	| "invitationTokens"
	| "listingCursorKey"
	| "inspection"
	| "maxBodyBytes"
	| "onInternalError"
	| "sharingOptions"
> &
	Readonly<{
		definition: Readonly<{
			policy: CreateBetterAuthSharingOptions<R>["definition"]["policy"];
			resources: BoundResources<R>;
		}>;
	}>;

/** A bound PostgreSQL kit: an explicit user schema and one Sharing schema. */
export type PostgresBoundOptions<R extends BetterAuthSharingResources> = Common<R> &
	Bound<"postgres"> &
	Readonly<{
		storage: Readonly<{
			dialect: "postgres";
			pool: object;
			executor: PostgresSqlExecutor;
			policyStore?: never;
			database?: never;
			maxConnections?: never;
		}>;
		descriptors: { readonly [K in keyof R]: PostgresTableDescriptor };
		betterAuthTables: BoundBetterAuthTables & { readonly schema: string };
	}>;

/** A bound SQLite kit: durable `main` only, `catalog: {}`. */
export type SqliteBoundOptions<R extends BetterAuthSharingResources> = Common<R> &
	Bound<"sqlite"> &
	Readonly<{
		storage: Readonly<{
			dialect: "sqlite";
			database: BunSqliteRawDatabase;
			pool?: never;
			executor?: never;
			policyStore?: never;
			maxConnections?: number;
		}>;
		descriptors: {
			readonly [K in keyof R]: SqliteTableDescriptor & {
				readonly tenantSqlType?: never;
				readonly resourceSqlType?: never;
			};
		};
		betterAuthTables?: Readonly<Omit<BoundBetterAuthTables, "schema"> & { schema?: never }>;
	}>;

/** The organization kit: today's options, unchanged, with an optional explicit discriminant. */
export type OrganizationOptions<R extends BetterAuthSharingResources> =
	CreateBetterAuthSharingOptions<R> & Organization;

/** The private kit input: exactly one arm. */
export type TenancyOptions<R extends BetterAuthSharingResources> =
	| OrganizationOptions<R>
	| PostgresBoundOptions<R>
	| SqliteBoundOptions<R>;

/** The verifier's one catalog input, derived from the captured resources and descriptors. */
export type DerivedCatalogOptions = BindingVerifierOptions["catalog"];

/** A captured PostgreSQL storage: the pool and executor by identity. */
export type CapturedPostgresStorage = Readonly<{
	dialect: "postgres";
	pool: object;
	executor: PostgresSqlExecutor;
}>;
/** A captured SQLite storage: the database by identity. */
export type CapturedSqliteStorage = Readonly<{
	dialect: "sqlite";
	database: BunSqliteRawDatabase;
	maxConnections?: number;
}>;
export type CapturedBoundStorage = CapturedPostgresStorage | CapturedSqliteStorage;

/** The organization arm: nothing else was read. */
export type CapturedOrganization = Readonly<{ mode: "organization" }>;

/** The captured `sharingOptions`: only the keys given, each checked as Sharing checks it. */
export type CapturedSharingOptions = Readonly<{
	clock?: SharingClock;
	ids?: SharingIdGenerator;
	mutationRetries?: number;
	mutationBackoffMs?: (retry: number) => number;
	mutationWait?: (milliseconds: number) => Promise<void>;
	maxInvitationTtlMs?: number;
}>;

/** The exact arguments of the kit's one `captureBinding(options, context)` call. */
export type CapturedVerifierInput<D extends "postgres" | "sqlite"> = Readonly<{
	options: Readonly<
		BindingVerifierOptions & {
			tenancy: Readonly<Record<string, unknown>>;
			ledger: BindingVerifierOptions["ledger"];
		}
	>;
	context: Readonly<{ tables: ResolvedBetterAuthTables; dialect: D }>;
}>;

/** What every bound arm captures, whatever its dialect. */
type CapturedBoundCommon = Readonly<{
	mode: "single" | "membership-table";
	betterAuthTables: BetterAuthTables | undefined;
	tables: ResolvedBetterAuthTables;
	/** `policy` is a deeply frozen structural copy; the kit builder canonicalizes it (`definePolicy`). */
	definition: Readonly<{ policy: object; resources: Readonly<Record<string, unknown>> }>;
	descriptors: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	/**
	 * Frozen `issue` and `digest` methods over a private copy of the given protector: its functions
	 * by identity, every other own field as structural data with its key material (`Uint8Array`)
	 * copied. Each method calls the given function with that private copy as `this`; the copy itself
	 * is never exposed, so neither the caller's buffers nor this result can change its bytes.
	 */
	invitationTokens: InvitationTokenProtector;
	/**
	 * The checked keys, as Sharing accepts them. Each read returns a fresh copy (a new frozen list,
	 * new `Uint8Array`s), so changing what a read returned never changes the captured key.
	 */
	listingCursorKey: string | Uint8Array | readonly (string | Uint8Array)[];
	inspection: CreateBetterAuthSharingOptions<BetterAuthSharingResources>["inspection"];
	maxBodyBytes: number | undefined;
	onInternalError: ((error: unknown, request: Request) => void) | undefined;
	sharingOptions: CapturedSharingOptions | undefined;
	tenancy: Readonly<Record<string, unknown>>;
	deploymentId: string;
	ledger: BindingVerifierOptions["ledger"];
	catalog: DerivedCatalogOptions;
}>;

/** A bound PostgreSQL arm, captured once into frozen copies. */
export type CapturedPostgresTenancy = CapturedBoundCommon &
	Readonly<{
		dialect: "postgres";
		storage: CapturedPostgresStorage;
		verifier: CapturedVerifierInput<"postgres">;
	}>;

/** A bound SQLite arm, captured once into frozen copies. */
export type CapturedSqliteTenancy = CapturedBoundCommon &
	Readonly<{
		dialect: "sqlite";
		storage: CapturedSqliteStorage;
		verifier: CapturedVerifierInput<"sqlite">;
	}>;

/** A bound arm, discriminated by `dialect`. */
export type CapturedBoundTenancy = CapturedPostgresTenancy | CapturedSqliteTenancy;

export type CapturedTenancyOptions = CapturedOrganization | CapturedBoundTenancy;

/** The most resource families one bound kit configures (the planner's own limit). */
export const MAX_BOUND_FAMILIES = 64;

/**
 * The most keys `listingCursorKey` may list: `@rolebook/sharing`'s own rotation limit
 * (`MAX_LISTING_CURSOR_KEYS` in `packages/sharing/src/cursors.ts`), so a list the capture accepts
 * is never refused later by Sharing. The factory's larger `MAX_LISTING_KEYS` (1024) is only its
 * guard before it reads a list's entries, not the limit Sharing applies.
 */
export const MAX_LISTING_CURSOR_KEYS = 8;

/** The largest `maxBodyBytes` (`createSharingCore()`'s own range is 1 to this). */
export const MAX_BODY_BYTES = 1_048_576;

/** The most retries Sharing accepts for `sharingOptions.mutationRetries`. */
const MAX_MUTATION_RETRIES = 10;

/** Sharing's secret-key rules (`packages/sharing/src/tokens.ts`): bytes, and distinct bytes. */
const MIN_KEY_BYTES = 32;
const MIN_DISTINCT_KEY_BYTES = 8;
/** The checked text form of a generated key (`generateListingCursorKey()`). */
const GENERATED_KEY = /^rbk1_([A-Za-z0-9_-]{43})([A-Za-z0-9_-]{6})$/;

/** The deepest nesting a captured policy may have. */
const MAX_POLICY_DEPTH = 64;
/** The most entries one captured array may have. */
const MAX_ARRAY_ENTRIES = 4096;

function invalid(message: string): never {
	throw new RolebookConfigurationError("INVALID_OPTIONS", message);
}

/** Refuse a Proxy before anything reflects on it: `isProxy` runs no trap and never throws. */
function noProxy(value: unknown, where: string): void {
	if (isProxy(value)) invalid(`${where} must not be a Proxy`);
}

const MODES: ReadonlySet<string> = new Set(["organization", "single", "membership-table"]);
/** Fields only a bound arm has: on the organization arm each is orphaned. */
const BOUND_ONLY = ["deploymentId", "ledger", "catalog"] as const;
const RETIRED_FAMILIES =
	"the top-level families option is retired: families derive from definition.resources";
const REFUSED_IN_BOUND: Readonly<Record<string, string>> = Object.freeze({
	teams: "Teams are not available on a bound tenancy kit",
	delegated: "delegated operations are not available on a bound tenancy kit",
	mapWorkspaceAssignments: "workspace role mapping is not available on a bound tenancy kit",
	memberRemoval: "memberRemoval (either value) is not available on a bound tenancy kit",
	families: RETIRED_FAMILIES,
});
const COMMON_KEYS = [
	"storage",
	"betterAuthTables",
	"definition",
	"descriptors",
	"invitationTokens",
	"listingCursorKey",
	"inspection",
	"maxBodyBytes",
	"onInternalError",
	"sharingOptions",
	"tenancy",
	"deploymentId",
	"ledger",
	"catalog",
] as const;

/**
 * The descriptor of `key` on `target` or anywhere on its prototype chain, without running a trap:
 * every object on the chain is checked with `isProxy` before it is read.
 */
function chainDescriptor(
	target: object,
	key: string,
	where: string,
): { readonly own: boolean; readonly descriptor: PropertyDescriptor } | undefined {
	let current: object | null = target;
	let own = true;
	while (current !== null) {
		noProxy(current, where);
		const descriptor = Object.getOwnPropertyDescriptor(current, key);
		if (descriptor !== undefined) return { own, descriptor };
		current = Object.getPrototypeOf(current) as object | null;
		own = false;
	}
	return undefined;
}

/**
 * A frozen null-prototype copy of a plain record's own data properties, each read once from its
 * descriptor. Shape is checked first: not a Proxy, a plain prototype, only string keys, every key
 * in `allowed`, every property an enumerable data property. `refused` names keys refused with a
 * specific message, checked before the allowed set.
 */
function plain(
	value: unknown,
	where: string,
	allowed: readonly string[],
	refused: Readonly<Record<string, string>> = {},
): Readonly<Record<string, unknown>> {
	noProxy(value, where);
	if (typeof value !== "object" || value === null || Array.isArray(value))
		invalid(`${where} must be a plain object`);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		invalid(`${where} must be a plain object`);
	const keys = Reflect.ownKeys(value);
	for (const key of keys)
		if (typeof key !== "string") invalid(`${where} must have only string keys`);
	for (const key of keys as string[]) {
		const reason = Object.hasOwn(refused, key) ? refused[key] : undefined;
		if (reason !== undefined) invalid(`${where}.${key}: ${reason}`);
	}
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of keys as string[]) {
		if (!allowed.includes(key)) invalid(`${where}.${key} is not a known option`);
		const descriptor = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
		if (!("value" in descriptor)) invalid(`${where}.${key} must be a data property`);
		if (descriptor.enumerable !== true) invalid(`${where}.${key} must be enumerable`);
		copy[key] = descriptor.value;
	}
	return Object.freeze(copy);
}

/** A plain record whose own keys are all allowed (each still a string, data and enumerable). */
function openRecord(value: unknown, where: string): Readonly<Record<string, unknown>> {
	noProxy(value, where);
	if (typeof value !== "object" || value === null) invalid(`${where} must be a plain object`);
	return plain(
		value,
		where,
		Reflect.ownKeys(value).filter((key) => typeof key === "string"),
	);
}

/**
 * A dense array's elements, each an own enumerable data property, as a frozen copy. The Proxy
 * check comes first: `Array.isArray` throws a raw `TypeError` on a revoked Proxy.
 */
function dense(value: unknown, where: string, max: number): readonly unknown[] {
	noProxy(value, where);
	if (!Array.isArray(value)) invalid(`${where} must be an array`);
	if (Object.getPrototypeOf(value) !== Array.prototype) invalid(`${where} must be a plain array`);
	const length = (Object.getOwnPropertyDescriptor(value, "length") as PropertyDescriptor)
		.value as number;
	// The bound comes first, so an oversized array's keys are never listed.
	if (length > max) invalid(`${where} has more than ${max} entries`);
	// Exactly the indices and `length`: no hole, no symbol, no extra named property.
	if (Reflect.ownKeys(value).length !== length + 1)
		invalid(`${where} must be a dense array without extra keys`);
	const items: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined) invalid(`${where} must be a dense array`);
		if (!("value" in descriptor)) invalid(`${where}.${index} must be a data property`);
		if (descriptor.enumerable !== true) invalid(`${where}.${index} must be enumerable`);
		items.push(descriptor.value);
	}
	return Object.freeze(items);
}

/**
 * Structural data: plain records, dense arrays and primitives, deeply copied and frozen; with
 * `bytes`, a `Uint8Array` is copied too. A typed array with elements cannot be frozen, so its copy
 * is mutable: the caller must keep it private (only `captureInvitationTokens` passes `bytes`). Every value is checked with `isProxy` before anything else reflects on it,
 * so a plain, callable or revoked Proxy is `INVALID_OPTIONS`, never a trap or a raw `TypeError`.
 */
function data(value: unknown, where: string, maxDepth = 8, depth = 0, bytes = false): unknown {
	if (depth > maxDepth) invalid(`${where} is nested too deeply`);
	noProxy(value, where);
	if (value === null || (typeof value !== "object" && typeof value !== "function")) {
		if (typeof value === "symbol" || typeof value === "bigint")
			invalid(`${where} must be structural data`);
		return value;
	}
	if (typeof value === "function") invalid(`${where} must not be a function`);
	if (bytes && isUint8Array(value)) return copyBytes(value, where);
	if (Array.isArray(value))
		return Object.freeze(
			dense(value, where, MAX_ARRAY_ENTRIES).map((item, index) =>
				data(item, `${where}.${index}`, maxDepth, depth + 1, bytes),
			),
		);
	const record = openRecord(value, where);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(record))
		copy[key] = data(record[key], `${where}.${key}`, maxDepth, depth + 1, bytes);
	return Object.freeze(copy);
}

/** A private copy of a genuine `Uint8Array`'s bytes; a detached buffer is refused. */
function copyBytes(value: Uint8Array, where: string): Uint8Array {
	try {
		return new Uint8Array(value);
	} catch {
		return invalid(`${where} must not be a detached Uint8Array`);
	}
}

/** An object kept by identity: present, not a Proxy, never enumerated. */
function opaque(value: unknown, where: string): object {
	noProxy(value, where);
	if ((typeof value !== "object" && typeof value !== "function") || value === null)
		invalid(`${where} must be an object`);
	return value;
}

/** A callback kept by identity: a function, not a Proxy, never called. */
function callback<T>(value: unknown, where: string): T {
	noProxy(value, where);
	if (typeof value !== "function") invalid(`${where} must be a function`);
	return value as T;
}

const MAX_PROTOTYPE_DEPTH = 16;

type Inspection = NonNullable<CapturedBoundCommon["inspection"]>;

/** Retain the original method and receiver without evaluating accessors or Proxy traps. */
function captureInspectionHook(
	holder: unknown,
	method: "append",
	where: string,
): Inspection["audit"];
function captureInspectionHook(
	holder: unknown,
	method: "acquire",
	where: string,
): Inspection["limiter"];
function captureInspectionHook(holder: unknown, method: string, where: string): object {
	const receiver = opaque(holder, where);
	let invoke: ((...args: unknown[]) => unknown) | undefined;
	let current: object | null = receiver;
	for (let depth = 0; current !== null; depth++) {
		if (depth > MAX_PROTOTYPE_DEPTH) invalid(`${where} prototype chain is too deep`);
		noProxy(current, where);
		const descriptor = Object.getOwnPropertyDescriptor(current, method);
		if (descriptor) {
			if (!("value" in descriptor)) invalid(`${where}.${method} must be a data property`);
			const fn = callback<(...args: unknown[]) => unknown>(descriptor.value, `${where}.${method}`);
			if (invoke === undefined) invoke = fn;
		}
		current = Object.getPrototypeOf(current);
	}
	if (invoke === undefined) invalid(`${where}.${method} must be a function`);
	const bound = invoke;
	return Object.freeze({
		[method]: (...args: unknown[]) => Reflect.apply(bound, receiver, args),
	});
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A string with a UTF-8 spelling (no lone surrogate), as the verifier reads identifier text. */
function wellFormed(value: unknown): value is string {
	return typeof value === "string" && !LONE_SURROGATE.test(value);
}

/** A non-empty, well-formed string: a primitive, never a boxed string or a Proxy. */
function text(value: unknown, where: string): string {
	if (!wellFormed(value) || value.length === 0)
		invalid(`${where} must be a non-empty, well-formed string`);
	return value;
}

/** `text`, or `undefined` when the field is absent or explicitly `undefined`. */
function optionalText(value: unknown, where: string): string | undefined {
	return value === undefined ? undefined : text(value, where);
}

/** Refuse `key` when it is an own key of `record`, whatever its value (`undefined` too). */
function absent(record: Readonly<Record<string, unknown>>, key: string, message: string): void {
	if (Object.hasOwn(record, key)) invalid(message);
}

function captureCheck(value: unknown, where: string): Check | undefined {
	if (value === undefined) return undefined;
	const check = plain(value, where, ["column", "equals"]);
	const column = text(check.column, `${where}.column`);
	const equals = check.equals;
	// Only an immutable primitive is passed on: never an object, an array or a Proxy.
	if (typeof equals !== "boolean" && !wellFormed(equals))
		invalid(`${where}.equals must be a boolean or a well-formed string`);
	return Object.freeze({ column, equals });
}

function captureUser(value: unknown, where: string): User | undefined {
	if (value === undefined) return undefined;
	const user = plain(value, where, ["incarnation", "eligibility"]);
	const copy: Record<string, unknown> = Object.create(null);
	const incarnation = optionalText(user.incarnation, `${where}.incarnation`);
	if (incarnation !== undefined) copy.incarnation = incarnation;
	const eligibility = captureCheck(user.eligibility, `${where}.eligibility`);
	if (eligibility !== undefined) copy.eligibility = eligibility;
	return Object.freeze(copy) as User;
}

function captureTenancy(
	root: Readonly<Record<string, unknown>>,
	dialect: "postgres" | "sqlite",
): Readonly<Record<string, unknown>> {
	const mode = root.mode;
	const copy: Record<string, unknown> = Object.create(null);
	copy.mode = mode;
	if (mode === "single") {
		absent(root, "membership", "tenancy.membership is not used in single mode");
		// The pinned tenant is the scope tenant every discovery answers, so it is bounded and
		// header-safe exactly as the wire requires (`isScopeTenant`).
		if (!isScopeTenant(root.tenantId))
			invalid(
				"tenancy.tenantId must be 1 to 128 visible ASCII characters (interior spaces allowed)",
			);
		copy.tenantId = root.tenantId;
	} else {
		absent(root, "tenantId", "tenancy.tenantId is not used in membership-table mode");
		if (root.membership === undefined) invalid("tenancy.membership is required");
		const membership = plain(root.membership, "tenancy.membership", [
			"schema",
			"table",
			"tenant",
			"subject",
			"tenure",
			"eligibility",
		]);
		if (dialect === "sqlite")
			absent(membership, "schema", "tenancy.membership.schema is PostgreSQL only");
		const captured: Record<string, unknown> = Object.create(null);
		const schema = optionalText(membership.schema, "tenancy.membership.schema");
		if (schema !== undefined) captured.schema = schema;
		for (const key of ["table", "tenant", "subject", "tenure"] as const)
			captured[key] = text(membership[key], `tenancy.membership.${key}`);
		const eligibility = captureCheck(membership.eligibility, "tenancy.membership.eligibility");
		if (eligibility !== undefined) captured.eligibility = eligibility;
		copy.membership = Object.freeze(captured);
	}
	const user = captureUser(root.user, "tenancy.user");
	if (user !== undefined) copy.user = user;
	return Object.freeze(copy);
}

/** The check a generated key carries: the first 36 bits of SHA-256 over its bytes, as base64url. */
function keyCheck(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("base64url").slice(0, 6);
}

/** At least `MIN_DISTINCT_KEY_BYTES` distinct byte values: not a placeholder or a repeated word. */
function random(bytes: Uint8Array): boolean {
	return new Set(bytes).size >= MIN_DISTINCT_KEY_BYTES;
}

/** Whether a string key is a generated key: the checked form, canonical, with a valid check. */
function generatedKey(key: string): boolean {
	const match = GENERATED_KEY.exec(key);
	if (match === null) return false;
	const encoded = match[1] as string;
	const bytes = Buffer.from(encoded, "base64url");
	return bytes.toString("base64url") === encoded && match[2] === keyCheck(bytes) && random(bytes);
}

/**
 * One listing cursor key, checked exactly as Sharing's `captureSecretKey` checks it: a string must
 * be a generated key (`generateListingCursorKey()`), and a `Uint8Array` must hold at least 32
 * bytes with at least 8 distinct values. A `Uint8Array` is copied once, privately; a detached one
 * is refused.
 */
function cursorKey(entry: unknown, where: string): string | Uint8Array {
	const refusal = `${where} must be a generateListingCursorKey() string or a Uint8Array of at least ${MIN_KEY_BYTES} random bytes`;
	if (typeof entry === "string") return generatedKey(entry) ? entry : invalid(refusal);
	noProxy(entry, where);
	if (!isUint8Array(entry)) return invalid(refusal);
	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(entry);
	} catch {
		return invalid(`${where} must not be a detached Uint8Array`);
	}
	if (bytes.byteLength < MIN_KEY_BYTES || !random(bytes)) return invalid(refusal);
	return bytes;
}

/**
 * The listing cursor key or rotation list (1 to `MAX_LISTING_CURSOR_KEYS` keys), captured once.
 * The answer makes a fresh copy on every call, so no caller ever holds the captured bytes.
 */
function captureListingCursorKey(value: unknown): () => CapturedBoundTenancy["listingCursorKey"] {
	noProxy(value, "listingCursorKey");
	if (!Array.isArray(value)) {
		const key = cursorKey(value, "listingCursorKey");
		return () => (typeof key === "string" ? key : new Uint8Array(key));
	}
	const entries = dense(value, "listingCursorKey", MAX_LISTING_CURSOR_KEYS);
	if (entries.length === 0) invalid("listingCursorKey must be a non-empty list");
	const keys = entries.map((entry, index) => cursorKey(entry, `listingCursorKey.${index}`));
	return () =>
		Object.freeze(keys.map((key) => (typeof key === "string" ? key : new Uint8Array(key))));
}

const RESOURCE_KEYS = [
	"allowLeave",
	"memberRoles",
	"ownershipRole",
	"actions",
	"management",
	"inheritance",
	"adapter",
];
const DESCRIPTOR_KEYS = [
	"resourceType",
	"table",
	"tenantColumn",
	"idColumn",
	"tenantSqlType",
	"resourceSqlType",
	"resourceVersionColumn",
	"sharingRevisionColumn",
	"resourceFromRow",
	"resourceVersion",
	"resourceColumns",
	"sharingTablePrefix",
	"hierarchyControl",
];

function captureResource(value: unknown, where: string): Readonly<Record<string, unknown>> {
	const resource = plain(value, where, RESOURCE_KEYS, {
		adapter: "the kit builds every storage adapter",
	});
	absent(
		resource,
		"inheritance",
		`${where}.inheritance: inherited access is not available on a bound tenancy kit`,
	);
	return data(resource, where) as Readonly<Record<string, unknown>>;
}

/** Descriptor fields only PostgreSQL has (the catalog planner's `POSTGRES_ONLY_FIELDS`). */
const POSTGRES_ONLY_DESCRIPTOR_KEYS = ["tenantSqlType", "resourceSqlType"] as const;

function captureDescriptor(
	value: unknown,
	where: string,
	dialect: "postgres" | "sqlite",
): Readonly<Record<string, unknown>> {
	const descriptor = plain(value, where, DESCRIPTOR_KEYS);
	// Refused by presence, as the catalog planner refuses them: an own key given as `undefined`
	// would otherwise be dropped from the copy below and never reach that check.
	if (dialect === "sqlite")
		for (const key of POSTGRES_ONLY_DESCRIPTOR_KEYS)
			absent(descriptor, key, `${where}.${key} is PostgreSQL only`);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(descriptor)) {
		const entry = descriptor[key];
		if (entry === undefined) continue;
		copy[key] =
			key === "resourceFromRow" || key === "resourceVersion"
				? callback(entry, `${where}.${key}`)
				: data(entry, `${where}.${key}`);
	}
	return Object.freeze(copy);
}

/**
 * The invitation token protector, copied privately: `issue` and `digest` (both required) and any
 * other function by identity, never called during capture; every other own field as structural
 * data, its key material (`Uint8Array`) copied. Every object is refused if it is a Proxy, and every
 * field must be an own enumerable data property, before any value is used.
 *
 * Only frozen `issue` and `digest` methods are returned. Each calls the given function with the
 * private copy as `this`, so a protector that reads its own key (`this.key`) reads the copy, and
 * the copy is reachable from nowhere else.
 */
function captureInvitationTokens(value: unknown): InvitationTokenProtector {
	const where = "invitationTokens";
	noProxy(value, where);
	if (typeof value !== "object" || value === null) invalid(`${where} must be an object`);
	const given = openRecord(value, where);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(given)) {
		const entry = given[key];
		copy[key] =
			typeof entry === "function"
				? callback(entry, `${where}.${key}`)
				: data(entry, `${where}.${key}`, 8, 0, true);
	}
	for (const key of ["issue", "digest"])
		if (typeof copy[key] !== "function") invalid(`${where}.${key} must be a function`);
	const protector = Object.freeze(copy);
	const issue = protector.issue as InvitationTokenProtector["issue"];
	const digest = protector.digest as InvitationTokenProtector["digest"];
	return Object.freeze({
		issue() {
			const result: unknown = Reflect.apply(issue, protector, []);
			noProxy(result, "invitationTokens.issue result");
			if (typeof result !== "object" || result === null)
				invalid("invitationTokens.issue must return an object");
			const token = (key: "secret" | "digest"): string => {
				const field = Object.getOwnPropertyDescriptor(result, key);
				if (!field || !("value" in field) || typeof field.value !== "string")
					invalid(`invitationTokens.issue must return an own string data property ${key}`);
				return field.value;
			};
			return Object.freeze({ secret: token("secret"), digest: token("digest") });
		},
		digest(secret: string) {
			const result: unknown = Reflect.apply(digest, protector, [secret]);
			if (typeof result !== "string") invalid("invitationTokens.digest must return a string");
			return result;
		},
	});
}

/**
 * `sharingOptions`: only the keys Sharing reads from a kit, each checked synchronously exactly as
 * Sharing's construction checks it (`packages/sharing/src/sharing.ts`, `captureSharingOptions`), and
 * at least as strictly. An `undefined` value is absent. Callbacks are captured once,
 * never called: `mutationBackoffMs` and `mutationWait` must be functions; `clock` and `ids` must be
 * plain objects whose `now` and `next` are own function data properties, and none of them
 * may be a Proxy. `mutationRetries` is an integer from 0 to 10 and `maxInvitationTtlMs` a positive
 * finite number.
 */
function captureSharingOptions(value: unknown): CapturedSharingOptions {
	const given = plain(value, "sharingOptions", [
		"clock",
		"ids",
		"mutationRetries",
		"mutationBackoffMs",
		"mutationWait",
		"maxInvitationTtlMs",
	]);
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(given)) {
		const entry = given[key];
		if (entry === undefined) continue;
		const where = `sharingOptions.${key}`;
		switch (key) {
			case "mutationRetries":
				if (
					!Number.isInteger(entry) ||
					(entry as number) < 0 ||
					(entry as number) > MAX_MUTATION_RETRIES
				)
					invalid(`${where} must be an integer from 0 to ${MAX_MUTATION_RETRIES}`);
				copy[key] = entry;
				break;
			case "maxInvitationTtlMs":
				if (!Number.isFinite(entry) || (entry as number) <= 0)
					invalid(`${where} must be a positive finite number`);
				copy[key] = entry;
				break;
			case "mutationBackoffMs":
			case "mutationWait":
				copy[key] = callback(entry, where);
				break;
			default: {
				// `clock` or `ids`: retain the receiver and the checked method separately.
				noProxy(entry, where);
				if (typeof entry !== "object" || entry === null) invalid(`${where} must be an object`);
				const prototype = Object.getPrototypeOf(entry);
				noProxy(prototype, where);
				if (prototype !== Object.prototype && prototype !== null)
					invalid(`${where} must be a plain object`);
				const method = key === "clock" ? "now" : "next";
				const descriptor = Object.getOwnPropertyDescriptor(entry, method);
				if (!descriptor || !("value" in descriptor))
					invalid(`${where}.${method} must be a function data property`);
				const invoke = callback<() => Date | string>(descriptor.value, `${where}.${method}`);
				copy[key] = Object.freeze({ [method]: () => Reflect.apply(invoke, entry, []) });
			}
		}
	}
	return Object.freeze(copy) as CapturedSharingOptions;
}

function captureStorage(value: unknown): CapturedBoundStorage {
	const where = "storage";
	const storage = plain(
		value,
		where,
		["dialect", "pool", "executor", "database", "maxConnections"],
		{
			policyStore: "a policy store is not available on a bound tenancy kit",
			authBinding: "ORM bindings use their own bound factories",
		},
	);
	if (storage.dialect === "postgres") {
		for (const key of ["database", "maxConnections"])
			absent(storage, key, "storage.database and storage.maxConnections are SQLite only");
		return Object.freeze({
			dialect: "postgres" as const,
			pool: opaque(storage.pool, "storage.pool"),
			executor: opaque(storage.executor, "storage.executor") as PostgresSqlExecutor,
		});
	}
	if (storage.dialect === "sqlite") {
		for (const key of ["pool", "executor"])
			absent(storage, key, "storage.pool and storage.executor are PostgreSQL only");
		const maxConnections = storage.maxConnections;
		if (
			maxConnections !== undefined &&
			(typeof maxConnections !== "number" ||
				!Number.isInteger(maxConnections) ||
				maxConnections < 1 ||
				maxConnections > 32)
		)
			invalid("storage.maxConnections must be an integer from 1 to 32");
		return Object.freeze({
			dialect: "sqlite" as const,
			database: opaque(storage.database, "storage.database") as BunSqliteRawDatabase,
			...(maxConnections === undefined ? {} : { maxConnections }),
		});
	}
	return invalid('storage.dialect must be "postgres" or "sqlite"');
}

function captureTables(
	value: unknown,
	dialect: "postgres" | "sqlite",
): BetterAuthTables | undefined {
	if (value === undefined) {
		if (dialect === "postgres")
			invalid("betterAuthTables.schema is required on a bound PostgreSQL kit");
		return undefined;
	}
	const organization = "organization member and team tables are not used by a bound tenancy kit";
	const tables = plain(value, "betterAuthTables", ["schema", "user", "fields"], {
		member: organization,
		team: organization,
		teamMember: organization,
	});
	if (dialect === "sqlite") absent(tables, "schema", "betterAuthTables.schema is PostgreSQL only");
	if (dialect === "postgres" && tables.schema === undefined)
		invalid("betterAuthTables.schema is required on a bound PostgreSQL kit");
	const copy: Record<string, unknown> = Object.create(null);
	for (const key of ["schema", "user"] as const)
		if (tables[key] !== undefined) copy[key] = sqlName(tables[key], `betterAuthTables.${key}`);
	if (tables.fields !== undefined) {
		const memberField = "organization member fields are not used by a bound tenancy kit";
		const fields = plain(
			tables.fields,
			"betterAuthTables.fields",
			["userId", "userEmail", "userEmailVerified", "userName"],
			{
				memberId: memberField,
				memberOrganizationId: memberField,
				memberUserId: memberField,
				memberRole: memberField,
			},
		);
		for (const [key, name] of Object.entries(fields))
			if (name !== undefined) sqlName(name, `betterAuthTables.fields.${key}`);
		copy.fields = fields;
	}
	return Object.freeze(copy) as BetterAuthTables;
}

/**
 * The discriminant, read from its own descriptor without running a getter. `undefined` is the
 * organization arm by omission. An inherited, accessor, hidden (non-enumerable) or Proxy
 * discriminant is refused, as is a malformed, null, unknown or incomplete mode.
 */
function discriminant(
	options: object,
): { readonly mode: string; readonly record: Readonly<Record<string, unknown>> } | undefined {
	const found = chainDescriptor(options, "tenancy", "options");
	if (found === undefined) return undefined;
	if (!found.own) invalid("options.tenancy must be an own property");
	const { descriptor } = found;
	if (!("value" in descriptor)) invalid("options.tenancy must be a data property");
	if (descriptor.enumerable !== true) invalid("options.tenancy must be enumerable");
	if (descriptor.value === undefined) return undefined;
	if (descriptor.value === null) invalid("options.tenancy must not be null");
	const record = plain(descriptor.value, "tenancy", ["mode", "tenantId", "membership", "user"]);
	const mode = record.mode;
	if (typeof mode !== "string" || !MODES.has(mode))
		invalid('tenancy.mode must be "organization", "single" or "membership-table"');
	if (mode === "organization" && Object.keys(record).length !== 1)
		invalid("an organization tenancy has only its mode");
	return { mode, record };
}

/**
 * Refuse any bound-only field on the organization arm, own or inherited, without reading it; and,
 * when the tenancy is named explicitly, the retired top-level `families` too (a mixed arm).
 */
function noOrphanedBindingFields(options: object, explicit: boolean): void {
	for (const key of BOUND_ONLY)
		if (chainDescriptor(options, key, "options") !== undefined)
			invalid(`options.${key} needs a bound tenancy mode`);
	if (explicit && chainDescriptor(options, "families", "options") !== undefined)
		invalid(`options.families: ${RETIRED_FAMILIES}`);
}

/**
 * Capture the private tenancy input once. The organization arm returns `{ mode: "organization" }`
 * and reads nothing further. A bound arm is captured completely, synchronously, and its verifier
 * input is derived from the captured resources and descriptors.
 */
export function captureTenancyOptions(options: unknown): CapturedTenancyOptions {
	noProxy(options, "options");
	if (typeof options !== "object" || options === null) invalid("options are required");
	const found = discriminant(options);
	if (found === undefined || found.mode === "organization") {
		noOrphanedBindingFields(options, found !== undefined);
		return Object.freeze({ mode: "organization" as const });
	}
	const root = plain(options, "options", COMMON_KEYS, REFUSED_IN_BOUND);
	const storage = captureStorage(root.storage);
	const dialect = storage.dialect;
	let betterAuthTables: BetterAuthTables | undefined;
	let tables: ResolvedBetterAuthTables;
	try {
		betterAuthTables = captureTables(root.betterAuthTables, dialect);
		tables = resolveTables(betterAuthTables);
	} catch (error) {
		if (error instanceof TypeError) invalid(error.message);
		throw error;
	}
	const tenancy = captureTenancy(found.record, dialect);
	if (root.deploymentId === undefined) invalid("deploymentId is required on a bound tenancy kit");
	// Exactly the wire's rule, so the bound policy label input never refuses a captured deployment.
	if (!isBoundDeploymentId(root.deploymentId))
		invalid(
			`deploymentId must be a non-empty, well-formed string of at most ${MAX_DEPLOYMENT_ID_LENGTH} UTF-16 code units`,
		);
	const deploymentId = root.deploymentId;
	// The PostgreSQL deployment anchor stores the deployment as text, which cannot hold a NUL.
	if (dialect === "postgres" && deploymentId.includes("\0"))
		invalid("deploymentId must not contain NUL on PostgreSQL");
	if (root.ledger === undefined) invalid("ledger is required on a bound tenancy kit");
	const given = plain(root.ledger, "ledger", ["schema", "deployment", "families", "bindings"]);
	if (dialect === "sqlite") absent(given, "schema", "ledger.schema is PostgreSQL only");
	const ledgerCopy: Record<string, unknown> = Object.create(null);
	const ledgerSchema = optionalText(given.schema, "ledger.schema");
	if (ledgerSchema !== undefined) ledgerCopy.schema = ledgerSchema;
	for (const key of ["deployment", "families", "bindings"] as const)
		ledgerCopy[key] = text(given[key], `ledger.${key}`);
	const ledger = Object.freeze(ledgerCopy) as unknown as BindingVerifierOptions["ledger"];
	if (root.catalog === undefined) invalid("catalog is required on a bound tenancy kit");
	const catalogRefusal =
		"resource families and descriptors derive from the kit; give only sharingSchema";
	const catalog = plain(root.catalog, "catalog", dialect === "postgres" ? ["sharingSchema"] : [], {
		resourceTypes: catalogRefusal,
		descriptors: catalogRefusal,
		families: catalogRefusal,
		expectedCatalog: catalogRefusal,
		plan: catalogRefusal,
		...(dialect === "sqlite" ? { sharingSchema: "catalog.sharingSchema is PostgreSQL only" } : {}),
	});
	if (dialect === "postgres" && catalog.sharingSchema === undefined)
		invalid("catalog.sharingSchema is required on a bound PostgreSQL kit");
	if (dialect === "postgres") text(catalog.sharingSchema, "catalog.sharingSchema");

	const definition = plain(root.definition, "definition", ["policy", "resources"]);
	// The policy is structural data, copied and deeply frozen here, so a caller that mutates a rule
	// after capture changes nothing. Its canonicalization (`definePolicy`) is the kit builder's, as
	// on the factory's delegated path.
	noProxy(definition.policy, "definition.policy");
	if (typeof definition.policy !== "object" || definition.policy === null)
		invalid("definition.policy must be an object");
	const policy = data(definition.policy, "definition.policy", MAX_POLICY_DEPTH) as object;
	const resourceRecord = openRecord(definition.resources, "definition.resources");
	const resourceTypes = Object.keys(resourceRecord);
	if (resourceTypes.length < 1 || resourceTypes.length > MAX_BOUND_FAMILIES)
		invalid(`definition.resources must name 1 to ${MAX_BOUND_FAMILIES} resource types`);
	const resources: Record<string, unknown> = Object.create(null);
	for (const type of resourceTypes)
		resources[type] = captureResource(resourceRecord[type], `definition.resources.${type}`);

	const descriptorRecord = openRecord(root.descriptors, "descriptors");
	const descriptorTypes = Object.keys(descriptorRecord);
	for (const type of descriptorTypes)
		if (!Object.hasOwn(resources, type))
			invalid(`descriptors.${type} has no resource in definition.resources`);
	const descriptors: Record<string, Readonly<Record<string, unknown>>> = Object.create(null);
	for (const type of resourceTypes) {
		if (!Object.hasOwn(descriptorRecord, type)) invalid(`descriptors.${type} is required`);
		const descriptor = captureDescriptor(descriptorRecord[type], `descriptors.${type}`, dialect);
		if (descriptor.resourceType !== type)
			invalid(`descriptors.${type}.resourceType must be "${type}"`);
		descriptors[type] = descriptor;
	}
	Object.freeze(descriptors);

	const invitationTokens = captureInvitationTokens(root.invitationTokens);
	if (root.listingCursorKey === undefined) invalid("listingCursorKey is required");
	const listingCursorKey = captureListingCursorKey(root.listingCursorKey);
	let inspection: CapturedBoundTenancy["inspection"];
	if (root.inspection !== undefined) {
		const given = plain(root.inspection, "inspection", ["audit", "limiter"]);
		inspection = Object.freeze({
			audit: captureInspectionHook(given.audit, "append", "inspection.audit"),
			limiter: captureInspectionHook(given.limiter, "acquire", "inspection.limiter"),
		});
	}
	const maxBodyBytes = root.maxBodyBytes;
	// `createSharingCore()`'s own range; `null` is refused here (absent is `undefined`).
	if (
		maxBodyBytes !== undefined &&
		!(
			Number.isInteger(maxBodyBytes) &&
			(maxBodyBytes as number) >= 1 &&
			(maxBodyBytes as number) <= MAX_BODY_BYTES
		)
	)
		invalid(`maxBodyBytes must be an integer from 1 to ${MAX_BODY_BYTES}`);
	const onInternalError =
		root.onInternalError === undefined
			? undefined
			: callback<NonNullable<CapturedBoundTenancy["onInternalError"]>>(
					root.onInternalError,
					"onInternalError",
				);
	const sharingOptions =
		root.sharingOptions === undefined ? undefined : captureSharingOptions(root.sharingOptions);

	const catalogOptions: DerivedCatalogOptions = Object.freeze({
		resourceTypes: Object.freeze([...resourceTypes]),
		descriptors: descriptors as unknown as DerivedCatalogOptions["descriptors"],
		...(dialect === "postgres" ? { sharingSchema: catalog.sharingSchema as string } : {}),
	});
	const verifier = Object.freeze({
		options: Object.freeze({ tenancy, deploymentId, ledger, catalog: catalogOptions }),
		context: Object.freeze({ tables, dialect }),
	});
	return Object.freeze({
		mode: tenancy.mode as "single" | "membership-table",
		dialect,
		storage,
		betterAuthTables,
		tables,
		definition: Object.freeze({ policy, resources: Object.freeze(resources) }),
		descriptors,
		invitationTokens,
		get listingCursorKey() {
			return listingCursorKey();
		},
		inspection,
		maxBodyBytes: maxBodyBytes as number | undefined,
		onInternalError,
		sharingOptions,
		tenancy,
		deploymentId,
		ledger,
		catalog: catalogOptions,
		verifier,
	}) as CapturedBoundTenancy;
}

/** Whether the guard checked the options (`"checked"`) or left a top-level Proxy unread. */
export type OrganizationOnlyCheck = "checked" | "deferred";

function organizationOnly(options: object): void {
	const found = discriminant(options);
	if (found !== undefined && found.mode !== "organization")
		invalid(`tenancy mode "${found.mode}" is not available through this entry point`);
	noOrphanedBindingFields(options, found !== undefined);
}

/**
 * The published factories' guard until the bound arms are published: refuse, synchronously and
 * before any getter runs, any options that are not the organization arm. A non-object is left to
 * the factory's own refusal (`"checked"`).
 *
 * A top-level Proxy (plain, callable or revoked) is not read at all and answers `"deferred"`: the
 * factory's own capture lists its keys once and reads each own descriptor once (a trap's error is
 * that capture's `INVALID_OPTIONS` cause), and the factory then calls
 * `assertOrganizationOnlySnapshot` over that copy. Anything else is checked here; a Proxy on the
 * prototype chain or as the discriminant is refused without running a trap.
 */
export function assertOrganizationOnlyOptions(options: unknown): OrganizationOnlyCheck {
	if (isProxy(options)) return "deferred";
	if (typeof options !== "object" || options === null) return "checked";
	organizationOnly(options);
	return "checked";
}

/**
 * The guard over the factory's own-data copy of options `assertOrganizationOnlyOptions` deferred
 * (its single descriptor pass): the same refusals (a bound, unknown or Proxy discriminant, an
 * orphaned bound-only field, a mixed `families`), reading only the copy, so no trap of the
 * caller's Proxy runs again.
 */
export function assertOrganizationOnlySnapshot(snapshot: unknown): void {
	noProxy(snapshot, "options");
	if (typeof snapshot !== "object" || snapshot === null) invalid("options are required");
	organizationOnly(snapshot);
}
