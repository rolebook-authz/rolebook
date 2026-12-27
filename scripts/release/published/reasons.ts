/**
 * Every reason a run can stop, with its exit code. 1 is a deterministic failure or invalid usage.
 * 2 means the run proved nothing: a missing prerequisite or a transient fault.
 */
export const REASONS = {
	INVALID_USAGE: 1,
	SOURCE_MODIFIED: 1,
	INVENTORY_INVALID: 1,
	README_EXAMPLE_INVALID: 1,
	PIN_INVALID: 1,
	ROOT_EXPORT_UNDECLARED: 1,
	REGISTRY_NOT_FOUND: 1,
	REGISTRY_REFUSED: 1,
	REGISTRY_RECORD_MISMATCH: 1,
	TOOL_INTEGRITY_MISMATCH: 1,
	TOOL_VERSION_MISMATCH: 1,
	PEER_CONFLICT: 1,
	INTEGRITY_MISMATCH: 1,
	CACHE_INCOMPLETE: 1,
	INSTALL_FAILED: 1,
	LOCK_INVALID: 1,
	SIGNATURE_CHECK_FAILED: 1,
	SIGNATURE_INVALID: 1,
	SIGNATURE_MISSING: 1,
	PROVENANCE_MISSING: 1,
	PROVENANCE_INVALID: 1,
	PROVENANCE_IDENTITY_MISMATCH: 1,
	PROVENANCE_SUBJECT_MISMATCH: 1,
	PROVENANCE_SOURCE_MISMATCH: 1,
	INSTALL_TREE_INVALID: 1,
	QUICKSTART_FAILED: 1,
	DECISION_FAILED: 1,
	ROOT_IMPORT_FAILED: 1,
	HOST_UNSUPPORTED: 2,
	SOURCE_UNREADABLE: 2,
	DISK_LOW: 2,
	DOCKER_UNAVAILABLE: 2,
	IMAGE_UNAVAILABLE: 2,
	REGISTRY_UNAVAILABLE: 2,
	TRUST_ROOT_UNAVAILABLE: 2,
	INSTALL_INCOMPLETE: 2,
	STAGE_TIMEOUT: 2,
	STAGE_CRASHED: 2,
	ISOLATION_UNPROVEN: 2,
	DEADLINE_EXCEEDED: 2,
	INTERRUPTED: 2,
	CLEANUP_FAILED: 2,
	INTERNAL_ERROR: 2,
} as const;

export type Reason = keyof typeof REASONS;
export type ExitCode = 0 | 1 | 2 | 3;

export function isReason(value: unknown): value is Reason {
	return typeof value === "string" && Object.hasOwn(REASONS, value);
}

/** The most serious result wins. 3 is reserved for a requested SDK version that is unpublished. */
export function aggregate(codes: readonly ExitCode[]): ExitCode {
	return ([1, 2, 3] as const).find((code) => codes.includes(code)) ?? 0;
}
