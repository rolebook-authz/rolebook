import { expect, test } from "bun:test";

const setup = `${import.meta.dir}/../.snippets/rolebook-setup/authz`;
const g = globalThis as Record<string, unknown>;
g.getSession = async (request: Request) => {
	const user = request.headers.get("x-user");
	return user ? { userId: user, tenantId: "w1" } : null;
};
g.loadProjectRow = async ({ tenantId, id }: { tenantId: string; id: string }) =>
	id === "p1"
		? { id: "p1", workspace_id: tenantId, owner_id: "alice", status: "draft", title: "Plan" }
		: undefined;
g.loadAssignmentRows = async ({ userId }: { userId: string }) =>
	userId === "alice"
		? [
				{
					role: "project_viewer",
					scope_type: "project",
					scope_id: "p1",
					applies_to: "self",
					created_at: new Date(),
				},
			]
		: [];

const as = (user?: string) => ({ headers: user ? { "x-user": user } : {} });

test("Hono route: 200 allowed, 404 denied or missing, 401 without a session", async () => {
	const { default: app } = await import(`${setup}/hono-app.ts`);
	expect((await app.request("/projects/p1", as("alice"))).status).toBe(200);
	expect((await app.request("/projects/p1", as("bob"))).status).toBe(404);
	expect((await app.request("/projects/nope", as("alice"))).status).toBe(404);
	expect((await app.request("/projects/p1", as())).status).toBe(401);
});

test("Next.js route handler: 200 allowed, 404 denied", async () => {
	const { GET } = await import(`${setup}/next-route.ts`);
	const params = { params: Promise.resolve({ id: "p1" }) };
	expect((await GET(new Request("http://app/", as("alice")), params)).status).toBe(200);
	expect((await GET(new Request("http://app/", as("bob")), params)).status).toBe(404);
});
