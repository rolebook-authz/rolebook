import { expect } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
	type SharingInheritanceContractFixture,
} from "@rolebook/sharing-testkit";

export async function exerciseReadmissionRecovery(
	fixture: SharingInheritanceContractFixture,
	prior: ReturnType<typeof definePolicy>,
	publish: (policy: ReturnType<typeof definePolicy>) => Promise<void>,
) {
	const tenantId = sharingInheritanceContractTenants.primary;
	const { operator, alice } = sharingInheritanceContractSubjects;
	const resource = { type: "folder", id: "r1" };
	const control = fixture.control(tenantId, operator);
	const target = definePolicy({
		...prior,
		roles: {
			...prior.roles,
			folder_auditor: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		},
	});
	let sequence = 0;
	const activate = () => control.activate({ idempotencyKey: `activate-${++sequence}` });
	const member = (kind: "grantRole" | "revokeMember") =>
		fixture.sharing.forTenant({ tenantId, actor: operator }).execute({
			kind,
			resource,
			subject: alice,
			...(kind === "grantRole" ? { role: "viewer" } : {}),
			idempotencyKey: `member-${++sequence}`,
		} as never);
	const switchTo = async (policy: ReturnType<typeof definePolicy>) => {
		await publish(policy);
		await fixture.sharing.refresh();
		expect(await activate()).toMatchObject({ status: "inventory_incomplete" });
	};
	const finish = async () => {
		expect(await fixture.inventory(tenantId)).toMatchObject({ status: "complete" });
		expect(await activate()).toMatchObject({ status: "activated" });
	};
	await fixture.create(tenantId, resource, null);
	expect(await member("grantRole")).toMatchObject({ ok: true });
	expect(await control.previewPublishReadmission({ candidatePolicy: target })).toMatchObject({
		status: "blocked",
		blocking: [{ scope: resource, subject: alice, role: "viewer" }],
	});
	const oldGeneration = await fixture.sharingWith((resources) => resources);
	await switchTo(target);
	const [inventory, writer] = await Promise.all([
		fixture.inventory(tenantId),
		oldGeneration
			.forTenant({ tenantId, actor: operator })
			.execute({
				kind: "revokeMember",
				resource,
				subject: alice,
				idempotencyKey: "stale-writer",
			} as never)
			.catch((error: unknown) => error),
	]);
	expect(inventory).toMatchObject({ status: "inventory_incomplete" });
	expect(writer).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
	await switchTo(prior);
	await finish();
	expect(await member("revokeMember")).toMatchObject({ ok: true });
	expect(await control.previewPublishReadmission({ candidatePolicy: target })).toMatchObject({
		status: "readmit_eligible",
	});
	await switchTo(target);
	await finish();
	expect(await member("grantRole")).toMatchObject({ ok: true });
}
