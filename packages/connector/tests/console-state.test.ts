import { afterEach, describe, expect, test } from "bun:test";
import type { CommandParams } from "@rolebook/connector-protocol";
import { sha256 } from "../src/commands.js";
import { document, PRIYA, PROJECT, policyHash, TENANT } from "./fixture.js";
import { scenario } from "./support.js";

type RoleSet = CommandParams<"tenantRoles.set">;
/** A role set with the hash the console signs: the canonical array's SHA-256. */
const signed = (set: Omit<RoleSet, "hash">): RoleSet => ({ ...set, hash: sha256(set.roles) });

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});

const reader = {
	label: "custom:reader",
	resourceType: "project",
	name: "Reader",
	template: "viewer",
	rules: [{ effect: "allow" as const, permission: "project:read" }],
	revision: 1,
	expectedRevision: 0,
	available: true,
};

describe("policy.activate", () => {
	test("publishes the document through the policy store and reports it in hello", async () => {
		current = await scenario();
		const s = current;
		const { sha256 } = await import("../src/commands.js");
		const next = {
			...document,
			roles: {
				...document.roles,
				project_commenter: {
					label: "Commenter",
					scope: "project",
					rules: [{ effect: "allow" as const, permission: "project:read" }],
				},
			},
		};
		const hash = sha256(next);
		await s.cloud.signAndSend("policy.activate", { number: 3, hash, document: next });
		expect(await s.result()).toEqual(
			expect.objectContaining({ ok: true, result: { number: 3, hash } }),
		);
		const active = await s.harness.sharing.refresh();
		expect(active.generation).toBe("2");
		const version = await s.harness.sharing.policies.readVersion({ digest: active.digest });
		expect(version.ok && version.version.label).toBe("console 3");
		expect(version.ok && Object.keys(version.policy.roles)).toContain("project_commenter");
		expect(version.ok && version.version.createdBy).toEqual({
			type: "service",
			id: "rolebook-console",
		});
		await s.cloud.signAndSend("policy.activate", { number: 3, hash, document: next });
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 3 } });
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key]);
		await s.connector.start();
		expect((await s.cloud.nextFrame("hello", 3000)).activePolicy).toEqual({ number: 3, hash });
		await s.cloud.signAndSend("policy.activate", { number: 2, hash: policyHash, document });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "STALE" } });
	});

	test("an identical document is already active and still recorded", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend("policy.activate", { number: 1, hash: policyHash, document });
		expect(await s.result()).toMatchObject({ ok: true, result: { number: 1 } });
		expect((await s.harness.sharing.refresh()).generation).toBe("1");
	});

	test("a hash that does not match the document is refused", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend("policy.activate", { number: 1, hash: "e".repeat(64), document });
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_INVALID" } });
	});

	test("a document the definition cannot run is refused and nothing is activated", async () => {
		current = await scenario();
		const s = current;
		const { project_viewer: _dropped, ...rest } = document.roles;
		const broken = { ...document, roles: rest };
		const { sha256 } = await import("../src/commands.js");
		const before = s.harness.sharing.current().digest;
		await s.cloud.signAndSend("policy.activate", {
			number: 1,
			hash: sha256(broken),
			document: broken,
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "POLICY_INVALID" } });
		expect((await s.harness.sharing.refresh()).digest).toBe(before);
	});
});

describe("tenantRoles.set", () => {
	test("defines, keeps and removes custom roles, and a console grant can use them", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 1,
				roles: [reader],
			}),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 1 } });
		const listed = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(listed.ok && listed.roles.map((role) => role.name)).toEqual(["custom:reader"]);
		await s.cloud.signAndSend("sharing.execute", {
			tenantId: TENANT,
			change: { kind: "changeRole", resource: PROJECT, subject: PRIYA, role: "custom:reader" },
		});
		expect(await s.result()).toMatchObject({ result: { mutation: { code: "APPLIED" } } });
		await s.cloud.signAndSend(
			"sharing.execute",
			{
				tenantId: TENANT,
				change: { kind: "changeRole", resource: PROJECT, subject: PRIYA, role: "viewer" },
			},
			{ seq: 2 },
		);
		await s.result();
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 2,
				roles: [{ ...reader, revision: 2, expectedRevision: 1, available: false }],
			}),
		);
		expect(await s.result()).toMatchObject({ ok: true, result: { revision: 2 } });
		const after = await s.harness.sharing.customRoles.list({ tenantId: TENANT });
		expect(after.ok && after.roles.filter((role) => !role.deletedAt)).toEqual([]);
	});

	test("a role above its template's ceiling is refused", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 1,
				roles: [{ ...reader, rules: [{ effect: "allow", permission: "project:share" }] }],
			}),
		);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "POLICY_INVALID", details: { code: "CEILING_EXCEEDED" } },
		});
	});

	test("hello reports the stored tenant role revision after a restart", async () => {
		current = await scenario();
		const s = current;
		await s.cloud.signAndSend(
			"tenantRoles.set",
			signed({
				tenantId: TENANT,
				revision: 4,
				roles: [reader],
			}),
		);
		const answer = await s.result();
		await s.connector.stop();
		const { connectorFor } = await import("./fixture.js");
		s.connector = connectorFor(s.harness, s.cloud.url, [s.key]);
		await s.connector.start();
		const hello = await s.cloud.nextFrame("hello", 3000);
		expect(hello.tenantRoles[TENANT]).toEqual({
			revision: 4,
			hash: (answer as unknown as { result: { hash: string } }).result.hash,
		});
	});
});
