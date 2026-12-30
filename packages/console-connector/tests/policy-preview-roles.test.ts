/** How `policy.preview` groups changed custom roles by tenant and counts their memberships. */
import { describe, expect, test } from "bun:test";
import { policyPreviewCommand } from "../src/admin-reads.js";
import type { ResolvedOptions } from "../src/options.js";
import { PRIYA, PROJECT } from "./fixture.js";

interface PreviewedRole {
	readonly resourceType: string;
	readonly name: string;
	readonly permissions: { readonly gained: readonly string[]; readonly lost: readonly string[] };
}
interface PreviewedTenant {
	readonly tenantId: string;
	readonly roles: readonly PreviewedRole[];
}
interface UsageRequest {
	readonly tenantId: string;
	readonly roles: readonly { readonly resourceType: string; readonly label: string }[];
}

function counted(request: UsageRequest, memberships: (label: string) => number) {
	return {
		ok: true,
		code: "COUNTED",
		tenantId: request.tenantId,
		usage: request.roles.map((asked) => ({
			...asked,
			memberships: memberships(asked.label),
			invitations: 0,
		})),
	};
}

const role = (
	name: string,
	gained: readonly string[],
	lost: readonly string[] = [],
	resourceType = "project",
): PreviewedRole => ({ resourceType, name, permissions: { gained, lost } });

/** Runs one preview over `pages`, recording every host and Sharing call that names a tenant. */
function previewOf(
	pages: readonly (readonly PreviewedTenant[])[],
	settings: {
		readonly memberships?: (tenantId: string, label: string) => number;
		readonly usage?: (request: UsageRequest) => unknown;
		readonly isTenantEnabled?: (tenantId: string) => boolean;
		/** Tenants sampled by the host, each losing one permission for one person. */
		readonly sampled?: readonly string[];
	} = {},
) {
	const calls: string[] = [];
	const requests: UsageRequest[] = [];
	const cursors: (string | undefined)[] = [];
	const options = {
		commandTimeoutMs: 5_000,
		isTenantEnabled: (tenantId: string) => {
			calls.push(`enabled ${tenantId}`);
			return settings.isTenantEnabled?.(tenantId) ?? true;
		},
		previewSample: () =>
			(settings.sampled ?? []).map((tenantId) => ({
				tenantId,
				subjects: [PRIYA],
				resourceType: "project",
				perSubjectLimit: 10,
			})),
		sharing: {
			current: () => ({ digest: "active" }),
			policies: {
				readVersion: async () => ({ ok: true, policy: { resources: {} } }),
				previewImpact: async () => ({
					ok: true,
					exhaustive: true,
					summary: { pairsEvaluated: 1 },
					changes: [
						{
							subject: PRIYA,
							resource: PROJECT,
							permission: "project:sampled",
							before: { allowed: true },
							after: { allowed: false },
						},
					],
				}),
				previewCustomRoles: async (request: { readonly cursor?: string }) => {
					cursors.push(request.cursor);
					const page = cursors.length;
					return {
						ok: true,
						tenants: pages[page - 1] ?? [],
						...(page < pages.length ? { nextCursor: `page-${page}` } : {}),
					};
				},
			},
			customRoles: {
				usage: async (request: UsageRequest) => {
					calls.push(`usage ${request.tenantId}`);
					requests.push(request);
					if (settings.usage) return settings.usage(request);
					return counted(request, (label) => settings.memberships?.(request.tenantId, label) ?? 1);
				},
			},
		},
	} as unknown as ResolvedOptions;
	const report = policyPreviewCommand(
		options,
		{
			document: { format: "rolebook.roles/1", roles: {} },
		},
		true,
	);
	return { report, calls, requests, cursors };
}

/**
 * Counts how many changed roles are visited by iterating an array of them, whichever way: each
 * walk counts the array's length.
 */
async function roleVisits(work: () => Promise<unknown>): Promise<number> {
	let visits = 0;
	const prototype = Array.prototype as unknown as Record<PropertyKey, unknown>;
	const names = ["filter", "map", "forEach", Symbol.iterator] as const;
	const originals = names.map((name) => [name, prototype[name]] as const);
	const replace = (name: PropertyKey, value: unknown) =>
		Object.defineProperty(prototype, name, {
			value,
			configurable: true,
			enumerable: false,
			writable: true,
		});
	for (const [name, original] of originals)
		replace(name, function (this: unknown[], ...args: unknown[]) {
			const first = this[0];
			if (typeof first === "object" && first !== null && "gained" in first && "tenantId" in first)
				visits += this.length;
			return Reflect.apply(original as (...args: unknown[]) => unknown, this, args);
		});
	try {
		await work();
	} finally {
		for (const [name, original] of originals) replace(name, original);
	}
	return visits;
}

describe("policy.preview custom-role changes", () => {
	test("1,000 tenants with ten changed roles each are grouped without rescanning every role", async () => {
		const tenantIds = Array.from({ length: 1_000 }, (_, index) => `tenant-${index}`);
		const labels = Array.from({ length: 10 }, (_, index) => `custom:r${index}`);
		const pages = Array.from({ length: 10 }, (_, page) =>
			tenantIds.slice(page * 100, (page + 1) * 100).map((tenantId) => ({
				tenantId,
				roles: labels.map((label, index) => role(label, [`project:p${index}`])),
			})),
		);
		const preview: { current?: ReturnType<typeof previewOf> } = {};
		const visits = await roleVisits(async () => {
			preview.current = previewOf(pages, {
				memberships: (_tenantId, label) => Number(label.slice("custom:r".length)) + 1,
			});
			await preview.current.report;
		});
		const { report, requests } = preview.current as ReturnType<typeof previewOf>;
		expect(requests).toEqual(
			tenantIds.map((tenantId) => ({
				tenantId,
				roles: labels.map((label) => ({ resourceType: "project", label })),
			})),
		);
		// Role r{i} has i + 1 memberships in each tenant: 55 a tenant.
		expect(await report).toEqual({
			version: 2,
			scanned: { sampledPairs: 0, roleMemberships: 55_000, truncated: false },
			peopleGaining: 0,
			peopleLosing: 0,
			membershipsGaining: 55_000,
			membershipsLosing: 0,
			changes: labels.map((_, index) => ({
				direction: "gain",
				permission: `project:p${index}`,
				people: 0,
				memberships: (index + 1) * 1_000,
				items: 0,
				examples: [],
			})),
			people: [],
		});
		// A few walks over the 10,000 roles, where one walk for each tenant makes 10,000,000 visits.
		expect(visits).toBeGreaterThanOrEqual(10_000);
		expect(visits).toBeLessThanOrEqual(50_000);
	});

	test("a tenant repeated across pages is looked up once, with its roles in listed order", async () => {
		const { report, calls, requests, cursors } = previewOf(
			[
				[
					{ tenantId: "b", roles: [role("custom:one", ["project:read"])] },
					{ tenantId: "unchanged", roles: [role("custom:same", [])] },
					{ tenantId: "a", roles: [role("custom:one", [], ["project:update"])] },
				],
				[
					{ tenantId: "empty", roles: [] },
					{
						tenantId: "b",
						roles: [
							role("custom:same", []),
							role("custom:two", ["project:share"], ["project:read"]),
							role("custom:one", ["folder:read"], [], "folder"),
						],
					},
				],
			],
			{
				sampled: ["sampled"],
				memberships: (tenantId, label) =>
					(tenantId === "a" ? 100 : 1) * (label === "custom:one" ? 2 : 3),
			},
		);
		expect(await report).toEqual({
			version: 2,
			scanned: { sampledPairs: 1, roleMemberships: 207, truncated: false },
			peopleGaining: 0,
			peopleLosing: 1,
			membershipsGaining: 7,
			membershipsLosing: 203,
			changes: [
				{
					direction: "lose",
					permission: "project:sampled",
					people: 1,
					memberships: 0,
					items: 1,
					examples: [
						{
							tenantId: "sampled",
							person: PRIYA,
							item: { resource: PROJECT, name: PROJECT.id, path: [] },
						},
					],
				},
				{
					direction: "gain",
					permission: "project:read",
					people: 0,
					memberships: 2,
					items: 0,
					examples: [],
				},
				{
					direction: "lose",
					permission: "project:update",
					people: 0,
					memberships: 200,
					items: 0,
					examples: [],
				},
				{
					direction: "gain",
					permission: "project:share",
					people: 0,
					memberships: 3,
					items: 0,
					examples: [],
				},
				{
					direction: "lose",
					permission: "project:read",
					people: 0,
					memberships: 3,
					items: 0,
					examples: [],
				},
				{
					direction: "gain",
					permission: "folder:read",
					people: 0,
					memberships: 2,
					items: 0,
					examples: [],
				},
			],
			people: [],
		});
		expect(requests).toEqual([
			{
				tenantId: "b",
				roles: [
					{ resourceType: "project", label: "custom:one" },
					{ resourceType: "project", label: "custom:two" },
					{ resourceType: "folder", label: "custom:one" },
				],
			},
			{ tenantId: "a", roles: [{ resourceType: "project", label: "custom:one" }] },
		]);
		expect(cursors).toEqual([undefined, "page-1"]);
		expect(calls).toEqual([
			"enabled sampled",
			"enabled b",
			"enabled unchanged",
			"enabled a",
			"enabled empty",
			"enabled b",
			"usage b",
			"usage a",
			// Asked once more before release, for each tenant the report would name.
			"enabled sampled",
			"enabled b",
			"enabled a",
		]);
	});

	test("roles that change nothing look up no memberships", async () => {
		const { report, requests } = previewOf([
			[{ tenantId: "a", roles: [role("custom:one", []), role("custom:two", [])] }],
		]);
		expect(await report).toEqual({
			version: 2,
			scanned: { sampledPairs: 0, roleMemberships: 0, truncated: false },
			peopleGaining: 0,
			peopleLosing: 0,
			membershipsGaining: 0,
			membershipsLosing: 0,
			changes: [],
			people: [],
		});
		expect(requests).toEqual([]);
	});

	test("a tenant disabled while the preview runs is left out of the report", async () => {
		const disabled = new Set(["never"]);
		const { report, requests } = previewOf(
			[
				["never", "stays", "leaves"].map((tenantId) => ({
					tenantId,
					roles: [role("custom:one", ["project:read"])],
				})),
			],
			{
				isTenantEnabled: (tenantId) => !disabled.has(tenantId),
				usage: (request) => {
					if (request.tenantId === "leaves") disabled.add("leaves");
					return counted(request, () => 4);
				},
			},
		);
		expect(await report).toEqual({
			version: 2,
			scanned: { sampledPairs: 0, roleMemberships: 4, truncated: false },
			peopleGaining: 0,
			peopleLosing: 0,
			membershipsGaining: 4,
			membershipsLosing: 0,
			changes: [
				{
					direction: "gain",
					permission: "project:read",
					people: 0,
					memberships: 4,
					items: 0,
					examples: [],
				},
			],
			people: [],
		});
		expect(requests.map((request) => request.tenantId)).toEqual(["stays", "leaves"]);
	});

	test("usage must count each requested role exactly once for the requested tenant", async () => {
		const row = { resourceType: "project", label: "custom:one", memberships: 1, invitations: 0 };
		for (const result of [
			{ tenantId: "b", usage: [row] },
			{ tenantId: "a", usage: [row, row] },
			{ tenantId: "a", usage: [{ ...row, label: "custom:other" }] },
			{ tenantId: "a", usage: [{ ...row, memberships: -1 }] },
			{ tenantId: "a", usage: [{ ...row, memberships: 1.5 }] },
		]) {
			const { report } = previewOf(
				[[{ tenantId: "a", roles: [role("custom:one", ["project:read"])] }]],
				{ usage: () => ({ ok: true, code: "COUNTED", ...result }) },
			);
			await expect(report).rejects.toMatchObject({ code: "INTERNAL" });
		}
	});

	test("a failed membership lookup fails the preview and starts no further one", async () => {
		const pages = [
			["a", "b", "c"].map((tenantId) => ({
				tenantId,
				roles: [role("custom:one", ["project:read"])],
			})),
		];
		const answers = (failure: () => unknown) => (request: UsageRequest) =>
			request.tenantId === "b" ? failure() : counted(request, () => 0);
		const refused = previewOf(pages, {
			usage: answers(() => ({ ok: false, code: "ROLE_UNKNOWN" })),
		});
		await expect(refused.report).rejects.toMatchObject({
			code: "INVALID_PARAMS",
			details: { code: "ROLE_UNKNOWN" },
		});
		const thrown = previewOf(pages, {
			usage: answers(() => {
				throw new Error("store unreachable");
			}),
		});
		await expect(thrown.report).rejects.toThrow("store unreachable");
		for (const { calls } of [refused, thrown])
			expect(calls).toEqual(["enabled a", "enabled b", "enabled c", "usage a", "usage b"]);
	});

	test("pages after the tenth are not read, and the report says it is truncated", async () => {
		const { report, requests, cursors } = previewOf(
			Array.from({ length: 11 }, (_, page) => [
				{ tenantId: page % 2 ? "odd" : "even", roles: [role(`custom:r${page}`, ["project:read"])] },
			]),
		);
		expect(await report).toEqual({
			version: 2,
			scanned: { sampledPairs: 0, roleMemberships: 10, truncated: true },
			peopleGaining: 0,
			peopleLosing: 0,
			membershipsGaining: 10,
			membershipsLosing: 0,
			changes: [
				{
					direction: "gain",
					permission: "project:read",
					people: 0,
					memberships: 10,
					items: 0,
					examples: [],
				},
			],
			people: [],
		});
		expect(cursors).toHaveLength(10);
		const asked = (pages: readonly number[]) =>
			pages.map((page) => ({ resourceType: "project", label: `custom:r${page}` }));
		expect(requests).toEqual([
			{ tenantId: "even", roles: asked([0, 2, 4, 6, 8]) },
			{ tenantId: "odd", roles: asked([1, 3, 5, 7, 9]) },
		]);
	});
});
