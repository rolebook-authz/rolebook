import { expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	type PolicyCondition,
	trustedResource,
} from "@rolebook/core";
import { isValidResult, parseStrictJson } from "@rolebook/http";
import { createSharingClient, SharingHttpError } from "../src/index.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The deep-case recipe of the shared wire fixture, also built by the Python SDK tests. */
const WIRE = (await Bun.file(
	new URL("../../http/tests/fixtures/explain-wire.json", import.meta.url),
).json()) as {
	readonly explained: Readonly<Record<string, Json>>;
	readonly deepCases: {
		readonly sample: string;
		readonly treePath: readonly (string | number)[];
		readonly leaf: Json;
		readonly logicalWrapper: { readonly [key: string]: Json };
		readonly coreMaximumLevels: number;
		readonly coreMaximumJsonDepth: number;
		readonly hostileLevels: number;
		readonly parserLevels: number;
	};
};
const DEEP = WIRE.deepCases;
const READ = { resource: { type: "project", id: "project_1" }, action: "read" } as const;

function nestedTree(levels: number): Json {
	let node = structuredClone(DEEP.leaf);
	for (let index = 0; index < levels; index += 1)
		node = { ...structuredClone(DEEP.logicalWrapper), children: [node] };
	return node;
}

function explainedWithTree(levels: number): Json {
	const value = structuredClone(WIRE.explained[DEEP.sample]) as Json;
	let target = value as Record<string | number, Json>;
	for (const key of DEEP.treePath.slice(0, -1))
		target = target[key] as Record<string | number, Json>;
	target[DEEP.treePath[DEEP.treePath.length - 1] as string | number] = nestedTree(levels);
	return value;
}

function jsonDepth(value: Json): number {
	if (value === null || typeof value !== "object") return 0;
	const children = Array.isArray(value) ? value : Object.values(value);
	return 1 + Math.max(0, ...children.map((child) => jsonDepth(child)));
}

function answering(status: number, text: string) {
	return createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: () => Promise.resolve(new Response(text, { status })),
	});
}

async function outcome(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		(value) => ({ resolved: value }),
		(error: unknown) => error,
	);
}

test("a hostile 200-level explanation tree is UNEXPECTED_RESPONSE", async () => {
	const text = JSON.stringify(explainedWithTree(DEEP.hostileLevels));
	expect(text.length).toBeGreaterThan(20_000);
	expect(text.length).toBeLessThan(40_000);
	// parseStrictJson is where the bound is enforced: nesting deeper than 64 is refused.
	expect(parseStrictJson(text).ok).toBe(false);
	const result = await outcome(answering(200, text).explain(READ));
	expect(result).toBeInstanceOf(SharingHttpError);
	expect(result).toMatchObject({ status: 200, code: "UNEXPECTED_RESPONSE" });
	for (const status of [400, 404, 429, 503]) {
		const failed = await outcome(
			answering(status, JSON.stringify({ error: nestedTree(DEEP.hostileLevels) })).explain(READ),
		);
		expect(failed).toMatchObject({ status, code: "UNEXPECTED_RESPONSE" });
	}
});

test("parser-level nesting fails cleanly at any status", async () => {
	const levels = DEEP.parserLevels;
	const arrays = "[".repeat(levels) + "]".repeat(levels);
	for (const status of [200, 404]) {
		const result = await outcome(answering(status, arrays).explain(READ));
		expect(result).toBeInstanceOf(SharingHttpError);
		expect(result).toMatchObject({ status, code: "UNEXPECTED_RESPONSE" });
	}
	const objects = `${'{"a":'.repeat(levels)}1${"}".repeat(levels)}`;
	expect(await outcome(answering(200, objects).authorize(READ))).toMatchObject({
		status: 200,
		code: "UNEXPECTED_RESPONSE",
	});
});

test("the bound is exactly 64 levels for every operation", async () => {
	for (const [depth, withinBound] of [
		[64, true],
		[65, false],
	] as const) {
		const nested = "[".repeat(depth - 1) + "]".repeat(depth - 1);
		const text = `{"allowed":true,"code":"ALLOWED","x":${nested}}`;
		expect(jsonDepth(JSON.parse(text) as Json)).toBe(depth);
		expect(parseStrictJson(text).ok).toBe(withinBound);
		// Within the bound the schema still refuses the extra key: never an allow.
		expect(await outcome(answering(200, text).authorize(READ))).toMatchObject({
			status: 200,
			code: "UNEXPECTED_RESPONSE",
		});
	}
});

test("Core's deepest condition tree is accepted", async () => {
	// Core accepts conditions nested 16 levels below the root (MAX.depth in src/internal/input.ts)
	// and refuses one level more.
	const condition = (levels: number): PolicyCondition => {
		let node: PolicyCondition = { fact: "resource.status", operator: "equals", value: "open" };
		for (let index = 0; index < levels; index += 1) node = { not: node };
		return node;
	};
	const policyWith = (levels: number) =>
		definePolicy({
			resources: { project: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:read", where: condition(levels) }],
				},
			},
		});
	expect(() => policyWith(DEEP.coreMaximumLevels + 1)).toThrow();
	const subject = { type: "user", id: "u" };
	const explanation = createAuthorizer(policyWith(DEEP.coreMaximumLevels))
		.bind({
			subject,
			assignments: [
				{
					subject,
					role: "reader",
					scope: { resource: { type: "project", id: "p" }, appliesTo: "self" },
				},
			],
		})
		.explain(
			{
				permission: "project:read",
				resource: trustedResource({ type: "project", id: "p" }, [], {}),
			},
			{ detail: "conditions" },
		);
	const details = explanation.trace[0]?.details;
	if (details?.condition.status !== "evaluated") throw new Error("expected an evaluated condition");
	// Core's own tree has the depth the recipe builds.
	expect(jsonDepth(details.condition.tree as unknown as Json)).toBe(
		jsonDepth(nestedTree(DEEP.coreMaximumLevels)),
	);
	const value = explainedWithTree(DEEP.coreMaximumLevels);
	expect(jsonDepth(value)).toBe(DEEP.coreMaximumJsonDepth);
	expect(isValidResult("sharing.explain", value)).toBe(true);
	const accepted: unknown = await answering(200, JSON.stringify(value)).explain(READ);
	expect(accepted).toEqual(value);
});
