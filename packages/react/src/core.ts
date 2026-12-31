/**
 * `@rolebook/react/core`: the framework-neutral contract. No React import; safe to load on a
 * server, in a worker, or under another UI framework. The only module-level state is three weak collections:
 * a `WeakSet` of the registries made here, a `WeakMap` from the error of a failed preservation, or from
 * the result of one that found another key stored, to the intent record whose retry window it could not
 * keep (digests, key, times), never a command or a payload, and a `WeakMap` from the intent record given to
 * a preservation to the function that tells whether it must wait.
 */
export {
	ACCESS_LOADING,
	createSharingAccessStore,
	hintsFrom,
	NO_HINTS,
	type SharingAccessState,
	type SharingAccessStore,
	type SharingAccessStoreOptions,
	type SharingActionHints,
	type SharingActionMap,
	type SharingHint,
} from "./core/access.js";
export { AUDIT_LOADING, readAuditPage, type SharingAuditState } from "./core/audit.js";
export { canonicalJson, sha256Hex } from "./core/canonical.js";
export {
	errorCode,
	provesNotApplied,
	type SharingKitAccessDescriptionDetailsResult,
	type SharingKitClient,
	type SharingKitDetailedAccessDescription,
	type SharingKitDetailedAccessMember,
	type SharingKitDetailedPendingInvitation,
} from "./core/client.js";
export { describeOutcome, type OutcomeAnnouncement } from "./core/describe.js";
export {
	SharingCommandError,
	type SharingKitUnavailableCode,
	SharingKitUnavailableError,
} from "./core/errors.js";
export {
	createBrowserIntentStore,
	createMemoryIntentStore,
	createWebStorageIntentStore,
	type IntentLockManager,
	type IntentStore,
	type IntentWebStorage,
} from "./core/intent-store.js";
export {
	type BeginResult,
	createIntentRegistry,
	IDEMPOTENCY_KEY_PATTERN,
	type IntentRecord,
	type IntentRegistry,
	type IntentRegistryOptions,
	type IntentStatus,
	parseIntentRecord,
	type RetryBlockReason,
	retryBlock,
	type RetryWindow,
} from "./core/intents.js";
export {
	createMessageFormatter,
	DEFAULT_MESSAGES,
	failureMessageKey,
	interpolate,
	type SharingMessageFormatter,
	type SharingMessageKey,
	type SharingMessageParams,
	type SharingMessages,
} from "./core/messages.js";
export {
	createSharingMutationRunner,
	type DuplicateRiskAcknowledger,
	type InvitationHandoff,
	type InvitationIssuedCallback,
	type InvitationOutcome,
	type IssuedInvitation,
	type MutationBlockReason,
	type OutcomeResolution,
	type OutcomeResolver,
	type RetryCommandStore,
	type SharingMutationOutcome,
	type SharingMutationRunner,
	type SharingMutationRunnerOptions,
	type UnresolvedIntent,
} from "./core/mutations.js";
export {
	commandFromProjection,
	type IntentIdentity,
	intentIdentity,
	MAX_INVITATION_EMAIL_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
	type ProjectedCommand,
	projectCommand,
	type SharingKitCommand,
	type SharingKitCommandKind,
} from "./core/projection.js";
export {
	baseScopeKey,
	normalizeScope,
	scopeKey,
	type SharingResource,
	type SharingScope,
	type SubjectRef,
} from "./core/scope.js";
