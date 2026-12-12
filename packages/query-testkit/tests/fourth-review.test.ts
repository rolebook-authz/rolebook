import { describe, expect, test } from "bun:test";
import type { BindInput, RolebookPolicy } from "@rolebook/core";
import { captureResource } from "../src/capture.js";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
	type QueryPage,
} from "../src/index.js";
import { documentCandidate, listedCandidate, ticketCandidate } from "./candidates.js";
import {
	DOCUMENT_BINDING,
	DOCUMENT_POLICY,
	documentOracle,
	TICKET_TENANTS,
	ticketOracle,
} from "./reference.js";

// Regressions for the fourth PR 1A review, pinned to amendments 18–22 of the adapter data contract
// (2026-12-11). Each describe names the finding; the last ones pin the mutation checks the review
// asked for.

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

const PASSED = { passed: true, findings: [] };
const resourceRefusal = throwing(coded("RESOURCE_INVALID"));
const authorityRefusal = throwing(coded("AUTHORITY_INVALID"));
const emptyOracle: QueryOracle = { ...base, keys: async () => [] };

const ALL = (code: QueryFinding["code"]): QueryFinding[] => [
	{ code, operation: "page" },
	{ code, operation: "count" },
	{ code, operation: "pageWithTotal" },
];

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
const d4Attributes = (extra: object) =>
	withD4((resource) => ({
		...resource,
		attributes: Object.defineProperties(
			{ ...(resource.attributes as object) },
			Object.getOwnPropertyDescriptors(extra),
		),
	}));

/** Row d4 is RESOURCE_INVALID: the refusal passes and the correct list fails. */
async function expectInvalid(oracle: QueryOracle): Promise<void> {
	expect(await compare({ oracle, candidate: resourceRefusal })).toEqual(PASSED);
	expect((await compare({ oracle })).findings).toEqual(ALL("FALSE_SUCCESS"));
}

/** Row d4 breaks the data contract: the run rejects, whatever the candidate does. */
async function expectViolation(oracle: QueryOracle, message: RegExp): Promise<void> {
	await expect(compare({ oracle, candidate: resourceRefusal })).rejects.toThrow(message);
	await expect(compare({ oracle })).rejects.toThrow(message);
}

/** An accessor that counts its calls. */
function counted(): { readonly calls: () => number; readonly object: object } {
	let calls = 0;
	const object = Object.defineProperty({}, "x", {
		get: () => {
			calls += 1;
			return 1;
		},
		enumerable: true,
	});
	return { calls: () => calls, object };
}

/** Attributes nested so that `leaf` sits `levels` objects below the value. */
const nested = (levels: number, leaf: unknown): unknown => {
	let value = leaf;
	for (let level = 0; level < levels; level += 1) value = { n: value };
	return value;
};

describe("finding 1: records are classified intrinsically (amendment 18)", () => {
	test("a Symbol.toStringTag getter is never called and cannot repair a wrong page", async () => {
		let calls = 0;
		const page = Object.defineProperty(
			{ keys: ["wrong"], state: "end", cursor: null },
			Symbol.toStringTag,
			{
				get(this: { keys: string[] }) {
					calls += 1;
					this.keys = [];
					return "Object";
				},
			},
		) as QueryPage;
		const candidate: QueryCandidate = {
			page: async () => page,
			count: async () => 0n,
			pageWithTotal: async () => ({ page: { keys: [], state: "end", cursor: null }, total: 0n }),
		};
		const report = await compare({ oracle: emptyOracle, candidate });
		expect(report.findings).toEqual([{ code: "UNEXPECTED_KEY", operation: "page", key: "wrong" }]);
		expect(calls).toBe(0);
	});

	/** Correct values decorated with a tag of any kind: data, accessor, throwing or inherited. */
	const tags: readonly ((value: object) => object)[] = [
		(value) => Object.defineProperty(value, Symbol.toStringTag, { value: "DatabasePage" }),
		(value) => Object.defineProperty(value, Symbol.toStringTag, { value: "Array" }),
		(value) => Object.defineProperty(value, Symbol.toStringTag, { value: 42 }),
		(value) =>
			Object.defineProperty(value, Symbol.toStringTag, {
				get() {
					throw new Error("the tag is never read");
				},
			}),
		(value) =>
			Object.setPrototypeOf(
				value,
				Object.defineProperty({}, Symbol.toStringTag, { get: () => "DatabasePage" }),
			),
		(value) => Object.setPrototypeOf(value, Object.freeze({ [Symbol.toStringTag]: "Object" })),
	];

	const tagged = (tag: (value: object) => object, inner: QueryCandidate): QueryCandidate => ({
		page: async (size, after) =>
			Object.freeze(tag({ ...(await inner.page(size, after)) })) as QueryPage,
		count: () => inner.count(),
		pageWithTotal: async (size, after) => {
			const { page, total } = await inner.pageWithTotal(size, after);
			return tag({ page: tag({ ...page }), total, extra: "x", [Symbol("trace")]: 1 }) as never;
		},
	});

	test("a correct page or envelope with any Symbol.toStringTag passes, documents and tickets", async () => {
		for (const tag of tags) {
			for (const size of [1, 2, 3, 7, 100]) {
				expect(await compare({ candidate: tagged(tag, documentCandidate()), size })).toEqual(
					PASSED,
				);
				expect(
					await compare({
						oracle: ticketOracle("multiple"),
						candidate: tagged(tag, ticketCandidate(TICKET_TENANTS.multiple)),
						size,
					}),
				).toEqual(PASSED);
			}
		}
	});

	test("an authority envelope and a case with any Symbol.toStringTag are records", async () => {
		for (const tag of tags) {
			const authority = tag({
				policy: DOCUMENT_POLICY,
				binding: DOCUMENT_BINDING,
				permission: "document:read",
			});
			const oracle: QueryOracle = { ...base, authority: async () => authority as never };
			expect(await compare({ oracle })).toEqual(PASSED);
			const input = tag({ oracle: base, candidate: control, size: 2, maxPages: 10 });
			expect(await compareAuthorizedList(input as QueryCase)).toEqual(PASSED);
		}
	});

	/** Values of every excluded type carrying `members` and an own tag of "Object". */
	const excluded = (members: object, promise = true): object[] => {
		const values: object[] = [
			[],
			new Uint8Array(0),
			new DataView(new ArrayBuffer(0)),
			new ArrayBuffer(0),
			new Number(0),
			new String(""),
			new Boolean(false),
			Object(1n),
			Object(Symbol("boxed")),
			() => undefined,
			new Map(),
			new Set(),
			new Date(0),
			/regexp/,
			new Error("error"),
			...(promise ? [Promise.resolve()] : []),
		];
		return values.map((value) =>
			// Own data members, defined rather than assigned (Map and Set inherit a size getter).
			Object.defineProperties(value, {
				...Object.getOwnPropertyDescriptors(members),
				[Symbol.toStringTag]: { value: "Object" },
			}),
		);
	};

	test("excluded types with an own tag of Object are not pages or envelopes", async () => {
		// A promise result is adopted by await, so a promise can only stand inside an envelope.
		for (const page of excluded({ keys: [], state: "end", cursor: null }, false)) {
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
		const promised = excluded({ keys: [], state: "end", cursor: null }).at(-1) as QueryPage;
		const nestedPromise: QueryCandidate = {
			...listedCandidate([]),
			pageWithTotal: async () => ({ page: promised, total: 0n }),
		};
		expect((await compare({ oracle: emptyOracle, candidate: nestedPromise })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		for (const envelope of excluded(
			{ page: { keys: [], state: "end", cursor: null }, total: 0n },
			false,
		)) {
			const candidate: QueryCandidate = {
				...listedCandidate([]),
				pageWithTotal: async () => envelope as never,
			};
			expect((await compare({ oracle: emptyOracle, candidate })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
			]);
		}
	});

	test("excluded types with an own tag of Object are not authority envelopes or cases", async () => {
		const authority = {
			policy: DOCUMENT_POLICY,
			binding: DOCUMENT_BINDING,
			permission: "document:read",
		};
		for (const value of excluded(authority, false)) {
			const oracle: QueryOracle = { ...base, authority: async () => value as never };
			await expect(compare({ oracle })).rejects.toThrow(/must resolve to an object/);
		}
		for (const value of excluded({ oracle: base, candidate: control, size: 2, maxPages: 10 })) {
			await expect(compareAuthorizedList(value as never)).rejects.toThrow(/case must be an object/);
		}
	});
});

describe("finding 2: every reachable descriptor within the limits is validated (amendment 19)", () => {
	test("an accessor as an extra key of an array rejects the run", async () => {
		let calls = 0;
		const list = Object.freeze(
			Object.defineProperty([1], "extra", {
				get: () => {
					calls += 1;
					return 2;
				},
			}),
		);
		await expectViolation(d4Attributes({ list }), /no own data property extra/);
		expect(calls).toBe(0);
		const symbolic = Object.freeze(
			Object.defineProperty([1], Symbol("extra"), { get: () => 2, enumerable: false }),
		);
		await expectViolation(d4Attributes({ list: symbolic }), /no own data property Symbol\(extra\)/);
	});

	test("an accessor under a symbol-keyed or non-enumerable member rejects the run, never called", async () => {
		const variants = (inner: object): object[] => [
			{ [Symbol("hidden")]: inner },
			Object.defineProperty({}, "hidden", { value: inner, enumerable: false }),
			{ list: Object.assign([1], { extra: inner }) },
			{ list: Object.assign([1], { [Symbol("extra")]: [inner] }) },
		];
		for (const extra of variants({})) await expectInvalid(d4Attributes(extra));
		for (const make of [0, 1, 2, 3]) {
			const getter = counted();
			const extra = variants(getter.object)[make] as object;
			await expectViolation(d4Attributes(extra), /no own data property x/);
			expect(getter.calls()).toBe(0);
		}
	});

	test("descendants of an invalid member are validated only within the limits", async () => {
		// attributes is at depth 1 and the value of its symbol member at depth 2, so the object holding
		// the accessor sits at depth 2 + levels: at 16 it is read and rejects; at 17 it is beyond
		// Core's bound and never read, so the row is only RESOURCE_INVALID.
		const deep = (levels: number) => ({ [Symbol("deep")]: nested(levels, counted().object) });
		await expectViolation(d4Attributes(deep(14)), /no own data property x/);
		await expectInvalid(d4Attributes(deep(15)));
	});
});

describe("finding 3: ancestors and attributes are required own members (amendment 20)", () => {
	const omit = (member: string) =>
		withD4((resource) => {
			const { [member]: _, ...rest } = resource;
			return rest;
		});
	const inherit = (member: string) =>
		withD4((resource) => {
			const { [member]: value, ...rest } = resource;
			return Object.assign(Object.create({ [member]: value }), rest);
		});

	test("a missing or inherited ancestors or attributes rejects the run", async () => {
		for (const member of ["ancestors", "attributes"]) {
			const message = new RegExp(`no own data property ${member}`);
			await expectViolation(omit(member), message);
			await expectViolation(inherit(member), message);
		}
	});

	test("a present own invalid value is RESOURCE_INVALID and never defaulted", async () => {
		for (const member of ["ancestors", "attributes"])
			for (const value of [undefined, null, "x"])
				await expectInvalid(withD4((resource) => ({ ...resource, [member]: value })));
	});
});

describe("finding 4: authority preparation never surfaces a foreign value (amendment 21)", () => {
	/** A policy whose ownKeys trap throws an Error whose message getter throws `thrown`. */
	function trappedPolicy(thrown: () => unknown): object {
		const error = Object.defineProperty(new Error("trap"), "message", {
			get() {
				throw thrown();
			},
		});
		return new Proxy(
			{},
			{
				ownKeys() {
					throw error;
				},
			},
		);
	}
	const withPolicy = (policy: unknown): QueryOracle => ({
		...base,
		authority: async () =>
			({ policy, binding: DOCUMENT_BINDING, permission: "document:read" }) as never,
	});

	test("a primitive thrown through Core becomes a fixed harness error", async () => {
		const oracle = withPolicy(trappedPolicy(() => 99));
		for (const candidate of [control, authorityRefusal]) {
			const rejection = await compare({ oracle, candidate }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(rejection).toBeInstanceOf(Error);
			expect((rejection as Error).message).toBe(
				"query-testkit harness error: Rolebook Core could not prepare the oracle.authority() result",
			);
		}
	});

	test("no property of a foreign thrown value is read, and its instanceof test is guarded", async () => {
		const reads: PropertyKey[] = [];
		const foreign = () =>
			new Proxy(
				{},
				{
					get: (_, key) => {
						reads.push(key);
						return undefined;
					},
					getOwnPropertyDescriptor: (_, key) => {
						reads.push(key);
						return undefined;
					},
					getPrototypeOf: () => {
						throw 123;
					},
				},
			);
		const oracle = withPolicy(trappedPolicy(foreign));
		await expect(compare({ oracle, candidate: authorityRefusal })).rejects.toThrow(
			/could not prepare the oracle\.authority\(\) result/,
		);
		expect(reads).toEqual([]);
	});

	test("Core's PolicyError is still expected AUTHORITY_INVALID", async () => {
		const oracle = withPolicy({ nonsense: true });
		expect(await compare({ oracle, candidate: authorityRefusal })).toEqual(PASSED);
		expect((await compare({ oracle })).findings).toEqual(ALL("FALSE_SUCCESS"));
	});
});

describe("finding 5: a function is not retained in the snapshot (amendment 22)", () => {
	test("a function-valued attribute is dropped and marks the resource invalid", () => {
		const fn = () => "x";
		const identity = { id: "n1", type: "note" };
		const ref = { type: "note", id: "n1" };
		const inAttributes = captureResource({ ref, ancestors: [], attributes: { fn } }, identity);
		expect(inAttributes.invalid).toBe(true);
		expect(Object.values(inAttributes.value.attributes as object)).not.toContain(fn);
		expect((inAttributes.value.attributes as Record<string, unknown>).fn).toBeUndefined();
		const asAttributes = captureResource({ ref, ancestors: [], attributes: fn }, identity);
		expect(asAttributes.invalid).toBe(true);
		expect(asAttributes.value.attributes).toBeUndefined();
	});
});

describe("mutation checks of the fourth review", () => {
	test("a failing array test is not a non-array: a revoked proxy is unreadable", async () => {
		const revoked = () => {
			const { proxy, revoke } = Proxy.revocable([], {});
			revoke();
			return proxy;
		};
		/** Revoked during the `then` lookup of promise resolution, so the capture sees it revoked. */
		const revokedOnResolve = () => {
			const { proxy, revoke } = Proxy.revocable([] as unknown[], {
				get: (target, key, receiver) => {
					if (key === "then") revoke();
					return key === "then" ? undefined : Reflect.get(target, key, receiver);
				},
			});
			return proxy;
		};
		// As the case, it is not a record (not "size must be ...").
		await expect(compareAuthorizedList(revoked() as never)).rejects.toThrow(
			/the case must be an object/,
		);
		// As the enumeration, it cannot be read (not "is not an array").
		const oracle: QueryOracle = { ...base, keys: async () => revokedOnResolve() as never };
		await expect(compare({ oracle })).rejects.toThrow(/oracle\.keys\(\) result cannot be read/);
	});
});

describe("controls of the fourth review", () => {
	test("a 100,000-key oracle loads each key once and passes (no timing assertion, amendment 27)", async () => {
		const policy: RolebookPolicy = {
			version: "notes",
			resources: { note: { actions: ["read"] } },
			roles: { reader: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] } },
		};
		const author = { type: "user", id: "author-1" } as const;
		const binding: BindInput = {
			subject: author,
			assignments: [
				{
					subject: author,
					role: "reader",
					scope: { resource: { type: "note", id: "n1" }, appliesTo: "self" },
				},
			],
		};
		let loads = 0;
		const oracle: QueryOracle = {
			authority: async () => ({ policy, binding, permission: "note:read" }),
			keys: async () => Array.from({ length: 100_000 }, (_, index) => `n${index}`),
			load: async (key) => {
				loads += 1;
				return { ref: { type: "note", id: key }, ancestors: [], attributes: {} };
			},
		};
		expect(await compare({ oracle, candidate: listedCandidate(["n1"]) })).toEqual(PASSED);
		expect(loads).toBe(100_000);
	}, 30_000);
});
