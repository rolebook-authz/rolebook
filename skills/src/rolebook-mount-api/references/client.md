<!-- rolebook:requires client -->

# Call the API from the browser

Create one client for the page. It sends same-origin cookies by default (`credentials: "same-origin"`); a frontend on another origin passes `credentials: "include"`. Type it with the app's resources through a type-only import, so no server code reaches the browser bundle.

Results differ from the in-process ones: `authorize` has no `decision`, each entry of `permissions` `decisions` is `{ allowed }` only, `listAccessible` resources have no `snapshot`, and `describeAccess` and `auditHistory` turn their timestamps back into `Date`s.

A user action builds its command once, with one key from `createIdempotencyKey()` and any date chosen in the same step. A retry sends that same command object again, so the key and the date never change (security rule 19). A replay answers `ALREADY_APPLIED`.

Cursor, listing, and history failures throw the client's `InvalidCursorError`, `AccessibleListingError`, and `AuditHistoryError`. Three 503 answers throw their own classes, which are not `instanceof` `SharingHttpError`:

- `AccessListingUnavailableError`, with a `reason`: `listAccessible` could not read a consistent page. It is not an empty list.
- `HierarchyUnavailableError`, with a `reason`: the tenant's hierarchy state cannot be used, or `describeAccess` was asked about a resource with inherited access. Use `describeAccessDetails` for that resource.
- `AuditUnavailableError`: the decision could not be recorded, so none was returned.

Every other HTTP failure throws `SharingHttpError` with `status` and `code`, a 503 `POLICY_UNAVAILABLE` included. A command with a field its type does not declare is a 400 `INVALID_REQUEST`. All of these are the client's own classes: they are not `instanceof` the classes from the sharing package.

```ts file=authz/sharing-client.ts
import {
	createIdempotencyKey,
	createSharingClient,
	InvalidCursorError,
	SharingHttpError,
} from "@rolebook/client";
import type { ResourceSharing, SharingCommand } from "@rolebook/sharing";
import type { sharing } from "./sharing-module";

// Type-only: the browser bundle gets no server code.
type ProjectResources = typeof sharing extends ResourceSharing<infer R> ? R : never;
type ProjectCommand = SharingCommand<ProjectResources, "project">;

export const sharingClient = createSharingClient<ProjectResources>({ baseUrl: "/api/sharing" });

// One user action: the key and the end date are fixed here, once. A retry resends this object.
export function grantAction(input: {
	readonly projectId: string;
	readonly userId: string;
	readonly role: "editor" | "viewer";
	readonly expiresAt?: Date;
}): ProjectCommand {
	const command: ProjectCommand = {
		kind: "grantRole",
		resource: { type: "project", id: input.projectId },
		subject: { type: "user", id: input.userId },
		role: input.role,
		...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
		idempotencyKey: createIdempotencyKey(),
	};
	return Object.freeze(command);
}

// Answers the result code for the page to show, or "SIGN_IN" when the session is gone.
export async function send(command: ProjectCommand) {
	try {
		return (await sharingClient.execute(command)).code;
	} catch (error) {
		if (error instanceof SharingHttpError && error.status === 401) return "SIGN_IN";
		throw error;
	}
}

// Only the allowed record decides which controls show; the server still checks every action.
export async function projectControls(projectId: string) {
	const result = await sharingClient.permissions({ resource: { type: "project", id: projectId } });
	return result.ok ? result.permissions.allowed : undefined;
}

export async function projectPage(cursor: string | undefined) {
	try {
		return await sharingClient.listAccessible({
			type: "project",
			action: "read",
			limit: 50,
			...(cursor === undefined ? {} : { cursor }),
		});
	} catch (error) {
		// A cursor from another deploy or instance does not open: start again from the first page.
		if (error instanceof InvalidCursorError) {
			return sharingClient.listAccessible({ type: "project", action: "read", limit: 50 });
		}
		throw error;
	}
}
```

An empty page with `exhausted: false` is not the end: request the next page with `nextCursor`.

<!-- /rolebook:requires -->