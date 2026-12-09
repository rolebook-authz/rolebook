import { expect, test } from "bun:test";
import {
	matchesSchema,
	openApiDocument,
	SHARING_OPERATIONS,
	WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS,
	WIRE_ERROR_CODES,
	WIRE_HIERARCHY_UNAVAILABLE_REASONS,
} from "../src/index.js";

function refs(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) refs(item, found);
		return found;
	}
	if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			if (key === "$ref" && typeof item === "string") found.push(item);
			else refs(item, found);
		}
	}
	return found;
}

test("the released v1.0.0 access description schemas and their dependencies stay compatible", async () => {
	const frozen = await Bun.file(new URL("./fixtures/describe-v1.0.0.json", import.meta.url)).json();
	const { schemas } = openApiDocument().components as { schemas: Record<string, unknown> };
	for (const [name, schema] of Object.entries(frozen)) expect(schemas[name]).toEqual(schema);
});

test("the document matches openapi.json and its refs resolve", async () => {
	const document = openApiDocument();
	const text = `${JSON.stringify(document, null, "\t")}\n`;
	expect(await Bun.file(new URL("../openapi.json", import.meta.url)).text()).toBe(text);
	const paths = document.paths as Record<string, unknown>;
	for (const operation of SHARING_OPERATIONS) expect(paths[`/v1/${operation}`]).toBeDefined();
	const schemas = (document.components as { schemas: Record<string, unknown> }).schemas;
	for (const pointer of refs(document)) {
		expect(pointer.startsWith("#/components/schemas/")).toBe(true);
		expect(schemas[pointer.slice("#/components/schemas/".length)]).toBeDefined();
	}
	// The error body is exactly one of three shapes: every other code (never a reason),
	// ACCESS_LISTING_UNAVAILABLE or HIERARCHY_UNAVAILABLE, each with its own allowlisted reason.
	// Together they cover every wire code.
	const error = schemas.Error as {
		properties: {
			error: {
				oneOf: readonly {
					required: readonly string[];
					properties: {
						code: { enum?: readonly string[]; const?: string };
						reason?: { enum: readonly string[] };
					};
				}[];
			};
		};
	};
	const [ordinary, unavailable, hierarchy] = error.properties.error.oneOf;
	expect([
		...(ordinary?.properties.code.enum ?? []),
		unavailable?.properties.code.const,
		hierarchy?.properties.code.const,
	]).toEqual([
		...WIRE_ERROR_CODES.filter(
			(code) => code !== "ACCESS_LISTING_UNAVAILABLE" && code !== "HIERARCHY_UNAVAILABLE",
		),
		"ACCESS_LISTING_UNAVAILABLE",
		"HIERARCHY_UNAVAILABLE",
	]);
	expect(ordinary?.properties.reason).toBeUndefined();
	expect(unavailable?.required).toEqual(["code", "message", "reason"]);
	expect(unavailable?.properties.reason?.enum).toEqual(WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS);
	expect(hierarchy?.required).toEqual(["code", "message", "reason"]);
	expect(hierarchy?.properties.reason?.enum).toEqual(WIRE_HIERARCHY_UNAVAILABLE_REASONS);
});

test("the Error schema correlates HIERARCHY_UNAVAILABLE with its own reasons only", () => {
	const ok = (error: unknown) => matchesSchema("Error", { error });
	for (const reason of WIRE_HIERARCHY_UNAVAILABLE_REASONS)
		expect(ok({ code: "HIERARCHY_UNAVAILABLE", message: "x", reason })).toBe(true);
	expect(ok({ code: "HIERARCHY_UNAVAILABLE", message: "x" })).toBe(false);
	expect(ok({ code: "HIERARCHY_UNAVAILABLE", message: "x", reason: "changed" })).toBe(false);
	expect(ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason: "quarantined" })).toBe(
		false,
	);
	expect(ok({ code: "INTERNAL", message: "x", reason: "quarantined" })).toBe(false);
});

test("the Error schema correlates ACCESS_LISTING_UNAVAILABLE with its reason", () => {
	const ok = (error: unknown) => matchesSchema("Error", { error });
	expect(ok({ code: "INTERNAL", message: "x" })).toBe(true);
	expect(ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason: "changed" })).toBe(true);
	for (const reason of WIRE_ACCESS_LISTING_UNAVAILABLE_REASONS)
		expect(ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason })).toBe(true);
	expect(ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x" })).toBe(false);
	expect(ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason: "later" })).toBe(false);
	expect(ok({ code: "INTERNAL", message: "x", reason: "changed" })).toBe(false);
	expect(
		ok({ code: "ACCESS_LISTING_UNAVAILABLE", message: "x", reason: "changed", issues: [] }),
	).toBe(false);
});

test("closure F2: every normal sharing operation declares the hierarchy 503; explain keeps its own model", () => {
	const document = openApiDocument();
	const paths = document.paths as Record<
		string,
		{
			post: {
				responses: Record<
					string,
					{ description: string; content: { "application/json": { schema: unknown } } }
				>;
			};
		}
	>;
	const normal = [
		"sharing.authorize",
		"sharing.permissions",
		"sharing.describeAccess",
		"sharing.listAccessible",
		"sharing.auditHistory",
		"sharing.execute",
		"sharing.executeIfUnchanged",
		"sharing.describeInheritedAccess",
		"sharing.delegated.check",
		"sharing.delegated.issueRoot",
		"sharing.delegated.issueChild",
		"sharing.delegated.narrow",
		"sharing.delegated.revoke",
		"sharing.delegated.listGrants",
		"sharing.delegated.resolveOutcome",
		"sharing.describeAccessDetails",
	];
	expect(SHARING_OPERATIONS.filter((operation) => operation !== "sharing.explain")).toEqual(
		normal as never,
	);
	// The shared Error schema's three shapes (hierarchy branch: required allowlisted reason) are
	// asserted by the first test; here each normal operation's 503 references exactly that schema.
	for (const operation of normal) {
		if (operation.startsWith("sharing.delegated.")) {
			expect(paths[`/v1/${operation}`]?.post.responses["503"]).toBeUndefined();
			continue;
		}
		const response = paths[`/v1/${operation}`]?.post.responses["503"];
		expect({ operation, schema: response?.content["application/json"].schema }).toEqual({
			operation,
			schema: { $ref: "#/components/schemas/Error" },
		});
		expect(response?.description).toContain("HIERARCHY_UNAVAILABLE with its allowlisted `reason`");
	}
	// Listing keeps its distinct consistent-snapshot refusal alongside the hierarchy one.
	expect(paths["/v1/sharing.listAccessible"]?.post.responses["503"]?.description).toContain(
		"ACCESS_LISTING_UNAVAILABLE",
	);
	for (const operation of normal.filter(
		(name) => name !== "sharing.listAccessible" && !name.startsWith("sharing.delegated."),
	))
		expect(paths[`/v1/${operation}`]?.post.responses["503"]?.description).not.toContain(
			"ACCESS_LISTING_UNAVAILABLE",
		);
	// Explain: its own inspection 503, never the hierarchy Error response.
	const explain = paths["/v1/sharing.explain"]?.post.responses["503"];
	expect(explain?.content["application/json"].schema).toEqual({
		$ref: "#/components/schemas/ExplainUnavailable",
	});
	expect(explain?.description).not.toContain("HIERARCHY_UNAVAILABLE");
	// The document description states the three error shapes and the non-explain hierarchy 503.
	const description = (document.info as { description: string }).description;
	expect(description).toContain(
		"Every direct Sharing operation except sharing.explain answers HTTP 503 HIERARCHY_UNAVAILABLE",
	);
	expect(description).toContain("one of three shapes");
});
