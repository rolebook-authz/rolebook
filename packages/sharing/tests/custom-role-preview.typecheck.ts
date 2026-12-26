import type { CustomRoleSetPreviewResult } from "../src/index.js";

/*
 * Compile-time contract of CustomRoleSetPreviewResult, checked by `typecheck:tests`. Each
 * `@ts-expect-error` fails the check if the type starts to include that code.
 */

const accept = (result: CustomRoleSetPreviewResult) => result;

// The refusals a preview shares with `set`.
accept({ ok: false, code: "INVALID_TENANT" });
accept({ ok: false, code: "INVALID_ROLES" });
accept({ ok: false, code: "TOO_MANY_CUSTOM_ROLES" });
accept({ ok: false, code: "REVISION_CONFLICT" });
accept({ ok: false, code: "GENERATION_CONFLICT" });

// A preview takes no actor and writes no revision, so it never answers these.
// @ts-expect-error
accept({ ok: false, code: "INVALID_ACTOR" });
// @ts-expect-error
accept({ ok: false, code: "REVISION_EXHAUSTED" });
