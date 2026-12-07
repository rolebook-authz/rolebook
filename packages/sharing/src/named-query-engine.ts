/**
 * The driver-neutral named-query engine (ROLEBOOK-69). It owns registry and request validation,
 * cursor v1, the page state machine, the canonical checks, the deadline, the concurrent-page limit
 * and `close()`. It never sees SQL: each first-party driver supplies a `NamedQueryDriver` that opens
 * one `NamedQueryPageSession` per page.
 *
 * ## The page-session contract (what a driver implements)
 *
 * One session is one database read transaction on one connection. The engine calls its methods
 * strictly sequentially, never concurrently, in this order:
 *
 *   begin -> selectRuntime -> resolvePrincipal -> expiryDependenciesLive -> verifySource
 *         -> (fetchCandidates -> hydrate)* -> commit
 *
 * and calls `abort()` instead of continuing whenever it stops early (a stale cursor, a fault, the
 * deadline, `close()`). After `abort()` every pending or later call may reject; the engine ignores
 * the outcome. A driver must:
 *
 * - `openPage(deadline)`: return synchronously without database I/O. The deadline's
 *   `remainingMs()` is the positive whole milliseconds left (0 when expired); a driver bounds every
 *   acquisition and statement by it (PostgreSQL: `statement_timeout`/`lock_timeout` set to the
 *   remaining milliseconds before each statement; SQLite: the worker lease deadline) and treats
 *   `signal` as cancellation.
 * - `begin()`: acquire the connection, open ONE read transaction (PostgreSQL SERIALIZABLE; SQLite a
 *   deferred transaction whose snapshot is established by `SCHEMA_SNAPSHOT_SQL`), establish the
 *   snapshot, then read the database clock with the driver's existing authorization-clock query
 *   before any authority read. It returns that one `evaluatedAt` (ISO 8601 UTC, milliseconds),
 *   which governs the whole page. No DML or DDL may run in the transaction.
 * - `selectRuntime(tenantId, evaluatedAt)`: read the stored policy pointer, version and tenant
 *   custom roles through the transaction and return the `VersionedTransactionRuntime` build. This
 *   pins one generation and custom-role set for the page.
 * - `resolvePrincipal(input)`: call the configured resolver's
 *   `resolveQueryPrincipalInTransaction` with the transaction executor and the captured
 *   `evaluatedAt`, returning its raw output (the engine validates it).
 * - `expiryDependenciesLive(dependencies, evaluatedAt)`: whether every dependency (a driver-format
 *   timestamp) is strictly after `evaluatedAt`, judged by the database's own parser.
 * - `verifySource(query)`: prove at runtime what construction could not: the table and columns
 *   exist with a supported storage type for their registered type, tenant and ID columns are
 *   non-null text (no native UUID), and strings compare by binary UTF-8 order. Throw otherwise.
 * - `fetchCandidates(input)`: return at most `limit` rows of the tenant's source table that satisfy
 *   every predicate, strictly after `after` in the query's total key order (see
 *   `compareCandidatePositions`), in that order, with typed values: integers as safe integers,
 *   booleans as booleans, strings as strings, SQL NULL as `null`. Each row carries the tenant and
 *   ID, the sort value and the value of every filter column. Fewer rows than `limit` means the
 *   source is exhausted; an empty result is always EOF. Values the driver cannot decode exactly
 *   (an int8 outside the safe range, a wrong storage type) must throw, never be coerced.
 * - `hydrate(input)`: load, through the same transaction, the authoritative resource snapshot of
 *   every listed ID: the resource row, its single owner row and the memberships of `principals`
 *   that are live at `evaluatedAt`, with each membership's `expiresAt` removed after that exact SQL
 *   filtering. `hierarchy`, when the runtime has one, is the evaluating hierarchy runtime so an
 *   enrolled tenant is read at that read point instead of refused as a flat page. A missing
 *   resource or owner, a duplicate or an undecodable row must throw.
 * - `commit()`: commit the read transaction and release the connection clean.
 * - `abort()`: idempotent; roll back once nothing is outstanding and discard the connection. A late
 *   connection is discarded without BEGIN.
 * - `settled`: resolve once the connection is released or discarded and nothing is outstanding.
 *   The engine keeps the page's slot charged until then, so work that never settles keeps
 *   occupying its slot.
 */
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import {
	allowedLoadedQueryAccess,
	captureResolvedPrincipal,
	requestingPrincipals,
} from "./access.js";
import { createNamedQueryCursorSealer, type NamedQueryCursorScope } from "./cursors.js";
import { computeEffectivePolicyDigest } from "./effective-policy-digest.js";
import { authorizationFactsForMutation } from "./execution.js";
import { type HierarchyReadRuntime, hierarchyReadRuntime } from "./hierarchy-runtime.js";
import {
	type CursorExpectation,
	type NamedQueryCursorPayload,
	openNamedQueryCursor,
	policyAndTimeCompatible,
	sealNamedQueryCursor,
} from "./named-query-cursor.js";
import { QueryCloseError, QueryConfigurationError } from "./named-query-errors.js";
import {
	type CandidatePosition,
	type CapturedQueryBinding,
	type CapturedQueryDefinition,
	type CompiledQuery,
	captureQueryBinding,
	captureRequest,
	compareCandidatePositions,
	compileRegistry,
	nameGrammar,
	type NormalizedPredicate,
	normalizePredicates,
	predicateHolds,
	sha256Json,
	strictId,
	typedScalar,
} from "./named-query-registry.js";
import type {
	AuthorizedQueries,
	QueryResult,
	QueryScalar,
	TenantAuthorizedQueries,
} from "./named-query-types.js";
import type { TransactionRuntimeBuild } from "./transaction-runtime-registry.js";
import type {
	ResourceKey,
	SharingAccessSnapshot,
	SharingResourceConfigurations,
	TenantPrincipal,
} from "./types.js";

export const NAMED_QUERY_PAGE = Object.freeze({
	deadlineMs: 2_000,
	batch: 200,
	candidateCap: 2_000,
	maxConcurrentPages: 32,
	closeMs: 1_000,
	maxExpiryDependencies: 1_024,
	maxExpiryDependencyLength: 128,
});

export interface NamedQueryPageDeadline {
	/** Whole milliseconds left, at least 1 while the page is live; 0 once it has expired. */
	remainingMs(): number;
	/** Aborted when the deadline expires or the factory closes. */
	readonly signal: AbortSignal;
}

/** One typed source row, as a driver returns it. */
export interface NamedQuerySourceRow {
	readonly tenantId: unknown;
	readonly id: unknown;
	readonly sortValue: unknown;
	/** Every registered filter column, by column name. */
	readonly columns: Readonly<Record<string, unknown>>;
}

export interface NamedQueryPageSession {
	begin(): Promise<{ readonly evaluatedAt: string }>;
	selectRuntime(input: {
		readonly tenantId: string;
		readonly evaluatedAt: string;
	}): Promise<TransactionRuntimeBuild>;
	resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly evaluatedAt: string;
	}): Promise<unknown>;
	expiryDependenciesLive(input: {
		readonly dependencies: readonly string[];
		readonly evaluatedAt: string;
	}): Promise<boolean>;
	verifySource(query: CompiledQuery): Promise<void>;
	fetchCandidates(input: {
		readonly tenantId: string;
		readonly query: CompiledQuery;
		readonly predicates: readonly NormalizedPredicate[];
		readonly after?: CandidatePosition;
		readonly limit: number;
		/**
		 * The evaluating read runtime (versioned instances). An enrolled tenant's admission and
		 * inheritance binding are checked against it before any candidate is scanned.
		 */
		readonly hierarchy?: HierarchyReadRuntime;
		/** The page's evaluation instant (the same one hydration uses). */
		readonly evaluatedAt: string;
	}): Promise<readonly NamedQuerySourceRow[]>;
	hydrate(input: {
		readonly tenantId: string;
		readonly resourceIds: readonly string[];
		readonly principals: readonly ResourceRef[];
		readonly evaluatedAt: string;
		readonly hierarchy?: HierarchyReadRuntime;
	}): Promise<readonly SharingAccessSnapshot[]>;
	commit(): Promise<void>;
	abort(): void;
	readonly settled: Promise<void>;
}

export interface NamedQueryDriver {
	openPage(deadline: NamedQueryPageDeadline): NamedQueryPageSession;
}

/** Engine timing hooks. Production uses `performance.now()` and `setTimeout`; tests inject fakes. */
export interface NamedQueryTiming {
	readonly now: () => number;
	/** Call `callback` after `milliseconds`; return a function that cancels it. */
	readonly schedule: (milliseconds: number, callback: () => void) => () => void;
}

export interface NamedQueryEngineOptions {
	readonly queries: unknown;
	readonly listingCursorKey: unknown;
	readonly environmentId: unknown;
	/** The sharing definition's resource catalog (`VersionedTransactionRuntime.definitionResources`). */
	readonly catalog: SharingResourceConfigurations;
	/** The adapter object the catalog must configure for every query's resource type. */
	readonly adapter: object;
	readonly driver: NamedQueryDriver;
	/** Driver-specific static checks of one captured definition; return `false` to reject. */
	readonly acceptDefinition: (definition: CapturedQueryDefinition) => boolean;
	readonly timing?: NamedQueryTiming;
}

const defaultTiming: NamedQueryTiming = Object.freeze({
	now: () => performance.now(),
	schedule: (milliseconds: number, callback: () => void) => {
		const timer = setTimeout(callback, milliseconds);
		return () => clearTimeout(timer);
	},
});

type Failure = Extract<QueryResult, { ok: false }>;
const failure = (code: Failure["code"]): Failure => Object.freeze({ ok: false, code });
const INVALID_REQUEST = failure("INVALID_REQUEST");
const STALE = failure("CURSOR_STALE_RESTART");
const UNAVAILABLE = failure("QUERY_UNAVAILABLE");

/** Thrown inside a page to end it `QUERY_UNAVAILABLE`; it never leaves the engine. */
const PAGE_FAULT = Object.freeze(new Error("Named query page fault"));
const fault = (): never => {
	throw PAGE_FAULT;
};

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function evaluationInstant(value: unknown): number {
	if (typeof value !== "string" || !ISO_MS.test(value)) return fault();
	const at = Date.parse(value);
	if (!Number.isSafeInteger(at) || at < 0 || new Date(at).toISOString() !== value) return fault();
	return at;
}

/** A source row validated against the query, the tenant and the predicates. */
interface Candidate {
	readonly position: CandidatePosition;
}

function validateRow(
	raw: unknown,
	tenantId: string,
	compiled: CompiledQuery,
	predicates: readonly NormalizedPredicate[],
): Candidate {
	if (raw === null || typeof raw !== "object") return fault();
	const row = raw as NamedQuerySourceRow;
	const { tenantId: rowTenant, id, sortValue, columns } = row;
	if (rowTenant !== tenantId || !strictId(id)) return fault();
	const { definition } = compiled;
	let position: CandidatePosition;
	if (sortValue === null) position = { null: true, id };
	else {
		const value = typedScalar(definition.sort.type, sortValue);
		if (value === undefined) return fault();
		position = { null: false, value, id };
	}
	if (columns === null || typeof columns !== "object") return fault();
	const typed = new Map<string, QueryScalar | null>();
	for (const { column, type } of compiled.filterColumns) {
		if (!Object.hasOwn(columns, column)) return fault();
		const value = columns[column];
		if (value === null) typed.set(column, null);
		else {
			const scalar = typedScalar(type, value);
			if (scalar === undefined) return fault();
			typed.set(column, scalar);
		}
	}
	// Defence in depth: a row the database returned must satisfy every predicate exactly.
	for (const predicate of predicates) {
		const filter = definition.filters[predicate.field];
		if (!filter || !predicateHolds(filter.type, predicate, typed.get(filter.column) ?? null))
			return fault();
	}
	return { position: Object.freeze(position) };
}

/** Validate the resolver output under the existing complete-local-projection contract. */
function capturePrincipalResolution(
	raw: unknown,
	binding: CapturedQueryBinding,
): { readonly principal: TenantPrincipal; readonly expiryDependencies: readonly string[] } {
	// Copy the resolver's answer once into plain JSON, as the protected-write path does, so every
	// later check and the binding read the same values.
	let copy: unknown;
	try {
		copy = JSON.parse(canonicalValueJson(raw));
	} catch {
		return fault();
	}
	if (copy === null || typeof copy !== "object" || Array.isArray(copy)) return fault();
	const {
		principal: rawPrincipal,
		authority,
		expiryDependencies,
		revisions,
	} = copy as Record<string, unknown>;
	if (
		authority !== "complete-local-projection" ||
		!Array.isArray(expiryDependencies) ||
		expiryDependencies.length > NAMED_QUERY_PAGE.maxExpiryDependencies ||
		!expiryDependencies.every(
			(at) =>
				typeof at === "string" &&
				at.length > 0 &&
				at.length <= NAMED_QUERY_PAGE.maxExpiryDependencyLength,
		) ||
		!Array.isArray(revisions) ||
		!revisions.every(
			(revision) =>
				revision !== null &&
				typeof revision === "object" &&
				(revision.domain === "identityProjection" || revision.domain === "groupMembership") &&
				typeof revision.scope === "string" &&
				typeof revision.revision === "string",
		) ||
		!revisions.some((revision) => revision.domain === "identityProjection")
	)
		return fault();
	const principal = captureResolvedPrincipal(
		{ tenantId: binding.tenantId, actor: binding.actor },
		binding.actor,
		rawPrincipal as TenantPrincipal,
	);
	// An ineligible, expired or malformed principal is unavailable, never an empty page.
	if (!principal) return fault();
	const facts = authorizationFactsForMutation(principal, binding.tenantId, principal.groups ?? []);
	if (!facts || !facts.some((fact) => fact.group === undefined)) return fault();
	return { principal, expiryDependencies: Object.freeze([...expiryDependencies]) };
}

interface PageRequest {
	readonly binding: CapturedQueryBinding;
	readonly compiled: CompiledQuery;
	readonly predicates: readonly NormalizedPredicate[];
	readonly filterDigest: string;
	readonly limit: number;
	readonly cursor?: NamedQueryCursorPayload;
}

/** Create the engine behind a driver's `create...AuthorizedQueries`. Throws `QueryConfigurationError`. */
export function createNamedQueryEngine(options: NamedQueryEngineOptions): AuthorizedQueries {
	const timing = options.timing ?? defaultTiming;
	const { driver, adapter, catalog } = options;
	const environmentId = options.environmentId;
	if (!nameGrammar(environmentId)) throw new QueryConfigurationError();
	let sealer: ReturnType<typeof createNamedQueryCursorSealer>;
	let registry: ReadonlyMap<string, CompiledQuery> | undefined;
	try {
		sealer = createNamedQueryCursorSealer(options.listingCursorKey);
		registry = compileRegistry(options.queries, catalog);
	} catch {
		throw new QueryConfigurationError();
	}
	if (!registry) throw new QueryConfigurationError();
	for (const { definition } of registry.values()) {
		const configuration = catalog[definition.resourceType];
		if (configuration?.adapter !== adapter || options.acceptDefinition(definition) !== true)
			throw new QueryConfigurationError();
	}
	const queries = registry;

	/** Every page from slot admission until its session settles, including abandoned pages. */
	const pages = new Set<Promise<void>>();
	const controllers = new Set<AbortController>();
	let closing = false;
	let cleanup: Promise<unknown> | undefined;

	async function runPage(
		session: NamedQueryPageSession,
		request: PageRequest,
		signal: AbortSignal,
		deadlineAt: number,
	): Promise<QueryResult> {
		const live = () => {
			if (signal.aborted || timing.now() >= deadlineAt) fault();
		};
		const { binding, compiled, predicates, limit } = request;
		const { definition } = compiled;
		const tenantId = binding.tenantId;
		const begun = await session.begin();
		live();
		const evaluatedAtText = begun.evaluatedAt;
		const evaluatedAt = evaluationInstant(evaluatedAtText);
		const build = await session.selectRuntime({ tenantId, evaluatedAt: evaluatedAtText });
		live();
		const access = build.runtime.access;
		const configuration = Object.hasOwn(access.resources, definition.resourceType)
			? access.resources[definition.resourceType]
			: undefined;
		if (
			configuration?.adapter !== adapter ||
			!Object.hasOwn(configuration.actions, definition.action)
		)
			fault();
		const policyDigest = computeEffectivePolicyDigest(access.policy);
		if (request.cursor && !policyAndTimeCompatible(request.cursor, policyDigest, evaluatedAt))
			return STALE;
		const resolved = capturePrincipalResolution(
			await session.resolvePrincipal({
				tenantId,
				subject: binding.actor,
				evaluatedAt: evaluatedAtText,
			}),
			binding,
		);
		live();
		const { principal } = resolved;
		if (
			(await session.expiryDependenciesLive({
				dependencies: resolved.expiryDependencies,
				evaluatedAt: evaluatedAtText,
			})) !== true
		)
			fault();
		live();
		await session.verifySource(compiled);
		live();
		const principals = requestingPrincipals(principal);
		const context = { tenantId, actor: binding.actor };
		const hierarchy = hierarchyReadRuntime(access);
		const items: ResourceKey[] = [];
		let after: CandidatePosition | undefined = request.cursor?.position;
		let checked = 0;
		let stop: "eof" | "result" | "cap";
		for (;;) {
			if (items.length >= limit) {
				stop = "result";
				break;
			}
			if (checked >= NAMED_QUERY_PAGE.candidateCap) {
				stop = "cap";
				break;
			}
			const requested = Math.min(NAMED_QUERY_PAGE.batch, NAMED_QUERY_PAGE.candidateCap - checked);
			const rows = await session.fetchCandidates({
				tenantId,
				query: compiled,
				predicates,
				...(after ? { after } : {}),
				limit: requested,
				...(hierarchy ? { hierarchy } : {}),
				evaluatedAt: evaluatedAtText,
			});
			live();
			if (!Array.isArray(rows) || rows.length > requested) fault();
			// Validate every fetched row, processed or not: types, tenant, predicates, strict order.
			const batch: Candidate[] = [];
			let previous = after;
			for (const raw of rows) {
				const candidate = validateRow(raw, tenantId, compiled, predicates);
				if (
					previous &&
					compareCandidatePositions(definition.sort, previous, candidate.position) >= 0
				)
					fault();
				previous = candidate.position;
				batch.push(candidate);
			}
			if (batch.length === 0) {
				stop = "eof";
				break;
			}
			const snapshots = await session.hydrate({
				tenantId,
				resourceIds: batch.map((candidate) => candidate.position.id),
				principals,
				evaluatedAt: evaluatedAtText,
				...(hierarchy ? { hierarchy } : {}),
			});
			live();
			if (!Array.isArray(snapshots) || snapshots.length !== batch.length) fault();
			const byId = new Map<string, SharingAccessSnapshot>();
			for (const snapshot of snapshots) {
				if (
					snapshot === null ||
					typeof snapshot !== "object" ||
					typeof snapshot.resourceId !== "string" ||
					byId.has(snapshot.resourceId)
				)
					fault();
				byId.set(snapshot.resourceId, snapshot);
			}
			let processed = 0;
			for (const candidate of batch) {
				if (items.length >= limit || checked >= NAMED_QUERY_PAGE.candidateCap) break;
				const id = candidate.position.id;
				const snapshot = byId.get(id);
				if (
					!snapshot ||
					snapshot.tenantId !== tenantId ||
					snapshot.resourceId !== id ||
					snapshot.resource?.ref?.type !== definition.resourceType ||
					snapshot.resource.ref.id !== id
				)
					fault();
				const resource = Object.freeze({ type: definition.resourceType, id });
				const allowed = allowedLoadedQueryAccess(
					access,
					context,
					{ resource, action: definition.action },
					principal,
					snapshot as SharingAccessSnapshot,
					binding.context,
				);
				if (allowed === undefined) fault();
				checked += 1;
				processed += 1;
				after = candidate.position;
				if (allowed) items.push(resource);
			}
			if (processed === batch.length && batch.length < requested) {
				// Every returned row was processed and the source returned fewer than asked: EOF.
				stop = "eof";
				break;
			}
		}
		await session.commit();
		live();
		const exhausted = stop === "eof";
		const completion = stop === "cap" ? "budget_limited" : "complete";
		let nextCursor: string | undefined;
		if (!exhausted) {
			nextCursor = sealNamedQueryCursor(sealer, scopeOf(binding), {
				queryName: definition.name,
				queryVersion: definition.version,
				schemaVersion: definition.schemaVersion,
				queryDigest: compiled.queryDigest,
				filterDigest: request.filterDigest,
				contextDigest: binding.contextDigest,
				sessionDigest: binding.sessionDigest,
				policyDigest,
				position: after as CandidatePosition,
				evaluatedAt,
			});
		}
		live();
		return Object.freeze({
			ok: true,
			page: Object.freeze({
				items: Object.freeze(items),
				...(nextCursor === undefined ? {} : { nextCursor }),
				exhausted,
				completion,
				evaluatedAt,
				queryVersion: definition.version,
				schemaVersion: definition.schemaVersion,
				consistency: "local-snapshot",
				traversal: "live",
			}),
		});
	}

	const scopeOf = (binding: CapturedQueryBinding): NamedQueryCursorScope =>
		Object.freeze({
			environmentId: environmentId as string,
			tenantId: binding.tenantId,
			actor: binding.actor,
		});

	async function query(binding: CapturedQueryBinding, value: unknown): Promise<QueryResult> {
		// The page deadline starts before capture, so validation and hashing count against it.
		const deadlineAt = timing.now() + NAMED_QUERY_PAGE.deadlineMs;
		let request: PageRequest;
		try {
			if (closing) return UNAVAILABLE;
			const captured = captureRequest(value);
			if (!captured) return INVALID_REQUEST;
			const compiled = queries.get(captured.name);
			if (!compiled) return INVALID_REQUEST;
			const predicates = normalizePredicates(compiled, captured.filters);
			if (!predicates) return INVALID_REQUEST;
			const filterDigest = sha256Json(predicates);
			let cursor: NamedQueryCursorPayload | undefined;
			if (captured.cursor !== undefined) {
				const expectation: CursorExpectation = {
					compiled,
					filterDigest,
					contextDigest: binding.contextDigest,
					sessionDigest: binding.sessionDigest,
				};
				const opened = openNamedQueryCursor(sealer, captured.cursor, scopeOf(binding), expectation);
				if (!opened.ok) return failure(opened.code);
				cursor = opened.payload;
			}
			request = {
				binding,
				compiled,
				predicates,
				filterDigest,
				limit: captured.limit,
				...(cursor ? { cursor } : {}),
			};
			if (closing || timing.now() >= deadlineAt) return UNAVAILABLE;
		} catch {
			// A failing clock or any other fault before the database is unavailable, never a throw.
			return UNAVAILABLE;
		}
		if (pages.size >= NAMED_QUERY_PAGE.maxConcurrentPages) return UNAVAILABLE;

		const controller = new AbortController();
		const deadline: NamedQueryPageDeadline = Object.freeze({
			remainingMs: () => Math.max(0, Math.floor(deadlineAt - timing.now())),
			signal: controller.signal,
		});
		let session: NamedQueryPageSession;
		try {
			session = driver.openPage(deadline);
		} catch {
			return UNAVAILABLE;
		}
		const abortSession = () => {
			try {
				session.abort();
			} catch {
				// An abort that throws still leaves the slot charged until `settled`.
			}
		};
		const work = (async () => {
			try {
				const result = await runPage(session, request, controller.signal, deadlineAt);
				if (!result.ok) abortSession();
				return result;
			} catch (error) {
				abortSession();
				throw error;
			}
		})();
		// A settlement that rejects still ends the page's ownership; allSettled absorbs it.
		const slot = Promise.allSettled([work, Promise.resolve().then(() => session.settled)]).then(
			() => {
				pages.delete(slot);
				controllers.delete(controller);
			},
		);
		pages.add(slot);
		controllers.add(controller);

		let cancelTimer: (() => void) | undefined;
		const ended = new Promise<"ended">((resolve) => {
			const end = () => resolve("ended");
			if (controller.signal.aborted) end();
			controller.signal.addEventListener("abort", end, { once: true });
			cancelTimer = timing.schedule(Math.max(0, deadlineAt - timing.now()), () =>
				controller.abort(),
			);
		});
		const outcome = await Promise.race([
			work.then(
				(result) => ({ result }),
				() => ({ result: UNAVAILABLE }),
			),
			ended,
		]);
		cancelTimer?.();
		if (outcome === "ended" || controller.signal.aborted || timing.now() >= deadlineAt) {
			// Expired or closing: answer at once; the slot stays charged until the session settles.
			controller.abort();
			abortSession();
			return UNAVAILABLE;
		}
		controllers.delete(controller);
		return outcome.result;
	}

	const factory: AuthorizedQueries = {
		forTenant(value) {
			const binding = captureQueryBinding(value);
			if (!binding) throw new QueryConfigurationError();
			const tenant: TenantAuthorizedQueries = {
				query: (request) => query(binding, request),
			};
			return Object.freeze(tenant);
		},
		close() {
			if (!cleanup) {
				closing = true;
				for (const controller of controllers) controller.abort();
				cleanup = Promise.allSettled(pages);
			}
			const owned = cleanup;
			return new Promise<void>((resolve, reject) => {
				const cancel = timing.schedule(NAMED_QUERY_PAGE.closeMs, () =>
					reject(new QueryCloseError()),
				);
				void owned.then(() => {
					cancel();
					resolve();
				});
			});
		},
	};
	return Object.freeze(factory);
}
