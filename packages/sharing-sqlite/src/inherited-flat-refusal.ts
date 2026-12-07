/**
 * sharing.inheritance/1: which Sharing instances a resource's storage serves. A Sharing instance
 * claims each first-party adapter's storage (its executor and tables, not the adapter object) when
 * it is constructed from its validated definition: as inheriting when the definition opts the type
 * in, as managed for an ancestor feeding inherited reads, and as flat otherwise. One storage serves one kind in a process: a conflicting claim throws at
 * construction, so a running instance never changes behavior under it, and a second adapter object
 * over the same tables sees the same claim.
 *
 * Storage claimed as inheriting never serves a flat (not enrolled) tenant: nothing proves an
 * application-supplied chain complete there. The refusal is decided by type and tenant route only,
 * at the point a transaction establishes the flat route (decision reads, strict pages, named
 * queries, the mutation sentinel, protected writers and the governance route prefix), before any
 * replay, resource lookup, journal read or candidate scan, so it says nothing about whether a
 * resource exists. Lifecycle writers (initialize, delete, move) are not refused.
 */
import { HierarchyUnavailableError } from "@rolebook/sharing";

export type StorageClaimKind = "inheriting" | "managed" | "flat";

interface StorageClaim {
	kind: StorageClaimKind | undefined;
}

const byExecutor = new WeakMap<object, Map<string, StorageClaim>>();
const byOptions = new WeakMap<object, StorageClaim>();

/** At adapter construction: the adapter's options share the claim of its storage. */
export function registerStorageClaim(
	options: object,
	executor: object,
	storage: { readonly resourceTable: string; readonly sharingTablePrefix: string },
): void {
	let claims = byExecutor.get(executor);
	if (!claims) byExecutor.set(executor, (claims = new Map()));
	const key = `${storage.resourceTable}\u0000${storage.sharingTablePrefix}`;
	let claim = claims.get(key);
	if (!claim) claims.set(key, (claim = { kind: undefined }));
	byOptions.set(options, claim);
}

/** The identity of the adapter's storage (one object per executor and tables). */
export function storageToken(options: object): object {
	const claim = byOptions.get(options);
	if (!claim) throw new TypeError("The adapter's storage is not registered");
	return claim;
}

/** Whether a Sharing instance may claim this storage as `kind` (no conflicting claim). */
export function storageClaimable(options: object, kind: StorageClaimKind): boolean {
	const claim = byOptions.get(options);
	return claim !== undefined && (claim.kind === undefined || claim.kind === kind);
}

/** Claims the storage as `kind`; throws when another instance claimed it as the other kind. */
export function claimStorage(options: object, kind: StorageClaimKind): void {
	const claim = byOptions.get(options);
	if (!claim) throw new TypeError("The adapter's storage is not registered");
	if (claim.kind !== undefined && claim.kind !== kind)
		throw new TypeError(
			`This storage already serves ${claim.kind} access in this process; a resource's tables serve inherited or flat access, not both`,
		);
	claim.kind = kind;
}

/** Whether the storage these adapter options use is claimed as inheriting. */
export function storageInheriting(options: object | undefined): boolean {
	return options !== undefined && byOptions.get(options)?.kind === "inheriting";
}

/** Throws `not_enrolled` on a flat route when the storage is claimed as inheriting. */
export function assertFlatRouteServed(options: object | undefined): void {
	if (storageInheriting(options)) throw new HierarchyUnavailableError("not_enrolled");
}
