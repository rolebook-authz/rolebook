// A configuration module for the bin startup test: its import throws an error whose message carries
// a sentinel that must never reach stderr.
export const STARTUP_SENTINEL = "postgres://operator:sentinel-secret-7f3a@db.internal/rolebook";

throw new Error(`could not connect to ${STARTUP_SENTINEL}`);
