import { describe, expect, test } from "bun:test";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryOracle,
	type QueryPage,
} from "../src/index.js";
import { collect, documentCandidate, ticketCandidate } from "./candidates.js";
import {
	DOCUMENT_EXPECTED,
	documentOracle,
	TICKET_EXPECTED,
	TICKET_TENANTS,
	ticketOracle,
} from "./reference.js";

const SIZES = [1, 2, 3, 7, 100];

/** A frozen Array subclass key list: valid adapter data under the contract. */
class Keys extends Array<string> {}
const frozenKeys = (keys: readonly string[]): readonly string[] => Object.freeze(Keys.from(keys));
const frozenPage = (page: QueryPage): QueryPage =>
	Object.freeze({ ...page, keys: frozenKeys(page.keys) }) as QueryPage;

/**
 * Class-instance adapters: methods inherited from the prototype, state in a private field (so a
 * call without the adapter as receiver throws), frozen results and Array-subclass key lists.
 */
class ClassCandidate implements QueryCandidate {
	readonly #inner: QueryCandidate;
	constructor(inner: QueryCandidate) {
		this.#inner = inner;
	}
	async page(size: number, after: string | null): Promise<QueryPage> {
		return frozenPage(await this.#inner.page(size, after));
	}
	count(): Promise<bigint> {
		return this.#inner.count();
	}
	async pageWithTotal(size: number, after: string | null) {
		const { page, total } = await this.#inner.pageWithTotal(size, after);
		return Object.freeze({ page: frozenPage(page), total });
	}
}

class ClassOracle implements QueryOracle {
	readonly #inner: QueryOracle;
	constructor(inner: QueryOracle) {
		this.#inner = inner;
	}
	async authority() {
		return Object.freeze(await this.#inner.authority());
	}
	async keys() {
		return frozenKeys(await this.#inner.keys());
	}
	load(key: string) {
		return this.#inner.load(key);
	}
}

const ADAPTERS = [
	{ name: "plain", oracle: (o: QueryOracle) => o, candidate: (c: QueryCandidate) => c },
	{
		name: "class-instance",
		oracle: (o: QueryOracle) => new ClassOracle(o),
		candidate: (c: QueryCandidate) => new ClassCandidate(c),
	},
];

describe("documents-order (merge case 1)", () => {
	for (const adapter of ADAPTERS) {
		for (const size of SIZES) {
			test(`${adapter.name}, size ${size}: no findings on both traversals`, async () => {
				const report = await compareAuthorizedList({
					oracle: adapter.oracle(documentOracle()),
					candidate: adapter.candidate(documentCandidate()),
					size,
					maxPages: 10,
				});
				expect(report).toEqual({ passed: true, findings: [] });
			});
		}
	}

	test("sizes 1, 2, 3, 7 and 100 yield identical membership, order and total", async () => {
		const observed = await Promise.all(SIZES.map((size) => collect(documentCandidate(), size)));
		for (const run of observed) {
			expect(run.page).toEqual([...DOCUMENT_EXPECTED]);
			expect(run.pageWithTotal).toEqual([...DOCUMENT_EXPECTED]);
			expect(new Set(run.totals)).toEqual(new Set([BigInt(DOCUMENT_EXPECTED.length)]));
		}
	});

	test("the reference enumerates only the fixture tenant, in title then key order", async () => {
		expect(await documentOracle().keys()).toEqual(["d3", "d2", "d4", "d5", "d1"]);
		expect(await documentOracle({ tenant: "b" }).keys()).toEqual(["d2", "d9"]);
	});
});

describe("tickets-order (merge case 2)", () => {
	const tenants = Object.keys(TICKET_TENANTS) as (keyof typeof TICKET_TENANTS)[];
	for (const adapter of ADAPTERS) {
		for (const tenant of tenants) {
			for (const size of SIZES) {
				test(`${adapter.name}, ${tenant}, size ${size}: no findings`, async () => {
					const report = await compareAuthorizedList({
						oracle: adapter.oracle(ticketOracle(tenant)),
						candidate: adapter.candidate(ticketCandidate(TICKET_TENANTS[tenant])),
						size,
						maxPages: 50,
					});
					expect(report).toEqual({ passed: true, findings: [] });
				});
			}
		}
	}

	test("empty, one, all-denied and exact-multiple universes have the expected lists", async () => {
		expect(await collect(ticketCandidate(TICKET_TENANTS.empty), 2)).toEqual({
			page: [],
			pageWithTotal: [],
			totals: [0n, 0n],
		});
		expect((await collect(ticketCandidate(TICKET_TENANTS.one), 2)).page).toEqual([
			...TICKET_EXPECTED.one,
		]);
		expect(await collect(ticketCandidate(TICKET_TENANTS.denied), 2)).toEqual({
			page: [],
			pageWithTotal: [],
			totals: [0n, 0n],
		});
		const multiple = await collect(ticketCandidate(TICKET_TENANTS.multiple), 2);
		expect(multiple.page).toEqual([...TICKET_EXPECTED.multiple]);
		expect(multiple.totals).toEqual([4n, 4n, 4n]);
	});

	test("an exact multiple of size ends the exact traversal on the last full page", async () => {
		const candidate = ticketCandidate(TICKET_TENANTS.multiple);
		const first = await candidate.pageWithTotal(2, null);
		expect(first.page.state).toBe("more");
		if (first.page.state === "end") throw new Error("unreachable");
		const second = await candidate.pageWithTotal(2, first.page.cursor);
		expect(second.page).toEqual({
			keys: TICKET_EXPECTED.multiple.slice(2),
			state: "end",
			cursor: null,
		});
	});

	test("an empty incomplete page resumes forward and the comparison passes", async () => {
		const candidate = ticketCandidate(TICKET_TENANTS.sparse, 2);
		const pages = [];
		let after: string | null = null;
		for (;;) {
			const page = await candidate.page(2, after);
			pages.push(page);
			if (page.state === "end") break;
			after = page.cursor;
		}
		expect(pages[0]).toEqual({ keys: [], state: "incomplete", cursor: "row:1" });
		expect(pages.map((page) => page.state)).toEqual([
			"incomplete",
			"incomplete",
			"incomplete",
			"end",
		]);
		expect(pages.flatMap((page) => page.keys)).toEqual([...TICKET_EXPECTED.sparse]);
		const report = await compareAuthorizedList({
			oracle: ticketOracle("sparse"),
			candidate,
			size: 2,
			maxPages: 10,
		});
		expect(report).toEqual({ passed: true, findings: [] });
	});

	test("astral and BMP subjects follow UTF-8 byte order, not UTF-16 order", async () => {
		expect(await ticketOracle("text").keys()).toEqual([...TICKET_EXPECTED.text]);
		const utf16 = ["\u{1F600} launch", "ｚ wide"].sort();
		expect(utf16[0]).toBe("\u{1F600} launch");
		const observed = await collect(ticketCandidate(TICKET_TENANTS.text), 4);
		expect(observed.page).toEqual([...TICKET_EXPECTED.text]);
		expect(observed.pageWithTotal).toEqual([...TICKET_EXPECTED.text]);
	});

	test("the noncanonical actor id, a present null owner and a direct deny are not granted", async () => {
		const report = await compareAuthorizedList({
			oracle: ticketOracle("denied"),
			candidate: ticketCandidate(TICKET_TENANTS.denied),
			size: 1,
			maxPages: 10,
		});
		expect(report.passed).toBe(true);
		expect(await ticketOracle("denied").keys()).toHaveLength(3);
	});
});
