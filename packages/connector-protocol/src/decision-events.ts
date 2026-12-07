import { snapshotDecisionEvent } from "@rolebook/core";
import { z } from "zod";
import { OpaqueId, Counter } from "./wire.js";
const Text = z.string().min(1).max(8192);
const Ref = z.strictObject({ type: Text, id: Text });
export const DecisionEventWire = z
	.strictObject({
		schema: z.literal("rolebook/decision-event/v1"),
		version: z.literal(1),
		redactionVersion: z.literal(1),
		decisionId: z.string().regex(/^[0-9a-f]{32}$/),
		tenantId: OpaqueId,
		evaluatedAt: Counter,
		surface: z.enum([
			"core",
			"middleware.hono",
			"middleware.express",
			"middleware.fastify",
			"decision-service",
			"sharing.authorize",
			"sharing.checkDelegated",
			"sharing.execute",
			"sharing.protectedWrite",
		]),
		guarantee: z.enum(["strict", "best-effort"]),
		actor: Ref,
		credentialId: Text.optional(),
		subject: Ref.optional(),
		delegationChain: z
			.array(z.strictObject({ grantId: Text, incarnation: Text, revision: z.int().positive() }))
			.optional(),
		operation: z.string().max(257),
		field: Text.optional(),
		resource: Ref.optional(),
		policyVersion: Text.optional(),
		policyDigest: Text.optional(),
		outcome: z.enum(["allowed", "denied", "unavailable"]),
		code: Text,
		matched: z
			.strictObject({
				effect: z.enum(["allow", "deny"]),
				role: Text,
				ruleId: Text.optional(),
				via: Ref.optional(),
			})
			.optional(),
		allowlistedAttributes: z
			.record(OpaqueId, z.union([z.string(), z.number(), z.boolean(), z.null()]))
			.optional(),
	})
	.refine((event) => {
		try {
			snapshotDecisionEvent(event);
			return true;
		} catch {
			return false;
		}
	}, "Invalid decision event");
export type DecisionEventWire = z.infer<typeof DecisionEventWire>;
export const DecisionBatch = z
	.strictObject({
		type: z.literal("decision.batch"),
		v: z.literal(1),
		batchId: OpaqueId,
		tenantId: OpaqueId,
		events: z.array(DecisionEventWire).min(1).max(500),
		droppedSinceLastBatch: Counter,
	})
	.superRefine((batch, ctx) => {
		if (batch.events.some((e) => e.tenantId !== batch.tenantId))
			ctx.addIssue({ code: "custom", message: "Batch tenant mismatch" });
	});
export const DecisionAck = z.strictObject({
	type: z.literal("decision.ack"),
	v: z.literal(1),
	batchId: OpaqueId,
});
export const DecisionNack = z.strictObject({
	type: z.literal("decision.nack"),
	v: z.literal(1),
	batchId: OpaqueId,
	reason: z.enum(["not_primary", "invalid", "unsupported"]),
});
