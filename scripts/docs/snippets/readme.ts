// Inputs supplied by the application in the root README examples.
import type { BindInput, RoleAssignment, TrustedResource } from "@rolebook/core";
declare const row: { title: string; metadata: { visibility: string; secret: string } };
declare function loadAuthorizationContext(
	context: import("hono").Context,
): Promise<BindInput<"workspace_editor"> | undefined>;
declare function loadTrustedProject(id: string | undefined): Promise<TrustedResource>;
declare const principal: BindInput<"workspace_editor">;
declare const candidates: readonly TrustedResource[];
declare function membershipFor(resource: TrustedResource): RoleAssignment<"workspace_editor">;
declare function showProject(resource: TrustedResource): void;
declare const logger: { error(event: { err: unknown; permission: unknown }): void };
