/**
 * `@rolebook/react`: React bindings over the headless contract in `@rolebook/react/core`, which
 * this entry re-exports. React is a peer dependency; nothing here runs at import time.
 */
export * from "./core.js";
export { ConfirmDialog, type ConfirmDialogProps, useAnnouncer } from "./react/a11y.js";
export { AuditLog, type AuditLogProps } from "./react/AuditLog.js";
export {
	type DirectoryEntry,
	type DirectorySearch,
	type SharingContextValue,
	SharingProvider,
	type SharingProviderProps,
	useSharingContext,
} from "./react/context.js";
export {
	type SharingMutations,
	useAuditLog,
	useOffered,
	useSharingAccess,
	useSharingMessages,
	useSharingMutations,
} from "./react/hooks.js";
export { IntentPanel, type IntentPanelProps } from "./react/IntentPanel.js";
export { InviteMember, type InviteMemberProps } from "./react/InviteMember.js";
export { MembersList, type MembersListProps, type RoleOption } from "./react/MembersList.js";
export { OwnershipTransfer, type OwnershipTransferProps } from "./react/OwnershipTransfer.js";
