/**
 * `@rolebook/react/admin`: headless, accessible administration components over injected
 * transports. They render what the server answers and never decide anything: the server
 * authorizes every read and every action, and no component here enforces a permission.
 *
 * - `ApprovalInbox`, `AccessExplainer` and `PersonAccessView` are tenant-administration views
 *   (`governance.*`, `guardrails.approvals.*`, `sharing.explain` / `access.explain`,
 *   `access.forPerson`).
 * - `CustomRoleEditor` is an **operator / connector** surface over `customRoles.*`. Tenant actors
 *   must never reach `customRoles.*` (docs/SECURITY_MODEL.md, "Trust boundaries").
 */
export { AccessExplainer, type AccessExplainerProps } from "./admin/AccessExplainer.js";
export { ApprovalInbox, type ApprovalInboxProps } from "./admin/ApprovalInbox.js";
export { CustomRoleEditor, type CustomRoleEditorProps } from "./admin/CustomRoleEditor.js";
export {
	type AdminMessageKey,
	type AdminMessages,
	DEFAULT_ADMIN_MESSAGES,
} from "./admin/messages.js";
export { PersonAccessView, type PersonAccessViewProps } from "./admin/PersonAccessView.js";
export type {
	AccessExplainRequest,
	AccessExplainTransport,
	AdminRef,
	CustomRoleLabel,
	CustomRoleOperatorTransport,
	CustomRolePreviewChange,
	CustomRolePreviewStatus,
	CustomRoleRule,
	CustomRoleSaveInput,
	CustomRoleSetEntry,
	CustomRoleSetFailure,
	CustomRoleSetPreviewResult,
	CustomRoleSetResult,
	CustomRoleSetRoleRef,
	CustomRoleTemplate,
	CustomRoleUsageResult,
	GovernanceCommandKind,
	GovernanceInboxTransport,
	GovernancePublicResult,
	GovernancePublicStatus,
	GovernanceRequestPageResult,
	GovernanceRequestSummary,
	GuardrailHold,
	GuardrailHoldStatus,
	GuardrailHoldTransport,
	PersonAccessTransport,
	SubjectAccessItem,
	SubjectAccessPage,
	SubjectAccessReason,
} from "./admin/types.js";
