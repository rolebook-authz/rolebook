import { describe, expect, test } from "bun:test";
import type { PolicyRule } from "@rolebook/core";
import {
	PolicyStoreError,
	PolicyUnavailableError,
	type PolicyUnavailableReason,
	type TenantCustomRoles,
} from "../src/index.js";
import { createPolicyLab, owner, projectRef } from "./policy-harness.js";

const allow = (permission: string): PolicyRule => Object.freeze({ effect: "allow", permission });

type Reported = {
	readonly error: unknown;
	readonly reason: PolicyUnavailableReason;
	tenantId?: string;
};

function recorder() {
	const calls: Reported[] = [];
	return {
		calls,
		report(
			error: unknown,
			context: { readonly reason: PolicyUnavailableReason; readonly tenantId?: string },
		) {
			calls.push({ error, ...context });
		},
	};
}

async function rejection(promise: Promise<unknown>): Promise<PolicyUnavailableError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof PolicyUnavailableError) return error;
		throw error;
	}
	throw new Error("expected a PolicyUnavailableError");
}

/** Roles whose first record throws a `TypeError` when the module inspects it: an internal fault. */
function faultyRoles(stored: TenantCustomRoles): TenantCustomRoles {
	const [first, ...rest] = stored.roles;
	if (!first) throw new Error("expected a stored role");
	const trap = new Proxy(first, {
		has(target, key) {
			if (key === "undecodable") throw new TypeError("tenant runtime fault");
			return Reflect.has(target, key);
		},
	});
	return { revision: stored.revision, roles: [trap, ...rest] };
}

async function labWithCustomRole(onInternalError?: (error: unknown, context: never) => void) {
	const lab = await createPolicyLab(
		onInternalError === undefined ? {} : { onInternalError: onInternalError as never },
	);
	lab.seed();
	const defined = await lab.sharing.customRoles.define({
		tenantId: "tenant_a",
		resourceType: "project",
		name: "custom:reader",
		template: "viewer",
		rules: [allow("project:read")],
		expectedRevision: "0",
		actor: owner,
	});
	expect(defined).toMatchObject({ ok: true, revision: "1" });
	// Cache the tenant runtime at revision 1.
	expect((await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed).toBe(
		true,
	);
	return lab;
}

describe("policy refresh errors", () => {
	test("a store outage keeps the original error as cause and reports it", async () => {
		const reporter = recorder();
		const lab = await createPolicyLab({ onInternalError: reporter.report });
		lab.seed();
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		const outage = new Error("store down");
		lab.advance(1_001);
		lab.inner.failWith(outage);
		// Within maxStalenessMs the cached pointer is still served.
		expect((await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed).toBe(
			true,
		);
		// One report per failed load: the active pointer, then the tenant's custom roles.
		expect(reporter.calls).toEqual([
			{ error: outage, reason: "STORE_UNREACHABLE" },
			{ error: outage, reason: "STORE_UNREACHABLE", tenantId: "tenant_a" },
		]);
		lab.advance(5_000);
		const failed = await rejection(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		);
		expect(failed.reason).toBe("STORE_UNREACHABLE");
		expect(failed.cause).toBe(outage);
		expect(reporter.calls).toHaveLength(3);
	});

	test("a tenant store outage reports the tenant and keeps the cause", async () => {
		const reporter = recorder();
		const lab = await createPolicyLab({ onInternalError: reporter.report });
		lab.seed();
		const outage = new Error("tenant rows down");
		lab.hooks.readTenantRolesRevision = async () => {
			throw outage;
		};
		const failed = await rejection(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		);
		expect(failed.reason).toBe("STORE_UNREACHABLE");
		expect(failed.cause).toBe(outage);
		expect(reporter.calls).toEqual([
			{ error: outage, reason: "STORE_UNREACHABLE", tenantId: "tenant_a" },
		]);
	});

	test("a corrupt row keeps its row error as cause", async () => {
		const reporter = recorder();
		const lab = await createPolicyLab({ onInternalError: reporter.report });
		lab.seed();
		const rowError = Object.assign(new Error("bad row"), { name: "PolicyStoreRowError" });
		lab.advance(1_001);
		lab.hooks.readActivePointer = async () => {
			throw rowError;
		};
		const failed = await rejection(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		);
		expect(failed.reason).toBe("POINTER_INVALID");
		expect(failed.cause).toBe(rowError);
		expect(reporter.calls).toEqual([{ error: rowError, reason: "POINTER_INVALID" }]);
	});

	test("an internal fault building a tenant runtime fails closed instead of serving the cache", async () => {
		const reporter = recorder();
		const lab = await labWithCustomRole(reporter.report as never);
		const peer = await lab.open();
		expect(
			await peer.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:other",
				template: "viewer",
				rules: [allow("project:read")],
				expectedRevision: "1",
				actor: owner,
			}),
		).toMatchObject({ ok: true, revision: "2" });
		lab.hooks.readTenantRoles = async (input) =>
			faultyRoles(await lab.inner.readTenantRoles(input));
		lab.advance(1_001);
		const reads = lab.adapterReads;
		// Well inside maxStalenessMs, but a fault that is not a store outage is never tolerated.
		const failed = await rejection(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		);
		expect(failed.reason).toBe("INTERNAL_ERROR");
		expect(failed.cause).toBeInstanceOf(TypeError);
		expect(lab.adapterReads).toBe(reads);
		expect(
			await lab.tenant().execute({
				kind: "revokeMember",
				resource: projectRef,
				subject: { type: "user", id: "viewer" },
				idempotencyKey: "internal-fault",
			}),
		).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
		expect(reporter.calls[0]?.reason).toBe("INTERNAL_ERROR");
		expect(reporter.calls[0]?.tenantId).toBe("tenant_a");
		expect(reporter.calls[0]?.error).toBeInstanceOf(TypeError);
		// Not sticky: once the fault clears, the tenant loads again.
		delete lab.hooks.readTenantRoles;
		expect((await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed).toBe(
			true,
		);
	});

	test("a throwing or rejecting reporter does not change the outcome", async () => {
		for (const reporter of [
			() => {
				throw new Error("reporter failed");
			},
			() => Promise.reject(new Error("reporter rejected")) as unknown as undefined,
		]) {
			const lab = await createPolicyLab({ onInternalError: reporter });
			lab.seed();
			await lab.tenant().authorize({ resource: projectRef, action: "read" });
			const outage = new Error("store down");
			lab.advance(1_001);
			lab.inner.failWith(outage);
			expect((await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed).toBe(
				true,
			);
			lab.advance(5_000);
			const failed = await rejection(
				lab.tenant().authorize({ resource: projectRef, action: "read" }),
			);
			expect(failed.reason).toBe("STORE_UNREACHABLE");
			expect(failed.cause).toBe(outage);
		}
	});

	test("a reporter that is not a function refuses to start", async () => {
		const lab = await createPolicyLab();
		await expect(lab.open({ onInternalError: "nope" as never })).rejects.toBeInstanceOf(
			PolicyStoreError,
		);
	});
});
