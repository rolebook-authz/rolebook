import {
	isolatesAuditHistory,
	pagesAuditHistory,
	readsAuditHistoryForInspectors,
} from "./cases/audit.js";
import { describesAccessForInspectors, listsPendingInvitations } from "./cases/describe.js";
import {
	looksUpExecutionOutcomes,
	lookupNeverReportsAbsenceAsProof,
} from "./cases/execution-lookup.js";
import {
	carriesInvitationMembershipExpiry,
	changesMembershipExpiry,
	excludesExpiredMemberships,
	keepsLiveTimeLimitedMembershipOnRegrant,
	refusesPastMembershipExpiry,
	replacesExpiredMemberships,
	revokesExpiredMemberships,
	storesAndExpiresTimeLimitedGrant,
} from "./cases/expiry.js";
import {
	failsClosedOnNonBooleanFactRevalidation,
	failsClosedOnNonBooleanFenceResults,
} from "./cases/fences.js";
import { scopesAuditHistoryToIncarnation } from "./cases/incarnation.js";
import {
	consumesInvitationWithoutChangingMemberRole,
	enforcesInvitationLifecycle,
	fencesInvitationRecipientAtTheAdapter,
	matchesEmailInvitationRecipients,
	scopesInvitationsToTheirResource,
	validatesInvitationRecipients,
} from "./cases/invitations.js";
import { failsClosedAfterDeletionAndMove } from "./cases/lifecycle.js";
import { isolatesListAccessCursors, listsWhatPermissionsEvaluates } from "./cases/list-access.js";
import {
	listsExactlyWhatRolebookAllows,
	paginatesAccessibleResources,
	rejectsMalformedListingCursors,
} from "./cases/listing.js";
import {
	commitsOneConcurrentMutation,
	distinguishesDuplicateAndOwnerGrants,
	revokesMembershipImmediately,
} from "./cases/membership.js";
import { blocksSelfPromotion, preservesSingleOwner } from "./cases/ownership.js";
import { decidesEveryActionInOneRead } from "./cases/permissions.js";
import {
	previewsExpiredMemberChanges,
	previewsInvitationRevocationAndRefusals,
	previewsMemberTransitionsOnStoredState,
	previewsSelfTransferAsNoOp,
} from "./cases/preview.js";
import {
	failsClosedWhenRequiredSubjectLosesEligibility,
	projectsDirectMembershipsBySubject,
} from "./cases/reads.js";
import { prunesSettledRecords } from "./cases/retention.js";
import {
	keepsWorkspaceMembershipOutOfResourceAccess,
	rejectsIneligibleOutsider,
	tenantScopesEveryOperation,
} from "./cases/tenancy.js";
import type { SharingAdapterContractCase, SharingAdapterContractFactory } from "./fixtures.js";
import type { ContractCaseDefinition } from "./support.js";

export type {
	SharingAdapterContractCase,
	SharingAdapterContractFactory,
	SharingAdapterContractFixture,
	SharingAdapterContractMembership,
	SharingAdapterContractSubject,
} from "./fixtures.js";
export {
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "./fixtures.js";

/**
 * Every case, in the order the contract has always run and named them. Cases added later are
 * appended, so an adapter suite's existing positions and names are stable.
 */
const contractCases: readonly ContractCaseDefinition[] = [
	projectsDirectMembershipsBySubject,
	failsClosedWhenRequiredSubjectLosesEligibility,
	tenantScopesEveryOperation,
	keepsWorkspaceMembershipOutOfResourceAccess,
	rejectsIneligibleOutsider,
	blocksSelfPromotion,
	preservesSingleOwner,
	consumesInvitationWithoutChangingMemberRole,
	distinguishesDuplicateAndOwnerGrants,
	commitsOneConcurrentMutation,
	validatesInvitationRecipients,
	enforcesInvitationLifecycle,
	revokesMembershipImmediately,
	failsClosedAfterDeletionAndMove,
	failsClosedOnNonBooleanFenceResults,
	paginatesAccessibleResources,
	rejectsMalformedListingCursors,
	scopesInvitationsToTheirResource,
	fencesInvitationRecipientAtTheAdapter,
	matchesEmailInvitationRecipients,
	failsClosedOnNonBooleanFactRevalidation,
	excludesExpiredMemberships,
	replacesExpiredMemberships,
	changesMembershipExpiry,
	refusesPastMembershipExpiry,
	carriesInvitationMembershipExpiry,
	revokesExpiredMemberships,
	listsPendingInvitations,
	describesAccessForInspectors,
	decidesEveryActionInOneRead,
	pagesAuditHistory,
	readsAuditHistoryForInspectors,
	storesAndExpiresTimeLimitedGrant,
	keepsLiveTimeLimitedMembershipOnRegrant,
	isolatesAuditHistory,
	scopesAuditHistoryToIncarnation,
	listsExactlyWhatRolebookAllows,
	prunesSettledRecords,
	looksUpExecutionOutcomes,
	lookupNeverReportsAbsenceAsProof,
];

/**
 * Portable security contract for a SharingAdapter. Each returned case creates fresh storage;
 * consumers register it with their own test runner. The suite intentionally relies only on
 * the public sharing and adapter APIs, including direct conditional-mutation and lifecycle seams.
 */
export function sharingAdapterContract(
	factory: SharingAdapterContractFactory,
): readonly SharingAdapterContractCase[] {
	return Object.freeze(
		contractCases.map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}

/**
 * The `listAccess()` contract for a storage adapter, kept apart from `sharingAdapterContract` so
 * that suite's cases, positions, and count stay as they are. It takes the same factory. Each case
 * builds its own sharing instance over the fixture's `adapter` and `now()` (with a policy of its
 * own, an identity adapter that reports a team and assignments, and a configured listing cursor
 * key), seeds through `seed` and `seedInTenant`, and judges every page against `permissions()`.
 * It needs the fixture to store a membership whose subject is `{ type: "team", ... }`.
 */
export function sharingListAccessContract(
	factory: SharingAdapterContractFactory,
): readonly SharingAdapterContractCase[] {
	return Object.freeze(
		[listsWhatPermissionsEvaluates, isolatesListAccessCursors].map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}

/**
 * The `previewCommand` stored-state contract, kept apart from `sharingAdapterContract` so that
 * suite's cases, positions, and count stay as they are. It takes the same factory. Each case
 * previews a fresh command on one seeded resource and executes the same command on an
 * identically seeded twin, requiring the same answer and an untouched preview resource.
 */
export function sharingPreviewContract(
	factory: SharingAdapterContractFactory,
): readonly SharingAdapterContractCase[] {
	return Object.freeze(
		[
			previewsMemberTransitionsOnStoredState,
			previewsExpiredMemberChanges,
			previewsSelfTransferAsNoOp,
			previewsInvitationRevocationAndRefusals,
		].map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}

export {
	type SharingListAccessScopeFactory,
	type SharingListAccessScopeFixture,
	sharingListAccessScopeContract,
} from "./cases/list-access-scope.js";

export { customRolesContract, policyStoreContract, policyVersionsContract } from "./policy.js";
export type {
	PolicyContractCase,
	PolicyStoreContractFactory,
	PolicyStoreContractFixture,
	PolicyVersionsContractFactory,
	PolicyVersionsContractFixture,
} from "./policy-fixtures.js";
export { policyContractPolicies } from "./policy-fixtures.js";
export {
	protectedWriteDecisionFixtures,
	protectedWriteHistoryRequirements,
	protectedWritePolicy,
} from "./protected-write-fixtures.js";
export type {
	SharingTeamsContractFactory,
	SharingTeamsContractFixture,
	SharingTeamsContractRole,
} from "./teams.js";
export {
	sharingTeamsContract,
	sharingTeamsContractRoles,
	sharingTeamsContractSubjects,
	sharingTeamsContractTeams,
	sharingTeamsContractTenants,
} from "./teams.js";
export { managedWritePolicy, managedWriteDecisionFixtures } from "./managed-write-fixtures.js";

export { documentWorkload, auditDocumentWorkload } from "./document-workload.js";
export type {
	DocumentObservation,
	ListingObservation,
	HistoryObservation,
	DocumentEvidence,
} from "./document-workload.js";

export {
	documentLifecycleWorkload,
	collectDocumentLifecycleEvidence,
	auditDocumentLifecycleWorkload,
} from "./document-lifecycle.js";
export type {
	DocumentLifecycleState,
	DocumentLifecycleEvidence,
	DocumentLifecycleDriver,
} from "./document-lifecycle.js";
export {
	documentMoveWorkload,
	collectDocumentMoveEvidence,
	collectDocumentMoveRunEvidence,
	auditDocumentMoveWorkload,
	type DocumentMoveInput,
	type DocumentMoveState,
	type DocumentOperatorAction,
	type DocumentMoveDriver,
	type DocumentMoveEvidence,
	type DocumentMoveRunEvidence,
	type DocumentRecoverySnapshot,
} from "./document-moves.js";

export {
	sharingInheritanceContract,
	sharingInheritanceContractCommands,
	sharingInheritanceContractIdentityAssignments,
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
	sharingInheritanceContractRoots,
	sharingInheritanceContractSubjects,
	sharingInheritanceContractTenants,
	sharingInheritanceRefusalContract,
	type SharingInheritanceContractCase,
	type SharingInheritanceContractFactory,
	type SharingInheritanceContractFixture,
} from "./inheritance.js";

export { sharingOwnerInventoryContract } from "./owner-inventory.js";
