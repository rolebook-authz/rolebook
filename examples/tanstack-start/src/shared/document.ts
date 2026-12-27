/** What the browser may know about the document resource: its type, actions and role names. */
export const DOCUMENT_TYPE = "document";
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
