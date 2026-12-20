import { expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "../../src/index.js";
import rows from "./int4.json";
const subject = { type: "user", id: "u" };
const ref = { type: "doc", id: "2" };
const permission = "doc:read";
const ops = [
	["lt", "lessThan"],
	["le", "lessThanOrEqual"],
	["gt", "greaterThan"],
	["ge", "greaterThanOrEqual"],
] as const;
for (const row of rows)
	for (const [key, operator] of ops) {
		test([row.value, operator, row.threshold].join(" "), () => {
			const policy = definePolicy({
				resources: { doc: { actions: ["read"] } },
				roles: {
					r: {
						scope: "doc",
						rules: [
							{
								permission,
								effect: "allow",
								where: { fact: "resource.rank", operator, value: row.threshold },
							},
						],
					},
				},
			});
			const auth = createAuthorizer(policy).bind({
				subject,
				assignments: [{ subject, role: "r", scope: { resource: ref, appliesTo: "self" } }],
			});
			for (const rank of [row.value, String(row.value), null]) {
				const result = auth.check({ permission, resource: trustedResource(ref, [], { rank }) });
				expect(result.code).toBe(rank === row.value && row[key] ? "ALLOWED" : "NOT_GRANTED");
			}
		});
	}
test("ordered inclusions and a count-preserving error", () => {
	const keys = rows.map((_, i) => String(i + 1).padStart(3, "0"));
	for (const [key, operator] of ops) {
		const expected = keys.filter((_, i) => rows[i]?.[key]);
		const actual = keys.filter((id, i) => {
			const row = rows[i];
			if (!row) throw Error("missing fixture row");
			const resource = { type: "doc", id };
			const auth = createAuthorizer(
				definePolicy({
					resources: { doc: { actions: ["read"] } },
					roles: {
						r: {
							scope: "doc",
							rules: [
								{
									permission,
									effect: "allow",
									where: { fact: "resource.rank", operator, value: row.threshold },
								},
							],
						},
					},
				}),
			);
			return auth.check({
				permission,
				subject,
				assignments: [{ subject, role: "r", scope: { resource, appliesTo: "self" } }],
				resource: trustedResource(resource, [], { rank: row.value }),
			}).allowed;
		});
		expect(actual).toEqual(expected);
		const wrong = [...actual];
		const excluded = keys.find((id) => !expected.includes(id));
		if (excluded === undefined || wrong.length === 0) throw Error("missing swap control");
		wrong[0] = excluded;
		expect(wrong.length).toBe(expected.length);
		expect(wrong).not.toEqual(expected);
	}
});
