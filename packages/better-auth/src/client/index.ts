/**
 * `@rolebook/better-auth/client`: the Better Auth client plugin and the framework-neutral scope
 * controller. Browser-safe: it imports no server module.
 */
export { createScopeController, type ScopeState } from "./controller.js";
export { rolebookClient } from "./plugin.js";
export type { RolebookTenancyActions } from "./tenancy-client.js";
export type { RolebookActions, ScopeRead } from "./transport.js";
