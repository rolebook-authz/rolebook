/**
 * Run with Node. Counts `unhandledRejection` events (this handler exists only in this child
 * process) to show that a floating failed public sharing call stays exactly one unhandled
 * rejection, carrying the identical exception, on plain and versioned instances, with and without
 * a diagnostics observer; and that an awaited one is handled with its identical exception.
 * Preload `./node-resolve-rolebook.ts` so `@rolebook/core` resolves to the workspace build.
 */
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type SharingDiagnosticsOptions,
} from "../dist/index.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
	unhandled.push(reason);
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const policy = definePolicy({
	resources: { project: { actions: ["read"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
} as never);
let sentinel: Error = new Error("unset");
const options = (adapter: ReturnType<typeof createMemorySharingAdapter>) => ({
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
		async resolvePrincipal(): Promise<never> {
			throw sentinel;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
});
async function make(kind: "plain" | "versioned", diagnostics?: SharingDiagnosticsOptions) {
	const extra = diagnostics === undefined ? {} : { diagnostics };
	if (kind === "plain") {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: "tenant_a",
			resourceId: "project_1",
			resource: trustedResource({ type: "project", id: "project_1" }),
			owner: { type: "user", id: "owner" },
		});
		return createSharing({ ...options(adapter), ...extra });
	}
	const store = createMemoryPolicyStore();
	const adapter = createMemorySharingAdapter({ fencePolicy: store.fence });
	adapter.seed({
		tenantId: "tenant_a",
		resourceId: "project_1",
		resource: trustedResource({ type: "project", id: "project_1" }),
		owner: { type: "user", id: "owner" },
	});
	return createVersionedSharing({ ...options(adapter), policyStore: store, ...extra });
}
const report: Record<string, unknown> = {};
for (const kind of ["plain", "versioned"] as const)
	for (const [mode, diagnostics] of [
		["Absent", undefined],
		["Observed", { observe: () => {} }],
	] as const) {
		const sharing = await make(kind, diagnostics);
		const tenant = sharing.forTenant({
			tenantId: "tenant_a",
			actor: { type: "user", id: "owner" },
		});
		const request = { resource: { type: "project", id: "project_1" }, action: "read" } as const;
		// Floating: never awaited or caught.
		unhandled.length = 0;
		sentinel = new Error(`${kind}${mode} floating`);
		const floatingSentinel = sentinel;
		void tenant.authorize(request);
		await settle();
		const floating = unhandled.length;
		const floatingIdentical = unhandled[0] === floatingSentinel;
		// Awaited: handled, and the caller sees the identical thrown value.
		unhandled.length = 0;
		sentinel = new Error(`${kind}${mode} awaited`);
		let caught: unknown;
		try {
			await tenant.authorize(request);
		} catch (error) {
			caught = error;
		}
		await settle();
		report[`${kind}${mode}`] = {
			floating,
			floatingIdentical,
			awaitedUnhandled: unhandled.length,
			identical: caught === sentinel,
		};
	}
console.log(JSON.stringify(report));
