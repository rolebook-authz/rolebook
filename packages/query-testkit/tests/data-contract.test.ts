import { describe, expect, test } from "bun:test";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
	type QueryPage,
} from "../src/index.js";
import { documentCandidate, listedCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Regressions for the second PR 1A review, pinned to the adapter data contract (2026-12-11):
// adapter results are plain own data, captured once into a private snapshot right after a direct
// await; accessors and inherited members are never read. Each describe names the finding.

const control = documentCandidate();
const base = documentOracle();
const EXPECTED = ["d2", "d4", "d5", "d1"];

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function throwing(error: unknown): QueryCandidate {
	const fail = async () => Promise.reject(error);
	return { page: fail, count: fail, pageWithTotal: fail };
}

function compare(input: Partial<QueryCase>) {
	return compareAuthorizedList({
		oracle: base,
		candidate: control,
		size: 2,
		maxPages: 10,
		...input,
	});
}

const emptyOracle: QueryOracle = { ...base, keys: async () => [] };

/** A candidate serving the same single `end` page (and exact envelope) on every call. */
function single(keys: unknown, total: bigint): QueryCandidate {
	return {
		page: async () => ({ keys, state: "end", cursor: null }) as QueryPage,
		count: async () => total,
		pageWithTotal: async () => ({ page: { keys, state: "end", cursor: null } as QueryPage, total }),
	};
}

const ALL = (code: QueryFinding["code"]): QueryFinding[] => [
	{ code, operation: "page" },
	{ code, operation: "count" },
	{ code, operation: "pageWithTotal" },
];

/** Resolve after `hops` further microtask hops, counted from the call. */
function later(hops: number, run: () => void): void {
	if (hops === 0) run();
	else queueMicrotask(() => later(hops - 1, run));
}

describe("B1: array lengths are read once from the own length descriptor", () => {
	test("a key list proxy reporting length NaN, -1 or 0 through get is not an empty list", async () => {
		for (const length of [Number.NaN, -1, 0]) {
			const keys = new Proxy(["outside"], {
				get: (target, key, receiver) =>
					key === "length" ? length : Reflect.get(target, key, receiver),
			});
			expect(
				(await compare({ oracle: emptyOracle, candidate: single(keys, 0n) })).findings,
			).toEqual([
				{ code: "UNEXPECTED_KEY", operation: "page", key: "outside" },
				{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "outside" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("a length descriptor of NaN, -1 or a fraction is PAGE_SHAPE", async () => {
		for (const length of [Number.NaN, -1, 0.5]) {
			const keys = new Proxy(["outside"], {
				getOwnPropertyDescriptor: (target, key) =>
					key === "length"
						? { value: length, writable: true, enumerable: false, configurable: false }
						: Reflect.getOwnPropertyDescriptor(target, key),
			});
			expect(
				(await compare({ oracle: emptyOracle, candidate: single(keys, 0n) })).findings,
			).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("an oracle enumeration proxy with a NaN length through get still enumerates every key", async () => {
		const enumerated = await base.keys();
		const oracle: QueryOracle = {
			...base,
			keys: async () =>
				new Proxy([...enumerated], {
					get: (target, key, receiver) =>
						key === "length" ? Number.NaN : Reflect.get(target, key, receiver),
				}),
		};
		expect((await compare({ oracle, candidate: listedCandidate([]) })).passed).toBe(false);
		expect(await compare({ oracle })).toEqual({ passed: true, findings: [] });
	});

	test("an oracle enumeration whose length descriptor is not a safe integer rejects", async () => {
		const oracle: QueryOracle = {
			...base,
			keys: async () =>
				new Proxy(["d2"], {
					getOwnPropertyDescriptor: (target, key) =>
						key === "length"
							? { value: Number.NaN, writable: true, enumerable: false, configurable: false }
							: Reflect.getOwnPropertyDescriptor(target, key),
				}),
		};
		await expect(compare({ oracle })).rejects.toThrow(/invalid length/);
	});

	test("an own getter that shortens the enumeration is never invoked and rejects the run", async () => {
		const enumerated = [...(await base.keys())];
		let invoked = false;
		Object.defineProperty(enumerated, 0, {
			enumerable: true,
			get() {
				invoked = true;
				enumerated.length = 1;
				return "d2";
			},
		});
		const oracle: QueryOracle = { ...base, keys: async () => enumerated };
		await expect(compare({ oracle, candidate: listedCandidate(["d2"]) })).rejects.toThrow(
			/accessor at index 0/,
		);
		expect(invoked).toBe(false);
	});

	test("a revoked key list proxy or a trap that throws at an index is PAGE_SHAPE", async () => {
		const revoked = Proxy.revocable(["d2"], {});
		revoked.revoke();
		const indexTrap = new Proxy(["d2"], {
			getOwnPropertyDescriptor: (target, key) => {
				if (key === "0") throw new Error("trap");
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		for (const keys of [revoked.proxy, indexTrap]) {
			expect((await compare({ candidate: single(keys, 4n), size: 4 })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("an own getter in a candidate key list is PAGE_SHAPE and never invoked", async () => {
		let invoked = false;
		const keys = ["d2", "d4", "d5", "d1"];
		Object.defineProperty(keys, 3, {
			enumerable: true,
			get() {
				invoked = true;
				return "d1";
			},
		});
		const findings = (await compare({ candidate: single(keys, 4n), size: 4 })).findings;
		expect(findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		expect(invoked).toBe(false);
	});
});

describe("B2: identity validation and the Core check use one resource snapshot", () => {
	test("a resource proxy cannot show one identity to the runner and another to Core", async () => {
		// The own data says d2 (allowed); ordinary access says d3. The snapshot holds d2, so the
		// identity check for key d3 rejects the run instead of passing a candidate listing d3.
		const loaded = await base.load("d2");
		const target = {
			ref: { ...loaded.ref },
			ancestors: loaded.ancestors.map((ancestor) => ({ ...ancestor })),
			attributes: { ...loaded.attributes },
		};
		const resource = new Proxy(target, {
			get: (object, key, receiver) =>
				key === "ref" ? { type: "document", id: "d3" } : Reflect.get(object, key, receiver),
		});
		const oracle: QueryOracle = {
			...base,
			keys: async () => ["d3"],
			load: async () => resource as never,
		};
		await expect(compare({ oracle, candidate: listedCandidate(["d3"]) })).rejects.toThrow(
			/another id/,
		);
	});

	test("Core sees the snapshot: a resource whose attributes are not plain data is RESOURCE_INVALID", async () => {
		const refusal = throwing(coded("RESOURCE_INVALID"));
		class Attributes {
			title = "Budget";
		}
		const variants: Array<(resource: Record<string, unknown>) => unknown> = [
			(resource) => ({ ...resource, attributes: new Attributes() }),
			(resource) => ({ ...resource, attributes: { [Symbol("hidden")]: 1 } }),
			(resource) =>
				({ ...resource, attributes: Object.defineProperty({}, "x", { value: 1 }) }) as unknown,
			(resource) => ({ ...resource, attributes: { tag: () => "x" } }),
			(resource) => ({ ...resource, attributes: { list: Object.assign([1], { extra: 2 }) } }),
			(resource) => ({
				...resource,
				attributes: { list: Object.defineProperty([0], 0, { value: 1, enumerable: false }) },
			}),
			(resource) => ({ ...resource, attributes: { list: new Array(129).fill(0) } }),
			(resource) => ({
				...resource,
				attributes: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])),
			}),
			(resource) => {
				let nested: unknown = 0;
				for (let depth = 0; depth < 20; depth += 1) nested = { nested };
				return { ...resource, attributes: { nested } };
			},
			(resource) => ({
				...resource,
				attributes: Object.fromEntries(
					Array.from({ length: 40 }, (_, i) => [`k${i}`, Array.from({ length: 30 }, () => 1)]),
				),
			}),
			(resource) => ({ ...resource, attributes: { title: "x".repeat(513) } }),
			(resource) => ({ ...resource, extra: true }),
			(resource) => ({ ...resource, ancestors: undefined }),
		];
		for (const variant of variants) {
			const oracle: QueryOracle = {
				...base,
				load: async (key) => {
					const loaded = await base.load(key);
					return (key === "d4" ? variant({ ...loaded }) : loaded) as never;
				},
			};
			expect(await compare({ oracle, candidate: refusal })).toEqual({
				passed: true,
				findings: [],
			});
		}
	});

	test("an accessor or unreadable member anywhere in a resource rejects the run", async () => {
		const accessor = (resource: Record<string, unknown>) =>
			Object.defineProperty({ ...resource }, "attributes", { get: () => ({}), enumerable: true });
		const nestedAccessor = (resource: Record<string, unknown>) => ({
			...resource,
			attributes: Object.defineProperty({}, "x", { get: () => 1, enumerable: true }),
		});
		const arrayAccessor = (resource: Record<string, unknown>) => ({
			...resource,
			ancestors: Object.defineProperty([], 0, { get: () => ({}), enumerable: true }),
		});
		const trap = (resource: Record<string, unknown>) =>
			new Proxy(
				{ ...resource },
				{
					ownKeys() {
						throw new Error("trap");
					},
				},
			);
		for (const [variant, message] of [
			[accessor, /no own data property attributes/],
			[nestedAccessor, /no own data property x/],
			[arrayAccessor, /accessor at index 0/],
			[trap, /cannot be read/],
		] as const) {
			const oracle: QueryOracle = {
				...base,
				load: async (key) => variant({ ...(await base.load(key)) }) as never,
			};
			await expect(compare({ oracle })).rejects.toThrow(message);
		}
	});

	test("a resource reference held by an accessor rejects the run", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => {
				const loaded = { ...(await base.load(key)) };
				const ref = loaded.ref;
				return Object.defineProperty(loaded, "ref", { get: () => ref, enumerable: true });
			},
		};
		await expect(compare({ oracle })).rejects.toThrow(/no own data property ref/);
	});
});

describe("B3: own-property validation and later reads cannot disagree", () => {
	test("a refusal map getter that deletes another entry is a configuration error", async () => {
		const map = Object.create({ count: "TRANSACTION_FAILED" }) as Record<string, unknown>;
		Object.defineProperty(map, "page", {
			enumerable: true,
			get() {
				delete map.count;
				return "BUDGET_EXCEEDED";
			},
		});
		map.count = "BUDGET_EXCEEDED";
		const candidate: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
			count: async () => Promise.reject(coded("TRANSACTION_FAILED")),
		};
		await expect(compare({ candidate, expectedRefusals: map as never })).rejects.toThrow(
			/expectedRefusals\.page is not a known refusal code/,
		);
	});

	test("an authority getter that deletes binding rejects instead of comparing AUTHORITY_INVALID", async () => {
		const oracle: QueryOracle = {
			...base,
			authority: async () => {
				const { policy, ...rest } = await base.authority();
				const envelope = { ...rest } as Record<string, unknown>;
				Object.defineProperty(envelope, "policy", {
					enumerable: true,
					get() {
						delete envelope.binding;
						return policy;
					},
				});
				return envelope as never;
			},
		};
		await expect(
			compare({ oracle, candidate: throwing(coded("AUTHORITY_INVALID")) }),
		).rejects.toThrow(/own policy property/);
	});

	test("a non-enumerable valid refusal entry counts as declared", async () => {
		const expectedRefusals = Object.defineProperty({}, "count", {
			value: "PLAN_UNSUPPORTED",
			enumerable: false,
		});
		expect(
			await compare({
				candidate: { ...control, count: async () => Promise.reject(coded("PLAN_UNSUPPORTED")) },
				expectedRefusals,
			}),
		).toEqual({ passed: true, findings: [] });
	});

	test("an unknown symbol or non-enumerable key on the refusal map is a configuration error", async () => {
		await expect(
			compare({ expectedRefusals: { [Symbol("page")]: "BUDGET_EXCEEDED" } as never }),
		).rejects.toThrow(/unknown operation Symbol\(page\)/);
		await expect(
			compare({
				expectedRefusals: Object.defineProperty({}, "total", {
					value: "BUDGET_EXCEEDED",
					enumerable: false,
				}) as never,
			}),
		).rejects.toThrow(/unknown operation total/);
	});

	test("an accessor or unreadable refusal map, or an accessor case member, is a configuration error", async () => {
		const input = {
			oracle: base,
			candidate: control,
			size: 2,
			maxPages: 10,
		} as Record<string, unknown>;
		Object.defineProperty(input, "expectedRefusals", { get: () => ({}), enumerable: true });
		await expect(compareAuthorizedList(input as never)).rejects.toThrow(
			/expectedRefusals must be a data property/,
		);
		const unreadable = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error("trap");
				},
			},
		);
		await expect(compare({ expectedRefusals: unreadable })).rejects.toThrow(/cannot be read/);
		const sized = { oracle: base, candidate: control, maxPages: 10 };
		Object.defineProperty(sized, "size", { get: () => 2, enumerable: true });
		await expect(compareAuthorizedList(sized as never)).rejects.toThrow(/size must be/);
	});
});

describe("B4: polluted prototypes never supply a page or a failure code", () => {
	test("page fields on Object.prototype do not make an empty object a page", async () => {
		const prototype = Object.prototype as unknown as Record<string, unknown>;
		const candidate = {
			page: async () => ({}),
			count: async () => 0n,
			pageWithTotal: async () => ({ page: {} }),
		} as unknown as QueryCandidate;
		const fields = { keys: [], state: "end", cursor: null, page: undefined, total: 0n };
		try {
			Object.assign(prototype, fields);
			prototype.page = { keys: [], state: "end", cursor: null };
			const report = await compare({ oracle: emptyOracle, candidate });
			expect(report.findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		} finally {
			for (const field of Object.keys(fields)) delete prototype[field];
		}
	});

	test("an inherited code is no code, on the oracle and on the candidate side", async () => {
		const prototype = Object.prototype as unknown as Record<string, unknown>;
		const bug = new Error("reference bug");
		const oracle: QueryOracle = {
			...base,
			load: async (key) => {
				if (key === "d4") throw bug;
				return base.load(key);
			},
		};
		const codeless = throwing(new Error("codeless"));
		const deliberate: QueryOracle = {
			...base,
			load: async (key) => {
				if (key === "d4") throw { code: "RESOURCE_INVALID" };
				return base.load(key);
			},
		};
		try {
			prototype.code = "RESOURCE_INVALID";
			await expect(compare({ oracle, candidate: codeless })).rejects.toBe(bug);
			expect((await compare({ oracle: deliberate, candidate: codeless })).findings).toEqual(
				ALL("WRONG_FAILURE"),
			);
		} finally {
			delete prototype.code;
		}
	});

	test("a thrown function with an own string code carries that code", async () => {
		const failing = Object.assign(() => undefined, { code: "AUTHORITY_INVALID" });
		const oracle: QueryOracle = { ...base, authority: async () => Promise.reject(failing) };
		expect(await compare({ oracle, candidate: throwing(failing) })).toEqual({
			passed: true,
			findings: [],
		});
	});
});

describe("B5: results are captured in the first continuation of a direct await", () => {
	test("a candidate's queued repair after resolution cannot hide its wrong list", async () => {
		const wrong = () => {
			const keys = ["d2", "d4", "d5", "outside"];
			later(2, () => {
				keys[3] = "d1";
			});
			return keys;
		};
		const candidate: QueryCandidate = {
			page: () => Promise.resolve({ keys: wrong(), state: "end", cursor: null }),
			count: async () => 4n,
			pageWithTotal: () =>
				Promise.resolve({ page: { keys: wrong(), state: "end", cursor: null }, total: 4n }),
		};
		expect((await compare({ candidate, size: 4 })).findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "outside" },
			{ code: "MISSING_KEY", operation: "page", key: "d1" },
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "outside" },
			{ code: "MISSING_KEY", operation: "pageWithTotal", key: "d1" },
		]);
	});

	test("an oracle's queued truncation after resolution cannot shrink the reference", async () => {
		const oracle: QueryOracle = {
			...base,
			keys: async () => {
				const keys = [...(await base.keys())];
				later(2, () => {
					keys.length = 2;
				});
				return keys;
			},
		};
		// The truncated enumeration [d3, d2] would authorize only d2.
		expect((await compare({ oracle, candidate: listedCandidate(["d2"]) })).passed).toBe(false);
		expect(await compare({ oracle })).toEqual({ passed: true, findings: [] });
	});
});

describe("M1, M2: unreadable codes and callable adapters", () => {
	test("a throwing oracle code getter never replaces the original rejection", async () => {
		const original = Object.defineProperty(new Error("reference failed"), "code", {
			get() {
				throw new Error("code read");
			},
		});
		const oracle: QueryOracle = { ...base, keys: async () => Promise.reject(original) };
		await expect(compare({ oracle })).rejects.toBe(original);
	});

	test("a callable candidate and a callable oracle with the methods are accepted", async () => {
		const candidate = Object.assign(() => undefined, {
			page: control.page,
			count: control.count,
			pageWithTotal: control.pageWithTotal,
		});
		const oracle = Object.assign(() => undefined, {
			authority: base.authority,
			keys: base.keys,
			load: base.load,
		});
		expect(await compare({ candidate, oracle })).toEqual({ passed: true, findings: [] });
	});
});

describe("S2: mutation survivors", () => {
	test("(a) after FALSE_SUCCESS each operation is called exactly once", async () => {
		const calls: string[] = [];
		const succeeding: QueryCandidate = {
			page: async (size, after) => {
				calls.push("page");
				return control.page(size, after);
			},
			count: async () => {
				calls.push("count");
				return control.count();
			},
			pageWithTotal: async (size, after) => {
				calls.push("pageWithTotal");
				return control.pageWithTotal(size, after);
			},
		};
		const oracle: QueryOracle = {
			...base,
			authority: async () => Promise.reject({ code: "AUTHORITY_INVALID" }),
		};
		expect((await compare({ oracle, candidate: succeeding })).findings).toEqual(
			ALL("FALSE_SUCCESS"),
		);
		expect(calls).toEqual(["page", "count", "pageWithTotal"]);
		calls.length = 0;
		expect(
			(
				await compare({
					candidate: succeeding,
					expectedRefusals: {
						page: "BUDGET_EXCEEDED",
						count: "BUDGET_EXCEEDED",
						pageWithTotal: "BUDGET_EXCEEDED",
					},
				})
			).findings,
		).toEqual(ALL("FALSE_SUCCESS"));
		expect(calls).toEqual(["page", "count", "pageWithTotal"]);
	});

	test("(b) an incomplete exact page is rejected before its keys or total are read", async () => {
		const read: PropertyKey[] = [];
		const recorded = <T extends object>(target: T): T =>
			new Proxy(target, {
				getOwnPropertyDescriptor(object, key) {
					read.push(key);
					return Reflect.getOwnPropertyDescriptor(object, key);
				},
			});
		const page = recorded({ keys: ["d2"], state: "incomplete", cursor: "z" });
		const envelope = recorded({ page, total: 4n });
		const report = await compare({
			candidate: { ...control, pageWithTotal: async () => envelope as never },
		});
		expect(report.findings).toEqual([{ code: "PAGE_SHAPE", operation: "pageWithTotal" }]);
		expect(read).toEqual(["page", "state"]);
	});

	test("(c) an unreadable total is TOTAL and the traversal continues to the end", async () => {
		let calls = 0;
		const candidate: QueryCandidate = {
			...control,
			pageWithTotal: async (size, after) => {
				calls += 1;
				const result = await control.pageWithTotal(size, after);
				if (after !== null) return result;
				return Object.defineProperty({ page: result.page }, "total", {
					get: () => result.total,
					enumerable: true,
				}) as never;
			},
		};
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "TOTAL", operation: "pageWithTotal" },
		]);
		expect(calls).toBe(2);
	});

	test("(d) ORDER compares with the previous expected key, not the highest rank seen", async () => {
		// Reference ranks of d5, d2, d4, d1 are 2, 0, 1, 3: only d2 decreases.
		const findings = (await compare({ candidate: listedCandidate(["d5", "d2", "d4", "d1"]) }))
			.findings;
		expect(findings).toEqual([
			{ code: "ORDER", operation: "page", key: "d2" },
			{ code: "ORDER", operation: "pageWithTotal", key: "d2" },
		]);
	});

	test("(e) a failed preflight skips enumeration", async () => {
		let enumerated = 0;
		const counting = (authority: QueryOracle["authority"]): QueryOracle => ({
			...base,
			authority,
			keys: async () => {
				enumerated += 1;
				return base.keys();
			},
		});
		const refusal = throwing(coded("AUTHORITY_INVALID"));
		const invalidBinding = counting(
			async () => ({ ...(await base.authority()), binding: null }) as never,
		);
		const invalidPolicy = counting(
			async () => ({ ...(await base.authority()), policy: {} }) as never,
		);
		expect((await compare({ oracle: invalidBinding, candidate: refusal })).passed).toBe(true);
		expect((await compare({ oracle: invalidPolicy, candidate: refusal })).passed).toBe(true);
		expect(enumerated).toBe(0);
		expect((await compare({ oracle: counting(base.authority) })).passed).toBe(true);
		expect(enumerated).toBe(1);
	});

	test("(f) frozen Array subclass key lists from a correct candidate pass", async () => {
		class Keys extends Array<string> {}
		const subclass = (keys: readonly string[]) => Object.freeze(Keys.from(keys));
		const candidate: QueryCandidate = {
			page: async (size, after) => {
				const page = await control.page(size, after);
				return Object.freeze({ ...page, keys: subclass(page.keys) });
			},
			count: () => control.count(),
			pageWithTotal: async (size, after) => {
				const { page, total } = await control.pageWithTotal(size, after);
				return Object.freeze({
					page: Object.freeze({ ...page, keys: subclass(page.keys) }),
					total,
				});
			},
		};
		expect(Array.isArray(subclass(EXPECTED))).toBe(true);
		expect(await compare({ candidate })).toEqual({ passed: true, findings: [] });
		const oracle: QueryOracle = { ...base, keys: async () => subclass(await base.keys()) };
		expect(await compare({ oracle, candidate })).toEqual({ passed: true, findings: [] });
	});
});
