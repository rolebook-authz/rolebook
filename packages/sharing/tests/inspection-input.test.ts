import { describe, expect, test } from "bun:test";
import {
	MAX_INSPECTION_INPUT_BYTES,
	MAX_INSPECTION_INPUT_DEPTH,
	MAX_INSPECTION_INPUT_NODES,
} from "../src/inspection-capture.js";
import { owner, project, setupInspection, viewer } from "./inspection-fixture.js";

const invalid = { ok: false, code: "INVALID_REQUEST" } as const;

function throwingProxy(trap: keyof ProxyHandler<object>) {
	return new Proxy(
		{ resource: project, action: "read" },
		{
			[trap]() {
				throw new Error("trap");
			},
		},
	);
}

describe("TenantSharing.explain: descriptor-safe input capture", () => {
	const cases: readonly [string, unknown][] = [
		["undefined", undefined],
		["null", null],
		["a string", "project-a"],
		["an array", [project, "read"]],
		[
			"a class instance",
			new (class Request {
				resource = project;
				action = "read";
			})(),
		],
		["a missing resource", { action: "read" }],
		["a missing action", { resource: project }],
		["a numeric action", { resource: project, action: 1 }],
		["an unknown key", { resource: project, action: "read", extra: true }],
		["caller context", { resource: project, action: "read", context: { tenantId: "x" } }],
		["caller assignments", { resource: project, action: "read", assignments: [] }],
		["caller groups", { resource: project, action: "read", groups: [] }],
		["a caller timestamp", { resource: project, action: "read", timestamp: "now" }],
		["a caller revision", { resource: project, action: "read", revision: "1" }],
		["a caller policy selection", { resource: project, action: "read", policy: "v2" }],
		["a symbol key", { resource: project, action: "read", [Symbol("x")]: 1 }],
		[
			"a non-enumerable key",
			Object.defineProperty({ resource: project }, "action", { value: "read", enumerable: false }),
		],
		[
			"an accessor",
			Object.defineProperty({ resource: project }, "action", {
				get: () => "read",
				enumerable: true,
			}),
		],
		["a resource with an extra key", { resource: { ...project, owner: "x" }, action: "read" }],
		["a resource missing its id", { resource: { type: "project" }, action: "read" }],
		[
			"an over-long resource id",
			{ resource: { type: "project", id: "x".repeat(129) }, action: "read" },
		],
		["an unknown resource type", { resource: { type: "folder", id: "f" }, action: "read" }],
		["an unknown action", { resource: project, action: "delete" }],
		["an inherited action name", { resource: project, action: "toString" }],
		["a permission instead of an action", { resource: project, action: "project:read" }],
		["a malformed subject", { resource: project, action: "read", subject: { type: "user" } }],
		["a string subject", { resource: project, action: "read", subject: "viewer" }],
		["an explicit undefined subject", { resource: project, action: "read", subject: undefined }],
		["an explicit undefined field", { resource: project, action: "read", field: undefined }],
		["an empty field", { resource: project, action: "read", field: "" }],
		["a wildcard field", { resource: project, action: "read", field: "body.*" }],
		["a double-dot field", { resource: project, action: "read", field: "body..text" }],
		["a prototype field", { resource: project, action: "read", field: "body.__proto__" }],
		// Core's own concrete-field grammar refuses these segments too.
		["a prototype segment", { resource: project, action: "read", field: "prototype" }],
		["a middle prototype segment", { resource: project, action: "read", field: "a.prototype.b" }],
		["a constructor segment", { resource: project, action: "read", field: "constructor" }],
		[
			"a middle constructor segment",
			{ resource: project, action: "read", field: "a.constructor.b" },
		],
		["a field over 512 characters", { resource: project, action: "read", field: "a".repeat(513) }],
		[
			"a field over 16 segments",
			{ resource: project, action: "read", field: Array(17).fill("a").join(".") },
		],
		["a numeric field", { resource: project, action: "read", field: 3 }],
		[
			"nesting deeper than the limit",
			{
				resource: project,
				action: "read",
				subject: { type: "user", id: { deeper: { still: "x" } } },
			},
		],
		[
			"more values than the limit",
			{
				resource: project,
				action: "read",
				subject: Object.fromEntries(
					Array.from({ length: MAX_INSPECTION_INPUT_NODES }, (_, index) => [`k${index}`, "v"]),
				),
			},
		],
		[
			"a serialized size over 8 KiB",
			{
				resource: project,
				action: "read",
				subject: { type: "user", id: "x".repeat(MAX_INSPECTION_INPUT_BYTES) },
			},
		],
		[
			"strings that together exceed 8 KiB",
			{
				resource: project,
				action: "read",
				field: "a".repeat(500),
				subject: { type: "u".repeat(4_000), id: "i".repeat(4_000) },
			},
		],
		["a throwing ownKeys trap", throwingProxy("ownKeys")],
		["a throwing descriptor trap", throwingProxy("getOwnPropertyDescriptor")],
		["a throwing prototype trap", throwingProxy("getPrototypeOf")],
	];

	for (const [name, input] of cases) {
		test(`refuses ${name} as INVALID_REQUEST before any hook`, async () => {
			const lab = setupInspection();
			const result = await lab.explainAs(owner, input);
			expect(result).toEqual(invalid);
			expect(Object.isFrozen(result)).toBe(true);
			expect(lab.limits).toEqual([]);
			expect(lab.resolved).toEqual([]);
		});
	}

	test("the limits are the specified ones", () => {
		expect(MAX_INSPECTION_INPUT_BYTES).toBe(8 * 1024);
		expect(MAX_INSPECTION_INPUT_NODES).toBe(32);
		expect(MAX_INSPECTION_INPUT_DEPTH).toBe(4);
	});

	test("accepts a null-prototype request and the longest valid field", async () => {
		const lab = setupInspection();
		const input = Object.assign(Object.create(null), {
			resource: Object.assign(Object.create(null), project),
			action: "read",
			subject: { ...viewer },
			field: Array(16).fill("a").join("."),
		});
		const result = await lab.explainAs(owner, input);
		expect(result.ok).toBe(true);
	});

	test("a disabled instance answers before validating", async () => {
		const lab = setupInspection({ inspection: false });
		expect(await lab.explainAs(owner, "garbage")).toEqual({
			ok: false,
			code: "INSPECTION_DISABLED",
		});
	});
});
