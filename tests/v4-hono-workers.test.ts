import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { AppDependencies, Project } from "../examples/hono-workers/src/app";

// Like the HTTP recipe tests, these run against the built `@rolebook/core` package. Check before
// importing the example, so a missing build fails with this message and not a resolution error.
for (const entry of ["../dist/index.js", "../dist/middleware/hono.js"])
	if (!existsSync(new URL(entry, import.meta.url)))
		throw new Error(
			"The Hono Workers example tests import the built `@rolebook/core` package, and dist/ is " +
				"missing or incomplete. Run `bun run build` from the repository root first.",
		);
const { createApp } = await import("../examples/hono-workers/src/app");

const rows: readonly Project[] = [
	{ workspaceId: "workspace-a", id: "active-a", title: "A", status: "active" },
	{ workspaceId: "workspace-a", id: "archived-a", title: "Old A", status: "archived" },
	{ workspaceId: "workspace-b", id: "active-b", title: "B", status: "active" },
];
const find = (workspaceId: string, id: string) =>
	rows.find((row) => row.workspaceId === workspaceId && row.id === id);

/** The app with recording dependencies. */
function spied(overrides: AppDependencies = {}) {
	const lookups: [string, string][] = [];
	const renames: [Project, string][] = [];
	const errors: unknown[] = [];
	const lookup = overrides.lookup ?? find;
	const rename = overrides.rename ?? ((project, title) => ({ ...project, title }));
	const app = createApp({
		lookup: (workspaceId, id) => {
			lookups.push([workspaceId, id]);
			return lookup(workspaceId, id);
		},
		rename: (project, title) => {
			renames.push([project, title]);
			return rename(project, title);
		},
		onInternalError: (error) => {
			errors.push(error);
		},
	});
	// Every request also claims another identity. No result below may depend on those claims.
	const claims = { role: "editor", "x-role": "editor", "x-workspace-id": "workspace-b" };
	const send = (method: "GET" | "PATCH", id: string, token?: string, body = '{"title":"New"}') =>
		app.request(`/projects/${id}?role=editor&workspaceId=workspace-b`, {
			method,
			headers: { ...claims, ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
			...(method === "PATCH" ? { body } : {}),
		});
	return { lookups, renames, errors, send };
}

describe("Hono Workers example", () => {
	test("an unauthenticated request performs no lookup and no rename", async () => {
		const { lookups, renames, send } = spied();
		for (const method of ["GET", "PATCH"] as const)
			for (const id of ["active-a", "missing"])
				for (const token of [undefined, "unknown", "constructor", "__proto__"])
					expect((await send(method, id, token)).status).toBe(401);
		expect(lookups).toEqual([]);
		expect(renames).toEqual([]);
	});

	test("an authenticated request looks up once, in the credential's own workspace", async () => {
		const { lookups, send } = spied();
		expect((await send("GET", "active-a", "viewer-a")).status).toBe(200);
		expect((await send("GET", "active-b", "editor-a")).status).toBe(404);
		expect((await send("GET", "active-b", "editor-b")).status).toBe(200);
		expect((await send("PATCH", "active-a", "editor-a")).status).toBe(200);
		expect(lookups).toEqual([
			["workspace-a", "active-a"],
			["workspace-a", "active-b"],
			["workspace-b", "active-b"],
			["workspace-a", "active-a"],
		]);
	});

	test("no rejected request calls rename", async () => {
		const { renames, send } = spied();
		const rejected: [number, string, string | undefined, string?][] = [
			[401, "active-a", undefined],
			[403, "active-a", "viewer-a"],
			[403, "archived-a", "viewer-a"],
			[403, "archived-a", "editor-a"],
			[403, "archived-a", "editor-a", '{"title":"New","status":"active"}'],
			[404, "active-b", "editor-a"],
			[404, "active-a", "editor-b"],
			[404, "missing", "editor-a"],
			[400, "active-a", "editor-a", ""],
			[400, "active-a", "editor-a", "{"],
			[400, "active-a", "editor-a", "null"],
			[400, "active-a", "editor-a", '["New"]'],
			[400, "active-a", "editor-a", "{}"],
			[400, "active-a", "editor-a", '{"title":""}'],
			[400, "active-a", "editor-a", '{"title":1}'],
			[400, "active-a", "editor-a", '{"title":"New","status":"active"}'],
			[400, "active-a", "editor-a", '{"title":"New","__proto__":{}}'],
		];
		for (const [status, id, token, body] of rejected)
			expect([id, token, body, (await send("PATCH", id, token, body)).status]).toEqual([
				id,
				token,
				body,
				status,
			]);
		expect(renames).toEqual([]);
	});

	test("a successful rename calls rename once with the row that was checked", async () => {
		const { renames, send } = spied();
		const response = await send("PATCH", "active-a", "editor-a");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ id: "active-a", title: "New", status: "active" });
		expect(renames).toHaveLength(1);
		expect(renames[0]?.[0]).toBe(rows[0] as Project);
		expect(renames[0]?.[1]).toBe("New");
	});

	test("the default lookup is scoped to the workspace and the default rename stores nothing", async () => {
		const app = createApp();
		const headers = { authorization: "Bearer editor-a" };
		expect((await app.request("/projects/active-b", { headers })).status).toBe(404);
		const before = await (await app.request("/projects/active-a", { headers })).json();
		const renamed = await app.request("/projects/active-a", {
			method: "PATCH",
			headers,
			body: '{"title":"New"}',
		});
		expect(await renamed.json()).toEqual({ ...before, title: "New" });
		expect(await (await app.request("/projects/active-a", { headers })).json()).toEqual(before);
	});

	test("an unexpected lookup or rename failure is reported and answered with a generic 500", async () => {
		const failure = new Error("storage unavailable at db.internal");
		const fail = () => Promise.reject(failure);
		const broken = spied({ lookup: fail });
		for (const method of ["GET", "PATCH"] as const) {
			const response = await broken.send(method, "active-a", "editor-a");
			expect(response.status).toBe(500);
			expect(await response.text()).toBe("Internal Server Error");
		}
		expect(broken.errors).toEqual([failure, failure]);
		expect(broken.renames).toEqual([]);

		const unwritable = spied({ rename: fail });
		const response = await unwritable.send("PATCH", "active-a", "editor-a");
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("Internal Server Error");
		expect(unwritable.errors).toEqual([failure]);
	});

	test("interleaved requests keep their own identity, workspace and row", async () => {
		// Every lookup waits until all requests have reached theirs, then they finish in reverse.
		// Both workspaces hold a row with the same ID, so a leaked workspace shows in the title.
		const waiting: (() => void)[] = [];
		const shared: Record<string, Project> = {
			"workspace-a": { workspaceId: "workspace-a", id: "shared", title: "A", status: "active" },
			"workspace-b": { workspaceId: "workspace-b", id: "shared", title: "B", status: "active" },
		};
		const { lookups, renames, send } = spied({
			lookup: async (workspaceId) => {
				await new Promise<void>((resolve) => {
					waiting.push(resolve);
				});
				return shared[workspaceId];
			},
		});
		const pending = [
			send("PATCH", "shared", "viewer-a", '{"title":"from viewer-a"}'),
			send("PATCH", "shared", "editor-a", '{"title":"from editor-a"}'),
			send("PATCH", "shared", "editor-b", '{"title":"from editor-b"}'),
			send("GET", "shared", "viewer-a"),
			send("GET", "shared", "editor-b"),
			send("GET", "shared"),
		];
		// The unauthenticated request never waits: it is answered while the others are in flight.
		expect((await pending[5])?.status).toBe(401);
		while (waiting.length < 5) await Bun.sleep(0);
		for (const release of waiting.reverse()) {
			release();
			await Bun.sleep(0);
		}
		const results = await Promise.all(
			pending.slice(0, 5).map(async (request) => {
				const response = await request;
				return [response.status, await response.json()];
			}),
		);
		expect(results).toEqual([
			[403, { error: "Forbidden" }],
			[200, { id: "shared", title: "from editor-a", status: "active" }],
			[200, { id: "shared", title: "from editor-b", status: "active" }],
			[200, { id: "shared", title: "A", status: "active" }],
			[200, { id: "shared", title: "B", status: "active" }],
		]);
		expect(lookups).toHaveLength(5);
		expect(renames.map(([project, title]) => [project.workspaceId, title])).toEqual([
			["workspace-b", "from editor-b"],
			["workspace-a", "from editor-a"],
		]);
	});
});
