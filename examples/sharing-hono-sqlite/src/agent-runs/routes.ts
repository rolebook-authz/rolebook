/**
 * The HTTP routes of agent runs.
 *
 * | Route | Caller |
 * | --- | --- |
 * | `POST /api/agent-runs`, `POST /api/agent-runs/:jobId/stop` | The owner's session |
 * | `GET /api/pages/:id` | A session |
 * | `POST /api/agent/tools/rename_page`, `.../settle` | The run credential |
 * | `POST /api/page-sharing/v1/<operation>` | A session, or an agent's own API key |
 */
import type { TenantContext } from "@rolebook/sharing";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bearer } from "./caller.js";
import {
	type AgentStack,
	ExampleClosedError,
	onInternalError,
	PAGE_SHARING_BASE_PATH,
} from "./stack.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
type Env = { Variables: { tenant: TenantContext } };

const failure = (c: Context, status: ContentfulStatusCode, code: string, message: string) =>
	c.json({ error: { code, message } }, status);

/** The named string fields of a JSON object body, or `undefined`. Other fields are ignored. */
async function fields<const K extends string>(
	c: Context,
	names: readonly K[],
): Promise<Record<K, string> | undefined> {
	if (!/^application\/json\s*(;|$)/i.test(c.req.header("content-type") ?? "")) return undefined;
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return undefined;
	}
	if (typeof body !== "object" || body === null) return undefined;
	const read = body as Record<string, unknown>;
	const found = {} as Record<K, string>;
	for (const name of names) {
		const value = read[name];
		if (typeof value !== "string" || !(name === "title" ? validTitle(value) : ID.test(value)))
			return undefined;
		found[name] = value;
	}
	return found;
}
const validTitle = (title: string) => title.trim().length > 0 && title.length <= 200;

export function createAgentRoutes(options: {
	readonly stack: () => Promise<AgentStack>;
	/** Requires a session and its selected organization, and sets `tenant`. */
	readonly admit: MiddlewareHandler<Env>;
	readonly limit: MiddlewareHandler;
}) {
	const { stack, admit, limit } = options;
	const routes = new Hono<Env>();
	const invalid = (c: Context) => failure(c, 400, "INVALID_REQUEST", "Invalid JSON body");
	const denied = (c: Context) => failure(c, 404, "NOT_FOUND_OR_DENIED", "Not found or denied");
	/**
	 * Answers `unavailable` when the stack cannot start, as each call does when its own storage fails.
	 * The next request starts it again. A closed example is not a storage failure, so that is thrown.
	 */
	async function withStack<T>(
		call: (agents: AgentStack) => Promise<T>,
		unavailable: NoInfer<T>,
	): Promise<T> {
		let agents: AgentStack;
		try {
			agents = await stack();
		} catch (error) {
			if (error instanceof ExampleClosedError) throw error;
			onInternalError(error);
			return unavailable;
		}
		return call(agents);
	}

	routes.post("/api/agent-runs", admit, limit, async (c) => {
		const input = await fields(c, ["jobId", "agentId", "folderId"]);
		if (input === undefined) return invalid(c);
		const result = await withStack(({ jobs }) => jobs.startRun(c.get("tenant"), input), {
			ok: false,
			code: "UNAVAILABLE",
		});
		return c.json(result, result.ok ? 201 : 409);
	});
	routes.post("/api/agent-runs/:jobId/stop", admit, async (c) => {
		const jobId = c.req.param("jobId");
		if (!ID.test(jobId)) return denied(c);
		const result = await withStack(({ jobs }) => jobs.stopRun(c.get("tenant"), jobId), {
			ok: false,
			code: "UNAVAILABLE",
		});
		return c.json(result, result.ok ? 200 : 409);
	});

	routes.get("/api/pages/:id", admit, async (c) => {
		const id = c.req.param("id");
		if (!ID.test(id)) return denied(c);
		const { sharing, executor } = await stack();
		const { tenantId, actor } = c.get("tenant");
		const decision = await sharing
			.forTenant({ tenantId, actor })
			.authorize({ resource: { type: "page", id }, action: "read" });
		if (!decision.allowed) return denied(c);
		const { rows } = await executor.query(
			"SELECT id, title, version FROM page WHERE organization_id = ? AND id = ?",
			[tenantId, id],
		);
		return rows[0] === undefined ? denied(c) : c.json({ page: rows[0] });
	});

	routes.post("/api/agent/tools/rename_page", limit, async (c) => {
		const credential = bearer(c.req.raw.headers);
		if (credential === undefined) return failure(c, 401, "UNAUTHENTICATED", "Run credential");
		const input = await fields(c, ["toolCallId", "pageId", "title"]);
		if (input === undefined) return invalid(c);
		const result = await withStack(({ tools }) => tools.renamePage(credential, input), {
			ok: false,
			code: "UNAVAILABLE",
		});
		return c.json(result);
	});
	routes.post("/api/agent/tools/settle", limit, async (c) => {
		const credential = bearer(c.req.raw.headers);
		if (credential === undefined) return failure(c, 401, "UNAUTHENTICATED", "Run credential");
		const input = await fields(c, ["toolCallId"]);
		if (input === undefined) return invalid(c);
		const { status } = await withStack(({ tools }) => tools.settle(credential, input.toolCallId), {
			status: "unavailable",
		});
		return c.json({ status });
	});

	routes.all(`${PAGE_SHARING_BASE_PATH}/*`, async (c) => (await stack()).handler(c.req.raw));
	return routes;
}
