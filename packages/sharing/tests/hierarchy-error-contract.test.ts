/**
 * R6 §7 closed error contract at the owning API (`execute`): exact adapter rejection reasons map to
 * HIERARCHY_UNAVAILABLE / DELEGATION_UNAVAILABLE / INHERITED_SCOPE_UNSUPPORTED (adapter-RETURNED
 * reasons stay domain results); a THROWN tenant-level `HierarchyUnavailableError` from the adapter's
 * barrier/admission probe propagates unchanged with its exact reason (C0-1: the HTTP boundary maps it
 * to 503 + allowlisted reason), from the write and from the snapshot read alike; and a reason outside
 * the adapter contract never becomes an ordinary refusal such as OWNER_TRANSFER_REQUIRED.
 */
import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	AdapterContractError,
	type ApplyMutationResult,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	HierarchyUnavailableError,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const project = { type: "project", id: "project-a" } as const;

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: input.tenantId === tenantId,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

const policy = definePolicy({
	resources: { project: { actions: ["read", "manage"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function sharingWith(override: Partial<SharingAdapter>) {
	const memory = createMemorySharingAdapter();
	memory.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	const adapter: SharingAdapter = { ...memory, ...override };
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_hci04X5L0_-88fiwqpuY3PK0PaemQlzyzkJkoAnWodofEUOO4",
		),
	});
	return () =>
		sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "grantRole",
			resource: project,
			subject: viewer,
			role: "viewer",
			idempotencyKey: "grant-viewer",
		});
}

test("each R6 adapter reason maps to its exact closed code", async () => {
	for (const [reason, code] of [
		["hierarchy_unavailable", "HIERARCHY_UNAVAILABLE"],
		["delegation_unavailable", "DELEGATION_UNAVAILABLE"],
		["inherited_scope_unsupported", "INHERITED_SCOPE_UNSUPPORTED"],
	] as const) {
		const grant = sharingWith({
			async applyMutation(): Promise<ApplyMutationResult> {
				return { status: "invalid", reason };
			},
		});
		expect(await grant()).toEqual({ ok: false, code });
	}
});

test("a reason outside the adapter contract fails loudly, never as OWNER_TRANSFER_REQUIRED", async () => {
	for (const reason of ["mystery", "toString", "__proto__", undefined]) {
		const grant = sharingWith({
			async applyMutation() {
				return { status: "invalid", reason } as unknown as ApplyMutationResult;
			},
		});
		const outcome = await grant().catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(AdapterContractError);
	}
});

test("C0-1: a thrown tenant-level HierarchyUnavailableError (write or snapshot read) propagates unchanged with its exact reason, never a bare result or retry", async () => {
	for (const reason of ["enrolled", "quarantined", "profile_mismatch"] as const) {
		let writes = 0;
		const thrown = new HierarchyUnavailableError(reason);
		const fromWrite = sharingWith({
			async applyMutation() {
				writes += 1;
				throw thrown;
			},
		});
		const writeOutcome = await fromWrite().catch((error: unknown) => error);
		expect(writeOutcome).toBe(thrown);
		expect(writeOutcome).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
		expect(writes).toBe(1); // no generic retry
		const readThrown = new HierarchyUnavailableError(reason);
		let reads = 0;
		let readWrites = 0;
		const fromRead = sharingWith({
			async readAccess() {
				reads += 1;
				throw readThrown;
			},
			async applyMutation() {
				readWrites += 1;
				return { status: "applied" } as ApplyMutationResult;
			},
		});
		expect(await fromRead().catch((error: unknown) => error)).toBe(readThrown);
		expect(reads).toBe(1);
		expect(readWrites).toBe(0);
	}
	// Any other error still propagates unchanged.
	const failure = new Error("disk");
	const other = sharingWith({
		async applyMutation() {
			throw failure;
		},
	});
	expect(await other().catch((error: unknown) => error)).toBe(failure);
});
