/**
 * Compile-time checks, run by `typecheck:tests`: a team reference cannot be handed to an ownership
 * path, while an ordinary reference still can.
 */
import type {
	MemorySharingSeed,
	OwnerRef,
	SharingCommand,
	SharingResourceConfigurations,
} from "@rolebook/sharing";
import type { InitializePostgresSharingResourceInput } from "@rolebook/sharing-postgres";
import { principalSet, type TeamRef, teamRefsFromIds } from "../src/index.js";

const [team] = teamRefsFromIds(["design"]) as readonly [TeamRef];
const alice = { type: "user", id: "alice" };

type Transfer = Extract<
	SharingCommand<SharingResourceConfigurations>,
	{ readonly kind: "transferOwnership" }
>;
const resource = { type: "project", id: "brand_assets" };

export const toIndividual: Transfer = {
	kind: "transferOwnership",
	resource,
	to: alice,
	idempotencyKey: "k",
};
export const toTeam: Transfer = {
	kind: "transferOwnership",
	resource,
	// @ts-expect-error A team can never own a resource.
	to: team,
	idempotencyKey: "k",
};

export const initializeForTeam: InitializePostgresSharingResourceInput = {
	tenantId: "tenant_a",
	resourceId: "brand_assets",
	// @ts-expect-error A team can never own a resource.
	owner: team,
	actor: alice,
	occurredAt: new Date(),
};

export const seedForTeam: Pick<MemorySharingSeed, "owner"> = {
	// @ts-expect-error A team can never own a resource.
	owner: principalSet({ subject: alice, teams: [team] }).principals[0] as TeamRef,
};

export const ownerRef: OwnerRef = alice;
