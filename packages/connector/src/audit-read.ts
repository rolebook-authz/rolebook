/** `audit.list`: one page of the Sharing audit history, read from the application's own database. */
import * as sharingRuntime from "@rolebook/sharing/internal/transaction-runtime";
import type { SharingAuditReader } from "@rolebook/sharing/internal/transaction-runtime";

/**
 * Sharing's internal audit-reader port. An older `@rolebook/sharing` peer lacks some or all of it,
 * and a named import of a missing export would fail to link there.
 */
export type SharingPort = Partial<typeof sharingRuntime>;
const importedPort: SharingPort = sharingRuntime;

/**
 * The audit reader of every resource type that `sharing` configures. Throws when one has none: the
 * capability is then not offered at all.
 */
export function auditReaders(
	sharing: object,
	port: SharingPort = importedPort,
): ReadonlyMap<string, SharingAuditReader> {
	const { sharingAuditReader, isSharingAuditReadError } = port;
	if (typeof sharingAuditReader !== "function" || typeof isSharingAuditReadError !== "function")
		throw new TypeError("auditRead needs a @rolebook/sharing release with the audit reader");
	let resources: Readonly<Record<string, { readonly adapter: unknown }>> | undefined;
	try {
		resources =
			port.getStaticTransactionRuntime?.(sharing)?.access.resources ??
			port.getVersionedTransactionRuntime?.(sharing).definitionResources;
	} catch {
		// Not an instance Sharing made, such as a wrapper around one.
	}
	if (!resources)
		throw new TypeError(
			"auditRead needs the Sharing instance createSharing or createVersionedSharing returned",
		);
	const readers = new Map<string, SharingAuditReader>();
	for (const [type, { adapter }] of Object.entries(resources)) {
		const reader = sharingAuditReader(adapter);
		if (reader?.resourceType !== type)
			throw new TypeError(`No Sharing audit reader for resource type ${type}`);
		readers.set(type, reader);
	}
	if (readers.size === 0) throw new TypeError("auditRead has no resource type to read");
	return Object.freeze(readers);
}
