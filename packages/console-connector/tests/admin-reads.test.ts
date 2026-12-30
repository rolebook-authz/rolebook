import { afterEach, describe, expect, test } from "bun:test";
import { MAX_FRAME_BYTES } from "@rolebook/console-protocol";
import type { ResourceRef } from "@rolebook/core";
import type { ConsoleAdministrationRequest } from "../src/index.js";
import {
	CONSOLE,
	DANA,
	DISABLED_TENANT,
	document,
	openHarness,
	OTHER_TENANT,
	OWNER,
	PRIYA,
	PROJECT,
	TENANT,
} from "./fixture.js";
import { scenario, until } from "./support.js";

let current: Awaited<ReturnType<typeof scenario>> | undefined;
afterEach(async () => {
	await current?.dispose();
	current = undefined;
});
async function start(options: Parameters<typeof scenario>[0] = {}) {
	current = await scenario(options);
	return current;
}

const READS = [
	"access.describe",
	"access.forPerson",
	"access.previewChange",
	"governance.listRequests",
	"delegation.listGrants",
] as const;

const params = {
	"access.describe": { tenantId: TENANT, resource: PROJECT },
	"access.forPerson": { tenantId: TENANT, subject: PRIYA, type: "project", limit: 10 },
	"access.previewChange": {
		tenantId: TENANT,
		change: { kind: "grantRole", resource: PROJECT, subject: DANA, role: "viewer" },
	},
	"governance.listRequests": { tenantId: TENANT, limit: 10 },
	"delegation.listGrants": { tenantId: TENANT, role: "issuer", limit: 10 },
	"tenantRoles.usage": {
		tenantId: TENANT,
		roles: [{ resourceType: "project", label: "editor" }],
	},
} as const;

describe("console preview and inspection commands", () => {
	test("are not advertised and are refused without the opt-in flag", async () => {
		const s = await start();
		for (const name of READS) {
			await s.cloud.signAndSend(name, params[name as keyof typeof params] as never);
			expect(await s.result()).toMatchObject({
				ok: false,
				error: { code: "UNSUPPORTED_COMMAND" },
			});
		}
		await s.cloud.signAndSend("policy.preview", {
			document: { format: "rolebook.roles/1", roles: {} },
		});
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
	});

	test("are refused when the host's administration check denies them", async () => {
		const asked: ConsoleAdministrationRequest[] = [];
		const s = await start({
			overrides: {
				accessRead: true,
				authorizeAdministration: (request) => {
					asked.push(request);
					return false;
				},
			},
		});
		for (const name of READS) {
			await s.cloud.signAndSend(name, params[name as keyof typeof params] as never);
			expect(await s.result()).toMatchObject({
				ok: false,
				error: { code: "UNSUPPORTED_COMMAND" },
			});
		}
		expect(asked).toHaveLength(READS.length);
		expect(asked.every((request) => request.operation === "access.read")).toBe(true);
		expect(asked[0]).toEqual({ operation: "access.read", principal: CONSOLE, tenantId: TENANT });
	});

	test("an item with 5,001 members is refused, and the connection stays", async () => {
		const s = await start({ overrides: { accessRead: true } });
		const extra = 5_000;
		// Copies of a stored membership, each with its own subject: Sharing itself reads them back.
		const columns = (
			s.harness.db.query("PRAGMA table_info(project_rolebook_member)").all() as { name: string }[]
		).map((column) => column.name);
		s.harness.db.run(
			`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < ${extra})
			INSERT INTO project_rolebook_member (${columns.join(", ")})
			SELECT ${columns.map((name) => (name === "subject_id" ? "'usr_' || n.value" : name)).join(", ")}
			FROM project_rolebook_member, n WHERE subject_id = ?`,
			[PRIYA.id],
		);
		const read = await s.harness.sharing
			.forTenant({ tenantId: TENANT, actor: CONSOLE })
			.describeAccess({ resource: PROJECT });
		if (!read.ok) throw new Error(read.code);
		// Within the byte limit: only the number of JSON values is past the protocol's.
		expect(read.access.members).toHaveLength(extra + 1);
		expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(MAX_FRAME_BYTES);
		await until(() => s.events.some((event) => event.type === "connected"));
		s.events.length = 0;

		const frame = await s.cloud.signAndSend("access.describe", params["access.describe"]);
		const refused = {
			ok: false,
			error: {
				code: "INTERNAL",
				message: "Result exceeds the frame limits",
				retryable: false,
				details: { code: "RESULT_TOO_LARGE" },
			},
		};
		expect(await s.result()).toEqual({
			type: "command.result",
			v: 1,
			envelopeId: frame.id,
			...refused,
		} as never);
		// A redelivery is answered the same way, and the same connection still answers other commands.
		s.cloud.resend(frame.id);
		expect(await s.result()).toMatchObject(refused);
		await s.cloud.signAndSend("access.previewChange", params["access.previewChange"]);
		await s.result();
		expect(s.events.map((event) => event.type)).toEqual(["command", "command", "command"]);
		expect(s.events[0]).toEqual({
			type: "command",
			name: "access.describe",
			outcome: "failed",
			code: "INTERNAL",
		});
	});

	test("describe, list a person's access and preview a change as the console principal", async () => {
		const listed: unknown[] = [];
		// The harness's in-process executor offers no strict pages, so the listing is stubbed; its
		// answer is the shape Sharing's listSubjectAccess returns.
		const s = await start({ overrides: { accessRead: true } });
		const real = s.harness.sharing;
		await s.restart({
			accessRead: true,
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				forTenant: (context: { readonly tenantId: string; readonly actor: ResourceRef }) => {
					const tenant = real.forTenant(context);
					return {
						...tenant,
						listSubjectAccess: async (input: unknown) => {
							listed.push({ context, input });
							return {
								subject: PRIYA,
								items: [
									{
										resource: PROJECT,
										sharingRevision: "1",
										allowed: { read: true },
										reasons: [{ kind: "member", role: "editor" }],
									},
								],
								subjectEligible: true,
								exhausted: true,
							};
						},
					} as never;
				},
			} as never,
		});
		await s.cloud.signAndSend("access.describe", params["access.describe"]);
		const described = (await s.result()) as unknown as {
			ok: boolean;
			result: { access: { members: { subject: unknown; role: string }[] } };
		};
		expect(described.ok).toBe(true);
		expect(described.result.access.members).toContainEqual(
			expect.objectContaining({ subject: PRIYA, role: "editor" }),
		);
		await s.cloud.signAndSend("access.forPerson", params["access.forPerson"]);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				person: { subject: PRIYA },
				eligible: true,
				items: [{ item: { resource: PROJECT }, reasons: [{ kind: "member", role: "editor" }] }],
				nextCursor: null,
			},
		});
		const before = await s.harness.membership(DANA);
		await s.cloud.signAndSend("access.previewChange", params["access.previewChange"]);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				person: { subject: DANA },
				before: { role: null, allowed: { read: false } },
				after: { role: "viewer", allowed: { read: true } },
			},
		});
		expect(await s.harness.membership(DANA)).toBe(before);
		expect(listed).toEqual([
			{
				context: { tenantId: TENANT, actor: CONSOLE },
				input: { subject: PRIYA, type: "project", limit: 10 },
			},
		]);
	});

	test("maps a library PREVIEW_UNAVAILABLE preview to UNSUPPORTED_COMMAND", async () => {
		const s = await start({ overrides: { accessRead: true } });
		const real = s.harness.sharing;
		await s.restart({
			accessRead: true,
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				forTenant: (context: { readonly tenantId: string; readonly actor: ResourceRef }) => {
					const tenant = real.forTenant(context);
					return {
						...tenant,
						previewCommand: async () => ({ ok: false, code: "PREVIEW_UNAVAILABLE" }),
					} as never;
				},
			} as never,
		});
		await s.cloud.signAndSend("access.previewChange", params["access.previewChange"]);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND" },
		});
	});

	test("access.forPerson reports the eligibility Sharing read, never one guessed from the page", async () => {
		const s = await start({ overrides: { accessRead: true } });
		const real = s.harness.sharing;
		const pages: unknown[] = [
			// An eligible member with nothing the console may see is still eligible.
			{ subject: PRIYA, subjectEligible: true, items: [], exhausted: true },
			// No eligibility on the page (an ineligible console principal) is never eligible, whatever
			// the page holds.
			{
				subject: PRIYA,
				items: [{ resource: PROJECT, sharingRevision: "1", allowed: { read: true }, reasons: [] }],
				nextCursor: "c",
				exhausted: false,
			},
			{ subject: PRIYA, subjectEligible: false, items: [], exhausted: true },
		];
		await s.restart({
			accessRead: true,
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				forTenant: (context: { readonly tenantId: string; readonly actor: ResourceRef }) =>
					({
						...real.forTenant(context),
						listSubjectAccess: async () => pages.shift(),
					}) as never,
			} as never,
		});
		for (const eligible of [true, false, false]) {
			await s.cloud.signAndSend("access.forPerson", params["access.forPerson"]);
			expect(await s.result()).toMatchObject({ ok: true, result: { eligible } });
		}
	});

	test("a listing without strict pages is unsupported, never a partial answer", async () => {
		const s = await start({ overrides: { accessRead: true } });
		await s.cloud.signAndSend("access.forPerson", params["access.forPerson"]);
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "UNSUPPORTED_COMMAND", details: { code: "CAPABILITY_MISSING" } },
		});
	});

	test("delegation.listGrants lists only the console principal's grants for the asked role", async () => {
		const calls: unknown[] = [];
		const s = await start({
			overrides: {
				accessRead: true,
				delegatedGrants: async (input) => {
					calls.push(input);
					return { ok: true, grants: [] };
				},
			},
		});
		await s.cloud.signAndSend("delegation.listGrants", params["delegation.listGrants"]);
		expect(await s.result()).toMatchObject({ ok: true, result: { grants: [], nextCursor: null } });
		expect(calls).toEqual([
			{ tenantId: TENANT, actor: CONSOLE, request: { role: "issuer", limit: 10 } },
		]);
		await s.cloud.signAndSend("delegation.listGrants", {
			...params["delegation.listGrants"],
			role: "representedSubject",
			includeRevoked: true,
		});
		expect(await s.result()).toMatchObject({ ok: true });
		expect(calls[1]).toEqual({
			tenantId: TENANT,
			actor: CONSOLE,
			request: { role: "representedSubject", includeRevoked: true, limit: 10 },
		});
	});

	test("governance.listRequests is unsupported on an instance without governance", async () => {
		const s = await start({ overrides: { accessRead: true } });
		await s.cloud.signAndSend("governance.listRequests", params["governance.listRequests"]);
		expect(await s.result()).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_COMMAND" } });
	});

	test("tenantRoles.usage counts one tenant's memberships under the tenantRoles check", async () => {
		const asked: ConsoleAdministrationRequest[] = [];
		const s = await start({
			overrides: {
				authorizeAdministration: (request) => {
					asked.push(request);
					return true;
				},
			},
		});
		await s.cloud.signAndSend("tenantRoles.usage", params["tenantRoles.usage"] as never);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				usage: [{ resourceType: "project", label: "editor", memberships: 1, invitations: 0 }],
			},
		});
		expect(asked).toContainEqual({
			operation: "tenantRoles.usage",
			principal: CONSOLE,
			tenantId: TENANT,
		});
	});

	test("policy.preview compares a candidate over the host's sample and publishes nothing", async () => {
		const s = await start({
			overrides: {
				policyPreview: true,
				previewSample: () => [
					{ tenantId: TENANT, subjects: [PRIYA], resourceType: "project", perSubjectLimit: 10 },
				],
			},
		});
		const before = s.harness.sharing.current();
		// A custom role built on the editor template loses availability when the editor narrows.
		expect(
			await s.harness.sharing.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:updater",
				template: "editor",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:update" },
				],
				expectedRevision: "0",
				actor: OWNER,
			}),
		).toMatchObject({ ok: true });
		const count = async (table: string) =>
			Number(
				(await s.harness.executor.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]?.n ?? -1,
			);
		const stored = {
			versions: await count("rolebook_policy_version"),
			audit: await count("rolebook_policy_audit"),
		};
		const narrowed = {
			...document,
			roles: {
				...document.roles,
				project_editor: {
					...document.roles.project_editor,
					rules: [{ effect: "allow", permission: "project:read" }],
				},
			},
		};
		await s.cloud.signAndSend("policy.preview", { document: narrowed } as never);
		const answer = (await s.result()) as { ok: boolean; result?: unknown; error?: unknown };
		expect(answer).toMatchObject({
			ok: true,
			result: {
				peopleLosing: 1,
				changes: [
					{ direction: "lose", permission: "project:update", people: 1, items: 1 },
					{ direction: "lose", permission: "project:read", people: 0, items: 0 },
				],
			},
		});
		expect(s.harness.sharing.current()).toEqual(before);
		// Nothing was stored: no draft version and no policy.version_saved audit event.
		expect(await count("rolebook_policy_version")).toBe(stored.versions);
		expect(await count("rolebook_policy_audit")).toBe(stored.audit);
	});

	test("policy.preview reads only enabled tenants and releases only those still enabled", async () => {
		const read: string[] = [];
		let otherChecks = 0;
		const s = await start({
			overrides: {
				policyPreview: true,
				isTenantEnabled: (tenantId) =>
					tenantId === TENANT || (tenantId === OTHER_TENANT && otherChecks++ < 2),
				previewSample: () =>
					[TENANT, DISABLED_TENANT, OTHER_TENANT].map((tenantId) => ({
						tenantId,
						subjects: [PRIYA],
						resourceType: "project",
						perSubjectLimit: 10,
					})),
			},
		});
		const real = s.harness.sharing;
		const usageAsked: string[] = [];
		await s.restart({
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				current: () => real.current(),
				policies: {
					...real.policies,
					readVersion: (input: never) => real.policies.readVersion(input),
					previewImpact: async (input: { readonly tenantId: string }) => {
						read.push(input.tenantId);
						return {
							ok: true,
							code: "PREVIEWED",
							exhaustive: true,
							changes: [
								{
									subject: PRIYA,
									resource: PROJECT,
									label: "update",
									permission: `project:update`,
									before: { allowed: true, code: "ALLOWED" },
									after: { allowed: false, code: "NOT_GRANTED" },
								},
							],
							summary: { pairsEvaluated: 1 },
						};
					},
					previewCustomRoles: async () => ({
						ok: true,
						code: "PREVIEWED",
						tenants: [DISABLED_TENANT, OTHER_TENANT].map((tenantId) => ({
							tenantId,
							roles: [
								{
									resourceType: "project",
									name: "custom:x",
									activeStatus: "available",
									candidateStatus: "retired",
									permissions: { gained: [], lost: ["project:read"] },
								},
							],
						})),
					}),
				},
				customRoles: {
					...real.customRoles,
					usage: async (input: { readonly tenantId: string }) => {
						usageAsked.push(input.tenantId);
						return {
							ok: true,
							code: "COUNTED",
							tenantId: input.tenantId,
							usage: [
								{ resourceType: "project", label: "custom:x", memberships: 4, invitations: 0 },
							],
						};
					},
				},
			} as never,
		});
		await s.cloud.signAndSend("policy.preview", { document } as never);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				scanned: { memberships: 1, mappedRolePeople: 0, truncated: false },
				peopleLosing: 1,
				changes: [
					{
						direction: "lose",
						permission: "project:update",
						people: 1,
						examples: [{ tenantId: TENANT }],
					},
				],
			},
		});
		// The disabled tenant was never read; the one disabled during the preview was dropped.
		expect(read).toEqual([TENANT, OTHER_TENANT]);
		expect(usageAsked).toEqual([OTHER_TENANT]);
	});

	test("policy.preview pages custom-role changes to a bound and reports the rest as truncated", async () => {
		const s = await start({ overrides: { policyPreview: true, previewSample: () => [] } });
		const real = s.harness.sharing;
		let pages = 0;
		await s.restart({
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				current: () => real.current(),
				policies: {
					...real.policies,
					readVersion: (input: never) => real.policies.readVersion(input),
					previewCustomRoles: async () => {
						pages += 1;
						return { ok: true, code: "PREVIEWED", tenants: [], nextCursor: `page-${pages}` };
					},
				},
			} as never,
		});
		await s.cloud.signAndSend("policy.preview", { document } as never);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { scanned: { truncated: true } },
		});
		expect(pages).toBe(10);
	});

	test("tenantRoles.preview validates a role set for one tenant", async () => {
		const s = await start();
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { peopleGaining: 0, peopleLosing: 0, changes: [] },
		});
		await s.cloud.signAndSend("tenantRoles.preview", {
			tenantId: TENANT,
			roles: [
				{
					label: "custom:auditor",
					resourceType: "project",
					name: "Auditor",
					template: "missing",
					rules: [],
					revision: 1,
					expectedRevision: 0,
					available: true,
				},
			],
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "INVALID_PARAMS", details: { code: "TEMPLATE_UNKNOWN" } },
		});
	});

	test("tenantRoles.preview shows what tenantRoles.set applies", async () => {
		const s = await start({ overrides: { readDetails: true } });
		const real = s.harness.sharing;
		const rules = [{ effect: "allow", permission: "project:read" }] as const;
		let revision = "0";
		for (const name of ["custom:auditor", "custom:local"] as const) {
			const defined = await real.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name,
				template: "editor",
				rules,
				expectedRevision: revision,
				actor: OWNER,
			});
			if (!defined.ok) throw new Error(defined.code);
			revision = defined.revision;
		}
		await s.restart({
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				customRoles: {
					...real.customRoles,
					usage: async (input: {
						readonly roles?: readonly { readonly resourceType: string; readonly label: string }[];
					}) => ({
						ok: true,
						code: "COUNTED",
						tenantId: TENANT,
						usage: (input.roles ?? []).map((role) => ({
							...role,
							memberships: role.label === "custom:auditor" ? 5 : 3,
							invitations: 0,
						})),
					}),
				},
			} as never,
		});
		const role = (label: string, available: boolean) => ({
			label,
			resourceType: "project",
			name: label,
			template: "editor",
			rules: [...rules],
			revision: 1,
			expectedRevision: 0,
			available,
		});
		// custom:auditor is removed. custom:local is not listed, so it stays.
		const roles = [role("custom:auditor", false), role("custom:added", true)];
		await s.cloud.signAndSend("tenantRoles.preview.v2", { tenantId: TENANT, roles });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				version: 2,
				peopleLosing: 0,
				membershipsLosing: 5,
				changes: expect.arrayContaining([
					expect.objectContaining({
						direction: "lose",
						permission: "project:read",
						people: 0,
						memberships: 5,
					}),
				]),
			},
		});
		const applied = await real.customRoles.set?.({
			tenantId: TENANT,
			roles: [
				{ resourceType: "project", name: "custom:local", template: "editor", rules },
				{ resourceType: "project", name: "custom:added", template: "editor", rules },
			],
			expectedRevision: revision,
			actor: OWNER,
		} as never);
		expect(applied).toMatchObject({ ok: true });
		// In place now, the removed role included: previewing the set again changes nothing.
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { peopleGaining: 0, peopleLosing: 0, changes: [] },
		});
	});

	describe("tenantRoles.preview when another instance changed the roles", () => {
		const definition = (name: `custom:${string}`, expectedRevision: string) => ({
			tenantId: TENANT,
			resourceType: "project",
			name,
			template: "editor",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
			expectedRevision,
			actor: OWNER,
		});
		const busy = { ok: false, error: { code: "BUSY", retryable: true } };
		const unchanged = { ok: true, result: { peopleLosing: 0, changes: [] } };

		/** The connector's Sharing and a second one on the same database, neither refreshing in time. */
		async function replicas() {
			const s = await start({ refreshIntervalMs: 60_000 });
			const peer = await openHarness({
				path: s.harness.db.filename,
				refreshIntervalMs: 60_000,
			});
			const preview = async () => {
				await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
				return s.result();
			};
			return { s, peer, preview };
		}

		test("a role it still lists was removed: busy, and the retry succeeds at once", async () => {
			const { s, peer, preview } = await replicas();
			try {
				const defined = await s.harness.sharing.customRoles.define(definition("custom:gone", "0"));
				if (!defined.ok) throw new Error(defined.code);
				// This preview caches the role list in the connector's instance.
				expect(await preview()).toMatchObject(unchanged);
				expect(
					await peer.sharing.customRoles.remove({
						tenantId: TENANT,
						resourceType: "project",
						name: "custom:gone",
						expectedRevision: defined.revision,
						actor: OWNER,
					}),
				).toMatchObject({ ok: true });
				expect(await preview()).toMatchObject(busy);
				expect(await preview()).toMatchObject(unchanged);
			} finally {
				await peer.dispose();
			}
		});

		test("a role it does not list yet was added: busy, and the retry succeeds at once", async () => {
			const { peer, preview } = await replicas();
			try {
				expect(await preview()).toMatchObject(unchanged);
				expect(await peer.sharing.customRoles.define(definition("custom:late", "0"))).toMatchObject(
					{ ok: true },
				);
				expect(await preview()).toMatchObject(busy);
				expect(await preview()).toMatchObject(unchanged);
			} finally {
				await peer.dispose();
			}
		});
	});

	test("tenantRoles.preview is refused as busy with a Sharing that ignores the expected values", async () => {
		const s = await start();
		const real = s.harness.sharing;
		const stale = await real.customRoles.list({ tenantId: TENANT });
		if (!stale.ok) throw new Error(stale.code);
		expect(
			await real.customRoles.define({
				tenantId: TENANT,
				resourceType: "project",
				name: "custom:late",
				template: "editor",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: stale.revision,
				actor: OWNER,
			}),
		).toMatchObject({ ok: true });
		const fresh = await real.customRoles.list({ tenantId: TENANT });
		if (!fresh.ok) throw new Error(fresh.code);
		let listed: typeof fresh = stale;
		const previewSet = real.customRoles.preview;
		if (!previewSet) throw new Error("preview is present");
		let previews = 0;
		await s.restart({
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				customRoles: {
					...real.customRoles,
					list: async () => listed,
					// As a release without `expectedRevision` and `expectedGeneration` answers.
					preview: ({ tenantId, roles }) => {
						previews += 1;
						return previewSet({ tenantId, roles });
					},
				},
			},
		});
		const busy = { ok: false, error: { code: "BUSY", retryable: true } };
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
		expect(await s.result()).toMatchObject(busy);
		listed = { ...fresh, generation: "another" };
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
		expect(await s.result()).toMatchObject(busy);
		listed = fresh;
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
		expect(await s.result()).toMatchObject({ ok: true, result: { peopleLosing: 0, changes: [] } });
		expect(previews).toBe(3);
	});

	test("tenantRoles.preview refuses a role listed twice", async () => {
		const s = await start();
		const role = {
			label: "custom:auditor",
			resourceType: "project",
			name: "Auditor",
			template: "editor",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
			revision: 1,
			expectedRevision: 0,
		};
		await s.cloud.signAndSend("tenantRoles.preview", {
			tenantId: TENANT,
			roles: [
				{ ...role, available: true },
				{ ...role, available: false },
			],
		});
		expect(await s.result()).toMatchObject({
			ok: false,
			error: { code: "POLICY_INVALID", details: { code: "DUPLICATE_ROLE" } },
		});
	});

	test("forward pending invitations, governance pages, grants and role usage", async () => {
		const s = await start({ overrides: { accessRead: true } });
		const real = s.harness.sharing;
		const queries: unknown[] = [];
		let governanceStatus: "OK" | "UNAVAILABLE" = "OK";
		const at = new Date("2030-01-01T00:00:00.000Z");
		const item = {
			requestId: "gov1.r",
			commandKind: "grantRole",
			resource: PROJECT,
			status: "PENDING",
			createdAt: 1,
			expiresAt: 2,
			requester: PRIYA,
			approvalCount: 0,
			threshold: 1,
		};
		const grant = (
			id: string,
			issuer: ResourceRef,
			representedSubject: ResourceRef,
			delegate: ResourceRef = DANA,
		) => ({
			id,
			representedSubject,
			issuer,
			delegate,
			revision: 1,
			expiresAt: 2_000_000_000_000,
			status: "active" as const,
		});
		let grants = [grant("g1", CONSOLE, PRIYA)];
		await s.restart({
			accessRead: true,
			delegatedGrants: async () => ({ ok: true, grants, nextCursor: "next" }),
			sharing: {
				...real,
				inspectionEnabled: real.inspectionEnabled ?? false,
				customRoles: {
					...real.customRoles,
					list: async () => ({ ok: true, revision: "1", generation: "g", roles: [] }),
					preview: async () => ({
						ok: true,
						code: "PREVIEWED",
						tenantId: TENANT,
						revision: "1",
						generation: "g",
						changes: [
							{
								resourceType: "project",
								name: "custom:reader",
								before: "available",
								after: "retired",
								permissions: { gained: [], lost: ["project:read"] },
							},
							{
								resourceType: "project",
								name: "custom:writer",
								before: "absent",
								after: "available",
								permissions: { gained: ["project:update"], lost: [] },
							},
							{
								resourceType: "project",
								name: "custom:same",
								before: "retired",
								after: "absent",
								permissions: { gained: [], lost: [] },
							},
							// Still available, one permission removed: an impact, not an empty report.
							{
								resourceType: "project",
								name: "custom:edited",
								before: "available",
								after: "available",
								permissions: { gained: [], lost: ["project:update"] },
							},
						],
					}),
					usage: async () => ({
						ok: true,
						code: "COUNTED",
						tenantId: TENANT,
						usage: [
							{ resourceType: "project", label: "custom:reader", memberships: 2, invitations: 0 },
							{ resourceType: "project", label: "custom:writer", memberships: 0, invitations: 0 },
							{ resourceType: "project", label: "custom:edited", memberships: 3, invitations: 1 },
						],
					}),
				},
				forTenant: (context: { readonly tenantId: string; readonly actor: ResourceRef }) => {
					const tenant = real.forTenant(context);
					return {
						...tenant,
						describeAccess: async (input: never) => {
							const described = await tenant.describeAccess(input);
							if (!described.ok) return described;
							return {
								...described,
								access: {
									...described.access,
									invitations: [
										{
											id: "inv-1",
											recipient: { type: "subject", subject: DANA },
											role: "viewer",
											expiresAt: at,
											membershipExpiresAt: at,
											createdAt: at,
											createdBy: PRIYA,
										},
									],
								},
							};
						},
						governance: {
							listRequests: async (query: unknown) => {
								queries.push(query);
								return governanceStatus === "OK"
									? { status: "OK", items: [item], nextCursor: "c2", exhausted: false }
									: { status: "UNAVAILABLE" };
							},
						},
					} as never;
				},
			} as never,
		});
		await s.cloud.signAndSend("access.describe", params["access.describe"]);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				access: {
					invitations: [
						{
							id: "inv-1",
							role: "viewer",
							expiresAt: at.toISOString(),
							membershipExpiresAt: at.toISOString(),
						},
					],
				},
			},
		});
		await s.cloud.signAndSend("governance.listRequests", {
			tenantId: TENANT,
			limit: 5,
			cursor: "c1",
			status: ["PENDING"],
			resource: PROJECT,
		});
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { status: "OK", items: [{ requestId: "gov1.r" }], nextCursor: "c2" },
		});
		expect(queries).toEqual([{ limit: 5, cursor: "c1", status: ["PENDING"], resource: PROJECT }]);
		governanceStatus = "UNAVAILABLE";
		await s.cloud.signAndSend("governance.listRequests", params["governance.listRequests"]);
		expect(await s.result()).toMatchObject({ ok: true, result: { status: "UNAVAILABLE" } });
		await s.cloud.signAndSend("delegation.listGrants", params["delegation.listGrants"]);
		expect(await s.result()).toMatchObject({
			ok: true,
			result: { grants: [{ id: "g1", status: "active" }], nextCursor: "next" },
		});
		// A grant outside the asked relationship refuses the whole page: one the console only
		// delegates under, or one it represents when it asked as issuer.
		const delegateOnly = { ...grant("g2", PRIYA, PRIYA), delegate: CONSOLE };
		for (const [role, page] of [
			["issuer", [grant("g1", CONSOLE, PRIYA), delegateOnly]],
			["issuer", [grant("g3", PRIYA, CONSOLE)]],
			["representedSubject", [grant("g1", CONSOLE, PRIYA)]],
			[undefined, [delegateOnly]],
		] as const) {
			grants = [...page];
			await s.cloud.signAndSend("delegation.listGrants", {
				tenantId: TENANT,
				limit: 10,
				...(role === undefined ? {} : { role }),
			});
			expect(await s.result()).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
		}
		for (const [role, page] of [
			["representedSubject", [grant("g3", PRIYA, CONSOLE)]],
			[undefined, [grant("g1", CONSOLE, PRIYA), grant("g3", PRIYA, CONSOLE)]],
		] as const) {
			grants = [...page];
			await s.cloud.signAndSend("delegation.listGrants", {
				tenantId: TENANT,
				limit: 10,
				...(role === undefined ? {} : { role }),
			});
			expect(await s.result()).toMatchObject({ ok: true });
		}
		await s.cloud.signAndSend("tenantRoles.preview", { tenantId: TENANT, roles: [] });
		expect(await s.result()).toMatchObject({
			ok: true,
			result: {
				peopleLosing: 0,
				peopleGaining: 0,
				scanned: { memberships: 5, mappedRolePeople: 5, truncated: true },
				changes: [
					{ direction: "lose", permission: "project:read", people: 0, items: 0 },
					{ direction: "gain", permission: "project:update", people: 0, items: 0 },
					{ direction: "lose", permission: "project:update", people: 0, items: 0 },
				],
			},
		});
	});
});
