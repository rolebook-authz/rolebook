import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { captureResource, isRecord } from "../src/capture.js";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
} from "../src/index.js";
import { documentCandidate } from "./candidates.js";
import { DOCUMENT_BINDING, DOCUMENT_POLICY, documentOracle } from "./reference.js";

// Regressions for the fifth PR 1A review, pinned to amendments 24–28 of the adapter data contract
// (2026-12-11). Amendment 27 (no timing assertions) is applied in tests/fourth-review.test.ts.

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

/** A getter that counts its calls. */
function counter(): { readonly calls: () => number; readonly get: () => unknown } {
	let calls = 0;
	return {
		calls: () => calls,
		get: () => {
			calls += 1;
			return [];
		},
	};
}

/** 62 extra own keys: with ref, ancestors and attributes the root has 65, beyond Core's 64. */
const EXTRA_KEYS = Object.fromEntries(Array.from({ length: 62 }, (_, index) => [`k${index}`, 1]));

describe("finding 1: required members are data regardless of size (amendment 24)", () => {
	test("an accessor ancestors or attributes on an oversized root rejects the run", async () => {
		for (const member of ["ancestors", "attributes"]) {
			const getter = counter();
			const oracle = withD4((resource) =>
				Object.defineProperty({ ...resource, ...EXTRA_KEYS }, member, {
					get: getter.get,
					enumerable: true,
				}),
			);
			await expectViolation(oracle, new RegExp(`no own data property ${member}`));
			expect(getter.calls()).toBe(0);
		}
	});

	test("an oversized root with an accessor member is a violation in the capture itself", () => {
		const identity = { id: "r1", type: "document" };
		for (const member of ["ancestors", "attributes"]) {
			const resource = Object.defineProperty(
				{ ref: { ...identity }, ancestors: [], attributes: {}, ...EXTRA_KEYS },
				member,
				{ get: () => [], enumerable: true },
			);
			expect(() => captureResource(resource, identity)).toThrow(
				new RegExp(`no own data property ${member}`),
			);
		}
	});

	test("an oversized root with a present own undefined member is RESOURCE_INVALID", async () => {
		for (const member of ["ancestors", "attributes"])
			await expectInvalid(
				withD4((resource) => ({ ...resource, ...EXTRA_KEYS, [member]: undefined })),
			);
	});

	test("an oversized root with data members is RESOURCE_INVALID", async () => {
		await expectInvalid(withD4((resource) => ({ ...resource, ...EXTRA_KEYS })));
	});
});

describe("finding 2: a DOMException is a record on every runtime (amendment 26)", () => {
	test("a DOMException is a record, a native error is not, and no own getter runs", () => {
		let calls = 0;
		const exception = Object.defineProperty(new DOMException("x", "AbortError"), "name", {
			get() {
				calls += 1;
				return "AbortError";
			},
		});
		expect(isRecord(exception)).toBe(true);
		expect(isRecord(new DOMException("y"))).toBe(true);
		expect(calls).toBe(0);
		expect(isRecord(new Error("z"))).toBe(false);
		expect(isRecord(new TypeError("z"))).toBe(false);
		// The DOMException prototype does not give a native error the DOMException brand.
		expect(isRecord(Object.setPrototypeOf(new Error("z"), DOMException.prototype))).toBe(false);
	});

	test("a DOMException authority envelope is accepted", async () => {
		const authority = Object.assign(new DOMException("authority"), {
			policy: DOCUMENT_POLICY,
			binding: DOCUMENT_BINDING,
			permission: "document:read",
		});
		const oracle: QueryOracle = { ...base, authority: async () => authority as never };
		expect(await compare({ oracle })).toEqual(PASSED);
	});

	test("where the runtime counts a DOMException as a native error, it is still a record (separate process)", () => {
		for (const file of ["dom-exception-native.isolated.ts", "dom-exception-absent.isolated.ts"]) {
			const result = spawnSync(process.execPath, ["test", `./tests/isolated/${file}`], {
				cwd: join(import.meta.dir, ".."),
				encoding: "utf8",
			});
			const output = `${result.stdout}${result.stderr}`;
			expect(output).toContain("0 fail");
			expect(result.status).toBe(0);
		}
	});
});

describe("finding 3: expectedRefusals is a record (amendment 25)", () => {
	test("a typed array, Date or Map is a configuration error", async () => {
		const refusing = throwing(coded("BUDGET_EXCEEDED"));
		for (const value of [
			new Uint8Array(0),
			new Date(0),
			new Map([["page", "BUDGET_EXCEEDED"]]),
			new Set(["page"]),
		]) {
			await expect(compare({ expectedRefusals: value as never })).rejects.toThrow(
				/expectedRefusals must be an object/,
			);
			await expect(
				compare({ candidate: refusing, expectedRefusals: value as never }),
			).rejects.toThrow(/expectedRefusals must be an object/);
		}
	});

	test("a non-enumerable own entry is still a declared refusal", async () => {
		const candidate: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
		};
		const expectedRefusals = Object.defineProperty({}, "page", {
			value: "BUDGET_EXCEEDED",
			enumerable: false,
		});
		expect(await compare({ candidate, expectedRefusals })).toEqual(PASSED);
	});
});

describe("finding 6: array index keys are exact (amendment 28)", () => {
	const NOT_INDICES = ["00", "0.5", "-1", "4294967295"];
	const withList = (list: unknown[]) =>
		withD4((resource) => ({
			...resource,
			attributes: { ...(resource.attributes as object), list },
		}));

	test("a data value under a non-index key of a nested array is RESOURCE_INVALID", async () => {
		for (const key of NOT_INDICES) {
			const list = Object.defineProperty([1], key, { value: 1, enumerable: true });
			expect(list.length).toBe(1);
			await expectInvalid(withList(list));
		}
	});

	test("an accessor under a non-index key of a nested array rejects the run", async () => {
		for (const key of NOT_INDICES) {
			const getter = counter();
			const list = Object.defineProperty([1], key, { get: getter.get, enumerable: true });
			expect(list.length).toBe(1);
			await expectViolation(
				withList(list),
				new RegExp(`no own data property ${key.replace(".", "\\.")}`),
			);
			expect(getter.calls()).toBe(0);
		}
	});
});
