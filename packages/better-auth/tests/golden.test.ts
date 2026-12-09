/**
 * The plugin answers each Sharing operation exactly as `createSharingHandler` does for the same
 * Sharing instance and the same authenticated context: same status, fixed headers and body bytes.
 * The plugin only adds admission; `@rolebook/server/core` owns the rest.
 */
import { afterAll, expect, test } from "bun:test";
import { createSharingHandler } from "@rolebook/server";
import {
	Agent,
	cleanupAll,
	createOrganization,
	migrateSqlite,
	ORIGIN,
	signUp,
	sqliteSetup,
} from "./harness.js";

const PROJECT = { type: "project", id: "p1" } as const;

afterAll(cleanupAll);

test("every operation's response through the plugin equals createSharingHandler's", async () => {
	const setup = await sqliteSetup();
	await migrateSqlite(setup);
	const alice = new Agent(setup.auth.handler);
	const user = await signUp(alice, "Alice", "alice@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
		acme.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: user.id };
	await setup.kit.adapters.project.initializeResource({
		tenantId: acme.id,
		resourceId: PROJECT.id,
		owner,
		actor: owner,
		occurredAt: new Date(),
	});
	const handler = createSharingHandler({
		sharing: setup.kit.sharing,
		getContext: () => ({ tenantId: acme.id, actor: owner }),
		onInternalError: () => {},
	});
	const cases: [string, unknown][] = [
		["sharing.authorize", { resource: PROJECT, action: "update" }],
		["sharing.authorize", { resource: { type: "project", id: "missing" }, action: "read" }],
		["sharing.authorize", { resource: PROJECT }],
		["sharing.permissions", { resource: PROJECT }],
		["sharing.describeAccess", { resource: PROJECT }],
		["sharing.describeAccessDetails", { resource: PROJECT }],
		["sharing.describeInheritedAccess", { resource: PROJECT }],
		["sharing.listAccessible", { type: "project", action: "read", limit: 10 }],
		["sharing.listAccessible", { type: "project", action: "read", limit: 10, cursor: "forged" }],
		["sharing.auditHistory", { resource: PROJECT, limit: 5 }],
		[
			"sharing.execute",
			{
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: user.id },
					role: "editor",
					idempotencyKey: "self-grant",
				},
			},
		],
		["sharing.execute", { command: { kind: "unknown" } }],
		["sharing.explain", { resource: PROJECT, action: "read", subject: owner }],
		["sharing.authorize", "not an object"],
	];
	for (const [operation, body] of cases) {
		const raw = JSON.stringify(body);
		const direct = await handler(
			new Request(`${ORIGIN}/v1/${operation}`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN },
				body: raw,
			}),
		);
		const plugin = await alice.request(`/rolebook/v1/${operation}`, {
			method: "POST",
			rawBody: raw,
			headers: { "content-type": "application/json" },
		});
		const label = `${operation} ${raw}`;
		expect({ label, status: plugin.status }).toEqual({ label, status: direct.status });
		for (const header of ["content-type", "cache-control", "x-content-type-options"])
			expect({ label, header, value: plugin.headers.get(header) }).toEqual({
				label,
				header,
				value: direct.headers.get(header),
			});
		expect({ label, body: await plugin.text() }).toEqual({ label, body: await direct.text() });
	}
});
