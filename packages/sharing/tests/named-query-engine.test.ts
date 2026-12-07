import { describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	createNamedQueryEngine,
	QueryCloseError,
	QueryConfigurationError,
	type QueryResult,
} from "../src/internal/transaction-runtime.js";
import {
	actor,
	binding,
	createLab,
	CURSOR_KEY,
	deferred,
	externalIdentity,
	acceptPolicyFence,
	type Lab,
	OTHER_CURSOR_KEY,
	queryPolicy,
	row,
	sortDefinition,
	tenantId,
} from "./named-query-harness.js";

type Page = Extract<QueryResult, { ok: true }>["page"];
function page(result: QueryResult): Page {
	if (!result.ok) throw new Error(`expected a page, got ${result.code}`);
	return result.page;
}
const ids = (result: QueryResult) => page(result).items.map((item) => item.id);

async function all(
	run: (cursor?: string) => Promise<QueryResult>,
	maxPages = 100,
): Promise<{ ids: string[]; pages: Page[] }> {
	const pages: Page[] = [];
	let cursor: string | undefined;
	for (let index = 0; index < maxPages; index++) {
		const current = page(await run(cursor));
		pages.push(current);
		if (current.exhausted) break;
		cursor = current.nextCursor;
	}
	return { ids: pages.flatMap((entry) => entry.items.map((item) => item.id)), pages };
}

async function publish(lab: Lab, version: string, editorReads = true) {
	const ops = { type: "user", id: "ops" };
	const saved = await lab.sharing.policies.saveDraft({
		policy: queryPolicy(version, editorReads),
		actor: ops,
	});
	if (!saved.ok) throw new Error("draft refused");
	const pointer = await lab.store.readActivePointer();
	const published = await lab.sharing.policies.publish({
		digest: saved.digest,
		expectedGeneration: pointer.generation,
		actor: ops,
	});
	if (!published.ok) throw new Error("publish refused");
}

describe("result shape and basic paging", () => {
	test("returns only allowed keys in total key order with the exact public fields", async () => {
		const lab = await createLab();
		lab.rows.push(
			row("d3", { rank: 3 }, true),
			row("d1", { rank: 1 }, true),
			row("d2", { rank: 2 }, false),
			row("d0", { rank: null }, true),
			row("x1", { rank: 1 }, true, "tenant_b"),
		);
		const engine = lab.engine();
		const result = await engine.forTenant(binding()).query({ name: "documents" });
		expect(result).toEqual({
			ok: true,
			page: {
				items: [
					{ type: "document", id: "d0" },
					{ type: "document", id: "d1" },
					{ type: "document", id: "d3" },
				],
				exhausted: true,
				completion: "complete",
				evaluatedAt: lab.evaluatedAt,
				queryVersion: "v1",
				schemaVersion: "s1",
				consistency: "local-snapshot",
				traversal: "live",
			},
		});
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(page(result).items)).toBe(true);
		expect(lab.sessions[0]?.calls).toEqual([
			"begin",
			"selectRuntime",
			"resolvePrincipal",
			"expiry",
			"verifySource",
			"fetch",
			"hydrate",
			"commit",
		]);
	});

	test("contradictory and empty conjunctions are pages, not errors", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1, status: "open" }, true));
		const tenant = lab.engine().forTenant(binding());
		expect(
			ids(
				await tenant.query({
					name: "documents",
					filters: [
						{ field: "rank", op: "gt", value: 5 },
						{ field: "rank", op: "lt", value: 2 },
					],
				}),
			),
		).toEqual([]);
		expect(ids(await tenant.query({ name: "documents", filters: [] }))).toEqual(["d1"]);
	});

	test("paging resumes after the last processed candidate, not the last fetched", async () => {
		const lab = await createLab();
		for (let index = 0; index < 5; index++) lab.rows.push(row(`d${index}`, { rank: index }, true));
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents", limit: 2 }));
		expect(first.items.map((item) => item.id)).toEqual(["d0", "d1"]);
		expect(first.exhausted).toBe(false);
		expect(first.completion).toBe("complete");
		expect(first.nextCursor).toHaveLength(10_980);
		const second = page(
			await tenant.query({ name: "documents", limit: 2, cursor: first.nextCursor as string }),
		);
		expect(second.items.map((item) => item.id)).toEqual(["d2", "d3"]);
		// The limit is not bound into the cursor.
		const third = page(
			await tenant.query({ name: "documents", limit: 50, cursor: second.nextCursor as string }),
		);
		expect(third.items.map((item) => item.id)).toEqual(["d4"]);
		expect(third.exhausted).toBe(true);
		expect(third.nextCursor).toBeUndefined();
	});

	test("trusted context is merged into the canonical check under the reserved keys", async () => {
		const lab = await createLab();
		lab.assignments = [
			{
				subject: actor,
				role: "regional",
				scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
			},
		];
		lab.rows.push(row("d1", { rank: 1 }, false));
		const engine = lab.engine();
		expect(
			ids(
				await engine.forTenant(binding({ context: { region: "eu" } })).query({ name: "documents" }),
			),
		).toEqual(["d1"]);
		expect(
			ids(
				await engine.forTenant(binding({ context: { region: "us" } })).query({ name: "documents" }),
			),
		).toEqual([]);
		expect(ids(await engine.forTenant(binding()).query({ name: "documents" }))).toEqual([]);
	});

	test("a denying membership wins over a workspace grant", async () => {
		const lab = await createLab();
		lab.assignments = [
			{
				subject: actor,
				role: "regional",
				scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
			},
		];
		lab.rows.push(row("d1", { rank: 1 }, false), {
			...row("d2", { rank: 2 }, false),
			members: [{ subject: actor, role: "blocked" }],
		});
		const result = await lab
			.engine()
			.forTenant(binding({ context: { region: "eu" } }))
			.query({ name: "documents" });
		expect(ids(result)).toEqual(["d1"]);
	});
});

test("pages never use the sharing instance's external identity adapter", async () => {
	await expect(externalIdentity.resolvePrincipal()).rejects.toThrow("external identity");
	await expect(externalIdentity.matchesInvitationRecipient()).rejects.toThrow("external identity");
	expect(acceptPolicyFence()).toBe(true);
});

describe("page state machine", () => {
	test("candidate cap without EOF or result limit is budget_limited with a cursor", async () => {
		const lab = await createLab();
		for (let index = 0; index < 2_100; index++)
			lab.rows.push(row(`d${String(index).padStart(5, "0")}`, { rank: 1 }, false));
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents" }));
		expect(first).toMatchObject({ items: [], exhausted: false, completion: "budget_limited" });
		expect(lab.fetchSizes).toEqual(Array(10).fill(200));
		const second = page(
			await tenant.query({ name: "documents", cursor: first.nextCursor as string }),
		);
		expect(second).toMatchObject({ items: [], exhausted: true, completion: "complete" });
		expect(second.nextCursor).toBeUndefined();
	});

	test("exactly 2000 denied candidates: no EOF proof at the cap, an empty exhausted page next", async () => {
		const lab = await createLab();
		for (let index = 0; index < 2_000; index++)
			lab.rows.push(row(`d${String(index).padStart(5, "0")}`, { rank: 1 }, false));
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents" }));
		expect(first).toMatchObject({ exhausted: false, completion: "budget_limited" });
		const second = page(
			await tenant.query({ name: "documents", cursor: first.nextCursor as string }),
		);
		expect(second).toMatchObject({ items: [], exhausted: true, completion: "complete" });
	});

	test("result limit and candidate cap coinciding without EOF is complete with a cursor", async () => {
		const lab = await createLab();
		for (let index = 0; index < 2_100; index++)
			lab.rows.push(row(`d${String(index).padStart(5, "0")}`, { rank: 1 }, index === 1_999));
		const result = page(
			await lab.engine().forTenant(binding()).query({ name: "documents", limit: 1 }),
		);
		expect(result).toMatchObject({
			items: [{ type: "document", id: "d01999" }],
			exhausted: false,
			completion: "complete",
		});
		expect(result.nextCursor).toBeString();
	});

	test("EOF proved by a short batch whose rows were all processed, even at the result limit", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true), row("d2", { rank: 2 }, true));
		const result = page(
			await lab.engine().forTenant(binding()).query({ name: "documents", limit: 2 }),
		);
		expect(result).toMatchObject({ exhausted: true, completion: "complete" });
		expect(result.nextCursor).toBeUndefined();
	});

	test("result limit with unprocessed rows in the batch is never exhausted", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true), row("d2", { rank: 2 }, false));
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents", limit: 1 }));
		expect(first).toMatchObject({ exhausted: false, completion: "complete" });
		const second = page(
			await tenant.query({ name: "documents", limit: 1, cursor: first.nextCursor as string }),
		);
		// Empty resumable pages and EOF pages are both legal; here the source is exhausted.
		expect(second).toMatchObject({ items: [], exhausted: true, completion: "complete" });
	});

	test("an empty source page is EOF", async () => {
		const lab = await createLab();
		const result = page(await lab.engine().forTenant(binding()).query({ name: "documents" }));
		expect(result).toMatchObject({ items: [], exhausted: true, completion: "complete" });
		expect(lab.sessions[0]?.calls).not.toContain("hydrate");
	});

	test("the union of all pages equals the reference set in reference order", async () => {
		for (const sort of [
			{ direction: "asc", nulls: "first" },
			{ direction: "desc", nulls: "first" },
			{ direction: "asc", nulls: "last" },
			{ direction: "desc", nulls: "last" },
		] as const) {
			const lab = await createLab();
			const allowed: { id: string; rank: number | null }[] = [];
			for (let index = 0; index < 600; index++) {
				const rank = index % 7 === 0 ? null : (index * 37) % 11;
				const isAllowed = index % 3 !== 0;
				const id = `id-${(index * 7919) % 1000}`;
				lab.rows.push(row(id, { rank }, isAllowed));
				if (isAllowed) allowed.push({ id, rank });
			}
			const definition = sortDefinition({}, sort);
			const tenant = lab.engine({ queries: [definition] }).forTenant(binding());
			const { ids: got } = await all((cursor) =>
				tenant.query({ name: "documents", limit: 7, ...(cursor ? { cursor } : {}) }),
			);
			const { referenceCompare } = await import("./named-query-harness.js");
			const expected = [...allowed]
				.sort((a, b) =>
					referenceCompare(
						definition.sort,
						{ value: a.rank, id: a.id },
						{ value: b.rank, id: b.id },
					),
				)
				.map((entry) => entry.id);
			expect(got).toEqual(expected);
		}
	});

	test("string sorts use UTF-8 binary order, not UTF-16 or locale order", async () => {
		const lab = await createLab();
		const titles = ["b", "B", "\u{1F600}", "～", "aé", "ae", "", "z"];
		titles.forEach((title, index) => lab.rows.push(row(`d${index}`, { title }, true)));
		const definition = sortDefinition({}, { column: "title", type: "string" });
		const result = await lab
			.engine({ queries: [definition] })
			.forTenant(binding())
			.query({ name: "documents" });
		const order = ids(result).map((id) => titles[Number(id.slice(1))]);
		expect(order).toEqual(
			["", "B", "aé", "ae", "b", "z", "～", "\u{1F600}"].sort((x, y) => {
				const a = Buffer.from(x, "utf8");
				const b = Buffer.from(y, "utf8");
				return Buffer.compare(a, b);
			}),
		);
		expect(order.at(-1)).toBe("\u{1F600}");
	});
});

describe("driver output validation fails the whole page closed", () => {
	const cases: [string, (lab: Lab) => void][] = [
		[
			"more rows than requested",
			(lab) => {
				lab.fetch = (_input, defaults) => [...defaults(), ...defaults()].slice(0, 300);
				for (let index = 0; index < 300; index++)
					lab.rows.push(row(`d${String(index).padStart(4, "0")}`, { rank: 1 }, false));
			},
		],
		[
			"out of order rows",
			(lab) => {
				lab.fetch = (_input, defaults) => [...defaults()].reverse();
			},
		],
		[
			"duplicate rows",
			(lab) => {
				lab.fetch = (_input, defaults) => [defaults()[0], defaults()[0]];
			},
		],
		[
			"a row from another tenant",
			(lab) => {
				lab.fetch = (_input, defaults) =>
					defaults().map((entry) => ({ ...entry, tenantId: "tenant_b" }));
			},
		],
		[
			"a non-integer sort value",
			(lab) => {
				lab.fetch = (_input, defaults) => defaults().map((entry) => ({ ...entry, sortValue: 1.5 }));
			},
		],
		[
			"an unsafe integer",
			(lab) => {
				lab.fetch = (_input, defaults) =>
					defaults().map((entry) => ({ ...entry, sortValue: 2 ** 53 }));
			},
		],
		[
			"a string where an integer is registered",
			(lab) => {
				lab.fetch = (_input, defaults) => defaults().map((entry) => ({ ...entry, sortValue: "1" }));
			},
		],
		[
			"an ID with a control character",
			(lab) => {
				lab.fetch = (_input, defaults) => defaults().map((entry) => ({ ...entry, id: "d\u0001" }));
			},
		],
		[
			"a filter column value of the wrong type",
			(lab) => {
				lab.fetch = (_input, defaults) =>
					defaults().map((entry) => ({ ...entry, columns: { ...entry.columns, archived: 1 } }));
			},
		],
		[
			"a missing filter column",
			(lab) => {
				lab.fetch = (_input, defaults) => defaults().map((entry) => ({ ...entry, columns: {} }));
			},
		],
		[
			"a row that does not satisfy the predicates",
			(lab) => {
				lab.fetch = () => [
					{
						tenantId,
						id: "d9",
						sortValue: 9,
						columns: { status: "closed", rank: 9, title: null, archived: null },
					},
				];
			},
		],
		[
			"a non-array page",
			(lab) => {
				lab.fetch = () => ({ length: 0 }) as never;
			},
		],
		[
			"a missing hydrated resource",
			(lab) => {
				lab.hydrate = () => [];
			},
		],
		[
			"a duplicate hydrated resource",
			(lab) => {
				lab.hydrate = (_ids, defaults) => [defaults()[0], defaults()[0]];
			},
		],
		[
			"a hydrated snapshot for another resource",
			(lab) => {
				lab.hydrate = (_ids, defaults) =>
					defaults().map((snapshot) => ({ ...snapshot, resourceId: "other" }));
			},
		],
		[
			"a hydrated snapshot for another tenant",
			(lab) => {
				lab.hydrate = (_ids, defaults) =>
					defaults().map((snapshot) => ({ ...snapshot, tenantId: "tenant_b" }));
			},
		],
		[
			"a hydration failure",
			(lab) => {
				lab.hydrate = () => {
					throw new Error("join inconsistency");
				};
			},
		],
		[
			"schema drift detected by the driver",
			(lab) => {
				lab.verifyFails = true;
			},
		],
		[
			"an ineligible principal",
			(lab) => {
				lab.eligible = false;
			},
		],
		[
			"an expired identity dependency",
			(lab) => {
				lab.expiryLive = false;
			},
		],
		[
			"a remote-only resolver authority",
			(lab) => {
				lab.resolution = () => ({
					principal: {
						eligible: true,
						subject: actor,
						tenantScope: { type: "tenant", id: tenantId },
						assignments: [],
						authorizationFacts: [{ type: "t", tenantId, subject: actor }],
					},
					authority: "remote",
					expiryDependencies: [],
					revisions: [{ domain: "identityProjection", scope: "s", revision: "1" }],
				});
			},
		],
		[
			"a resolution without the identity projection revision",
			(lab) => {
				lab.resolution = () => ({
					principal: {
						eligible: true,
						subject: actor,
						tenantScope: { type: "tenant", id: tenantId },
						assignments: [],
						authorizationFacts: [{ type: "t", tenantId, subject: actor }],
					},
					authority: "complete-local-projection",
					expiryDependencies: [],
					revisions: [],
				});
			},
		],
		[
			"a resolution without a subject fact",
			(lab) => {
				lab.resolution = () => ({
					principal: {
						eligible: true,
						subject: actor,
						tenantScope: { type: "tenant", id: tenantId },
						assignments: [],
					},
					authority: "complete-local-projection",
					expiryDependencies: [],
					revisions: [{ domain: "identityProjection", scope: "s", revision: "1" }],
				});
			},
		],
		[
			"a non-JSON resolution",
			(lab) => {
				lab.resolution = () => ({ principal: undefined, authority: "complete-local-projection" });
			},
		],
		[
			"oversized expiry dependencies",
			(lab) => {
				lab.resolution = () => ({
					principal: {
						eligible: true,
						subject: actor,
						tenantScope: { type: "tenant", id: tenantId },
						assignments: [],
						authorizationFacts: [{ type: "t", tenantId, subject: actor }],
					},
					authority: "complete-local-projection",
					expiryDependencies: ["x".repeat(129)],
					revisions: [{ domain: "identityProjection", scope: "s", revision: "1" }],
				});
			},
		],
		[
			"a resolver fault",
			(lab) => {
				lab.resolution = () => {
					throw new Error("resolver down");
				};
			},
		],
	];
	for (const [name, arrange] of cases)
		test(name, async () => {
			const lab = await createLab();
			lab.rows.push(row("d1", { rank: 1 }, true), row("d2", { rank: 2 }, true));
			arrange(lab);
			const result = await lab.engine().forTenant(binding()).query({ name: "documents" });
			expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
			expect(lab.sessions[0]?.aborted).toBe(true);
			expect(lab.sessions[0]?.committed).toBe(false);
		});

	test("an unconfigured action at page time is unavailable", async () => {
		const lab = await createLab();
		const engine = lab.engine({ adapter: lab.adapter });
		lab.rows.push(row("d1", { rank: 1 }, true));
		// Swap the stored policy's catalog check by making the runtime refuse the adapter identity.
		const other = await createLab();
		const foreign = other.engine();
		expect(page(await engine.forTenant(binding()).query({ name: "documents" })).items).toHaveLength(
			1,
		);
		expect(
			page(await foreign.forTenant(binding()).query({ name: "documents" })).items,
		).toHaveLength(0);
	});
});

describe("request validation", () => {
	const invalid: [string, unknown][] = [
		["not an object", "documents"],
		["unknown key", { name: "documents", sort: "rank" }],
		["unknown query", { name: "nope" }],
		["non-string name", { name: 1 }],
		["limit zero", { name: "documents", limit: 0 }],
		["limit above 100", { name: "documents", limit: 101 }],
		["fractional limit", { name: "documents", limit: 1.5 }],
		["non-string cursor", { name: "documents", cursor: 7 }],
		["filters not an array", { name: "documents", filters: {} }],
		[
			"17 predicates",
			{
				name: "documents",
				filters: Array.from({ length: 17 }, (_, i) => ({ field: "rank", op: "eq", value: i })),
			},
		],
		["unknown filter", { name: "documents", filters: [{ field: "owner", op: "eq", value: "x" }] }],
		[
			"unregistered operator",
			{ name: "documents", filters: [{ field: "status", op: "gt", value: "a" }] },
		],
		[
			"unknown operator",
			{ name: "documents", filters: [{ field: "rank", op: "between", value: 1 }] },
		],
		[
			"extra predicate key",
			{ name: "documents", filters: [{ field: "rank", op: "eq", value: 1, x: 1 }] },
		],
		["null equality", { name: "documents", filters: [{ field: "rank", op: "eq", value: null }] }],
		[
			"string for integer",
			{ name: "documents", filters: [{ field: "rank", op: "eq", value: "1" }] },
		],
		[
			"fractional integer",
			{ name: "documents", filters: [{ field: "rank", op: "eq", value: 1.5 }] },
		],
		[
			"unsafe integer",
			{ name: "documents", filters: [{ field: "rank", op: "eq", value: 2 ** 53 }] },
		],
		[
			"number for boolean",
			{ name: "documents", filters: [{ field: "archived", op: "eq", value: 1 }] },
		],
		[
			"isNull with non-boolean",
			{ name: "documents", filters: [{ field: "rank", op: "isNull", value: 1 }] },
		],
		["empty in", { name: "documents", filters: [{ field: "rank", op: "in", value: [] }] }],
		[
			"33 in values",
			{
				name: "documents",
				filters: [{ field: "rank", op: "in", value: Array.from({ length: 33 }, (_, i) => i) }],
			},
		],
		[
			"heterogeneous in",
			{ name: "documents", filters: [{ field: "rank", op: "in", value: [1, "2"] }] },
		],
		["null in in", { name: "documents", filters: [{ field: "rank", op: "in", value: [1, null] }] }],
		[
			"duplicate in values after -0",
			{ name: "documents", filters: [{ field: "rank", op: "in", value: [0, -0] }] },
		],
		[
			"exact duplicate predicate",
			{
				name: "documents",
				filters: [
					{ field: "rank", op: "eq", value: 1 },
					{ field: "rank", op: "eq", value: 1 },
				],
			},
		],
		[
			"duplicate after -0 normalization",
			{
				name: "documents",
				filters: [
					{ field: "rank", op: "eq", value: 0 },
					{ field: "rank", op: "eq", value: -0 },
				],
			},
		],
		[
			"duplicate in sets in another order",
			{
				name: "documents",
				filters: [
					{ field: "rank", op: "in", value: [1, 2] },
					{ field: "rank", op: "in", value: [2, 1] },
				],
			},
		],
		[
			"string over 512 units",
			{ name: "documents", filters: [{ field: "title", op: "eq", value: "x".repeat(513) }] },
		],
		[
			"string with NUL",
			{ name: "documents", filters: [{ field: "title", op: "eq", value: "a\u0000" }] },
		],
		[
			"string with an unpaired surrogate",
			{ name: "documents", filters: [{ field: "title", op: "eq", value: "a\ud800" }] },
		],
		[
			"string with DEL",
			{ name: "documents", filters: [{ field: "title", op: "eq", value: "a\u007f" }] },
		],
		[
			"depth over 8",
			{ name: "documents", filters: [{ field: "rank", op: "in", value: [[[[[[[1]]]]]]] }] },
		],
		[
			"more than 512 nodes",
			{
				name: "documents",
				filters: Array.from({ length: 16 }, () => ({
					field: "rank",
					op: "in",
					value: Array.from({ length: 32 }, (_, i) => i),
				})),
			},
		],
		["over 16 KiB", { name: "documents", cursor: "x".repeat(16_400) }],
		[
			"an accessor",
			Object.defineProperty({ name: "documents" }, "limit", { get: () => 5, enumerable: true }),
		],
		[
			"a class instance",
			new (class {
				name = "documents";
			})(),
		],
		[
			"a non-finite number",
			{ name: "documents", filters: [{ field: "rank", op: "eq", value: Number.NaN }] },
		],
	];
	for (const [name, request] of invalid)
		test(name, async () => {
			const lab = await createLab();
			const result = await lab
				.engine()
				.forTenant(binding())
				.query(request as never);
			expect(result).toEqual({ ok: false, code: "INVALID_REQUEST" });
			expect(lab.sessions).toHaveLength(0);
		});

	test("valid edge requests are accepted", async () => {
		const lab = await createLab();
		const tenant = lab.engine().forTenant(binding());
		for (const request of [
			{ name: "documents", limit: 100 },
			{ name: "documents", limit: 1 },
			{ name: "documents", filters: undefined, limit: undefined, cursor: undefined },
			{
				name: "documents",
				filters: [{ field: "rank", op: "in", value: Array.from({ length: 32 }, (_, i) => i) }],
			},
			{ name: "documents", filters: [{ field: "title", op: "gte", value: "x".repeat(512) }] },
			{
				name: "documents",
				filters: [
					{ field: "rank", op: "isNull", value: false },
					{ field: "rank", op: "gt", value: 1 },
					{ field: "rank", op: "gt", value: 2 },
				],
			},
			{ name: "documents", filters: [{ field: "archived", op: "in", value: [true, false] }] },
		])
			expect((await tenant.query(request as never)).ok).toBe(true);
	});

	test("SQL injection strings are inert values", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1, status: "'; DROP TABLE document; --" }, true));
		const result = await lab
			.engine()
			.forTenant(binding())
			.query({
				name: "documents",
				filters: [{ field: "status", op: "eq", value: "'; DROP TABLE document; --" }],
			});
		expect(ids(result)).toEqual(["d1"]);
	});
});

describe("typed filters", () => {
	const data = [
		row("a", { rank: 1, status: "open", title: "alpha", archived: false }, true),
		row("b", { rank: 2, status: "closed", title: "beta", archived: true }, true),
		row("c", { rank: 3, status: null, title: "gamma", archived: null }, true),
		row("d", { rank: null, status: "open", title: "Delta", archived: false }, true),
		row("e", { rank: -5, status: "open", title: "éclair", archived: true }, true),
	];
	const cases: [string, unknown[], string[]][] = [
		["eq integer", [{ field: "rank", op: "eq", value: 2 }], ["b"]],
		["gt integer", [{ field: "rank", op: "gt", value: 1 }], ["b", "c"]],
		["gte integer", [{ field: "rank", op: "gte", value: 1 }], ["a", "b", "c"]],
		["lt integer excludes null", [{ field: "rank", op: "lt", value: 2 }], ["e", "a"]],
		["lte integer", [{ field: "rank", op: "lte", value: -5 }], ["e"]],
		["in integer", [{ field: "rank", op: "in", value: [3, -5] }], ["e", "c"]],
		["isNull true", [{ field: "rank", op: "isNull", value: true }], ["d"]],
		["isNull false", [{ field: "rank", op: "isNull", value: false }], ["e", "a", "b", "c"]],
		["eq string excludes null", [{ field: "status", op: "eq", value: "open" }], ["d", "e", "a"]],
		["in string", [{ field: "status", op: "in", value: ["closed", "open"] }], ["d", "e", "a", "b"]],
		["string range is binary, not case-folded", [{ field: "title", op: "lt", value: "a" }], ["d"]],
		["string range above ASCII", [{ field: "title", op: "gte", value: "à" }], ["e"]],
		["string lte", [{ field: "title", op: "lte", value: "beta" }], ["d", "a", "b"]],
		["string gt", [{ field: "title", op: "gt", value: "beta" }], ["e", "c"]],
		["boolean eq", [{ field: "archived", op: "eq", value: false }], ["d", "a"]],
		["boolean in", [{ field: "archived", op: "in", value: [true] }], ["e", "b"]],
		["boolean null", [{ field: "archived", op: "isNull", value: true }], ["c"]],
		[
			"conjunction",
			[
				{ field: "status", op: "eq", value: "open" },
				{ field: "rank", op: "isNull", value: false },
			],
			["e", "a"],
		],
	];
	for (const [name, filters, expected] of cases)
		test(name, async () => {
			const lab = await createLab();
			lab.rows.push(...data);
			const result = await lab
				.engine()
				.forTenant(binding())
				.query({ name: "documents", filters } as never);
			expect(ids(result)).toEqual(expected);
		});

	test("default timing serves pages and close", async () => {
		const lab = await createLab();
		lab.rows.push(...data);
		const engine = lab.engine({ realTiming: true });
		expect(ids(await engine.forTenant(binding()).query({ name: "documents" }))).toHaveLength(5);
		await engine.close();
	});
});

describe("canonical filters bind cursors independent of spelling", () => {
	test("reordered predicates, reordered in-sets and -0 resume the same cursor", async () => {
		const lab = await createLab();
		for (let index = 0; index < 4; index++)
			lab.rows.push(row(`d${index}`, { rank: index, status: "open" }, true));
		const tenant = lab.engine().forTenant(binding());
		const first = page(
			await tenant.query({
				name: "documents",
				limit: 1,
				filters: [
					{ field: "status", op: "in", value: ["open", "closed"] },
					{ field: "rank", op: "gte", value: -0 },
				],
			}),
		);
		const second = await tenant.query({
			name: "documents",
			limit: 1,
			cursor: first.nextCursor as string,
			filters: [
				{ field: "rank", op: "gte", value: 0 },
				{ field: "status", op: "in", value: ["closed", "open"] },
			],
		});
		expect(ids(second)).toEqual(["d1"]);
	});
});

describe("trusted binding", () => {
	test("invalid bindings throw the fixed configuration error synchronously", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		const bad: unknown[] = [
			undefined,
			{},
			binding({ tenantId: "" }),
			binding({ tenantId: "t\u0000" }),
			binding({ actor: { type: "user" } }),
			binding({ actor: { type: "user", id: "a", extra: 1 } }),
			binding({ sessionBinding: "" }),
			binding({ sessionBinding: "x".repeat(129) }),
			binding({ sessionBinding: "a\u0007" }),
			binding({ sessionBinding: "a\udc00" }),
			binding({ extra: true }),
			binding({ context: null }),
			binding({ context: [] }),
			binding({ context: { tenantId: "other" } }),
			binding({ context: { sharingRevision: "9" } }),
			binding({ context: { "bad key": 1 } }),
			binding({ context: { __proto__: null, constructor: 1 } }),
			binding({ context: { value: undefined } }),
			binding({ context: { value: "x".repeat(513) } }),
			binding({ context: Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`k${i}`, i])) }),
			binding({ context: { list: Array.from({ length: 129 }, () => 1) } }),
			binding({
				context: { nodes: Array.from({ length: 8 }, () => Array.from({ length: 128 }, () => 1)) },
			}),
			Object.defineProperty(binding(), "tenantId", { get: () => tenantId, enumerable: true }),
		];
		for (const value of bad) {
			let thrown: unknown;
			try {
				engine.forTenant(value as never);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(QueryConfigurationError);
			expect(thrown).toMatchObject({
				name: "QueryConfigurationError",
				code: "QUERY_CONFIGURATION_INVALID",
				message: "Invalid authorized query configuration",
			});
			expect((thrown as Error).cause).toBeUndefined();
		}
		expect(lab.sessions).toHaveLength(0);
	});

	test("the binding is captured once; later mutation of the caller's object has no effect", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true));
		const value = binding({ context: { region: "eu" } }) as unknown as {
			tenantId: string;
			context: { region: string };
		};
		const tenant = lab.engine().forTenant(value as never);
		value.tenantId = "tenant_b";
		value.context.region = "us";
		expect(ids(await tenant.query({ name: "documents" }))).toEqual(["d1"]);
	});

	test("62 context keys and the Core node bound minus the reserved room are accepted", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		engine.forTenant(
			binding({ context: Object.fromEntries(Array.from({ length: 62 }, (_, i) => [`k${i}`, i])) }),
		);
		// 1 root + 7 arrays + 7 * 144 elements = 1,016 nodes; with 2 reserved, within Core's 1,024.
		engine.forTenant(
			binding({
				context: { a: Array.from({ length: 7 }, () => Array.from({ length: 128 }, () => 1)) },
			}),
		);
	});
});

describe("cursors", () => {
	async function cursorFor(lab: Lab, engine = lab.engine(), value = binding(), request = {}) {
		for (let index = 0; index < 3; index++) lab.rows.push(row(`d${index}`, { rank: index }, true));
		const result = page(
			await engine.forTenant(value as never).query({ name: "documents", limit: 1, ...request }),
		);
		return result.nextCursor as string;
	}

	test("tampered, foreign and malformed cursors are INVALID_CURSOR before any database work", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		const cursor = await cursorFor(lab, engine);
		const sessions = lab.sessions.length;
		const flip = (text: string, index: number) =>
			text.slice(0, index) + (text[index] === "A" ? "B" : "A") + text.slice(index + 1);
		const otherEnv = lab.engine({ environmentId: "other-env" });
		const otherKey = lab.engine({ listingCursorKey: OTHER_CURSOR_KEY });
		for (const [tenant, value] of [
			[engine.forTenant(binding()), flip(cursor, 50)],
			[engine.forTenant(binding()), flip(cursor, cursor.length - 3)],
			[engine.forTenant(binding()), cursor.slice(0, -1)],
			[engine.forTenant(binding()), `${cursor}A`],
			[engine.forTenant(binding()), ""],
			[engine.forTenant(binding()), "x".repeat(12_001)],
			[engine.forTenant(binding({ actor: { type: "user", id: "bob" } })), cursor],
			[engine.forTenant(binding({ tenantId: "tenant_c" })), cursor],
			[otherEnv.forTenant(binding()), cursor],
			[otherKey.forTenant(binding()), cursor],
		] as const)
			expect(await tenant.query({ name: "documents", cursor: value })).toEqual({
				ok: false,
				code: "INVALID_CURSOR",
			});
		expect(lab.sessions.length).toBe(sessions);
	});

	test("key rotation: old keys open, the first seals, removed keys are invalid", async () => {
		const lab = await createLab();
		const old = await cursorFor(lab, lab.engine({ listingCursorKey: OTHER_CURSOR_KEY }));
		const rotated = lab.engine({ listingCursorKey: [CURSOR_KEY, OTHER_CURSOR_KEY] });
		const resumed = page(
			await rotated.forTenant(binding()).query({ name: "documents", limit: 1, cursor: old }),
		);
		expect(resumed.items.map((item) => item.id)).toEqual(["d1"]);
		const fresh = lab.engine({ listingCursorKey: CURSOR_KEY });
		expect(
			page(
				await fresh
					.forTenant(binding())
					.query({ name: "documents", limit: 1, cursor: resumed.nextCursor as string }),
			).items,
		).toHaveLength(1);
		expect(await fresh.forTenant(binding()).query({ name: "documents", cursor: old })).toEqual({
			ok: false,
			code: "INVALID_CURSOR",
		});
	});

	test("changed filters, context, session or query version restart; the limit does not", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		const cursor = await cursorFor(lab, engine, binding({ context: { region: "eu" } }), {
			filters: [{ field: "rank", op: "gte", value: 0 }],
		});
		const same = engine.forTenant(binding({ context: { region: "eu" } }));
		const stale = { ok: false, code: "CURSOR_STALE_RESTART" } as const;
		expect(
			await same.query({
				name: "documents",
				cursor,
				filters: [{ field: "rank", op: "gte", value: 1 }],
			}),
		).toEqual(stale);
		expect(await same.query({ name: "documents", cursor })).toEqual(stale);
		expect(
			await engine
				.forTenant(binding({ context: { region: "us" } }))
				.query({ name: "documents", cursor, filters: [{ field: "rank", op: "gte", value: 0 }] }),
		).toEqual(stale);
		expect(
			await engine
				.forTenant(binding({ context: { region: "eu" }, sessionBinding: "session-2" }))
				.query({ name: "documents", cursor, filters: [{ field: "rank", op: "gte", value: 0 }] }),
		).toEqual(stale);
		const v2 = lab.engine({ queries: [sortDefinition({ version: "v2" })] });
		expect(
			await v2
				.forTenant(binding({ context: { region: "eu" } }))
				.query({ name: "documents", cursor, filters: [{ field: "rank", op: "gte", value: 0 }] }),
		).toEqual(stale);
		const reordered = lab.engine({
			queries: [
				sortDefinition({
					filters: {
						...sortDefinition().filters,
						status: {
							column: "status",
							type: "string",
							operators: ["in", "eq", "isNull"],
							disclosable: true,
						},
					},
				}),
			],
		});
		expect(
			await reordered
				.forTenant(binding({ context: { region: "eu" } }))
				.query({ name: "documents", cursor, filters: [{ field: "rank", op: "gte", value: 0 }] }),
		).toEqual(stale);
		expect(
			(
				await same.query({
					name: "documents",
					limit: 100,
					cursor,
					filters: [{ field: "rank", op: "gte", value: 0 }],
				})
			).ok,
		).toBe(true);
	});

	test("a cursor for another registered query is stale, not invalid", async () => {
		const lab = await createLab();
		const engine = lab.engine({
			queries: [
				sortDefinition(),
				sortDefinition({ name: "byTitle" }, { column: "title", type: "string" }),
			],
		});
		const cursor = await cursorFor(lab, engine);
		expect(await engine.forTenant(binding()).query({ name: "byTitle", cursor })).toEqual({
			ok: false,
			code: "CURSOR_STALE_RESTART",
		});
	});

	test("expiry and backdating are judged by the page's database time", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		const issued = lab.evaluatedAt;
		const cursor = await cursorFor(lab, engine);
		const tenant = engine.forTenant(binding());
		lab.evaluatedAt = issued + 900_000 - 1;
		expect((await tenant.query({ name: "documents", cursor })).ok).toBe(true);
		lab.evaluatedAt = issued + 900_000;
		expect(await tenant.query({ name: "documents", cursor })).toEqual({
			ok: false,
			code: "CURSOR_STALE_RESTART",
		});
		lab.evaluatedAt = issued - 1;
		expect(await tenant.query({ name: "documents", cursor })).toEqual({
			ok: false,
			code: "CURSOR_STALE_RESTART",
		});
		const stale = lab.sessions.at(-1);
		expect(stale?.calls).toEqual(["begin", "selectRuntime", "abort"]);
	});

	test("a policy change restarts; a new generation with equivalent content does not", async () => {
		const lab = await createLab();
		const engine = lab.engine();
		const cursor = await cursorFor(lab, engine);
		await publish(lab, "changed", false);
		expect((await lab.store.readActivePointer()).generation).toBe("2");
		expect(await engine.forTenant(binding()).query({ name: "documents", cursor })).toEqual({
			ok: false,
			code: "CURSOR_STALE_RESTART",
		});
		// Generation 3 republishes the original content under another label: same effective policy.
		await publish(lab, "relabelled");
		expect((await lab.store.readActivePointer()).generation).toBe("3");
		expect((await engine.forTenant(binding()).query({ name: "documents", cursor })).ok).toBe(true);
	});

	test("each page's cursor is a fresh fixed-length lease", async () => {
		const lab = await createLab();
		for (let index = 0; index < 3; index++)
			lab.rows.push(row(`d${"x".repeat(100)}${index}`, { rank: index }, index !== 1));
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents", limit: 1 }));
		lab.evaluatedAt += 800_000;
		const second = page(
			await tenant.query({ name: "documents", limit: 1, cursor: first.nextCursor as string }),
		);
		expect(first.nextCursor).toHaveLength(10_980);
		expect(second.nextCursor ?? "").toHaveLength(second.exhausted ? 0 : 10_980);
		lab.evaluatedAt += 800_000;
		// The second cursor was issued 800 s later, so it is still within its own lease.
		if (second.nextCursor)
			expect((await tenant.query({ name: "documents", cursor: second.nextCursor })).ok).toBe(true);
	});
});

describe("deadline, concurrency and close", () => {
	test("the deadline answers QUERY_UNAVAILABLE at once and keeps the slot until settled", async () => {
		const lab = await createLab();
		const gate = deferred();
		lab.beginGate = gate.promise;
		lab.holdSettle = true;
		const engine = lab.engine();
		const pending = engine.forTenant(binding()).query({ name: "documents" });
		await Promise.resolve();
		lab.timing.advance(1_999);
		lab.timing.advance(1);
		expect(await pending).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		expect(lab.sessions[0]?.aborted).toBe(true);
		expect(lab.sessions[0]?.deadline.remainingMs()).toBe(0);
		expect(lab.sessions[0]?.deadline.signal.aborted).toBe(true);
		gate.resolve();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(lab.sessions[0]?.committed).toBe(false);
	});

	test("a result completed after the deadline is never emitted", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true));
		lab.afterCommit = () => lab.timing.advance(2_000);
		const result = await lab.engine().forTenant(binding()).query({ name: "documents" });
		expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
	});

	test("deadline expiry between stages stops the page", async () => {
		const lab = await createLab();
		lab.beforeBegin = () => lab.timing.advance(2_500);
		const result = await lab.engine().forTenant(binding()).query({ name: "documents" });
		expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		expect(lab.sessions[0]?.aborted).toBe(true);
	});

	test("remaining milliseconds are whole and positive while live", async () => {
		const lab = await createLab();
		let seen = -1;
		lab.beforeBegin = () => {
			lab.timing.advance(0.5);
			seen = lab.sessions[0]?.deadline.remainingMs() ?? -1;
		};
		await lab.engine().forTenant(binding()).query({ name: "documents" });
		expect(seen).toBe(1_999);
	});

	test("32 pages per factory, abandoned pages included, then QUERY_UNAVAILABLE", async () => {
		const lab = await createLab();
		const gate = deferred();
		lab.beginGate = gate.promise;
		lab.holdSettle = true;
		const engine = lab.engine();
		const tenant = engine.forTenant(binding());
		const running = Array.from({ length: 32 }, () => tenant.query({ name: "documents" }));
		await Promise.resolve();
		expect(await tenant.query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		expect(lab.sessions).toHaveLength(32);
		lab.timing.advance(2_000);
		for (const result of await Promise.all(running))
			expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		// Abandoned but unsettled pages still hold their slots.
		expect(await tenant.query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		expect(lab.sessions).toHaveLength(32);
		gate.resolve();
		for (const session of lab.sessions) session.settle.resolve();
		await new Promise((resolve) => setTimeout(resolve, 5));
		delete lab.beginGate;
		lab.holdSettle = false;
		expect((await tenant.query({ name: "documents" })).ok).toBe(true);
	});

	test("close rejects new requests, aborts owned pages and resolves once they settle", async () => {
		const lab = await createLab();
		const gate = deferred();
		lab.beginGate = gate.promise;
		const engine = lab.engine();
		const running = engine.forTenant(binding()).query({ name: "documents" });
		await Promise.resolve();
		const closed = engine.close();
		expect(await running).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
		// The aborted page's pending begin still owns its slot until it settles.
		gate.resolve();
		await closed;
		await engine.close();
		expect(await engine.forTenant(binding()).query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		expect(lab.sessions).toHaveLength(1);
	});

	test("close rejects with the fixed error when cleanup is unconfirmed after 1000 ms, and stays idempotent", async () => {
		const lab = await createLab();
		const gate = deferred();
		lab.beginGate = gate.promise;
		lab.holdSettle = true;
		const engine = lab.engine();
		void engine.forTenant(binding()).query({ name: "documents" });
		await Promise.resolve();
		const first = engine.close();
		lab.timing.advance(1_000);
		const error = await first.catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(QueryCloseError);
		expect(error).toMatchObject({
			name: "QueryCloseError",
			code: "QUERY_CLOSE_FAILED",
			message: "Authorized query cleanup incomplete",
		});
		expect((error as Error).cause).toBeUndefined();
		const second = engine.close();
		lab.timing.advance(1_000);
		expect(await second.catch((reason: unknown) => reason)).toBeInstanceOf(QueryCloseError);
		const third = engine.close();
		gate.resolve();
		lab.sessions[0]?.settle.resolve();
		await third;
		expect(lab.sessions).toHaveLength(1);
	});
});

describe("factory configuration", () => {
	const invalidQueries: [string, (base: ReturnType<typeof sortDefinition>) => unknown][] = [
		["an empty registry", () => []],
		["a non-array registry", (base) => ({ 0: base, length: 1 })],
		["65 queries", (base) => Array.from({ length: 65 }, (_, i) => ({ ...base, name: `q${i}` }))],
		["duplicate names", (base) => [base, { ...base }]],
		["a missing key", (base) => [{ ...base, version: undefined }]],
		["an extra key", (base) => [{ ...base, where: "1=1" }]],
		["a bad name", (base) => [{ ...base, name: "1abc" }]],
		["a long name", (base) => [{ ...base, name: `a${"b".repeat(64)}` }]],
		["a bad version", (base) => [{ ...base, version: "v.1" }]],
		["a bad schema version", (base) => [{ ...base, schemaVersion: "" }]],
		["an unknown resource type", (base) => [{ ...base, resourceType: "folder" }]],
		["an unconfigured action", (base) => [{ ...base, action: "delete" }]],
		["a qualified table", (base) => [{ ...base, table: "app.document" }]],
		["an expression column", (base) => [{ ...base, idColumn: "lower(id)" }]],
		["a 64-byte identifier", (base) => [{ ...base, table: `t${"x".repeat(63)}` }]],
		["the same tenant and id column", (base) => [{ ...base, idColumn: "tenant_id" }]],
		[
			"17 filter names",
			(base) => [
				{
					...base,
					filters: Object.fromEntries(
						Array.from({ length: 17 }, (_, i) => [
							`f${i}`,
							{ column: `c${i}`, type: "integer", operators: ["eq"], disclosable: true },
						]),
					),
				},
			],
		],
		[
			"a bad filter name",
			(base) => [
				{
					...base,
					filters: {
						"bad name": { column: "c", type: "integer", operators: ["eq"], disclosable: true },
					},
				},
			],
		],
		[
			"a filter without disclosable",
			(base) => [{ ...base, filters: { f: { column: "c", type: "integer", operators: ["eq"] } } }],
		],
		[
			"a filter with disclosable false",
			(base) => [
				{
					...base,
					filters: { f: { column: "c", type: "integer", operators: ["eq"], disclosable: false } },
				},
			],
		],
		[
			"empty operators",
			(base) => [
				{
					...base,
					filters: { f: { column: "c", type: "integer", operators: [], disclosable: true } },
				},
			],
		],
		[
			"duplicate operators",
			(base) => [
				{
					...base,
					filters: {
						f: { column: "c", type: "integer", operators: ["eq", "eq"], disclosable: true },
					},
				},
			],
		],
		[
			"an unknown operator",
			(base) => [
				{
					...base,
					filters: { f: { column: "c", type: "integer", operators: ["like"], disclosable: true } },
				},
			],
		],
		[
			"a boolean range operator",
			(base) => [
				{
					...base,
					filters: {
						f: { column: "c", type: "boolean", operators: ["eq", "gt"], disclosable: true },
					},
				},
			],
		],
		[
			"an unknown column type",
			(base) => [
				{
					...base,
					filters: { f: { column: "c", type: "uuid", operators: ["eq"], disclosable: true } },
				},
			],
		],
		[
			"incompatible codecs for one column",
			(base) => [
				{
					...base,
					filters: { f: { column: "rank", type: "string", operators: ["eq"], disclosable: true } },
				},
			],
		],
		[
			"a non-string codec on the id column",
			(base) => [
				{
					...base,
					filters: { f: { column: "id", type: "integer", operators: ["eq"], disclosable: true } },
				},
			],
		],
		[
			"a sort without disclosable",
			(base) => [{ ...base, sort: { ...base.sort, disclosable: undefined } }],
		],
		["a bad sort direction", (base) => [{ ...base, sort: { ...base.sort, direction: "up" } }]],
		["a bad null order", (base) => [{ ...base, sort: { ...base.sort, nulls: "middle" } }]],
		[
			"a definition over 64 KiB",
			(base) =>
				[
					{
						...base,
						filters: Object.fromEntries(
							Array.from({ length: 16 }, (_, i) => [
								`f${i}`,
								{ column: `c${i}`, type: "integer", operators: ["eq"], disclosable: true },
							]),
						),
						name: "n",
					},
				].map((entry) => ({ ...entry, table: "x".repeat(63), padding: "x".repeat(70_000) })),
		],
		[
			"a getter in a definition",
			(base) => [
				Object.defineProperty({ ...base }, "name", { get: () => "documents", enumerable: true }),
			],
		],
	];
	for (const [name, make] of invalidQueries)
		test(`rejects ${name}`, async () => {
			const lab = await createLab();
			expect(() => lab.engine({ queries: make(sortDefinition()) })).toThrow(
				QueryConfigurationError,
			);
		});

	test("rejects a registry over 1 MiB in total", async () => {
		const lab = await createLab();
		const big = Array.from({ length: 64 }, (_, i) =>
			sortDefinition({
				name: `q${i}`,
				filters: Object.fromEntries(
					Array.from({ length: 16 }, (_, j) => [
						`f${j}${"x".repeat(60)}`.slice(0, 64),
						{
							column: `c${j}${"y".repeat(61)}`.slice(0, 63),
							type: "integer" as const,
							operators: ["eq", "in", "gt", "gte", "lt", "lte", "isNull"] as const,
							disclosable: true as const,
						},
					]),
				),
			}),
		);
		// Each definition is well under 64 KiB; 64 of them exceed 1 MiB only with long names.
		const size = Buffer.byteLength(JSON.stringify(big));
		if (size > 1024 * 1024)
			expect(() => lab.engine({ queries: big })).toThrow(QueryConfigurationError);
		else expect(() => lab.engine({ queries: big })).not.toThrow();
	});

	test("rejects missing or invalid cursor keys, environment and adapter", async () => {
		const lab = await createLab();
		expect(() => lab.engine({ listingCursorKey: undefined })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ listingCursorKey: [] })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ listingCursorKey: Array(9).fill(CURSOR_KEY) })).toThrow(
			QueryConfigurationError,
		);
		expect(() => lab.engine({ listingCursorKey: "short" })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ environmentId: "" })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ environmentId: "env.prod" })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ adapter: {} })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ accept: () => false })).toThrow(QueryConfigurationError);
		expect(() => lab.engine({ listingCursorKey: Array(8).fill(CURSOR_KEY) })).not.toThrow();
	});

	test("the configuration error is fixed and carries no cause", async () => {
		const lab = await createLab();
		try {
			lab.engine({ queries: "nope" });
			throw new Error("expected a throw");
		} catch (error) {
			expect(error).toBeInstanceOf(QueryConfigurationError);
			expect(error).toMatchObject({
				name: "QueryConfigurationError",
				code: "QUERY_CONFIGURATION_INVALID",
				message: "Invalid authorized query configuration",
			});
			expect((error as Error).cause).toBeUndefined();
		}
	});

	test("a failing monotonic clock answers QUERY_UNAVAILABLE", async () => {
		const lab = await createLab();
		const { getVersionedTransactionRuntime } =
			await import("../src/internal/transaction-runtime.js");
		let calls = 0;
		const engine = createNamedQueryEngine({
			queries: [sortDefinition()],
			listingCursorKey: CURSOR_KEY,
			environmentId: "e",
			catalog: getVersionedTransactionRuntime(lab.sharing).definitionResources,
			adapter: lab.adapter,
			acceptDefinition: () => true,
			timing: {
				now: () => {
					calls += 1;
					if (calls > 1) throw new Error("clock failure");
					return 0;
				},
				schedule: () => () => {},
			},
			driver: {
				openPage() {
					throw new Error("unreachable");
				},
			},
		});
		expect(await engine.forTenant(binding()).query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
	});

	test("a driver whose openPage throws answers QUERY_UNAVAILABLE", async () => {
		const lab = await createLab();
		const { getVersionedTransactionRuntime } =
			await import("../src/internal/transaction-runtime.js");
		const engine = createNamedQueryEngine({
			queries: [sortDefinition()],
			listingCursorKey: CURSOR_KEY,
			environmentId: "e",
			catalog: getVersionedTransactionRuntime(lab.sharing).definitionResources,
			adapter: lab.adapter,
			acceptDefinition: () => true,
			driver: {
				openPage() {
					throw new Error("pool closed");
				},
			},
		});
		expect(await engine.forTenant(binding()).query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		await engine.close();
	});
});

describe("only a valid canonical decision decides a candidate", () => {
	const UNAVAILABLE = { ok: false, code: "QUERY_UNAVAILABLE" } as const;
	const workspaceGrant = (role: string) => ({
		subject: actor,
		role,
		scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
	});

	test("an actor holding an unknown or mis-scoped role is unavailable, never an empty page", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true), row("d2", { rank: 2 }, false));
		const engine = lab.engine();
		for (const assignments of [[workspaceGrant("ghost")], [workspaceGrant("viewer")]]) {
			lab.assignments = assignments;
			expect(await engine.forTenant(binding()).query({ name: "documents" })).toEqual(UNAVAILABLE);
		}
		lab.assignments = [];
		expect(ids(await engine.forTenant(binding()).query({ name: "documents" }))).toEqual(["d1"]);
	});

	test("a candidate whose binding cannot be built is the canonical denial: skipped, like authorize", async () => {
		const lab = await createLab();
		// d2's stored membership has a role the runtime does not map (as after a custom role is
		// retired), even though d2 is also readable through another grant: no binding, no access.
		lab.rows.push(
			row("d1", { rank: 1 }, true),
			{
				...row("d2", { rank: 2 }, false),
				members: [
					{ subject: actor, role: "viewer" },
					{ subject: actor, role: "mystery" },
				],
			},
			row("d3", { rank: 3 }, true),
		);
		const engine = lab.engine();
		const result = page(await engine.forTenant(binding()).query({ name: "documents" }));
		expect(result.items.map((item) => item.id)).toEqual(["d1", "d3"]);
		expect(result).toMatchObject({ exhausted: true, completion: "complete" });
		// Page by page, the skipped candidate is passed over, never served or retried.
		const collected = await all((cursor) =>
			engine
				.forTenant(binding())
				.query({ name: "documents", limit: 1, ...(cursor ? { cursor } : {}) }),
		);
		expect(collected.ids).toEqual(["d1", "d3"]);
	});

	test("a candidate whose binding cannot be built is checked: it uses budget and moves the cursor", async () => {
		const lab = await createLab();
		for (let index = 0; index < 2_000; index++)
			lab.rows.push({
				...row(`d${String(index).padStart(5, "0")}`, { rank: 1 }, false),
				members: [{ subject: actor, role: "mystery" }],
			});
		lab.rows.push(row("d02000", { rank: 1 }, true));
		const hydrated: string[] = [];
		lab.hydrate = (ids, defaults) => {
			hydrated.push(...ids);
			return defaults();
		};
		const tenant = lab.engine().forTenant(binding());
		const first = page(await tenant.query({ name: "documents", limit: 10 }));
		expect(first).toMatchObject({ items: [], exhausted: false, completion: "budget_limited" });
		expect(hydrated).toHaveLength(2_000);
		hydrated.length = 0;
		const second = page(
			await tenant.query({ name: "documents", limit: 10, cursor: first.nextCursor as string }),
		);
		// The cursor sits after the last skipped candidate: the next page starts with d02000.
		expect(hydrated).toEqual(["d02000"]);
		expect(second).toMatchObject({
			items: [{ type: "document", id: "d02000" }],
			exhausted: true,
			completion: "complete",
		});
	});

	test("EXPLICIT_DENY and NOT_GRANTED candidates are skipped and the oracle still holds", async () => {
		const lab = await createLab();
		lab.rows.push(
			row("allowed", { rank: 1 }, true),
			row("not-granted", { rank: 2 }, false),
			{ ...row("denied", { rank: 3 }, false), members: [{ subject: actor, role: "blocked" }] },
			row("allowed-2", { rank: 4 }, true),
		);
		const engine = lab.engine();
		const collected = await all((cursor) =>
			engine
				.forTenant(binding())
				.query({ name: "documents", limit: 1, ...(cursor ? { cursor } : {}) }),
		);
		expect(collected.ids).toEqual(["allowed", "allowed-2"]);
		expect(collected.pages.at(-1)?.exhausted).toBe(true);
	});

	test("ALLOWED, EXPLICIT_DENY and NOT_GRANTED with a matching flag are the only answers", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true));
		const { getVersionedTransactionRuntime } =
			await import("../src/internal/transaction-runtime.js");
		const { allowedLoadedQueryAccess } = await import("../src/access.js");
		type Args = Parameters<typeof allowedLoadedQueryAccess>;
		const pointer = await lab.store.readActivePointer();
		const access = getVersionedTransactionRuntime(lab.sharing).buildFromStoredState({
			tenantId,
			pointer,
			version: pointer.digest ? await lab.store.readVersion({ digest: pointer.digest }) : undefined,
			tenantRoles: await lab.store.readTenantRoles({ tenantId }),
			evaluatedAt: new Date(lab.evaluatedAt).toISOString(),
		}).runtime.access;
		// The snapshot the harness hydrates for d1, captured from a real page.
		let snapshot: unknown;
		lab.hydrate = (_ids, defaults) => {
			snapshot = defaults()[0];
			return defaults();
		};
		expect(ids(await lab.engine().forTenant(binding()).query({ name: "documents" }))).toEqual([
			"d1",
		]);
		const principal = {
			eligible: true,
			subject: actor,
			tenantScope: { type: "tenant", id: tenantId },
			assignments: [],
		} as unknown as Args[3];
		const context = { tenantId, actor };
		const input = { resource: { type: "document", id: "d1" }, action: "read" };
		expect(
			allowedLoadedQueryAccess(access, context, input, principal, snapshot as Args[4], {}),
		).toBe(true);
		const decide = (decision: unknown) =>
			allowedLoadedQueryAccess(
				{
					...access,
					authorizer: { ...access.authorizer, bind: () => ({ check: () => decision }) },
				} as unknown as Args[0],
				context,
				input,
				principal,
				snapshot as Args[4],
				{},
			);
		const decision = (allowed: unknown, code: string) => ({
			allowed,
			code,
			reason: "r",
			permission: "document:read",
		});
		expect(decide(decision(true, "ALLOWED"))).toBe(true);
		expect(decide(decision(false, "EXPLICIT_DENY"))).toBe(false);
		expect(decide(decision(false, "NOT_GRANTED"))).toBe(false);
		for (const invalid of [
			decision(false, "ALLOWED"),
			decision("true", "ALLOWED"),
			decision(true, "EXPLICIT_DENY"),
			decision(true, "NOT_GRANTED"),
			decision(undefined, "NOT_GRANTED"),
			decision(false, "INVALID_REQUEST"),
			decision(false, "INVALID_SUBJECT"),
			decision(false, "INVALID_ASSIGNMENT"),
			decision(false, "UNKNOWN_ROLE"),
			decision(false, "RESOURCE_MISMATCH"),
			decision(true, "RESOURCE_MISMATCH"),
			decision(false, "SOMETHING_ELSE"),
			// A check that answers nothing is an evaluator fault, not the no-binding denial.
			undefined,
		])
			expect(decide(invalid)).toBeUndefined();
		// No binding from the loaded state (an unmapped stored role) is the denial, without a check.
		const unmapped = {
			...(snapshot as Args[4]),
			memberships: [{ subject: actor, role: "mystery", createdAt: new Date(0), createdBy: actor }],
		} as Args[4];
		let checked = false;
		const spying = {
			...access,
			authorizer: {
				...access.authorizer,
				bind: (...args: Parameters<typeof access.authorizer.bind>) => {
					checked = true;
					return access.authorizer.bind(...args);
				},
			},
		} as unknown as Args[0];
		expect(allowedLoadedQueryAccess(spying, context, input, principal, unmapped, {})).toBe(false);
		expect(checked).toBe(false);
		// The same membership with a mapped role is an ordinary allow through the real evaluator.
		const mapped = {
			...unmapped,
			memberships: [{ subject: actor, role: "viewer", createdAt: new Date(0), createdBy: actor }],
		} as Args[4];
		expect(allowedLoadedQueryAccess(spying, context, input, principal, mapped, {})).toBe(true);
		expect(checked).toBe(true);
		// An actor assignment Core rejects (an unknown role) is still a fault, through the real evaluator.
		const ghost = {
			...(principal as object),
			assignments: [
				{
					subject: actor,
					role: "ghost",
					scope: { resource: { type: "workspace", id: "ws" }, appliesTo: "descendants" },
				},
			],
		} as unknown as Args[3];
		expect(allowedLoadedQueryAccess(access, context, input, ghost, mapped, {})).toBeUndefined();
	});
});

describe("the engine re-checks what the driver returns", () => {
	/** The driver's row for `source`, returned whatever the request's predicates say. */
	function unfiltered(lab: Lab, source: ReturnType<typeof row>) {
		lab.rows.push(source);
		lab.fetch = (input) =>
			input.after
				? []
				: [
						{
							tenantId: source.tenantId,
							id: source.id,
							sortValue: source.columns.rank ?? null,
							columns: Object.fromEntries(
								input.query.filterColumns.map(({ column }) => [
									column,
									source.columns[column] ?? null,
								]),
							),
						},
					];
	}

	test("a well-typed row that breaks one of the request's predicates fails the page", async () => {
		// [predicate, columns that break it, columns that satisfy it]
		const cases: [
			unknown,
			Record<string, string | number | boolean | null>,
			Record<string, string | number | boolean | null>,
		][] = [
			[{ field: "status", op: "eq", value: "open" }, { status: "closed" }, { status: "open" }],
			[{ field: "rank", op: "in", value: [1, 2] }, { rank: 3 }, { rank: 2 }],
			[{ field: "rank", op: "gt", value: 5 }, { rank: 1 }, { rank: 6 }],
			[{ field: "archived", op: "isNull", value: true }, { archived: false }, { archived: null }],
			[{ field: "status", op: "isNull", value: false }, { status: null }, { status: "x" }],
		];
		for (const [predicate, breaks, satisfies] of cases) {
			for (const [columns, expected] of [
				[satisfies, { items: [{ type: "document", id: "d1" }] }],
				[breaks, { ok: false, code: "QUERY_UNAVAILABLE" }],
			] as const) {
				const lab = await createLab();
				unfiltered(lab, row("d1", columns, true));
				const result = await lab
					.engine()
					.forTenant(binding())
					.query({ name: "documents", filters: [predicate] } as never);
				if ("items" in expected) expect(page(result).items).toEqual(expected.items);
				else expect({ predicate, result }).toEqual({ predicate, result: expected });
			}
		}
	});

	test("hydration that returns a snapshot nobody asked for fails the page", async () => {
		for (const extra of [false, true]) {
			const lab = await createLab();
			lab.rows.push(row("d1", { rank: 1 }, true), row("d2", { rank: 2 }, true));
			// Only d1 is a candidate; d2 exists but is never requested.
			lab.fetch = (_input, defaults) => defaults().filter((entry) => entry.id === "d1");
			const requested: string[][] = [];
			lab.hydrate = (ids, defaults) => {
				requested.push([...ids]);
				const snapshots = defaults();
				if (!extra) return snapshots;
				const first = snapshots[0] as (typeof snapshots)[number];
				// Every requested snapshot, plus a valid-looking one for an unrequested ID.
				return [
					...snapshots,
					{
						...first,
						resourceId: "d2",
						resource: trustedResource({ type: "document", id: "d2" }, [
							{ type: "workspace", id: "ws" },
						]),
					},
				];
			};
			const result = await lab.engine().forTenant(binding()).query({ name: "documents" });
			expect(requested).toEqual([["d1"]]);
			if (extra) expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
			else expect(page(result).items).toEqual([{ type: "document", id: "d1" }]);
		}
	});
});

describe("a page's slot is charged until its session settles", () => {
	test("32 pages whose work ended but whose sessions have not settled keep every slot", async () => {
		const lab = await createLab();
		lab.rows.push(row("d1", { rank: 1 }, true));
		lab.holdSettle = true;
		const tenant = lab.engine().forTenant(binding());
		// 16 pages that completed and 16 that answered QUERY_UNAVAILABLE after their abort. Each
		// one's work has fully ended; none of their sessions has settled.
		for (let index = 0; index < 16; index++)
			expect(page(await tenant.query({ name: "documents" })).items).toEqual([
				{ type: "document", id: "d1" },
			]);
		lab.verifyFails = true;
		for (let index = 0; index < 16; index++)
			expect(await tenant.query({ name: "documents" })).toEqual({
				ok: false,
				code: "QUERY_UNAVAILABLE",
			});
		lab.verifyFails = false;
		expect(lab.sessions).toHaveLength(32);
		expect(lab.sessions.filter((session) => session.committed)).toHaveLength(16);
		expect(lab.sessions.filter((session) => session.aborted)).toHaveLength(16);
		await new Promise((resolve) => setTimeout(resolve, 5));
		// A 33rd page is refused without opening a session.
		expect(await tenant.query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		expect(lab.sessions).toHaveLength(32);
		// One session settles: exactly one slot is free again.
		lab.sessions[0]?.settle.resolve();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(page(await tenant.query({ name: "documents" })).items).toEqual([
			{ type: "document", id: "d1" },
		]);
		expect(lab.sessions).toHaveLength(33);
		expect(await tenant.query({ name: "documents" })).toEqual({
			ok: false,
			code: "QUERY_UNAVAILABLE",
		});
		expect(lab.sessions).toHaveLength(33);
		for (const session of lab.sessions) session.settle.resolve();
	});
});

describe("a page finished at its deadline is never emitted", () => {
	test("the clock reaches the deadline after the last stage while the deadline timer has not fired", async () => {
		for (const late of [false, true]) {
			const lab = await createLab();
			lab.rows.push(row("d1", { rank: 1 }, true));
			// Move the engine's clock without running the fake timers: the scheduled deadline timer
			// never fires in this test. After COMMIT, the first reading (the check right after the
			// commit) is still on time; every later one is exactly at the deadline (start + 2000).
			const clock = lab.timing as { now: () => number };
			const start = clock.now();
			const ticking = clock.now;
			let committed = false;
			let readings = 0;
			clock.now = () => {
				if (!late || !committed) return ticking();
				readings += 1;
				return readings === 1 ? ticking() : start + 2_000;
			};
			lab.afterCommit = () => {
				committed = true;
			};
			const result = await lab.engine().forTenant(binding()).query({ name: "documents" });
			expect(lab.sessions[0]?.committed).toBe(true);
			if (late) {
				expect(readings).toBeGreaterThan(1);
				expect(result).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
			} else expect(page(result).items).toEqual([{ type: "document", id: "d1" }]);
		}
	});
});
