/**
 * Runs the bundled Worker in the local workerd runtime through Wrangler's public test harness.
 * It needs Node (the harness cannot dispatch under Bun), a built `@rolebook/core`, and the
 * repository root as the working directory. No Cloudflare account or login is used:
 *
 *   bun run build && node --test examples/hono-workers/tests/workerd.node.mjs
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { createTestHarness } from "wrangler";

for (const entry of ["dist/index.js", "dist/middleware/hono.js"])
	if (!existsSync(entry))
		throw new Error(`${entry} is missing. Run \`bun run build\` from the repository root first.`);

const unauthorized = { error: "Unauthorized" };
const forbidden = { error: "Forbidden" };
const badRequest = { error: "Bad Request" };
const activeA = { id: "active-a", title: "Active project A", status: "active" };
const archivedA = { id: "archived-a", title: "Archived project A", status: "archived" };
const activeB = { id: "active-b", title: "Active project B", status: "active" };

test("the Hono Workers example in local workerd", async (t) => {
	const server = createTestHarness({
		workers: [{ configPath: "examples/hono-workers/wrangler.jsonc" }],
	});

	/** Sends one request. A string body goes out as is; anything else is encoded as JSON. */
	async function send(method, path, { token, headers = {}, body } = {}) {
		const response = await server.fetch(path, {
			method,
			headers: { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...headers },
			...(body === undefined
				? {}
				: { body: typeof body === "string" ? body : JSON.stringify(body) }),
		});
		const text = await response.text();
		return {
			status: response.status,
			text,
			// `date` is the server clock, not something the application chose.
			headers: [...response.headers].filter(([name]) => name !== "date").sort(),
		};
	}
	async function expectJson(request, status, body) {
		const response = await request;
		assert.equal(response.status, status, response.text);
		assert.deepEqual(JSON.parse(response.text), body);
	}
	const get = (id, options) => send("GET", `/projects/${id}`, options);
	const patch = (id, options) =>
		send("PATCH", `/projects/${id}`, { body: { title: "Renamed" }, ...options });

	/**
	 * Runs one subtest to its end. Node 24.0 to 24.2 return nothing from `t.test()`, so awaiting that
	 * call would let `finally` close the server while subtests are still sending requests.
	 */
	const step = (name, run) =>
		new Promise((resolve) => {
			t.test(name, async () => {
				try {
					await run();
				} finally {
					resolve();
				}
			});
		});

	try {
		await server.listen();

		await step("missing and invalid credentials are 401 for real and missing IDs", async () => {
			const credentials = [
				{},
				{ token: "unknown" },
				{ token: "constructor" },
				{ token: "viewer-a2" },
				{ headers: { authorization: "viewer-a" } },
				{ headers: { authorization: "Basic viewer-a" } },
				{ headers: { authorization: "Bearer " } },
			];
			for (const id of ["active-a", "missing"])
				for (const credential of credentials) {
					await expectJson(get(id, credential), 401, unauthorized);
					await expectJson(patch(id, credential), 401, unauthorized);
				}
		});

		await step("a viewer reads active and archived projects and cannot rename", async () => {
			await expectJson(get("active-a", { token: "viewer-a" }), 200, activeA);
			await expectJson(get("archived-a", { token: "viewer-a" }), 200, archivedA);
			await expectJson(patch("active-a", { token: "viewer-a" }), 403, forbidden);
			await expectJson(patch("archived-a", { token: "viewer-a" }), 403, forbidden);
		});

		await step("an editor renames an active project and nothing is persisted", async () => {
			await expectJson(patch("active-a", { token: "editor-a" }), 200, {
				...activeA,
				title: "Renamed",
			});
			await expectJson(get("active-a", { token: "editor-a" }), 200, activeA);
		});

		await step("an editor reads an archived project and cannot rename it", async () => {
			await expectJson(get("archived-a", { token: "editor-a" }), 200, archivedA);
			await expectJson(patch("archived-a", { token: "editor-a" }), 403, forbidden);
		});

		await step("another workspace's editor works in its own workspace only", async () => {
			await expectJson(get("active-b", { token: "editor-b" }), 200, activeB);
			await expectJson(get("active-a", { token: "editor-b" }), 404, { error: "Not Found" });
		});

		await step("a foreign project and a missing project are the same 404", async () => {
			for (const request of [get, patch]) {
				const foreign = await request("active-b", { token: "editor-a" });
				const missing = await request("missing", { token: "editor-a" });
				assert.equal(foreign.status, 404);
				assert.deepEqual(JSON.parse(foreign.text), { error: "Not Found" });
				assert.deepEqual(foreign, missing);
			}
		});

		await step("roles and workspaces claimed by the client never elevate access", async () => {
			const headers = {
				role: "editor",
				"x-role": "editor",
				"x-workspace-id": "workspace-b",
				"x-user-id": "user-editor-b",
			};
			const query = "?role=editor&workspaceId=workspace-b&status=active&token=editor-b";
			await expectJson(get(`active-a${query}`, { headers }), 401, unauthorized);
			await expectJson(patch(`active-a${query}`, { token: "viewer-a", headers }), 403, forbidden);
			await expectJson(patch(`archived-a${query}`, { token: "editor-a", headers }), 403, forbidden);
			for (const request of [get, patch])
				await expectJson(request(`active-b${query}`, { token: "editor-a", headers }), 404, {
					error: "Not Found",
				});
		});

		await step("a forged status in the body does not unlock an archived project", async () => {
			const body = { title: "Renamed", status: "active", workspaceId: "workspace-a" };
			await expectJson(patch("archived-a", { token: "editor-a", body }), 403, forbidden);
			await expectJson(get("archived-a", { token: "editor-a" }), 200, archivedA);
		});

		await step("an authorized rename with an invalid body is 400", async () => {
			for (const body of [
				"",
				"{",
				"null",
				'"Renamed"',
				["Renamed"],
				{},
				{ title: "" },
				{ title: 1 },
				{ title: null },
				{ name: "Renamed" },
				{ title: "Renamed", status: "active" },
			])
				await expectJson(patch("active-a", { token: "editor-a", body }), 400, badRequest);
			// Authorization comes first: the same bad body tells an unauthorized caller nothing.
			await expectJson(patch("active-a", { token: "viewer-a", body: "{" }), 403, forbidden);
			await expectJson(patch("missing", { token: "editor-a", body: "{" }), 404, {
				error: "Not Found",
			});
		});
	} finally {
		await server.close();
	}
});
