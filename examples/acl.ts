import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type RoleAssignment,
} from "@rolebook/core";

/**
 * Runnable ACL recipe. The records below stand in for rows loaded by the
 * application from its own database. Callers never supply ancestry or roles.
 *
 * Run from a repository checkout: `bun examples/acl.ts`
 */

export const aclPolicy = definePolicy({
	version: "acl-recipe",
	resources: {
		tenant: { actions: ["read"] },
		project: { parent: "tenant", actions: ["read"] },
		document: { parent: "project", actions: ["read", "update"] },
	},
	roles: {
		// An administrator is an ordinary role. Naming document:read and
		// document:update does not come from a tenant:* wildcard: a wildcard
		// grants only the actions of that one resource type.
		tenant_admin: {
			scope: "tenant",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update" },
			],
		},
		document_reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_read_denied: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
	},
});

const authorizer = createAuthorizer(aclPolicy);

export interface ServerDocument {
	readonly tenantId: string;
	readonly projectId: string;
	readonly id: string;
	readonly title: string;
}

/** Server-owned records. A URL id selects one of these; it does not attest ancestry. */
export const serverDocuments = {
	a1: { tenantId: "tenant_a", projectId: "project_a", id: "doc_a1", title: "Plan A1" },
	a2: { tenantId: "tenant_a", projectId: "project_a", id: "doc_a2", title: "Plan A2" },
	b1: { tenantId: "tenant_b", projectId: "project_b", id: "doc_b1", title: "Plan B1" },
} as const satisfies Record<string, ServerDocument>;

export function loadServerDocument(
	tenantId: string,
	documentId: string,
): ServerDocument | undefined {
	return Object.values(serverDocuments).find(
		(record) => record.tenantId === tenantId && record.id === documentId,
	);
}

/** Complete ancestry from the loaded record: immediate parent, then the tenant root. */
export function trustedDocument(record: ServerDocument) {
	return trustedResource({ type: "document", id: record.id }, [
		{ type: "project", id: record.projectId },
		{ type: "tenant", id: record.tenantId },
	]);
}

export const alice = { type: "user", id: "alice" } as const;
export const bob = { type: "user", id: "bob" } as const;
export const carol = { type: "user", id: "carol" } as const;
export const design = { type: "team", id: "design" } as const;

type RecipeRole = "tenant_admin" | "document_reader" | "document_read_denied";

function assignment<TRole extends RecipeRole>(
	subject: { readonly type: string; readonly id: string },
	role: TRole,
	resource: { readonly type: "tenant" | "document"; readonly id: string },
	appliesTo: "self" | "descendants",
): RoleAssignment<TRole> {
	return { subject, role, scope: { resource, appliesTo } };
}

export const aliceAdmin = assignment(
	alice,
	"tenant_admin",
	{ type: "tenant", id: "tenant_a" },
	"descendants",
);
export const bobReader = assignment(
	bob,
	"document_reader",
	{ type: "document", id: "doc_a1" },
	"self",
);
export const bobDenied = assignment(
	bob,
	"document_read_denied",
	{ type: "document", id: "doc_a1" },
	"self",
);
export const designReader = assignment(
	design,
	"document_reader",
	{ type: "document", id: "doc_a1" },
	"self",
);

export function checkDocument(
	subject: { readonly type: string; readonly id: string },
	assignments: readonly RoleAssignment<RecipeRole>[],
	permission: "document:read" | "document:update",
	record: ServerDocument,
	principals?: readonly { readonly type: string; readonly id: string }[],
) {
	return authorizer
		.bind({
			subject,
			assignments,
			...(principals === undefined ? {} : { principals }),
		})
		.check({ permission, resource: trustedDocument(record) });
}

export interface AclScenario {
	readonly aliceReadsA1: boolean;
	readonly aliceUpdatesA1: boolean;
	readonly aliceReadsA2: boolean;
	readonly aliceReadsB1: boolean;
	readonly bobReadsA1: boolean;
	readonly bobUpdatesA1: boolean;
	readonly bobReadsA2: boolean;
	readonly bobReadsB1: boolean;
	readonly carolReadsA1: boolean;
	readonly denyWins: boolean;
	readonly freshBindingLosesAccess: boolean;
	readonly previousBindingKeepsAccess: boolean;
	readonly groupGrantPreservesAccess: boolean;
}

export function aclScenario(): AclScenario {
	const readA1 = checkDocument(bob, [bobReader], "document:read", serverDocuments.a1);
	const mutable = [bobReader];
	const bound = authorizer.bind({ subject: bob, assignments: mutable });
	const before = bound.check({
		permission: "document:read",
		resource: trustedDocument(serverDocuments.a1),
	});
	mutable.pop();
	const afterMutation = bound.check({
		permission: "document:read",
		resource: trustedDocument(serverDocuments.a1),
	});
	const fresh = authorizer.bind({ subject: bob, assignments: mutable }).check({
		permission: "document:read",
		resource: trustedDocument(serverDocuments.a1),
	});
	const throughDesign = checkDocument(bob, [designReader], "document:read", serverDocuments.a1, [
		design,
	]);
	return {
		aliceReadsA1: checkDocument(alice, [aliceAdmin], "document:read", serverDocuments.a1).allowed,
		aliceUpdatesA1: checkDocument(alice, [aliceAdmin], "document:update", serverDocuments.a1)
			.allowed,
		aliceReadsA2: checkDocument(alice, [aliceAdmin], "document:read", serverDocuments.a2).allowed,
		aliceReadsB1: checkDocument(alice, [aliceAdmin], "document:read", serverDocuments.b1).allowed,
		bobReadsA1: readA1.allowed,
		bobUpdatesA1: checkDocument(bob, [bobReader], "document:update", serverDocuments.a1).allowed,
		bobReadsA2: checkDocument(bob, [bobReader], "document:read", serverDocuments.a2).allowed,
		bobReadsB1: checkDocument(bob, [bobReader], "document:read", serverDocuments.b1).allowed,
		carolReadsA1: checkDocument(carol, [], "document:read", serverDocuments.a1).allowed,
		denyWins: checkDocument(bob, [bobReader, bobDenied], "document:read", serverDocuments.a1)
			.allowed,
		previousBindingKeepsAccess: before.allowed && afterMutation.allowed,
		freshBindingLosesAccess: fresh.allowed,
		groupGrantPreservesAccess: throughDesign.allowed,
	};
}

if (import.meta.main) {
	const scenario = aclScenario();
	const expected: AclScenario = {
		aliceReadsA1: true,
		aliceUpdatesA1: true,
		aliceReadsA2: true,
		aliceReadsB1: false,
		bobReadsA1: true,
		bobUpdatesA1: false,
		bobReadsA2: false,
		bobReadsB1: false,
		carolReadsA1: false,
		denyWins: false,
		previousBindingKeepsAccess: true,
		freshBindingLosesAccess: false,
		groupGrantPreservesAccess: true,
	};
	for (const [name, allowed] of Object.entries(scenario)) {
		console.log(`${allowed ? "allow" : "deny"}  ${name}`);
	}
	if (JSON.stringify(scenario) !== JSON.stringify(expected)) {
		throw new Error("ACL recipe scenario did not match the documented matrix");
	}
}
