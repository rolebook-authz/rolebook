import type {
	AuditEventPage,
	ResourceSharing,
	SharingAdapter,
	SharingAuditEvent,
	SharingInvitation,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingAdapterContractFixture,
	type SharingAdapterContractSubject,
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "./fixtures.js";

/** One contract case, written against the factory it creates fresh storage from. */
export interface ContractCaseDefinition {
	readonly name: string;
	run(factory: SharingAdapterContractFactory): Promise<void>;
}

export const { primary: tenantA, secondary: tenantB } = sharingAdapterContractTenants;
export const project = sharingAdapterContractProject;
export const { owner, editor, viewer, invitee } = sharingAdapterContractSubjects;

export function equal(left: unknown, right: unknown, message: string): void {
	if (!Object.is(left, right)) {
		throw new Error(`${message}: expected ${String(right)}, received ${String(left)}`);
	}
}

export function truthy(value: unknown, message: string): asserts value {
	if (!value) throw new Error(message);
}

/**
 * Cursors no conforming adapter accepts, whether its resource IDs are opaque text or UUIDs: an
 * empty string, a string one past `MAX_OPAQUE_ID_LENGTH` (128), and a non-string value. None is a
 * sealed listing cursor either, so `listAccessible()` rejects them too.
 */
export const malformedCursors: readonly unknown[] = Object.freeze(["", "c".repeat(129), 42]);

export async function rejectsWithInvalidCursor(
	operation: () => Promise<unknown>,
	message: string,
): Promise<void> {
	let caught: unknown;
	try {
		await operation();
	} catch (error) {
		caught = error;
	}
	if (!(caught instanceof RangeError)) {
		throw new Error(`${message}: expected a RangeError, received ${String(caught)}`);
	}
	equal("code" in caught ? caught.code : undefined, "INVALID_CURSOR", message);
}

export function ids(
	values: readonly { readonly resource: { readonly id: string } }[],
): readonly string[] {
	return values.map((value) => value.resource.id);
}

/** The idempotency keys of the audit events a fixture has recorded, in order. */
export function auditKeys(
	events: readonly { readonly idempotencyKey: string }[],
): readonly string[] {
	return events.map((event) => event.idempotencyKey);
}

export function membershipRole(
	memberships: readonly {
		readonly subject: { readonly type: string; readonly id: string };
		readonly role: string;
	}[],
	subject: { readonly type: string; readonly id: string },
): string | undefined {
	return memberships.find(
		(candidate) => candidate.subject.type === subject.type && candidate.subject.id === subject.id,
	)?.role;
}

export function membershipKeys(
	memberships: readonly {
		readonly subject: { readonly type: string; readonly id: string };
		readonly role: string;
	}[],
): readonly string[] {
	return memberships
		.map(
			(membership) =>
				`${membership.subject.type}\u0000${membership.subject.id}\u0000${membership.role}`,
		)
		.sort();
}

export function sameOwnership(
	left: { readonly subject: { readonly type: string; readonly id: string } } | undefined,
	right: { readonly subject: { readonly type: string; readonly id: string } } | undefined,
): boolean {
	return (
		left !== undefined &&
		right !== undefined &&
		left.subject.type === right.subject.type &&
		left.subject.id === right.subject.id
	);
}

export async function fixture(
	factory: SharingAdapterContractFactory,
): Promise<SharingAdapterContractFixture> {
	return factory.create();
}

export function tenant(
	sharing: ResourceSharing<SharingResourceConfigurations>,
	actor: SharingAdapterContractSubject,
	tenantId: string = tenantA,
) {
	return sharing.forTenant({ tenantId, actor });
}

/** Some adapters record seeding as `resource.initialized`; the audit cases judge only mutations. */
export function mutationEvents<T extends Pick<SharingAuditEvent, "action">>(
	events: readonly T[],
): readonly T[] {
	return events.filter((event) => event.action !== "resource.initialized");
}

/** Compare two event IDs by the byte order of their UTF-8 encodings. */
function compareEventIds(left: string, right: string): number {
	return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

/**
 * Whether the events are in the contract's total order, `(occurredAt, id)` descending, with the ID
 * compared by the byte order of its UTF-8 encoding (what PostgreSQL `COLLATE "C"` and SQLite
 * `BINARY` compare). Events that share an instant are therefore ordered by ID, not by the order
 * they were written in.
 */
export function newestFirst(
	events: readonly Pick<SharingAuditEvent, "occurredAt" | "id">[],
): boolean {
	return events.every((event, index) => {
		if (index === 0) return true;
		const previous = events[index - 1] as typeof event;
		const at = event.occurredAt.getTime();
		const previousAt = previous.occurredAt.getTime();
		return at < previousAt || (at === previousAt && compareEventIds(event.id, previous.id) < 0);
	});
}

/**
 * `listAuditEvents` for a read that names no stale incarnation, which must answer a page; the
 * adapter's `undefined` is reserved for an `incarnationId` that is no longer live.
 */
export async function auditPage(
	adapter: SharingAdapter,
	input: Parameters<SharingAdapter["listAuditEvents"]>[0],
): Promise<AuditEventPage> {
	const page = await adapter.listAuditEvents(input);
	truthy(page, "listAuditEvents must answer a page unless the named incarnation is not live");
	return page;
}

/** `listPendingInvitations` for a read that names no stale incarnation, which must answer a list. */
export async function pendingInvitations(
	adapter: SharingAdapter,
	input: Parameters<SharingAdapter["listPendingInvitations"]>[0],
): Promise<readonly SharingInvitation[]> {
	const pending = await adapter.listPendingInvitations(input);
	truthy(
		pending,
		"listPendingInvitations must answer a list unless the named incarnation is not live",
	);
	return pending;
}
