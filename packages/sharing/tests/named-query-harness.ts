/**
 * An in-memory page-session driver for the driver-neutral named-query engine. It is a test double:
 * the real drivers are proven against real databases in their own packages. Its ordering and
 * predicate logic are written independently of the engine's, so the engine's own validation is
 * exercised rather than echoed.
 */
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	generateListingCursorKey,
	type MemoryPolicyStore,
	type SharingAccessSnapshot,
	type SharingAdapter,
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
} from "../src/index.js";
import {
	type CompiledQuery,
	createNamedQueryEngine,
	getVersionedTransactionRuntime,
	type NamedQueryPageDeadline,
	type NamedQueryPageSession,
	type NamedQuerySourceRow,
	type NamedQueryTiming,
	type NormalizedPredicate,
	type QueryDefinition,
	type CandidatePosition,
} from "../src/internal/transaction-runtime.js";

export const CURSOR_KEY = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
export const OTHER_CURSOR_KEY = generateListingCursorKey();

export const tenantId = "tenant_a";
export const actor = Object.freeze({ type: "user", id: "alice" });
export const ownerRef = Object.freeze({ type: "user", id: "owner" });

export function queryPolicy(version = "1", editorReads = true) {
	return definePolicy({
		version,
		resources: {
			workspace: { actions: ["read"] },
			document: { parent: "workspace", actions: ["read", "update", "share"] },
		},
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
			viewer: {
				scope: "document",
				rules: editorReads ? [{ effect: "allow", permission: "document:read" }] : [],
			},
			blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:read" }] },
			regional: {
				scope: "workspace",
				rules: [
					{
						effect: "allow",
						permission: "document:read",
						where: { fact: "context.region", operator: "equals", value: "eu" },
					},
				],
			},
		},
	} as never);
}

export function sortDefinition(
	overrides: Partial<QueryDefinition> = {},
	sort: Partial<QueryDefinition["sort"]> = {},
): QueryDefinition {
	return {
		name: "documents",
		version: "v1",
		resourceType: "document",
		action: "read",
		schemaVersion: "s1",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		filters: {
			status: {
				column: "status",
				type: "string",
				operators: ["eq", "in", "isNull"],
				disclosable: true,
			},
			rank: {
				column: "rank",
				type: "integer",
				operators: ["eq", "in", "gt", "gte", "lt", "lte", "isNull"],
				disclosable: true,
			},
			title: {
				column: "title",
				type: "string",
				operators: ["eq", "gt", "gte", "lt", "lte"],
				disclosable: true,
			},
			archived: {
				column: "archived",
				type: "boolean",
				operators: ["eq", "in", "isNull"],
				disclosable: true,
			},
		},
		sort: {
			column: "rank",
			type: "integer",
			direction: "asc",
			nulls: "first",
			disclosable: true,
			...sort,
		},
		...overrides,
	};
}

/** The sharing instance's own identity adapter: named-query pages must never call it. */
export const externalIdentity = Object.freeze({
	async resolvePrincipal(): Promise<never> {
		throw new Error("external identity must not be used");
	},
	async matchesInvitationRecipient(): Promise<never> {
		throw new Error("external identity must not be used");
	},
});

/** The memory adapter's policy fence; named-query pages never mutate, so they never reach it. */
export const acceptPolicyFence = () => true as const;

export interface FakeRow {
	tenantId: string;
	id: string;
	columns: Record<string, string | number | boolean | null>;
	owner?: ResourceRef;
	members?: readonly { subject: ResourceRef; role: string; expiresAt?: Date }[];
}

export interface Deferred<T = void> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
}
export function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((a, b) => {
		resolve = a;
		reject = b;
	});
	return { promise, resolve, reject };
}

/** Manual monotonic clock and timers. */
export function fakeTiming(): NamedQueryTiming & { advance(ms: number): void } {
	let now = 1_000;
	const timers = new Set<{ at: number; callback: () => void }>();
	return {
		now: () => now,
		schedule(milliseconds, callback) {
			const timer = { at: now + milliseconds, callback };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
		advance(ms) {
			now += ms;
			// Deleting the current entry while iterating a Set is safe; due timers run once.
			for (const timer of timers) {
				if (timer.at > now) continue;
				timers.delete(timer);
				timer.callback();
			}
		},
	};
}

/** Independent reference order (written separately from the engine's comparator). */
function codePoints(value: string): number[] {
	return Array.from(value, (character) => character.codePointAt(0) as number);
}
function lexical(a: number[], b: number[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++)
		if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number);
	return a.length - b.length;
}
export function referenceCompare(
	sort: QueryDefinition["sort"],
	a: { value: unknown; id: string },
	b: { value: unknown; id: string },
): number {
	const aNull = a.value === null;
	const bNull = b.value === null;
	if (aNull !== bNull) return (aNull ? -1 : 1) * (sort.nulls === "first" ? 1 : -1);
	if (!aNull) {
		let order: number;
		if (sort.type === "string")
			order = lexical(codePoints(a.value as string), codePoints(b.value as string));
		else order = Number(a.value) - Number(b.value);
		if (order !== 0) return Math.sign(order) * (sort.direction === "asc" ? 1 : -1);
	}
	return Math.sign(lexical(codePoints(a.id), codePoints(b.id)));
}

function referenceHolds(
	predicate: NormalizedPredicate,
	type: string,
	value: string | number | boolean | null,
): boolean {
	if (predicate.op === "isNull") return predicate.value === (value === null);
	if (value === null) return false;
	const cmp = (x: unknown, y: unknown) =>
		type === "string"
			? lexical(codePoints(x as string), codePoints(y as string))
			: Number(x) - Number(y);
	switch (predicate.op) {
		case "in":
			return predicate.value.some((item) => cmp(item, value) === 0);
		case "eq":
			return cmp(value, predicate.value) === 0;
		case "gt":
			return cmp(value, predicate.value) > 0;
		case "gte":
			return cmp(value, predicate.value) >= 0;
		case "lt":
			return cmp(value, predicate.value) < 0;
		case "lte":
			return cmp(value, predicate.value) <= 0;
	}
}

export interface SessionRecord {
	readonly calls: string[];
	committed: boolean;
	aborted: boolean;
	readonly settle: Deferred;
	deadline: NamedQueryPageDeadline;
}

export interface Lab {
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly store: MemoryPolicyStore;
	readonly adapter: SharingAdapter;
	readonly rows: FakeRow[];
	readonly sessions: SessionRecord[];
	readonly timing: ReturnType<typeof fakeTiming>;
	evaluatedAt: number;
	/** Principal assignments of the actor (workspace assignments). */
	assignments: unknown[];
	eligible: boolean;
	resolution?: (input: { tenantId: string; subject: ResourceRef }) => unknown;
	expiryLive: boolean;
	verifyFails: boolean;
	holdSettle: boolean;
	beginGate?: Promise<void>;
	beforeBegin?: () => void;
	afterCommit?: () => void;
	fetch?: (
		input: {
			readonly query: CompiledQuery;
			readonly predicates: readonly NormalizedPredicate[];
			readonly after?: CandidatePosition;
			readonly limit: number;
		},
		defaults: () => readonly NamedQuerySourceRow[],
	) => readonly unknown[];
	hydrate?: (
		ids: readonly string[],
		defaults: () => readonly SharingAccessSnapshot[],
	) => readonly unknown[];
	readonly fetchSizes: number[];
	engine(options?: {
		queries?: unknown;
		listingCursorKey?: unknown;
		environmentId?: unknown;
		adapter?: object;
		accept?: (definition: unknown) => boolean;
		/** Use the engine's default `performance.now()` and `setTimeout` timing. */
		realTiming?: boolean;
	}): ReturnType<typeof createNamedQueryEngine>;
}

export async function createLab(policy = queryPolicy()): Promise<Lab> {
	const store = createMemoryPolicyStore();
	const adapter = createMemorySharingAdapter({ fencePolicy: acceptPolicyFence }) as SharingAdapter;
	const sharing = (await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter,
					ownershipRole: "owner",
					memberRoles: { viewer: "viewer", blocked: "blocked" },
					actions: { read: "document:read", update: "document:update" },
					management: {
						members: "document:share",
						invitations: "document:share",
						ownership: "document:share",
					},
				},
			},
		}),
		policyStore: store,
		identity: externalIdentity,
		invitationTokens: createHmacInvitationTokens(CURSOR_KEY),
	})) as unknown as VersionedResourceSharing<SharingResourceConfigurations>;
	const bridge = getVersionedTransactionRuntime(sharing);
	const timing = fakeTiming();
	const lab: Lab = {
		sharing,
		store,
		adapter,
		rows: [],
		sessions: [],
		timing,
		evaluatedAt: Date.parse("2026-01-01T00:00:00.000Z"),
		assignments: [],
		eligible: true,
		expiryLive: true,
		verifyFails: false,
		holdSettle: false,
		fetchSizes: [],
		engine(options = {}) {
			return createNamedQueryEngine({
				queries: "queries" in options ? options.queries : [sortDefinition()],
				listingCursorKey: "listingCursorKey" in options ? options.listingCursorKey : CURSOR_KEY,
				environmentId: "environmentId" in options ? options.environmentId : "test-env",
				catalog: bridge.definitionResources,
				adapter: options.adapter ?? adapter,
				acceptDefinition: (definition) => options.accept?.(definition) ?? true,
				...(options.realTiming ? {} : { timing }),
				driver: { openPage: (deadline) => openSession(deadline) },
			});
		},
	};

	function snapshotOf(row: FakeRow): SharingAccessSnapshot {
		const at = new Date(lab.evaluatedAt);
		return Object.freeze({
			tenantId: row.tenantId,
			resourceId: row.id,
			resource: trustedResource({ type: "document", id: row.id }, [
				{ type: "workspace", id: "ws" },
			]),
			resourceVersion: "1",
			sharingRevision: "1",
			ownership: Object.freeze({
				subject: row.owner ?? ownerRef,
				createdAt: at,
				createdBy: ownerRef,
			}),
			memberships: Object.freeze(
				(row.members ?? [])
					.filter((member) => !member.expiresAt || member.expiresAt.getTime() > lab.evaluatedAt)
					.map((member) =>
						Object.freeze({
							subject: member.subject,
							role: member.role,
							createdAt: at,
							createdBy: ownerRef,
						}),
					),
			),
		});
	}

	function openSession(deadline: NamedQueryPageDeadline): NamedQueryPageSession {
		const record: SessionRecord = {
			calls: [],
			committed: false,
			aborted: false,
			settle: deferred(),
			deadline,
		};
		lab.sessions.push(record);
		const finish = () => {
			if (!lab.holdSettle) record.settle.resolve();
		};
		const evaluated = () => new Date(lab.evaluatedAt).toISOString();
		return {
			async begin() {
				record.calls.push("begin");
				lab.beforeBegin?.();
				if (lab.beginGate) await lab.beginGate;
				return { evaluatedAt: evaluated() };
			},
			async selectRuntime(input) {
				record.calls.push("selectRuntime");
				const pointer = await store.readActivePointer();
				return bridge.buildFromStoredState({
					tenantId: input.tenantId,
					pointer,
					version: pointer.digest ? await store.readVersion({ digest: pointer.digest }) : undefined,
					tenantRoles: await store.readTenantRoles({ tenantId: input.tenantId }),
					evaluatedAt: input.evaluatedAt,
				});
			},
			async resolvePrincipal(input) {
				record.calls.push("resolvePrincipal");
				if (input.evaluatedAt !== evaluated()) throw new Error("wrong evaluation instant");
				if (lab.resolution) return lab.resolution(input);
				return {
					principal: {
						eligible: lab.eligible,
						subject: input.subject,
						tenantScope: { type: "tenant", id: input.tenantId },
						assignments: lab.assignments,
						authorizationFacts: [
							{ type: "test", tenantId: input.tenantId, subject: input.subject },
						],
					},
					authority: "complete-local-projection",
					expiryDependencies: [],
					revisions: [{ domain: "identityProjection", scope: "test", revision: "1" }],
				};
			},
			async expiryDependenciesLive() {
				record.calls.push("expiry");
				return lab.expiryLive;
			},
			async verifySource() {
				record.calls.push("verifySource");
				if (lab.verifyFails) throw new Error("schema drift");
			},
			async fetchCandidates(input) {
				record.calls.push("fetch");
				lab.fetchSizes.push(input.limit);
				const defaults = () => {
					const { definition } = input.query;
					const sort = definition.sort;
					const filters = definition.filters;
					const keyOf = (row: FakeRow) => ({ value: row.columns[sort.column] ?? null, id: row.id });
					return lab.rows
						.filter((row) => row.tenantId === input.tenantId)
						.filter((row) =>
							input.predicates.every((predicate) => {
								const filter = filters[predicate.field];
								return (
									!!filter &&
									referenceHolds(predicate, filter.type, row.columns[filter.column] ?? null)
								);
							}),
						)
						.filter(
							(row) =>
								!input.after ||
								referenceCompare(
									sort,
									{
										value: input.after.null ? null : (input.after.value as unknown),
										id: input.after.id,
									},
									keyOf(row),
								) < 0,
						)
						.sort((a, b) => referenceCompare(sort, keyOf(a), keyOf(b)))
						.slice(0, input.limit)
						.map((row) => ({
							tenantId: row.tenantId,
							id: row.id,
							sortValue: row.columns[sort.column] ?? null,
							columns: Object.fromEntries(
								input.query.filterColumns.map(({ column }) => [
									column,
									row.columns[column] ?? null,
								]),
							),
						}));
				};
				return (
					lab.fetch ? lab.fetch(input, defaults) : defaults()
				) as readonly NamedQuerySourceRow[];
			},
			async hydrate(input) {
				record.calls.push("hydrate");
				const defaults = () =>
					input.resourceIds.map((id) => {
						const row = lab.rows.find(
							(entry) => entry.tenantId === input.tenantId && entry.id === id,
						);
						if (!row) throw new Error("missing resource");
						return snapshotOf(row);
					});
				return (
					lab.hydrate ? lab.hydrate(input.resourceIds, defaults) : defaults()
				) as readonly SharingAccessSnapshot[];
			},
			async commit() {
				record.calls.push("commit");
				record.committed = true;
				lab.afterCommit?.();
				finish();
			},
			abort() {
				record.calls.push("abort");
				record.aborted = true;
				finish();
			},
			get settled() {
				return record.settle.promise;
			},
		};
	}
	return lab;
}

/** A row the actor reads through a `viewer` membership (allowed) or not (denied). */
export function row(
	id: string,
	columns: FakeRow["columns"],
	allowed: boolean,
	tenant = tenantId,
): FakeRow {
	return {
		tenantId: tenant,
		id,
		columns: { status: null, rank: null, title: null, archived: null, ...columns },
		members: allowed ? [{ subject: actor, role: "viewer" }] : [],
	};
}

export const binding = (overrides: Record<string, unknown> = {}) => ({
	tenantId,
	actor,
	sessionBinding: "session-1",
	...overrides,
});
