import { describe, expect, test } from "bun:test";
import { createMemorySharingAdapter, type SharingAuditEvent } from "@rolebook/sharing";
import { sharingAuditReader } from "@rolebook/sharing/internal/transaction-runtime";
import {
	compareStoredKeys,
	type MemoryAuditScan,
	memoryAuditReaderFactory,
	memoryAuditScan,
	registerMemoryAuditReader,
} from "../runner/audit-reader-memory.js";
import {
	type AuditContractRow,
	auditContractRow,
	auditReaderContract,
} from "../runner/audit-reader.js";
import { sharingAdapterContractSubjects, sharingAdapterContractTenants } from "../src/index.js";
import { referenceFactory } from "./reference-fixture.js";

const { owner, viewer, invitee } = sharingAdapterContractSubjects;
const tenantId = sharingAdapterContractTenants.primary;

for (const filter of ["select", "skip"] as const)
	describe(`the memory reader keeps the contract (${filter})`, () => {
		const factory = memoryAuditReaderFactory(memoryAuditScan(filter));
		for (const contract of auditReaderContract(factory)) test(contract.name, contract.run);
	});

describe("the contract without microseconds", () => {
	const factory = { ...memoryAuditReaderFactory(), precision: "millisecond" } as const;
	const all = auditReaderContract(factory);
	const last = all.at(-1);
	test("replaces only the precision case", async () => {
		expect(all).toHaveLength(16);
		expect(last?.name).toBe("keeps milliseconds in positions, order and range");
		await last?.run();
	});
});

/** Readers with one fault each, and a case that has to catch it. */
describe("the contract rejects a reader that", () => {
	const good = memoryAuditScan("select");
	const directed = (order: "asc" | "desc") => (order === "asc" ? 1 : -1);
	const everything = { from: "0001-01-01T00:00:00.000000Z", to: "9999-12-31T23:59:59.999999Z" };
	const uncapped = { scanLimit: 10_000, limit: 10_000 };
	const faults: Readonly<Record<string, readonly [string, MemoryAuditScan]>> = {
		"cuts at the scan cap before it sorts ties": [
			"cuts the sorted stream at the scan cap, never before ties are sorted",
			(stored, request) => {
				const byTime = (a: AuditContractRow, b: AuditContractRow) =>
					a.occurredAt.localeCompare(b.occurredAt) * directed(request.order);
				const cut = stored.toSorted(byTime).slice(0, request.scanLimit + 1);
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
				...good(stored, request).slice(0, request.scanLimit),
			],
		],
		"resumes by time alone": [
			"resumes strictly after every position, inside ties too",
			(stored, request) =>
				good(stored, request).filter(
					(row) => !request.after || row.occurredAt !== request.after.occurredAt,
				),
		],
		"gives no sign of the rows past its cap": [
			"cuts the sorted stream at the scan cap, never before ties are sorted",
			(stored, request) => good(stored, request).slice(0, request.scanLimit),
		],
		"reads past its cap": [
			"cuts the sorted stream at the scan cap, never before ties are sorted",
			(stored, request) => good(stored, { ...request, ...uncapped }),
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
						occurredAt: `${row.occurredAt.slice(0, 23)}000Z`,
					})),
					request,
				),
		],
	};
	for (const [fault, [caughtBy, scan]] of Object.entries(faults))
		test(fault, async () => {
			const contract = auditReaderContract(memoryAuditReaderFactory(scan)).find(
				({ name }) => name === caughtBy,
			);
			if (!contract) throw new Error(`No such case: ${caughtBy}`);
			expect(
				await contract.run().then(
					() => "passed",
					() => "failed",
				),
			).toBe("failed");
		});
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
			scanLimit: 500,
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
