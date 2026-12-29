import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { AgentRunBindingConflictError, createAgentRuns } from "@rolebook/sharing/agent-runs";
import {
	compareCheckpointFloors,
	createCheckpointCodec,
	createCheckpointObservationRegistry,
	createCheckpointWaiter,
} from "@rolebook/sharing/checkpoints";
import {
	createMandateRequests,
	createMemoryMandateRequestStore,
} from "@rolebook/sharing/mandate-requests";

function principalOf(input) {
	const id = input.subject.id;
	return {
		eligible: id === "owner" || id === "viewer",
		subject: input.subject,
		tenantScope: { type: "workspace", id: input.tenantId },
		assignments: [],
		attributes: { email: `${id}@example.test` },
	};
}
const store = createMemoryPolicyStore();
const adapter = createMemorySharingAdapter({
	fencePolicy: store.fence,
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
});
const policy = definePolicy({
	version: "node-smoke",
	resources: { project: { actions: ["read"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:*" }],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});
const sharing = await createVersionedSharing({
	definition: defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read" },
				management: {
					members: "project:read",
					invitations: "project:read",
					ownership: "project:read",
				},
				adapter,
			},
		},
	}),
	identity: {
		async resolvePrincipal(input) {
			return principalOf(input);
		},
		// Strict listing pages capture this static in-process identity in the snapshot's turn.
		capturePagePrincipal(input) {
			return { principal: principalOf(input), expiryDependencies: [] };
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
	ids: (() => {
		let next = 0;
		return { next: () => `audit-${++next}` };
	})(),
	policyStore: store,
});
const owner = { type: "user", id: "owner" };
const viewer = { type: "user", id: "viewer" };
const resource = { type: "project", id: "project_1" };
adapter.seed({
	tenantId: "tenant_a",
	resourceId: "project_1",
	resource: trustedResource(resource),
	owner,
});
const tenant = (actor) => sharing.forTenant({ tenantId: "tenant_a", actor });
const before = await tenant(owner).authorize({ resource, action: "read" });
if (!before.allowed) throw new Error(`owner allow failed ${JSON.stringify(before)}`);
const granted = await tenant(owner).execute({
	kind: "grantRole",
	resource,
	subject: viewer,
	role: "viewer",
	idempotencyKey: "grant-1",
});
if (!granted.ok) throw new Error(`grant failed ${JSON.stringify(granted)}`);
const allowed = await tenant(viewer).authorize({ resource, action: "read" });
if (!allowed.allowed) throw new Error(`viewer allow failed ${JSON.stringify(allowed)}`);
const revoked = await tenant(owner).execute({
	kind: "revokeMember",
	resource,
	subject: viewer,
	idempotencyKey: "revoke-1",
});
if (!revoked.ok) throw new Error(`revoke failed ${JSON.stringify(revoked)}`);
const denied = await tenant(viewer).authorize({ resource, action: "read" });
if (denied.allowed) throw new Error(`viewer still allowed ${JSON.stringify(denied)}`);
// Both strict listing APIs from the installed package: one consistent page each.
const owned = await tenant(owner).listAccess({ type: "project", limit: 10 });
if (
	owned.resources.length !== 1 ||
	owned.resources[0].resource.id !== "project_1" ||
	!owned.exhausted
)
	throw new Error(`owner listAccess failed ${JSON.stringify(owned)}`);
const readable = await tenant(owner).listAccessible({ type: "project", action: "read", limit: 10 });
if (readable.resources.length !== 1 || !readable.exhausted)
	throw new Error(`owner listAccessible failed ${JSON.stringify(readable)}`);
const revokedPage = await tenant(viewer).listAccessible({
	type: "project",
	action: "read",
	limit: 10,
});
if (revokedPage.resources.length !== 0 || !revokedPage.exhausted)
	throw new Error(`revoked viewer still listed ${JSON.stringify(revokedPage)}`);
// A committed change's outcome is read back from its idempotency record without executing it.
const grantCommand = {
	kind: "grantRole",
	resource,
	subject: viewer,
	role: "viewer",
	idempotencyKey: "grant-1",
};
const found = await tenant(owner).lookupExecution(grantCommand);
if (found.status !== "committed" || found.result.sharingRevision !== granted.sharingRevision)
	throw new Error(`lookupExecution failed ${JSON.stringify(found)}`);
const unused = await tenant(owner).lookupExecution({ ...grantCommand, idempotencyKey: "unused" });
if (unused.status !== "not_found")
	throw new Error(`lookupExecution of an unused key ${JSON.stringify(unused)}`);
// A tenant's custom-role set in one write, then the same set already in place.
const roleSet = {
	tenantId: "tenant_a",
	roles: [
		{
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	],
	expectedRevision: "0",
	actor: owner,
};
const set = await sharing.customRoles.set(roleSet);
if (!set.ok || set.code !== "SET") throw new Error(`customRoles.set failed ${JSON.stringify(set)}`);
const again = await sharing.customRoles.set({ ...roleSet, expectedRevision: set.revision });
if (!again.ok || again.code !== "UNCHANGED")
	throw new Error(`customRoles.set repeat failed ${JSON.stringify(again)}`);
// Exercise the opt-in entry point from installed tarballs on each supported Node channel.
const authority = {
	application: "runtime",
	environment: "test",
	tenant: "tenant_a",
	authoritySet: "primary",
};
const context = {
	issuer: "runtime",
	audience: "sharing",
	authority: { ...authority, restoreEpoch: "epoch-1" },
	principal: { type: "user", id: "owner" },
	operationScope: {
		kind: "resource",
		resourceType: "project",
		resourceId: "project_1",
		incarnation: "1",
	},
	profile: "local-authority-v1",
};
const floor = {
	domain: "policy",
	scope: { kind: "authorityPolicy" },
	revision: "9007199254740993",
};
const registry = createCheckpointObservationRegistry(context, [
	{ producerId: "policy", domain: floor.domain, scope: floor.scope },
]);
const snapshot = {
	context,
	mode: "consistentLocalSnapshot",
	snapshotId: "snapshot-1",
	observedAtMs: 1000,
	validUntilMs: 10000,
	observations: [{ producerId: "policy", floor }],
};
const key = {
	issuer: "runtime",
	keyId: "key-1",
	algorithm: "HS256",
	state: "signing",
	notBeforeMs: 0,
	signUntilMs: 10000,
	verifyUntilMs: 11000,
	secret: new Uint8Array(32).fill(42),
};
const trustedState = {
	keyring: {
		generation: "1",
		observedAtMs: 0,
		expiresAtMs: 10000,
		signingKeyId: "key-1",
		keys: [key],
	},
	epochLease: {
		authority,
		restoreEpoch: "epoch-1",
		generation: "1",
		observedAtMs: 0,
		expiresAtMs: 10000,
	},
};
const codec = createCheckpointCodec({
	issuer: "runtime",
	audience: "sharing",
	authority,
	now: () => 1000,
	trustedState,
});
const issued = await codec.issue({ context, registry, snapshot, ttlMs: 5000 });
if (issued.status !== "ok") throw new Error(`checkpoint issue failed ${JSON.stringify(issued)}`);
let probes = 0;
const waiter = createCheckpointWaiter({
	verifier: codec,
	probe: async (checkpoint) => {
		probes++;
		return compareCheckpointFloors(checkpoint, context, registry, snapshot, 1000);
	},
});
const admitted = await waiter.run({ checkpoint: issued.value.token, context, waitMs: 0 });
if (admitted.status !== "admitted" || probes !== 1)
	throw new Error(`checkpoint admission failed ${JSON.stringify(admitted)}`);
codec.replaceTrustedState({
	...trustedState,
	keyring: {
		...trustedState.keyring,
		generation: "2",
		signingKeyId: null,
		keys: [{ ...key, state: "revoked" }],
	},
});
const stale = await waiter.run({ checkpoint: issued.value.token, context, waitMs: 0 });
if (stale.status !== "unavailable" || stale.reason !== "invalid_checkpoint" || probes !== 1)
	throw new Error(`revoked checkpoint reached probe ${JSON.stringify(stale)}`);
// The agent-run facade loads on its own and refuses a misconfigured authority.
let refusedRuns;
try {
	createAgentRuns({ authority: { dispatch: {} }, maxRunTtlMs: 0, verifyRun: async () => null });
} catch (error) {
	refusedRuns = error;
}
if (!(refusedRuns instanceof TypeError) || !/maxRunTtlMs/.test(refusedRuns.message))
	throw new Error(`createAgentRuns accepted a zero lifetime: ${refusedRuns}`);
if (new AgentRunBindingConflictError().cause !== undefined)
	throw new Error("AgentRunBindingConflictError carries a cause");
// So does the mandate-request facade, which refuses an empty catalog.
let refusedCatalog;
try {
	createMandateRequests({
		authority: { resourceType: "project", authorityEpoch: "epoch-1", dispatch: {} },
		store: createMemoryMandateRequestStore(),
		catalog: { operations: [], anchors: ["self"], maxRunTtlMs: 1 },
		requestTtlMs: 1,
		maxPendingPerRun: 1,
	});
} catch (error) {
	refusedCatalog = error;
}
if (!(refusedCatalog instanceof TypeError) || !/catalog/.test(refusedCatalog.message))
	throw new Error(`createMandateRequests accepted an empty catalog: ${refusedCatalog}`);
console.log(
	JSON.stringify({
		ok: true,
		generation: sharing.current().generation,
		sharing: import.meta.resolve("@rolebook/sharing"),
	}),
);
