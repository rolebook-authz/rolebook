/**
 * An in-memory audit reader, for tests only. The memory Sharing adapter registers no reader, and this
 * is not one to deploy: it exists so the contract in `audit-reader.ts` runs without a database.
 */
import {
	type AuditRowScan,
	type AuditRowSource,
	registerSharingAuditReader,
	type SharingAuditReader,
	sharingAuditReader,
	type StoredAuditRow,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { AuditContractRow, AuditReaderFactory } from "./audit-reader.js";

type Key = Pick<AuditContractRow, "occurredAt" | "resourceId" | "eventId">;

/** The keyset order, by UTF-8 bytes as both databases' binary collations compare. */
export function compareStoredKeys(left: Key, right: Key): number {
	const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
	return (
		bytes(left.occurredAt, right.occurredAt) ||
		bytes(left.resourceId, right.resourceId) ||
		bytes(left.eventId, right.eventId)
	);
}

export type MemoryAuditScan = (
	stored: readonly AuditContractRow[],
	request: AuditRowScan,
) => readonly StoredAuditRow[];

/**
 * The two filter plans the port allows: `select` reads only the resource's rows, `skip` reads the
 * tenant's stream and leaves the other rows to the port.
 */
export function memoryAuditScan(filter: "select" | "skip"): MemoryAuditScan {
	return (stored, request) => {
		const { tenantId, from, to, order, resourceId, after, scanLimit } = request;
		const direction = order === "asc" ? 1 : -1;
		return stored
			.filter(
				(row) =>
					row.tenantId === tenantId &&
					row.occurredAt >= from &&
					row.occurredAt < to &&
					(filter === "skip" || resourceId === undefined || row.resourceId === resourceId) &&
					(!after || compareStoredKeys(row, after) * direction > 0),
			)
			.sort((left, right) => compareStoredKeys(left, right) * direction)
			.slice(0, scanLimit + 1);
	};
}

/** Register `scan` over `stored` on an adapter object and return the reader the port gives back. */
export function registerMemoryAuditReader(
	adapter: object,
	stored: () => readonly AuditContractRow[],
	scan: MemoryAuditScan = memoryAuditScan("select"),
	resourceType = "project",
): SharingAuditReader {
	const source: AuditRowSource = {
		resourceType,
		scan: async (request) => scan(stored(), request),
	};
	registerSharingAuditReader(adapter, source);
	return sharingAuditReader(adapter) as SharingAuditReader;
}

/** It keeps instants as text, so it holds microseconds. */
export function memoryAuditReaderFactory(scan?: MemoryAuditScan): AuditReaderFactory {
	return {
		precision: "microsecond",
		async create() {
			const stored: AuditContractRow[] = [];
			return {
				reader: registerMemoryAuditReader({}, () => stored, scan),
				async insert(rows) {
					stored.push(...rows);
				},
			};
		},
	};
}
