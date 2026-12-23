import { describe, expect, test } from "bun:test";
import {
	ACCESS_CHANGE_ACTIONS,
	createMemorySharingAdapter,
	type SharingAuditEvent,
} from "@rolebook/sharing";
import {
	type AuditRowScan,
	sharingAuditReader,
	type StoredAuditRow,
} from "@rolebook/sharing/internal/transaction-runtime";
import { checkAuditReaderBranches } from "../runner/audit-reader-branches.js";
import {
	compareStoredKeys,
	type MemoryAuditScan,
	memoryAuditReaderFactory,
	memoryAuditScan,
	registerMemoryAuditReader,
} from "../runner/audit-reader-memory.js";
import {
	type AuditContractRow,
	type AuditReaderFactory,
	auditContractRow,
	auditReaderContract,
} from "../runner/audit-reader.js";
import { sharingAdapterContractSubjects, sharingAdapterContractTenants } from "../src/index.js";
import { referenceFactory } from "./reference-fixture.js";

const { owner, viewer, invitee } = sharingAdapterContractSubjects;
const tenantId = sharingAdapterContractTenants.primary;

for (const precision of ["microsecond", "millisecond"] as const)
	describe(`the memory reader keeps the contract, to the ${precision}`, () => {
		const contracts = auditReaderContract(memoryAuditReaderFactory(undefined, precision));
		for (const contract of contracts) test(contract.name, contract.run);
		test("(all 21 cases)", () => expect(contracts).toHaveLength(21));
	});

test("an instant no position can hold fails its own resource's page, and no other", async () => {
	// Neither PostgreSQL nor SQLite selects such an instant by range, so the contract has no case.
	const at = "2026-01-02T03:04:05";
	const row = auditContractRow({ occurredAt: `${at}.123456Z`, resourceId: "project_a" });
	const bad = auditContractRow({ occurredAt: `${at}.1Z`, resourceId: "project_b" });
	const reader = registerMemoryAuditReader({}, () => [bad, row]);
	for (const order of ["asc", "desc"] as const) {
		const request = {
			tenantId: row.tenantId,
			resourceType: "project",
			range: { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" },
			order,
			limit: 10,
		};
		const page = await reader.read({ ...request, resourceId: "project_a" });
		expect(page).toMatchObject({ rows: [{ event: { resourceId: "project_a" } }], exhausted: true });
		for (const input of [request, { ...request, resourceId: "project_b" }])
			await expect(reader.read(input)).rejects.toMatchObject({ code: "INVALID_AUDIT_ROW" });
	}
});

/**
 * The branch check compares two readers over rows and requests of its own, so what it stops storing or
 * asking for goes unnoticed there. Everything expected here is written out, not taken from it.
 */
test.each([
	["microsecond", ["123000", "123001", "123002", "123999", "124000"]],
	["millisecond", ["122000", "123000", "124000", "125000", "126000"]],
] as const)(
	"the branch check covers every action in every branch, to the %s",
	async (precision, fractions) => {
		const at = fractions.map((fraction) => `2026-01-02T03:04:05.${fraction}Z`);
		const stored: AuditContractRow[] = [];
		const branches: Record<string, Record<"actions" | "foreign" | "resources", Set<string>>> = {};
		const pages = await checkAuditReaderBranches({
			precision,
			async create() {
				const fixture = await memoryAuditReaderFactory(undefined, precision).create();
				return {
					insert(rows) {
						stored.push(...rows);
						return fixture.insert(rows);
					},
					reader: {
						...fixture.reader,
						async read(request) {
							expect(request.range).toEqual({ from: at[1] as string, to: at[4] as string });
							const page = await fixture.reader.read(request);
							const branch = [
								request.order,
								request.resourceId === undefined ? "all resources" : "one resource",
								request.after ? "continuation" : "first page",
							].join(", ");
							const seen = branches[branch] ?? {
								actions: new Set(),
								foreign: new Set(),
								resources: new Set(),
							};
							branches[branch] = seen;
							for (const { event, otherTenantIds } of page.rows) {
								seen.actions.add(event.action);
								seen.resources.add(event.resourceId);
								if (otherTenantIds.length > 0) seen.foreign.add(event.action);
							}
							return page;
						},
					},
				};
			},
		});
		expect(pages).toBeGreaterThan(100);
		const resources = [...new Set(stored.map((row) => row.resourceId))].sort();
		expect(resources).toHaveLength(6);
		expect(Object.keys(branches).sort()).toEqual([
			"asc, all resources, continuation",
			"asc, all resources, first page",
			"asc, one resource, continuation",
			"asc, one resource, first page",
			"desc, all resources, continuation",
			"desc, all resources, first page",
			"desc, one resource, continuation",
			"desc, one resource, first page",
		]);
		for (const seen of Object.values(branches)) {
			expect([...seen.actions].sort()).toEqual([
				"invitation.consumed",
				"invitation.issued",
				"invitation.revoked",
				"member.granted",
				"member.left",
				"member.revoked",
				"member.role_changed",
				"ownership.transferred",
				"resource.deleted",
				"resource.initialized",
				"resource.moved",
			]);
			expect([...seen.foreign].sort()).toEqual(["member.role_changed", "resource.moved"]);
			expect([...seen.resources].sort()).toEqual(resources);
		}
		// Each resource of each tenant has rows at all of these instants, the outer two out of range.
		for (const tenant of new Set(stored.map((row) => row.tenantId)))
			for (const resource of resources)
				expect(
					[
						...new Set(
							stored
								.filter((row) => row.tenantId === tenant && row.resourceId === resource)
								.map((row) => row.occurredAt),
						),
					].sort(),
				).toEqual(at);
	},
);

/** Readers with one fault each, and a case that has to catch it. */
describe("the contract rejects a reader that", () => {
	const good = memoryAuditScan;
	const directed = (order: "asc" | "desc") => (order === "asc" ? 1 : -1);
	const everything = { from: "0001-01-01T00:00:00.000000Z", to: "9999-12-31T23:59:59.999999Z" };
	const uncapped = { limit: 10_000 };
	/** The tenant's stream, as if there were no resource filter. */
	const skipping: MemoryAuditScan = (stored, { resourceId: _, ...request }) =>
		good(stored, request);
	/** Selects the rows whose resource ID `matches` the wanted one. */
	const filtered =
		(matches: (stored: string, wanted: string) => boolean): MemoryAuditScan =>
		(stored, { resourceId, ...request }) =>
			good(
				stored.filter((row) => resourceId === undefined || matches(row.resourceId, resourceId)),
				request,
			);
	/** Reads every tenant whose ID `matches`, in one stream. */
	const tenantsWhere =
		(matches: (tenant: string) => boolean): MemoryAuditScan =>
		(stored, request) =>
			[...new Set(stored.map((row) => row.tenantId))]
				.filter(matches)
				.flatMap((tenant) => good(stored, { ...request, tenantId: tenant }))
				.map((row) => row as AuditContractRow)
				.sort((a, b) => compareStoredKeys(a, b) * directed(request.order))
				.slice(0, request.limit + 1);
	/** Continues from the position's instant without its microseconds. */
	const resumingCoarsely: MemoryAuditScan = (stored, { after, ...request }) =>
		good(stored, {
			...request,
			...(after && { after: { ...after, occurredAt: cutToMilliseconds(after.occurredAt) } }),
		});
	const swapped = (row: StoredAuditRow): StoredAuditRow => ({
		...row,
		fromTenantId: row.toTenantId,
		toTenantId: row.fromTenantId,
	});
	/** Leaves out the rows that `omits` names, when the request is one that `when` names. */
	const omitting =
		(
			when: (request: AuditRowScan) => boolean,
			omits: (row: AuditContractRow) => boolean,
		): MemoryAuditScan =>
		(stored, request) =>
			good(when(request) ? stored.filter((row) => !omits(row)) : stored, request);
	/** Answers with other columns than the stored ones, for the requests and rows `when` names. */
	const changing =
		(
			when: (request: AuditRowScan, row: StoredAuditRow) => boolean,
			columns: (row: StoredAuditRow) => Partial<StoredAuditRow>,
		): MemoryAuditScan =>
		(stored, request) =>
			good(stored, request).map((row) => (when(request, row) ? { ...row, ...columns(row) } : row));
	const cutToMilliseconds = (instant: string) => `${instant.slice(0, 23)}000Z`;
	const faults: Readonly<
		Record<string, readonly [string, MemoryAuditScan, AuditReaderFactory["precision"]?]>
	> = {
		"cuts at the limit before it sorts ties": [
			"applies the limit to the fully sorted stream, whatever the page size",
			(stored, request) => {
				const byTime = (a: AuditContractRow, b: AuditContractRow) =>
					a.occurredAt.localeCompare(b.occurredAt) * directed(request.order);
				const cut = stored.toSorted(byTime).slice(0, request.limit + 1);
				return good(cut, request);
			},
		],
		"sorts IDs by UTF-16 units": [
			"orders by time, then resource ID, then event ID, by UTF-8 bytes, both ways",
			(stored, request) =>
				good(stored, request)
					.map((row) => row as AuditContractRow)
					.toSorted((a, b) => {
						const [left, right] = [a, b].map(
							(row) => row.occurredAt + row.resourceId + row.eventId,
						);
						return ((left as string) < (right as string) ? -1 : 1) * directed(request.order);
					}),
		],
		"sorts only by time": [
			"orders by time, then resource ID, then event ID, by UTF-8 bytes, both ways",
			(stored, request) =>
				stored.toSorted(
					(a, b) => a.occurredAt.localeCompare(b.occurredAt) * directed(request.order),
				),
		],
		"ignores the order": [
			"orders by time, then resource ID, then event ID, by UTF-8 bytes, both ways",
			(stored, request) => good(stored, { ...request, order: "asc" }),
		],
		"repeats the row it continues from": [
			"resumes strictly after every position, inside ties too",
			(stored, request) => [
				...stored.filter(
					(row) => request.after !== undefined && compareStoredKeys(row, request.after) === 0,
				),
				...good(stored, request).slice(0, request.limit),
			],
		],
		"resumes by time alone": [
			"resumes strictly after every position, inside ties too",
			(stored, request) =>
				good(stored, request).filter(
					(row) => !request.after || row.occurredAt !== request.after.occurredAt,
				),
		],
		"gives no sign of the rows past the limit": [
			"applies the limit to the fully sorted stream, whatever the page size",
			(stored, request) => good(stored, request).slice(0, request.limit),
		],
		"reads past the limit and one": [
			"applies the limit to the fully sorted stream, whatever the page size",
			(stored, request) => good(stored, { ...request, ...uncapped }),
		],
		"shows one more row where the stream ends": [
			"applies the limit to the fully sorted stream, whatever the page size",
			(stored, request) => {
				const rows = good(stored, request);
				return rows.length === request.limit ? [...rows, ...rows.slice(-1)] : rows;
			},
		],
		"ignores the range": [
			"includes the start of the range, excludes its end, and compares every digit",
			(stored, request) => good(stored, { ...request, ...everything }),
		],
		"leaves out the start of the range": [
			"includes the start of the range, excludes its end, and compares every digit",
			(stored, request) => good(stored, request).filter((row) => row.occurredAt !== request.from),
		],
		"matches tenants without case": [
			"returns only the exact tenant",
			(stored, request) =>
				good(
					stored.filter((row) => row.tenantId.toLowerCase() === request.tenantId.toLowerCase()),
					request,
				).concat(
					stored.filter(
						(row) =>
							row.tenantId !== request.tenantId &&
							row.tenantId.toLowerCase() === request.tenantId.toLowerCase(),
					),
				),
		],
		"leaves out rows without a delivery position": [
			"reads rows without a delivery position or an incarnation",
			(stored, request) =>
				good(
					stored.filter((row) => row.hasDeliveryPosition),
					request,
				),
		],
		"leaves out rows that do not decode": [
			"one row that does not decode fails the page it is on, and only that page",
			(stored, request) =>
				good(stored, request).filter((row) => row.actorId !== "" && row.subjectId !== null),
		],
		"leaves out resource IDs that are too long": [
			"a resource ID over 128 UTF-16 units fails the page",
			(stored, request) =>
				good(stored, request).filter((row) => String(row.resourceId).length <= 128),
		],
		"cuts instants to milliseconds": [
			"keeps microseconds in positions, order and range",
			(stored, request) =>
				good(
					stored.map((row) => ({
						...row,
						occurredAt: cutToMilliseconds(row.occurredAt),
					})),
					request,
				),
		],
		"ignores the range when it filters by resource": [
			"keeps the range on every page of a filtered read",
			(stored, request) =>
				good(stored, request.resourceId === undefined ? request : { ...request, ...everything }),
		],
		"ignores the range after the first page": [
			"keeps the range on every page of a filtered read",
			(stored, request) => good(stored, request.after ? { ...request, ...everything } : request),
		],
		"reads at most 100 rows": [
			"finds the one row of a resource behind 501 others at once",
			(stored, request) => good(stored, request).slice(0, 100),
		],
		"leaves other resources' rows to the port": [
			"finds the one row of a resource behind 501 others at once",
			skipping,
		],
		"cuts the stream before it filters by resource": [
			"finds the one row of a resource behind 501 others at once",
			(stored, request) =>
				skipping(stored, request).filter(
					(row) => request.resourceId === undefined || row.resourceId === request.resourceId,
				),
		],
		"ignores the limit when it filters by resource": [
			"filtered pages are the unfiltered stream of that resource",
			(stored, request) =>
				good(stored, request.resourceId === undefined ? request : { ...request, ...uncapped }),
		],
		"gives no sign of the rows past the limit when it filters by resource": [
			"filtered pages are the unfiltered stream of that resource",
			(stored, request) =>
				good(stored, request).slice(
					0,
					request.resourceId === undefined ? undefined : request.limit,
				),
		],
		"leaves out a filtered resource's rows that do not decode": [
			"a resource's rows that do not decode concern no other resource",
			(stored, request) =>
				good(stored, request).filter(
					(row) => request.resourceId === undefined || String(row.eventId).length <= 256,
				),
		],
		"leaves out the tenants an action other than a move names": [
			"releases the types and tenants a row names, whatever its action",
			(stored, request) =>
				good(stored, request).map((row) =>
					row.action === "resource.moved" ? row : { ...row, fromTenantId: null, toTenantId: null },
				),
		],
		"takes every actor for a user": [
			"releases the types and tenants a row names, whatever its action",
			(stored, request) => good(stored, request).map((row) => ({ ...row, actorType: "user" })),
		],
		"takes every subject for a user": [
			"releases the types and tenants a row names, whatever its action",
			(stored, request) =>
				good(stored, request).map((row) => ({
					...row,
					subjectType: row.subjectType === null ? null : "user",
				})),
		],
		"ignores the tenant when it filters by resource": [
			"filters by exact resource ID",
			(stored, request) =>
				request.resourceId === undefined
					? good(stored, request)
					: tenantsWhere(() => true)(stored, request),
		],
		"shows another tenant's row past the page": [
			"returns only the exact tenant",
			(stored, request) => {
				const own = good(stored, request);
				const foreign = stored.filter((row) => row.tenantId !== request.tenantId);
				return own.length === request.limit ? [...own, ...foreign.slice(0, 1)] : own;
			},
		],
		"cuts bounds to milliseconds when it reads backwards": [
			"keeps milliseconds in positions, order and range",
			(stored, request) =>
				good(
					stored,
					request.order === "asc"
						? request
						: {
								...request,
								from: cutToMilliseconds(request.from),
								to: cutToMilliseconds(request.to),
							},
				),
			"millisecond",
		],
		"cuts bounds to milliseconds when it goes on backwards": [
			"keeps milliseconds in positions, order and range",
			(stored, request) =>
				good(
					stored,
					request.order === "desc" && request.after
						? { ...request, from: cutToMilliseconds(request.from) }
						: request,
				),
			"millisecond",
		],
		"sorts event IDs by UTF-16 units": [
			"orders by time, then resource ID, then event ID, by UTF-8 bytes, both ways",
			(stored, request) =>
				good(stored, request)
					.map((row) => row as AuditContractRow)
					.toSorted((a, b) => {
						const byResource = compareStoredKeys({ ...a, eventId: "" }, { ...b, eventId: "" });
						return (byResource || (a.eventId < b.eventId ? -1 : 1)) * directed(request.order);
					}),
		],
		"reads only one incarnation": [
			"reads rows without a delivery position or an incarnation",
			(stored, request) => {
				const current = stored.findLast((row) => row.incarnationId !== null)?.incarnationId;
				return good(
					stored.filter((row) => row.incarnationId === null || row.incarnationId === current),
					request,
				);
			},
		],
		"normalizes the resource ID it looks for": [
			"filters by exact resource ID",
			filtered((stored, wanted) => stored === wanted.normalize("NFC")),
		],
		"matches resource IDs in another normalization form": [
			"filters by exact resource ID",
			filtered((stored, wanted) => stored.normalize("NFC") === wanted.normalize("NFC")),
		],
		"matches resource IDs without case": [
			"filters by exact resource ID",
			filtered((stored, wanted) => stored.toLowerCase() === wanted.toLowerCase()),
		],
		"matches a tenant by its first characters when it filters by resource": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				request.resourceId === undefined
					? good(stored, request)
					: tenantsWhere((tenant) => tenant.startsWith(request.tenantId))(stored, request),
		],
		"ignores the tenant after the first page of an unfiltered read": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				request.after && request.resourceId === undefined
					? tenantsWhere(() => true)(stored, request)
					: good(stored, request),
		],
		"cuts bounds to milliseconds when it filters by resource": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(
					stored,
					request.resourceId === undefined
						? request
						: {
								...request,
								from: cutToMilliseconds(request.from),
								to: cutToMilliseconds(request.to),
							},
				),
		],
		"leaves out rows without a delivery position when it filters by resource": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(
					stored.filter((row) => request.resourceId === undefined || row.hasDeliveryPosition),
					request,
				),
		],
		"leaves out rows without a delivery position when it reads backwards": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(
					stored.filter((row) => request.order === "asc" || row.hasDeliveryPosition),
					request,
				),
		],
		"leaves out rows without an incarnation after the first page": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(
					stored.filter((row) => !request.after || row.incarnationId !== null),
					request,
				),
		],
		"reads at most 100 rows when it filters by resource": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(stored, request).slice(0, request.resourceId === undefined ? undefined : 100),
		],
		"normalizes event IDs": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				good(stored, request).map((row) => ({
					...row,
					eventId: String(row.eventId).normalize("NFC"),
				})),
		],
		"goes on from a cut instant when it filters backwards": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				request.resourceId === undefined || request.order === "asc"
					? good(stored, request)
					: resumingCoarsely(stored, request),
		],
		"goes on from a cut instant when it filters forwards": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				request.resourceId === undefined || request.order === "desc"
					? good(stored, request)
					: resumingCoarsely(stored, request),
		],
		"leaves out moves when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(
					stored.filter(
						(row) => request.resourceId === undefined || row.action !== "resource.moved",
					),
					request,
				),
		],
		"swaps the tenants of a row when it reads backwards": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				request.order === "asc" ? good(stored, request) : good(stored, request).map(swapped),
		],
		"leaves out service actors when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(
					stored.filter((row) => request.resourceId === undefined || row.actorType !== "service"),
					request,
				),
		],
		"loses the tenants an ordinary action names when it goes on forwards": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(stored, request).map((row) =>
					request.after && request.order === "asc" && row.action !== "resource.moved"
						? { ...row, fromTenantId: null, toTenantId: null }
						: row,
				),
		],
		"normalizes the resource ID it looks for after the first page": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				(request.after ? filtered((stored, wanted) => stored === wanted.normalize("NFC")) : good)(
					stored,
					request,
				),
		],
		"reads only access changes when it filters by resource": [
			"projects all 11 actions to exactly their allowed fields",
			(stored, request) =>
				good(
					stored.filter(
						(row) =>
							request.resourceId === undefined ||
							(ACCESS_CHANGE_ACTIONS as readonly string[]).includes(row.action),
					),
					request,
				),
		],
		"cuts instants to milliseconds when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(
					stored.map((row) =>
						request.resourceId === undefined
							? row
							: { ...row, occurredAt: cutToMilliseconds(row.occurredAt) },
					),
					request,
				),
		],
		"swaps the tenants of a row when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(stored, request).map((row) => (request.resourceId === undefined ? row : swapped(row))),
		],
		"leaves out the tenants of a row when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(stored, request).map((row) =>
					request.resourceId === undefined ? row : { ...row, fromTenantId: null, toTenantId: null },
				),
		],
		"normalizes the tenant it looks for when it reads backwards": [
			"returns only the exact tenant",
			(stored, request) =>
				good(
					stored,
					request.order === "asc"
						? request
						: { ...request, tenantId: request.tenantId.normalize("NFC") },
				),
		],
		"matches tenants without case after the first page of an unfiltered read": [
			"reads one long tie whole, filtered or not, page by page",
			(stored, request) =>
				request.after && request.resourceId === undefined
					? tenantsWhere((tenant) => tenant.toLowerCase() === request.tenantId.toLowerCase())(
							stored,
							request,
						)
					: good(stored, request),
		],
		"matches tenants in another normalization form when it reads backwards": [
			"returns only the exact tenant",
			(stored, request) =>
				request.order === "asc"
					? good(stored, request)
					: tenantsWhere((tenant) => tenant.normalize("NFC") === request.tenantId.normalize("NFC"))(
							stored,
							request,
						),
		],
		"leaves out invitation actions when it reads backwards": [
			"projects all 11 actions to exactly their allowed fields",
			omitting(
				(request) => request.order === "desc",
				(row) => row.action.startsWith("invitation."),
			),
		],
		"normalizes the tenant it looks for when it goes on in a resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(
					stored,
					request.after && request.resourceId !== undefined
						? { ...request, tenantId: request.tenantId.normalize("NFC") }
						: request,
				),
		],
		"rounds the start of the range up to milliseconds when it filters by resource": [
			"continues a filtered read row by row, every column intact",
			(stored, request) =>
				good(
					stored,
					request.resourceId === undefined || request.from.endsWith("000Z")
						? request
						: {
								...request,
								from: new Date(Date.parse(cutToMilliseconds(request.from)) + 1)
									.toISOString()
									.replace("Z", "000Z"),
							},
				),
		],
		"loses the tenants an ordinary action names when it reads backwards unfiltered": [
			"releases the types and tenants a row names, whatever its action",
			changing(
				(request, row) =>
					request.order === "desc" &&
					request.resourceId === undefined &&
					row.action !== "resource.moved",
				() => ({ fromTenantId: null, toTenantId: null }),
			),
		],
		"takes every subject for a user when it reads backwards": [
			"releases the types and tenants a row names, whatever its action",
			changing(
				(request) => request.order === "desc",
				({ subjectType }) => ({ subjectType: subjectType === null ? null : "user" }),
			),
		],
		"takes every subject for a user when it filters by resource": [
			"releases the types and tenants a row names, whatever its action",
			changing(
				(request) => request.resourceId !== undefined,
				({ subjectType }) => ({ subjectType: subjectType === null ? null : "user" }),
			),
		],
		"leaves out service actors when it reads backwards unfiltered": [
			"releases the types and tenants a row names, whatever its action",
			omitting(
				(request) => request.order === "desc" && request.resourceId === undefined,
				(row) => row.actorType === "service",
			),
		],
		"leaves out four actions when it filters backwards": [
			"projects all 11 actions to exactly their allowed fields",
			omitting(
				(request) => request.order === "desc" && request.resourceId !== undefined,
				(row) =>
					[
						"resource.deleted",
						"invitation.issued",
						"invitation.revoked",
						"resource.initialized",
					].includes(row.action),
			),
		],
		"leaves out two actions when it reads backwards unfiltered": [
			"projects all 11 actions to exactly their allowed fields",
			omitting(
				(request) => request.order === "desc" && request.resourceId === undefined,
				(row) => ["resource.deleted", "invitation.issued"].includes(row.action),
			),
		],
		"loses the subject when it filters backwards": [
			"projects all 11 actions to exactly their allowed fields",
			changing(
				(request, row) =>
					request.order === "desc" &&
					request.resourceId !== undefined &&
					row.action !== "member.left",
				() => ({ subjectType: null, subjectId: null }),
			),
		],
		"loses the invitation when it filters backwards": [
			"projects all 11 actions to exactly their allowed fields",
			changing(
				(request) => request.order === "desc" && request.resourceId !== undefined,
				() => ({ invitationId: null }),
			),
		],
		"loses the subject when it goes on in a resource": [
			"continues a filtered read row by row, every column intact",
			changing(
				(request, row) =>
					request.after !== undefined &&
					request.resourceId !== undefined &&
					row.action !== "member.left",
				() => ({ subjectType: null, subjectId: null }),
			),
		],
		"loses the invitation when it goes on in a resource": [
			"continues a filtered read row by row, every column intact",
			changing(
				(request) => request.after !== undefined && request.resourceId !== undefined,
				() => ({ invitationId: null }),
			),
		],
	};
	for (const [fault, [caughtBy, scan, precision = "microsecond"]] of Object.entries(faults))
		test(fault, async () => {
			const factory = memoryAuditReaderFactory(scan, precision);
			const contract = auditReaderContract(factory).find(({ name }) => name === caughtBy);
			if (!contract) throw new Error(`No such case: ${caughtBy}`);
			expect(
				await contract.run().then(
					() => "passed",
					() => "failed",
				),
			).toBe("failed");
		});
});

test("the contract rejects a store of milliseconds that does not say so", async () => {
	const undeclared = { ...memoryAuditReaderFactory(), precision: "millisecond" } as const;
	const contract = auditReaderContract(undeclared).at(-1);
	expect(contract?.name).toBe("keeps milliseconds in positions, order and range");
	await expect(contract?.run()).rejects.toThrow("the read must be refused");
});

describe("over the memory Sharing adapter", () => {
	const stored = (event: SharingAuditEvent): AuditContractRow =>
		auditContractRow({
			tenantId: event.tenantId,
			resourceId: event.resourceId,
			eventId: event.id,
			occurredAt: event.occurredAt.toISOString().replace("Z", "000Z"),
			actorType: event.actor.type,
			actorId: event.actor.id,
			action: event.action,
			subjectType: event.subject?.type ?? null,
			subjectId: event.subject?.id ?? null,
			invitationId: event.invitationId ?? null,
			idempotencyKey: event.idempotencyKey,
		});

	test("reads the events real commands wrote", async () => {
		const fixture = await referenceFactory().create();
		await fixture.seed();
		const tenant = fixture.sharing.forTenant({ tenantId, actor: owner });
		const resource = { type: "project", id: "project_1" };
		const step = async (command: Parameters<typeof tenant.execute>[0]) => {
			fixture.setNow(new Date(fixture.now().getTime() + 1000));
			expect(await tenant.execute(command)).toMatchObject({ ok: true });
		};
		const subject = { type: viewer.type, id: viewer.id };
		await step({ kind: "grantRole", resource, subject, role: "viewer", idempotencyKey: "k-grant" });
		await step({ kind: "changeRole", resource, subject, role: "editor", idempotencyKey: "k-role" });
		await step({ kind: "revokeMember", resource, subject, idempotencyKey: "k-revoke" });
		await step({
			kind: "issueInvitation",
			resource,
			recipient: { type: "email", email: String(invitee.attributes.email) },
			role: "viewer",
			expiresAt: new Date(fixture.now().getTime() + 60_000),
			idempotencyKey: "k-invite",
		});
		const events = (await fixture.readAudits()) as readonly SharingAuditEvent[];
		const reader = registerMemoryAuditReader(fixture.adapter, () => events.map(stored));
		const page = await reader.read({
			tenantId,
			resourceType: "project",
			range: { from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" },
			order: "asc",
			limit: 100,
		});
		expect(page.rows.map((row) => row.event.action)).toEqual([
			"resource.initialized",
			"member.granted",
			"member.role_changed",
			"member.revoked",
			"invitation.issued",
		]);
		const released = JSON.stringify(page.rows.map((row) => row.event));
		for (const key of ["k-grant", "k-role", "k-revoke", "k-invite"]) {
			expect(events.some((event) => event.idempotencyKey === key)).toBe(true);
			expect(released).not.toContain(key);
		}
		expect(released).not.toContain(String(invitee.attributes.email));
	});

	test("the memory adapter itself registers no reader", () => {
		expect(sharingAuditReader(createMemorySharingAdapter())).toBeUndefined();
	});
});
