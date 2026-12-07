// Compile-time only: the real optional peers must satisfy the narrow shapes `src/peers.ts` types
// them by, so a change to either package's API fails `typecheck:tests` instead of a user's run.
import type * as Guardrails from "@rolebook/guardrails";
import type * as Migrate from "@rolebook/migrate";
import type { GuardrailsPeer, MigratePeer } from "../src/peers.js";

export type GuardrailsConforms = typeof Guardrails extends GuardrailsPeer ? true : never;
export type MigrateConforms = typeof Migrate extends MigratePeer ? true : never;
export const peerTypesConform: [GuardrailsConforms, MigrateConforms] = [true, true];
