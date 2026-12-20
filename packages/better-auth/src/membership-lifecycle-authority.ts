import { types } from "node:util";
import { elements } from "./membership-binding-config.js";
import { digest, max, opaque, requireFact } from "./membership-reconciliation-layout.js";
import type {
	Action,
	Request,
	RolebookLifecycleContext,
	RolebookLifecycleHooks,
	RolebookLifecycleApproval,
} from "./tenancy-lifecycle-types.js";
export type * from "./tenancy-lifecycle-types.js";

export function captureLifecycleHooks(input: RolebookLifecycleHooks): RolebookLifecycleHooks {
	const hooks = capture(input, ["verify", "invalidateSessions"]);
	for (const fn of Object.values(hooks))
		if (typeof fn !== "function" || types.isProxy(fn))
			throw new TypeError("Invalid lifecycle hook");
	return hooks as unknown as RolebookLifecycleHooks;
}
function capture(input: unknown, keys: string[]) {
	const fail = () => new TypeError("Invalid membership lifecycle input");
	if (
		!input ||
		typeof input !== "object" ||
		types.isProxy(input) ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
		Reflect.ownKeys(input).length !== keys.length
	)
		throw fail();
	const data: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		const d = Object.getOwnPropertyDescriptor(input, key);
		if (!d || !("value" in d)) throw fail();
		data[key] = d.value;
	}
	return Object.freeze(data);
}
export function captureLifecycleRequest(action: Action, input: unknown): Request {
	const data = capture(input, [
		"tenantId",
		"subjectId",
		"operationId",
		...(action === "suspend" || action === "clearHold" ? ["holdId", "reason"] : []),
	]);
	for (const value of Object.values(data)) opaque(value);
	return Object.freeze({ ...data, action }) as Request;
}
export async function approval(hooks: RolebookLifecycleHooks, ctx: RolebookLifecycleContext) {
	const value = await hooks.verify(ctx);
	requireFact(
		value &&
			typeof value === "object" &&
			!types.isProxy(value) &&
			(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null),
		"authorization_required",
	);
	// Inherited values, getters and proxies cannot stand in for attested evidence.
	const fields: Record<string, unknown> = Object.create(null);
	for (const key of Reflect.ownKeys(value)) {
		const d = Object.getOwnPropertyDescriptor(value, key);
		requireFact(typeof key === "string" && d && "value" in d, "authorization_required");
		fields[key] = d.value;
	}
	const a = fields as unknown as RolebookLifecycleApproval;
	const {
		actor,
		actorGeneration,
		proof,
		verified,
		independentIdentity,
		authorityComplete,
		approvedReason,
		suspensionOnly,
		continuous,
		sessionsInvalidated,
		freshAuthorization,
		ownershipResolved,
	} = a;
	requireFact(
		suspensionOnly === undefined || (suspensionOnly === true && ctx.action === "suspend"),
		"authorization_required",
	);
	opaque(actor);
	opaque(proof);
	const aliases = elements(a.targetAliases, 256),
		sources = elements(a.authoritySources, 1024);
	requireFact(
		verified === true &&
			independentIdentity === true &&
			authorityComplete === true &&
			aliases &&
			sources &&
			typeof actorGeneration === "bigint" &&
			actorGeneration > 0n &&
			actorGeneration <= max,
		"authorization_required",
	);
	for (const id of [...aliases, ...sources]) opaque(id);
	const targets = new Set([ctx.subjectId, ...aliases]);
	requireFact(
		!targets.has(actor) && !sources.some((id) => targets.has(id)),
		"authorization_required",
	);
	if ("reason" in ctx) requireFact(approvedReason === ctx.reason, "authorization_required");
	if (ctx.action === "resume")
		requireFact(continuous === true && sessionsInvalidated === true, "authorization_required");
	if (ctx.action === "readmit")
		requireFact(
			freshAuthorization === true && ownershipResolved === true,
			"authorization_required",
		);
	if (ctx.action === "retire")
		requireFact(
			a.permanentDeparture === true && ownershipResolved === true,
			"authorization_required",
		);
	requireFact(
		a.priorClearanceRevoked === undefined ||
			(ctx.action === "clearHold" && a.priorClearanceRevoked === true),
		"authorization_required",
	);
	const fingerprint = digest("lifecycle", [
		suspensionOnly ? "operator" : "peer",
		ctx.deploymentId,
		ctx.restoreEpoch,
		...(a.priorClearanceRevoked ? ["revoked"] : []),
		ctx.action,
		ctx.operationId,
		ctx.tenantId,
		ctx.subjectId,
		String(ctx.expectedGeneration),
		ctx.oldM,
		ctx.oldU,
		ctx.nextM,
		ctx.nextU,
		String(ctx.epoch),
		"reason" in ctx ? ctx.reason : null,
		"holdId" in ctx ? ctx.holdId : null,
		...ctx.holds.flatMap((h) => [h.holdId, h.reason, h.clearedBy, String(h.generation), h.proof]),
		actor,
		String(actorGeneration),
		proof,
		JSON.stringify(aliases),
		JSON.stringify(sources),
	]);
	return Object.freeze({
		actor,
		actorGeneration,
		proof,
		priorClearanceRevoked: a.priorClearanceRevoked === true,
		fingerprint:
			ctx.action === "readmit" || ctx.action === "retire" ? `readmit.${fingerprint}` : fingerprint,
		suspensionOnly: suspensionOnly === true,
		sessionsInvalidated: sessionsInvalidated === true,
	});
}
