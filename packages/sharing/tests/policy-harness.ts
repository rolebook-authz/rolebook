import { definePolicy, type PolicyRule, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	type ExpectedPolicy,
	type MemoryPolicyStore,
	type MemorySharingAdapter,
	type PolicyErrorReporter,
	type PolicyStore,
	type SharingAdapter,
	type SharingClock,
	type SharingDiagnosticsOptions,
	type SharingResourceConfigurations,
	type TenantCustomRoles,
	type TenantPrincipal,
	type VersionedResourceSharing,
	type VersionedResourceSharingWithDiagnostics,
} from "../src/index.js";

export const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

export const owner = Object.freeze({ type: "user", id: "owner" });
export const editor = Object.freeze({ type: "user", id: "editor" });
export const viewer = Object.freeze({ type: "user", id: "viewer" });
export const invitee = Object.freeze({ type: "user", id: "invitee" });
export const projectRef = Object.freeze({ type: "project", id: "project_1" });

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

export function contractPolicy(version: "contract-v1" | "contract-v2") {
	const viewerRules =
		version === "contract-v1"
			? [allow("project:read"), allow("project:comment")]
			: [allow("project:read")];
	return definePolicy({
		version,
		resources: {
			project: {
				actions: [
					"read",
					"comment",
					"update",
					"export",
					"manage_members",
					"manage_invitations",
					"transfer_ownership",
				],
			},
		},
		roles: {
			project_owner: { scope: "project", rules: [allow("project:*")] },
			project_editor: {
				scope: "project",
				rules: [
					allow("project:read"),
					allow("project:comment"),
					allow("project:update"),
					allow("project:export"),
					allow("project:manage_members"),
					allow("project:manage_invitations"),
					{
						effect: "deny",
						permission: "project:export",
						where: { fact: "context.tenantId", operator: "equals", value: "tenant_b" },
					},
				],
			},
			project_viewer: { scope: "project", rules: viewerRules },
		},
	} as never);
}

export interface PolicyLab {
	readonly sharing: VersionedResourceSharingWithDiagnostics<SharingResourceConfigurations>;
	readonly store: PolicyStore;
	readonly inner: MemoryPolicyStore;
	readonly adapter: MemorySharingAdapter;
	readonly counts: Record<string, number>;
	hooks: {
		readActivePointer?: () => Promise<{ generation: string; digest: string | null }>;
		readVersion?: PolicyStore["readVersion"];
		readTenantRoles?: (input: { readonly tenantId: string }) => Promise<TenantCustomRoles>;
		readTenantRolesRevision?: (input: { readonly tenantId: string }) => Promise<string>;
		/** Runs inside every identity resolution, after `principalWait`. */
		onResolvePrincipal?: () => Promise<void> | void;
		/** Runs inside every synchronous strict-page capture of a principal. */
		onCapturePrincipal?: () => void;
	};
	eligibility: Set<string>;
	groups: Map<string, readonly ResourceRef[]>;
	principalWait: Promise<void> | undefined;
	principalEntered: boolean;
	adapterReads: number;
	fenceEligibleSubjects: (input: {
		readonly tenantId: string;
		readonly subjects: readonly ResourceRef[];
	}) => boolean | Promise<boolean>;
	throwNextFence: boolean;
	now(): Date;
	setNow(value: Date): void;
	advance(ms: number): void;
	/** Replace the monotonic reading. A lower value is clamped by the instance. */
	setMono(value: number): void;
	mono(): number;
	open(options?: {
		readonly onSeedDrift?: (input: {
			readonly seedDigest: string;
			readonly activeDigest: string;
			readonly generation: string;
		}) => void;
		readonly seed?: "activate-if-empty" | "require-active";
		readonly refreshIntervalMs?: number;
		readonly maxStalenessMs?: number;
		readonly tenantCacheSize?: number;
		readonly onInternalError?: PolicyErrorReporter;
	}): Promise<VersionedResourceSharingWithDiagnostics<SharingResourceConfigurations>>;
	seed(
		id?: string,
		memberships?: readonly { readonly subject: ResourceRef; readonly role: string }[],
		tenantId?: string,
	): void;
	tenant(
		actor?: ResourceRef,
		tenantId?: string,
	): ReturnType<VersionedResourceSharing<SharingResourceConfigurations>["forTenant"]>;
}

export async function createPolicyLab(
	options: {
		readonly refreshIntervalMs?: number;
		readonly maxStalenessMs?: number;
		readonly tenantCacheSize?: number;
		readonly seed?: "activate-if-empty" | "require-active";
		readonly onSeedDrift?: PolicyLab["open"] extends (options?: infer O) => unknown
			? O extends { onSeedDrift?: infer D }
				? D
				: never
			: never;
		readonly monotonicNow?: () => number;
		readonly onInternalError?: PolicyErrorReporter;
		/** Omit `monotonicNow` so the instance uses `() => performance.now()`. */
		readonly defaultClock?: boolean;
		readonly policy?: ReturnType<typeof contractPolicy>;
		readonly allowLeave?: boolean;
		readonly governanceInspect?: `${string}:${string}`;
		/** Member roles besides `editor` and `viewer`, by label, naming roles of `policy`. */
		readonly memberRoles?: Readonly<Record<string, string>>;
		/**
		 * Give the instance the original memory policy store instead of the counting wrapper:
		 * strict listing pages read policy state only from an original store (a wrapper is
		 * `policy_evidence_missing`). `counts` and the store `hooks` then see no instance reads.
		 */
		readonly originalPolicyStore?: boolean;
		/** Wrap the adapter the instance is created with (for observing strict page sessions). */
		readonly wrapAdapter?: (adapter: SharingAdapter) => SharingAdapter;
		/** Factory diagnostics for the instance (and for every `open()`, each its own recorder). */
		readonly diagnostics?: SharingDiagnosticsOptions;
	} = {},
): Promise<PolicyLab> {
	const inner = createMemoryPolicyStore();
	const counts: Record<string, number> = {};
	const hooks: PolicyLab["hooks"] = {};
	const count = async <T>(name: string, read: () => Promise<T>): Promise<T> => {
		counts[name] = (counts[name] ?? 0) + 1;
		return read();
	};
	const store: PolicyStore = {
		readActivePointer: () =>
			count("readActivePointer", () => hooks.readActivePointer?.() ?? inner.readActivePointer()),
		readVersion: (input) =>
			count("readVersion", () => hooks.readVersion?.(input) ?? inner.readVersion(input)),
		listVersions: (input) => count("listVersions", () => inner.listVersions(input)),
		listActivations: (input) => count("listActivations", () => inner.listActivations(input)),
		saveVersion: (input) => count("saveVersion", () => inner.saveVersion(input)),
		activate: (input) => count("activate", () => inner.activate(input)),
		readTenantRolesRevision: (input) =>
			count(
				"readTenantRolesRevision",
				() => hooks.readTenantRolesRevision?.(input) ?? inner.readTenantRolesRevision(input),
			),
		readTenantRoles: (input) =>
			count(
				"readTenantRoles",
				() => hooks.readTenantRoles?.(input) ?? inner.readTenantRoles(input),
			),
		writeTenantRole: (input) => count("writeTenantRole", () => inner.writeTenantRole(input)),
		deleteTenantRole: (input) => count("deleteTenantRole", () => inner.deleteTenantRole(input)),
		listAudit: (input) => count("listAudit", () => inner.listAudit(input)),
		listTenantsWithCustomRoles: (input) =>
			count("listTenantsWithCustomRoles", () => inner.listTenantsWithCustomRoles(input)),
	};
	let wall = Date.parse("2025-01-01T00:00:00.000Z");
	let mono = 0;
	const clock: SharingClock = { now: () => new Date(wall) };
	const monotonicNow = options.defaultClock ? undefined : (options.monotonicNow ?? (() => mono));
	const eligibility = new Set(["owner", "editor", "viewer", "invitee"]);
	const groups = new Map<string, readonly ResourceRef[]>();
	let principalWait: Promise<void> | undefined;
	let principalEntered = false;
	let adapterReads = 0;
	let throwNextFence = false;
	const principalOf = (input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): TenantPrincipal => {
		const team = input.subject.type === "team";
		const memberGroups = groups.get(`${input.tenantId}:${input.subject.id}`) ?? [];
		const eligible =
			input.tenantId !== "tenant_b" &&
			(input.tenantId === "tenant_a" || input.tenantId === "tenant_c") &&
			(team || eligibility.has(input.subject.id));
		const authorizationFacts = memberGroups.map((group) =>
			Object.freeze({
				type: "test.group-member",
				tenantId: input.tenantId,
				subject: input.subject,
				values: Object.freeze({}),
				group,
			}),
		);
		return {
			eligible,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
			attributes: { email: `${input.subject.id}@example.test` },
			groups: memberGroups,
			...(authorizationFacts.length === 0 ? {} : { authorizationFacts }),
			...(team ? { group: true as const } : {}),
		};
	};
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<TenantPrincipal> {
			principalEntered = true;
			if (principalWait) await principalWait;
			await hooks.onResolvePrincipal?.();
			return principalOf(input);
		},
		/** Strict listing pages capture the actor synchronously in the memory snapshot's turn. */
		capturePagePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
			readonly evaluatedAt: string;
		}) {
			hooks.onCapturePrincipal?.();
			return { principal: principalOf(input), expiryDependencies: [] };
		},
		async matchesInvitationRecipient(input: {
			readonly principal: TenantPrincipal;
			readonly recipient: {
				readonly type: string;
				readonly subject?: ResourceRef;
				readonly email?: string;
			};
		}): Promise<boolean> {
			if (input.recipient.type === "email") {
				return input.principal.attributes?.email === input.recipient.email;
			}
			const subject = input.recipient.subject;
			if (!subject) return false;
			if (
				subject.type === input.principal.subject.type &&
				subject.id === input.principal.subject.id
			) {
				return true;
			}
			return (input.principal.groups ?? []).some(
				(group) => group.type === subject.type && group.id === subject.id,
			);
		},
	};
	let fenceEligibleSubjects: PolicyLab["fenceEligibleSubjects"] = ({ subjects }) =>
		subjects.every((subject) => subject.type === "team" || eligibility.has(subject.id));
	const fencePolicy = (input: {
		readonly tenantId: string;
		readonly expectedPolicy: ExpectedPolicy;
	}) => {
		if (throwNextFence) {
			throwNextFence = false;
			throw new Error("policy fence failed");
		}
		return inner.fence(input);
	};
	const memory = createMemorySharingAdapter({
		clock,
		fencePolicy,
		fenceEligibleSubjects: (input) => fenceEligibleSubjects(input),
		// Strict pages read the lab's current (time-free) rule as evidence. A test that swaps in an
		// asynchronous fence makes it asynchronous too, which a strict page refuses, as before.
		readEligibleSubjects: (input) => {
			const answer = fenceEligibleSubjects(input);
			return answer instanceof Promise
				? (answer as never)
				: { eligible: answer === true, expiryDependencies: [] };
		},
		revalidateAuthorizationFacts: () => true,
	});
	const adapter: MemorySharingAdapter = {
		...memory,
		async readAccess(input) {
			adapterReads += 1;
			return memory.readAccess(input);
		},
	};
	let ids = 0;
	const sharingOptions = {
		definition: defineSharing({
			policy: options.policy ?? contractPolicy("contract-v1"),
			resources: {
				project: {
					...(options.allowLeave === undefined ? {} : { allowLeave: options.allowLeave }),
					memberRoles: {
						...options.memberRoles,
						editor: "project_editor",
						viewer: "project_viewer",
					},
					ownershipRole: "project_owner",
					actions: {
						read: "project:read",
						comment: "project:comment",
						update: "project:update",
						export: "project:export",
					},
					management: {
						...(options.governanceInspect && { governanceInspect: options.governanceInspect }),
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: options.wrapAdapter
						? options.wrapAdapter(adapter as SharingAdapter)
						: (adapter as SharingAdapter),
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		clock,
		ids: { next: () => `audit-${++ids}` },
		policyStore: options.originalPolicyStore ? inner : store,
		...(monotonicNow === undefined ? {} : { monotonicNow }),
		refreshIntervalMs: options.refreshIntervalMs ?? 1_000,
		maxStalenessMs: options.maxStalenessMs ?? 5_000,
		...(options.tenantCacheSize === undefined ? {} : { tenantCacheSize: options.tenantCacheSize }),
		...(options.seed === undefined ? {} : { seed: options.seed }),
		...(options.onSeedDrift === undefined ? {} : { onSeedDrift: options.onSeedDrift }),
		...(options.onInternalError === undefined ? {} : { onInternalError: options.onInternalError }),
		...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
	};
	const sharing = await createVersionedSharing(sharingOptions);
	const lab: PolicyLab = {
		sharing,
		store,
		inner,
		adapter,
		counts,
		hooks,
		eligibility,
		groups,
		get principalWait() {
			return principalWait;
		},
		set principalWait(value) {
			principalEntered = false;
			principalWait = value;
		},
		get principalEntered() {
			return principalEntered;
		},
		get adapterReads() {
			return adapterReads;
		},
		get fenceEligibleSubjects() {
			return fenceEligibleSubjects;
		},
		set fenceEligibleSubjects(value) {
			fenceEligibleSubjects = value;
		},
		get throwNextFence() {
			return throwNextFence;
		},
		set throwNextFence(value) {
			throwNextFence = value;
		},
		now: () => new Date(wall),
		setNow(value) {
			wall = value.getTime();
		},
		advance(ms) {
			mono += ms;
			wall += ms;
		},
		setMono(value) {
			mono = value;
		},
		mono: () => mono,
		open: (extra) =>
			createVersionedSharing({
				...sharingOptions,
				...(extra?.refreshIntervalMs === undefined
					? {}
					: { refreshIntervalMs: extra.refreshIntervalMs }),
				...(extra?.maxStalenessMs === undefined ? {} : { maxStalenessMs: extra.maxStalenessMs }),
				...(extra?.tenantCacheSize === undefined ? {} : { tenantCacheSize: extra.tenantCacheSize }),
				...(extra?.seed === undefined ? {} : { seed: extra.seed }),
				...(extra?.onSeedDrift === undefined ? {} : { onSeedDrift: extra.onSeedDrift }),
				...(extra?.onInternalError === undefined ? {} : { onInternalError: extra.onInternalError }),
			}),
		seed(id = "project_1", memberships = [], tenantId = "tenant_a") {
			adapter.seed({
				tenantId,
				resourceId: id,
				resource: trustedResource({ type: "project", id }),
				owner,
				memberships: memberships.map((membership) => ({
					subject: membership.subject,
					role: membership.role,
				})),
			});
		},
		tenant: (actor = owner, tenantId = "tenant_a") => sharing.forTenant({ tenantId, actor }),
	};
	return lab;
}
