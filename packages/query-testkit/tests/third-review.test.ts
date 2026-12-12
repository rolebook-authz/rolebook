import { describe, expect, test } from "bun:test";
import type { BindInput, RolebookPolicy } from "@rolebook/core";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
	type QueryPage,
} from "../src/index.js";
import { documentCandidate, listedCandidate } from "./candidates.js";
import { DOCUMENT_BINDING, DOCUMENT_POLICY, documentOracle } from "./reference.js";

// Regressions for the third PR 1A review, pinned to the amendments of 2026-12-11 (items 10–17 of
// the adapter data contract). Each describe names the finding; the last ones pin the mutation
// survivors the review listed.

const control = documentCandidate();
const base = documentOracle();

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function throwing(error: unknown): QueryCandidate {
	const fail = () => Promise.reject(error);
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

const ALL = (code: QueryFinding["code"]): QueryFinding[] => [
	{ code, operation: "page" },
	{ code, operation: "count" },
	{ code, operation: "pageWithTotal" },
];

const PASSED = { passed: true, findings: [] };
const resourceRefusal = throwing(coded("RESOURCE_INVALID"));
const emptyOracle: QueryOracle = { ...base, keys: async () => [] };

/** Resolve after `hops` further microtask hops, counted from the call. */
function later(hops: number, run: () => void): void {
	if (hops === 0) run();
	else queueMicrotask(() => later(hops - 1, run));
}

/** The document oracle with row d4 (allowed) replaced by `variant` of a mutable copy. */
function withD4(variant: (resource: Record<string, unknown>) => unknown): QueryOracle {
	return {
		...base,
		load: async (key) => {
			const loaded = await base.load(key);
			if (key !== "d4") return loaded;
			return variant({
				ref: { ...loaded.ref },
				ancestors: loaded.ancestors.map((ancestor) => ({ ...ancestor })),
				attributes: { ...loaded.attributes },
			}) as never;
		},
	};
}

/** d4 with extra attributes merged in. */
const d4Attributes = (extra: Record<string, unknown>) =>
	withD4((resource) => ({
		...resource,
		attributes: { ...(resource.attributes as object), ...extra },
	}));

/** Passes with the correct list, and fails with the RESOURCE_INVALID refusal: row d4 is valid. */
async function expectValid(oracle: QueryOracle): Promise<void> {
	expect(await compare({ oracle })).toEqual(PASSED);
	expect((await compare({ oracle, candidate: resourceRefusal })).passed).toBe(false);
}

/** Row d4 is RESOURCE_INVALID: the refusal passes and the correct list fails. */
async function expectInvalid(oracle: QueryOracle): Promise<void> {
	expect(await compare({ oracle, candidate: resourceRefusal })).toEqual(PASSED);
	expect((await compare({ oracle })).findings).toEqual(ALL("FALSE_SUCCESS"));
}

function accessor(): object {
	return Object.defineProperty({}, "x", { get: () => 1, enumerable: true });
}

/** A thrown value that throws 123 from every trap, including getPrototypeOf and get. */
function poisoned(): object {
	const fail = () => {
		throw 123;
	};
	return new Proxy(
		{},
		{ get: fail, getPrototypeOf: fail, getOwnPropertyDescriptor: fail, ownKeys: fail, has: fail },
	);
}

describe("finding 1: authority is compiled, bound and preflighted in the capture continuation", () => {
	function mutatingOracle(mutate: (policy: any, binding: any) => void, hops: number): QueryOracle {
		return {
			...base,
			authority: () => {
				const policy = structuredClone(DOCUMENT_POLICY) as any;
				const binding = structuredClone(DOCUMENT_BINDING) as any;
				later(hops, () => mutate(policy, binding));
				return Promise.resolve({ policy, binding, permission: "document:read" });
			},
		};
	}

	test("emptying binding.assignments after capture cannot empty the reference", async () => {
		for (const hops of [2, 3, 4, 5]) {
			const oracle = mutatingOracle((_, binding) => {
				binding.assignments.length = 0;
			}, hops);
			expect(await compare({ oracle })).toEqual(PASSED);
			expect((await compare({ oracle, candidate: listedCandidate([]) })).passed).toBe(false);
		}
	});

	test("flipping an allow rule to deny after capture cannot deny the reference", async () => {
		for (const hops of [2, 3, 4, 5]) {
			const oracle = mutatingOracle((policy) => {
				policy.roles.reader.rules[0].effect = "deny";
			}, hops);
			expect(await compare({ oracle })).toEqual(PASSED);
			expect((await compare({ oracle, candidate: listedCandidate([]) })).passed).toBe(false);
		}
	});
});

describe("finding 2: each object is read once per resource capture", () => {
	test("a descriptor yielding the same proxy, then null, is one cyclic observation", async () => {
		await expectInvalid(
			withD4((resource) => {
				const target = { self: null as unknown };
				let reads = 0;
				const node: object = new Proxy(target, {
					getOwnPropertyDescriptor(object, key) {
						if (key !== "self") return Reflect.getOwnPropertyDescriptor(object, key);
						reads += 1;
						return {
							value: reads === 1 ? node : null,
							writable: true,
							enumerable: true,
							configurable: true,
						};
					},
				});
				return { ...resource, attributes: { ...(resource.attributes as object), node } };
			}),
		);
	});

	// An item is readable when both of its lists contain "before".
	const ITEM_POLICY: RolebookPolicy = {
		version: "items",
		resources: { shelf: { actions: ["read"] }, item: { parent: "shelf", actions: ["read"] } },
		roles: {
			viewer: {
				scope: "shelf",
				rules: [
					{
						effect: "allow",
						permission: "item:read",
						where: {
							all: [
								{ fact: "resource.a", operator: "contains", value: "before" },
								{ fact: "resource.b", operator: "contains", value: "before" },
							],
						},
					},
				],
			},
		},
	};
	const viewer = { type: "user", id: "viewer-1" } as const;
	const ITEM_BINDING: BindInput = {
		subject: viewer,
		assignments: [
			{
				subject: viewer,
				role: "viewer",
				scope: { resource: { type: "shelf", id: "s1" }, appliesTo: "descendants" },
			},
		],
	};
	function itemOracle(attributes: () => Record<string, unknown>): QueryOracle {
		return {
			authority: async () => ({
				policy: ITEM_POLICY,
				binding: ITEM_BINDING,
				permission: "item:read",
			}),
			keys: async () => ["i1"],
			load: async () =>
				({
					ref: { type: "item", id: "i1" },
					ancestors: [{ type: "shelf", id: "s1" }],
					attributes: attributes(),
				}) as never,
		};
	}

	test("the same array proxy under two attributes is read once", async () => {
		const oracle = itemOracle(() => {
			let reads = 0;
			const list = new Proxy(["x"], {
				getOwnPropertyDescriptor(target, key) {
					if (key !== "0") return Reflect.getOwnPropertyDescriptor(target, key);
					reads += 1;
					return {
						value: reads === 1 ? "before" : "after",
						writable: true,
						enumerable: true,
						configurable: true,
					};
				},
			});
			return { a: list, b: list };
		});
		expect(await compare({ oracle, candidate: listedCandidate(["i1"]) })).toEqual(PASSED);
		expect((await compare({ oracle, candidate: listedCandidate([]) })).passed).toBe(false);
	});

	test("a plain shared array under two attributes is classified normally", async () => {
		const oracle = itemOracle(() => {
			const list = ["before"];
			return { a: list, b: list };
		});
		expect(await compare({ oracle, candidate: listedCandidate(["i1"]) })).toEqual(PASSED);
	});

	test("a plain cyclic resource terminates and is RESOURCE_INVALID", async () => {
		await expectInvalid(
			withD4((resource) => {
				const attributes = resource.attributes as Record<string, unknown>;
				attributes.self = attributes;
				return resource;
			}),
		);
		await expectInvalid(
			withD4((resource) => {
				const list: unknown[] = [];
				list.push({ list });
				return { ...resource, attributes: { ...(resource.attributes as object), list } };
			}),
		);
	});

	test("a plain object shared under two attributes terminates and is classified normally", async () => {
		const shared = { tag: "x", nested: { n: 1 } };
		await expectValid(d4Attributes({ first: shared, second: shared, third: [shared, shared] }));
	});
});

describe("finding 3: arrays nested in a resource have exactly their index keys and length", () => {
	test("a length-one array proxy listing ['extra', 'length'] rejects the run", async () => {
		const list = new Proxy(["x"], { ownKeys: () => ["extra", "length"] });
		await expect(compare({ oracle: d4Attributes({ list }) })).rejects.toThrow(/hole at index 0/);
	});

	test("a sparse nested array rejects the run", async () => {
		const list = [1, 2];
		delete list[0];
		await expect(
			compare({ oracle: d4Attributes({ list }), candidate: resourceRefusal }),
		).rejects.toThrow(/hole at index 0/);
	});

	test("an index accessor paired with an extra key rejects the run", async () => {
		const list = Object.assign(Object.defineProperty([0], 0, { get: () => 1, enumerable: true }), {
			extra: true,
		});
		await expect(
			compare({ oracle: d4Attributes({ list }), candidate: resourceRefusal }),
		).rejects.toThrow(/accessor at index 0/);
	});

	test("an extra own key, string or symbol, on a dense nested array is RESOURCE_INVALID", async () => {
		await expectInvalid(d4Attributes({ list: Object.assign([1], { extra: 2 }) }));
		await expectInvalid(d4Attributes({ list: Object.assign([1], { [Symbol("extra")]: 2 }) }));
	});

	test("a nested array whose length is not data rejects the run", async () => {
		const list = new Proxy([1], {
			getOwnPropertyDescriptor: (target, key) =>
				key === "length"
					? { value: -1, writable: true, enumerable: false, configurable: false }
					: Reflect.getOwnPropertyDescriptor(target, key),
		});
		await expect(compare({ oracle: d4Attributes({ list }) })).rejects.toThrow(/invalid length/);
	});
});

describe("finding 4: record positions are not arrays, functions, typed arrays or boxes", () => {
	const fields = (keys: readonly string[]) => ({ keys, state: "end", cursor: null });
	const notRecords = (keys: readonly string[]): unknown[] => [
		Object.assign([], fields(keys)),
		Object.assign(new Uint8Array(0), fields(keys)),
		Object.assign(new String(""), fields(keys)),
		Object.assign(() => undefined, fields(keys)),
		Object.assign(new Map(), fields(keys)),
		Object.assign(new Date(0), fields(keys)),
		// A throwing Symbol.toStringTag getter no longer disqualifies a page: amendment 18 never
		// reads the tag (see fourth-review.test.ts).
	];

	test("a page that is not a record is PAGE_SHAPE", async () => {
		for (const page of notRecords([])) {
			const candidate: QueryCandidate = {
				page: async () => page as QueryPage,
				count: async () => 0n,
				pageWithTotal: async () => ({ page: page as QueryPage, total: 0n }),
			};
			expect((await compare({ oracle: emptyOracle, candidate })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("an exact-page envelope that is not a record is PAGE_SHAPE", async () => {
		const envelope = { page: fields([]), total: 0n };
		for (const value of [
			Object.assign([], envelope),
			Object.assign(new Uint8Array(0), envelope),
			Object.assign(new Number(0), envelope),
			Object.assign(() => undefined, envelope),
		]) {
			const candidate: QueryCandidate = {
				...listedCandidate([]),
				pageWithTotal: async () => value as never,
			};
			expect((await compare({ oracle: emptyOracle, candidate })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("an authority result that is not a record rejects the run", async () => {
		const envelope = {
			policy: DOCUMENT_POLICY,
			binding: DOCUMENT_BINDING,
			permission: "document:read",
		};
		for (const value of [
			Object.assign([], envelope),
			Object.assign(new Uint8Array(0), envelope),
			Object.assign(new String(""), envelope),
		]) {
			const oracle: QueryOracle = { ...base, authority: async () => value as never };
			await expect(compare({ oracle })).rejects.toThrow(/must resolve to an object/);
		}
	});

	test("a case that is not a record is a configuration error", async () => {
		const members = { oracle: base, candidate: control, size: 2, maxPages: 10 };
		for (const value of [
			Object.assign([], members),
			Object.assign(new Uint8Array(0), members),
			Object.assign(() => undefined, members),
		]) {
			await expect(compareAuthorizedList(value as never)).rejects.toThrow(/case must be an object/);
		}
	});

	test("class-instance and null-prototype records with extra string and symbol keys pass", async () => {
		class Envelope {
			constructor(
				readonly page: QueryPage,
				readonly total: bigint,
			) {}
		}
		const decorate = (page: QueryPage): QueryPage =>
			Object.assign(Object.create(null), page, { note: "extra", [Symbol("trace")]: 1 });
		const candidate: QueryCandidate = {
			page: async (size, after) => decorate(await control.page(size, after)),
			count: () => control.count(),
			pageWithTotal: async (size, after) => {
				const { page, total } = await control.pageWithTotal(size, after);
				return Object.assign(new Envelope(decorate(page), total), { [Symbol("trace")]: 2 });
			},
		};
		for (const size of [1, 2, 3, 7, 100])
			expect(await compare({ candidate, size })).toEqual(PASSED);
		class Case {
			readonly oracle = base;
			readonly candidate = control;
			readonly size = 2;
			readonly maxPages = 10;
		}
		expect(await compareAuthorizedList(new Case())).toEqual(PASSED);
	});

	test("the same frozen page object returned twice passes", async () => {
		const page = Object.freeze({
			keys: Object.freeze([]),
			state: "end",
			cursor: null,
		}) as QueryPage;
		const candidate: QueryCandidate = {
			page: async () => page,
			count: async () => 0n,
			pageWithTotal: async () => Object.freeze({ page, total: 0n }),
		};
		expect(await compare({ oracle: emptyOracle, candidate })).toEqual(PASSED);
	});
});

describe("finding 5: identity is read before validity", () => {
	const manyKeys = (resource: Record<string, unknown>) => {
		for (let index = 0; index < 62; index += 1) resource[`extra${index}`] = index;
		return resource;
	};

	test("a resource with more than 64 own keys and a matching identity is RESOURCE_INVALID", async () => {
		await expectInvalid(withD4(manyKeys));
	});

	test("a resource with more than 64 own keys and another id still rejects", async () => {
		const oracle = withD4((resource) =>
			manyKeys({ ...resource, ref: { type: "document", id: "d9" } }),
		);
		await expect(compare({ oracle, candidate: resourceRefusal })).rejects.toThrow(/another id/);
	});

	test("a non-enumerable ref, ref.id or ref.type is RESOURCE_INVALID, not a missing identity", async () => {
		await expectInvalid(
			withD4((resource) =>
				Object.defineProperty({ ...resource }, "ref", { value: resource.ref, enumerable: false }),
			),
		);
		for (const member of ["id", "type"]) {
			await expectInvalid(
				withD4((resource) => {
					const ref = resource.ref as Record<string, unknown>;
					Object.defineProperty(ref, member, { value: ref[member], enumerable: false });
					return resource;
				}),
			);
		}
	});

	test("a ref.id or ref.type accessor, or a missing ref.type, rejects the run", async () => {
		const getter = (member: string) =>
			withD4((resource) => {
				const ref = resource.ref as Record<string, unknown>;
				const value = ref[member];
				return {
					...resource,
					ref: Object.defineProperty({ ...ref }, member, { get: () => value }),
				};
			});
		await expect(compare({ oracle: getter("id") })).rejects.toThrow(/no own data property id/);
		await expect(compare({ oracle: getter("type") })).rejects.toThrow(/no own data property type/);
		const untyped = withD4((resource) => ({ ...resource, ref: { id: "d4" } }));
		await expect(compare({ oracle: untyped })).rejects.toThrow(/type is not "document"/);
		const primitive = withD4((resource) => ({ ...resource, ref: "d4" }));
		await expect(compare({ oracle: primitive })).rejects.toThrow(/no resource reference/);
	});

	test("a descriptor violation wins over data Core rejects", async () => {
		class Attributes {
			title = "Budget";
		}
		const variants = [
			(resource: Record<string, unknown>) => ({
				...resource,
				attributes: Object.assign(new Attributes(), { x: accessor() }),
			}),
			(resource: Record<string, unknown>) => {
				const attributes = { ...(resource.attributes as object), bad: accessor() } as Record<
					string,
					unknown
				>;
				attributes.self = attributes;
				return { ...resource, attributes, [Symbol("extra")]: 1 };
			},
		];
		for (const variant of variants)
			await expect(
				compare({ oracle: withD4(variant), candidate: resourceRefusal }),
			).rejects.toThrow(/no own data property x/);
	});
});

describe("finding 6: the case is captured before any method is looked up", () => {
	test("a method getter cannot declare a refusal in an initially empty refusal map", async () => {
		const expectedRefusals: Record<string, string> = {};
		const candidate = {
			count: () => control.count(),
			pageWithTotal: (size: number, after: string | null) => control.pageWithTotal(size, after),
			get page() {
				expectedRefusals.page = "BUDGET_EXCEEDED";
				return () => Promise.reject(coded("BUDGET_EXCEEDED"));
			},
		};
		const report = await compare({
			candidate: candidate as unknown as QueryCandidate,
			expectedRefusals: expectedRefusals as NonNullable<QueryCase["expectedRefusals"]>,
		});
		expect(report.findings).toEqual([{ code: "UNEXPECTED_FAILURE", operation: "page" }]);
	});

	test("each method is looked up exactly once", async () => {
		let lookups = 0;
		const candidate = {
			count: () => control.count(),
			pageWithTotal: (size: number, after: string | null) => control.pageWithTotal(size, after),
			get page() {
				lookups += 1;
				return lookups === 1
					? (size: number, after: string | null) => control.page(size, after)
					: () => Promise.resolve({ keys: [], state: "end", cursor: null });
			},
		};
		expect(await compare({ candidate: candidate as unknown as QueryCandidate })).toEqual(PASSED);
		expect(lookups).toBe(1);
	});

	test("an inherited case member is not a member", async () => {
		const inherited = Object.assign(Object.create({ oracle: base }), {
			candidate: control,
			size: 2,
			maxPages: 10,
		});
		await expect(compareAuthorizedList(inherited)).rejects.toThrow(/oracle must be an object/);
	});
});

describe("finding 7: capture errors are converted where they are raised", () => {
	test("a resource trap throwing a poisoned proxy rejects with a harness error", async () => {
		for (const trap of ["ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf"] as const) {
			const oracle = withD4((resource) => {
				const attributes = new Proxy(
					{ ...(resource.attributes as object) },
					{
						[trap]() {
							throw poisoned();
						},
					},
				);
				return { ...resource, attributes };
			});
			const rejection = await compare({ oracle }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(rejection).toBeInstanceOf(Error);
			expect((rejection as Error).message).toMatch(/oracle\.load\("d4"\) result cannot be read/);
		}
	});

	test("a revoked proxy inside a resource rejects with a harness error", async () => {
		const revoked = () => {
			const { proxy, revoke } = Proxy.revocable({}, {});
			revoke();
			return proxy;
		};
		// (A revoked resource itself already fails promise resolution, which reads `then`.)
		for (const oracle of [
			d4Attributes({ gone: revoked() }),
			d4Attributes({ list: [revoked()] }),
			withD4((resource) => ({ ...resource, ref: revoked() })),
		])
			await expect(compare({ oracle })).rejects.toThrow(/cannot be read/);
	});

	test("an oracle enumeration trap throwing a poisoned proxy rejects with a harness error", async () => {
		const oracle: QueryOracle = {
			...base,
			keys: async () =>
				new Proxy(["d2"], {
					getOwnPropertyDescriptor() {
						throw poisoned();
					},
				}),
		};
		await expect(compare({ oracle })).rejects.toThrow(/invalid length/);
	});
});

describe("mutation survivors: capture", () => {
	test("a page proxy whose descriptor trap throws is PAGE_SHAPE, not a rejected run", async () => {
		const page = new Proxy(
			{ keys: [], state: "end", cursor: null },
			{
				getOwnPropertyDescriptor() {
					throw poisoned();
				},
			},
		);
		const candidate: QueryCandidate = {
			page: async () => page as QueryPage,
			count: async () => 0n,
			pageWithTotal: async () => ({ page: page as QueryPage, total: 0n }),
		};
		expect((await compare({ oracle: emptyOracle, candidate })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("a thrown value whose code descriptor trap throws has no code", async () => {
		const thrown = new Proxy(coded("RESOURCE_INVALID"), {
			getOwnPropertyDescriptor() {
				throw poisoned();
			},
		});
		const failing = withD4((resource) => ({ ...resource, extra: true }));
		expect((await compare({ oracle: failing, candidate: throwing(thrown) })).findings).toEqual(
			ALL("WRONG_FAILURE"),
		);
		const oracle: QueryOracle = { ...base, keys: () => Promise.reject(thrown) };
		await expect(compare({ oracle })).rejects.toBe(thrown);
	});

	test("an array-like key list is PAGE_SHAPE and an array-like enumeration rejects", async () => {
		const keys = { length: 0 };
		const candidate: QueryCandidate = {
			page: async () => ({ keys, state: "end", cursor: null }) as unknown as QueryPage,
			count: async () => 0n,
			pageWithTotal: async () =>
				({ page: { keys, state: "end", cursor: null }, total: 0n }) as unknown as never,
		};
		expect((await compare({ oracle: emptyOracle, candidate })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		const oracle: QueryOracle = { ...base, keys: async () => keys as never };
		await expect(compare({ oracle })).rejects.toThrow(/is not an array/);
	});

	test("an end page with more keys than size is PAGE_SHAPE even when its keys are right", async () => {
		const candidate: QueryCandidate = {
			...control,
			page: async () => ({ keys: ["d2", "d4", "d5", "d1"], state: "end", cursor: null }),
		};
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
		]);
	});

	test("Array subclass instances inside a resource are valid data", async () => {
		class List<T> extends Array<T> {}
		await expectValid(d4Attributes({ list: List.from([1, 2]) }));
		await expectValid(
			withD4((resource) => ({
				...resource,
				ancestors: List.from(resource.ancestors as object[]),
			})),
		);
	});

	test("a function anywhere in a resource is RESOURCE_INVALID", async () => {
		await expectInvalid(d4Attributes({ list: [() => 1] }));
		await expectInvalid(withD4((resource) => ({ ...resource, attributes: () => 1 })));
	});

	/** Attributes nested so that the innermost value sits at resource depth `depth`. */
	const nestedTo = (depth: number, leaf: unknown): unknown => {
		let value = leaf;
		// attributes is at depth 1, attributes.n at depth 2, and so on.
		for (let level = 2; level <= depth; level += 1) value = { n: value };
		return value;
	};

	test("resource depth: exactly Core's 16 passes, 17 is RESOURCE_INVALID", async () => {
		await expectValid(withD4((resource) => ({ ...resource, attributes: nestedTo(16, 0) })));
		await expectInvalid(withD4((resource) => ({ ...resource, attributes: nestedTo(17, 0) })));
	});

	test("resource depth: the capture stops at the bound and never reads beyond it", async () => {
		// The accessor sits at depth 17: beyond Core's bound it is never read, so the row is
		// RESOURCE_INVALID instead of a descriptor violation.
		await expectInvalid(
			withD4((resource) => ({ ...resource, attributes: nestedTo(17, accessor()) })),
		);
	});

	test("nested arrays: exactly Core's 128 entries pass, 129 are RESOURCE_INVALID", async () => {
		await expectValid(d4Attributes({ list: new Array(128).fill(0) }));
		await expectInvalid(d4Attributes({ list: new Array(129).fill(0) }));
		// Beyond the bound the entries are never read: a hole there is not a violation.
		const sparse = new Array(129).fill(0);
		delete sparse[5];
		await expectInvalid(d4Attributes({ list: sparse }));
	});

	test("object keys: exactly Core's 64 pass, 65 are RESOURCE_INVALID", async () => {
		const keys = (count: number, last?: unknown) => {
			// d4 already has visibility and archived.
			const extra: Record<string, unknown> = {};
			for (let index = 0; index < count - 2; index += 1) extra[`k${index}`] = index;
			if (last !== undefined) extra.last = last;
			return withD4((resource) => ({
				...resource,
				attributes: { ...(resource.attributes as object), ...extra },
			}));
		};
		await expectValid(keys(64));
		await expectInvalid(keys(65));
		// Beyond the bound the members are never read: an accessor there is not a violation.
		await expectInvalid(keys(64, accessor()));
	});

	test("nodes: exactly Core's 1024 pass, 1025 are RESOURCE_INVALID", async () => {
		// d4 alone is 14 nodes: the resource, ref (3), ancestors (1 + 2 × 3), attributes (3).
		const padded = (extra: Record<string, unknown>) => {
			const lists: Record<string, unknown> = {};
			for (let index = 0; index < 8; index += 1) lists[`p${index}`] = new Array(125).fill(0);
			return d4Attributes({ ...lists, q: 0, r: 0, ...extra });
		};
		await expectValid(padded({}));
		await expectInvalid(padded({ s: 0 }));
		// Node 1025 is never read: an accessor there is not a violation.
		await expectInvalid(padded({ s: accessor() }));
	});

	test("a failure code is a string, never coerced", async () => {
		const failing = withD4((resource) => ({ ...resource, extra: true }));
		for (const code of [["RESOURCE_INVALID"], new String("RESOURCE_INVALID")]) {
			const candidate = throwing(Object.assign(new Error("x"), { code }));
			expect((await compare({ oracle: failing, candidate })).findings).toEqual(
				ALL("WRONG_FAILURE"),
			);
		}
		const thrown = { code: ["AUTHORITY_INVALID"] };
		await expect(
			compare({ oracle: { ...base, authority: () => Promise.reject(thrown) } }),
		).rejects.toBe(thrown);
	});
});

describe("mutation survivors: capture (second pass)", () => {
	test("an end page with exactly size + 1 keys is PAGE_SHAPE", async () => {
		const candidate: QueryCandidate = {
			...control,
			page: async () => ({ keys: ["d2", "d4", "d5", "d1"], state: "end", cursor: null }),
		};
		expect((await compare({ candidate, size: 3 })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
		]);
	});

	test("an enumeration whose index trap throws a poisoned proxy rejects with a harness error", async () => {
		const oracle: QueryOracle = {
			...base,
			keys: async () =>
				new Proxy(["d2"], {
					getOwnPropertyDescriptor(target, key) {
						if (key === "0") throw poisoned();
						return Reflect.getOwnPropertyDescriptor(target, key);
					},
				}),
		};
		await expect(compare({ oracle })).rejects.toThrow(/cannot be read at index 0/);
	});

	test("a cycle closes where it is detected: members after it are still read", async () => {
		// Unrolling the cycle to Core's depth would exhaust the node budget before `z`; detecting it
		// reads `z`, whose accessor is a descriptor violation and wins over the cycle.
		const oracle = withD4((resource) => {
			const cycle: Record<string, unknown> = { pad: new Array(100).fill(0) };
			const looped = { self: cycle, ...cycle };
			looped.self = looped;
			return { ...resource, attributes: { a: looped, z: accessor() } };
		});
		await expect(compare({ oracle, candidate: resourceRefusal })).rejects.toThrow(
			/no own data property x/,
		);
	});

	test("the identity is read from the ref descriptors, never by ordinary access", async () => {
		const oracle: QueryOracle = {
			...base,
			keys: async () => ["d3"],
			load: async () => {
				const loaded = await base.load("d2");
				const ref = new Proxy(
					{ ...loaded.ref },
					{
						get: (object, key, receiver) =>
							key === "id" ? "d3" : Reflect.get(object, key, receiver),
					},
				);
				return { ...loaded, ref } as never;
			},
		};
		await expect(compare({ oracle, candidate: listedCandidate(["d3"]) })).rejects.toThrow(
			/another id/,
		);
	});

	test("the identity check and the Core check share one read of ref.id", async () => {
		// The first read of ref.id says d3 (withheld); any later read would say d2 (allowed).
		const oracle: QueryOracle = {
			...base,
			keys: async () => ["d3"],
			load: async () => {
				const loaded = await base.load("d3");
				let reads = 0;
				const ref = new Proxy(
					{ ...loaded.ref },
					{
						getOwnPropertyDescriptor(object, key) {
							if (key !== "id") return Reflect.getOwnPropertyDescriptor(object, key);
							reads += 1;
							return {
								value: reads === 1 ? "d3" : "d2",
								writable: true,
								enumerable: true,
								configurable: true,
							};
						},
					},
				);
				return {
					ref,
					ancestors: loaded.ancestors.map((ancestor) => ({ ...ancestor })),
					attributes: { ...loaded.attributes },
				} as never;
			},
		};
		expect(await compare({ oracle, candidate: listedCandidate([]) })).toEqual(PASSED);
		expect((await compare({ oracle, candidate: listedCandidate(["d3"]) })).passed).toBe(false);
	});
});

describe("mutation survivors: compare and oracle (second pass)", () => {
	test("an array refusal map is a configuration error", async () => {
		await expect(compare({ expectedRefusals: [] as never })).rejects.toThrow(
			/expectedRefusals must be an object/,
		);
	});

	test("an oracle throwing a candidate refusal code rejects the run unchanged", async () => {
		const thrown = coded("BUDGET_EXCEEDED");
		await expect(compare({ oracle: { ...base, keys: () => Promise.reject(thrown) } })).rejects.toBe(
			thrown,
		);
	});

	// A root resource type: without ancestors the row is still well formed for Core, so Core's
	// defaults for undefined ancestors or attributes would make it ALLOWED.
	const NOTE_POLICY: RolebookPolicy = {
		version: "notes",
		resources: { note: { actions: ["read"] } },
		roles: { reader: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] } },
	};
	const author = { type: "user", id: "author-1" } as const;
	const NOTE_BINDING: BindInput = {
		subject: author,
		assignments: [
			{
				subject: author,
				role: "reader",
				scope: { resource: { type: "note", id: "n1" }, appliesTo: "self" },
			},
		],
	};
	const noteOracle = (resource: Record<string, unknown>): QueryOracle => ({
		authority: async () => ({
			policy: NOTE_POLICY,
			binding: NOTE_BINDING,
			permission: "note:read",
		}),
		keys: async () => ["n1"],
		load: async () => ({ ref: { type: "note", id: "n1" }, ...resource }) as never,
	});

	test("undefined ancestors or attributes are RESOURCE_INVALID even where defaults would allow", async () => {
		const valid = noteOracle({ ancestors: [], attributes: {} });
		expect(await compare({ oracle: valid, candidate: listedCandidate(["n1"]) })).toEqual(PASSED);
		for (const resource of [
			{ ancestors: undefined, attributes: {} },
			{ ancestors: [], attributes: undefined },
		]) {
			const oracle = noteOracle(resource);
			expect(await compare({ oracle, candidate: resourceRefusal })).toEqual(PASSED);
			expect((await compare({ oracle, candidate: listedCandidate(["n1"]) })).passed).toBe(false);
		}
	});
});

describe("mutation survivors: compare", () => {
	test("a thrown code is captured in the first continuation", async () => {
		const repaired = () => {
			const error: Error & { code?: string } = coded("WRONG");
			later(2, () => {
				error.code = "BUDGET_EXCEEDED";
			});
			return Promise.reject(error);
		};
		const candidate: QueryCandidate = { ...control, page: repaired };
		const report = await compare({ candidate, expectedRefusals: { page: "BUDGET_EXCEEDED" } });
		expect(report.findings).toEqual([{ code: "WRONG_FAILURE", operation: "page" }]);
	});
});

describe("mutation survivors: oracle", () => {
	test("authority members are read from their descriptors, never by ordinary access", async () => {
		const target = {
			policy: DOCUMENT_POLICY,
			binding: DOCUMENT_BINDING,
			permission: "document:read",
		};
		const envelope = new Proxy(target, {
			get: (object, key, receiver) =>
				key === "binding"
					? { ...DOCUMENT_BINDING, assignments: [] }
					: Reflect.get(object, key, receiver),
		});
		const oracle: QueryOracle = { ...base, authority: async () => envelope };
		expect(await compare({ oracle })).toEqual(PASSED);
		expect((await compare({ oracle, candidate: listedCandidate([]) })).passed).toBe(false);
	});

	test("undefined ancestors or attributes are RESOURCE_INVALID, not Core's defaults", async () => {
		await expectInvalid(withD4((resource) => ({ ...resource, ancestors: undefined })));
		await expectInvalid(withD4((resource) => ({ ...resource, attributes: undefined })));
	});

	test("a failed oracle with no allowed keys still expects the failure", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => ({ ...(await base.load(key)), extra: true }) as never,
		};
		expect((await compare({ oracle, candidate: listedCandidate([]) })).findings).toEqual(
			ALL("FALSE_SUCCESS"),
		);
		expect(await compare({ oracle, candidate: resourceRefusal })).toEqual(PASSED);
	});
});

describe("mutation survivors: traversal", () => {
	test("a cursor or key list held by an accessor is PAGE_SHAPE and never invoked", async () => {
		let invoked = false;
		const viaGetter = (member: "cursor" | "keys") =>
			withPage(async (size, after) => {
				const page = { ...(await control.page(size, after)) } as Record<string, unknown>;
				const value = page[member];
				return Object.defineProperty(page, member, {
					enumerable: true,
					get() {
						invoked = true;
						return value;
					},
				});
			});
		for (const member of ["cursor", "keys"] as const)
			expect((await compare({ candidate: viaGetter(member) })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
			]);
		expect(invoked).toBe(false);
	});

	test("non-enumerable own data page members are valid", async () => {
		const hidden = (page: QueryPage): QueryPage => {
			const copy = {};
			for (const [key, value] of Object.entries(page))
				Object.defineProperty(copy, key, { value, enumerable: false });
			return copy as QueryPage;
		};
		const candidate: QueryCandidate = {
			page: async (size, after) => hidden(await control.page(size, after)),
			count: () => control.count(),
			pageWithTotal: async (size, after) => {
				const { page, total } = await control.pageWithTotal(size, after);
				return Object.defineProperties(
					{},
					{
						page: { value: hidden(page) },
						total: { value: total },
					},
				) as never;
			},
		};
		expect(await compare({ candidate })).toEqual(PASSED);
	});

	test("an unpaired surrogate is a valid cursor", async () => {
		const inner = listedCandidate(["d2", "d4", "d5", "d1"]);
		const wrap = (page: QueryPage): QueryPage =>
			page.state === "end" ? page : { ...page, cursor: `\uD800${page.cursor}` };
		const unwrap = (after: string | null) => (after === null ? null : after.slice(1));
		const candidate: QueryCandidate = {
			page: async (size, after) => wrap(await inner.page(size, unwrap(after))),
			count: () => inner.count(),
			pageWithTotal: async (size, after) => {
				const { page, total } = await inner.pageWithTotal(size, unwrap(after));
				return { page: wrap(page), total };
			},
		};
		expect(await compare({ candidate })).toEqual(PASSED);
	});
});

function withPage(page: (size: number, after: string | null) => Promise<unknown>): QueryCandidate {
	return { ...control, page } as unknown as QueryCandidate;
}
