import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

// The recipe runs against the built `@rolebook/core` package (see bunfig.toml), so dist/ must exist.
// Check before importing it, so a missing build fails with this message and not a resolution error.
for (const entry of ["../dist/index.js", "../dist/authoring.js"])
	if (!existsSync(new URL(entry, import.meta.url)))
		throw new Error(
			"The recipe tests import the built `@rolebook/core` package, and dist/ is missing or incomplete. " +
				"Run `bun run build` from the repository root first.",
		);
const { authoringScenario, draftPolicy, fixedPolicy, projectFacts, updateProject } =
	await import("../examples/authoring");
const { canonicalPolicyJson, definePolicy, trustedResource } = await import("@rolebook/core");
const { compilePolicy, toEditorDiagnostics } = await import("@rolebook/core/authoring");

describe("authoring recipe", () => {
	test("reports the documented diagnostics and decisions", () => {
		expect(authoringScenario()).toEqual({
			draft: {
				ok: false,
				findings: [
					["UNKNOWN_FACT", "error", "/roles/editor/rules/0/where/all/1/fact"],
					["INCOMPATIBLE_OPERANDS", "error", "/roles/editor/rules/0/where/all/2/operator"],
				],
			},
			fixed: {
				ok: true,
				findings: [
					["POSSIBLY_UNSUPPORTED_OPERANDS", "warning", "/roles/editor/rules/1/where/operator"],
				],
			},
			ownerUpdates: "allowed",
			otherUserUpdates: "denied",
			malformedFacts: {
				outcome: "unavailable",
				findings: [
					["MISSING_REQUIRED_FACT", "error", "/resource/ownerId"],
					["FACT_TYPE_MISMATCH", "error", "/resource/priority"],
				],
			},
		});
	});

	test("the draft is still a policy Core accepts, and compiles to the same policy", () => {
		const draft = compilePolicy(draftPolicy, projectFacts);
		expect(draft.ok).toBe(false);
		expect("policy" in draft).toBe(false);
		expect(() => definePolicy(draftPolicy as never)).not.toThrow();
		const fixed = compilePolicy(fixedPolicy, projectFacts);
		if (!fixed.ok) throw new Error("expected the fixed policy to compile");
		expect(canonicalPolicyJson(fixed.policy)).toBe(
			canonicalPolicyJson(definePolicy(fixedPolicy as never)),
		);
	});

	test("a failed validation answers unavailable, and its diagnostics carry no values", () => {
		let reported: readonly { readonly message: string }[] = [];
		const outcome = updateProject(
			{ type: "user", id: "alice", attributes: { department: "eng" } },
			trustedResource({ type: "project", id: "p9" }, [], { ownerId: "alice", priority: "x" }),
			{ ipCountry: "DE" },
			(diagnostics) => {
				reported = toEditorDiagnostics(diagnostics);
			},
		);
		expect(outcome).toBe("unavailable");
		expect(reported).toHaveLength(1);
		expect(JSON.stringify(reported)).not.toContain("alice");
		expect(JSON.stringify(reported)).not.toContain('"x"');
	});
});
