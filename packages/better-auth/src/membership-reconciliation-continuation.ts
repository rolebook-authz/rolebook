import { decimal, opaque, requireFact } from "./membership-reconciliation-layout.js";

// Additional authenticated data for the native cursor codec. Never serialize this
// extension into a position or treat it alone as an authenticated cursor.
type Scope = Readonly<
	{
		deploymentId: string;
		restoreEpoch: string;
		tenantId: string;
		actorId: string;
		counter: string;
		actorGeneration: string;
		request: string;
	} & (
		| { kind: "accessible" | "access" | "owner" | "strict" }
		| { kind: "subject-access"; targetId: string; targetGeneration: string }
		| { kind: "audit"; resourceId: string; incarnation: string }
	)
>;

function scope(value: Scope) {
	const { deploymentId, restoreEpoch, tenantId, actorId, counter, actorGeneration, kind, request } =
		value;
	for (const id of [deploymentId, restoreEpoch, tenantId, actorId, request]) opaque(id);
	decimal(counter, true);
	decimal(actorGeneration);
	const extension = [
		"rolebook/sharing/membership-cursor/v1",
		deploymentId,
		restoreEpoch,
		counter,
		actorGeneration,
	];
	const base = [kind, tenantId, actorId, request];
	if (kind === "subject-access") {
		opaque(value.targetId);
		decimal(value.targetGeneration);
		base.push(value.targetId);
		extension.push(value.targetGeneration);
	} else if (kind === "audit") {
		opaque(value.resourceId);
		opaque(value.incarnation);
		base.push(value.resourceId);
		extension.push(value.incarnation);
	} else requireFact(["accessible", "access", "owner", "strict"].includes(kind));
	return { identity: JSON.stringify([...base, ...extension]), extension: Object.freeze(extension) };
}

export function pinContinuation(preflight: Scope) {
	const pin = scope(preflight);
	let state: "preflight" | "page" | "closed" = "preflight";
	return Object.freeze({
		page(snapshot: Scope) {
			requireFact(state === "preflight", "conflict");
			state = "closed";
			requireFact(scope(snapshot).identity === pin.identity, "conflict");
			state = "page";
			return pin.extension;
		},
		release(fresh: Scope) {
			requireFact(state === "page", "conflict");
			state = "closed";
			requireFact(scope(fresh).identity === pin.identity, "conflict");
		},
	});
}
