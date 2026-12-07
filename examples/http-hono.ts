import { createAuthorizer, definePolicy, type RolebookPolicy } from "@rolebook/core";
import { createRolebookMiddleware, type RolebookEnv } from "@rolebook/core/middleware/hono";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
	aclPolicy,
	alice,
	aliceAdmin,
	bob,
	bobReader,
	carol,
	loadServerDocument,
	trustedDocument,
	type ServerDocument,
} from "./acl.js";

/**
 * Protect document routes with the existing Hono adapter.
 * Hono 4 matches HEAD to the GET route and leaves the request method as HEAD.
 * This sample has no CORS middleware: a preflight does not authorize the
 * resource request that follows it. Run: `bun examples/http-hono.ts`
 */

export function unavailableResponse(): Response {
	return new Response("Not Found", {
		status: 404,
		headers: { "content-type": "text/plain; charset=UTF-8" },
	});
}

function unavailable(): HTTPException {
	return new HTTPException(404, { res: unavailableResponse() });
}

const sessions: Readonly<Record<string, { readonly type: "user"; readonly id: string }>> = {
	alice,
	bob,
	carol,
};

const members: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["tenant_a", new Set(["alice", "bob", "carol"])],
]);

/** Stands in for reading the authenticated subject from the server session. */
function authenticate(request: Request) {
	const session = request.headers.get("session");
	if (session === null || !Object.hasOwn(sessions, session)) return undefined;
	return sessions[session];
}

function eligible(subjectId: string, tenantId: string): boolean {
	return members.get(tenantId)?.has(subjectId) ?? false;
}

/** Stands in for loading the subject's role assignments in the tenant. */
function assignmentsFor(subjectId: string, tenantId: string) {
	if (subjectId === "alice" && tenantId === "tenant_a") return [aliceAdmin];
	if (subjectId === "bob" && tenantId === "tenant_a") return [bobReader];
	return [];
}

/**
 * Request facts for the context-condition policy: the pathname, never the query string, and the
 * method exactly as received. Hono routes HEAD to the GET handler but keeps the method HEAD.
 */
export function requestFacts(context: Context): { readonly path: string; readonly method: string } {
	return { path: context.req.path, method: context.req.method };
}

/** The application's own services. Both default to this sample's in-memory stand-ins. */
export interface DocumentAppDependencies {
	/** The tenant-scoped document query. It runs only for an authenticated, eligible subject. */
	readonly loadDocument?: (tenantId: string, documentId: string) => ServerDocument | undefined;
	/** Where unexpected errors are reported; the response stays the generic 500. */
	readonly onInternalError?: (error: unknown) => void;
}

function readWhere(method: "read" | "update") {
	return {
		all: [
			{ fact: "context.path" as const, operator: "startsWith" as const, value: "/api/tenants/" },
			method === "read"
				? {
						fact: "context.method" as const,
						operator: "oneOf" as const,
						value: ["GET", "HEAD"] as const,
					}
				: { fact: "context.method" as const, operator: "equals" as const, value: "PATCH" },
		],
	};
}

/** Separate policy. The main app does not use pathname or method conditions. */
export const contextConditionPolicy = definePolicy({
	version: "http-context-conditions",
	resources: aclPolicy.resources,
	roles: {
		tenant_admin: {
			scope: "tenant",
			rules: [
				{ effect: "allow", permission: "document:read", where: readWhere("read") },
				{ effect: "allow", permission: "document:update", where: readWhere("update") },
			],
		},
		document_reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read", where: readWhere("read") }],
		},
	},
});

/** The roles this sample assigns. Every policy the app runs must declare at least these. */
type AssignedRole = (typeof aliceAdmin | typeof bobReader)["role"];

/**
 * A policy over the ACL resources and permissions that declares the assigned roles, plus any
 * others (`TRole`). Both sample policies fit as declared, so neither needs a cast.
 */
type RecipePolicy<TRole extends string> = RolebookPolicy<
	TRole | AssignedRole,
	| "tenant:read"
	| "project:read"
	| "document:read"
	| "document:update"
	| "tenant:*"
	| "project:*"
	| "document:*",
	typeof aclPolicy.resources
>;

function createApp<TRole extends string>(
	policy: RecipePolicy<TRole>,
	dependencies: DocumentAppDependencies,
	captureContext: boolean,
) {
	const loadDocument = dependencies.loadDocument ?? loadServerDocument;
	type Env = {
		Variables: RolebookEnv<RecipePolicy<TRole>>["Variables"] & { document: ServerDocument };
	};
	const app = new Hono<Env>();
	const middleware = createRolebookMiddleware({
		policy,
		onForbidden: () => unavailableResponse(),
		...(dependencies.onInternalError === undefined
			? {}
			: { onInternalError: dependencies.onInternalError }),
		getBinding: (context) => {
			const subject = authenticate(context.req.raw);
			if (!subject) return undefined;
			const tenantId = context.req.param("tenantId");
			if (tenantId === undefined || !eligible(subject.id, tenantId)) throw unavailable();
			return {
				subject,
				assignments: assignmentsFor(subject.id, tenantId),
				...(captureContext ? { context: requestFacts(context) } : {}),
			};
		},
	});
	app.onError(middleware.onError);
	app.get("/health", (context) => context.text("ok"));

	const load = (tenantId: string | undefined, documentId: string | undefined) => {
		if (tenantId === undefined || documentId === undefined) throw unavailable();
		const record = loadDocument(tenantId, documentId);
		if (!record) throw unavailable();
		return record;
	};

	app.get(
		"/api/tenants/:tenantId/documents/:id",
		middleware.requirePermission((context) => {
			const record = load(context.req.param("tenantId"), context.req.param("id"));
			context.set("document", record);
			return { permission: "document:read", resource: trustedDocument(record) };
		}),
		(context) => {
			const record = context.get("document");
			return context.json({ id: record.id, title: record.title });
		},
	);
	app.patch(
		"/api/tenants/:tenantId/documents/:id",
		middleware.requirePermission((context) => {
			const record = load(context.req.param("tenantId"), context.req.param("id"));
			context.set("document", record);
			return { permission: "document:update", resource: trustedDocument(record) };
		}),
		(context) => {
			// The check above authorized this snapshot. Persisting the write still
			// belongs in the application's transaction, which re-reads the row version.
			const record = context.get("document");
			return context.json({ id: record.id, updated: true });
		},
	);
	return app;
}

export function createDocumentApp(dependencies: DocumentAppDependencies = {}) {
	return createApp(aclPolicy, dependencies, false);
}

export function createContextConditionApp(dependencies: DocumentAppDependencies = {}) {
	return createApp(contextConditionPolicy, dependencies, true);
}

export const app = createDocumentApp();

/** Compiled once; `conditionDecision` binds it per call. */
const contextConditionAuthorizer = createAuthorizer(contextConditionPolicy);

export function conditionDecision(
	permission: "document:read" | "document:update",
	record: ServerDocument,
	context?: { readonly path?: string; readonly method?: string },
	assignment: typeof bobReader | typeof aliceAdmin = bobReader,
) {
	const facts: Record<string, string> = {};
	if (context?.path !== undefined) facts.path = context.path;
	if (context?.method !== undefined) facts.method = context.method;
	const subject = assignment.role === "tenant_admin" ? alice : bob;
	return contextConditionAuthorizer
		.bind({
			subject,
			assignments: [assignment],
			...(Object.keys(facts).length === 0 ? {} : { context: facts }),
		})
		.check({ permission, resource: trustedDocument(record) });
}

if (import.meta.main) {
	const response = await app.request("/api/tenants/tenant_a/documents/doc_a1", {
		headers: { session: "bob" },
	});
	console.log(response.status, await response.text());
	if (response.status !== 200) throw new Error("reader GET did not succeed");
}
