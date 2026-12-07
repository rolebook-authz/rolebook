import { describe, expect, test } from "bun:test";
import {
	hierarchyTypeGraph,
	runtimeTenantIdentity,
	validateStoredChain,
} from "../src/internal/transaction-runtime.js";

const graph = hierarchyTypeGraph({
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
});
const row = (
	type: string,
	id: string,
	parent: { type: string; id: string } | null,
	linkRevision = "1",
) => ({
	type,
	id,
	parent,
	subtreeHeight: 0,
	linkRevision,
});
const d1 = { type: "document", id: "d1" };
const f1 = { type: "folder", id: "f1" };
const f0 = { type: "folder", id: "f0" };

describe("validateStoredChain", () => {
	test("a contiguous chain to an allowed root", () => {
		expect(
			validateStoredChain(graph, d1, [
				row("document", "d1", f1),
				{ ...row("folder", "f1", f0), subtreeHeight: 1 },
				{ ...row("folder", "f0", null), subtreeHeight: 2 },
			]).map((link) => link.ref.id),
		).toEqual(["d1", "f1", "f0"]);
	});
	test.each([
		["a parent no higher than its child (writer rule HW-7)", 1, 1],
		["a height that cannot hold the chain above it", 16, 16],
		["a height out of range", 1, 17],
	])("%s is corrupt", (_label, folderHeight, rootHeight) => {
		expect(() =>
			validateStoredChain(graph, d1, [
				row("document", "d1", f1),
				{ ...row("folder", "f1", f0), subtreeHeight: folderHeight },
				{ ...row("folder", "f0", null), subtreeHeight: rootHeight },
			]),
		).toThrow("corrupt");
	});
	test.each([
		["missing target", [], "not_enrolled"],
		["broken parent pointer", [row("document", "d1", f1), row("folder", "f0", null)], "corrupt"],
		["truncated before the root", [row("document", "d1", f1), row("folder", "f1", f0)], "corrupt"],
		["root on a parented type", [row("document", "d1", null)], "corrupt"],
		["undeclared edge", [row("folder", "f1", d1), row("document", "d1", null)], "corrupt"],
		["repeated reference", [row("folder", "f1", f1), row("folder", "f1", null)], "corrupt"],
		[
			"overlong chain",
			Array.from({ length: 18 }, (_, index) =>
				row("folder", `f${index}`, index === 17 ? null : { type: "folder", id: `f${index + 1}` }),
			),
			"corrupt",
		],
	] as const)("%s is unavailable", (_label, rows, reason) => {
		const target = rows[0] ? { type: rows[0].type, id: rows[0].id } : d1;
		expect(() => validateStoredChain(graph, target, rows)).toThrow(reason);
	});
});

describe("runtimeTenantIdentity", () => {
	test("an unknown (legacy) issuer is never a runtime identity", () => {
		expect(() =>
			runtimeTenantIdentity({
				policyStoreId: undefined,
				generation: "1",
				digest: null,
				tenantRolesRevision: "0",
				controlProfileId: '["app","rolebook_control"]',
				catalogGeneration: "1",
			}),
		).toThrow("policy_profile_mismatch");
	});
});
