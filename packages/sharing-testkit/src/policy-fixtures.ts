import { definePolicy, type PolicyRule } from "@rolebook/core";
import type {
	CustomRoleLabel,
	PolicyStore,
	SharingAdapter,
	SharingAuditEvent,
	SharingResourceConfigurations,
	VersionedResourceSharing,
} from "@rolebook/sharing";
import type { SharingAdapterContractSubject } from "./fixtures.js";

type Awaitable<T> = T | Promise<T>;

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

const projectActions = Object.freeze([
	"read",
	"comment",
	"update",
	"export",
	"manage_members",
	"manage_invitations",
	"transfer_ownership",
] as const);

const editorRules = Object.freeze([
	allow("project:read"),
	allow("project:comment"),
	allow("project:update"),
	allow("project:export"),
	allow("project:manage_members"),
	allow("project:manage_invitations"),
	Object.freeze({
		effect: "deny" as const,
		permission: "project:export",
		where: Object.freeze({
			fact: "context.tenantId",
			operator: "equals" as const,
			value: "tenant_b",
		}),
	}),
]);

function contractPolicy(version: "contract-v1" | "contract-v2") {
	return definePolicy({
		version,
		resources: { project: { actions: [...projectActions] } },
		roles: {
			project_owner: { scope: "project", rules: [allow("project:*")] },
			project_editor: { scope: "project", rules: [...editorRules] },
			project_viewer: {
				scope: "project",
				rules:
					version === "contract-v1"
						? [allow("project:read"), allow("project:comment")]
						: [allow("project:read")],
			},
		},
	} as never);
}

/** The two policies every policy-version fixture seeds and publishes. */
export const policyContractPolicies = Object.freeze({
	v1: contractPolicy("contract-v1"),
	v2: contractPolicy("contract-v2"),
});

export interface PolicyVersionsContractFixture {
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly store: PolicyStore;
	readonly adapter: SharingAdapter;
	now(): Date;
	setNow(value: Date): void;
	/**
	 * As SharingAdapterContractFixture.seed, roles may also be custom labels. `tenantId` defaults to
	 * `tenant_a`; the fixture must also accept `"tenant_c"`, in which owner, editor and viewer are
	 * eligible exactly as in tenant_a (tenant_b stays wholly ineligible).
	 */
	seed(
		id?: string,
		memberships?: readonly {
			readonly subject: SharingAdapterContractSubject;
			readonly role: "editor" | "viewer" | CustomRoleLabel;
		}[],
		tenantId?: "tenant_a" | "tenant_c",
	): Awaitable<void>;
	/** Run `hook` once, after authorization, immediately before the next applyMutation. */
	beforeNextApply(hook: () => Promise<void>): void;
	/** Another versioned instance over the same store, adapter, and clock. */
	createPeer(): Promise<VersionedResourceSharing<SharingResourceConfigurations>>;
	/** Make every store method reject, or work again. */
	setStoreUnavailable(unavailable: boolean): Awaitable<void>;
	/** Make the adapter's policy fence throw on its next call. */
	throwFromNextFence(): Awaitable<void>;
	readAudits(): Awaitable<readonly Pick<SharingAuditEvent, "action" | "idempotencyKey">[]>;
}

/** Reusable store-invariant contract (S1–S8 and audit paging). */
export interface PolicyStoreContractFixture {
	readonly store: PolicyStore;
	/**
	 * Every row of every policy-store table, as one string that changes when any row is added,
	 * removed or changed. The role-set cases require each refusal to leave it unchanged. Optional:
	 * without it they compare the tenant's roles, revision and policy audit.
	 */
	storeSnapshot?(): Awaitable<string>;
	setCounters(input: {
		readonly generation?: string;
		readonly tenantRevisions?: Readonly<Record<string, string>>;
	}): Awaitable<void>;
	failNextAudit(): Awaitable<void>;
}

export interface PolicyStoreContractFactory {
	create(): Awaitable<PolicyStoreContractFixture>;
}

export interface PolicyVersionsContractFactory {
	create(): Awaitable<PolicyVersionsContractFixture>;
}

export interface PolicyContractCase {
	readonly name: string;
	run(): Promise<void>;
}
