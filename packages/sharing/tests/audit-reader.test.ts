import { describe, expect, test } from "bun:test";
import {
	accessChangeDeliveryId,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
} from "../src/index.js";
import {
	type AuditReadRequest,
	type AuditRowScan,
	getStaticTransactionRuntime,
	getVersionedTransactionRuntime,
	registerSharingAuditReader,
	SharingAuditReadError,
	sharingAuditReader,
	type StoredAuditRow,
} from "../src/internal/transaction-runtime.js";
import { contractPolicy, createPolicyLab, invitationKey } from "./policy-harness.js";

// The behavior every reader shares is specified by the contract in
// packages/sharing-testkit/runner/audit-reader.ts. These tests cover what a well-behaved row source
// cannot show: the registry, the request a source receives, and a source that breaks its contract.

const instant = "2026-01-02T03:04:05.123456Z";

function row(values: Partial<StoredAuditRow> = {}): StoredAuditRow {
	return {
		tenantId: "tenant_a",
		resourceId: "project_1",
		eventId: "event_1",
		occurredAt: instant,
		actorType: "user",
		actorId: "owner",
		action: "resource.deleted",
		subjectType: null,
		subjectId: null,
		invitationId: null,
		fromTenantId: null,
		toTenantId: null,
		...values,
	};
}

const request: AuditReadRequest = {
	tenantId: "tenant_a",
	resourceType: "project",
	range: { from: "2026-01-01T00:00:00Z", to: "2026-02-01T00:00:00Z" },
	order: "asc",
	limit: 2,
	scanLimit: 3,
};

function lab(rows: readonly StoredAuditRow[] = []) {
	const adapter = {};
	const seen: AuditRowScan[] = [];
	registerSharingAuditReader(adapter, {
		resourceType: "project",
		async scan(input) {
			seen.push(input);
			return rows;
		},
	});
	const reader = sharingAuditReader(adapter);
	if (!reader) throw new Error("No reader");
	const read = (values: Partial<AuditReadRequest> = {}) => reader.read({ ...request, ...values });
	const code = async (values: Partial<AuditReadRequest> = {}) => {
		const error = await read(values).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		return error instanceof SharingAuditReadError ? error.code : error;
	};
	return { adapter, reader, seen, read, code };
}

describe("registration", () => {
	test("a reader belongs to exactly the adapter object it was registered for, once", () => {
		const { adapter, reader } = lab();
		expect(reader.resourceType).toBe("project");
		expect(Object.isFrozen(reader)).toBe(true);
		for (const other of [{ ...adapter }, Object.create(adapter), reader, null, undefined, "x"])
			expect(sharingAuditReader(other)).toBeUndefined();
		expect(() =>
			registerSharingAuditReader(adapter, { resourceType: "project", scan: async () => [] }),
		).toThrow(TypeError);
	});

	test("the memory adapter has none", () => {
		expect(sharingAuditReader(createMemorySharingAdapter())).toBeUndefined();
	});

	test("a caller finds it through a fixed or a versioned Sharing instance", async () => {
		const source = { resourceType: "project", scan: async () => [] };
		const versioned = await createPolicyLab();
		registerSharingAuditReader(versioned.adapter, source);
		const { definitionResources } = getVersionedTransactionRuntime(versioned.sharing);
		expect(sharingAuditReader(definitionResources.project?.adapter)).toBeDefined();

		const adapter = createMemorySharingAdapter();
		registerSharingAuditReader(adapter, source);
		const fixed = createSharing({
			definition: defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter,
					},
				},
			}),
			identity: {
				resolvePrincipal: async () => undefined as never,
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
		const resources = getStaticTransactionRuntime(fixed)?.access.resources;
		expect(sharingAuditReader(resources?.project?.adapter)).toBe(sharingAuditReader(adapter));
		expect(sharingAuditReader(adapter)).toBeDefined();
	});
});

describe("the request a source receives", () => {
	test("is checked, frozen and exact to the microsecond in UTC", async () => {
		const { seen, read } = lab();
		const after = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		await read({
			range: { from: "2026-01-01T01:30:00.1234560+01:30", to: "2026-01-31T19:00:00.9999991-05:00" },
			resourceId: "project_1",
			after,
		});
		expect(seen).toEqual([
			{
				tenantId: "tenant_a",
				from: "2026-01-01T00:00:00.123456Z",
				// Finer digits round up, which selects the same stored microseconds.
				to: "2026-02-01T00:00:01.000000Z",
				order: "asc",
				resourceId: "project_1",
				after,
				limit: 2,
				scanLimit: 3,
			},
		]);
		expect(Object.isFrozen(seen[0])).toBe(true);
	});

	test("never reaches the source when it is not valid", async () => {
		const { seen, reader, code } = lab();
		const position = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		const bound = (from: string) => ({ range: { ...request.range, from } });
		const invalid: readonly Record<string, unknown>[] = [
			{ tenantId: "" },
			{ tenantId: "\ud800" },
			{ tenantId: "t".repeat(129) },
			{ tenantId: 1 },
			{ resourceType: "Project" },
			{ resourceId: "" },
			{ resourceId: null },
			{ order: "newest" },
			{ limit: 0 },
			{ limit: 1.5 },
			{ limit: "2" },
			{ scanLimit: 0 },
			{ scanLimit: Number.POSITIVE_INFINITY },
			{ range: undefined },
			{ after: null },
			{ after: { ...position, occurredAt: "2026-01-02T03:04:05.123Z" } },
			{ after: { ...position, occurredAt: "2026-02-30T03:04:05.123456Z" } },
			{ after: { ...position, resourceId: "r".repeat(129) } },
			{ after: { ...position, eventId: "e".repeat(257) } },
			{ after: { ...position, eventId: "\udc00" } },
			bound("2026-01-01"),
			bound("2026-01-01T00:00:00"),
			bound("2026-01-01T00:00Z"),
			bound("2026-01-01T24:00:00Z"),
			bound("2026-01-01T00:00:60Z"),
			bound("2026-02-29T00:00:00Z"),
			bound("2026-01-01T00:00:00+24:00"),
			bound("2026-01-01T00:00:00+01:60"),
			bound("2026-01-01T00:00:00.Z"),
			bound("2026-01-01T00:00:00Z\n"),
			// Real instants, but outside the years a position can name.
			bound("0001-01-01T00:00:00+00:01"),
			bound("9999-12-31T23:59:59.9999999Z"),
		];
		for (const values of invalid)
			expect([values, await code(values as Partial<AuditReadRequest>)]).toEqual([
				values,
				"INVALID_REQUEST",
			]);
		for (const input of [undefined, null, [], "request"])
			await expect(reader.read(input as never)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
		expect(seen).toEqual([]);
	});
});

describe("a source that breaks its contract fails the page", () => {
	const cases: Readonly<Record<string, readonly StoredAuditRow[]>> = {
		"another tenant's row": [row({ tenantId: "Tenant_a" })],
		"a row before the range": [row({ occurredAt: "2025-12-31T23:59:59.999999Z" })],
		"a row at the end of the range": [row({ occurredAt: "2026-02-01T00:00:00.000000Z" })],
		"the same row twice": [row(), row()],
		"rows against the order": [row({ eventId: "event_2" }), row()],
		"more rows than the cap and one": [1, 2, 3, 4, 5].map((n) => row({ eventId: `event_${n}` })),
	};
	for (const [name, rows] of Object.entries(cases))
		test(name, async () => expect(await lab(rows).code()).toBe("READER_CONTRACT"));

	test("the row it was told to continue from", async () => {
		const after = { occurredAt: instant, resourceId: "project_1", eventId: "event_1" };
		expect(await lab([row()]).code({ after })).toBe("READER_CONTRACT");
	});

	test("its own error passes unchanged", async () => {
		const adapter = {};
		const failure = new Error("connection lost");
		registerSharingAuditReader(adapter, {
			resourceType: "project",
			scan: () => Promise.reject(failure),
		});
		await expect(sharingAuditReader(adapter)?.read(request)).rejects.toBe(failure);
	});
});

describe("a page", () => {
	test("drops a column the projection does not name, and freezes what it releases", async () => {
		const extra = { ...row(), idempotencyKey: "secret", source: "secret" };
		const { rows } = await lab([extra]).read();
		expect(rows).toEqual([
			{
				position: { occurredAt: instant, resourceId: "project_1", eventId: "event_1" },
				event: {
					id: await accessChangeDeliveryId({
						resourceType: "project",
						tenantId: "tenant_a",
						resourceId: "project_1",
						auditEventId: "event_1",
					}),
					tenantId: "tenant_a",
					resourceType: "project",
					resourceId: "project_1",
					actor: { type: "user", id: "owner" },
					action: "resource.deleted",
					occurredAt: instant,
				},
				otherTenantIds: [],
			},
		]);
		expect(Object.isFrozen(rows)).toBe(true);
		expect(Object.isFrozen(rows[0]?.event)).toBe(true);
	});

	test("refuses instants and IDs a position cannot hold", async () => {
		for (const values of [
			{ occurredAt: null },
			{ occurredAt: new Date(instant) },
			{ occurredAt: "2026-01-02T03:04:05.123Z" },
			{ occurredAt: "infinity" },
			{ resourceId: "\ud83d" },
			{ eventId: null },
			{ actorType: 1 },
		])
			expect(await lab([row(values)]).code()).toBe("INVALID_AUDIT_ROW");
	});

	test("skips another resource's unusable keys, unless nothing else would move it on", async () => {
		const long = (n: number) => row({ resourceId: `${"r".repeat(129)}${n}` });
		const wanted = row({ resourceId: "wanted", occurredAt: "2026-01-03T00:00:00.000000Z" });
		const page = await lab([long(1), long(2), wanted]).read({ resourceId: "wanted" });
		expect(page).toMatchObject({ exhausted: true, next: null });
		expect(page.rows).toHaveLength(1);
		const stuck = lab([long(1), long(2), long(3), long(4)]);
		expect(await stuck.code({ resourceId: "wanted" })).toBe("INVALID_AUDIT_ROW");
	});

	test("names the last skipped row when the cap ends a filtered page", async () => {
		const others = [1, 2, 3, 4].map((n) => row({ eventId: `event_${n}` }));
		expect(await lab(others).read({ resourceId: "wanted" })).toEqual({
			rows: [],
			next: { occurredAt: instant, resourceId: "project_1", eventId: "event_3" },
			exhausted: false,
		});
	});
});
