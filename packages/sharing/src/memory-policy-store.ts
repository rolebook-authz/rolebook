import type { ResourceRef } from "@rolebook/core";
import { validAuditEventId, validOpaqueId } from "./commands.js";
import { validEpochMs } from "./epoch.js";
import { PolicyAdministrationError } from "./errors.js";
import { MAX_POLICY_CURSOR_LENGTH } from "./policy-cursor.js";
import type {
	ActivePolicyPointer,
	CustomRoleLabel,
	ExpectedPolicy,
	PolicyActivation,
	PolicyAuditEvent,
	PolicyFenceResult,
	PolicyStore,
	PolicyVersionSummary,
	StoredCustomRole,
	StoredPolicyVersion,
	TenantCustomRoles,
} from "./policy-store.js";
import {
	assertPolicyAuditEvent,
	assertPolicyAuditEventFields,
	assertPolicyDigest,
	assertPolicyTenantId,
	assertTenantRoleSetWrite,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_POLICY_COUNTER,
	MAX_POLICY_PAGE_LIMIT,
	POLICY_DIGEST,
} from "./policy-store.js";
import { parseCounter } from "./versions.js";

export interface MemoryPolicyStore extends PolicyStore {
	/** Synchronous. Pass this as `CreateMemorySharingAdapterOptions.fencePolicy`. */
	fence(input: {
		readonly tenantId: string;
		readonly expectedPolicy: ExpectedPolicy;
	}): PolicyFenceResult;
	/** Test seam: every async method rejects with this error until called with `undefined`. */
	failWith(error: Error | undefined): void;
	readAudit(): readonly PolicyAuditEvent[];
	/**
	 * Test seam for counter rollover. A value that does not parse is ignored. A parsed value never
	 * lowers the counter it names.
	 */
	setCounters(input: {
		readonly generation?: string;
		readonly tenantRevisions?: Readonly<Record<string, string>>;
	}): void;
	/** The next write's audit append throws after its other changes were staged, and the write rolls back. */
	failNextAudit(): void;
}

interface RoleRow {
	readonly tenantId: string;
	readonly resourceType: string;
	readonly name: CustomRoleLabel;
	readonly template: string;
	readonly rules: string;
	readonly definedAtRevision: string;
	readonly createdAt: Date;
	readonly createdBy: ResourceRef;
	readonly updatedAt: Date;
	readonly updatedBy: ResourceRef;
	readonly deletedAt?: Date;
}

interface TenantRows {
	revision: bigint;
	readonly roles: Map<string, RoleRow>;
}

interface Snapshot {
	readonly generation: bigint;
	readonly digest: string | null;
	readonly versions: Map<string, StoredPolicyVersion>;
	readonly activations: readonly PolicyActivation[];
	readonly audits: readonly PolicyAuditEvent[];
	readonly tenants: Map<string, { revision: bigint; roles: Map<string, RoleRow> }>;
}

function copyRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

function copyDate(value: Date): Date {
	return new Date(value.getTime());
}

function roleKey(resourceType: string, name: string): string {
	return `${resourceType}\u0000${name}`;
}

function counterText(value: bigint): string {
	return value.toString();
}

/**
 * Synchronous in-process reads of an original memory policy store, for the memory adapter's
 * strict listing snapshot: the pointer, version and tenant roles of one JavaScript turn. Keyed by
 * the store object, so a look-alike store has none.
 */
const synchronousStates = new WeakMap<
	PolicyStore,
	(tenantId: string) => {
		readonly pointer: ActivePolicyPointer;
		readonly version: StoredPolicyVersion | undefined;
		readonly tenantRoles: TenantCustomRoles;
	}
>();

/**
 * How many writes an original memory policy store has started: every publish, activation, tenant
 * role write or delete (applied or rolled back), failure injection and counter change. Strictly
 * increasing, so a change and its restore (ABA) never compare equal.
 */
const writeCounters = new WeakMap<PolicyStore, () => number>();

/** Internal: the synchronous state reader of an original memory policy store, or `undefined`. */
export function memoryPolicyStateReader(store: unknown) {
	return typeof store === "object" && store !== null
		? synchronousStates.get(store as PolicyStore)
		: undefined;
}

/** Internal: the write witness of an original memory policy store, or `undefined`. */
export function memoryPolicyWrites(store: unknown): (() => number) | undefined {
	return typeof store === "object" && store !== null
		? writeCounters.get(store as PolicyStore)
		: undefined;
}

/** Insert or replace a live custom role, tombstone one, or refuse, in the memory store's check order. */
export function createMemoryPolicyStore(): MemoryPolicyStore {
	let generation = 0n;
	let digest: string | null = null;
	const versions = new Map<string, StoredPolicyVersion>();
	const activations: PolicyActivation[] = [];
	const audits: PolicyAuditEvent[] = [];
	const tenants = new Map<string, TenantRows>();
	let failure: Error | undefined;
	let auditFails = false;
	let writes = 0;

	function tenantRows(tenantId: string): TenantRows {
		let rows = tenants.get(tenantId);
		if (!rows) {
			rows = { revision: 0n, roles: new Map() };
			tenants.set(tenantId, rows);
		}
		return rows;
	}

	function snapshot(): Snapshot {
		return {
			generation,
			digest,
			versions: new Map(versions),
			activations: activations.slice(),
			audits: audits.slice(),
			tenants: new Map(
				[...tenants].map(([tenantId, rows]) => [
					tenantId,
					{ revision: rows.revision, roles: new Map(rows.roles) },
				]),
			),
		};
	}

	function restore(saved: Snapshot): void {
		generation = saved.generation;
		digest = saved.digest;
		versions.clear();
		for (const [key, value] of saved.versions) versions.set(key, value);
		activations.splice(0, activations.length, ...saved.activations);
		audits.splice(0, audits.length, ...saved.audits);
		tenants.clear();
		for (const [tenantId, rows] of saved.tenants) tenants.set(tenantId, rows);
	}

	function assertAvailable(): void {
		if (failure) throw failure;
	}

	function appendAudit(event: PolicyAuditEvent): void {
		if (auditFails) {
			auditFails = false;
			throw new Error("policy audit append failed");
		}
		audits.push(freezeAudit(event));
	}

	function mutate<T>(write: () => T): T {
		writes += 1;
		const saved = snapshot();
		try {
			return write();
		} catch (error) {
			restore(saved);
			throw error;
		}
	}

	function pointer(): ActivePolicyPointer {
		return Object.freeze({ generation: counterText(generation), digest });
	}

	function freezeVersion(version: StoredPolicyVersion): StoredPolicyVersion {
		return Object.freeze({
			digest: version.digest,
			document: version.document,
			...(version.label === undefined ? {} : { label: version.label }),
			createdAt: copyDate(version.createdAt),
			createdBy: copyRef(version.createdBy),
		});
	}

	function summarize(version: StoredPolicyVersion): PolicyVersionSummary {
		return Object.freeze({
			digest: version.digest,
			...(version.label === undefined ? {} : { label: version.label }),
			createdAt: copyDate(version.createdAt),
			createdBy: copyRef(version.createdBy),
		});
	}

	function freezeAudit(event: PolicyAuditEvent): PolicyAuditEvent {
		return Object.freeze({
			id: event.id,
			...(event.tenantId === undefined ? {} : { tenantId: event.tenantId }),
			action: event.action,
			...(event.digest === undefined ? {} : { digest: event.digest }),
			...(event.generation === undefined ? {} : { generation: event.generation }),
			...(event.resourceType === undefined ? {} : { resourceType: event.resourceType }),
			...(event.roleName === undefined ? {} : { roleName: event.roleName }),
			actor: copyRef(event.actor),
			occurredAt: copyDate(event.occurredAt),
		});
	}

	function storedRole(row: RoleRow): StoredCustomRole {
		if (!validOpaqueId(row.tenantId)) throw unreadable("tenant_id");
		return Object.freeze({
			tenantId: row.tenantId,
			resourceType: row.resourceType,
			name: row.name,
			template: row.template,
			rules: row.rules,
			definedAtRevision: row.definedAtRevision,
			createdAt: copyDate(row.createdAt),
			createdBy: copyRef(row.createdBy),
			updatedAt: copyDate(row.updatedAt),
			updatedBy: copyRef(row.updatedBy),
			...(row.deletedAt === undefined ? {} : { deletedAt: copyDate(row.deletedAt) }),
		});
	}

	function unreadable(reason: string): Error {
		const error = new Error(`policy store holds a row this store cannot read: ${reason}`);
		error.name = "PolicyStoreRowError";
		return error;
	}

	function pageLimit(limit: number): void {
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_POLICY_PAGE_LIMIT) {
			throw new PolicyAdministrationError(
				"INVALID_LIMIT",
				`limit must be an integer from 1 to ${MAX_POLICY_PAGE_LIMIT}`,
			);
		}
	}

	function encodeCursor(kind: string, payload: unknown): string {
		const cursor = Buffer.from(JSON.stringify({ v: 1, kind, payload }), "utf8").toString(
			"base64url",
		);
		if (cursor.length > MAX_POLICY_CURSOR_LENGTH) {
			throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
		}
		return cursor;
	}

	function decodeCursor(kind: string, cursor: unknown): unknown {
		if (
			typeof cursor !== "string" ||
			cursor.length === 0 ||
			cursor.length > MAX_POLICY_CURSOR_LENGTH
		) {
			throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
		}
		try {
			const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
			if (
				!parsed ||
				typeof parsed !== "object" ||
				(parsed as { v?: unknown }).v !== 1 ||
				(parsed as { kind?: unknown }).kind !== kind
			) {
				throw new Error("cursor");
			}
			return (parsed as { payload?: unknown }).payload;
		} catch (error) {
			if (error instanceof PolicyAdministrationError) throw error;
			throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
		}
	}

	/**
	 * The position a cursor names, or `undefined` for the first page. Every list method reads it
	 * before the rows, so a refusal does not depend on them.
	 */
	function cursorPosition<TPosition>(
		input: { readonly limit: number; readonly cursor?: string },
		kind: string,
		read: (payload: Readonly<Record<string, unknown>>) => TPosition | undefined,
	): TPosition | undefined {
		pageLimit(input.limit);
		if (input.cursor === undefined) return undefined;
		const payload = decodeCursor(kind, input.cursor);
		const position =
			payload && typeof payload === "object"
				? read(payload as Readonly<Record<string, unknown>>)
				: undefined;
		if (position === undefined) {
			throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
		}
		return position;
	}

	function slicePage<T, TPosition>(
		items: readonly T[],
		limit: number,
		kind: string,
		position: TPosition | undefined,
		encode: (item: T) => unknown,
		isAfter: (item: T, position: TPosition) => boolean,
	): { readonly items: readonly T[]; readonly nextCursor?: string } {
		const filtered =
			position === undefined ? items : items.filter((item) => isAfter(item, position));
		const page = filtered.slice(0, limit);
		const last = page[page.length - 1];
		const nextCursor =
			filtered.length > limit && last !== undefined ? encodeCursor(kind, encode(last)) : undefined;
		return Object.freeze({
			items: Object.freeze(page),
			...(nextCursor === undefined ? {} : { nextCursor }),
		});
	}

	function tenantRolesOf(tenantId: string): TenantCustomRoles {
		const rows = tenants.get(tenantId);
		const roles = [...(rows?.roles.values() ?? [])]
			.sort(
				(left, right) =>
					(left.resourceType < right.resourceType
						? -1
						: left.resourceType > right.resourceType
							? 1
							: 0) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
			)
			.map(storedRole);
		return Object.freeze({
			revision: counterText(rows?.revision ?? 0n),
			roles: Object.freeze(roles),
		});
	}

	const store: MemoryPolicyStore = {
		async readActivePointer() {
			assertAvailable();
			return pointer();
		},

		async readVersion(input) {
			assertAvailable();
			const version = versions.get(input.digest);
			return version ? freezeVersion(version) : undefined;
		},

		async listVersions(input) {
			assertAvailable();
			const position = cursorPosition(input, "versions", ({ createdAt, digest }) => {
				if (typeof createdAt !== "string" || typeof digest !== "string") return undefined;
				const instant = new Date(createdAt);
				const time = instant.getTime();
				return !Number.isNaN(time) &&
					instant.toISOString() === createdAt &&
					POLICY_DIGEST.test(digest)
					? { time, digest }
					: undefined;
			});
			const ordered = [...versions.values()].sort(
				(left, right) =>
					right.createdAt.getTime() - left.createdAt.getTime() ||
					(left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0),
			);
			for (const version of ordered) {
				if (!POLICY_DIGEST.test(version.digest)) throw unreadable("digest");
			}
			const page = slicePage(
				ordered,
				input.limit,
				"versions",
				position,
				(version) => ({ createdAt: version.createdAt.toISOString(), digest: version.digest }),
				(version, after) => {
					const time = version.createdAt.getTime();
					return time < after.time || (time === after.time && version.digest > after.digest);
				},
			);
			return Object.freeze({
				versions: Object.freeze(page.items.map(summarize)),
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			});
		},

		async listActivations(input) {
			assertAvailable();
			const position = cursorPosition(input, "activations", (payload) =>
				parseCounter(payload.generation),
			);
			const ordered = activations
				.slice()
				.sort((left, right) => (BigInt(right.generation) > BigInt(left.generation) ? 1 : -1));
			const page = slicePage(
				ordered,
				input.limit,
				"activations",
				position,
				(activation) => ({ generation: activation.generation }),
				(activation, after) => BigInt(activation.generation) < after,
			);
			return Object.freeze({
				activations: Object.freeze(
					page.items.map((activation) => Object.freeze({ ...activation })),
				),
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			});
		},

		async saveVersion(input) {
			assertAvailable();
			assertPolicyDigest(input.version.digest);
			assertPolicyAuditEvent(input.audit);
			return mutate(() => {
				if (versions.has(input.version.digest)) return "exists" as const;
				versions.set(input.version.digest, freezeVersion(input.version));
				appendAudit(input.audit);
				return "saved" as const;
			});
		},

		async activate(input) {
			assertAvailable();
			assertPolicyDigest(input.digest);
			assertPolicyAuditEvent(input.audit);
			return mutate(() => {
				const current = counterText(generation);
				if (input.expectedGeneration !== current) {
					return { status: "conflict" as const, generation: current };
				}
				if (digest !== null && input.digest === digest) {
					return { status: "already_active" as const, generation: current };
				}
				if (!versions.has(input.digest)) return { status: "not_found" as const };
				if (generation >= MAX_POLICY_COUNTER) return { status: "exhausted" as const };
				const next = generation + 1n;
				generation = next;
				digest = input.digest;
				const activated = Object.freeze({
					generation: counterText(next),
					digest: input.digest,
					activatedAt: copyDate(input.activatedAt),
					activatedBy: copyRef(input.activatedBy),
				});
				activations.push(activated);
				appendAudit(input.audit);
				return { status: "activated" as const, generation: activated.generation };
			});
		},

		async readTenantRolesRevision(input) {
			assertAvailable();
			return counterText(tenants.get(input.tenantId)?.revision ?? 0n);
		},

		async readTenantRoles(input) {
			assertAvailable();
			return tenantRolesOf(input.tenantId);
		},

		async writeTenantRole(input) {
			assertAvailable();
			assertPolicyTenantId(input.role.tenantId);
			assertPolicyAuditEventFields(input.audit);
			return mutate(() => {
				const rows = tenantRows(input.role.tenantId);
				const key = roleKey(input.role.resourceType, input.role.name);
				const existing = rows.roles.get(key);
				if (existing?.deletedAt !== undefined) return { status: "retired" as const };
				const adding = existing ? 0 : 1;
				const live = [...rows.roles.values()].filter((row) => row.deletedAt === undefined).length;
				if (
					live + adding > MAX_CUSTOM_ROLES_PER_TENANT ||
					rows.roles.size + adding > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT
				) {
					return { status: "too_many" as const };
				}
				if (counterText(generation) !== input.expectedGeneration) {
					return { status: "generation_conflict" as const };
				}
				if (counterText(rows.revision) !== input.expectedRevision) {
					return { status: "conflict" as const };
				}
				if (rows.revision >= MAX_POLICY_COUNTER) return { status: "exhausted" as const };
				const revision = rows.revision + 1n;
				rows.revision = revision;
				const revisionText = counterText(revision);
				rows.roles.set(
					key,
					Object.freeze({
						tenantId: input.role.tenantId,
						resourceType: input.role.resourceType,
						name: input.role.name,
						template: input.role.template,
						rules: input.role.rules,
						definedAtRevision: revisionText,
						createdAt: copyDate(existing?.createdAt ?? input.role.createdAt),
						createdBy: copyRef(existing?.createdBy ?? input.role.createdBy),
						updatedAt: copyDate(input.role.updatedAt),
						updatedBy: copyRef(input.role.updatedBy),
					}),
				);
				appendAudit(input.audit);
				return { status: "applied" as const, revision: revisionText };
			});
		},

		async deleteTenantRole(input) {
			assertAvailable();
			assertPolicyTenantId(input.tenantId);
			assertPolicyAuditEventFields(input.audit);
			return mutate(() => {
				const rows = tenantRows(input.tenantId);
				const existing = rows.roles.get(roleKey(input.resourceType, input.name));
				if (!existing || existing.deletedAt !== undefined) return { status: "not_found" as const };
				if (counterText(rows.revision) !== input.expectedRevision) {
					return { status: "conflict" as const };
				}
				if (rows.revision >= MAX_POLICY_COUNTER) return { status: "exhausted" as const };
				const revision = rows.revision + 1n;
				rows.revision = revision;
				const revisionText = counterText(revision);
				rows.roles.set(
					roleKey(input.resourceType, input.name),
					Object.freeze({
						...existing,
						updatedAt: copyDate(input.deletedAt),
						updatedBy: copyRef(input.deletedBy),
						deletedAt: copyDate(input.deletedAt),
					}),
				);
				appendAudit(input.audit);
				return { status: "applied" as const, revision: revisionText };
			});
		},

		async writeTenantRoleSet(input) {
			assertAvailable();
			assertTenantRoleSetWrite(input);
			return mutate(() => {
				// Read without creating the tenant's entry: a refused write leaves the store unchanged.
				const rows = tenants.get(input.tenantId) ?? {
					revision: 0n,
					roles: new Map<string, RoleRow>(),
				};
				// The fences first: a concurrent role write or publish is a conflict, never a refusal
				// judged against rows this caller did not read.
				if (counterText(generation) !== input.expectedGeneration) {
					return { status: "generation_conflict" as const };
				}
				if (counterText(rows.revision) !== input.expectedRevision) {
					return { status: "conflict" as const };
				}
				if (rows.revision >= MAX_POLICY_COUNTER) return { status: "exhausted" as const };
				let live = [...rows.roles.values()].filter((row) => row.deletedAt === undefined).length;
				let records = rows.roles.size;
				for (const role of input.define) {
					const existing = rows.roles.get(roleKey(role.resourceType, role.name));
					if (existing?.deletedAt !== undefined) return { status: "retired" as const };
					if (!existing) {
						live += 1;
						records += 1;
					}
				}
				for (const role of input.remove) {
					const existing = rows.roles.get(roleKey(role.resourceType, role.name));
					if (!existing || existing.deletedAt !== undefined)
						return { status: "not_found" as const };
					live -= 1;
				}
				if (live > MAX_CUSTOM_ROLES_PER_TENANT || records > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) {
					return { status: "too_many" as const };
				}
				tenants.set(input.tenantId, rows);
				const revision = rows.revision + 1n;
				rows.revision = revision;
				const revisionText = counterText(revision);
				for (const role of input.define) {
					const key = roleKey(role.resourceType, role.name);
					const existing = rows.roles.get(key);
					rows.roles.set(
						key,
						Object.freeze({
							tenantId: role.tenantId,
							resourceType: role.resourceType,
							name: role.name,
							template: role.template,
							rules: role.rules,
							definedAtRevision: revisionText,
							createdAt: copyDate(existing?.createdAt ?? role.createdAt),
							createdBy: copyRef(existing?.createdBy ?? role.createdBy),
							updatedAt: copyDate(role.updatedAt),
							updatedBy: copyRef(role.updatedBy),
						}),
					);
				}
				for (const role of input.remove) {
					const key = roleKey(role.resourceType, role.name);
					const existing = rows.roles.get(key) as RoleRow;
					rows.roles.set(
						key,
						Object.freeze({
							...existing,
							updatedAt: copyDate(input.removedAt),
							updatedBy: copyRef(input.removedBy),
							deletedAt: copyDate(input.removedAt),
						}),
					);
				}
				for (const event of input.audit) appendAudit(event);
				return { status: "applied" as const, revision: revisionText };
			});
		},

		async listAudit(input) {
			assertAvailable();
			const position = cursorPosition(input, "audit", ({ occurredAt, id }) =>
				validEpochMs(occurredAt) && validAuditEventId(id) ? { time: occurredAt, id } : undefined,
			);
			const ordered = audits
				.filter((event) => input.tenantId === undefined || event.tenantId === input.tenantId)
				.slice()
				.sort(
					(left, right) =>
						right.occurredAt.getTime() - left.occurredAt.getTime() ||
						(left.id < right.id ? 1 : left.id > right.id ? -1 : 0),
				);
			for (const event of ordered) {
				if (!validAuditEventId(event.id)) throw unreadable("event_id");
				if (event.tenantId !== undefined && !validOpaqueId(event.tenantId))
					throw unreadable("tenant_id");
			}
			const page = slicePage(
				ordered,
				input.limit,
				"audit",
				position,
				(event) => ({ occurredAt: event.occurredAt.getTime(), id: event.id }),
				(event, after) => {
					const time = event.occurredAt.getTime();
					return time < after.time || (time === after.time && event.id < after.id);
				},
			);
			return Object.freeze({
				events: page.items,
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			});
		},

		async listTenantsWithCustomRoles(input) {
			assertAvailable();
			const position = cursorPosition(input, "tenants", ({ tenantId }) =>
				validOpaqueId(tenantId) ? tenantId : undefined,
			);
			const ordered = [...tenants]
				.filter(([, rows]) => rows.roles.size > 0)
				.map(([tenantId]) => tenantId)
				.sort();
			for (const tenantId of ordered) {
				if (!validOpaqueId(tenantId)) throw unreadable("tenant_id");
			}
			const page = slicePage(
				ordered,
				input.limit,
				"tenants",
				position,
				(tenantId) => ({ tenantId }),
				(tenantId, after) => tenantId > after,
			);
			return Object.freeze({
				tenantIds: page.items,
				...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
			});
		},

		fence(input) {
			assertPolicyTenantId(input.tenantId);
			const currentGeneration = counterText(generation);
			const currentRevision = counterText(tenants.get(input.tenantId)?.revision ?? 0n);
			if (input.expectedPolicy.generation !== currentGeneration) return "policy_generation_changed";
			if (input.expectedPolicy.tenantRolesRevision !== currentRevision)
				return "tenant_roles_changed";
			return true;
		},

		failWith(error) {
			writes += 1;
			failure = error;
		},

		readAudit() {
			return Object.freeze(audits.map((event) => freezeAudit(event)));
		},

		setCounters(input) {
			writes += 1;
			const nextGeneration =
				input.generation === undefined ? undefined : parseCounter(input.generation);
			if (nextGeneration !== undefined && nextGeneration > generation) generation = nextGeneration;
			for (const [tenantId, revision] of Object.entries(input.tenantRevisions ?? {})) {
				const parsed = parseCounter(revision);
				if (parsed === undefined) continue;
				const rows = tenantRows(tenantId);
				if (parsed > rows.revision) rows.revision = parsed;
			}
		},

		failNextAudit() {
			auditFails = true;
		},
	};
	writeCounters.set(store, () => writes);
	synchronousStates.set(store, (tenantId) => {
		assertAvailable();
		const version = digest === null ? undefined : versions.get(digest);
		return Object.freeze({
			pointer: pointer(),
			version: version ? freezeVersion(version) : undefined,
			tenantRoles: tenantRolesOf(tenantId),
		});
	});
	return store;
}
