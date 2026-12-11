import { afterEach, describe, expect, test } from "bun:test";
import type { HttpInspectionResult } from "@rolebook/client";
import { AccessExplainer, type AccessExplainTransport } from "../src/admin.js";
import {
	alertText,
	button,
	buttons,
	cleanup,
	click,
	deferred,
	render,
	rerender,
	unmount,
} from "./admin-helpers.js";

afterEach(cleanup);

const leaf = {
	kind: "leaf",
	path: "where.all[0]",
	operator: "equals",
	fact: "resource.status",
	operandFact: "subject.status",
	operandEvaluated: true,
	result: true,
	reasonCode: "SATISFIED",
};

function explained(
	overrides: Record<string, unknown> = {},
	decision: Record<string, unknown> = {},
) {
	return {
		ok: true,
		code: "EXPLAINED",
		explanation: {
			schema: "rolebook-inspection",
			version: 1,
			inspectionId: "0123456789abcdef0123456789abcdef",
			mode: "current-state",
			evaluatedAt: Date.UTC(2030, 0, 1),
			resource: { type: "project", id: "p1" },
			target: { type: "user", id: "dana" },
			action: "read",
			field: "title",
			sharingRevision: "7",
			policyVersion: "v3",
			policyDigest: "a".repeat(64),
			redactionVersion: 1,
			capture: { consistency: "captured-inputs" },
			decision: {
				allowed: true,
				code: "ALLOWED",
				permission: "project:read",
				matched: {
					effect: "allow",
					role: "viewer",
					permission: "project:read",
					via: { type: "team", id: "eng" },
				},
				trace: [
					{
						outcome: "matched",
						effect: "allow",
						role: "viewer",
						permission: "project:read",
						via: { type: "team", id: "eng" },
						details: {
							ruleId: "r1",
							reasonCode: "MATCHED",
							condition: {
								status: "evaluated",
								result: true,
								tree: {
									kind: "logical",
									path: "where",
									operator: "all",
									result: true,
									children: [leaf, { ...leaf, path: "where.all[1]", operandFact: undefined }],
									skippedChildren: 2,
									childrenTruncated: true,
								},
								truncated: true,
							},
						},
					},
					{
						outcome: "not_matched",
						effect: "deny",
						role: "guest",
						permission: "project:write",
						details: {
							ruleId: "r2",
							reasonCode: "PERMISSION_MISMATCH",
							condition: { status: "not_evaluated", reasonCode: "PERMISSION_MISMATCH" },
						},
					},
					{
						outcome: "not_matched",
						effect: "allow",
						role: "editor",
						permission: "project:read",
						details: {
							ruleId: "r3",
							reasonCode: "CONDITION_FALSE",
							condition: { status: "absent" },
						},
					},
					{
						outcome: "not_matched",
						effect: "allow",
						role: "editor",
						permission: "project:read",
						details: {
							ruleId: "r4",
							reasonCode: "CONDITION_UNKNOWN_ALLOW",
							condition: {
								status: "evaluated",
								result: "unknown",
								tree: {
									kind: "logical",
									path: "w",
									operator: "any",
									result: "unknown",
									children: [],
									skippedChildren: 0,
									childrenTruncated: true,
								},
								truncated: true,
							},
						},
					},
					{
						outcome: "not_matched",
						effect: "allow",
						role: "editor",
						permission: "project:read",
						details: {
							ruleId: "r5",
							reasonCode: "CONDITION_FALSE",
							condition: { status: "evaluated", result: false, truncated: false },
						},
					},
				],
				traceTruncated: true,
				conditionTraceTruncated: true,
				...decision,
			},
			...overrides,
		},
	};
}

const request = { resource: { type: "project", id: "p1" }, action: "read" };

function transport(answers: unknown[]): AccessExplainTransport & { readonly calls: unknown[] } {
	const calls: unknown[] = [];
	return {
		calls,
		explain: async (input) => {
			calls.push(input);
			const answer = answers.length > 1 ? answers.shift() : answers[0];
			if (answer instanceof Error) throw answer;
			return answer as HttpInspectionResult;
		},
	};
}

describe("AccessExplainer", () => {
	test("renders outcome, deciding rule, provenance, every rule and its condition tree", async () => {
		const explain = transport([explained()]);
		const view = await render(
			<AccessExplainer
				transport={explain}
				request={{ ...request, subject: { type: "user", id: "dana" }, field: "title" }}
			/>,
		);
		expect(explain.calls).toEqual([
			{ ...request, subject: { type: "user", id: "dana" }, field: "title" },
		]);
		const section = view.querySelector("section") as HTMLElement;
		expect(section.getAttribute("aria-labelledby")).toBeTruthy();
		expect(section.getAttribute("aria-busy")).toBe("false");
		expect(view.querySelector("[data-allowed]")?.textContent).toBe("Allowed");
		const text = view.textContent ?? "";
		expect(text).toContain("ALLOWED");
		expect(text).toContain("Matched: allow project:read from role viewer (through group team:eng)");
		expect(text).toContain("project:p1");
		expect(text).toContain("user:dana");
		expect(text).toContain("title");
		expect(text).toContain("v3");
		expect(text).toContain("a".repeat(64));
		expect(view.querySelector("time")?.getAttribute("dateTime")).toBe("2030-01-01T00:00:00.000Z");
		const rules = [...view.querySelectorAll("[data-rolebook-explain-trace] > li")];
		expect(rules).toHaveLength(5);
		expect(rules[0]?.getAttribute("data-outcome")).toBe("matched");
		expect(rules[0]?.textContent).toContain("Rule r1, MATCHED");
		expect(rules[0]?.textContent).toContain(
			"where.all[0]: resource.status equals subject.status → true (SATISFIED)",
		);
		expect(rules[0]?.textContent).toContain("where.all[1]: resource.status equals → true");
		expect(rules[0]?.textContent).toContain("Conditions skipped after the result was known: 2.");
		expect(rules[0]?.textContent).toContain("The condition trace was shortened.");
		expect(rules[1]?.textContent).toContain(
			"Not matched: deny project:write from role guest (assigned directly)",
		);
		expect(rules[1]?.textContent).toContain("Condition not evaluated (PERMISSION_MISMATCH).");
		expect(rules[2]?.textContent).toContain("No condition.");
		expect(rules[3]?.textContent).toContain("Condition result: unknown.");
		expect(rules[3]?.textContent).toContain("The condition trace was shortened.");
		expect(rules[3]?.textContent).not.toContain("Conditions skipped");
		expect(rules[3]?.textContent).not.toContain("0 more children");
		expect(rules[4]?.textContent).toContain("Condition result: false.");
		expect(text).toContain("More rules were evaluated than are shown.");
		expect(text).toContain("Some condition traces were shortened.");
	});

	test("a denial without a deciding rule, and an explicit deny", async () => {
		const denied = await render(
			<AccessExplainer
				transport={transport([
					explained(
						{ field: undefined, policyVersion: undefined },
						{
							allowed: false,
							code: "NOT_GRANTED",
							matched: undefined,
							trace: [],
							traceTruncated: false,
							conditionTraceTruncated: false,
						},
					),
				])}
				request={request}
			/>,
		);
		expect(denied.querySelector("[data-allowed]")?.textContent).toBe("Not allowed");
		expect(denied.textContent).toContain("No rule decided this request.");
		expect(denied.textContent).not.toContain("Policy version");
		expect(denied.textContent).not.toContain("More rules");

		const deny = await render(
			<AccessExplainer
				transport={transport([
					explained(
						{},
						{
							allowed: false,
							code: "EXPLICIT_DENY",
							matched: { effect: "deny", role: "blocked", permission: "project:read" },
						},
					),
				])}
				request={request}
			/>,
		);
		expect(deny.textContent).toContain(
			"Matched: deny project:read from role blocked (assigned directly)",
		);
	});

	test("each fixed failure has its own message; server text is never shown", async () => {
		for (const [code, text] of [
			["INVALID_REQUEST", "not valid"],
			[
				"NOT_FOUND_OR_DENIED",
				"Inspection may be disabled, the resource or subject may be unavailable, or you may lack permission to inspect the resource.",
			],
			["RATE_LIMITED", "Too many"],
			["INSPECTION_UNAVAILABLE", "Explanations are unavailable"],
		] as const) {
			const view = await render(
				<AccessExplainer
					transport={transport([{ ok: false, code, message: "secret" }])}
					request={request}
				/>,
			);
			expect(alertText(view)).toContain(text);
			expect(view.textContent).not.toContain("secret");
			expect(view.querySelector("[data-allowed]")).toBeNull();
		}
	});

	test("thrown, inconsistent and hostile answers render an explicit failure, never a trace", async () => {
		const deep: Record<string, unknown> = { ...leaf };
		let node: Record<string, unknown> = deep;
		for (let index = 0; index < 70; index += 1) {
			node = {
				kind: "logical",
				path: `n${index}`,
				operator: "not",
				result: true,
				children: [node],
				skippedChildren: 0,
				childrenTruncated: false,
			};
		}
		const withTree = (tree: unknown) =>
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "viewer",
							permission: "project:read",
							details: {
								ruleId: "r",
								reasonCode: "MATCHED",
								condition: { status: "evaluated", result: true, tree, truncated: false },
							},
						},
					],
				},
			);
		const getter = { ok: true, code: "EXPLAINED" };
		Object.defineProperty(getter, "explanation", {
			get: () => explained().explanation,
			enumerable: true,
		});
		const hostile: unknown[] = [
			new Error("down"),
			null,
			getter,
			{ ok: false, code: "TARGET_UNAVAILABLE" },
			{ ok: true, code: "ALLOWED" },
			{ ok: true, code: "EXPLAINED", explanation: null },
			explained({ schema: "other" }),
			explained({ version: 2 }),
			explained({ mode: "historical" }),
			explained({ redactionVersion: 2 }),
			explained({ inspectionId: "" }),
			explained({ resource: { type: "project" } }),
			explained({ evaluatedAt: "now" }),
			explained({ evaluatedAt: 1e300 }),
			explained({ field: 5 }),
			explained({ policyVersion: "" }),
			explained({}, { allowed: "yes" }),
			explained({}, { code: "MAYBE" }),
			explained({}, { allowed: false }),
			explained({}, { matched: undefined }),
			explained({}, { matched: { effect: "deny", role: "x", permission: "y" } }),
			explained({}, { allowed: false, code: "EXPLICIT_DENY" }),
			explained({}, { allowed: false, code: "NOT_GRANTED" }),
			explained({}, { matched: { effect: "allow", role: "", permission: "y" } }),
			explained({}, { matched: { effect: "allow", role: "x", permission: "y", via: { id: "z" } } }),
			explained({}, { traceTruncated: "no" }),
			explained({}, { trace: [{ outcome: "maybe" }] }),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							via: 3,
							details: { ruleId: "r", reasonCode: "MATCHED", condition: { status: "absent" } },
						},
					],
				},
			),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							details: { ruleId: "r", reasonCode: "WHY", condition: { status: "absent" } },
						},
					],
				},
			),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							details: { ruleId: "r", reasonCode: "MATCHED", condition: { status: "skipped" } },
						},
					],
				},
			),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							details: {
								ruleId: "r",
								reasonCode: "MATCHED",
								condition: { status: "not_evaluated", reasonCode: "X" },
							},
						},
					],
				},
			),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							details: {
								ruleId: "r",
								reasonCode: "MATCHED",
								condition: { status: "evaluated", result: 1, truncated: false },
							},
						},
					],
				},
			),
			explained(
				{},
				{
					trace: [
						{
							outcome: "matched",
							effect: "allow",
							role: "r",
							permission: "p",
							details: {
								ruleId: "r",
								reasonCode: "MATCHED",
								condition: { status: "evaluated", result: true },
							},
						},
					],
				},
			),
			withTree(node),
			withTree({ ...leaf, reasonCode: "WHY" }),
			withTree({ ...leaf, operandFact: 4 }),
			withTree({ ...leaf, operandEvaluated: "yes" }),
			withTree({ ...leaf, path: "" }),
			withTree({ ...leaf, result: "maybe" }),
			withTree({
				kind: "logical",
				path: "p",
				operator: "xor",
				result: true,
				children: [],
				skippedChildren: 0,
				childrenTruncated: false,
			}),
			withTree({
				kind: "logical",
				path: "p",
				operator: "all",
				result: true,
				children: [null],
				skippedChildren: 0,
				childrenTruncated: false,
			}),
			withTree({
				kind: "logical",
				path: "p",
				operator: "all",
				result: true,
				children: [],
				skippedChildren: -1,
				childrenTruncated: false,
			}),
			withTree({
				kind: "logical",
				path: "p",
				operator: "all",
				result: true,
				children: [],
				skippedChildren: 0,
			}),
			withTree({ kind: "other", path: "p", result: true }),
			withTree("tree"),
		];
		for (const answer of hostile) {
			const view = await render(
				<AccessExplainer transport={transport([answer])} request={request} />,
			);
			expect(view.querySelector("[data-allowed]")).toBeNull();
			expect(view.querySelector("[data-rolebook-explain-trace]")).toBeNull();
			expect(alertText(view).length).toBeGreaterThan(0);
			expect(buttons(view, "Try again")).toHaveLength(1);
		}
		// A well-formed tree at the depth bound is still read.
		let bounded: Record<string, unknown> = { ...leaf };
		for (let index = 0; index < 64; index += 1) {
			bounded = {
				kind: "logical",
				path: `n${index}`,
				operator: "not",
				result: true,
				children: [bounded],
				skippedChildren: 0,
				childrenTruncated: false,
			};
		}
		const ok = await render(
			<AccessExplainer transport={transport([withTree(bounded)])} request={request} />,
		);
		expect(ok.querySelector("[data-allowed]")).not.toBeNull();
	});

	test("loading is busy; retry reads again; a new request reads again; late answers are dropped", async () => {
		const first = deferred<unknown>();
		const answers: Promise<unknown>[] = [first.promise, Promise.resolve(explained())];
		const explain: AccessExplainTransport = { explain: () => answers.shift() as never };
		const view = await render(<AccessExplainer transport={explain} request={request} />);
		expect(view.querySelector("section")?.getAttribute("aria-busy")).toBe("true");
		expect(view.querySelector("output")?.textContent).toBe("Loading…");
		first.reject(new Error("x"));
		await click(view);
		expect(alertText(view)).toContain("unavailable right now");
		await click(button(view, "Try again"));
		expect(view.querySelector("[data-allowed]")).not.toBeNull();

		const old = deferred<unknown>();
		const sequence: Promise<unknown>[] = [
			old.promise,
			Promise.resolve({ ok: false, code: "RATE_LIMITED" }),
		];
		const calls: unknown[] = [];
		const changing: AccessExplainTransport = {
			explain: (input) => {
				calls.push(input);
				return sequence.shift() as never;
			},
		};
		const page = await render(<AccessExplainer transport={changing} request={request} />);
		await rerender(
			<AccessExplainer transport={changing} request={{ ...request, action: "write" }} />,
		);
		old.resolve(explained());
		await click(page);
		expect(calls).toEqual([request, { ...request, action: "write" }]);
		expect(alertText(page)).toContain("Too many");
		expect(page.querySelector("[data-allowed]")).toBeNull();

		const late = deferred<unknown>();
		await render(
			<AccessExplainer transport={{ explain: () => late.promise as never }} request={request} />,
		);
		await unmount();
		late.reject(new Error("late"));
		await late.promise.catch(() => undefined);
	});
});
