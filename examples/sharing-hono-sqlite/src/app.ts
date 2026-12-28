/**
 * The Hono app. Routes:
 *
 * | Route | What |
 * | --- | --- |
 * | `/api/auth/*` | Better Auth: sign-up, sign-in, sign-out, organizations, members |
 * | `POST /api/documents` | Create a document in the selected organization, owned by the caller |
 * | `GET /api/documents/:id` | Open a document, if the caller may `OPEN_DOCUMENT_ACTION` it |
 * | `POST /api/sharing/v1/<operation>` | The Rolebook Sharing HTTP API for the selected organization |
 *
 * The routes of agent runs are in `agent-runs/routes.ts`.
 *
 * Every request must address the configured origin (`Host` included), and a browser request from
 * any other origin is refused before a session is read.
 */
import type { Database } from "bun:sqlite";
import { createSharingHonoHandler } from "@rolebook/server/hono";
import type { TenantContext } from "@rolebook/sharing";
import { type Context, Hono, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createAgentRoutes } from "./agent-runs/routes.js";
import type { AgentStack } from "./agent-runs/stack.js";
import { AUTH_BASE_PATH, type Auth } from "./auth.js";
import { readDocument } from "./database.js";
import type { Directory } from "./directory.js";
import { type DocumentAction, OPEN_DOCUMENT_ACTION } from "./document.js";
import { createDocument, DocumentNotCreatedError, parseDocumentInput } from "./documents.js";
import { type KitResources, type SharingKit, withoutInvitations } from "./sharing.js";

export const SHARING_BASE_PATH = "/api/sharing";
const MAX_JSON_BYTES = 16 * 1024;
const DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type AppEnv = { Variables: { tenant: TenantContext } };

function failure(c: Context, status: ContentfulStatusCode, code: string, message: string) {
	return c.json({ error: { code, message } }, status);
}

/** Same-origin only: a request with a foreign `Origin`, or a cross-site fetch, is refused. */
export function browserOriginAllowed(headers: Headers, origin: string): boolean {
	const requestOrigin = headers.get("origin");
	if (requestOrigin !== null) return requestOrigin === origin;
	const site = headers.get("sec-fetch-site");
	return site === null || site === "same-origin" || site === "none";
}

export function createApp(options: {
	readonly auth: Auth;
	readonly kit: SharingKit;
	readonly database: Database;
	readonly directory: Directory;
	readonly agentStack: () => Promise<AgentStack>;
	readonly origin: string;
	readonly openDocumentAction?: DocumentAction | undefined;
}) {
	const { auth, kit, database, directory, agentStack, origin } = options;
	const openDocumentAction = options.openDocumentAction ?? OPEN_DOCUMENT_ACTION;
	const app = new Hono<AppEnv>();

	app.use("*", async (c, next) => {
		c.header("cache-control", "no-store");
		c.header("x-content-type-options", "nosniff");
		// The URL's origin is built from the Host header: a rebinding name pointed at 127.0.0.1
		// does not match, so it never reaches a handler.
		if (new URL(c.req.url).origin !== origin) return failure(c, 421, "MISDIRECTED", "Unknown host");
		if (!browserOriginAllowed(c.req.raw.headers, origin))
			return failure(c, 403, "CSRF", "Cross-site request refused");
		await next();
	});

	app.on(["GET", "POST"], `${AUTH_BASE_PATH}/*`, (c) => auth.handler(c.req.raw));

	// Documents: the session's user in the organization named by `x-organization-id`.
	app.use("/api/documents", admit);
	app.use("/api/documents/*", admit);
	async function admit(c: Context<AppEnv>, next: Next) {
		const admission = await directory.admit(c.req.raw.headers);
		if (admission.status === "unauthenticated")
			return failure(c, 401, "UNAUTHENTICATED", "Sign in first");
		if (admission.status === "not_a_member")
			return failure(c, 403, "NOT_A_MEMBER", "Not a member of the selected organization");
		c.set("tenant", admission.context);
		return next();
	}

	const limit = bodyLimit({
		maxSize: MAX_JSON_BYTES,
		onError: (c) => failure(c, 413, "PAYLOAD_TOO_LARGE", "Body too large"),
	});
	app.post("/api/documents", limit, async (c) => {
		if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? ""))
			return failure(c, 415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
		let parsed: unknown;
		try {
			parsed = JSON.parse(await c.req.text());
		} catch {
			return failure(c, 400, "INVALID_REQUEST", "Body must be JSON");
		}
		const input = parseDocumentInput(parsed);
		if (input === undefined)
			return failure(c, 400, "INVALID_REQUEST", "Expected { title, body? } strings");
		const tenant = c.get("tenant");
		try {
			const { id } = await createDocument(kit, {
				organizationId: tenant.tenantId,
				ownerId: tenant.actor.id,
				...input,
			});
			return c.json({ document: { id, organizationId: tenant.tenantId, title: input.title } }, 201);
		} catch (error) {
			if (error instanceof DocumentNotCreatedError)
				return failure(c, 403, "NOT_CREATED", "The document could not be created");
			throw error;
		}
	});

	app.get("/api/documents/:id", async (c) => {
		const id = c.req.param("id");
		const tenant = c.get("tenant");
		const denied = () => failure(c, 404, "NOT_FOUND_OR_DENIED", "Not found or denied");
		if (!DOCUMENT_ID.test(id)) return denied();
		const decision = await kit.sharing
			.forTenant(tenant)
			.authorize({ resource: { type: "document", id }, action: openDocumentAction });
		if (!decision.allowed) return denied();
		const row = readDocument(database, tenant.tenantId, id);
		if (row === undefined) return denied();
		return c.json({
			document: {
				id: row.id,
				organizationId: row.organization_id,
				title: row.title,
				body: row.body,
				createdBy: row.created_by,
				createdAt: row.created_at,
			},
		});
	});

	// The Rolebook Sharing API, scoped to the admitted organization. The handler checks the path,
	// the method, the origin and the content type, then calls getContext, then reads the body.
	app.all(
		`${SHARING_BASE_PATH}/*`,
		createSharingHonoHandler<KitResources, AppEnv>({
			basePath: SHARING_BASE_PATH,
			sharing: withoutInvitations<KitResources>(kit.sharing),
			allowedOrigins: [origin],
			async getContext(c) {
				const admission = await directory.admit(c.req.raw.headers);
				return admission.status === "admitted" ? admission.context : undefined;
			},
			onInternalError(error) {
				console.error("rolebook sharing internal error", error);
			},
		}),
	);

	app.route("/", createAgentRoutes({ stack: agentStack, admit, limit }));

	app.notFound((c) => failure(c, 404, "NOT_FOUND", "Not found"));
	app.onError((error, c) => {
		console.error("unhandled error", error);
		return failure(c, 500, "INTERNAL", "Internal error");
	});
	return app;
}

export type App = ReturnType<typeof createApp>;
