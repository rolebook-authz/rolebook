/** "Make your first change" in the README, with the rule before and after it. */
import { expect, test } from "bun:test";
import {
	createGuardrails,
	type GuardrailCondition,
	type GuardrailPolicy,
} from "@rolebook/guardrails";
import { scriptedModel } from "../src/model.ts";
import { guardrails } from "../src/policy.ts";
import { maya } from "../src/server.ts";
import { ask, rename, start } from "./support.ts";

const renames: GuardrailCondition = {
	field: "permission",
	operator: "isAnyOf",
	values: ["document:rename"],
};
const published: GuardrailCondition = {
	field: "resource.attributes.status",
	operator: "isAnyOf",
	values: ["published"],
};
const reviewing = (when: readonly GuardrailCondition[]) =>
	createGuardrails({
		...guardrails.set,
		policies: guardrails.set.policies.map((policy): GuardrailPolicy => ({ ...policy, when })),
	});
const draft = scriptedModel("rename-3", { id: "budget", title: "Budget 2027" });
const atlas = scriptedModel("rename-1", rename);

test("at first, a draft waits for Ari too", async () => {
	const { agent, server } = start(reviewing([renames]));
	expect((await agent.run(draft, ask)).waiting).toHaveLength(1);
	expect(server.count.writes).toBe(0);
});

test("after the change, a draft is renamed at once and a published document still waits", async () => {
	const { agent, server } = start(reviewing([renames, published]));
	const saved = await agent.run(draft, ask);
	expect(saved.waiting).toEqual([]);
	expect(server.title("studio", "budget")).toBe("Budget 2027");

	expect((await agent.run(atlas, ask)).waiting).toHaveLength(1);
	expect(server.title("studio", "atlas")).toBe("Atlas");
});

test("after the change, a draft still needs Maya's role", async () => {
	const { agent, server } = start(reviewing([renames, published]));
	server.revoke(maya, "budget");
	expect((await agent.run(draft, ask)).text).toBe("This tool call is not allowed.");
	expect(server.count).toEqual({ toolRuns: 0, writes: 0 });
});
