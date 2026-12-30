import type { Frame } from "../src/frames.js";
export const time = "2026-11-01T12:00:00.000Z";
export const hash = "0".repeat(64);
export const ref = { type: "document", id: "doc_one" };
export const person = {
	subject: { type: "user", id: "usr_dana" },
	kind: "person" as const,
	name: "Dana Lee",
};
export const item = { resource: ref, name: "Roadmap", path: [] };
export const document = {
	format: "rolebook.roles/1" as const,
	roles: {
		viewer: {
			label: "Viewer",
			scope: "document",
			rules: [{ effect: "allow" as const, permission: "document:read" }],
		},
	},
};
export const guardrails = {
	format: "rolebook.guardrails/1" as const,
	policies: [
		{
			id: "prod-deploys",
			name: "Production deploys need approval",
			status: "enforced" as const,
			revision: 1,
			when: [
				{ field: "permission", operator: "matches" as const, values: ["service:deploy"] },
				{ field: "scope.environment", operator: "isAnyOf" as const, values: ["production"] },
			],
			effect: {
				type: "requireApproval" as const,
				approvers: [{ type: "team", id: "security" }],
				requestTtlSeconds: 900,
				grantTtlSeconds: 900,
			},
			except: [
				{
					id: "incident",
					label: "During a SEV1 incident",
					enabled: true,
					when: [{ field: "context.incident", operator: "isAnyOf" as const, values: ["sev1"] }],
					notify: "#incidents",
				},
			],
		},
	],
};
export const role = {
	label: "custom:reader",
	resourceType: "document",
	name: "Reader",
	template: "viewer",
	rules: document.roles.viewer.rules,
	revision: 1,
	expectedRevision: 0,
	available: true,
};
export const schema = {
	app: { name: "Example" },
	policySource: "console" as const,
	tenantLabel: { singular: "Customer", plural: "Customers" },
	policyResources: { document: { actions: ["read"] } },
	resourceTypes: [
		{
			type: "document",
			label: "Document",
			pluralLabel: "Documents",
			actions: [{ key: "read", permission: "document:read", label: "Read" }],
			memberRoles: [{ key: "viewer", role: "viewer", label: "Viewer" }],
			ownershipRole: "viewer",
			management: { members: "read", invitations: "read", ownership: "read", inspect: "read" },
		},
	],
	subjectTypes: [{ type: "user", kind: "person" as const, label: "Person" }],
	facts: [],
};
export const change = {
	kind: "grantRole" as const,
	resource: ref,
	subject: person.subject,
	role: "viewer",
};
export const event = {
	id: "evt_1",
	tenantId: "ws_1",
	resourceType: ref.type,
	resourceId: ref.id,
	actor: person.subject,
	action: "member.granted" as const,
	occurredAt: time,
};
export const auditEvent = { ...event, id: `evt_${"0a".repeat(16)}` };
export const impact = {
	scanned: { memberships: 0, mappedRolePeople: 0, truncated: false },
	peopleGaining: 0,
	peopleLosing: 0,
	changes: [],
	people: [],
};
const impactV2 = {
	...impact,
	version: 2,
	scanned: { sampledPairs: 1, roleMemberships: 2, truncated: false },
	peopleLosing: 1,
	membershipsGaining: 0,
	membershipsLosing: 2,
	changes: [
		{
			direction: "lose",
			permission: "document:read",
			people: 1,
			memberships: 2,
			items: 1,
			examples: [],
		},
	],
};
export const commandExamples = {
	"directory.listCustomers": {
		params: { limit: 100 },
		result: {
			items: [{ tenantId: "ws_1", name: "Example", consoleEnabled: true }],
			nextCursor: null,
		},
	},
	"directory.getCustomer": {
		params: { tenantId: "ws_1" },
		result: { customer: { tenantId: "ws_1", name: "Example", consoleEnabled: true } },
	},
	"directory.searchPeople": {
		params: { tenantId: "ws_1", query: "Dana", limit: 50 },
		result: { items: [person] },
	},
	"directory.getPeople": {
		params: { tenantId: "ws_1", subjects: [person.subject] },
		result: { items: [person] },
	},
	"directory.listResources": {
		params: { tenantId: "ws_1", type: "document", limit: 100 },
		result: { items: [item], nextCursor: null },
	},
	"access.describe": {
		params: { tenantId: "ws_1", resource: ref },
		result: {
			access: {
				resource: ref,
				sharingRevision: "1",
				owner: { subject: person.subject, createdAt: time, createdBy: person.subject },
				members: [],
			},
			item,
			people: { "user:usr_dana": person },
		},
	},
	"access.describe.v2": {
		params: { tenantId: "ws_1", resource: ref },
		result: {
			version: 2,
			access: {
				resource: ref,
				sharingRevision: "1",
				owner: { subject: person.subject, createdAt: time, createdBy: person.subject },
				members: [],
				inherited: [
					{
						from: { type: "folder", id: "folder_one" },
						depth: 1,
						subject: person.subject,
						role: "custom:reader",
						roleUnavailable: true,
						expiresAt: time,
					},
				],
			},
			item,
			people: {},
		},
	},
	"access.forPerson": {
		params: { tenantId: "ws_1", subject: person.subject, type: "document", limit: 50 },
		result: {
			person,
			eligible: true,
			items: [{ item, allowed: { read: true }, reasons: [{ kind: "owner" }] }],
			people: {},
			nextCursor: null,
		},
	},
	"access.forPerson.v2": {
		params: { tenantId: "ws_1", subject: person.subject, type: "document", limit: 50 },
		result: {
			version: 2,
			person,
			eligible: true,
			items: [{ item, allowed: { read: true }, reasons: [{ kind: "other" }] }],
			people: {},
			nextCursor: null,
		},
	},
	"access.explain": {
		params: { tenantId: "ws_1", subject: person.subject, resource: ref, action: "read" },
		result: {
			allowed: true,
			code: "ALLOWED",
			reason: "owner",
			permission: "document:read",
			reasons: [{ kind: "owner" }],
			trace: [],
			traceTruncated: false,
		},
	},
	"access.previewChange": {
		params: { tenantId: "ws_1", change },
		result: {
			person,
			before: { role: null, allowed: {} },
			after: { role: "viewer", allowed: { read: true } },
			otherAccess: [],
			warnings: [],
			people: {},
		},
	},
	"policy.preview": { params: { document }, result: impact },
	"policy.preview.v2": { params: { document }, result: impactV2 },
	"tenantRoles.preview": { params: { tenantId: "ws_1", roles: [role] }, result: impact },
	"tenantRoles.preview.v2": { params: { tenantId: "ws_1", roles: [role] }, result: impactV2 },
	"tenantRoles.usage": {
		params: { tenantId: "ws_1", roles: [{ resourceType: "document", label: "custom:reader" }] },
		result: {
			usage: [{ resourceType: "document", label: "custom:reader", memberships: 0, invitations: 0 }],
		},
	},
	"governance.listRequests": {
		params: { tenantId: "ws_1", status: ["PENDING"], limit: 25 },
		result: {
			status: "OK",
			items: [
				{
					requestId: "req_1",
					commandKind: "grantRole",
					resource: ref,
					status: "PENDING",
					createdAt: 1_700_000_000_000,
					expiresAt: 1_700_000_600_000,
					requester: person.subject,
					approvalCount: 0,
					threshold: 1,
				},
			],
			nextCursor: null,
			exhausted: true,
		},
	},
	"delegation.listGrants": {
		params: { tenantId: "ws_1", role: "issuer", limit: 25 },
		result: {
			grants: [
				{
					id: "grant_1",
					representedSubject: person.subject,
					issuer: person.subject,
					delegate: { type: "agent", id: "agent_1" },
					revision: 1,
					expiresAt: 1_700_000_600_000,
					status: "active",
				},
			],
			nextCursor: null,
		},
	},
	"audit.list": {
		params: {
			tenantId: "ws_1",
			resourceType: "document",
			range: { from: "2026-10-01T00:00:00Z", to: "2026-11-02T00:00:00.000001Z" },
			order: "asc" as const,
			resourceId: ref.id,
			authorizationId: "authz_1",
			cursor: "c2VhbGVkLTE",
			limit: 100,
		},
		result: { events: [auditEvent], nextCursor: "c2VhbGVkLTI", exhausted: false as const },
	},
	"command.lookup": {
		params: { commandId: "cmd_1", tenantId: "ws_1", resource: ref, executeExpiresAt: time },
		result: { found: false, definitive: false },
	},
	"sharing.execute": {
		params: { tenantId: "ws_1", change },
		result: { mutation: { ok: true, code: "APPLIED", sharingRevision: "1" } },
	},
	"policy.activate": { params: { number: 1, hash, document }, result: { number: 1, hash } },
	"guardrails.activate": {
		params: { number: 1, hash, document: guardrails },
		result: { number: 1, hash },
	},
	"tenantRoles.set": {
		params: { tenantId: "ws_1", revision: 1, hash, roles: [role] },
		result: {
			tenantId: "ws_1",
			revision: 1,
			hash,
			roles: [{ resourceType: "document", label: "custom:reader", revision: 1 }],
		},
	},
};
export const hello = {
	type: "hello" as const,
	v: 1 as const,
	environmentId: "env_test",
	serviceKey: "test_key",
	instanceId: "instance_one",
	connector: { name: "Test", version: "1.0.0" },
	runtime: "bun",
	capabilities: ["sharing.execute" as const],
	schema,
	activePolicy: null,
	tenantRoles: {},
	highestAppliedSeq: 0,
	signingKids: ["sk_test"],
	clock: time,
};
export const envelope = {
	type: "command" as const,
	v: 1 as const,
	id: "cmd_1",
	commandId: "cmd_1",
	environmentId: "env_test",
	seq: 1,
	issuedAt: time,
	expiresAt: "2026-11-01T12:01:00.000Z",
	kid: "sk_test",
	name: "sharing.execute" as const,
	params: commandExamples["sharing.execute"].params,
	sig: "a".repeat(86),
};
/** A connector that offers guardrails reports the set it runs, or null before the first one. */
export const guardedHello = {
	...hello,
	capabilities: ["sharing.execute" as const, "guardrails" as const],
	activeGuardrails: { number: 1, hash },
};
export const helloOk = {
	type: "hello.ok" as const,
	v: 1 as const,
	sessionId: "csn_1",
	serverTime: time,
	heartbeatMs: 20000 as const,
	primary: true,
	desiredPolicy: null,
	signingKeys: [{ kid: "sk_test", status: "active" as const }],
};
export const frames: Frame[] = [
	hello,
	guardedHello,
	helloOk,
	{ ...helloOk, desiredGuardrails: { number: 1, hash } },
	envelope,
	{ type: "command.ack", v: 1, envelopeId: "cmd_1" },
	{
		type: "command.result",
		v: 1,
		envelopeId: "cmd_1",
		ok: true,
		result: commandExamples["sharing.execute"].result,
	},
	{
		type: "command.result",
		v: 1,
		envelopeId: "cmd_1",
		ok: false,
		error: { code: "STALE", message: "Stale", retryable: false },
	},
	{ type: "audit.batch", v: 1, batchId: "batch_1", events: [event], pending: 1 },
	{ type: "audit.ack", v: 1, batchId: "batch_1" },
	{ type: "audit.nack", v: 1, batchId: "batch_1", reason: "invalid" },
	{ type: "primary", v: 1, primary: true },
	{ type: "ping", v: 1, nonce: "ping_1" },
	{ type: "pong", v: 1, nonce: "ping_1" },
	{ type: "bye", v: 1, reason: "shutdown" },
	{ type: "schema", v: 1, schema },
];
