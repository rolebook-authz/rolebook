/** What the browser may know about the document resource: its type, actions and role names. */
export const DOCUMENT_TYPE = "document";
/**
 * Whether a document could have this ID. The page checks its URL with the same rule as the server,
 * before it builds a cache key: `scopeKey()` throws for an ID that is too long.
 */
export function isDocumentId(id: unknown): id is string {
	return typeof id === "string" && /^[a-z0-9-]{1,64}$/.test(id);
}
export const SEEDED_DOCUMENT_ID = "launch-plan";
export const DOCUMENT_ACTIONS = { members: "manage_members" } as const;
export const VIEWER_ROLE = { value: "viewer", label: "Viewer" } as const;

export interface DocumentView {
	readonly id: string;
	readonly title: string;
	readonly body: string;
	readonly organization: string;
	/** A hint for the UI. The Sharing API checks every change again. */
	readonly canManage: boolean;
}
