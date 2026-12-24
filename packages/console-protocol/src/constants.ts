export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1_048_576;
/**
 * Deepest nesting `parseFrame` admits, the frame object itself at depth 1. A policy envelope at
 * Rolebook's own limits nests 54 deep, inside a command's `params.document`.
 */
export const MAX_FRAME_DEPTH = 64;
/**
 * Most JSON values `parseFrame` admits in one frame, containers, keys and scalars included. A
 * policy envelope at Rolebook's limits holds 32,768 nodes. Both bounds are checked on the text,
 * before it is decoded or validated, so no frame costs more schema work than this.
 */
export const MAX_FRAME_NODES = 65_536;
export const HEARTBEAT_MS = 20_000;
export const IDLE_TIMEOUT_MS = 60_000;
export const READ_TTL_MS = 15_000;
export const MUTATION_TTL_MS = 60_000;
export const DESIRED_STATE_TTL_MS = 120_000;
export const MUTATION_TX_DEADLINE_MS = 30_000;
export const LOOKUP_MARGIN_MS = 10_000;
export const MAX_INSTANCE_SKEW_MS = 60_000;
export const DEDUP_WINDOW_MS = 600_000;
export const MAX_AUDIT_BATCH = 500;
export const MAX_PEOPLE_LOOKUP = 50;
export const MAX_IMPACT_PAIRS = 10_000;
export const MAX_OPAQUE_ID_LENGTH = 128;
export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;
export const CLOSE_CODES = {
	NORMAL: 1000,
	BAD_FRAME: 4400,
	AUTHENTICATION_FAILED: 4401,
	WRONG_ENVIRONMENT: 4403,
	IDLE_TIMEOUT: 4408,
	REPLACED: 4409,
	INVALID_SCHEMA: 4422,
	CLOCK_SKEW: 4425,
	UNSUPPORTED_VERSION: 4426,
	TOO_MANY_CONNECTIONS: 4429,
	SHUTTING_DOWN: 4503,
} as const;
