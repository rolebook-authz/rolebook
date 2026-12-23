/**
 * `audit.list` over the real SQLite fixture: what is offered, what a page holds, who may read it,
 * what is withheld, and when a page ends.
 */
import { describe, expect, test } from "bun:test";
import { MAX_FRAME_BYTES } from "@rolebook/connector-protocol";
import type { ConsoleAuditReadRequest } from "../src/index.js";
import { openFileWorld } from "./audit-read-file-world.js";
import {
	ACTIONS,
	altered,
	auditScenario,
	auditScenarioIn,
	type AuditScenario,
	BUSY,
	CONSOLE,
	CURSOR,
	ids,
	many,
	moved,
	NOT_AUTHORIZED,
	ORDERS,
	OTHER_TENANT,
	type Page,
	RANGE,
	reference,
	refusalOf,
	row,
	shown,
	T0,
	TENANT,
	TENANT_NOT_ENABLED,
	THIRD_TENANT,
	withAudit,
} from "./audit-read-fixture.js";
import { DISABLED_TENANT } from "./fixture.js";

/** The other tenants asked about, in order, without the request's own. */
const others = (s: AuditScenario, fn?: "enabled" | "authorize") =>
	s.calls
		.filter((call) => call.tenant !== TENANT && (fn === undefined || call.fn === fn))
		.map((call) => call.tenant);
const oneRow = [row(0)];

describe("the capability", () => {
	// Test 2.
	test("is not offered without the option, and the command is refused, not the connection", () =>
		withAudit({ auditRead: null, rows: oneRow }, async (s) => {
			expect(s.capabilities).not.toContain("audit.read");
			// Test 62: more than a burst, and no limit ever answers.
			for (let i = 0; i < 12; i++)
				expect(refusalOf(await s.list())).toEqual({
					code: "UNSUPPORTED_COMMAND",
					retryable: false,
				});
			expect(s.calls).toEqual([]);
			expect(s.events("disconnected")).toEqual([]);
			expect(s.world.tap.attempts).toBe(0);
		}));

	// Tests 7 and 8.
	test("needs the option alone, and starts no outbox stream", () =>
		withAudit({ rows: oneRow, overrides: { random: () => 0 } }, async (s) => {
			expect(s.capabilities).toContain("audit.read");
			expect(s.capabilities).not.toContain("audit.outbox");
			expect(s.capabilities).not.toContain("access.read");
			await s.world.harness.seedOutbox(1);
			expect((await s.page()).events).toHaveLength(1);
			await s.settle(100);
			expect(s.frames().map((frame) => frame.type)).toEqual(["command.ack", "command.result"]);
			expect(s.events("audit")).toEqual([]);
		}));
});

describe("a page", () => {
	// Test 9.
	test.each(ORDERS)("holds all 11 actions as the reader gives them, %s", (order) =>
		withAudit({ rows: ACTIONS }, async (s) => {
			const page = await s.page({ order });
			expect(page).toEqual({
				events: (await reference(s.world, order)) as Page["events"],
				nextCursor: null,
				exhausted: true,
			});
			expect(new Set(page.events.map((event) => event.action)).size).toBe(11);
			// Test 12, SQLite.
			for (const event of page.events) expect(event.occurredAt).toMatch(/\.\d{3}000Z$/);
		}),
	);

	test("is newest first, up to 100 events, unless the request says otherwise", () =>
		withAudit({ rows: many(101) }, async (s) => {
			const page = await s.page();
			expect(shown(page)).toEqual(Array.from({ length: 100 }, (_, i) => 100 - i));
			expect(page.exhausted).toBe(false);
		}));

	// Test 10.
	test.each(ORDERS.flatMap((order) => [1, 7, 100].map((limit) => [order, limit] as const)))(
		"walk %s by %i returns every event once, in order",
		(order, limit) =>
			withAudit(
				{
					// Ties on the instant, and IDs whose byte order is not their UTF-16 order.
					rows: many(105, (i) =>
						row(Math.floor(i / 4), {
							resourceId: ["prj_\uFF5E", "prj_\u{1F600}", "prj_1", "prj_10"][i % 4] as string,
							eventId: `event_${i}`,
						}),
					),
				},
				async (s) => {
					const pages = await s.walk({ order, limit });
					expect(pages.flatMap((page) => page.events)).toEqual(
						(await reference(s.world, order)) as Page["events"],
					);
					expect(pages).toHaveLength(Math.ceil(105 / limit));
					expect(pages.at(-1)).toMatchObject({ nextCursor: null, exhausted: true });
				},
			),
	);

	// Test 11.
	test("of one resource holds only that resource, and its cursor stays with the filter", () =>
		withAudit({ rows: many(20, (i) => row(i, { resourceId: `prj_${i % 3}` })) }, async (s) => {
			const resourceId = "prj_1";
			const pages = await s.walk({ resourceId, limit: 3 });
			const events = pages.flatMap((page) => page.events);
			expect(events).toEqual(
				(await reference(s.world, "desc", undefined, { resourceId })) as Page["events"],
			);
			expect(events).toHaveLength(7);
			const cursor = pages[0]?.nextCursor as string;
			expect(refusalOf(await s.list({ cursor }))).toEqual(CURSOR);
			const all = await s.page({ limit: 3 });
			const mixed = await s.list({ resourceId, cursor: all.nextCursor as string });
			expect(refusalOf(mixed)).toEqual(CURSOR);
		}));

	// Test 13.
	test("of an empty or an inverted range is the end", () =>
		withAudit({ rows: oneRow }, async (s) => {
			for (const range of [
				{ from: RANGE.from, to: RANGE.from },
				{ from: RANGE.to, to: RANGE.from },
				{ from: "2025-01-01T00:00:00Z", to: "2025-01-02T00:00:00Z" },
			])
				expect(await s.page({ range })).toEqual({ events: [], nextCursor: null, exhausted: true });
		}));

	// Test 67.
	test("reaches back to year 1 without a lookback limit", () =>
		withAudit({ rows: oneRow }, async (s) => {
			const range = { from: "0001-01-01T00:00:00Z", to: RANGE.to };
			expect(shown(await s.page({ range }))).toEqual([0]);
		}));

	// Test 14.
	test("is refused for an ID over Sharing's bound", () =>
		withAudit({ rows: oneRow }, async (s) => {
			const long = "\u{1F600}".repeat(65);
			const refused = { code: "INVALID_PARAMS", retryable: false };
			expect(refusalOf(await s.list({ resourceId: long }))).toEqual(refused);
			s.host.enabled = () => true;
			expect(refusalOf(await s.list({ tenantId: long }))).toEqual(refused);
			expect(s.world.tap.attempts).toBe(0);
			expect(s.events("audit_read")).toEqual([]);
		}));

	// Test 15.
	test("of a resource type nobody configured is refused by a code", () =>
		withAudit({ rows: oneRow }, async (s) => {
			for (const resourceType of ["folder", "constructor", "__proto__"])
				expect(refusalOf(await s.list({ resourceType }))).toEqual({
					code: "INVALID_PARAMS",
					retryable: false,
					details: { code: "RESOURCE_TYPE" },
				});
		}));

	// Test 77, several resource types.
	test("comes from the table of its own resource type", async () => {
		const world = await openFileWorld({ types: ["project", "folder"] });
		world.insertInto("project", oneRow);
		world.insertInto(
			"folder",
			many(3, (i) => row(i, { resourceId: `fld_${i}` })),
		);
		const s = await auditScenarioIn(world);
		try {
			const projects = await s.page({});
			const folders = await s.page({ resourceType: "folder" });
			expect(projects.events.map((event) => event.resourceId)).toEqual(["prj_1"]);
			expect(folders.events.map((event) => event.resourceId)).toEqual(["fld_2", "fld_1", "fld_0"]);
			for (const event of folders.events) expect(event.resourceType).toBe("folder");
			// Test 23, the other configured type.
			const first = await s.page({ resourceType: "folder", limit: 1 });
			expect(refusalOf(await s.list({ cursor: first.nextCursor as string }))).toEqual(CURSOR);
		} finally {
			await s.dispose();
		}
	});
});

describe("authorization", () => {
	// Test 16.
	test("starts with the tenant gate, which does not tell a disabled tenant from none", () =>
		withAudit({ rows: oneRow }, async (s) => {
			for (const tenantId of [DISABLED_TENANT, "ws_nobody_has"]) {
				s.calls.length = 0;
				const frame = await s.list({ tenantId });
				expect(refusalOf(frame)).toEqual(TENANT_NOT_ENABLED);
				expect(s.calls).toEqual([{ fn: "enabled", tenant: tenantId }]);
			}
			for (const value of [1, "true", undefined, {}]) {
				s.host.enabled = () => value;
				expect(refusalOf(await s.list())).toEqual(TENANT_NOT_ENABLED);
			}
			expect(s.world.tap.attempts).toBe(0);
		}));

	// Test 17.
	test("needs a literal true", () =>
		withAudit({ rows: oneRow }, async (s) => {
			for (const value of [false, 1, "true", undefined, Promise.resolve(1), {}]) {
				s.host.authorize = () => value;
				expect(refusalOf(await s.list())).toEqual(NOT_AUTHORIZED);
			}
			expect(s.world.tap.attempts).toBe(0);
		}));

	// Test 18.
	test("refuses before anything about the request is judged", () =>
		withAudit({ rows: oneRow, auditRead: { maxLookbackMs: 1_000 } }, async (s) => {
			s.host.authorize = () => false;
			for (const values of [
				{ range: { from: new Date(T0).toISOString(), to: new Date(T0 + 1).toISOString() } },
				{},
				{ cursor: "never a cursor" },
				{ resourceType: "folder" },
				{ resourceId: "\u{1F600}".repeat(65) },
			])
				expect(refusalOf(await s.list(values))).toEqual(NOT_AUTHORIZED);
		}));

	// Tests 19 and 78.
	test("is asked with the request alone, frozen and new for every call", () =>
		withAudit({ rows: [moved(0, OTHER_TENANT)] }, async (s) => {
			const seen: ConsoleAuditReadRequest[] = [];
			s.host.authorize = (request) => {
				seen.push(request);
				for (const [target, key] of [
					[request, "tenantId"],
					[request.range, "from"],
					[request.principal, "id"],
				] as const)
					expect(Reflect.set(target, key, "changed")).toBe(false);
				return true;
			};
			const range = { from: "2026-01-02T01:00:00+01:00", to: RANGE.to };
			await s.page({ range, resourceId: "prj_1", authorizationId: "apr_1", order: "asc" });
			const full = {
				operation: "audit.list",
				principal: CONSOLE,
				tenantId: TENANT,
				resourceType: "project",
				range,
				order: "asc",
				resourceId: "prj_1",
				authorizationId: "apr_1",
			} as const;
			// At the start and while collecting, then once more before release.
			const pair = [full, { ...full, tenantId: OTHER_TENANT }];
			expect(seen).toEqual([...pair, ...pair]);
			for (const request of seen)
				for (const part of [request, request.range, request.principal])
					expect(Object.isFrozen(part)).toBe(true);
			expect(new Set(seen).size).toBe(4);
			expect(new Set(seen.map((request) => request.range)).size).toBe(4);
			seen.length = 0;
			await s.page();
			expect(Object.keys(seen[0] as object).sort()).toEqual([
				"operation",
				"order",
				"principal",
				"range",
				"resourceType",
				"tenantId",
			]);
		}));

	test("cannot change what a walk with a filter reads or seals", () =>
		withAudit(
			{ rows: many(6, (i) => row(i, { resourceId: i % 2 ? "prj_2" : "prj_1" })) },
			async (s) => {
				s.host.authorize = (request) => {
					for (const [target, key, value] of [
						[request, "resourceId", "prj_2"],
						[request, "tenantId", OTHER_TENANT],
						[request, "order", "asc"],
						[request.range, "from", "2026-01-02T12:00:00Z"],
					] as const)
						Reflect.set(target, key, value);
					return true;
				};
				const values = { resourceId: "prj_1", limit: 1 };
				const pages = await s.walk(values);
				expect(pages.flatMap(shown)).toEqual([4, 2, 0]);
				// The cursor belongs to the request as it was sent.
				const cursor = pages[0]?.nextCursor as string;
				expect(refusalOf(await s.list({ ...values, resourceId: "prj_2", cursor }))).toEqual(CURSOR);
			},
		));

	test("keeps the principal the connector was created with", async () => {
		const consolePrincipal = { type: "service", id: "rolebook-console" };
		await withAudit({ rows: oneRow, overrides: { consolePrincipal } }, async (s) => {
			consolePrincipal.id = "someone-else";
			await s.page();
			expect(s.calls.at(-1)?.request?.principal).toEqual(CONSOLE);
		});
	});

	// Test 21.
	test("is asked again before release: the tenant first, then the permission", () =>
		withAudit({ rows: [moved(0, OTHER_TENANT)] }, async (s) => {
			let read = false;
			s.world.tap.before = () => {
				read = true;
			};
			s.host.enabled = (tenant) => tenant !== TENANT || !read;
			expect(refusalOf(await s.list())).toEqual(TENANT_NOT_ENABLED);
			expect(s.calls.map(({ fn, tenant }) => [fn, tenant])).toEqual([
				["enabled", TENANT],
				["authorize", TENANT],
				["enabled", OTHER_TENANT],
				["authorize", OTHER_TENANT],
				["enabled", TENANT],
			]);
			read = false;
			s.calls.length = 0;
			s.host.enabled = () => true;
			s.host.authorize = ({ tenantId }) => tenantId !== TENANT || !read;
			expect(refusalOf(await s.list())).toEqual(NOT_AUTHORIZED);
			// No other tenant is asked about for a page that is already refused.
			expect(others(s)).toEqual([OTHER_TENANT, OTHER_TENANT]);
			expect(s.events("audit_read")).toEqual([]);
		}));

	// Test 25.
	test("is asked again when a completed envelope is delivered again", () =>
		withAudit({ rows: oneRow }, async (s) => {
			const id = await s.send();
			expect((await s.result(id)).ok).toBe(true);
			const once = s.calls.length;
			expect((await s.resend(id)).ok).toBe(true);
			expect(s.calls).toHaveLength(2 * once);
			expect(s.world.tap.attempts).toBe(2);
			s.host.enabled = () => false;
			expect(refusalOf(await s.resend(id))).toEqual(TENANT_NOT_ENABLED);
			expect(s.world.tap.attempts).toBe(2);
		}));

	test("a duplicate of a running command is asked to come back", () =>
		withAudit({ rows: oneRow }, async (s) => {
			const gate = Promise.withResolvers<boolean>();
			s.host.authorize = () => gate.promise;
			const id = await s.send();
			await s.until(() => s.calls.find((call) => call.fn === "authorize"));
			s.cloud.resend(id);
			expect(refusalOf(await s.result(id))).toEqual(BUSY);
			gate.resolve(true);
			expect((await s.result(id, 2)).ok).toBe(true);
			expect(s.world.tap.attempts).toBe(1);
		}));
});

describe("tenants", () => {
	// Test 22.
	test.each(ORDERS)("never share a page, %s", (order) =>
		withAudit(
			{ rows: many(40, (i) => row(i, { tenantId: i % 2 ? OTHER_TENANT : TENANT })) },
			async (s) => {
				for (const [tenantId, rest] of [
					[TENANT, 0],
					[OTHER_TENANT, 1],
				] as const) {
					const pages = await s.walk({ tenantId, order, limit: 7 });
					const events = pages.flatMap((page) => page.events);
					expect(events).toHaveLength(20);
					for (const page of pages) for (const index of shown(page)) expect(index % 2).toBe(rest);
					for (const event of events) expect(event.tenantId).toBe(tenantId);
				}
			},
		),
	);

	// Test 23; the other resource type is with the two types above.
	test("a cursor is bound to everything that selects or orders rows", () =>
		withAudit({ rows: many(5) }, async (s) => {
			const cursor = (await s.page({ limit: 1 })).nextCursor as string;
			for (const values of [
				{ tenantId: OTHER_TENANT },
				{ range: { ...RANGE, from: "2026-01-01T00:00:00Z" } },
				{ range: { ...RANGE, to: "2026-01-04T00:00:00Z" } },
				// The same instant, spelled in another way.
				{ range: { ...RANGE, from: "2026-01-02T00:00:00.000Z" } },
				{ order: "asc" as const },
				{ resourceId: "prj_1" },
				{ resourceId: "prj_2" },
			])
				expect(refusalOf(await s.list({ ...values, cursor }))).toEqual(CURSOR);
			expect(shown(await s.page({ cursor, limit: 1 }))).toEqual([3]);
			expect(s.world.tap.attempts).toBe(2);
		}));

	// Test 79.
	test("a cursor is not bound to the limit or the reference of an approval", () =>
		withAudit(
			{
				rows: many(8),
				overrides: {
					directory: {
						listResources: async () => ({ items: [], nextCursor: "host" }),
					} as never,
				},
			},
			async (s) => {
				let cursor = (await s.page({ limit: 1, authorizationId: "apr_1" })).nextCursor as string;
				for (const values of [
					{ limit: 2, authorizationId: "apr_1" },
					{ limit: 1, authorizationId: "apr_2" },
					{ limit: 1 },
					{ limit: 1, authorizationId: "apr_3" },
				])
					cursor = (await s.page({ ...values, cursor })).nextCursor as string;
				expect(shown(await s.page({ cursor }))).toEqual([1, 0]);
				// Another command's cursor, and ours to it.
				const directory = { tenantId: TENANT, type: "project", limit: 10 };
				const now = {
					issuedAt: new Date(T0).toISOString(),
					expiresAt: new Date(T0 + 15_000).toISOString(),
				};
				const listed = await s.cloud.signAndSend("directory.listResources", directory, now);
				const answer = await s.result(listed.id);
				if (!answer.ok) throw new Error(answer.error.code);
				const theirs = (answer.result as { nextCursor: string }).nextCursor;
				expect(refusalOf(await s.list({ cursor: theirs }))).toEqual(CURSOR);
				for (const [value, expected] of [
					[theirs, undefined],
					[cursor, CURSOR],
				] as const) {
					const params = { ...directory, cursor: value };
					const { id } = await s.cloud.signAndSend("directory.listResources", params, now);
					const back = await s.result(id);
					expect(back.ok ? undefined : refusalOf(back)).toEqual(expected);
				}
			},
		));

	// Tests 24 and 100.
	test("a cursor that is not this connector's own is refused", () =>
		withAudit({ rows: many(5) }, async (s) => {
			const cursor = (await s.page({ limit: 1 })).nextCursor as string;
			for (const bad of [
				altered(cursor, -3),
				altered(cursor, 0),
				cursor.slice(0, -1),
				cursor.slice(0, 100),
				"never a cursor",
				"A".repeat(1_618),
			])
				expect(refusalOf(await s.list({ cursor: bad }))).toEqual(CURSOR);
			// The same object after a reconnect keeps its key.
			s.cloud.close(1012);
			await s.until(() => s.events("disconnected").at(0));
			await s.ready();
			expect(shown(await s.page({ cursor, limit: 1 }))).toEqual([3]);
			// A new object on the same database does not have it.
			await s.connect();
			expect(refusalOf(await s.list({ cursor }))).toEqual(CURSOR);
			expect(s.events("audit_read")).toEqual([]);
		}));
});

describe("an event that names another tenant", () => {
	// Test 26.
	test("is released when that tenant is enabled and authorized too", () =>
		withAudit({ rows: [moved(0, OTHER_TENANT)] }, async (s) => {
			const page = await s.page();
			expect(page.events).toMatchObject([{ fromTenantId: TENANT, toTenantId: OTHER_TENANT }]);
			expect(others(s)).toEqual(Array.from({ length: 4 }, () => OTHER_TENANT));
		}));

	// Tests 27, 28 and 29.
	test("is left out when that tenant is not enabled, whatever its action", () =>
		withAudit(
			{
				rows: [
					row(0),
					moved(1, DISABLED_TENANT),
					row(2, { fromTenantId: DISABLED_TENANT }),
					row(3, { action: "resource.deleted", toTenantId: DISABLED_TENANT }),
					row(4),
				],
			},
			async (s) => {
				expect(shown(await s.page())).toEqual([4, 0]);
				expect(others(s)).toEqual([DISABLED_TENANT]);
				s.host.enabled = () => true;
				s.host.authorize = ({ tenantId }) => tenantId === TENANT;
				expect(shown(await s.page())).toEqual([4, 0]);
				s.host.authorize = ({ tenantId }) => (tenantId === TENANT ? true : 1);
				expect(shown(await s.page())).toEqual([4, 0]);
				s.host.authorize = () => true;
				expect(shown(await s.page())).toEqual([4, 3, 2, 1, 0]);
			},
		));

	// Test 30.
	test("naming two needs both", () =>
		withAudit(
			{ rows: [row(0, { fromTenantId: OTHER_TENANT, toTenantId: THIRD_TENANT })] },
			async (s) => {
				for (const [allowed, expected] of [
					[[], 0],
					[[OTHER_TENANT], 0],
					[[THIRD_TENANT], 0],
					[[OTHER_TENANT, THIRD_TENANT], 1],
				] as const) {
					s.host.enabled = (tenant) =>
						tenant === TENANT || (allowed as readonly string[]).includes(tenant);
					expect((await s.page()).events).toHaveLength(expected);
				}
			},
		));

	// Test 31, Bun's SQLite driver.
	test("names it by its exact text, a leading byte order mark included", () =>
		withAudit({ rows: [moved(0, `\uFEFF${TENANT}`), row(1)] }, async (s) => {
			expect(shown(await s.page())).toEqual([1]);
			expect(others(s)).toEqual([`\uFEFF${TENANT}`]);
			s.host.enabled = () => true;
			const released = await s.page();
			expect(released.events.at(-1)?.toTenantId).toBe(`\uFEFF${TENANT}`);
		}));

	// Test 32.
	test("fails the command when its check throws, and is there once the check answers", () =>
		withAudit({ rows: [row(0), moved(1, OTHER_TENANT), row(2)] }, async (s) => {
			const first = await s.page({ limit: 1 });
			const values = { cursor: first.nextCursor as string };
			const fail = () => {
				throw new Error("host");
			};
			for (const broken of [
				{ enabled: (tenant: string) => tenant === TENANT || fail(), authorize: () => true },
				{
					enabled: () => true,
					authorize: ({ tenantId }: ConsoleAuditReadRequest) => tenantId === TENANT || fail(),
				},
			]) {
				Object.assign(s.host, broken);
				expect(refusalOf(await s.list(values))).toEqual({ code: "INTERNAL", retryable: true });
			}
			Object.assign(s.host, { enabled: () => true, authorize: () => true });
			expect(shown(await s.page(values))).toEqual([1, 0]);
			expect(s.events("audit_read")).toEqual([]);
		}));

	// Test 33.
	test("may leave a page empty; the next one starts after it", () =>
		withAudit({ rows: [row(0), ...many(5, (i) => moved(i + 1, DISABLED_TENANT))] }, async (s) => {
			const empty = await s.page({ limit: 1 });
			expect(empty).toMatchObject({ events: [], exhausted: false });
			const next = await s.page({ limit: 1, cursor: empty.nextCursor as string });
			expect(shown(next)).toEqual([0]);
			expect(next.exhausted).toBe(true);
		}));

	// Tests 34 and 82.
	test("is asked about once per tenant while collecting and once at release", () =>
		withAudit({ rows: many(100, (i) => moved(i, OTHER_TENANT)) }, async (s) => {
			expect((await s.page()).events).toHaveLength(100);
			for (const fn of ["enabled", "authorize"] as const)
				expect(others(s, fn)).toEqual([OTHER_TENANT, OTHER_TENANT]);
			s.calls.length = 0;
			s.host.enabled = (tenant) => tenant === TENANT;
			expect(await s.page()).toEqual({ events: [], nextCursor: null, exhausted: true });
			expect(others(s)).toEqual([OTHER_TENANT]);
		}));

	/** Answers for `tenant` as given while the page is collected, and `then` once it is released. */
	const changing = (tenant: string, then: () => unknown) => {
		let asked = 0;
		return (candidate: string) => {
			if (candidate !== tenant) return true;
			asked += 1;
			return asked === 1 ? true : then();
		};
	};
	// Test 35.
	test("is dropped at release when its tenant was disabled meanwhile", () =>
		withAudit({ rows: [row(0), moved(1, OTHER_TENANT), row(2), row(3)] }, async (s) => {
			const kept = await s.page({ limit: 3 });
			expect(shown(kept)).toEqual([3, 2, 1]);
			s.host.enabled = changing(OTHER_TENANT, () => false);
			const dropped = await s.page({ limit: 3 });
			expect(shown(dropped)).toEqual([3, 2]);
			// The cursor still moves past the dropped row.
			expect(shown(await s.page({ cursor: dropped.nextCursor as string }))).toEqual([0]);
		}));

	// Test 81.
	test.each(["disabled", "refused"])("can empty a whole page at release, %s", (how) =>
		withAudit({ rows: many(101, (i) => moved(i, OTHER_TENANT)) }, async (s) => {
			const change = () => {
				const answer = changing(OTHER_TENANT, () => false);
				if (how === "disabled") s.host.enabled = answer;
				else {
					s.host.enabled = () => true;
					s.host.authorize = ({ tenantId }) => answer(tenantId);
				}
			};
			change();
			const empty = await s.page();
			expect(empty).toMatchObject({ events: [], exhausted: false });
			change();
			expect(await s.page({ cursor: empty.nextCursor as string })).toEqual({
				events: [],
				nextCursor: null,
				exhausted: true,
			});
		}),
	);
	test("can be the last of a page and the only one dropped", () =>
		withAudit({ rows: [row(0), moved(1, OTHER_TENANT), row(2)] }, async (s) => {
			s.host.enabled = changing(OTHER_TENANT, () => false);
			const page = await s.page({ limit: 2 });
			expect(shown(page)).toEqual([2]);
			expect(shown(await s.page({ cursor: page.nextCursor as string }))).toEqual([0]);
		}));

	// Test 83.
	test("shares its answer with other rows, tenant by tenant", () =>
		withAudit(
			{
				rows: [
					moved(0, OTHER_TENANT),
					moved(1, THIRD_TENANT),
					row(2, { fromTenantId: OTHER_TENANT, toTenantId: THIRD_TENANT }),
					row(3, { fromTenantId: THIRD_TENANT, toTenantId: OTHER_TENANT }),
					moved(4, THIRD_TENANT),
				],
			},
			async (s) => {
				s.host.enabled = changing(OTHER_TENANT, () => false);
				expect(shown(await s.page())).toEqual([4, 1]);
				// Collecting asks for each once, and release for each once more.
				expect(others(s, "enabled").sort()).toEqual(
					[OTHER_TENANT, OTHER_TENANT, THIRD_TENANT, THIRD_TENANT].sort(),
				);
			},
		));

	// Test 86.
	test("fails the command when its check throws at release", () =>
		withAudit({ rows: [row(0), moved(1, OTHER_TENANT)] }, async (s) => {
			s.host.enabled = () => true;
			const answer = changing(OTHER_TENANT, () => {
				throw new Error("host");
			});
			s.host.authorize = ({ tenantId }) => answer(tenantId);
			expect(refusalOf(await s.list())).toEqual({ code: "INTERNAL", retryable: true });
		}));

	// Test 36.
	test("leaves no field and no identifier of itself behind", () => {
		const secret = {
			resourceId: "prj_withheld_a1",
			actorId: "usr_withheld_b2",
			eventId: "event_withheld_c3",
			toTenantId: "ws_withheld_d4",
			idempotencyKey: "key_withheld_e5",
		};
		const rows = [row(0), moved(1, secret.toTenantId, secret), row(2)];
		return withAudit({ rows }, async (s) => {
			const released = await s.page({ limit: 1 });
			const withheld = await s.page({ limit: 1, cursor: released.nextCursor as string });
			// It asked for one releasable row, so it went past the withheld one.
			expect(shown(withheld)).toEqual([0]);
			await s.world.insert(
				many(5, (i) =>
					moved(i + 10, secret.toTenantId, { ...secret, eventId: `${secret.eventId}_${i}` }),
				),
			);
			const empty = await s.page({ limit: 1 });
			expect(empty.events).toEqual([]);
			expect(empty.nextCursor).toHaveLength((released.nextCursor as string).length);
			expect(empty.nextCursor).toHaveLength(1_618);
			s.world.tap.before = () => {
				throw new Error(JSON.stringify(secret));
			};
			await s.list();
			for (const frame of s.results())
				if (frame.ok)
					expect(Object.keys(frame.result as object).sort()).toEqual([
						"events",
						"exhausted",
						"nextCursor",
					]);
			const written = JSON.stringify(s.log);
			for (const value of Object.values(secret)) expect(written).not.toContain(value);
			expect(written).toContain("usr_owner");
		});
	});
});

describe("a page ends", () => {
	// Test 37.
	test("at its limit, after one statement that asks for one row more", () =>
		withAudit({ rows: many(250) }, async (s) => {
			const page = await s.page({ limit: 100 });
			expect(page.events).toHaveLength(100);
			expect(page.exhausted).toBe(false);
			expect(s.world.tap.statements).toHaveLength(1);
			expect(s.world.tap.statements[0]?.values.at(-1)).toBe(101);
		}));

	// Test 38.
	test("after five reader calls, wherever they got", () =>
		withAudit(
			{
				rows: many(610, (i) => (i < 600 ? moved(i, DISABLED_TENANT) : row(i))),
			},
			async (s) => {
				const first = await s.page({ order: "asc" });
				expect(first).toMatchObject({ events: [], exhausted: false });
				expect(s.world.tap.attempts).toBe(5);
				const second = await s.page({ order: "asc", cursor: first.nextCursor as string });
				expect(shown(second)).toEqual(Array.from({ length: 10 }, (_, i) => 600 + i));
				expect(second.exhausted).toBe(true);
				// The second page went on at row 500, the first it had not consumed.
				expect(s.world.tap.statements[5]?.values).toContain(Date.parse(row(499).occurredAt));
			},
		));

	// Test 39.
	test("after five rows at a limit of one", () =>
		withAudit({ rows: many(20, (i) => moved(i, DISABLED_TENANT)) }, async (s) => {
			const page = await s.page({ limit: 1, order: "asc" });
			expect(page).toMatchObject({ events: [], exhausted: false });
			expect(s.world.tap.attempts).toBe(5);
			s.host.enabled = () => true;
			const next = await s.page({ limit: 1, order: "asc", cursor: page.nextCursor as string });
			expect(shown(next)).toEqual([5]);
		}));

	// Test 93.
	test("as exhausted when the fifth call reaches the end", () =>
		withAudit({ rows: many(500, (i) => moved(i, DISABLED_TENANT)) }, async (s) => {
			expect(await s.page()).toEqual({ events: [], nextCursor: null, exhausted: true });
			expect(s.world.tap.attempts).toBe(5);
			await s.world.insert([moved(500, DISABLED_TENANT)]);
			const pages = await s.walk();
			expect(pages.map((page) => page.exhausted)).toEqual([false, true]);
		}));

	// Test 42, the reader's end.
	test("as exhausted when the last event is also the last it may hold", () =>
		withAudit({ rows: many(3) }, async (s) => {
			expect(await s.page({ limit: 3 })).toMatchObject({ nextCursor: null, exhausted: true });
			expect(await s.page({ limit: 2 })).toMatchObject({ exhausted: false });
		}));

	// Test 90.
	test.each(ORDERS)("empty until the walk reaches what may be seen, %s", (order) =>
		withAudit(
			{
				rows: many(23, (i) => (i < 11 || i > 12 ? moved(i, DISABLED_TENANT) : row(i))),
			},
			async (s) => {
				const pages = await s.walk({ order, limit: 1 });
				expect(pages[0]?.events).toEqual([]);
				expect(pages.flatMap((page) => page.events)).toEqual(
					(await reference(
						s.world,
						order,
						({ otherTenantIds }) => otherTenantIds.length === 0,
					)) as Page["events"],
				);
			},
		),
	);
});

/** Every public ID of a move at its longest in JSON: 128 control characters, six bytes each. */
const wide = (index: number) => {
	const id = "\u0001".repeat(128);
	const other = "\u0002".repeat(128);
	return moved(index, other, {
		tenantId: id,
		resourceId: id,
		eventId: `e${index}`,
		actorType: id,
		actorId: id,
		subjectType: id,
		subjectId: id,
		invitationId: id,
		fromTenantId: id,
	});
};
const WIDE = { tenantId: "\u0001".repeat(128) };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

describe("a page of large events", () => {
	const open = async (rows = many(100, wide)) => {
		const s = await auditScenario({ rows });
		s.host.enabled = () => true;
		return s;
	};
	// Tests 40, 43 and 44.
	test.each(ORDERS)("ends before it passes 512 KiB, and loses nothing, %s", async (order) => {
		const s = await open();
		try {
			const all = await reference(s.world, order, undefined, WIDE);
			const stored = await s.walk({ ...WIDE, order });
			// The fixture is large enough to make the point.
			const events = stored.flatMap((page) => page.events);
			expect(all).toHaveLength(100);
			expect(bytes(all)).toBeGreaterThan(524_288);
			expect(events).toEqual(all as Page["events"]);
			const [first, second] = stored as [Page, Page];
			expect(first.exhausted).toBe(false);
			expect(first.events.length).toBeLessThan(100);
			expect(bytes(first)).toBeLessThanOrEqual(524_288);
			// One more would not have fitted.
			expect(2_200 + bytes([...first.events, second.events[0]])).toBeGreaterThan(524_288);
			for (const frame of s.frames()) expect(bytes(frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
			const indexes = stored.flatMap(shown);
			const expected = Array.from({ length: 100 }, (_, i) => (order === "asc" ? i : 99 - i));
			expect(indexes).toEqual(expected);
			expect(new Set(stored.flatMap(ids)).size).toBe(100);
		} finally {
			await s.dispose();
		}
	});

	// Test 42, the byte budget.
	test("is not the end, although its reader page was", async () => {
		const s = await open();
		try {
			const page = await s.page(WIDE);
			expect(s.world.tap.attempts).toBe(1);
			expect(page.exhausted).toBe(false);
		} finally {
			await s.dispose();
		}
	});

	// Test 74.
	test("fails as a whole for a bad row past its end, if it was read", async () => {
		const s = await open(
			many(100, (i) => (i === 95 ? { ...wide(i), action: "unknown" } : wide(i))),
		);
		try {
			expect(refusalOf(await s.list({ ...WIDE, order: "asc" }))).toEqual({
				code: "INTERNAL",
				retryable: false,
				details: { code: "INVALID_AUDIT_ROW" },
			});
			expect(s.world.tap.attempts).toBe(1);
			expect(s.events("audit_read")).toEqual([{ type: "audit_read", reason: "invalid_audit_row" }]);
			expect((await s.page({ ...WIDE, order: "asc", limit: 95 })).events.length).toBeGreaterThan(0);
		} finally {
			await s.dispose();
		}
	});
});

// Test 43: the walk after a page that ended for each reason. The share is in audit-read-time.test.ts.
test.each([
	["the limit", 10, many(35, (i) => (i % 3 ? row(i) : moved(i, DISABLED_TENANT)))],
	["the reader calls", 2, many(35, (i) => (i < 20 ? moved(i, DISABLED_TENANT) : row(i)))],
] as const)("a walk past %s misses and repeats nothing", (_name, limit, rows) =>
	withAudit({ rows }, async (s) => {
		for (const order of ORDERS) {
			const pages = await s.walk({ order, limit });
			expect(pages.length).toBeGreaterThan(1);
			expect(pages.flatMap((page) => page.events)).toEqual(
				(await reference(
					s.world,
					order,
					({ otherTenantIds }) => otherTenantIds.length === 0,
				)) as Page["events"],
			);
		}
	}),
);
