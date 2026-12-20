/** Server-only activation and lifecycle types must be usable from the public root. */
import {
	getRolebookMembership,
	type RolebookAuthLike,
	type RolebookPeerPin,
	type RolebookActivationResult,
	type RolebookLifecycleHooks,
	type RolebookLifecycleApproval,
	type RolebookLifecycleResult,
	type CreatePostgresTenancyBetterAuthSharingOptions,
	type CreateSqliteTenancyBetterAuthSharingOptions,
	type CreateBetterAuthSharingOptions,
} from "../src/index.js";

export async function provision(auth: RolebookAuthLike, lifecycle: RolebookLifecycleHooks) {
	const membership = getRolebookMembership(auth);
	const peer: RolebookPeerPin = await membership.pinPeer(new Headers(), { tenantId: "workspace" });
	const generation: bigint = peer.actorGeneration;
	void generation;
	// @ts-expect-error The current session supplies the actor.
	await membership.pinPeer(new Headers(), { tenantId: "workspace", actor: "claimed" });
	// @ts-expect-error Both modes require a tenant check.
	await membership.pinPeer(new Headers());
	const activation: RolebookActivationResult = await membership.activate({ operationId: "deploy" });
	// @ts-expect-error Offline enrollment is private.
	await membership.enroll();
	// @ts-expect-error Activation requires a stable operation ID.
	await membership.activate({});
	if (activation.status === "refused") return activation.reason;
	// @ts-expect-error The raw reconciliation seal stays private.
	void activation.seal;
	const single = {
		mode: "single",
		tenantId: "workspace",
		activation: activation.activation,
		lifecycle,
	} as const;
	const sqlite: CreateSqliteTenancyBetterAuthSharingOptions["tenancy"] = single;
	const postgres: CreatePostgresTenancyBetterAuthSharingOptions["tenancy"] = {
		...single,
		runtimeRole: "runtime",
	};
	// @ts-expect-error Role grants are PostgreSQL only.
	const mixed: CreateSqliteTenancyBetterAuthSharingOptions["tenancy"] = postgres;
	const organization: CreateBetterAuthSharingOptions["tenancy"] = {
		mode: "organization",
		// @ts-expect-error Organization mode has no deployment marker.
		activation: activation.activation,
	};
	const input = { tenantId: "workspace", subjectId: "subject", operationId: "op" };
	const hold = { ...input, holdId: "hold", reason: "review" };
	const result: RolebookLifecycleResult = await membership.suspend(hold);
	await membership.clearHold(hold);
	await membership.resume(input);
	const retired: RolebookLifecycleResult = await membership.retire(input);
	const evidence: Pick<RolebookLifecycleApproval, "permanentDeparture" | "priorClearanceRevoked"> =
		{
			permanentDeparture: true,
			priorClearanceRevoked: true,
		};
	// @ts-expect-error Only the independent verifier attests permanent departure.
	await membership.retire({ ...input, permanentDeparture: true });
	await membership.readmit(input);
	// @ts-expect-error A suspension records its hold ID and reason.
	await membership.suspend(input);
	return { result, retired, evidence, sqlite, postgres, mixed, organization };
}
