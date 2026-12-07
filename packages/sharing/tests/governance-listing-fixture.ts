import { createGovernanceRequestCursorSealer } from "../src/cursors.js";
import type { GovernedSharingListing } from "../src/governance.js";
import { governanceInspectFor } from "../src/sharing.js";

/**
 * A listing configuration for tests that build `createGovernedSharing` directly: no resource type
 * names an explicit `management.governanceInspect`.
 */
export const TEST_GOVERNANCE_LISTING: GovernedSharingListing = Object.freeze({
	cursors: createGovernanceRequestCursorSealer(undefined),
	governanceInspect: governanceInspectFor({}),
});
