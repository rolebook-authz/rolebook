/**
 * Every branch a database reader could take, against the memory reader: both orders, each resource
 * and all of them, first pages and continuations. Complete pages are compared, so a branch that drops
 * a column, an action or a row, changes an ID it binds, or rounds an instant differs somewhere.
 *
 * Like the contract in `audit-reader.ts`, this is internal and adapter suites import it directly.
 */
import assert from "node:assert/strict";
import { ACCESS_CHANGE_ACTIONS } from "@rolebook/sharing";
import { memoryAuditReaderFactory } from "./audit-reader-memory.js";
import {
	type AuditContractRow,
	type AuditReaderFactory,
	auditContractRow,
} from "./audit-reader.js";

export interface AuditReaderBranchIds {
	/** The tenant that is read. */
	readonly tenantId: string;
	/** Tenants with the same rows, which no page may hold. */
	readonly otherTenantIds: readonly string[];
	readonly resourceIds: readonly string[];
}

/** IDs that differ only in their Unicode normalization or case, or that UTF-16 orders another way. */
const TEXT_IDS: AuditReaderBranchIds = {
	tenantId: "te\u0301nant",
	otherTenantIds: ["t\u00e9nant", "TE\u0301NANT", "tenant"],
	resourceIds: ["cafe\u0301", "caf\u00e9", "CAFE\u0301", "project_\uFF5E", "project_\u{1F600}"],
};

function storedRows(
	{ tenantId, otherTenantIds, resourceIds }: AuditReaderBranchIds,
	fractions: readonly string[],
): readonly AuditContractRow[] {
	const row = (tenant: string, resourceId: string, action: string, index: number) => {
		const moved = action === "resource.moved";
		return auditContractRow({
			tenantId: tenant,
			resourceId,
			// Not in the order of the instants, and tied instants hold several of them.
			eventId: `event_${(index * 7) % 11}`,
			occurredAt: `2026-01-02T03:04:05.${fractions[index % fractions.length]}Z`,
			actorType: index % 3 === 0 ? "service" : "user",
			actorId: `actor_${index}`,
			action,
			...(action.startsWith("resource.")
				? { subjectType: null, subjectId: null }
				: { subjectType: index % 2 === 0 ? "group" : "user", subjectId: `subject_${index}` }),
			invitationId: action.startsWith("invitation.") ? `invitation_${index}` : null,
			fromTenantId: moved ? tenantId : null,
			toTenantId: moved ? (otherTenantIds[0] ?? null) : null,
			// Rows from before incarnations and delivery positions existed.
			...(index % 4 === 0 ? { incarnationId: null, hasDeliveryPosition: false } : {}),
		});
	};
	return [tenantId, ...otherTenantIds].flatMap((tenant) =>
		resourceIds.flatMap((resourceId) =>
			ACCESS_CHANGE_ACTIONS.map((action, index) => row(tenant, resourceId, action, index)),
		),
	);
}

/** Resolves with the number of pages compared. */
export async function checkAuditReaderBranches(
	factory: AuditReaderFactory,
	ids: AuditReaderBranchIds = TEXT_IDS,
): Promise<number> {
	const fractions =
		factory.precision === "microsecond"
			? ["123001", "123002", "123999", "124000"]
			: ["123000", "124000", "125000", "126000"];
	const rows = storedRows(ids, fractions);
	const memory = await memoryAuditReaderFactory(undefined, factory.precision).create();
	const fixture = await factory.create();
	let pages = 0;
	try {
		await memory.insert(rows);
		// Stored in an order that is neither the keyset's nor its reverse.
		await fixture.insert(rows.toSorted((a, b) => (a.actorId < b.actorId ? 1 : -1)));
		// The first instant is in range and the last is not, to the last digit the store keeps.
		const range = {
			from: `2026-01-02T03:04:05.${fractions[0]}Z`,
			to: `2026-01-02T03:04:05.${fractions[3]}Z`,
		};
		for (const order of ["asc", "desc"] as const)
			for (const resourceId of [undefined, ...ids.resourceIds])
				for (const limit of [1, 4, 100]) {
					const request = {
						tenantId: ids.tenantId,
						resourceType: "project",
						range,
						order,
						...(resourceId === undefined ? {} : { resourceId }),
						limit,
					};
					for (let after = {}; ;) {
						const expected = await memory.reader.read({ ...request, ...after });
						assert.deepEqual(await fixture.reader.read({ ...request, ...after }), expected);
						pages += 1;
						if (expected.exhausted) break;
						after = { after: expected.next };
					}
				}
		return pages;
	} finally {
		await fixture.close?.();
	}
}
