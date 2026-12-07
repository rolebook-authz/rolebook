const hops = { type: "integer", minimum: 0, maximum: 1 };
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const instant = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const cursor = { type: "string", minLength: 1, maxLength: 512 };
const permission = { type: "string", minLength: 1, maxLength: 129 };
const field = { type: "string", minLength: 1, maxLength: 512 };
const opaqueId = { type: "string", minLength: 1, maxLength: 128 };
function ref(name: string) {
	return { $ref: `#/components/schemas/${name}` };
}

export const delegationSchemas = {
	GrantSelector: {
		type: "object",
		additionalProperties: false,
		required: ["grantId", "representedSubject", "audience"],
		properties: {
			grantId: opaqueId,
			representedSubject: ref("Ref"),
			audience: opaqueId,
		},
	},
	GrantFields: {
		type: "object",
		additionalProperties: false,
		required: ["resourceWide"],
		properties: {
			resourceWide: { type: "boolean" },
			exact: { type: "array", minItems: 0, maxItems: 64, items: field },
		},
	},
	GrantOperation: {
		type: "object",
		additionalProperties: false,
		required: ["profile", "permission", "fields"],
		properties: {
			profile: {
				type: "string",
				enum: [
					"check",
					"protected.update",
					"managed.update",
					"managed.updates",
					"managed.delete",
					"managed.move",
				],
			},
			permission,
			fields: ref("GrantFields"),
		},
	},
	GrantAnchor: {
		type: "object",
		additionalProperties: false,
		required: ["resource", "incarnationId", "appliesTo"],
		properties: {
			resource: ref("Ref"),
			incarnationId: opaqueId,
			appliesTo: { type: "string", enum: ["self", "descendants"] },
		},
	},
	GrantBounds: {
		type: "object",
		additionalProperties: false,
		required: ["operations", "modes", "anchors", "notBefore", "expiresAt"],
		properties: {
			operations: { type: "array", minItems: 1, maxItems: 32, items: ref("GrantOperation") },
			modes: {
				type: "array",
				minItems: 1,
				maxItems: 2,
				items: { type: "string", enum: ["check", "write"] },
			},
			anchors: { type: "array", minItems: 1, maxItems: 16, items: ref("GrantAnchor") },
			notBefore: instant,
			expiresAt: instant,
		},
	},
	GrantChainEntry: {
		type: "object",
		additionalProperties: false,
		required: ["id", "incarnation", "revision", "expiresAt"],
		properties: {
			id: opaqueId,
			incarnation: opaqueId,
			revision: revision,
			expiresAt: instant,
		},
	},
	GrantWitness: {
		type: "object",
		additionalProperties: false,
		required: ["schema", "chain", "chainExpiresAt"],
		properties: {
			schema: { type: "string", enum: ["rolebook/delegation-witness/v1"] },
			chain: { type: "array", minItems: 1, maxItems: 2, items: ref("GrantChainEntry") },
			chainExpiresAt: instant,
		},
	},
	GrantSummary: {
		type: "object",
		additionalProperties: false,
		required: ["id", "representedSubject", "issuer", "delegate", "revision", "expiresAt", "status"],
		properties: {
			id: opaqueId,
			representedSubject: ref("Ref"),
			issuer: ref("Ref"),
			delegate: ref("Ref"),
			revision: revision,
			expiresAt: instant,
			status: { type: "string", enum: ["active", "scheduled", "expired", "revoked"] },
		},
	},
	DelegatedCheckRequest: {
		type: "object",
		additionalProperties: false,
		required: ["dispatch", "permission", "resource"],
		properties: {
			dispatch: ref("GrantSelector"),
			permission,
			resource: ref("Ref"),
			field,
		},
	},
	DelegatedIssueRootRequest: {
		type: "object",
		additionalProperties: false,
		required: ["delegate", "audience", "bounds", "maxOnwardHops", "idempotencyKey"],
		properties: {
			delegate: ref("Ref"),
			audience: opaqueId,
			bounds: ref("GrantBounds"),
			maxOnwardHops: hops,
			idempotencyKey: opaqueId,
		},
	},
	DelegatedIssueChildRequest: {
		type: "object",
		additionalProperties: false,
		required: ["parentGrantId", "delegate", "bounds", "idempotencyKey"],
		properties: {
			parentGrantId: opaqueId,
			delegate: ref("Ref"),
			bounds: ref("GrantBounds"),
			idempotencyKey: opaqueId,
		},
	},
	DelegatedNarrowRequest: {
		type: "object",
		minProperties: 3,
		additionalProperties: false,
		required: ["grantId", "expectedRevision"],
		properties: {
			grantId: opaqueId,
			expectedRevision: revision,
			bounds: ref("GrantBounds"),
			maxOnwardHops: hops,
		},
	},
	DelegatedRevokeRequest: {
		type: "object",
		additionalProperties: false,
		required: ["grantId"],
		properties: {
			grantId: opaqueId,
		},
	},
	DelegatedListGrantsRequest: {
		type: "object",
		additionalProperties: false,
		required: ["role", "limit"],
		properties: {
			role: { type: "string", enum: ["representedSubject", "issuer"] },
			includeRevoked: { type: "boolean" },
			includeExpired: { type: "boolean" },
			limit: { type: "integer", minimum: 1, maximum: 200 },
			cursor,
		},
	},
	DelegatedResolveOutcomeRequest: {
		type: "object",
		additionalProperties: false,
		required: ["attemptHandle", "intent"],
		properties: {
			attemptHandle: { type: "string", minLength: 1, maxLength: 22000 },
			intent: {},
		},
	},
	DelegatedAllowed: {
		type: "object",
		additionalProperties: false,
		required: ["code"],
		properties: {
			code: { type: "string", enum: ["ALLOWED"] },
			witness: ref("GrantWitness"),
		},
	},
	DelegatedDenied: {
		type: "object",
		additionalProperties: false,
		required: ["code"],
		properties: {
			code: { type: "string", enum: ["REFUSED", "UNAVAILABLE"] },
		},
	},
	GrantApplied: {
		type: "object",
		additionalProperties: false,
		required: ["ok", "code", "grantId"],
		properties: {
			ok: { type: "boolean", const: true },
			code: { type: "string", enum: ["APPLIED", "ALREADY_APPLIED"] },
			grantId: opaqueId,
		},
	},
	GrantRejected: {
		type: "object",
		additionalProperties: false,
		required: ["ok", "code"],
		properties: {
			ok: { type: "boolean", const: false },
			code: { type: "string", enum: ["REFUSED", "UNAVAILABLE", "INVALID_REQUEST", "CONFLICT"] },
		},
	},
	GrantPage: {
		type: "object",
		additionalProperties: false,
		required: ["ok", "grants"],
		properties: {
			ok: { type: "boolean", const: true },
			grants: { type: "array", minItems: 0, maxItems: 200, items: ref("GrantSummary") },
			nextCursor: cursor,
		},
	},
	AttemptReceipt: {
		type: "object",
		additionalProperties: false,
		required: ["status", "receipt"],
		properties: {
			status: { type: "string", enum: ["receipt"] },
			receipt: {},
		},
	},
	AttemptOutcome: {
		type: "object",
		additionalProperties: false,
		required: ["status"],
		properties: {
			status: { type: "string", enum: ["void", "conflict", "unknown", "unavailable"] },
		},
	},
	DelegatedCheckResult: { oneOf: [ref("DelegatedAllowed"), ref("DelegatedDenied")] },
	GrantWriteResult: { oneOf: [ref("GrantApplied"), ref("GrantRejected")] },
	GrantListResult: { oneOf: [ref("GrantPage"), ref("GrantRejected")] },
	AttemptResult: { oneOf: [ref("AttemptReceipt"), ref("AttemptOutcome")] },
} as const;
