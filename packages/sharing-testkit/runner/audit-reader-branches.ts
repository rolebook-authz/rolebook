/**
 * Every branch a database reader could take, against the memory reader: both orders, each resource
 * and all of them, first pages and continuations. Each of these eight branches releases every audit
 * action, both tenants of a move, a foreign tenant on an ordinary action, and rows with and without
 * a subject. Complete pages are compared, so a branch that drops a column, an action or a row, swaps
 * two columns, changes an ID it binds, or rounds an instant differs somewhere.
 *
 * Like the contract in `audit-reader.ts`, this is internal and adapter suites import it directly.
 */
import assert from "node:assert/strict";
import type { SharingAuditEvent } from "@rolebook/sharing";
import { memoryAuditReaderFactory } from "./audit-reader-memory.js";
import {
	type AuditContractRow,
	type AuditReaderFactory,
	auditContractRow,
} from "./audit-reader.js";

export interface AuditReaderBranchIds {
	/** The tenant that is read. */
	readonly tenantId: string;
	/** Tenants with the same rows, which no page may hold. At least one. */
	readonly otherTenantIds: readonly string[];
	readonly resourceIds: readonly string[];
}

/**
 * IDs that differ only in a leading byte order mark, their Unicode normalization or their case, or
 * that UTF-16 orders another way.
 */
const TEXT_IDS: AuditReaderBranchIds = {
	tenantId: "te\u0301nant",
	otherTenantIds: ["\uFEFFte\u0301nant", "t\u00e9nant", "TE\u0301NANT", "tenant"],
	resourceIds: [
		"cafe\u0301",
		"\uFEFFcafe\u0301",
		"caf\u00e9",
		"CAFE\u0301",
		"project_\uFF5E",
		"project_\u{1F600}",
	],
};

/** Every audit action. A new one does not compile until it is here. */
const ACTIONS = Object.keys({
	"member.granted": true,
	"member.role_changed": true,
	"member.revoked": true,
	"member.left": true,
	"ownership.transferred": true,
	"invitation.issued": true,
	"invitation.consumed": true,
	"invitation.revoked": true,
	"resource.initialized": true,
	"resource.deleted": true,
	"resource.moved": true,
} satisfies Record<SharingAuditEvent["action"], true>);

/** Fractions of one second. `before` is the last one the store can keep below the first `inRange`. */
interface Fractions {
	readonly before: string;
	readonly inRange: readonly string[];
	readonly end: string;
}

/**
 * Every action within the range, and a row just outside each end of it. The last row within it
 * repeats the action of the first: a filtered continuation never holds the row its walk starts with,
 * so without it one action would be missing there in each direction.
 */
function storedRows(
	{ tenantId, otherTenantIds, resourceIds }: AuditReaderBranchIds,
	{ before, inRange, end }: Fractions,
): readonly AuditContractRow[] {
	const tenants = [tenantId, ...otherTenantIds];
	const row = (tenant: string, resourceId: string, action: string, index: number) => {
		const actor = { type: index % 3 === 0 ? "service" : "user", id: `actor_${index}` };
		const subject = action.startsWith("resource.")
			? { type: null, id: null }
			: action === "member.left"
				? actor
				: { type: index % 2 === 0 ? "group" : "user", id: `subject_${index}` };
		const other = tenants.find((id) => id !== tenant) ?? null;
		const [fromTenantId, toTenantId] =
			action === "resource.moved"
				? [tenant, other]
				: // No writer produces this one, but a row of any action may name another tenant.
					action === "member.role_changed"
					? [other, tenant]
					: [null, null];
		return auditContractRow({
			tenantId: tenant,
			resourceId,
			// Not in the order of the instants, and tied instants hold several of them.
			eventId: `event_${(index * 7) % ACTIONS.length}`,
			occurredAt: `2026-01-02T03:04:05.${inRange[index % inRange.length]}Z`,
			actorType: actor.type,
			actorId: actor.id,
			action,
			subjectType: subject.type,
			subjectId: subject.id,
			invitationId: action.startsWith("invitation.") ? `invitation_${index}` : null,
			fromTenantId,
			toTenantId,
			// Rows from before incarnations and delivery positions existed.
			...(index % 4 === 0 ? { incarnationId: null, hasDeliveryPosition: false } : {}),
		});
	};
	return tenants.flatMap((tenant) =>
		resourceIds.flatMap((resourceId) => [
			...ACTIONS.map((action, index) => row(tenant, resourceId, action, index)),
			...(
				[
					["event_before", before],
					["event_last", inRange.at(-1)],
					["event_at_end", end],
				] as const
			).map(([eventId, fraction]) =>
				auditContractRow({
					tenantId: tenant,
					resourceId,
					eventId,
					occurredAt: `2026-01-02T03:04:05.${fraction}Z`,
				}),
			),
		]),
	);
}

/** Resolves with the number of pages compared. */
export async function checkAuditReaderBranches(
	factory: AuditReaderFactory,
	ids: AuditReaderBranchIds = TEXT_IDS,
): Promise<number> {
	const fractions: Fractions =
		factory.precision === "microsecond"
			? { before: "123000", inRange: ["123001", "123002", "123999"], end: "124000" }
			: { before: "122000", inRange: ["123000", "124000", "125000"], end: "126000" };
	const { inRange, end } = fractions;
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
			from: `2026-01-02T03:04:05.${inRange[0]}Z`,
			to: `2026-01-02T03:04:05.${end}Z`,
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
