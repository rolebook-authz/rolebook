export const BUNDLE_KIND = "rolebook/offline-snapshot/v1";
export const LEASE_KIND = "rolebook/offline-trust-lease/v1";
export const BUNDLE_TYP = "rolebook/offline-snapshot+jws";
export const LEASE_TYP = "rolebook/offline-trust-lease+jws";
export const SEMANTIC_PROFILE = "rolebook/core-v4";
export const SCALAR_PROFILE = "rolebook/scalars-p1/v1";

/** Profile v1 admission limits. Changing one requires a new profile version. */
export const BUNDLE_COMPACT_MAX = 1_400_000;
export const BUNDLE_PAYLOAD_MAX = 1_048_576;
export const LEASE_COMPACT_MAX = 96_000;
export const LEASE_PAYLOAD_MAX = 65_536;
export const HEADER_MAX = 1_024;

export const MAX_BUNDLE_LIFETIME_MS = 86_400_000;
export const MAX_LEASE_LIFETIME_MS = 604_800_000;
export const MAX_FACT_AGE_MS = 86_400_000;
export const MAX_UNCERTAINTY_MS = 120_000;
export const MAX_LEASE_KEYS = 32;
export const MAX_ALLOWED_POLICIES = 256;
export const MAX_MANIFEST_ENTRIES = 256;
export const MAX_MANIFEST_PATHS = 256;

/**
 * Finalizations one check may attempt while only unrelated checks move the namespace high-water.
 * Of the checks that conflict with each other one always succeeds, so this bounds how many can
 * finalize together. A host limit, not part of the wire profile.
 */
export const FINALIZE_ATTEMPTS_MAX = 128;

export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
export const KID = /^[A-Za-z0-9._-]{1,128}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Visible ASCII 1..128, for the reviewed host qualification record ID. */
export const QUALIFICATION_ID = /^[\x21-\x7e]{1,128}$/;
