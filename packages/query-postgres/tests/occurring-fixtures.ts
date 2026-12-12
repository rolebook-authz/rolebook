import { expect } from "bun:test";
import {
	createAuthorizer,
	type BindInput,
	type PolicyCondition,
	type RolebookPolicy,
	type TrustedResource,
} from "@rolebook/core";
import { compareAuthorizedList } from "@rolebook/query-testkit";
import { classify } from "../src/axes.js";
import { registerQuerySource } from "../src/index.js";
import type { registerDatabase, Snapshot } from "../src/lease.js";
import { observations } from "../src/observations.js";
import { occurring } from "../src/occurring.js";
import { captureRequest, type PageQuery } from "../src/request.js";
import { root } from "../src/scan.js";
import { quote } from "../src/sql.js";
import type { Scalar } from "../src/types.js";
import { context } from "./lease-fixtures.js";

export type Run = Awaited<ReturnType<typeof registerDatabase>>;
export function discover(run: Run, input: PageQuery = { context, size: 1 }) {
	const { request } = captureRequest(run.source, run.major, input, true);
	return run(input.context, (s) => occurring(s, request));
}
export function parentAuthority(
	where: PolicyCondition,
	effect: "allow" | "deny" = "allow",
	type = "document",
	parent = "project",
	id = "p",
) {
	const permission = `${type}:read`;
	const policy: RolebookPolicy = {
		resources: { [type]: { actions: ["read"], parent }, [parent]: { actions: ["read"] } },
		roles: {
			reader: {
				scope: parent,
				rules: [
					...(effect === "deny" ? [{ effect: "allow" as const, permission }] : []),
					{ permission, effect, where },
				],
			},
		},
	};
	const subject = {
		type: "user",
		id: "u",
		attributes: { id: "shadow", nested: { name: "owner" } },
	};
	const binding: BindInput = {
		subject,
		assignments: [
			{
				subject: context.actor,
				role: "reader",
				scope: { resource: { type: parent, id }, appliesTo: "descendants" },
			},
		],
		context: { mixed: ["u", 7, "7", false, null, "u", "owner"], bad: 7, empty: [] },
	};
	return { policy, binding };
}

type Result = Awaited<ReturnType<typeof occurring>>;
// Render the very same SQL dimensions on *every* row, including non-witnesses.
// Compare their wires to JS on the separately loaded point snapshots.
async function members(s: Snapshot, result: Result, points: readonly TrustedResource[]) {
	const { scan, enumTypes } = root(s, []);
	const values: Scalar[] = [s.context.tenant];
	const fields = observations(result.plan, enumTypes, values);
	const key = quote(s.source.key.name);
	const order = s.source.key.codec === "text" ? `${key} COLLATE pg_catalog."C"` : key;
	const { rows } = await s.client.query({
		rowMode: "array",
		text: `SELECT ${key}::text AS wire_id,${fields.map((f) => `(${f})::text`).join(",")} FROM ${scan} WHERE tenant=$1 ORDER BY ${order}`,
		values,
	});
	const sql = new Map(rows.map(([id, ...tuple]) => [id, tuple]));
	expect(sql.size).toBe(points.length);
	const decisions = new Map(result.classes.map((c) => [JSON.stringify(c.tuple), c.decision.code]));
	expect(decisions.size).toBe(result.classes.length);
	const actual = new Map<string, string>();
	for (const point of points) {
		const tuple = classify(result.plan, point);
		expect(sql.get(point.ref.id)).toEqual(tuple);
	}
	// Derive the candidate's membership and order solely from PostgreSQL.
	for (const [key, tuple] of sql) {
		const code = decisions.get(JSON.stringify(tuple));
		if (!code) throw Error("missing class");
		actual.set(key, code);
	}
	return actual;
}

export async function differential(
	run: Run,
	points: readonly TrustedResource[],
	reference: { policy: RolebookPolicy; binding: BindInput },
	testkit: boolean | "both" = false,
) {
	const { request } = captureRequest(run.source, run.major, { context }, false);
	const { result, actual } = await run(context, async (s) => {
		const result = await occurring(s, request);
		return { result, actual: await members(s, result, points) };
	});
	const permission = `${points[0]?.ref.type}:read`;
	const bound = createAuthorizer(reference.policy).bind(reference.binding);
	for (const resource of points)
		expect(actual.get(resource.ref.id)).toBe(bound.check({ permission, resource }).code);
	if (testkit)
		for (const strategy of testkit === "both"
			? (["domain", "occurring"] as const)
			: (["occurring"] as const)) {
			const executor = await registerQuerySource({ ...run.options, strategy });
			const lookup = new Map(points.map((p) => [p.ref.id, p]));
			const report = await compareAuthorizedList({
				size: points.length > 100 ? 97 : 13,
				maxPages: 200,
				oracle: {
					authority: async () => ({ ...reference, permission }),
					keys: async () => points.map((p) => p.ref.id),
					load: async (key) => lookup.get(key) as TrustedResource,
				},
				candidate: {
					page: (size, after) => executor.page({ context, size, ...(after ? { after } : {}) }),
					count: () => executor.count({ context }),
					pageWithTotal: (size, after) =>
						executor.pageWithTotal({ context, size, ...(after ? { after } : {}) }),
				},
			});
			expect(report.findings).toEqual([]);
		}
	return result;
}
