declare interface AppSession {
	readonly userId: string;
	readonly tenantId: string;
}
declare function getSession(request: Request): Promise<AppSession | null>;
declare interface AssignmentRow {
	role: string;
	scope_type: string;
	scope_id: string;
	applies_to: "self" | "descendants";
	created_at: Date;
}
declare function loadAssignmentRows(input: {
	tenantId: string;
	userId: string;
}): Promise<AssignmentRow[]>;
declare interface ProjectRow {
	id: string;
	workspace_id: string;
	owner_id: string;
	status: string;
	title: string;
}
declare function loadProjectRow(input: {
	tenantId: string;
	id: string;
}): Promise<ProjectRow | undefined>;
declare function updateProjectTitle(input: {
	tenantId: string;
	id: string;
	title: string;
}): Promise<void>;
declare function deliverInvitation(input: {
	readonly tenantId: string;
	readonly projectId: string;
	readonly invitationId: string;
	readonly recipientUserId: string;
	readonly token: string;
}): Promise<void>;
declare const executor: import("@rolebook/sharing-postgres").ParameterizedSqlExecutor;
declare const betterAuthDirectory: import("@rolebook/sharing-better-auth").BetterAuthDirectoryReader;
declare const clerkDirectory: import("@rolebook/sharing-clerk").ClerkDirectoryReader;
declare const workosDirectory: import("@rolebook/sharing-workos").WorkOSDirectoryReader;
