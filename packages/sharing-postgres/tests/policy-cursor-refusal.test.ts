/** A cursor or limit the store refuses costs no transaction and no query. */
import { expect, test } from "bun:test";
import { createPostgresPolicyStore, type ParameterizedSqlExecutor } from "../src/index.js";

let calls = 0;
const reached = async (): Promise<never> => {
	calls += 1;
	throw new Error("the database was reached");
};
const executor: ParameterizedSqlExecutor = { query: reached, transaction: reached };
const store = createPostgresPolicyStore({ executor });

const seal = (kind: string, payload: unknown) =>
	Buffer.from(JSON.stringify({ v: 1, kind, payload })).toString("base64url");
const digest = `sha256:${"a".repeat(64)}`;
const at = "2026-01-01T00:00:00.000Z";

/** NUL, which PostgreSQL refuses in any text parameter. */
const nul = "a\u0000";

for (const [name, kind, issued, ...unissued] of [
	["listVersions", "version", { createdAt: at, digest }, { createdAt: "2026", digest }],
	["listActivations", "activation", { generation: "1" }, { generation: "soon" }],
	[
		"listAudit",
		"audit",
		{ occurredAt: at, id: "a" },
		{ occurredAt: "2026", id: "a" },
		{ occurredAt: at, id: nul },
	],
	["listTenantsWithCustomRoles", "tenant", { tenantId: "a" }, { tenantId: "" }, { tenantId: nul }],
] as const)
	test(`${name} refuses before it reaches the database`, async () => {
		calls = 0;
		for (const cursor of ["%%%", null as never, ...unissued.map((payload) => seal(kind, payload))])
			await expect(store[name]({ limit: 1, cursor })).rejects.toMatchObject({
				name: "PolicyAdministrationError",
				code: "INVALID_CURSOR",
			});
		await expect(store[name]({ limit: 0 })).rejects.toMatchObject({ code: "INVALID_LIMIT" });
		expect(calls).toBe(0);
		await expect(store[name]({ limit: 1, cursor: seal(kind, issued) })).rejects.toThrow(
			"the database was reached",
		);
		expect(calls).toBe(1);
	});
