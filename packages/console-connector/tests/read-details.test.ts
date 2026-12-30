import { afterEach, expect, test } from "bun:test";
import type { ConsoleAdministrationRequest } from "../src/index.js";
import { CONSOLE, DANA, document, OWNER, PRIYA, PROJECT, TENANT } from "./fixture.js";
import { scenario } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});
async function start(options: Parameters<typeof scenario>[0] = {}) {
	current = await scenario(options);
	return current;
}

const describe = { tenantId: TENANT, resource: PROJECT };
const person = { tenantId: TENANT, subject: DANA, type: "project", limit: 10 };
const unsupported = { ok: false, error: { code: "UNSUPPORTED_COMMAND", retryable: false } };
const sample = { tenantId: TENANT, subjects: [DANA], resourceType: "project", perSubjectLimit: 10 };
const narrowed = {
	...document,
	roles: {
		...document.roles,
		project_editor: {
			label: "project_editor",
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
	},
};
const role = {
	tenantId: TENANT,
	resourceType: "project",
	name: "custom:updater" as const,
	template: "editor",
	rules: [
		{ effect: "allow" as const, permission: "project:read" },
		{ effect: "allow" as const, permission: "project:update" },
	],
	expectedRevision: "0",
	actor: OWNER,
};

test("read.v2 requires opt-in and never replaces an underlying capability or its administration check", async () => {
	const s = await start();
	const original = await s.restart({ accessRead: true });
	expect(original.capabilities).not.toContain("read.v2");
	await s.cloud.signAndSend("access.describe.v2", describe);
	expect(await s.result()).toMatchObject(unsupported);
	await s.cloud.signAndSend("tenantRoles.preview.v2", { tenantId: TENANT, roles: [] });
	expect(await s.result()).toMatchObject(unsupported);
	const offered = await s.restart({ readDetails: true });
	expect(offered.capabilities).toContain("read.v2");
	expect(offered.capabilities).not.toContain("access.read");
	await s.cloud.signAndSend("access.describe.v2", describe);
	expect(await s.result()).toMatchObject(unsupported);
	await s.cloud.signAndSend("policy.preview.v2", { document });
	expect(await s.result()).toMatchObject(unsupported);

	const asked: ConsoleAdministrationRequest[] = [];
	await s.restart({
		readDetails: true,
		accessRead: true,
		policyPreview: true,
		previewSample: () => [sample],
		authorizeAdministration: (request) => {
			asked.push(request);
			return false;
		},
	});
	const roles = { tenantId: TENANT, roles: [] };
	for (const [name, params] of [
		["access.describe.v2", describe],
		["access.forPerson.v2", person],
		["policy.preview.v2", { document }],
		["tenantRoles.preview.v2", roles],
	] as const) {
		await s.cloud.signAndSend(name, params);
		expect(await s.result()).toMatchObject(unsupported);
	}
	expect(asked).toEqual([
		{ operation: "access.read", principal: CONSOLE, tenantId: TENANT },
		{ operation: "access.read", principal: CONSOLE, tenantId: TENANT },
		{ operation: "policy.preview", principal: CONSOLE },
		{ operation: "tenantRoles.preview", principal: CONSOLE, tenantId: TENANT },
	]);
});

test.each(["member", "invitation"])("the %s row preserves a retired role's status", async (row) => {
	const s = await start({ overrides: { accessRead: true, readDetails: true } });
	const sharing = s.harness.sharing;
	const defined = await sharing.customRoles.define(role);
	if (!defined.ok) throw new Error(defined.code);
	const tenant = sharing.forTenant({ tenantId: TENANT, actor: OWNER });
	const base = { resource: PROJECT, role: role.name, idempotencyKey: "retire-updater" };
	const applied = await tenant.execute(
		row === "member"
			? { ...base, kind: "grantRole", subject: DANA }
			: {
					...base,
					kind: "issueInvitation",
					recipient: { type: "subject", subject: DANA },
					expiresAt: new Date(Date.now() + 86_400_000),
				},
	);
	if (!applied.ok) throw new Error(applied.code);
	expect(
		await sharing.customRoles.remove({
			tenantId: TENANT,
			resourceType: "project",
			name: role.name,
			expectedRevision: defined.revision,
			actor: OWNER,
		}),
	).toMatchObject({ ok: true });
	await s.cloud.signAndSend("access.describe", describe);
	expect(await s.result()).toMatchObject(unsupported);
	await s.cloud.signAndSend("access.describe.v2", describe);
	const result = await s.result();
	expect(result).toMatchObject({
		ok: true,
		result: {
			version: 2,
			access: {
				inherited: [],
				[row === "member" ? "members" : "invitations"]: expect.arrayContaining([
					expect.objectContaining({ role: role.name, roleUnavailable: true }),
				]),
			},
		},
	});
	expect(JSON.stringify(result)).not.toContain("token");
});

test("inherited grants retain the parent and expiry, and a team-only listing keeps Sharing's other reason", async () => {
	const s = await start({ overrides: { accessRead: true, readDetails: true } });
	const real = s.harness.sharing;
	const expiresAt = new Date(Date.now() + 86_400_000);
	const inherited = {
		from: { type: "folder", id: "parent" },
		depth: 1,
		subject: { type: "team", id: "design" },
		role: "editor",
		expiresAt,
	};
	// This fixture has no hierarchy or strict pages. Supply the two results Sharing would return.
	await s.restart({
		sharing: {
			...real,
			forTenant: (context) => {
				const tenant = real.forTenant(context);
				return {
					...tenant,
					describeAccess: async (input) => {
						const read = await tenant.describeAccess(input);
						if (!read.ok) return read;
						const { invitations: _, ...direct } = read.access;
						return {
							...read,
							access: {
								...direct,
								inherited: [
									inherited,
									{ ...inherited, subject: PRIYA, role: role.name, roleUnavailable: true },
								],
							},
						};
					},
					listSubjectAccess: async () => ({
						subject: DANA,
						subjectEligible: true,
						exhausted: true,
						items: [
							{
								resource: PROJECT,
								sharingRevision: "1",
								allowed: { read: true },
								reasons: [{ kind: "other" }],
							},
							{
								resource: { type: "project", id: "another" },
								sharingRevision: "2",
								allowed: { read: true, update: true },
								reasons: [{ kind: "member", role: "viewer", expiresAt }, { kind: "other" }],
							},
						],
					}),
				};
			},
		},
	});
	await s.cloud.signAndSend("access.describe", describe);
	expect(await s.result()).toMatchObject(unsupported);
	await s.cloud.signAndSend("access.describe.v2", describe);
	const answer = await s.result();
	expect(answer).toMatchObject({
		ok: true,
		result: {
			version: 2,
			access: {
				inherited: [
					{ ...inherited, expiresAt: expiresAt.toISOString() },
					{ from: inherited.from, subject: PRIYA, role: role.name, roleUnavailable: true },
				],
			},
		},
	});
	expect(JSON.stringify(answer)).not.toContain("invitations");
	await s.cloud.signAndSend("access.forPerson", person);
	expect(await s.result()).toMatchObject(unsupported);
	await s.cloud.signAndSend("access.forPerson.v2", person);
	expect(await s.result()).toMatchObject({
		ok: true,
		result: {
			version: 2,
			items: [
				{ allowed: { read: true }, reasons: [{ kind: "other" }] },
				{
					reasons: [
						{ kind: "member", role: "viewer", expiresAt: expiresAt.toISOString() },
						{ kind: "other" },
					],
				},
			],
		},
	});
});

test("policy previews refuse missing or incomplete usage for changed roles", async () => {
	const s = await start();
	const real = s.harness.sharing;
	expect(await real.customRoles.define(role)).toMatchObject({ ok: true });
	const { usage: _, ...withoutUsage } = real.customRoles;
	for (const missing of [true, false]) {
		await s.restart({
			policyPreview: true,
			readDetails: true,
			previewSample: () => [],
			sharing: {
				...real,
				customRoles: missing
					? withoutUsage
					: {
							...withoutUsage,
							usage: async () => ({
								ok: true as const,
								code: "COUNTED" as const,
								tenantId: TENANT,
								usage: [],
							}),
						},
			},
		});
		for (const name of ["policy.preview", "policy.preview.v2"] as const) {
			await s.cloud.signAndSend(name, { document: narrowed });
			expect(await s.result()).toMatchObject(
				missing ? unsupported : { ok: false, error: { code: "INTERNAL" } },
			);
		}
	}
});

test("two memberships and overlapping samples count one person per changed permission", async () => {
	const s = await start({
		overrides: { readDetails: true, policyPreview: true, previewSample: () => [sample, sample] },
	});
	const { sharing, executor, adapter, clock } = s.harness;
	expect(await sharing.customRoles.define(role)).toMatchObject({ ok: true });
	const second = { type: "project", id: "prj_2" };
	await executor.query("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, 'v1')", [
		TENANT,
		second.id,
	]);
	expect(
		await adapter.initializeResource({
			tenantId: TENANT,
			resourceId: second.id,
			owner: OWNER,
			actor: OWNER,
			occurredAt: clock(),
		}),
	).toBe("applied");
	const tenant = sharing.forTenant({ tenantId: TENANT, actor: OWNER });
	for (const resource of [PROJECT, second]) {
		expect(
			await tenant.execute({
				kind: "grantRole",
				resource,
				subject: DANA,
				role: role.name,
				idempotencyKey: `grant-${resource.id}`,
			}),
		).toMatchObject({ ok: true });
	}
	await s.cloud.signAndSend("policy.preview.v2", { document: narrowed });
	expect(await s.result()).toMatchObject({
		ok: true,
		result: {
			version: 2,
			scanned: { sampledPairs: 4, roleMemberships: 2, truncated: true },
			peopleLosing: 1,
			membershipsLosing: 2,
			changes: expect.arrayContaining(
				["project:read", "project:update"].map((permission) =>
					expect.objectContaining({
						direction: "lose",
						permission,
						people: 1,
						items: 2,
						memberships: 2,
						examples: [
							expect.objectContaining({ person: DANA }),
							expect.objectContaining({ person: DANA }),
						],
					}),
				),
			),
		},
	});
	await s.cloud.signAndSend("policy.preview", { document: narrowed });
	expect(await s.result()).toMatchObject({
		ok: true,
		result: {
			scanned: { memberships: 6, mappedRolePeople: 2, truncated: true },
			peopleLosing: 1,
			changes: [
				{ people: 1, items: 2 },
				{ people: 1, items: 2 },
			],
		},
	});
});

for (const stage of ["sampling", "release"] as const) {
	test.each(["timeout", "contention", "exception"])(
		`policy.preview refuses the whole report on tenant lookup failure during ${stage} (%s)`,
		async (failure) => {
			let calls = 0;
			const failAt = stage === "sampling" ? 1 : 2;
			const s = await start({
				overrides: {
					policyPreview: true,
					commandTimeoutMs: failure === "timeout" ? 500 : 5_000,
					previewSample: () => [{ ...sample, subjects: [PRIYA] }],
					isTenantEnabled: (tenantId) => {
						if (++calls !== failAt) return true;
						if (failure === "timeout") return new Promise<boolean>(() => {});
						if (failure === "contention") throw { code: "SQLITE_BUSY" };
						throw new Error(`unavailable for ${tenantId}`);
					},
				},
			});
			const frame = await s.cloud.signAndSend("policy.preview", { document: narrowed });
			const code = failure === "exception" ? "INTERNAL" : "BUSY";
			expect(await s.result()).toEqual({
				type: "command.result",
				v: 1,
				envelopeId: frame.id,
				ok: false,
				error: { code, message: code, retryable: true },
			});
			expect(calls).toBe(failAt);
		},
	);
}
